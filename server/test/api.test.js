import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client, newKeys, signupAndDevice } from './helpers.js';
import { totpAt, endorsementMessage, pairCode } from '../src/crypto.js';

let srv, api;
before(async () => { srv = await startServer(); api = client(srv.base); });
after(() => srv.close());

test('signup validates input and rejects duplicates', async () => {
  assert.equal((await api.post('/auth/signup', { email: 'bad', password: 'longenoughpw' })).status, 400);
  assert.equal((await api.post('/auth/signup', { email: 'a@b.co', password: 'short' })).error, 'weak_password');
  const ok = await api.post('/auth/signup', { email: 'Dup@Example.com', password: 'longenoughpw' });
  assert.equal(ok.status, 201);
  assert.equal(ok.user.email, 'dup@example.com');
  assert.equal((await api.post('/auth/signup', { email: 'dup@example.com', password: 'longenoughpw' })).error, 'email_taken');
});

test('login, refresh rotation and logout', async () => {
  await api.post('/auth/signup', { email: 'rot@example.com', password: 'longenoughpw' });
  assert.equal((await api.post('/auth/login', { email: 'rot@example.com', password: 'wrongwrongwrong' })).status, 401);
  const l = await api.post('/auth/login', { email: 'ROT@example.com', password: 'longenoughpw' });
  assert.equal(l.status, 200);
  assert.equal((await api.get('/me', { token: l.accessToken })).user.email, 'rot@example.com');

  const r1 = await api.post('/auth/refresh', { refreshToken: l.refreshToken });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.refreshToken, l.refreshToken);
  // The old refresh token is single use.
  assert.equal((await api.post('/auth/refresh', { refreshToken: l.refreshToken })).status, 401);

  await api.post('/auth/logout', { refreshToken: r1.refreshToken });
  assert.equal((await api.post('/auth/refresh', { refreshToken: r1.refreshToken })).status, 401);
  assert.equal((await api.get('/me', { token: 'garbage' })).status, 401);
});

test('first device is trusted, later devices need a signed approval', async () => {
  const a = await signupAndDevice(api, 'trust@example.com');
  assert.equal(a.device.trusted, true);
  assert.equal(a.pairCode, pairCode(a.keys.pub));

  const phoneKeys = newKeys();
  const phone = await api.post('/devices', { name: 'Phone', platform: 'android', publicKey: phoneKeys.pub,
    caps: { host: true, control: true, input: 'touch', files: true, apps: true } }, { token: a.accessToken });
  assert.equal(phone.status, 201);
  assert.equal(phone.device.trusted, false);

  // An untrusted device cannot approve, and a bad signature is refused.
  const self = await api.post(`/devices/${phone.device.id}/approve`, { signature: phoneKeys.sign('x') }, { device: phone.deviceToken });
  assert.equal(self.error, 'not_trusted');
  const bad = await api.post(`/devices/${phone.device.id}/approve`, { signature: a.keys.sign('wrong message') }, { device: a.deviceToken });
  assert.equal(bad.error, 'bad_signature');
  // The user's password-based token alone cannot approve.
  const viaUser = await api.post(`/devices/${phone.device.id}/approve`, { signature: 'x' }, { token: a.accessToken });
  assert.equal(viaUser.status, 401);

  const sig = a.keys.sign(endorsementMessage(phone.device.id, phoneKeys.pub));
  const ok = await api.post(`/devices/${phone.device.id}/approve`, { signature: sig }, { device: a.deviceToken });
  assert.equal(ok.device.trusted, true);
  assert.equal(ok.device.endorsedBy, a.device.id);
});

test('devices are isolated per account', async () => {
  const a = await signupAndDevice(api, 'iso-a@example.com');
  const b = await signupAndDevice(api, 'iso-b@example.com');
  const list = await api.get('/devices', { token: a.accessToken });
  assert.deepEqual(list.devices.map((d) => d.id), [a.device.id]);
  assert.equal((await api.patch(`/devices/${b.device.id}`, { name: 'pwned' }, { token: a.accessToken })).status, 404);
  assert.equal((await api.del(`/devices/${b.device.id}`, { token: a.accessToken })).status, 404);
  assert.equal((await api.post(`/devices/${b.device.id}/approve`, { signature: 'x' }, { device: a.deviceToken })).status, 404);
});

