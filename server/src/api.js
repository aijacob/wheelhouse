import express from 'express';
import crypto from 'node:crypto';
import {
  hashPassword, verifyPassword, DUMMY_HASH, randomToken, sha256, signJwt, verifyJwt,
  newTotpSecret, verifyTotp, isValidPublicKey, verifyEd25519, endorsementMessage, pairCode,
} from './crypto.js';
import { publicDevice, publicUser, revokedKey } from './db.js';
import { createLimiter } from './ratelimit.js';
import { iceServersFor } from './turn.js';

const ACCESS_TTL = 15 * 60;
const REFRESH_TTL_MS = 60 * 24 * 3600 * 1000;
const PLATFORMS = new Set(['windows', 'macos', 'linux', 'android', 'ios', 'web']);
const INPUTS = new Set(['desktop', 'touch', 'none']);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new HttpError(status, code, message); };

const str = (v, { min = 1, max = 200, name = 'value' } = {}) => {
  if (typeof v !== 'string') fail(400, 'invalid_input', `${name} is required`);
  const s = v.trim();
  if (s.length < min || s.length > max) fail(400, 'invalid_input', `${name} must be ${min}-${max} characters`);
  return s;
};

function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) fail(400, 'weak_password', 'Password must be at least 10 characters');
  if (pw.length > 256) fail(400, 'invalid_input', 'Password is too long');
  return pw;
}

function sanitizeCaps(platform, caps = {}) {
  const c = {
    host: !!caps.host,
    control: caps.control !== false,
    input: INPUTS.has(caps.input) ? caps.input : 'none',
    clipboard: !!caps.clipboard,
    files: !!caps.files,
    apps: !!caps.apps,
  };
  if (platform === 'web') Object.assign(c, { host: false, input: 'none', clipboard: false, files: false, apps: false });
  if (platform === 'ios' && c.input !== 'none') c.input = 'none';
  if (!c.host) c.input = 'none';
  return c;
}

