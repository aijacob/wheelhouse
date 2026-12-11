import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, newKeys, signupAndDevice } from './helpers.js';

let srv, api;
before(async () => { srv = await startServer({ RECOVERY_DELAY_HOURS: '0.0001' }); api = client(srv.base); });
after(() => srv.close());

test('after all approved devices are removed, a new one waits before it is trusted', async () => {
  const a = await signupAndDevice(api, 'recover@example.com');
  await api.del(`/devices/${a.device.id}`, { token: a.accessToken, body: { password: 'correct horse battery' } });
  const k = newKeys();
  const r = await api.post('/devices', { name: 'Replacement', platform: 'windows', publicKey: k.pub, caps: { host: true, input: 'desktop' } }, { token: a.accessToken });
  assert.equal(r.device.trusted, false);
  assert.ok(r.device.recoveryUntil > Date.now() - 1000);
  await new Promise((res) => setTimeout(res, 600)); // 0.36 s wait in this test config
  const list = await api.get('/devices', { device: r.deviceToken });
  const me = list.devices.find((d) => d.id === r.device.id);
  assert.equal(me.trusted, true);
  assert.equal(me.recoveryUntil, null);
  const events = (await api.get('/me/events', { token: a.accessToken })).events.map((e) => e.kind);
  assert.ok(events.includes('device_recovered'));
});

test('a brand-new account trusts its first device immediately', async () => {
  const a = await signupAndDevice(api, 'fresh@example.com');
  assert.equal(a.device.trusted, true);
  assert.equal(a.device.recoveryUntil, null);
});
