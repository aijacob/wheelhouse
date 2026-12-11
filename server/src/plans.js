// Subscription plans. This file is the single source for limits and the
// prices shown in the apps; web/pricing.html repeats the prices for search
// engines and a test keeps the two in step.
//
// None of the plans show ads. Paid plans are billed through Paddle (see
// billing.js); the Paddle price IDs come from the environment.

export const PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    summary: 'For trying Wheelhouse on your own devices.',
    price: { monthly: 0, yearly: 0 },
    limits: { devices: 3, sessions: 1, sessionMinutes: 60 },
    commercial: false,
  },
  plus: {
    id: 'plus',
    name: 'Plus',
    summary: 'For everyday use across your home and work devices.',
    price: { monthly: 2.49, yearly: 24 },
    limits: { devices: 10, sessions: 3, sessionMinutes: null },
    commercial: false,
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    summary: 'For freelancers and small teams who support their own machines.',
    price: { monthly: 4.99, yearly: 48 },
    limits: { devices: 50, sessions: 10, sessionMinutes: null },
    commercial: true,
  },
};

export const PLAN_ORDER = ['free', 'plus', 'pro'];

// App Store and Google Play product IDs. Create these exact IDs in App Store
// Connect (one subscription group) and the Play Console (one subscription
// each, with a single base plan). See docs/DEPLOY.md.
export const STORE_PRODUCTS = {
  'wheelhouse.plus.monthly': { plan: 'plus', interval: 'monthly' },
  'wheelhouse.plus.yearly': { plan: 'plus', interval: 'yearly' },
  'wheelhouse.pro.monthly': { plan: 'pro', interval: 'monthly' },
  'wheelhouse.pro.yearly': { plan: 'pro', interval: 'yearly' },
};
export const CURRENCY = 'USD';

// Servers run without billing (self-hosted, or before Paddle is set up) can
// give everyone a higher plan with DEFAULT_PLAN. A user's own plan never
// drops below it.
let floor = 'free';
export function setDefaultPlan(id) { floor = PLANS[id] ? id : 'free'; }

export const planFor = (id) => {
  const own = PLANS[id] ? id : 'free';
  return PLANS[PLAN_ORDER.indexOf(own) >= PLAN_ORDER.indexOf(floor) ? own : floor];
};

// What the apps need to know about a user's plan.
export function planInfo(user) {
  const plan = planFor(user?.plan);
  return {
    id: plan.id,
    name: plan.name,
    limits: plan.limits,
    commercial: plan.commercial,
    status: plan.id === 'free' ? null : user.plan_status || 'active',
    source: plan.id === 'free' ? null : user?.plan_source ?? null, // paddle | apple | google, null when granted by the server
    product: plan.id === 'free' ? null : user?.plan_product ?? null,
    renewsAt: user?.plan_renews_at ?? null,
    cancelsAt: user?.plan_cancels_at ?? null,
  };
}

// Public list for the pricing page and the apps.
export function publicPlans() {
  return PLAN_ORDER.map((id) => {
    const p = PLANS[id];
    return { id, name: p.name, summary: p.summary, price: p.price, currency: CURRENCY, limits: p.limits, commercial: p.commercial };
  });
}
