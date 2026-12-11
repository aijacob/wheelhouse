import express from 'express';
import crypto from 'node:crypto';
import {
  hashPassword, verifyPassword, DUMMY_HASH, randomToken, sha256, signJwt, verifyJwt,
  newTotpSecret, matchTotp, isValidPublicKey, verifyEd25519, endorsementMessage, pairCode,
} from './crypto.js';
import { publicDevice, publicUser, revokedKey } from './db.js';
import { createLimiter } from './ratelimit.js';
import { iceServersFor } from './turn.js';
import { passwordProblem } from './passwords.js';
import { planFor, publicPlans } from './plans.js';
import { createBilling, BillingError } from './billing.js';
import { createStores, StoreError } from './stores.js';
import { securityLog, errorLog } from './log.js';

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

function checkPassword(pw, who) {
  const problem = passwordProblem(pw, who);
  if (problem) fail(400, 'weak_password', problem);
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
  const apiLimiter = createLimiter({ windowMs: 60_000, max: cfg.apiRequestsPerMinute });
  const housekeeping = () => {
    db.purgeExpired();
    db.purgeHistory(cfg.historyMaxAgeMs);
    stores.refreshStale().catch((e) => errorLog('store_refresh_failed', e));
  };
  const purge = setInterval(housekeeping, 3600_000).unref();

  // Account recovery: a device registered after every approved device was
  // removed becomes the approved device only after a waiting period, so a
  // stolen password can't wipe your devices and take over straight away.
  function promoteRecoveries() {
    for (const d of db.dueRecovery()) {
      if (db.countTrusted(d.user_id) > 0) { db.setRecovery(d.id, null); continue; }
      db.trustDevice(d.id, null, null);
      db.logEvent(d.user_id, 'device_recovered', `${d.name} became the approved device after the recovery wait`, null);
      securityLog('device_recovered', { user: d.user_id, device: d.id });
      hub.refreshDevice(db.findDevice(d.id));
      hub.sendTo(d.id, { type: 'device.trusted' });
      hub.notifyUser(d.user_id, { type: 'devices.changed' });
    }
  }
  const recoveryTimer = setInterval(promoteRecoveries, 60_000).unref();

  r.use((req, _res, next) => {
    if (!apiLimiter.take(req.ip)) return next(new HttpError(429, 'rate_limited', 'Too many requests. Slow down and try again in a minute.'));
    next();
  });
  // ---------- billing ----------
  const billing = createBilling({ cfg, db, hub });
  const stores = createStores({ cfg, db, hub });
  housekeeping();
  const wrapBilling = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (e) {
      next(e instanceof BillingError || e instanceof StoreError ? new HttpError(e.status, e.code, e.message) : e);
    }
  };
  const storeLimiter = createLimiter({ windowMs: 10 * 60_000, max: 30 });
  // Store notifications can be larger than ordinary API calls.
  const bigJson = express.json({ limit: '256kb' });
  r.post('/billing/apple/notify', bigJson, wrapBilling(async (req, res) => {
    await stores.appleNotification(req.body);
    res.json({ ok: true });
  }));
  r.post('/billing/google/notify', bigJson, wrapBilling(async (req, res) => {
    await stores.googleNotification(req.body, req.query.token);
    res.json({ ok: true });
  }));
  // Paddle signs the exact bytes, so this route reads the raw body.
  r.post('/billing/webhook', express.raw({ type: '*/*', limit: '256kb' }), wrapBilling((req, res) => {
    billing.handleWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.get('paddle-signature'));
    res.json({ ok: true });
  }));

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

  // TOTP code (each time step usable once) or a single-use recovery code.
  function checkSecondFactor(user, code) {
    const step = matchTotp(sealer.open(user.totp_secret), code);
    if (step !== null) {
      if (user.totp_last_step != null && step <= user.totp_last_step) return false;
      db.setTotpStep(user.id, step);
      return true;
    }
    return useRecoveryCode(user, code);
  }

  async function confirmIdentity(user, { password, totp }) {
    if (!sensitiveLimiter.take(user.id)) fail(429, 'rate_limited', 'Too many attempts');
    if (!(await verifyPassword(String(password || ''), user.pass_hash))) fail(401, 'bad_credentials', 'Password is incorrect');
    if (user.totp_enabled && !checkSecondFactor(user, totp)) fail(401, 'bad_totp', 'Enter a valid code from your authenticator app');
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
    const password = checkPassword(req.body.password, { email, name });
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
      securityLog('login_failed', { reason: 'password', ip: req.ip, user: user?.id ?? null });
      fail(401, 'bad_credentials', 'Email or password is incorrect');
    }
    if (user.totp_enabled) {
      const code = req.body.totp;
      if (!code) fail(401, 'totp_required', 'Enter the code from your authenticator app');
      if (!checkSecondFactor(user, code)) {
        db.logEvent(user.id, 'login_failed', '2fa', req.ip);
        securityLog('login_failed', { reason: '2fa', ip: req.ip, user: user.id });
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
    if (!user) { securityLog('refresh_rejected', { ip: req.ip }); fail(401, 'unauthorized', 'Sign in again'); }
    res.json(await issueTokens(user));
  });

  r.post('/auth/logout', (req, res) => {
    if (req.body.refreshToken) db.dropRefresh(sha256(String(req.body.refreshToken)));
    res.json({ ok: true });
  });

  // ---------- plans ----------
  r.get('/plans', (_req, res) => res.json({ plans: publicPlans() }));

  r.get('/billing/config', (_req, res) => res.json({ ...billing.publicConfig(), stores: stores.publicConfig() }));
  // The phone app reports an App Store or Google Play purchase (or a restore).
  r.post('/billing/store/verify', userAuth, wrapBilling(async (req, res) => {
    if (!storeLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    const user = await stores.verify(req.user, {
      store: String(req.body.store || ''),
      transactionId: req.body.transactionId != null ? String(req.body.transactionId) : undefined,
      purchaseToken: req.body.purchaseToken != null ? String(req.body.purchaseToken) : undefined,
    });
    res.json({ user: publicUser(user) });
  }));
  r.post('/billing/checkout', userAuth, wrapBilling((req, res) => {
    res.json(billing.checkout(req.user, String(req.body.plan || ''), String(req.body.interval || '')));
  }));
  r.post('/billing/change', userAuth, wrapBilling(async (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    await billing.changePlan(req.user, String(req.body.plan || ''), String(req.body.interval || ''));
    db.logEvent(req.user.id, 'plan_change_requested', String(req.body.plan), req.ip);
    res.json({ user: publicUser(db.findUser(req.user.id)) });
  }));
  r.post('/billing/portal', userAuth, wrapBilling(async (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    res.json({ url: await billing.portalUrl(req.user) });
  }));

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
      db.setUserPassword(req.user.id, await hashPassword(checkPassword(req.body.newPassword, req.user)));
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
    const step = matchTotp(sealer.open(req.user.totp_secret), req.body.code);
    if (step === null) fail(400, 'bad_totp', 'That code is not valid');
    db.setTotpStep(req.user.id, step);
    const { codes, hashes } = newRecoveryCodes();
    db.enableTotp(req.user.id, hashes);
    db.logEvent(req.user.id, '2fa_enabled', null, req.ip);
    res.json({ recoveryCodes: codes, user: publicUser(db.findUser(req.user.id)) });
  });

  r.post('/me/2fa/disable', userAuth, async (req, res) => {
    if (!sensitiveLimiter.take(req.user.id)) fail(429, 'rate_limited', 'Too many attempts');
    if (!req.user.totp_enabled) fail(409, 'not_enabled', 'Two-step sign-in is off');
    if (!(await verifyPassword(String(req.body.password || ''), req.user.pass_hash))) fail(401, 'bad_credentials', 'Password is incorrect');
    if (!checkSecondFactor(req.user, req.body.code)) fail(400, 'bad_totp', 'That code is not valid');
    db.disableTotp(req.user.id);
    db.logEvent(req.user.id, '2fa_disabled', null, req.ip);
    res.json({ user: publicUser(db.findUser(req.user.id)) });
  });

  // Deleting the account needs the password (and a code when two-step
  // sign-in is on). Every device is signed out and the data is erased.
  r.delete('/me', userAuth, async (req, res) => {
    await confirmIdentity(req.user, req.body || {});
    // Stop billing first; if that fails, keep the account so it can be retried.
    try { await billing.cancelNow(req.user); await stores.cancelForDeletion(req.user); } catch (e) {
      if (e instanceof BillingError || e instanceof StoreError) fail(e.status, e.code, `Your subscription couldn’t be cancelled, so the account wasn’t deleted. ${e.message}`);
      throw e;
    }
    const devices = db.listDevices(req.user.id);
    db.deleteUser(req.user.id);
    for (const d of devices) hub.revoke(d.id);
    securityLog('account_deleted', { user: req.user.id, ip: req.ip });
    res.json({ ok: true });
  });

  r.get('/me/events', userAuth, (req, res) => res.json({ events: db.listEvents(req.user.id, 100) }));

  // ---------- devices ----------
  const listFor = (userId) => db.listDevices(userId).map((d) => publicDevice(d, hub.isOnline(d.id)));

  r.get('/devices', anyAuth, (req, res) => {
    promoteRecoveries();
    res.json({ devices: listFor(req.user.id), revokedKeys: db.listRevokedDevices(req.user.id).map(revokedKey) });
  });

  r.post('/devices', userAuth, (req, res) => {
    const name = str(req.body.name, { max: 60, name: 'Device name' });
    const platform = String(req.body.platform || '');
    if (!PLATFORMS.has(platform)) fail(400, 'invalid_platform', 'Unknown platform');
    const publicKey = String(req.body.publicKey || '');
    if (!isValidPublicKey(publicKey)) fail(400, 'invalid_key', 'Device key is missing or malformed');
    const plan = planFor(req.user.plan);
    const cap = Math.min(plan.limits.devices, cfg.maxDevicesPerUser);
    if (db.countDevices(req.user.id) >= cap) {
      fail(403, 'plan_devices', `Your ${plan.name} plan includes ${cap} devices. Remove one you no longer use, or change your plan.`);
    }

    const deviceToken = randomToken(32);
    // Only a brand-new account trusts its first device immediately. If the
    // account had approved devices before and none are left, the new device
    // enters the recovery wait instead.
    const noneTrusted = db.countTrusted(req.user.id) === 0;
    const freshAccount = db.countEverTrusted(req.user.id) === 0;
    const trusted = noneTrusted && freshAccount;
    const row0 = db.createDevice({
      userId: req.user.id, name, platform, caps: sanitizeCaps(platform, req.body.caps),
      tokenHash: sha256(deviceToken), publicKey, trusted, requireApproval: !!req.body.requireApproval,
    });
    if (noneTrusted && !freshAccount) db.setRecovery(row0.id, Date.now() + cfg.recoveryDelayMs);
    const row = db.findDevice(row0.id);
    db.logEvent(req.user.id, 'device_added', `${name} (${platform})${trusted ? ' trusted as first device' : row.recovery_until ? ' in recovery wait' : ''}`, req.ip);
    securityLog('device_added', { user: req.user.id, device: row.id, platform, trusted, recovery: !!row.recovery_until, ip: req.ip });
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

  // Who may remove a device:
  // - the device itself (signing out),
  // - an approved device (managing your own devices),
  // - the account owner with their password (and code, if two-step is on).
  //   Without a trusted device, removing an approved one needs this, so a
  //   stolen session token alone can't strip your devices.
  r.delete('/devices/:id', anyAuth, async (req, res) => {
    const d = ownDevice(req);
    const self = req.device && req.device.id === d.id;
    const byTrustedDevice = req.device && req.device.trusted;
    if (req.device && !self && !byTrustedDevice) fail(403, 'forbidden', 'Only an approved device can remove other devices');
    if (!req.device && d.trusted) await confirmIdentity(req.user, req.body || {});
    db.deleteDevice(d.id);
    securityLog('device_removed', { user: req.user.id, device: d.id, by: req.device?.id ?? 'password', ip: req.ip });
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

  // Relay credentials only for approved devices: an unapproved sign-up gets
  // STUN only and can't use the TURN server as a free proxy.
  r.get('/ice', deviceAuth, (req, res) => res.json({ iceServers: iceServersFor(cfg, req.device.id, { turn: !!req.device.trusted }) }));

  // ---------- errors ----------
  r.use((req, _res, next) => next(new HttpError(404, 'not_found', 'Not found')));
  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Malformed JSON' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Request too large' });
    if (!(err instanceof HttpError)) {
      errorLog('api_error', err, { path: req.path, method: req.method });
      return res.status(500).json({ error: 'server_error', message: 'Something went wrong' });
    }
    if ([401, 403, 429].includes(err.status)) securityLog('denied', { status: err.status, code: err.code, path: req.path, ip: req.ip });
    res.status(err.status).json({ error: err.code, message: err.message });
  });

  r.close = () => { clearInterval(purge); clearInterval(recoveryTimer); apiLimiter.stop(); [ipLimiter, emailLimiter, signupLimiter, sensitiveLimiter].forEach((l) => l.stop()); };
  return r;
}
