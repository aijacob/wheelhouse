import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer, client, newKeys, signupAndDevice, connectWs } from './helpers.js';
import { endorsementMessage } from '../src/crypto.js';

let srv, api;
before(async () => { srv = await startServer(); api = client(srv.base); });
after(() => srv.close());

async function accountWithTwoDevices(email) {
  const a = await signupAndDevice(api, email); // laptop, trusted
  const keys = newKeys();
  const p = await api.post('/devices', { name: 'Phone', platform: 'android', publicKey: keys.pub,
    caps: { host: true, control: true, input: 'touch' } }, { token: a.accessToken });
  await api.post(`/devices/${p.device.id}/approve`, { signature: a.keys.sign(endorsementMessage(p.device.id, keys.pub)) }, { device: a.deviceToken });
  return { a, laptop: a.device, laptopToken: a.deviceToken, phone: p.device, phoneToken: p.deviceToken };
}

test('hello, presence and the full session handshake', async () => {
  const { laptop, laptopToken, phoneToken } = await accountWithTwoDevices('sig@example.com');
  const host = await connectWs(srv.wsBase, laptopToken);
  const hello = await host.next('hello');
  assert.equal(hello.device.id, laptop.id);
  assert.ok(hello.iceServers.length >= 1);

  const ctrl = await connectWs(srv.wsBase, phoneToken);
  await ctrl.next('hello');
  const pres = await host.next('presence');
  assert.equal(pres.online, true);

  ctrl.sendJson({ type: 'session.request', to: laptop.id, mode: 'control' });
  const pending = await ctrl.next('session.pending');
  const incoming = await host.next('session.incoming');
  assert.equal(incoming.sessionId, pending.sessionId);
  assert.ok(incoming.from.publicKey);

  // Signals are refused before the host accepts.
  ctrl.sendJson({ type: 'signal', sessionId: pending.sessionId, data: { x: 1 } });
  assert.equal((await ctrl.next('error')).code, 'bad_session');

  host.sendJson({ type: 'session.accept', sessionId: incoming.sessionId });
  await ctrl.next('session.accepted');

  host.sendJson({ type: 'signal', sessionId: incoming.sessionId, data: { sdp: { type: 'offer', sdp: 'v=0' }, sig: 'abc' } });
  const offer = await ctrl.next('signal');
  assert.equal(offer.data.sdp.type, 'offer');
  ctrl.sendJson({ type: 'signal', sessionId: incoming.sessionId, data: { candidate: { candidate: 'c' } } });
  assert.equal((await host.next('signal')).data.candidate.candidate, 'c');

  ctrl.sendJson({ type: 'session.end', sessionId: incoming.sessionId, reason: 'done' });
  assert.equal((await host.next('session.end')).reason, 'done');

  const log = await api.get('/sessions', { token: (await api.post('/auth/login', { email: 'sig@example.com', password: 'correct horse battery' })).accessToken });
  assert.equal(log.sessions[0].status, 'ended');
  host.close(); ctrl.close();
});

test('untrusted devices cannot start or receive sessions', async () => {
  const a = await signupAndDevice(api, 'untrusted@example.com');
  const keys = newKeys();
  const p = await api.post('/devices', { name: 'New phone', platform: 'android', publicKey: keys.pub,
    caps: { host: true, control: true, input: 'touch' } }, { token: a.accessToken });
  const host = await connectWs(srv.wsBase, a.deviceToken);
  await host.next('hello');
  const ctrl = await connectWs(srv.wsBase, p.deviceToken);
  await ctrl.next('hello');

  ctrl.sendJson({ type: 'session.request', to: a.device.id });
  assert.equal((await ctrl.next('session.rejected')).reason, 'untrusted_source');
  host.sendJson({ type: 'session.request', to: p.device.id });
  assert.equal((await host.next('session.rejected')).reason, 'untrusted_target');
  host.close(); ctrl.close();
});

test('cannot reach another account\'s device', async () => {
  const a = await signupAndDevice(api, 'x1@example.com');
  const b = await signupAndDevice(api, 'x2@example.com');
  const wa = await connectWs(srv.wsBase, a.deviceToken); await wa.next('hello');
  const wb = await connectWs(srv.wsBase, b.deviceToken); await wb.next('hello');
  wa.sendJson({ type: 'session.request', to: b.device.id });
  assert.equal((await wa.next('session.rejected')).reason, 'not_found');
  await assert.rejects(wb.next('session.incoming', 300));
  wa.close(); wb.close();
});

