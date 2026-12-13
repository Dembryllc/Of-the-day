// Local test for the Mailgun webhook handler. Nothing here touches the live account.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const mod = require('./mailgunWebhook.js');
const { createMailgunWebhook, productFrom, verify } = mod;

const KEY = 'test-signing-key-not-a-real-one';
process.env.MAILGUN_WEBHOOK_SIGNING_KEY = KEY;
process.env.AC_API_KEY = 'test-ac-key-not-a-real-one';

const sign = (token, ts = Math.floor(Date.now() / 1000)) => ({
  timestamp: String(ts),
  token,
  signature: crypto.createHmac('sha256', KEY).update(String(ts) + token).digest('hex'),
});

// ---- fake Firestore with token de-duplication ----
function fakeAdmin() {
  const store = new Set();
  return {
    firestore: () => ({
      collection: () => ({ doc: (id) => ({ id }) }),
      runTransaction: async (fn) => fn({
        get: async (ref) => ({ exists: store.has(ref.id) }),
        set: (ref) => store.add(ref.id),
      }),
    }),
  };
}
fakeAdmin.FieldValue = { serverTimestamp: () => 'ts' };

function makeAdmin() {
  const a = fakeAdmin();
  a.firestore.FieldValue = { serverTimestamp: () => 'ts' };
  return a;
}

const res = () => {
  const r = { code: null, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.send = (b) => { r.body = b; return r; };
  return r;
};

// ---- 1. signature checks ----
assert.equal(verify(KEY, sign('tok1')), true, 'valid signature accepted');
assert.equal(verify(KEY, { ...sign('tok1'), signature: 'deadbeef' }), false, 'bad signature rejected');
assert.equal(verify(KEY, sign('tok1', Math.floor(Date.now() / 1000) - 4000)), false, 'stale timestamp rejected');
assert.equal(verify(KEY, {}), false, 'empty signature rejected');
console.log('ok  signature verification');

// ---- 2. brand detection ----
assert.equal(productFrom({ tags: ['2026-12-12-oftheday'] }), 'oftheday');
assert.equal(productFrom({ tags: ['2026-12-12-easy-annotate'] }), 'easy-annotate');
assert.equal(productFrom({ message: { headers: { from: 'OfTheDay <hello@oftheday.net>' } } }), 'oftheday');
assert.equal(productFrom({ message: { headers: { from: 'Easy Annotate <hello@mg.databilityweb.com>' } } }), 'easy-annotate');
assert.equal(productFrom({}), null, 'unknown brand returns null');
console.log('ok  brand detection');

// ---- 3. handler behaviour ----
const calls = [];
const ac = async (path, method, payload) => {
  calls.push({ path, method, payload });
  if (path.startsWith('/api/3/contacts?email=')) return { contacts: [{ id: '4242' }] };
  return {};
};

const run = async (body, deps = {}) => {
  const r = res();
  const handler = createMailgunWebhook({
    activeCampaignRequest: deps.ac || ac,
    admin: deps.admin || makeAdmin(),
  });
  await handler({ method: 'POST', body }, r);
  return r;
};

// bad signature -> 406, nothing written
calls.length = 0;
let r = await run({ signature: { ...sign('bad'), signature: 'nope' }, 'event-data': { event: 'unsubscribed', recipient: 'a@b.com' } });
assert.equal(r.code, 406);
assert.equal(calls.length, 0, 'no AC call on a bad signature');
console.log('ok  bad signature is refused and changes nothing');

// an event we do not act on
r = await run({ signature: sign('t-open'), 'event-data': { event: 'opened', recipient: 'a@b.com' } });
assert.equal(r.code, 200);
assert.equal(r.body, 'Ignored');
console.log('ok  opens and clicks are ignored');

// a soft bounce is not a suppression
r = await run({ signature: sign('t-soft'), 'event-data': { event: 'failed', severity: 'temporary', recipient: 'a@b.com' } });
assert.equal(r.body, 'Ignored');
console.log('ok  a temporary failure is not treated as dead');

// an OfTheDay unsubscribe -> list 11 only
calls.length = 0;
r = await run({ signature: sign('t-unsub'), 'event-data': { event: 'unsubscribed', recipient: 'Teacher@School.ORG', tags: ['2026-12-12-oftheday'] } });
assert.equal(r.code, 200);
const writes = calls.filter(c => c.method === 'POST');
assert.equal(writes.length, 1, 'one list write');
assert.equal(writes[0].payload.contactList.list, 11);
assert.equal(writes[0].payload.contactList.status, 2, 'status 2 = unsubscribed');
assert.equal(writes[0].payload.contactList.contact, '4242');
assert.ok(calls[0].path.includes('teacher%40school.org'), 'address normalised to lower case');
console.log('ok  unsubscribe removes the brand that was mailed');

// a spam complaint -> every list
calls.length = 0;
r = await run({ signature: sign('t-spam'), 'event-data': { event: 'complained', recipient: 'x@y.com', tags: ['2026-12-12-oftheday'] } });
const lists = calls.filter(c => c.method === 'POST').map(c => c.payload.contactList.list).sort((a, b) => a - b);
assert.deepEqual(lists, [4, 11, 12, 15], 'a spam report stops everything');
console.log('ok  a spam complaint stops every list');

// brand unknown -> every list, erring towards sending less
calls.length = 0;
r = await run({ signature: sign('t-unknown'), 'event-data': { event: 'unsubscribed', recipient: 'q@r.com' } });
assert.equal(calls.filter(c => c.method === 'POST').length, 4);
console.log('ok  unknown brand removes from all lists');

// the same event twice -> handled once
const admin = makeAdmin();
const tok = sign('t-dupe');
calls.length = 0;
await run({ signature: tok, 'event-data': { event: 'unsubscribed', recipient: 'd@e.com', tags: ['x-oftheday'] } }, { admin });
const first = calls.filter(c => c.method === 'POST').length;
const second = await run({ signature: tok, 'event-data': { event: 'unsubscribed', recipient: 'd@e.com', tags: ['x-oftheday'] } }, { admin });
assert.equal(second.body, 'Already handled');
assert.equal(calls.filter(c => c.method === 'POST').length, first, 'no second write');
console.log('ok  a repeated delivery is handled once');

// contact not in the CRM
r = await run({
  signature: sign('t-missing'),
  'event-data': { event: 'unsubscribed', recipient: 'nobody@nowhere.com', tags: ['x-oftheday'] },
}, { ac: async () => ({ contacts: [] }) });
assert.equal(r.body, 'Not in CRM');
console.log('ok  an address the CRM does not have is a no-op');

// ActiveCampaign down -> 500 so Mailgun retries
r = await run({
  signature: sign('t-down'),
  'event-data': { event: 'unsubscribed', recipient: 'z@z.com', tags: ['x-oftheday'] },
}, { ac: async () => { throw new Error('ActiveCampaign 503'); } });
assert.equal(r.code, 500, 'retryable');
console.log('ok  a CRM outage asks Mailgun to retry rather than dropping the opt-out');

// missing signing key -> fails closed
delete process.env.MAILGUN_WEBHOOK_SIGNING_KEY;
r = await run({ signature: sign('t-nokey'), 'event-data': { event: 'unsubscribed', recipient: 'a@b.com' } });
assert.equal(r.code, 500);
process.env.MAILGUN_WEBHOOK_SIGNING_KEY = KEY;
console.log('ok  no signing key means it refuses to run');

console.log('\nall webhook tests passed');
