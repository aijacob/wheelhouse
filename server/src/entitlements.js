// Works out a user's plan from all of their subscriptions (Paddle, App Store,
// Google Play) and caches it on the user row, which is what the limits read.
import { PLANS, PLAN_ORDER } from './plans.js';
import { securityLog } from './log.js';

const LIVE = new Set(['active', 'grace', 'past_due']);
// Store subscriptions carry an expiry. Allow a little slack for renewals the
// store hasn't told us about yet; the hourly refresh catches up.
const EXPIRY_SLACK_MS = 6 * 3600_000;

export function isLive(sub, now = Date.now()) {
  if (!LIVE.has(sub.status)) return false;
  return !sub.expires_at || sub.expires_at + EXPIRY_SLACK_MS > now;
}

export const liveSubscriptions = (db, userId) => db.subscriptionsFor(userId).filter((s) => isLive(s));

export function recomputePlan({ db, hub }, userId) {
  const user = db.findUser(userId);
  if (!user) return null;
  const live = liveSubscriptions(db, userId);
  const best = live.sort((a, b) => PLAN_ORDER.indexOf(b.plan) - PLAN_ORDER.indexOf(a.plan))[0];
  const next = best
    ? { plan: best.plan, source: best.source, product: best.product, status: best.status, renewsAt: best.renews_at, cancelsAt: best.cancels_at }
    : { plan: 'free', source: null, product: null, status: null, renewsAt: null, cancelsAt: null };
  db.setPlanCache(userId, next);
  const changed = user.plan !== next.plan || user.plan_source !== next.source || user.plan_product !== next.product || user.plan_status !== next.status
    || user.plan_renews_at !== next.renewsAt || user.plan_cancels_at !== next.cancelsAt;
  if (user.plan !== next.plan) {
    db.logEvent(userId, 'plan_changed', PLANS[next.plan].name, null);
    securityLog('plan_changed', { user: userId, from: user.plan, to: next.plan, source: next.source });
  }
  if (changed) hub?.notifyUser(userId, { type: 'account.changed' });
  return next;
}
