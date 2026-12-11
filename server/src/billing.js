// Paid plans through Paddle Billing. Paddle is the merchant of record: it
// runs the checkout, charges the card, and collects and pays sales tax and
// VAT in each buyer's country.
//
// Flow
//   1. The web app asks /api/billing/checkout for a price and opens Paddle's
//      checkout overlay (Paddle.js) on /checkout. The request carries the
//      user id with an HMAC so a webhook can't be pointed at someone else.
//   2. Paddle sends subscription webhooks to /api/billing/webhook. Each one
//      is signature-checked, applied once, and ignored if older than the
//      last event applied to that user.
//   3. Changing plan updates the subscription through the API; managing
//      payment details or cancelling opens Paddle's customer portal.
import crypto from 'node:crypto';
import { planFor } from './plans.js';
import { liveSubscriptions, recomputePlan } from './entitlements.js';
import { securityLog, errorLog } from './log.js';

const SIGNATURE_TOLERANCE_S = 300;
const INTERVALS = new Set(['monthly', 'yearly']);
const PAID = ['plus', 'pro'];

export class BillingError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function loadBillingConfig(env) {
  const sandbox = (env.PADDLE_ENV || 'sandbox') !== 'production';
  return {
    environment: sandbox ? 'sandbox' : 'production',
    clientToken: env.PADDLE_CLIENT_TOKEN || '',
    apiKey: env.PADDLE_API_KEY || '',
    webhookSecret: env.PADDLE_WEBHOOK_SECRET || '',
    apiBase: env.PADDLE_API_BASE || (sandbox ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com'),
    prices: {
      plus: { monthly: env.PADDLE_PRICE_PLUS_MONTHLY || '', yearly: env.PADDLE_PRICE_PLUS_YEARLY || '' },
      pro: { monthly: env.PADDLE_PRICE_PRO_MONTHLY || '', yearly: env.PADDLE_PRICE_PRO_YEARLY || '' },
    },
  };
}

export function verifyPaddleSignature(rawBody, header, secret, nowS = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return false;
  const parts = Object.create(null);
  const h1 = [];
  for (const kv of String(header).split(';')) {
    const [k, v] = kv.split('=');
    if (k === 'h1') h1.push(v); else if (k) parts[k] = v;
  }
  const ts = Number(parts.ts);
  if (!Number.isFinite(ts) || Math.abs(nowS - ts) > SIGNATURE_TOLERANCE_S || !h1.length) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${parts.ts}:`).update(rawBody).digest();
  return h1.some((sig) => {
    const got = Buffer.from(String(sig || ''), 'hex');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
}

export function createBilling({ cfg, db, hub, fetchImpl = fetch }) {
  const b = cfg.billing;
  const priceIds = PAID.flatMap((p) => [b.prices[p].monthly, b.prices[p].yearly]);
  const enabled = !!(b.clientToken && b.apiKey && b.webhookSecret && priceIds.every(Boolean));
  const priceToPlan = new Map();
  for (const p of PAID) for (const i of INTERVALS) if (b.prices[p][i]) priceToPlan.set(b.prices[p][i], { plan: p, interval: i });

  const signUser = (userId) => crypto.createHmac('sha256', cfg.jwtSecret).update(`wheelhouse/billing/v1|${userId}`).digest('base64url');
  const userFromCustomData = (cd) => {
    if (!cd || typeof cd.userId !== 'string' || typeof cd.sig !== 'string') return null;
    const want = Buffer.from(signUser(cd.userId));
    const got = Buffer.from(cd.sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? db.findUser(cd.userId) : null;
  };

  const need = () => { if (!enabled) throw new BillingError(503, 'billing_off', 'Paid plans aren’t available on this server yet.'); };
  const priceFor = (plan, interval) => {
    if (!PAID.includes(plan)) throw new BillingError(400, 'invalid_plan', 'Choose Plus or Pro');
    if (!INTERVALS.has(interval)) throw new BillingError(400, 'invalid_interval', 'Choose monthly or yearly billing');
    return b.prices[plan][interval];
  };
  const livePaddle = (u) => liveSubscriptions(db, u.id).find((x) => x.source === 'paddle') || null;
  async function paddle(method, path, body) {
    let res;
    try {
      res = await fetchImpl(b.apiBase + path, {
        method,
        headers: { authorization: `Bearer ${b.apiKey}`, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      errorLog('paddle_unreachable', e, { path });
      throw new BillingError(502, 'billing_unreachable', 'Couldn’t reach the payment provider. Try again in a minute.');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      errorLog('paddle_error', null, { path, status: res.status, code: json?.error?.code });
      throw new BillingError(502, 'billing_failed', json?.error?.detail || 'The payment provider refused the request.');
    }
    return json;
  }

  const STATUS = { active: 'active', trialing: 'active', past_due: 'past_due', paused: 'paused', canceled: 'canceled' };

  function applySubscription(sub, occurredAt) {
    if (!sub?.id) return;
    const existing = db.findSubscription('paddle', sub.id);
    const user = (existing && db.findUser(existing.user_id))
      || userFromCustomData(sub.custom_data)
      || (sub.customer_id && db.findUserByCustomer(sub.customer_id));
    if (!user) { securityLog('billing_unmatched', { source: 'paddle', subscription: sub.id }); return; }

    const item = (sub.items || []).map((i) => priceToPlan.get(i?.price?.id)).find(Boolean);
    const status = STATUS[sub.status] || 'expired';
    const ms = (t) => (t ? Date.parse(t) || null : null);
    db.upsertSubscription({
      userId: user.id, source: 'paddle', externalId: sub.id,
      product: item ? `${item.plan}.${item.interval}` : existing?.product,
      plan: item?.plan || existing?.plan || 'free',
      status,
      renewsAt: status === 'active' || status === 'past_due' ? ms(sub.next_billed_at) : null,
      cancelsAt: sub.scheduled_change?.action === 'cancel' ? ms(sub.scheduled_change.effective_at) : null,
      updatedAt: occurredAt, // an older event arriving late doesn't overwrite a newer one
    });
    db.setPaddleIds(user.id, sub.customer_id, status === 'canceled' ? null : sub.id);
    recomputePlan({ db, hub }, user.id);
  }

  const storeName = { apple: 'the App Store', google: 'Google Play' };
  const elsewhere = (sub) => new BillingError(409, 'has_subscription', sub.source === 'paddle'
    ? 'You already have a subscription. Change plan from Account and security.'
    : `Your subscription is billed through ${storeName[sub.source]}. Change or cancel it there, on the device you bought it on.`);

  return {
    enabled,

    publicConfig() {
      if (!enabled) return { enabled: false };
      return { enabled: true, environment: b.environment, clientToken: b.clientToken };
    },

    checkout(user, plan, interval) {
      need();
      const priceId = priceFor(plan, interval);
      const live = liveSubscriptions(db, user.id)[0];
      if (live) throw elsewhere(live);
      return {
        priceId,
        customer: user.billing_customer ? { id: user.billing_customer } : { email: user.email },
        customData: { userId: user.id, sig: signUser(user.id) },
      };
    },

    async changePlan(user, plan, interval) {
      need();
      const priceId = priceFor(plan, interval);
      const sub = livePaddle(user);
      if (!sub) {
        const other = liveSubscriptions(db, user.id)[0];
        if (other) throw elsewhere(other);
        throw new BillingError(409, 'no_subscription', 'Choose a plan on the pricing page first.');
      }
      const r = await paddle('PATCH', `/subscriptions/${encodeURIComponent(sub.external_id)}`, {
        items: [{ price_id: priceId, quantity: 1 }],
        proration_billing_mode: 'prorated_immediately',
      });
      applySubscription(r.data, Date.now());
      return planFor(db.findUser(user.id).plan);
    },

    async portalUrl(user) {
      need();
      if (!user.billing_customer) throw new BillingError(409, 'no_customer', 'There’s no billing account to manage yet.');
      const sub = livePaddle(user);
      const r = await paddle('POST', `/customers/${encodeURIComponent(user.billing_customer)}/portal-sessions`,
        sub ? { subscription_ids: [sub.external_id] } : {});
      const url = r?.data?.urls?.general?.overview;
      if (!url) throw new BillingError(502, 'billing_failed', 'The payment provider didn’t return a link.');
      return url;
    },

    // Used when an account is deleted, so nobody keeps paying for it.
    async cancelNow(user) {
      const sub = livePaddle(user);
      if (!sub) return;
      if (!enabled) throw new BillingError(503, 'billing_off', 'This account has a subscription that can’t be cancelled right now. Try again later.');
      await paddle('POST', `/subscriptions/${encodeURIComponent(sub.external_id)}/cancel`, { effective_from: 'immediately' });
    },

    handleWebhook(rawBody, signatureHeader) {
      if (!enabled) throw new BillingError(503, 'billing_off', 'Billing is off');
      if (!verifyPaddleSignature(rawBody, signatureHeader, b.webhookSecret)) {
        securityLog('billing_bad_signature', {});
        throw new BillingError(401, 'bad_signature', 'Bad signature');
      }
      let event;
      try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw new BillingError(400, 'bad_json', 'Bad JSON'); }
      if (!event?.event_id || !db.claimBillingEvent(event.event_id)) return; // replay or duplicate
      if (String(event.event_type || '').startsWith('subscription.') && event.data) {
        applySubscription(event.data, Date.parse(event.occurred_at) || Date.now());
      }
    },
  };
}