export function createApi({ cfg, db, hub, sealer }) {
  const r = express.Router();
  const ipLimiter = createLimiter({ windowMs: 10 * 60_000, max: 30 });
  const emailLimiter = createLimiter({ windowMs: 10 * 60_000, max: 10 });
  const signupLimiter = createLimiter({ windowMs: 60 * 60_000, max: cfg.signupsPerHourPerIp });
  const sensitiveLimiter = createLimiter({ windowMs: 10 * 60_000, max: 20 });
  const purge = setInterval(() => db.purgeExpired(), 3600_000).unref();

  r.use(express.json({ limit: '32kb' }));

  // ---------- auth helpers ----------
  async function issueTokens(user) {
    const refreshToken = randomToken(32);
    db.addRefresh(sha256(refreshToken), user.id, REFRESH_TTL_MS);
    return {
      user: publicUser(user),
      accessToken: signJwt({ sub: user.id, typ: 'access' }, cfg.jwtSecret, ACCESS_TTL),
      refreshToken,
      accessExpiresIn: ACCESS_TTL,
    };
  }

  function authenticate(req, { allowUser = true, allowDevice = false } = {}) {
    const h = req.get('authorization') || '';
    const [scheme, token] = h.split(' ');
    if (allowUser && scheme === 'Bearer') {
      const p = verifyJwt(token, cfg.jwtSecret);
      if (p?.typ === 'access') {
        const user = db.findUser(p.sub);
        if (user) return { user, device: null };
      }
    }
    if (allowDevice && scheme === 'Device') {
      const device = db.findDeviceByTokenHash(sha256(token));
      if (device) return { user: db.findUser(device.user_id), device };
    }
    fail(401, 'unauthorized', 'Sign in again');
  }
  const userAuth = (req, _res, next) => { Object.assign(req, authenticate(req)); next(); };
  const anyAuth = (req, _res, next) => { Object.assign(req, authenticate(req, { allowDevice: true })); next(); };
  const deviceAuth = (req, _res, next) => { Object.assign(req, authenticate(req, { allowUser: false, allowDevice: true })); next(); };

  const ownDevice = (req) => {
    const d = db.findDevice(req.params.id);
    if (!d || d.user_id !== req.user.id) fail(404, 'not_found', 'Device not found');
    return d;
  };

  function useRecoveryCode(user, code) {
    const hashes = JSON.parse(user.recovery_codes || '[]');
    const h = sha256(String(code).trim().toLowerCase());
    const i = hashes.indexOf(h);
    if (i < 0) return false;
    hashes.splice(i, 1);
    db.setRecoveryCodes(user.id, hashes);
    return true;
  }

  function newRecoveryCodes() {
    const codes = Array.from({ length: 10 }, () => {
      const s = crypto.randomBytes(6).toString('hex');
      return `${s.slice(0, 6)}-${s.slice(6)}`;
    });
    return { codes, hashes: codes.map(sha256) };
  }

  // ---------- auth ----------
  r.post('/auth/signup', async (req, res) => {
    if (!cfg.allowSignup) fail(403, 'signup_closed', 'Sign-ups are closed');
    if (!signupLimiter.take(req.ip)) fail(429, 'rate_limited', 'Too many sign-ups from this network. Try later.');
    const email = str(req.body.email, { max: 254, name: 'Email' }).toLowerCase();
    if (!EMAIL_RE.test(email)) fail(400, 'invalid_email', 'Enter a valid email address');
    const name = str(req.body.name ?? email.split('@')[0], { max: 60, name: 'Name' });
    const password = checkPassword(req.body.password);
    if (db.findUserByEmail(email)) fail(409, 'email_taken', 'An account with this email already exists');
    const user = db.createUser({ email, name, passHash: await hashPassword(password) });
    db.logEvent(user.id, 'signup', null, req.ip);
    res.status(201).json(await issueTokens(user));
  });

  r.post('/auth/login', async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!ipLimiter.take(req.ip) || !emailLimiter.take(email)) {
      fail(429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.');
    }
    const user = db.findUserByEmail(email);
    const ok = await verifyPassword(String(req.body.password || ''), user?.pass_hash || DUMMY_HASH);
    if (!user || !ok) {
      if (user) db.logEvent(user.id, 'login_failed', 'password', req.ip);
      fail(401, 'bad_credentials', 'Email or password is incorrect');
    }
    if (user.totp_enabled) {
      const code = req.body.totp;
      if (!code) fail(401, 'totp_required', 'Enter the code from your authenticator app');
      const secret = sealer.open(user.totp_secret);
      if (!verifyTotp(secret, code) && !useRecoveryCode(user, code)) {
        db.logEvent(user.id, 'login_failed', '2fa', req.ip);
        fail(401, 'bad_totp', 'That code is not valid');
      }
    }
    emailLimiter.reset(email);
    db.logEvent(user.id, 'login', null, req.ip);
    res.json(await issueTokens(user));
  });

  r.post('/auth/refresh', async (req, res) => {
    const row = db.takeRefresh(sha256(String(req.body.refreshToken || '')));
    const user = row && db.findUser(row.user_id);
    if (!user) fail(401, 'unauthorized', 'Sign in again');
    res.json(await issueTokens(user));
  });

  r.post('/auth/logout', (req, res) => {
    if (req.body.refreshToken) db.dropRefresh(sha256(String(req.body.refreshToken)));
    res.json({ ok: true });
  });

  // ---------- account ----------
  r.get('/me', userAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  r.patch('/me', userAuth, async (req, res) => {
    if (req.body.name !== undefined) db.setUserName(req.user.id, str(req.body.name, { max: 60, name: 'Name' }));
    let tokens = null;
    if (req.body.newPassword !== undefined) {
      if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
      if (!(await verifyPassword(String(req.body.currentPassword || ''), req.user.pass_hash))) {
        fail(401, 'bad_credentials', 'Current password is incorrect');
      }
      db.setUserPassword(req.user.id, await hashPassword(checkPassword(req.body.newPassword)));
      db.dropAllRefresh(req.user.id);
      db.logEvent(req.user.id, 'password_changed', null, req.ip);
      tokens = await issueTokens(db.findUser(req.user.id));
    }
    res.json({ user: publicUser(db.findUser(req.user.id)), ...(tokens || {}) });
  });

  r.post('/me/2fa/setup', userAuth, async (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    if (req.user.totp_enabled) fail(409, 'already_enabled', 'Two-step sign-in is already on');
    if (!(await verifyPassword(String(req.body.password || ''), req.user.pass_hash))) {
      fail(401, 'bad_credentials', 'Password is incorrect');
    }
    const secret = newTotpSecret();
    db.setTotpSecret(req.user.id, sealer.seal(secret));
    const label = encodeURIComponent(`Wheelhouse:${req.user.email}`);
    res.json({ secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=Wheelhouse&algorithm=SHA1&digits=6&period=30` });
  });

  r.post('/me/2fa/enable', userAuth, (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    if (!req.user.totp_secret || req.user.totp_enabled) fail(409, 'no_setup', 'Start setup first');
    if (!verifyTotp(sealer.open(req.user.totp_secret), req.body.code)) fail(400, 'bad_totp', 'That code is not valid');
    const { codes, hashes } = newRecoveryCodes();
    db.enableTotp(req.user.id, hashes);
    db.logEvent(req.user.id, '2fa_enabled', null, req.ip);
    res.json({ recoveryCodes: codes, user: publicUser(db.findUser(req.user.id)) });
  });

  r.post('/me/2fa/disable', userAuth, async (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    if (!req.user.totp_enabled) fail(409, 'not_enabled', 'Two-step sign-in is off');
    if (!(await verifyPassword(String(req.body.password || ''), req.user.pass_hash))) fail(401, 'bad_credentials', 'Password is incorrect');
    const secret = sealer.open(req.user.totp_secret);
    if (!verifyTotp(secret, req.body.code) && !useRecoveryCode(req.user, req.body.code)) fail(400, 'bad_totp', 'That code is not valid');
    db.disableTotp(req.user.id);
    db.logEvent(req.user.id, '2fa_disabled', null, req.ip);
    res.json({ user: publicUser(db.findUser(req.user.id)) });
  });

  r.get('/me/events', userAuth, (req, res) => res.json({ events: db.listEvents(req.user.id, 100) }));

  // ---------- devices ----------
  const listFor = (userId) => db.listDevices(userId).map((d) => publicDevice(d, hub.isOnline(d.id)));

  r.get('/devices', anyAuth, (req, res) => res.json({
    devices: listFor(req.user.id),
    revokedKeys: db.listRevokedDevices(req.user.id).map(revokedKey),
  }));

  r.post('/devices', userAuth, (req, res) => {
    const name = str(req.body.name, { max: 60, name: 'Device name' });
    const platform = String(req.body.platform || '');
    if (!PLATFORMS.has(platform)) fail(400, 'invalid_platform', 'Unknown platform');
    const publicKey = String(req.body.publicKey || '');
    if (!isValidPublicKey(publicKey)) fail(400, 'invalid_key', 'Device key is missing or malformed');
    if (db.countDevices(req.user.id) >= cfg.maxDevicesPerUser) fail(403, 'device_limit', 'Device limit reached. Remove an old device first.');

    const deviceToken = randomToken(32);
    const trusted = db.countTrusted(req.user.id) === 0;
    const row = db.createDevice({
      userId: req.user.id, name, platform, caps: sanitizeCaps(platform, req.body.caps),
      tokenHash: sha256(deviceToken), publicKey, trusted, requireApproval: !!req.body.requireApproval,
    });
    db.logEvent(req.user.id, 'device_added', `${name} (${platform})${trusted ? ' trusted as first device' : ''}`, req.ip);
    const device = publicDevice(row, false);
    hub.notifyUser(req.user.id, { type: 'devices.changed' });
    if (!trusted) hub.notifyUser(req.user.id, { type: 'device.pending', device });
    res.status(201).json({ device, deviceToken, pairCode: pairCode(publicKey) });
  });

  // A device updates its own capabilities (after an app update) and its own
  // access switches (from the tray menu on a computer).
  r.patch('/devices/self', deviceAuth, (req, res) => {
    const platform = PLATFORMS.has(req.body.platform) ? req.body.platform : req.device.platform;
    db.updateDeviceCaps(req.device.id, sanitizeCaps(platform, req.body.caps ?? JSON.parse(req.device.caps)), platform);
    const d = req.device;
    db.updateDevice(d.id, {
      name: req.body.name !== undefined ? str(req.body.name, { max: 60, name: 'Device name' }) : d.name,
      requireApproval: req.body.requireApproval !== undefined ? !!req.body.requireApproval : !!d.require_approval,
      allowControl: req.body.allowControl !== undefined ? !!req.body.allowControl : !!d.allow_control,
    });
    const row = db.findDevice(req.device.id);
    hub.refreshDevice(row);
    hub.notifyUser(req.user.id, { type: 'devices.changed' });
    res.json({ device: publicDevice(row, hub.isOnline(row.id)) });
  });

  r.patch('/devices/:id', userAuth, (req, res) => {
    const d = ownDevice(req);
    const next = {
      name: req.body.name !== undefined ? str(req.body.name, { max: 60, name: 'Device name' }) : d.name,
      requireApproval: req.body.requireApproval !== undefined ? !!req.body.requireApproval : !!d.require_approval,
      allowControl: req.body.allowControl !== undefined ? !!req.body.allowControl : !!d.allow_control,
    };
    db.updateDevice(d.id, next);
    const row = db.findDevice(d.id);
    hub.refreshDevice(row);
    hub.notifyUser(req.user.id, { type: 'devices.changed' });
    res.json({ device: publicDevice(row, hub.isOnline(row.id)) });
  });

  // A trusted device vouches for a new one after the user has compared the
  // 8-digit code on both screens. The signature binds the approver's key to
  // the new device's key, so the server cannot forge an approval.
  r.post('/devices/:id/approve', deviceAuth, (req, res) => {
    if (!req.device.trusted) fail(403, 'not_trusted', 'Only an approved device can approve others');
    const target = ownDevice(req);
    if (target.trusted) return res.json({ device: publicDevice(target, hub.isOnline(target.id)) });
    const sig = String(req.body.signature || '');
    if (!verifyEd25519(req.device.public_key, endorsementMessage(target.id, target.public_key), sig)) {
      fail(400, 'bad_signature', 'Approval signature did not verify');
    }
    db.trustDevice(target.id, req.device.id, sig);
    db.logEvent(req.user.id, 'device_approved', `${target.name} approved by ${req.device.name}`, req.ip);
    const row = db.findDevice(target.id);
    hub.refreshDevice(row);
    hub.sendTo(target.id, { type: 'device.trusted' });
    hub.notifyUser(req.user.id, { type: 'devices.changed' });
    res.json({ device: publicDevice(row, hub.isOnline(row.id)) });
  });

  r.delete('/devices/:id', anyAuth, (req, res) => {
    const d = ownDevice(req);
    // A device can remove itself (sign out); removing others needs the user.
    if (req.device && req.device.id !== d.id) fail(403, 'forbidden', 'Sign in as the account owner to remove other devices');
    db.deleteDevice(d.id);
    hub.revoke(d.id);
    db.logEvent(req.user.id, 'device_removed', d.name, req.ip);
    hub.notifyUser(req.user.id, { type: 'devices.changed' });
    res.json({ ok: true });
  });

  r.get('/sessions', userAuth, (req, res) => {
    res.json({
      sessions: db.listSessions(req.user.id, 100).map((s) => ({
        id: s.id, from: s.from_device, fromName: s.from_name, to: s.to_device, toName: s.to_name,
        mode: s.mode, status: s.status, startedAt: s.started_at, endedAt: s.ended_at, endReason: s.end_reason,
      })),
    });
  });

  r.get('/ice', anyAuth, (req, res) => res.json({ iceServers: iceServersFor(cfg, req.device?.id || req.user.id) }));

  // ---------- errors ----------
  r.use((req, _res, next) => next(new HttpError(404, 'not_found', 'Not found')));
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Malformed JSON' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Request too large' });
    if (!(err instanceof HttpError)) {
      console.error('[api]', err);
      return res.status(500).json({ error: 'server_error', message: 'Something went wrong' });
    }
    res.status(err.status).json({ error: err.code, message: err.message });
  });

  r.close = () => { clearInterval(purge); [ipLimiter, emailLimiter, signupLimiter, sensitiveLimiter].forEach((l) => l.stop()); };
  return r;
}
