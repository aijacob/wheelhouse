import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, client, newKeys, signupAndDevice, connectWs } from './helpers.js';
import { endorsementMessage } from '../src/crypto.js';
import { PLANS, PLAN_ORDER, STORE_PRODUCTS } from '../src/plans.js';

// Free plan, with time limits shrunk 600x: a 60-minute session lasts 6 s
// and the five-minute warning arrives after 5.5 s.
let srv, api;
before(async () => { srv = await startServer({ DEFAULT_PLAN: 'free', SESSION_TIME_SCALE: String(1 / 600) }); api = client(srv.base); });
after(() => srv.close());

async function addApproved(a, name) {
  const k = newKeys();
  const d = await api.post('/devices', { name, platform: 'android', publicKey: k.pub, caps: { host: true, input: 'touch' } }, { token: a.accessToken });
  if (d.status >= 400) return d;
  await api.post(`/devices/${d.device.id}/approve`, { signature: a.keys.sign(endorsementMessage(d.device.id, k.pub)) }, { device: a.deviceToken });
  return d;
}

test('plans are public and the user carries their plan', async () => {
  const r = await api.get('/plans');
  assert.deepEqual(r.plans.map((p) => p.id), ['free', 'plus', 'pro']);
  const a = await signupAndDevice(api, 'planinfo@example.com');
  const me = await api.get('/me', { token: a.accessToken });
  assert.equal(me.user.plan.id, 'free');
  assert.equal(me.user.plan.limits.devices, 3);
});

test('free accounts can have three devices', async () => {
  const a = await signupAndDevice(api, 'cap@example.com');
  assert.equal((await addApproved(a, 'Two')).status, 201);
  assert.equal((await addApproved(a, 'Three')).status, 201);
  const fourth = await addApproved(a, 'Four');
  assert.equal(fourth.status, 403);
  assert.equal(fourth.error, 'plan_devices');
  assert.match(fourth.message, /Free plan includes 3 devices/);
});

test('free accounts get one session at a time, and sessions end at the time limit', async () => {
  const a = await signupAndDevice(api, 'one@example.com');
  const phone = await addApproved(a, 'Phone');
  const tablet = await addApproved(a, 'Tablet');
  const host = await connectWs(srv.wsBase, a.deviceToken); await host.next('hello');
  const p = await connectWs(srv.wsBase, phone.deviceToken); await p.next('hello');
  const t = await connectWs(srv.wsBase, tablet.deviceToken); await t.next('hello');

  p.sendJson({ type: 'session.request', to: a.device.id, ref: 'a' });
  await p.next('session.pending');
  const incoming = await host.next('session.incoming');
  host.sendJson({ type: 'session.accept', sessionId: incoming.sessionId });
  await p.next('session.accepted');

  t.sendJson({ type: 'session.request', to: a.device.id, ref: 'b' });
  const refused = await t.next('session.rejected');
  assert.equal(refused.reason, 'plan_sessions');
  assert.match(refused.message, /one session at a time/);

  const notice = await p.next('session.notice', 8000);
  assert.equal(notice.code, 'ending_soon');
  assert.equal((await host.next('session.notice', 8000)).code, 'ending_soon');
  assert.equal((await p.next('session.end', 8000)).reason, 'plan-time-limit');
  assert.equal((await host.next('session.end', 8000)).reason, 'plan-time-limit');

  // The slot is free again.
  t.sendJson({ type: 'session.request', to: a.device.id, ref: 'c' });
  await t.next('session.pending');
  host.close(); p.close(); t.close();
});

test('the phone app uses the same store product ids', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dart = fs.readFileSync(path.join(here, '..', '..', 'mobile', 'lib', 'core', 'purchases.dart'), 'utf8');
  for (const [id, { plan, interval }] of Object.entries(STORE_PRODUCTS)) {
    assert.ok(dart.includes(`'${id}': ('${plan}', '${interval}')`), id);
  }
});

test('pricing page shows the same prices and limits as plans.js', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const html = fs.readFileSync(path.join(here, '..', '..', 'web', 'pricing.html'), 'utf8');
  const money = (n) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);
  for (const id of PLAN_ORDER) {
    const p = PLANS[id];
    if (p.price.monthly) {
      assert.ok(html.includes(`data-monthly="${money(p.price.monthly)}"`), `${id} monthly price`);
      assert.ok(html.includes(`data-yearly="${money(p.price.yearly)}"`), `${id} yearly price`);
    }
    assert.ok(html.includes(`data-plan-devices="${id}">${p.limits.devices}<`), `${id} device limit`);
    assert.ok(html.includes(`data-plan-sessions="${id}">${p.limits.sessions}<`), `${id} session limit`);
  }
});
