import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { planInfo } from './plans.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name            TEXT NOT NULL,
  pass_hash       TEXT NOT NULL,
  totp_secret     TEXT,              -- AES-256-GCM encrypted with DATA_KEY
  totp_enabled    INTEGER NOT NULL DEFAULT 0,
  totp_last_step  INTEGER,           -- last accepted TOTP time step (blocks replay)
  recovery_codes  TEXT,              -- JSON array of sha256 hashes
  created_at      INTEGER NOT NULL,
  plan            TEXT NOT NULL DEFAULT 'free',   -- free | plus | pro (see plans.js)
  plan_status     TEXT,              -- billing status of a paid plan (active, past_due, ...)
  plan_renews_at  INTEGER,
  plan_cancels_at INTEGER,
  billing_customer     TEXT,         -- Paddle customer id
  billing_subscription TEXT,         -- Paddle subscription id
  billing_updated_at   INTEGER,      -- unused since subscriptions moved to their own table
  plan_source     TEXT,              -- where the current paid plan is billed: paddle | apple | google
  plan_product    TEXT               -- product of that subscription (store product id, or plan.interval for Paddle)
);

-- Every paid subscription, whichever store sold it. users.plan caches the
-- best live one (see entitlements.js).
CREATE TABLE IF NOT EXISTS subscriptions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source       TEXT NOT NULL,        -- paddle | apple | google
  external_id  TEXT NOT NULL,        -- Paddle subscription id, Apple original transaction id, Google purchase token
  product      TEXT,
  plan         TEXT NOT NULL,
  status       TEXT NOT NULL,        -- active | grace | past_due | billing_retry | on_hold | paused | pending | canceled | expired | revoked | replaced
  renews_at    INTEGER,
  cancels_at   INTEGER,
  expires_at   INTEGER,
  environment  TEXT,
  updated_at   INTEGER NOT NULL,
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);

-- Billing webhook events already applied, so a replayed event does nothing.
CREATE TABLE IF NOT EXISTS billing_events (
  id           TEXT PRIMARY KEY,
  received_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);

CREATE TABLE IF NOT EXISTS devices (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  platform          TEXT NOT NULL,
  caps              TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  public_key        TEXT NOT NULL,     -- Ed25519 raw public key, base64url
  trusted           INTEGER NOT NULL DEFAULT 0,
  endorsed_by       TEXT,              -- device id that approved this one
  endorsement       TEXT,              -- approver's Ed25519 signature, base64url
  require_approval  INTEGER NOT NULL DEFAULT 0,
  allow_control     INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  last_seen_at      INTEGER,
  recovery_until    INTEGER,         -- account recovery: becomes trusted at this time
                                     -- if no other device is approved by then
  revoked_at        INTEGER          -- removed devices are kept as tombstones so
                                     -- approval chains stay verifiable
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_device  TEXT NOT NULL,
  to_device    TEXT NOT NULL,
  mode         TEXT NOT NULL,
  status       TEXT NOT NULL,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  end_reason   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, started_at);

CREATE TABLE IF NOT EXISTS security_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  detail      TEXT,
  ip          TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_user ON security_events(user_id, created_at);
