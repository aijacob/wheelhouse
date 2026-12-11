import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { startServer, client, signupAndDevice } from './helpers.js';

// Keys the "stores" use to check the server's credentials.
const appleKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const googleKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const RTDN = 'rtdn-secret-token';
const BUNDLE = 'ae.oldport.wheelhouse';
const DAY = 86_400_000;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jws = (payload) => `${b64({ alg: 'ES256', x5c: [] })}.${b64(payload)}.c2ln`;
const verifyJwt = (token, key, alg) => {
  const [h, p, s] = String(token).split('.');
  const opts = alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key;
  return crypto.verify('sha256', Buffer.from(`${h}.${p}`), opts, Buffer.from(s, 'base64url')) ? JSON.parse(Buffer.from(p, 'base64url')) : null;
};

// ---------- fake App Store Server API ----------
// apple[env][originalTransactionId] = { status, productId, expiresDate, appAccountToken, autoRenew }
const apple = { production: {}, sandbox: {} };
const appleCalls = [];
function appleServer(env) {
  return http.createServer((req, res) => {
    const auth = verifyJwt((req.headers.authorization || '').replace('Bearer ', ''), appleKey.publicKey, 'ES256');
    if (!auth || auth.aud !== 'appstoreconnect-v1' || auth.bid !== BUNDLE || auth.iss !== 'issuer-1') { res.statusCode = 401; return res.end('{}'); }
    const id = decodeURIComponent(req.url.split('/').pop());
    appleCalls.push({ env, id });
    // Any transaction id in the chain finds the subscription.
    const [otid, s] = Object.entries(apple[env]).find(([k, v]) => k === id || v.txIds?.includes(id)) || [];
    res.setHeader('content-type', 'application/json');
    if (!s) { res.statusCode = 404; return res.end(JSON.stringify({ errorCode: 4040010 })); }
    res.end(JSON.stringify({
      bundleId: BUNDLE,
      data: [{ subscriptionGroupIdentifier: 'g1', lastTransactions: [{
        originalTransactionId: otid, status: s.status,
        signedTransactionInfo: jws({ bundleId: BUNDLE, productId: s.productId, originalTransactionId: otid, transactionId: id, expiresDate: s.expiresDate, appAccountToken: s.appAccountToken }),
        signedRenewalInfo: jws({ autoRenewStatus: s.autoRenew === false ? 0 : 1, renewalDate: s.expiresDate }),
      }] }],
    }));
  });
}

// ---------- fake Google (OAuth + Android Publisher) ----------
const google = {}; // purchaseToken -> subscriptionsv2 response
const googleCalls = [];
let tokenRequests = 0;
function googleServer() {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/token') {
        const claims = verifyJwt(new URLSearchParams(body).get('assertion'), googleKey.publicKey, 'RS256');
        if (!claims || claims.scope !== 'https://www.googleapis.com/auth/androidpublisher') { res.statusCode = 400; return res.end('{}'); }
        tokenRequests++;
        return res.end(JSON.stringify({ access_token: 'g-access', expires_in: 3600 }));
      }
      if (req.headers.authorization !== 'Bearer g-access') { res.statusCode = 401; return res.end('{}'); }
      googleCalls.push(`${req.method} ${decodeURIComponent(req.url)}`);
      const m = req.url.match(/subscriptionsv2\/tokens\/([^/?]+)$/);
      if (m) {
        const s = google[decodeURIComponent(m[1])];
        if (!s) { res.statusCode = 404; return res.end('{}'); }
        return res.end(JSON.stringify(s));
      }
      res.end('{}'); // acknowledge / cancel
    });
  });
}

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

let fakes, srv, api;
before(async () => {
  fakes = [appleServer('production'), appleServer('sandbox'), googleServer()];
  const [prod, sandbox, goog] = await Promise.all(fakes.map(listen));
  srv = await startServer({
    DEFAULT_PLAN: 'free',
    APPLE_IAP_KEY_ID: 'KEY123', APPLE_IAP_ISSUER_ID: 'issuer-1',
    APPLE_IAP_PRIVATE_KEY: appleKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n'),
    APPLE_API_BASE_PRODUCTION: prod, APPLE_API_BASE_SANDBOX: sandbox,
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'iap@project.iam.gserviceaccount.com', token_uri: `${goog}/token`,
      private_key: googleKey.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }),
    GOOGLE_API_BASE: goog, GOOGLE_RTDN_TOKEN: RTDN,
  });
  api = client(srv.base);
});
after(() => { srv.close(); for (const f of fakes) f.close(); });