test('device registration validates key and platform; web devices cannot host', async () => {
  const s = await api.post('/auth/signup', { email: 'val@example.com', password: 'longenoughpw' });
  assert.equal((await api.post('/devices', { name: 'x', platform: 'windows', publicKey: 'nope' }, { token: s.accessToken })).error, 'invalid_key');
  assert.equal((await api.post('/devices', { name: 'x', platform: 'toaster', publicKey: newKeys().pub }, { token: s.accessToken })).error, 'invalid_platform');
  const web = await api.post('/devices', { name: 'Chrome', platform: 'web', publicKey: newKeys().pub, caps: { host: true, input: 'desktop' } }, { token: s.accessToken });
  assert.equal(web.device.caps.host, false);
  assert.equal(web.device.caps.input, 'none');
});

test('two-step sign-in with TOTP and recovery codes', async () => {
  const s = await api.post('/auth/signup', { email: 'totp@example.com', password: 'longenoughpw' });
  assert.equal((await api.post('/me/2fa/setup', { password: 'nope' }, { token: s.accessToken })).status, 401);
  const setup = await api.post('/me/2fa/setup', { password: 'longenoughpw' }, { token: s.accessToken });
  assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\//);
  const step = Math.floor(Date.now() / 30000);
  const en = await api.post('/me/2fa/enable', { code: totpAt(setup.secret, step) }, { token: s.accessToken });
  assert.equal(en.recoveryCodes.length, 10);
  assert.equal(en.user.twoFactor, true);

  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw' })).error, 'totp_required');
  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: '000000' })).error, 'bad_totp');
  // The code used to turn it on can't be replayed to sign in.
  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: totpAt(setup.secret, step) })).error, 'bad_totp');
  const ok = await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: totpAt(setup.secret, step + 1) });
  assert.equal(ok.status, 200);
  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: totpAt(setup.secret, step + 1) })).error, 'bad_totp');

  const rc = en.recoveryCodes[0];
  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: rc })).status, 200);
  // Recovery codes are single use.
  assert.equal((await api.post('/auth/login', { email: 'totp@example.com', password: 'longenoughpw', totp: rc })).status, 401);

  // The secret is stored encrypted, never in plain text.
  const row = srv.db.findUserByEmail('totp@example.com');
  assert.ok(!row.totp_secret.includes(setup.secret));
});

test('password change revokes old sessions', async () => {
  const s = await api.post('/auth/signup', { email: 'pw@example.com', password: 'longenoughpw' });
  const r = await api.patch('/me', { currentPassword: 'longenoughpw', newPassword: 'evenlongerpassword' }, { token: s.accessToken });
  assert.equal(r.status, 200);
  assert.ok(r.refreshToken);
  assert.equal((await api.post('/auth/refresh', { refreshToken: s.refreshToken })).status, 401);
  assert.equal((await api.post('/auth/login', { email: 'pw@example.com', password: 'evenlongerpassword' })).status, 200);
});

test('ICE servers include short-lived TURN credentials', async () => {
  const a = await signupAndDevice(api, 'ice@example.com');
  const ice = await api.get('/ice', { device: a.deviceToken });
  const turn = ice.iceServers.find((s) => s.username);
  assert.ok(turn.credential);
  const expiry = Number(turn.username.split(':')[0]);
  assert.ok(expiry > Date.now() / 1000);
});

test('login is rate limited', async () => {
  await api.post('/auth/signup', { email: 'rl@example.com', password: 'longenoughpw' });
  let last;
  for (let i = 0; i < 12; i++) last = await api.post('/auth/login', { email: 'rl@example.com', password: 'wrong-password-x' });
  assert.equal(last.status, 429);
});