`;

const now = () => Date.now();

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);

  // Columns added after the first release. Each statement is a fixed string.
  const hasColumn = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?');
  const migrations = [
    ['users', 'totp_last_step', 'ALTER TABLE users ADD COLUMN totp_last_step INTEGER'],
    ['devices', 'recovery_until', 'ALTER TABLE devices ADD COLUMN recovery_until INTEGER'],
    ['users', 'plan', "ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free'"],
    ['users', 'plan_status', 'ALTER TABLE users ADD COLUMN plan_status TEXT'],
    ['users', 'plan_renews_at', 'ALTER TABLE users ADD COLUMN plan_renews_at INTEGER'],
    ['users', 'plan_cancels_at', 'ALTER TABLE users ADD COLUMN plan_cancels_at INTEGER'],
    ['users', 'billing_customer', 'ALTER TABLE users ADD COLUMN billing_customer TEXT'],
    ['users', 'billing_subscription', 'ALTER TABLE users ADD COLUMN billing_subscription TEXT'],
    ['users', 'billing_updated_at', 'ALTER TABLE users ADD COLUMN billing_updated_at INTEGER'],
    ['users', 'plan_source', 'ALTER TABLE users ADD COLUMN plan_source TEXT'],
    ['users', 'plan_product', 'ALTER TABLE users ADD COLUMN plan_product TEXT'],
  ];
  for (const [table, column, sql] of migrations) {
    if (!hasColumn.get(table, column)) db.exec(sql);
  }

  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    setPlanCache: db.prepare('UPDATE users SET plan = ?, plan_source = ?, plan_product = ?, plan_status = ?, plan_renews_at = ?, plan_cancels_at = ? WHERE id = ?'),
    setPaddleIds: db.prepare('UPDATE users SET billing_customer = coalesce(?, billing_customer), billing_subscription = coalesce(?, billing_subscription) WHERE id = ?'),
    upsertSub: db.prepare(`INSERT INTO subscriptions (user_id, source, external_id, product, plan, status, renews_at, cancels_at, expires_at, environment, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT (source, external_id) DO UPDATE SET
                             product = excluded.product, plan = excluded.plan, status = excluded.status, renews_at = excluded.renews_at,
                             cancels_at = excluded.cancels_at, expires_at = excluded.expires_at, environment = excluded.environment,
                             updated_at = excluded.updated_at
                           WHERE excluded.updated_at >= subscriptions.updated_at`),
    subByExternal: db.prepare('SELECT * FROM subscriptions WHERE source = ? AND external_id = ?'),
    subsByUser: db.prepare('SELECT * FROM subscriptions WHERE user_id = ? ORDER BY updated_at DESC'),
    setSubStatus: db.prepare('UPDATE subscriptions SET status = ?, updated_at = ? WHERE source = ? AND external_id = ?'),
    staleStoreSubs: db.prepare(`SELECT * FROM subscriptions WHERE source IN ('apple', 'google')
                                AND status IN ('active', 'grace', 'past_due') AND expires_at IS NOT NULL AND expires_at < ? LIMIT ?`),
    userBySubscription: db.prepare('SELECT * FROM users WHERE billing_subscription = ?'),
    userByCustomer: db.prepare('SELECT * FROM users WHERE billing_customer = ?'),
    insertBillingEvent: db.prepare('INSERT OR IGNORE INTO billing_events (id, received_at) VALUES (?, ?)'),
    purgeBillingEvents: db.prepare('DELETE FROM billing_events WHERE received_at < ?'),
    insertUser: db.prepare('INSERT INTO users (id, email, name, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)'),
    updateUserName: db.prepare('UPDATE users SET name = ? WHERE id = ?'),
    updateUserPass: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
    setTotpSecret: db.prepare('UPDATE users SET totp_secret = ?, totp_enabled = 0, recovery_codes = NULL WHERE id = ?'),
    enableTotp: db.prepare('UPDATE users SET totp_enabled = 1, recovery_codes = ? WHERE id = ?'),
    setTotpStep: db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?'),
    disableTotp: db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, recovery_codes = NULL WHERE id = ?'),
    setRecovery: db.prepare('UPDATE users SET recovery_codes = ? WHERE id = ?'),

    insertRefresh: db.prepare('INSERT INTO refresh_tokens (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'),
    refreshByHash: db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?'),
    deleteRefresh: db.prepare('DELETE FROM refresh_tokens WHERE token_hash = ?'),
    deleteUserRefresh: db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?'),
    purgeRefresh: db.prepare('DELETE FROM refresh_tokens WHERE expires_at < ?'),
    purgeEvents: db.prepare('DELETE FROM security_events WHERE created_at < ?'),
    purgeSessions: db.prepare("DELETE FROM sessions WHERE started_at < ? AND ended_at IS NOT NULL"),
    deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),

    insertDevice: db.prepare(`INSERT INTO devices (id, user_id, name, platform, caps, token_hash, public_key, trusted, require_approval, allow_control, created_at)
                              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`),
    devicesByUser: db.prepare('SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at'),
    revokedByUser: db.prepare('SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NOT NULL ORDER BY created_at'),
    countDevices: db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND revoked_at IS NULL'),
    countTrusted: db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND trusted = 1 AND revoked_at IS NULL'),
    countEverTrusted: db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND trusted = 1'),
    setDeviceRecovery: db.prepare('UPDATE devices SET recovery_until = ? WHERE id = ?'),
    dueRecovery: db.prepare(`SELECT * FROM devices WHERE recovery_until IS NOT NULL AND recovery_until <= ?
                             AND trusted = 0 AND revoked_at IS NULL ORDER BY recovery_until`),
    deviceById: db.prepare('SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL'),
    deviceByToken: db.prepare('SELECT * FROM devices WHERE token_hash = ?'),
    updateDevice: db.prepare('UPDATE devices SET name = ?, require_approval = ?, allow_control = ? WHERE id = ?'),
    updateDeviceCaps: db.prepare('UPDATE devices SET caps = ?, platform = ? WHERE id = ?'),
    trustDevice: db.prepare('UPDATE devices SET trusted = 1, endorsed_by = ?, endorsement = ?, recovery_until = NULL WHERE id = ?'),
    touchDevice: db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?'),
    revokeDevice: db.prepare("UPDATE devices SET revoked_at = ?, token_hash = 'revoked:' || id WHERE id = ?"),

    insertSession: db.prepare(`INSERT INTO sessions (id, user_id, from_device, to_device, mode, status, started_at)
                               VALUES (?, ?, ?, ?, ?, 'pending', ?)`),
    setSessionStatus: db.prepare('UPDATE sessions SET status = ? WHERE id = ?'),
    endSession: db.prepare('UPDATE sessions SET status = ?, ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL'),
    sessionsByUser: db.prepare(`SELECT s.*, f.name AS from_name, t.name AS to_name FROM sessions s
                                LEFT JOIN devices f ON f.id = s.from_device
                                LEFT JOIN devices t ON t.id = s.to_device
                                WHERE s.user_id = ? ORDER BY s.started_at DESC LIMIT ?`),
    closeDangling: db.prepare("UPDATE sessions SET status = 'ended', ended_at = ?, end_reason = 'server-restart' WHERE ended_at IS NULL"),

    insertEvent: db.prepare('INSERT INTO security_events (user_id, kind, detail, ip, created_at) VALUES (?, ?, ?, ?, ?)'),
    eventsByUser: db.prepare('SELECT kind, detail, ip, created_at FROM security_events WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
  };

  q.closeDangling.run(now());

  return {
    raw: db,
    close: () => db.close(),

    findUserByEmail: (email) => q.userByEmail.get(email) ?? null,
    findUser: (id) => q.userById.get(id) ?? null,
    findUserBySubscription: (id) => q.userBySubscription.get(id) ?? null,
    findUserByCustomer: (id) => q.userByCustomer.get(id) ?? null,
    createUser({ email, name, passHash }) {
      const id = crypto.randomUUID();
      q.insertUser.run(id, email, name, passHash, now());
      return q.userById.get(id);
    },
    setPlanCache: (id, c) => q.setPlanCache.run(c.plan, c.source ?? null, c.product ?? null, c.status ?? null, c.renewsAt ?? null, c.cancelsAt ?? null, id),
    setPaddleIds: (id, customer, subscription) => q.setPaddleIds.run(customer ?? null, subscription ?? null, id),
    // Inserts or updates a subscription unless a newer update is already stored.
    // The owner (user_id) of an existing row never changes.
    upsertSubscription: (s) => q.upsertSub.run(s.userId, s.source, s.externalId, s.product ?? null, s.plan, s.status,
      s.renewsAt ?? null, s.cancelsAt ?? null, s.expiresAt ?? null, s.environment ?? null, s.updatedAt ?? now()),
    findSubscription: (source, externalId) => q.subByExternal.get(source, externalId) ?? null,
    subscriptionsFor: (userId) => q.subsByUser.all(userId),
    setSubscriptionStatus: (source, externalId, status) => q.setSubStatus.run(status, now(), source, externalId),
    staleStoreSubscriptions: (before, limit = 50) => q.staleStoreSubs.all(before, limit),
    // True the first time an event id is seen.
    claimBillingEvent: (eventId) => q.insertBillingEvent.run(eventId, now()).changes === 1,
    setUserName: (id, name) => q.updateUserName.run(name, id),
    setUserPassword: (id, hash) => q.updateUserPass.run(hash, id),
    setTotpSecret: (id, enc) => q.setTotpSecret.run(enc, id),
    enableTotp: (id, recoveryHashes) => q.enableTotp.run(JSON.stringify(recoveryHashes), id),
    setTotpStep: (id, step) => q.setTotpStep.run(step, id),
    disableTotp: (id) => q.disableTotp.run(id),
    setRecoveryCodes: (id, hashes) => q.setRecovery.run(JSON.stringify(hashes), id),

    addRefresh: (hash, userId, ttlMs) => q.insertRefresh.run(hash, userId, now() + ttlMs, now()),
    takeRefresh(hash) {
      const row = q.refreshByHash.get(hash);
      if (row) q.deleteRefresh.run(hash);
      if (!row || row.expires_at < now()) return null;
      return row;
    },
    dropRefresh: (hash) => q.deleteRefresh.run(hash),
    dropAllRefresh: (userId) => q.deleteUserRefresh.run(userId),
    purgeExpired: () => q.purgeRefresh.run(now()),
    // Account history (sign-in events, session log) is kept for a limited time.
    purgeHistory: (maxAgeMs) => {
      const cutoff = now() - maxAgeMs;
      q.purgeEvents.run(cutoff);
      q.purgeSessions.run(cutoff);
      q.purgeBillingEvents.run(cutoff);
    },
    // Removes the account and, through ON DELETE CASCADE, its devices,
    // tokens, session log and security events.
    deleteUser: (id) => q.deleteUser.run(id),

    createDevice({ userId, name, platform, caps, tokenHash, publicKey, trusted, requireApproval }) {
      const id = crypto.randomUUID();
      q.insertDevice.run(id, userId, name, platform, JSON.stringify(caps), tokenHash, publicKey, trusted ? 1 : 0, requireApproval ? 1 : 0, now());
      return q.deviceById.get(id);
    },
    listDevices: (userId) => q.devicesByUser.all(userId),
    countDevices: (userId) => q.countDevices.get(userId).n,
    countTrusted: (userId) => q.countTrusted.get(userId).n,
    countEverTrusted: (userId) => q.countEverTrusted.get(userId).n,
    setRecovery: (id, until) => q.setDeviceRecovery.run(until, id),
    dueRecovery: () => q.dueRecovery.all(now()),
    findDevice: (id) => q.deviceById.get(id) ?? null,
    findDeviceByTokenHash: (hash) => q.deviceByToken.get(hash) ?? null,
    updateDevice: (id, { name, requireApproval, allowControl }) =>
      q.updateDevice.run(name, requireApproval ? 1 : 0, allowControl ? 1 : 0, id),
    updateDeviceCaps: (id, caps, platform) => q.updateDeviceCaps.run(JSON.stringify(caps), platform, id),
    trustDevice: (id, endorsedBy, endorsement) => q.trustDevice.run(endorsedBy, endorsement, id),
    touchDevice: (id) => q.touchDevice.run(now(), id),
    deleteDevice: (id) => q.revokeDevice.run(now(), id),
    listRevokedDevices: (userId) => q.revokedByUser.all(userId),

    logSessionStart: (s) => q.insertSession.run(s.id, s.userId, s.from, s.to, s.mode, now()),
    logSessionActive: (id) => q.setSessionStatus.run('active', id),
    logSessionEnd: (id, status, reason) => q.endSession.run(status, now(), reason ?? null, id),
    listSessions: (userId, limit = 50) => q.sessionsByUser.all(userId, limit),

    logEvent: (userId, kind, detail, ip) => q.insertEvent.run(userId, kind, detail ?? null, ip ?? null, now()),
    listEvents: (userId, limit = 50) => q.eventsByUser.all(userId, limit),
  };
}

// Just enough of a removed device to verify approvals it signed earlier.
export const revokedKey = (row) => ({
  id: row.id, name: row.name, publicKey: row.public_key, trusted: !!row.trusted,
  endorsedBy: row.endorsed_by, endorsement: row.endorsement, revoked: true,
});

export function publicDevice(row, online = false) {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    caps: JSON.parse(row.caps),
    publicKey: row.public_key,
    trusted: !!row.trusted,
    endorsedBy: row.endorsed_by,
    endorsement: row.endorsement,
    requireApproval: !!row.require_approval,
    recoveryUntil: row.recovery_until ?? null,
    allowControl: !!row.allow_control,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    online,
  };
}

export const publicUser = (u) => ({
  id: u.id, email: u.email, name: u.name, createdAt: u.created_at, twoFactor: !!u.totp_enabled,
  plan: planInfo(u), canManageBilling: u.plan_source === 'paddle' && !!u.billing_customer,
});