const me = async (a) => (await api.get('/me', { token: a.accessToken })).user;
const gSub = (o) => ({
  subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  lineItems: [{ productId: o.product, expiryTime: new Date(Date.now() + 30 * DAY).toISOString(), autoRenewingPlan: { autoRenewEnabled: true } }],
  ...o.extra,
});
const rtdn = (purchaseToken, token = RTDN) => fetch(`${srv.base}/api/billing/google/notify?token=${token}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ message: { data: Buffer.from(JSON.stringify({ packageName: BUNDLE, subscriptionNotification: { notificationType: 2, purchaseToken } })).toString('base64') } }),
}).then((r) => r.status);

test('config reports both stores and the product ids', async () => {
  const c = await api.get('/billing/config');
  assert.equal(c.stores.apple, true);
  assert.equal(c.stores.google, true);
  assert.deepEqual(c.stores.products, ['wheelhouse.plus.monthly', 'wheelhouse.plus.yearly', 'wheelhouse.pro.monthly', 'wheelhouse.pro.yearly']);
});

test('App Store: purchase, binding to one account, notification, and the web checkout steps aside', async () => {
  const a = await signupAndDevice(api, 'ios@example.com');
  const b = await signupAndDevice(api, 'ios2@example.com');
  // A TestFlight purchase: production says not found, the sandbox has it.
  apple.sandbox['2000000001'] = { status: 1, productId: 'wheelhouse.plus.yearly', expiresDate: Date.now() + 365 * DAY, appAccountToken: a.user.id.toUpperCase(), txIds: ['2000000009'] };

  assert.equal((await api.post('/billing/store/verify', { store: 'apple', transactionId: 'abc' }, { token: a.accessToken })).error, 'invalid_input');
  const r = await api.post('/billing/store/verify', { store: 'apple', transactionId: '2000000009' }, { token: a.accessToken });
  assert.equal(r.status, 200);
  assert.equal(r.user.plan.id, 'plus');
  assert.equal(r.user.plan.source, 'apple');
  assert.equal(r.user.canManageBilling, false);
  assert.deepEqual(appleCalls.slice(-2).map((c) => c.env), ['production', 'sandbox']);

  // Someone else can't use it, either by restoring it or by claiming it.
  const stolen = await api.post('/billing/store/verify', { store: 'apple', transactionId: '2000000009' }, { token: b.accessToken });
  assert.equal(stolen.status, 409);
  assert.equal(stolen.error, 'purchase_in_use');
  assert.equal((await me(b)).plan.id, 'free');

  // The web checkout points them back to the App Store.
  const co = await api.post('/billing/checkout', { plan: 'pro', interval: 'monthly' }, { token: a.accessToken });
  assert.equal(co.error, 'billing_off'); // Paddle isn't configured in this server
  // Turning auto-renew off shows the end date; expiry drops to Free.
  apple.sandbox['2000000001'].autoRenew = false;
  const note = (otid) => fetch(`${srv.base}/api/billing/apple/notify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ signedPayload: jws({ notificationType: 'DID_CHANGE_RENEWAL_STATUS', data: { signedTransactionInfo: jws({ bundleId: BUNDLE, originalTransactionId: otid }) } }) }),
  });
  assert.equal((await note('2000000001')).status, 200);
  let u = await me(a);
  assert.equal(u.plan.id, 'plus');
  assert.equal(u.plan.cancelsAt, apple.sandbox['2000000001'].expiresDate);

  apple.sandbox['2000000001'].status = 2;
  await note('2000000001');
  u = await me(a);
  assert.equal(u.plan.id, 'free');

  // A forged notification for an unknown purchase changes nothing.
  assert.equal((await note('999')).status, 200);
});

