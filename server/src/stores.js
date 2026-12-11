// In-app subscriptions bought through the App Store (iPhone, iPad) and
// Google Play (Android).
//
// The phone app buys with the store's own sheet, tagging the purchase with
// the Wheelhouse user id (Apple appAccountToken, Google obfuscated account
// id), then sends the transaction id or purchase token here. The server never
// trusts what the phone says about a purchase: it asks Apple or Google
// directly over TLS with its own credentials and records what they answer.
//
// Store notifications (App Store Server Notifications V2, Google Play
// real-time developer notifications) are only treated as a hint to look the
// subscription up again the same way, so a forged notification changes
// nothing.
//
// A purchase is bound to the first account that registers it. Someone else's
// receipt can't unlock a second account.
import crypto from 'node:crypto';
import { STORE_PRODUCTS } from './plans.js';
import { recomputePlan, liveSubscriptions } from './entitlements.js';
import { securityLog, errorLog } from './log.js';

export class StoreError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function loadStoreConfig(env) {
  return {
    apple: {
      bundleId: env.APPLE_BUNDLE_ID || 'ae.oldport.wheelhouse',
      keyId: env.APPLE_IAP_KEY_ID || '',
      issuerId: env.APPLE_IAP_ISSUER_ID || '',
      privateKey: (env.APPLE_IAP_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
      productionBase: env.APPLE_API_BASE_PRODUCTION || 'https://api.storekit.itunes.apple.com',
      sandboxBase: env.APPLE_API_BASE_SANDBOX || 'https://api.storekit-sandbox.itunes.apple.com',
    },
    google: {
      packageName: env.GOOGLE_PLAY_PACKAGE || 'ae.oldport.wheelhouse',
      serviceAccount: parseServiceAccount(env.GOOGLE_SERVICE_ACCOUNT_JSON),
      notifyToken: env.GOOGLE_RTDN_TOKEN || '',
      apiBase: env.GOOGLE_API_BASE || 'https://androidpublisher.googleapis.com',
    },
  };
}

function parseServiceAccount(raw) {
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(text);
    return j.client_email && j.private_key ? j : null;
  } catch { return null; }
}

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
// Payload of a JWS we received from Apple over an authenticated TLS call.
const jwsPayload = (jws) => {
  try { return JSON.parse(Buffer.from(String(jws).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
};

// Apple transaction status codes (Get All Subscription Statuses).
const APPLE_STATUS = { 1: 'active', 2: 'expired', 3: 'billing_retry', 4: 'grace', 5: 'revoked' };
const GOOGLE_STATE = {
  SUBSCRIPTION_STATE_ACTIVE: 'active',
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'grace',
  SUBSCRIPTION_STATE_ON_HOLD: 'on_hold',
  SUBSCRIPTION_STATE_PAUSED: 'paused',
  SUBSCRIPTION_STATE_PENDING: 'pending',
  SUBSCRIPTION_STATE_EXPIRED: 'expired',
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: 'expired',
};

export function createStores({ cfg, db, hub, fetchImpl = fetch }) {
  const a = cfg.stores.apple;
  const g = cfg.stores.google;
  const appleOn = !!(a.keyId && a.issuerId && a.privateKey && a.bundleId);
  const googleOn = !!(g.serviceAccount && g.packageName);

  async function call(url, init, what) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      errorLog(`${what}_unreachable`, e);
      throw new StoreError(502, 'store_unreachable', 'Couldn’t reach the store to check this purchase. Try again in a minute.');
    }
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, json };
  }

  // ---------- Apple ----------
  function appleToken() {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url({ alg: 'ES256', kid: a.keyId, typ: 'JWT' });
    const body = b64url({ iss: a.issuerId, iat: now, exp: now + 600, aud: 'appstoreconnect-v1', bid: a.bundleId });
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: a.privateKey, dsaEncoding: 'ieee-p1363' });
    return `${head}.${body}.${sig.toString('base64url')}`;
  }

  // Apple's advice: try production first, then the sandbox for TestFlight
  // and review purchases.
  async function appleStatuses(transactionId) {
    const path = `/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`;
    for (const [environment, base] of [['production', a.productionBase], ['sandbox', a.sandboxBase]]) {
      const r = await call(base + path, { headers: { authorization: `Bearer ${appleToken()}` } }, 'apple');
      if (r.ok) return { environment, data: r.json };
      if (r.status !== 404) {
        errorLog('apple_error', null, { status: r.status, code: r.json?.errorCode });
        throw new StoreError(502, 'store_failed', 'The App Store couldn’t confirm this purchase. Try again in a minute.');
      }
    }
    throw new StoreError(404, 'purchase_not_found', 'The App Store doesn’t know this purchase.');
  }

  async function appleSubscriptions(transactionId) {
    const { environment, data } = await appleStatuses(transactionId);
    const out = [];
    for (const group of data?.data || []) {
      for (const last of group.lastTransactions || []) {
        const t = jwsPayload(last.signedTransactionInfo);
        const r = jwsPayload(last.signedRenewalInfo) || {};
        if (!t || t.bundleId !== a.bundleId || !STORE_PRODUCTS[t.productId]) continue;
        let status = APPLE_STATUS[last.status] || 'expired';
        if (t.revocationDate) status = 'revoked';
        const autoRenew = r.autoRenewStatus === 1;
        out.push({
          externalId: String(last.originalTransactionId || t.originalTransactionId),
          product: t.productId,
          plan: STORE_PRODUCTS[t.productId].plan,
          status,
          expiresAt: t.expiresDate || null,
          renewsAt: autoRenew && status !== 'expired' && status !== 'revoked' ? (r.renewalDate || t.expiresDate || null) : null,
          cancelsAt: !autoRenew && (status === 'active' || status === 'grace') ? t.expiresDate || null : null,
          account: t.appAccountToken ? String(t.appAccountToken).toLowerCase() : null,
          environment,
        });
      }
    }
    return out;
  }

  // ---------- Google ----------
  let googleAccess = null; // { token, exp }
  async function googleToken() {
    if (googleAccess && googleAccess.exp > Date.now() + 60_000) return googleAccess.token;
    const sa = g.serviceAccount;
    const now = Math.floor(Date.now() / 1000);
    const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
    const head = b64url({ alg: 'RS256', typ: 'JWT' });
    const body = b64url({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: tokenUri, iat: now, exp: now + 3600 });
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), sa.private_key).toString('base64url');
    const r = await call(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${body}.${sig}` }),
    }, 'google_auth');
    if (!r.ok || !r.json.access_token) {
      errorLog('google_auth_failed', null, { status: r.status });
      throw new StoreError(502, 'store_failed', 'Google Play couldn’t confirm this purchase. Try again in a minute.');
    }
    googleAccess = { token: r.json.access_token, exp: Date.now() + (r.json.expires_in || 3600) * 1000 };
    return googleAccess.token;
  }

  const gPath = (rest) => `${g.apiBase}/androidpublisher/v3/applications/${encodeURIComponent(g.packageName)}/purchases/${rest}`;

  async function googleCall(method, url, what) {
    const r = await call(url, { method, headers: { authorization: `Bearer ${await googleToken()}`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined }, what);
    if (r.status === 404 || r.status === 410) throw new StoreError(404, 'purchase_not_found', 'Google Play doesn’t know this purchase.');
    if (!r.ok) {
      errorLog('google_error', null, { what, status: r.status });
      throw new StoreError(502, 'store_failed', 'Google Play couldn’t confirm this purchase. Try again in a minute.');
    }
    return r.json;
  }

  async function googleSubscription(purchaseToken) {
    const s = await googleCall('GET', gPath(`subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`), 'google_get');
    const item = (s.lineItems || []).find((li) => STORE_PRODUCTS[li.productId]);
    if (!item) throw new StoreError(400, 'unknown_product', 'This isn’t a Wheelhouse subscription.');
    const expiresAt = Date.parse(item.expiryTime) || null;
    let status = GOOGLE_STATE[s.subscriptionState] || 'expired';
    // Cancelled but already paid for: keeps access until the period ends.
    const cancelled = s.subscriptionState === 'SUBSCRIPTION_STATE_CANCELED';
    if (cancelled) status = expiresAt && expiresAt > Date.now() ? 'active' : 'expired';
    const autoRenew = !!item.autoRenewingPlan?.autoRenewEnabled;
    return {
      externalId: purchaseToken,
      product: item.productId,
      plan: STORE_PRODUCTS[item.productId].plan,
      status,
      expiresAt,
      renewsAt: autoRenew && status !== 'expired' ? expiresAt : null,
      cancelsAt: (cancelled || !autoRenew) && status === 'active' ? expiresAt : null,
      account: s.externalAccountIdentifiers?.obfuscatedExternalAccountId || null,
      environment: s.testPurchase ? 'sandbox' : 'production',
      linkedPurchaseToken: s.linkedPurchaseToken || null,
      needsAck: s.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING',
    };
  }

  // Google refunds a purchase that isn't acknowledged within three days.
  async function googleAcknowledge(sub) {
    if (!sub.needsAck || sub.status !== 'active') return;
    try {
      await googleCall('POST', gPath(`subscriptions/${encodeURIComponent(sub.product)}/tokens/${encodeURIComponent(sub.externalId)}:acknowledge`), 'google_ack');
    } catch (e) { errorLog('google_ack_failed', e); } // the app acknowledges too
  }

  // ---------- recording ----------
  function record(source, userId, sub) {
    db.upsertSubscription({
      userId, source, externalId: sub.externalId, product: sub.product, plan: sub.plan, status: sub.status,
      renewsAt: sub.renewsAt, cancelsAt: sub.cancelsAt, expiresAt: sub.expiresAt, environment: sub.environment,
    });
    // An upgrade or downgrade on Google Play replaces the old purchase token.
    if (sub.linkedPurchaseToken) db.setSubscriptionStatus('google', sub.linkedPurchaseToken, 'replaced');
    recomputePlan({ db, hub }, userId);
  }

  // Who a purchase belongs to: the account that registered it first, or the
  // account the purchase was tagged with in the app.
  function ownerFor(source, sub) {
    const existing = db.findSubscription(source, sub.externalId);
    if (existing) return existing.user_id;
    if (sub.linkedPurchaseToken) {
      const prev = db.findSubscription(source, sub.linkedPurchaseToken);
      if (prev) return prev.user_id;
    }
    return sub.account && db.findUser(sub.account) ? sub.account : null;
  }

  const inUse = () => new StoreError(409, 'purchase_in_use',
    'This purchase belongs to another Wheelhouse account. Sign in to that account to use it.');

  return {
    publicConfig: () => ({ apple: appleOn, google: googleOn, products: Object.keys(STORE_PRODUCTS) }),

    // Called by the phone app after a purchase or a restore.
    async verify(user, { store, transactionId, purchaseToken }) {
      if (store === 'apple') {
        if (!appleOn) throw new StoreError(503, 'store_off', 'App Store purchases aren’t set up on this server yet.');
        if (typeof transactionId !== 'string' || !/^\d{1,30}$/.test(transactionId)) throw new StoreError(400, 'invalid_input', 'Missing transaction');
        const subs = await appleSubscriptions(transactionId);
        if (!subs.length) throw new StoreError(404, 'purchase_not_found', 'The App Store doesn’t know this purchase.');
        for (const sub of subs) {
          const owner = ownerFor('apple', sub);
          if ((owner && owner !== user.id) || (sub.account && sub.account !== user.id)) {
            securityLog('purchase_in_use', { store, user: user.id });
            throw inUse();
          }
          record('apple', user.id, sub);
        }
      } else if (store === 'google') {
        if (!googleOn) throw new StoreError(503, 'store_off', 'Google Play purchases aren’t set up on this server yet.');
        if (typeof purchaseToken !== 'string' || !purchaseToken || purchaseToken.length > 4096) throw new StoreError(400, 'invalid_input', 'Missing purchase token');
        const sub = await googleSubscription(purchaseToken);
        const owner = ownerFor('google', sub);
        if ((owner && owner !== user.id) || (sub.account && sub.account !== user.id)) {
          securityLog('purchase_in_use', { store, user: user.id });
          throw inUse();
        }
        record('google', user.id, sub);
        await googleAcknowledge(sub);
      } else {
        throw new StoreError(400, 'invalid_store', 'Unknown store');
      }
      return db.findUser(user.id);
    },

    // App Store Server Notifications V2: { signedPayload }. Only used as a
    // reason to look the subscription up again.
    async appleNotification(body) {
      if (!appleOn) return;
      const n = jwsPayload(body?.signedPayload);
      const t = jwsPayload(n?.data?.signedTransactionInfo);
      if (!t?.originalTransactionId || t.bundleId !== a.bundleId) return;
      const subs = await appleSubscriptions(String(t.originalTransactionId)).catch((e) => {
        if (e.code === 'purchase_not_found') return [];
        throw e;
      });
      for (const sub of subs) {
        const owner = ownerFor('apple', sub);
        if (owner) record('apple', owner, sub);
      }
    },

    // Google Play real-time developer notifications through a Pub/Sub push
    // subscription whose URL carries GOOGLE_RTDN_TOKEN.
    async googleNotification(body, token) {
      if (!googleOn) return;
      const want = Buffer.from(g.notifyToken || '');
      const got = Buffer.from(String(token || ''));
      if (!want.length || want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
        securityLog('store_bad_notification', { store: 'google' });
        throw new StoreError(401, 'bad_token', 'Bad token');
      }
      let data;
      try { data = JSON.parse(Buffer.from(body?.message?.data || '', 'base64').toString('utf8')); } catch { return; }
      const purchaseToken = data?.subscriptionNotification?.purchaseToken;
      if (!purchaseToken || data.packageName !== g.packageName) return;
      let sub;
      try { sub = await googleSubscription(purchaseToken); } catch (e) {
        if (e.code === 'purchase_not_found' || e.code === 'unknown_product') return;
        throw e;
      }
      const owner = ownerFor('google', sub);
      if (owner) { record('google', owner, sub); await googleAcknowledge(sub); }
    },

    // Hourly: look up store subscriptions whose period has ended without a
    // renewal notice, so a missed notification can't keep or drop a plan.
    async refreshStale() {
      for (const s of db.staleStoreSubscriptions(Date.now())) {
        try {
          if (s.source === 'apple' && appleOn) {
            for (const sub of await appleSubscriptions(s.external_id)) record('apple', s.user_id, sub);
          } else if (s.source === 'google' && googleOn) {
            record('google', s.user_id, await googleSubscription(s.external_id));
          } else {
            recomputePlan({ db, hub }, s.user_id);
          }
        } catch (e) {
          if (e.code === 'purchase_not_found') { db.setSubscriptionStatus(s.source, s.external_id, 'expired'); recomputePlan({ db, hub }, s.user_id); }
          else errorLog('store_refresh_failed', e, { source: s.source });
        }
      }
    },

    // Account deletion: Google lets the server cancel; Apple doesn't (the
    // person cancels in their Apple ID settings, and the apps tell them so).
    async cancelForDeletion(user) {
      for (const s of liveSubscriptions(db, user.id)) {
        if (s.source !== 'google' || !googleOn) continue;
        await googleCall('POST', gPath(`subscriptions/${encodeURIComponent(s.product)}/tokens/${encodeURIComponent(s.external_id)}:cancel`), 'google_cancel');
      }
    },
  };
}