test('password policy rejects common and personal passwords', async () => {
  assert.match((await api.post('/auth/signup', { email: 'pp@example.com', password: 'password123' })).message, /too common/);
  assert.match((await api.post('/auth/signup', { email: 'johnsmith@example.com', password: 'johnsmith2026' })).message, /email address/);
  assert.match((await api.post('/auth/signup', { email: 'pp2@example.com', password: 'aaaaaaaaaaaa' })).message, /repeating/);
  assert.equal((await api.post('/auth/signup', { email: 'pp3@example.com', password: 'brass lanterns at dawn' })).status, 201);
});

test('removing an approved device needs a trusted device or the password', async () => {
  const a = await signupAndDevice(api, 'rm@example.com');
  const k = newKeys();
  const p = await api.post('/devices', { name: 'Phone', platform: 'android', publicKey: k.pub, caps: { host: true, input: 'touch' } }, { token: a.accessToken });
  // An unapproved device can't remove the approved laptop.
  assert.equal((await api.del(`/devices/${a.device.id}`, { device: p.deviceToken })).status, 403);
  // A session token alone isn't enough either.
  assert.equal((await api.del(`/devices/${a.device.id}`, { token: a.accessToken })).error, 'bad_credentials');
  // The approved laptop can remove the phone without a password.
  assert.equal((await api.del(`/devices/${p.device.id}`, { device: a.deviceToken })).status, 200);
  assert.equal((await api.del(`/devices/${a.device.id}`, { token: a.accessToken, body: { password: 'correct horse battery' } })).status, 200);
});

test('relay credentials go to approved devices only', async () => {
  const a = await signupAndDevice(api, 'turn2@example.com');
  const k = newKeys();
  const p = await api.post('/devices', { name: 'New', platform: 'android', publicKey: k.pub }, { token: a.accessToken });
  assert.ok((await api.get('/ice', { device: a.deviceToken })).iceServers.some((x) => x.username));
  assert.ok(!(await api.get('/ice', { device: p.deviceToken })).iceServers.some((x) => x.username));
});

test('deleting the account needs the password and erases everything', async () => {
  const a = await signupAndDevice(api, 'gone@example.com');
  assert.equal((await api.del('/me', { token: a.accessToken, body: { password: 'wrong password here' } })).error, 'bad_credentials');
  assert.equal((await api.del('/me', { token: a.accessToken, body: { password: 'correct horse battery' } })).status, 200);
  assert.equal((await api.get('/me', { token: a.accessToken })).status, 401);
  assert.equal((await api.get('/devices', { device: a.deviceToken })).status, 401);
  assert.equal((await api.post('/auth/refresh', { refreshToken: a.refreshToken })).status, 401);
  assert.equal((await api.post('/auth/login', { email: 'gone@example.com', password: 'correct horse battery' })).status, 401);
  // The address can be used again.
  assert.equal((await api.post('/auth/signup', { email: 'gone@example.com', password: 'correct horse battery', name: 'Again' })).status, 201);
});

test('installers are served from DOWNLOADS_DIR and /download picks one', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-dl-'));
  fs.writeFileSync(path.join(dir, 'Wheelhouse-Setup.exe'), 'MZ');
  const s = await startServer({ DOWNLOADS_DIR: dir, DOWNLOAD_WINDOWS_URL: '/downloads/Wheelhouse-Setup.exe' });
  try {
    const r = await fetch(`${s.base}/download?for=windows`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/downloads/Wheelhouse-Setup.exe');
    const f = await fetch(`${s.base}/downloads/Wheelhouse-Setup.exe`);
    assert.equal(f.status, 200);
    assert.equal(await f.text(), 'MZ');
    assert.equal(f.headers.get('content-disposition'), 'attachment');
    assert.equal((await fetch(`${s.base}/downloads/../package.json`)).status, 404);
    // No Mac installer set: falls back to the guess from the browser (Windows here).
    assert.equal((await fetch(`${s.base}/download?for=macos`, { redirect: 'manual' })).headers.get('location'), '/downloads/Wheelhouse-Setup.exe');
  } finally { s.close(); }
});