test('App Store: a purchase tagged for another account is refused', async () => {
  const a = await signupAndDevice(api, 'tag1@example.com');
  const b = await signupAndDevice(api, 'tag2@example.com');
  apple.production['3000000001'] = { status: 1, productId: 'wheelhouse.pro.monthly', expiresDate: Date.now() + 30 * DAY, appAccountToken: a.user.id };
  assert.equal((await api.post('/billing/store/verify', { store: 'apple', transactionId: '3000000001' }, { token: b.accessToken })).error, 'purchase_in_use');
  assert.equal((await api.post('/billing/store/verify', { store: 'apple', transactionId: '3000000001' }, { token: a.accessToken })).user.plan.id, 'pro');
});

test('Google Play: purchase, acknowledge, upgrade, notifications, cancel on deletion', async () => {
  const a = await signupAndDevice(api, 'droid@example.com');
  google['tok-plus-1'] = gSub({ product: 'wheelhouse.plus.monthly', extra: { acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING', externalAccountIdentifiers: { obfuscatedExternalAccountId: a.user.id } } });

  let r = await api.post('/billing/store/verify', { store: 'google', purchaseToken: 'tok-plus-1' }, { token: a.accessToken });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.user.plan.id, 'plus');
  assert.equal(r.user.plan.source, 'google');
  assert.ok(googleCalls.includes('POST /androidpublisher/v3/applications/ae.oldport.wheelhouse/purchases/subscriptions/wheelhouse.plus.monthly/tokens/tok-plus-1:acknowledge'));

  // Upgrade: Google issues a new token linked to the old one.
  google['tok-pro-2'] = gSub({ product: 'wheelhouse.pro.yearly', extra: { linkedPurchaseToken: 'tok-plus-1' } });
  google['tok-plus-1'].subscriptionState = 'SUBSCRIPTION_STATE_EXPIRED';
  r = await api.post('/billing/store/verify', { store: 'google', purchaseToken: 'tok-pro-2' }, { token: a.accessToken });
  assert.equal(r.user.plan.id, 'pro');

  // Notifications need the shared token, then refresh from Google.
  assert.equal(await rtdn('tok-pro-2', 'wrong'), 401);
  google['tok-pro-2'].subscriptionState = 'SUBSCRIPTION_STATE_CANCELED';
  google['tok-pro-2'].lineItems[0].autoRenewingPlan.autoRenewEnabled = false;
  assert.equal(await rtdn('tok-pro-2'), 200);
  let u = await me(a);
  assert.equal(u.plan.id, 'pro'); // paid until the period ends
  assert.ok(u.plan.cancelsAt > Date.now());

  google['tok-pro-2'].subscriptionState = 'SUBSCRIPTION_STATE_ON_HOLD';
  await rtdn('tok-pro-2');
  assert.equal((await me(a)).plan.id, 'free');

  google['tok-pro-2'].subscriptionState = 'SUBSCRIPTION_STATE_ACTIVE';
  google['tok-pro-2'].lineItems[0].autoRenewingPlan.autoRenewEnabled = true;
  await rtdn('tok-pro-2');
  assert.equal((await me(a)).plan.id, 'pro');

  // Deleting the account cancels the Google subscription.
  assert.equal((await api.del('/me', { token: a.accessToken, body: { password: 'correct horse battery' } })).status, 200);
  assert.ok(googleCalls.includes('POST /androidpublisher/v3/applications/ae.oldport.wheelhouse/purchases/subscriptions/wheelhouse.pro.yearly/tokens/tok-pro-2:cancel'));
  assert.equal(tokenRequests, 1); // the access token is reused
});

test('Google Play: tagged for another account, or not a Wheelhouse product', async () => {
  const a = await signupAndDevice(api, 'g1@example.com');
  const b = await signupAndDevice(api, 'g2@example.com');
  google['tok-a'] = gSub({ product: 'wheelhouse.plus.yearly', extra: { externalAccountIdentifiers: { obfuscatedExternalAccountId: a.user.id } } });
  assert.equal((await api.post('/billing/store/verify', { store: 'google', purchaseToken: 'tok-a' }, { token: b.accessToken })).error, 'purchase_in_use');
  google['tok-x'] = gSub({ product: 'some.other.app' });
  assert.equal((await api.post('/billing/store/verify', { store: 'google', purchaseToken: 'tok-x' }, { token: a.accessToken })).error, 'unknown_product');
  assert.equal((await api.post('/billing/store/verify', { store: 'google', purchaseToken: 'tok-missing' }, { token: a.accessToken })).error, 'purchase_not_found');
});
