import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { startServer, client, signupAndDevice } from './helpers.js';
import { verifyPaddleSignature } from '../src/billing.js';

const SECRET = 'pdl_ntfset_test_secret';
const PRICES = {
  PADDLE_PRICE_PLUS_MONTHLY: 'pri_plus_m', PADDLE_PRICE_PLUS_YEARLY: 'pri_plus_y',
  PADDLE_PRICE_PRO_MONTHLY: 'pri_pro_m', PADDLE_PRICE_PRO_YEARLY: 'pri_pro_y',
};

// A stand-in for Paddle's API that records what it was asked.
let fake, calls = [];
function startFakePaddle() {
  return new Promise((resolve) => {
    fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        res.setHeader('content-type', 'application/json');
        if (req.url.endsWith('/portal-sessions')) return res.end(JSON.stringify({ data: { urls: { general: { overview: 'https://customer-portal.paddle.com/cpl_1' } } } }));
        const m = req.url.match(/^\/subscriptions\/([^/]+)(\/cancel)?$/);
        if (m && req.method === 'PATCH') {
          const priceId = JSON.parse(body).items[0].price_id;
          return res.end(JSON.stringify({ data: { id: m[1], status: 'active', customer_id: 'ctm_1', items: [{ price: { id: priceId } }], next_billed_at: '2027-01-11T00:00:00Z' } }));
        }
        if (m && m[2]) return res.end(JSON.stringify({ data: { id: m[1], status: 'canceled' } }));
        res.statusCode = 404; res.end('{}');
      });
    }).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${fake.address().port}`));
  });
}

let srv, api;
before(async () => {
  const base = await startFakePaddle();
  srv = await startServer({
    DEFAULT_PLAN: 'free', PADDLE_ENV: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_client', PADDLE_API_KEY: 'pdl_sdbx_apikey',
    PADDLE_WEBHOOK_SECRET: SECRET, PADDLE_API_BASE: base, ...PRICES,
  });
  api = client(srv.base);
});
after(() => { srv.close(); fake.close(); });

const sign = (body, ts = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `ts=${ts};h1=${crypto.createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex')}`;

async function webhook(event, { signature } = {}) {
  const body = JSON.stringify(event);
  const res = await fetch(`${srv.base}/api/billing/webhook`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'paddle-signature': signature ?? sign(body) }, body,
  });
  return res.status;
}

let n = 0;
const subEvent = (data, extra = {}) => ({
  event_id: `evt_${++n}`, event_type: 'subscription.updated', occurred_at: new Date(Date.now() + n).toISOString(), data, ...extra,
});

test('signature check: right secret, fresh timestamp, exact bytes', () => {
  const body = Buffer.from('{"a":1}');
  assert.ok(verifyPaddleSignature(body, sign('{"a":1}'), SECRET));
  assert.ok(!verifyPaddleSignature(body, sign('{"a":2}'), SECRET));
  assert.ok(!verifyPaddleSignature(body, sign('{"a":1}', undefined, 'other'), SECRET));
  assert.ok(!verifyPaddleSignature(body, sign('{"a":1}', Math.floor(Date.now() / 1000) - 3600), SECRET));
  assert.ok(!verifyPaddleSignature(body, 'garbage', SECRET));
});

test('config exposes only the public client token', async () => {
  const c = await api.get('/billing/config');
  assert.equal(c.enabled, true);
  assert.equal(c.environment, 'sandbox');
  assert.equal(c.clientToken, 'test_client');
  assert.ok(!JSON.stringify(c).includes('pdl_sdbx_apikey') && !JSON.stringify(c).includes(SECRET));
});

