import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBillingConfig } from './billing.js';
import { loadStoreConfig } from './stores.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const list = (v, fallback = '') => String(v ?? fallback).split(',').map((s) => s.trim()).filter(Boolean);

export function loadConfig(env = process.env) {
  const cfg = {
    env: env.NODE_ENV || 'development',
    port: Number(env.PORT ?? 8080),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || path.join(here, '..', 'data', 'wheelhouse.db'),
    webDir: env.WEB_DIR || path.join(here, '..', '..', 'web'),
    jwtSecret: env.JWT_SECRET || '',
    allowSignup: env.ALLOW_SIGNUP !== 'false',
    trustProxy: env.TRUST_PROXY === 'true',
    maxDevicesPerUser: Number(env.MAX_DEVICES || 100), // hard ceiling above every plan
    defaultPlan: env.DEFAULT_PLAN || 'free',
    downloadsDir: env.DOWNLOADS_DIR || '',
    sessionTimeScale: Number(env.SESSION_TIME_SCALE || 1), // for tests only
    signupsPerHourPerIp: Number(env.SIGNUP_LIMIT || 10),
    apiRequestsPerMinute: Number(env.API_RATE_LIMIT || 300),
    // Wait before a device becomes trusted when an account lost all its
    // approved devices (see promoteRecoveries in api.js).
    recoveryDelayMs: Number(env.RECOVERY_DELAY_HOURS ?? 24) * 3600_000,
    historyMaxAgeMs: Number(env.HISTORY_DAYS || 90) * 86400_000,
    // Origins allowed to call the API from a browser context. The desktop app
    // serves its bundled UI from wheelhouse://app.
    corsOrigins: list(env.CORS_ORIGINS, 'wheelhouse://app'),
    downloads: {
      windows: env.DOWNLOAD_WINDOWS_URL || '',
      linux: env.DOWNLOAD_LINUX_URL || '',
      macos: env.DOWNLOAD_MAC_URL || '',
      android: env.DOWNLOAD_ANDROID_URL || '',
      ios: env.DOWNLOAD_IOS_URL || '',
    },
    stunUrls: list(env.STUN_URLS, 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302'),
    turn: {
      urls: list(env.TURN_URLS),
      secret: env.TURN_SECRET || '',
      ttl: Number(env.TURN_TTL || 4 * 3600),
    },
  };

  if (!cfg.jwtSecret) {
    if (cfg.env === 'production') throw new Error('JWT_SECRET must be set in production');
    cfg.jwtSecret = crypto.randomBytes(32).toString('hex');
    console.warn('[wheelhouse] JWT_SECRET not set; using a random secret (sessions reset on restart)');
  }
  if (cfg.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

  // Key for encrypting secrets at rest (TOTP seeds). Losing it disables 2FA
  // for everyone, so back it up with the database.
  cfg.billing = loadBillingConfig(env);
  cfg.stores = loadStoreConfig(env);
  cfg.dataKey = env.DATA_KEY || '';
  if (!cfg.dataKey) {
    if (cfg.env === 'production') throw new Error('DATA_KEY must be set in production');
    cfg.dataKey = cfg.jwtSecret + ':data';
  }
  return cfg;
}