test('host reject, remote access off, and disconnect ends sessions', async () => {
  const { a, laptop, laptopToken, phoneToken } = await accountWithTwoDevices('rej@example.com');
  const host = await connectWs(srv.wsBase, laptopToken); await host.next('hello');
  const ctrl = await connectWs(srv.wsBase, phoneToken); await ctrl.next('hello');

  ctrl.sendJson({ type: 'session.request', to: laptop.id });
  const inc = await host.next('session.incoming');
  host.sendJson({ type: 'session.reject', sessionId: inc.sessionId, reason: 'declined' });
  assert.equal((await ctrl.next('session.rejected')).reason, 'declined');

  await api.patch(`/devices/${laptop.id}`, { allowControl: false }, { token: a.accessToken });
  ctrl.sendJson({ type: 'session.request', to: laptop.id });
  assert.equal((await ctrl.next('session.rejected')).reason, 'disabled');
  await api.patch(`/devices/${laptop.id}`, { allowControl: true }, { token: a.accessToken });

  ctrl.sendJson({ type: 'session.request', to: laptop.id });
  const inc2 = await host.next('session.incoming');
  host.sendJson({ type: 'session.accept', sessionId: inc2.sessionId });
  await ctrl.next('session.accepted');
  host.close();
  assert.equal((await ctrl.next('session.end')).reason, 'peer-disconnected');
  ctrl.close();
});

test('removing a device revokes its live connection', async () => {
  const a = await signupAndDevice(api, 'revoke@example.com');
  const ws = await connectWs(srv.wsBase, a.deviceToken); await ws.next('hello');
  await api.del(`/devices/${a.device.id}`, { token: a.accessToken, body: { password: 'correct horse battery' } });
  await ws.next('revoked');
  assert.equal((await ws.closed).code, 4003);
  // The token no longer works.
  const again = await connectWs(srv.wsBase, a.deviceToken).catch(() => null);
  if (again) assert.equal((await again.closed).code, 4001);
});

test('bad token is refused; auth message works too', async () => {
  const ws = await connectWs(srv.wsBase, 'not-a-token');
  assert.equal((await ws.closed).code, 4001);
  const a = await signupAndDevice(api, 'msgauth@example.com');
  const ws2 = await connectWs(srv.wsBase.replace(/\?.*/, ''), '');
  ws2.sendJson({ type: 'auth', token: a.deviceToken });
  assert.equal((await ws2.next('hello')).device.id, a.device.id);
  ws2.close();
});

test('pending approvals are announced to trusted devices', async () => {
  const a = await signupAndDevice(api, 'announce@example.com');
  const ws = await connectWs(srv.wsBase, a.deviceToken); await ws.next('hello');
  const keys = newKeys();
  await api.post('/devices', { name: 'Tablet', platform: 'ios', publicKey: keys.pub }, { token: a.accessToken });
  const ev = await ws.next('device.pending');
  assert.equal(ev.device.name, 'Tablet');
  assert.equal(ev.device.publicKey, keys.pub);
  ws.close();
});

test('too many pending requests from one device are refused', async () => {
  const { laptop, laptopToken, phoneToken } = await accountWithTwoDevices('pend@example.com');
  const host = await connectWs(srv.wsBase, laptopToken); await host.next('hello');
  const ctrl = await connectWs(srv.wsBase, phoneToken); await ctrl.next('hello');
  for (let i = 0; i < 3; i++) { ctrl.sendJson({ type: 'session.request', to: laptop.id, ref: `r${i}` }); await ctrl.next('session.pending'); }
  ctrl.sendJson({ type: 'session.request', to: laptop.id, ref: 'r4' });
  assert.equal((await ctrl.next('session.rejected')).reason, 'busy');
  host.close(); ctrl.close();
});

test('unapproved devices get no relay credentials in hello', async () => {
  const a = await signupAndDevice(api, 'hello-turn@example.com');
  const k = newKeys();
  const p = await api.post('/devices', { name: 'New', platform: 'android', publicKey: k.pub }, { token: a.accessToken });
  const ws = await connectWs(srv.wsBase, p.deviceToken);
  const hello = await ws.next('hello');
  assert.ok(!hello.iceServers.some((x) => x.username));
  ws.close();
});

test('malformed messages never take the server down', async () => {
  const { laptopToken } = await accountWithTwoDevices('crash@example.com');
  const bad = { toString: 1, valueOf: 1 };
  // Before signing in: a token that isn't text.
  const stranger = new WebSocket(srv.wsBase);
  await new Promise((r) => stranger.on('open', r));
  const closed = new Promise((r) => stranger.on('close', r));
  stranger.send(JSON.stringify({ type: 'auth', token: bad }));
  assert.equal(await closed, 4001);
  // After signing in: a device id that isn't text.
  const ws = await connectWs(srv.wsBase, laptopToken);
  await ws.next('hello');
  ws.sendJson({ type: 'session.request', to: bad });
  assert.equal((await ws.next('error')).code, 'bad_message');
  ws.sendJson({ type: 'ping', t: 1 });
  assert.equal((await ws.next('pong')).t, 1);
});