test('checkout, webhook upgrade, replay, plan change, portal and cancel', async () => {
  const a = await signupAndDevice(api, 'payer@example.com');
  const bad = await api.post('/billing/checkout', { plan: 'gold', interval: 'monthly' }, { token: a.accessToken });
  assert.equal(bad.error, 'invalid_plan');

  const co = await api.post('/billing/checkout', { plan: 'plus', interval: 'yearly' }, { token: a.accessToken });
  assert.equal(co.priceId, 'pri_plus_y');
  assert.equal(co.customer.email, 'payer@example.com');

  // Unsigned and forged webhooks change nothing.
  const created = subEvent({ id: 'sub_1', status: 'active', customer_id: 'ctm_1', custom_data: co.customData, items: [{ price: { id: 'pri_plus_y' } }], next_billed_at: '2027-12-11T00:00:00Z' }, { event_type: 'subscription.created' });
  assert.equal(await webhook(created, { signature: 'ts=1;h1=00' }), 401);
  const forged = subEvent({ id: 'sub_x', status: 'active', custom_data: { userId: a.user.id, sig: 'nope' }, items: [{ price: { id: 'pri_pro_m' } }] });
  assert.equal(await webhook(forged), 200);
  assert.equal((await api.get('/me', { token: a.accessToken })).user.plan.id, 'free');

  assert.equal(await webhook(created), 200);
  let me = (await api.get('/me', { token: a.accessToken })).user;
  assert.equal(me.plan.id, 'plus');
  assert.equal(me.plan.limits.devices, 10);
  assert.equal(me.canManageBilling, true);

  // A second checkout is refused while subscribed.
  assert.equal((await api.post('/billing/checkout', { plan: 'pro', interval: 'monthly' }, { token: a.accessToken })).error, 'has_subscription');

  // Upgrade through the API.
  const ch = await api.post('/billing/change', { plan: 'pro', interval: 'monthly' }, { token: a.accessToken });
  assert.equal(ch.user.plan.id, 'pro');
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.url, '/subscriptions/sub_1');
  assert.equal(patch.auth, 'Bearer pdl_sdbx_apikey');
  assert.equal(patch.body.items[0].price_id, 'pri_pro_m');

  // A late, older event doesn't undo the newer state.
  const stale = subEvent({ id: 'sub_1', status: 'active', customer_id: 'ctm_1', items: [{ price: { id: 'pri_plus_y' } }] }, { occurred_at: '2020-01-01T00:00:00Z' });
  assert.equal(await webhook(stale), 200);
  assert.equal((await api.get('/me', { token: a.accessToken })).user.plan.id, 'pro');

  // Portal link.
  const portal = await api.post('/billing/portal', {}, { token: a.accessToken });
  assert.equal(portal.url, 'https://customer-portal.paddle.com/cpl_1');

  // Scheduled cancel keeps the plan until the end; canceled drops to Free.
  await webhook(subEvent({ id: 'sub_1', status: 'active', customer_id: 'ctm_1', items: [{ price: { id: 'pri_pro_m' } }], scheduled_change: { action: 'cancel', effective_at: '2027-01-11T00:00:00Z' } }));
  me = (await api.get('/me', { token: a.accessToken })).user;
  assert.equal(me.plan.id, 'pro');
  assert.equal(me.plan.cancelsAt, Date.parse('2027-01-11T00:00:00Z'));
  const canceled = subEvent({ id: 'sub_1', status: 'canceled', customer_id: 'ctm_1', items: [{ price: { id: 'pri_pro_m' } }] });
  await webhook(canceled);
  assert.equal((await api.get('/me', { token: a.accessToken })).user.plan.id, 'free');

  // Replaying an old event id does nothing.
  assert.equal(await webhook(created), 200);
  assert.equal((await api.get('/me', { token: a.accessToken })).user.plan.id, 'free');
});

test('deleting an account cancels its subscription first', async () => {
  const a = await signupAndDevice(api, 'leaver@example.com');
  const co = await api.post('/billing/checkout', { plan: 'pro', interval: 'yearly' }, { token: a.accessToken });
  await webhook(subEvent({ id: 'sub_9', status: 'active', customer_id: 'ctm_9', custom_data: co.customData, items: [{ price: { id: 'pri_pro_y' } }] }));
  calls = [];
  assert.equal((await api.del('/me', { token: a.accessToken, body: { password: 'correct horse battery' } })).status, 200);
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.body]), [['POST', '/subscriptions/sub_9/cancel', { effective_from: 'immediately' }]]);
});

test('without Paddle settings, paid plans are switched off', async () => {
  const off = await startServer({ DEFAULT_PLAN: 'free' });
  try {
    const c = client(off.base);
    const cfg = await c.get('/billing/config');
    assert.equal(cfg.enabled, false);
    assert.deepEqual([cfg.stores.apple, cfg.stores.google], [false, false]);
    const a = await signupAndDevice(c, 'nobill@example.com');
    assert.equal((await c.post('/billing/checkout', { plan: 'plus', interval: 'monthly' }, { token: a.accessToken })).error, 'billing_off');
    assert.equal((await c.post('/billing/store/verify', { store: 'apple', transactionId: '1' }, { token: a.accessToken })).error, 'store_off');
  } finally { off.close(); }
});
