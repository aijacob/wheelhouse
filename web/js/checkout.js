// Opens Paddle's checkout overlay for the plan in the URL, then waits for
// the webhook to switch the account over before going to settings.
import { $, h, sleep } from './util.js';
import { api, loadState, isSignedIn, setUser } from './api.js';

const params = new URLSearchParams(location.search);
const plan = params.get('plan') === 'pro' ? 'pro' : 'plus';
const interval = params.get('interval') === 'monthly' ? 'monthly' : 'yearly';
const planName = plan === 'pro' ? 'Pro' : 'Plus';

const say = (title, text, actions = [h('a.button', { href: 'pricing' }, 'Back to pricing')]) => {
  $('#co-title').textContent = title;
  $('#co-text').textContent = text;
  $('#co-actions').replaceChildren(...actions);
};

await loadState();
if (!isSignedIn()) {
  location.replace(`index.html?next=${encodeURIComponent(`checkout?plan=${plan}&interval=${interval}`)}#signup`);
} else {
  start().catch((e) => say('Checkout didn’t open', e.message || 'Something went wrong.'));
}

async function start() {
  const { user } = await api.get('/me');
  await setUser(user);
  if (user.plan.id !== 'free' && user.canManageBilling) {
    location.replace('app.html#/settings');
    return;
  }
  const cfg = await api.get('/billing/config', { as: 'none' });
  if (!cfg.enabled) {
    say('Paid plans open soon', 'Your free account works in the meantime.', [h('a.button.primary', { href: 'app.html' }, 'Open Wheelhouse')]);
    return;
  }
  if (!window.Paddle) throw new Error('The checkout couldn’t load. Turn off any blocker for this page and try again.');
  const co = await api.post('/billing/checkout', { plan, interval });

  if (cfg.environment === 'sandbox') window.Paddle.Environment.set('sandbox');
  window.Paddle.Initialize({
    token: cfg.clientToken,
    eventCallback: (ev) => {
      if (ev.name === 'checkout.completed') waitForPlan();
      if (ev.name === 'checkout.closed' && !done) location.replace('pricing');
    },
  });
  say(`Wheelhouse ${planName}, billed ${interval}`, 'Complete the payment in the checkout window.');
  window.Paddle.Checkout.open({
    items: [{ priceId: co.priceId, quantity: 1 }],
    customer: co.customer,
    customData: co.customData,
    settings: { displayMode: 'overlay', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', allowLogout: false },
  });
}

let done = false;
async function waitForPlan() {
  done = true;
  say('Payment received', `Switching your account to ${planName}. This takes a few seconds.`, []);
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    try {
      const { user } = await api.get('/me');
      if (user.plan.id === plan) {
        await setUser(user);
        location.replace('app.html#/settings');
        return;
      }
    } catch { /* keep trying */ }
  }
  say('Payment received', `Your account will switch to ${planName} shortly. Paddle has emailed your receipt.`,
    [h('a.button.primary', { href: 'app.html#/settings' }, 'Open Wheelhouse')]);
}
