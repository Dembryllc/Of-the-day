// ── Mailgun → ActiveCampaign suppression sync ────────────────────────────────
//
// Why this exists. OfTheDay and Easy Annotate newsletters are carried by Mailgun,
// because ActiveCampaign accepts their mail and never delivers it. ActiveCampaign
// is still the CRM: it owns who is subscribed. So when somebody unsubscribes from
// a Mailgun send, or reports it as spam, or their address dies, Mailgun knows and
// ActiveCampaign does not — and the next ActiveCampaign send goes to a person who
// already said no. This closes that gap the moment it opens, instead of waiting for
// someone to remember to run `newsletter sync-unsubscribes`.
//
// Configure in Mailgun (Sending → Webhooks) for EVERY sending domain:
//   mg.oftheday.net and mg.databilityweb.com
// Events: "Unsubscribes", "Spam complaints", "Permanent failures".
// URL: https://<region>-<project>.cloudfunctions.net/mailgunWebhook
//
// Requires in functions/.env:
//   MAILGUN_WEBHOOK_SIGNING_KEY  — the HTTP webhook signing key, NOT the API key.
//                                  Mailgun → Settings → Webhooks → signing key.
//   AC_API_KEY                   — already present for the lead-magnet sync.
//
// Privacy: no email address is ever logged or written to Firestore. Logs carry a
// short hash and the domain only. The address is used in memory, for the one
// ActiveCampaign call it is needed for, and then dropped.

const crypto = require("crypto");

// Which lists a product owns in ActiveCampaign. An unsubscribe is honoured for the
// brand that was mailed — these are separate sign-ups with separate consent.
const PRODUCT_LISTS = {
  oftheday: [11],
  "easy-annotate": [15, 12],
  datability: [4],
};

// Every list this organisation mails. A spam complaint stops all of it.
const ALL_LISTS = [...new Set(Object.values(PRODUCT_LISTS).flat())];

// Work out which brand was mailed, from the sending domain or our own send tag.
// `newsletter-agent` tags every send "YYYY-MM-DD-<product>".
function productFrom(eventData) {
  const tags = eventData.tags || [];
  for (const tag of tags) {
    for (const key of Object.keys(PRODUCT_LISTS)) {
      if (String(tag).endsWith(`-${key}`) || String(tag) === key) return key;
    }
  }
  const from =
    eventData.message?.headers?.from ||
    eventData.envelope?.sender ||
    "";
  if (/oftheday\.net/i.test(from)) return "oftheday";
  if (/easy-annotate/i.test(from)) return "easy-annotate";
  // mg.databilityweb.com carries Easy Annotate's mail, because easy-annotate.com
  // has no sending domain of its own. Datability's own newsletters go through
  // ActiveCampaign, not Mailgun, so they never reach this webhook — a
  // databilityweb.com From arriving here is Easy Annotate.
  if (/databilityweb\.com/i.test(from)) return "easy-annotate";
  return null;
}

// Mailgun signs timestamp + token with the signing key.
function verify(signingKey, { timestamp, token, signature }) {
  if (!timestamp || !token || !signature) return false;
  // Reject anything older than five minutes, so a captured request cannot be replayed.
  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) return false;
  const expected = crypto
    .createHmac("sha256", signingKey)
    .update(timestamp + token)
    .digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signature), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const shortHash = (email) =>
  crypto.createHash("sha256").update(String(email).toLowerCase()).digest("hex").slice(0, 10);

/**
 * @param {object} deps
 * @param {(path: string, method: string, payload?: object) => Promise<any>} deps.activeCampaignRequest
 * @param {object} deps.admin  initialised firebase-admin, for replay protection
 */
function createMailgunWebhook({ activeCampaignRequest, admin }) {
  return async function mailgunWebhookHandler(req, res) {
    if (req.method !== "POST") return res.status(405).send("POST only");

    const signingKey = process.env.MAILGUN_WEBHOOK_SIGNING_KEY;
    if (!signingKey) {
      // Fail closed. An unverified webhook endpoint lets anyone unsubscribe anyone.
      console.error("MAILGUN_WEBHOOK_SIGNING_KEY is not set — refusing to process");
      return res.status(500).send("Not configured");
    }
    if (!process.env.AC_API_KEY) {
      console.error("AC_API_KEY is not set — cannot sync suppression");
      return res.status(500).send("Not configured");
    }

    const body = req.body || {};
    if (!verify(signingKey, body.signature || {})) {
      console.warn("Mailgun webhook signature rejected");
      // 406 tells Mailgun to stop retrying: a bad signature will never become good.
      return res.status(406).send("Bad signature");
    }

    const data = body["event-data"] || {};
    const event = String(data.event || "").toLowerCase();
    const severity = String(data.severity || "").toLowerCase();
    const recipient = String(data.recipient || "").trim().toLowerCase();

    // Only the three events that mean "stop sending to this person".
    const isUnsub = event === "unsubscribed";
    const isComplaint = event === "complained";
    const isDead = event === "failed" && severity === "permanent";
    if (!isUnsub && !isComplaint && !isDead) {
      return res.status(200).send("Ignored");
    }
    if (!recipient.includes("@")) {
      console.warn(`Mailgun ${event} with no usable recipient`);
      return res.status(200).send("No recipient");
    }

    const id = shortHash(recipient);
    const domain = recipient.split("@")[1] || "unknown";

    // Mailgun can deliver the same event more than once. Claim the token first.
    const db = admin.firestore();
    const tokenRef = db.collection("mailgunWebhookEvents").doc(String(body.signature.token));
    try {
      await db.runTransaction(async (tx) => {
        const seen = await tx.get(tokenRef);
        if (seen.exists) throw new Error("DUPLICATE");
        tx.set(tokenRef, {
          event,
          recipientHash: id, // never the address itself
          recipientDomain: domain,
          at: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
    } catch (e) {
      if (e.message === "DUPLICATE") return res.status(200).send("Already handled");
      throw e;
    }

    // A spam complaint stops everything. An unsubscribe or a dead address stops the
    // brand that was mailed, or everything when the brand cannot be identified —
    // erring towards sending less.
    const product = productFrom(data);
    const lists = isComplaint ? ALL_LISTS : (product ? PRODUCT_LISTS[product] : ALL_LISTS);

    try {
      const found = await activeCampaignRequest(
        `/api/3/contacts?email=${encodeURIComponent(recipient)}`,
        "GET"
      );
      const contact = (found.contacts || [])[0];
      if (!contact) {
        console.info(`Mailgun ${event}: ${id}@${domain} is not in ActiveCampaign — nothing to do`);
        return res.status(200).send("Not in CRM");
      }
      for (const list of lists) {
        // status 2 = unsubscribed.
        await activeCampaignRequest("/api/3/contactLists", "POST", {
          contactList: { list, contact: contact.id, status: 2 },
        });
      }
      console.info(
        `Mailgun ${event}: unsubscribed ${id}@${domain} from list(s) ${lists.join(",")}` +
        ` (${product || "brand unknown — removed from all"})`
      );
      return res.status(200).send("Synced");
    } catch (err) {
      // 5xx so Mailgun retries: a dropped suppression means mailing someone who said no.
      console.error(`Mailgun ${event} sync failed for ${id}@${domain}: ${err.message}`);
      return res.status(500).send("Retry");
    }
  };
}

module.exports = { createMailgunWebhook, PRODUCT_LISTS, ALL_LISTS, productFrom, verify, shortHash };
