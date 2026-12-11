// Pricing page: monthly/yearly switch, and paid buttons that follow the
// server's billing state. Prices live in the HTML so the page works for
// search engines and without JavaScript.
import { $, $$ } from './util.js';
import { api, loadState, isSignedIn, currentUser } from './api.js';

let interval = 'yearly';
try { interval = localStorage.getItem('wh.interval') === 'monthly' ? 'monthly' : 'yearly'; } catch { /* storage off */ }

function render() {
  for (const b of $$('[data-interval]')) b.setAttribute('aria-pressed', String(b.dataset.interval === interval));
  for (const el of $$('[data-monthly]')) el.textContent = el.dataset[interval];
  for (const a of $$('a[data-cta="plus"], a[data-cta="pro"]')) a.href = `checkout?plan=${a.dataset.cta}&interval=${interval}`;
}

for (const b of $$('[data-interval]')) {
  b.onclick = () => {
    interval = b.dataset.interval;
    try { localStorage.setItem('wh.interval', interval); } catch { /* storage off */ }
    render();
  };
}
render();

await loadState();
if (isSignedIn()) {
  const bar = $('#bar-action');
  bar.textContent = 'Open Wheelhouse';
  bar.href = 'app.html';
  const plan = currentUser()?.plan?.id;
  const free = $('a[data-cta="free"]');
  free.textContent = plan === 'free' ? 'Your current plan' : 'Included';
  free.removeAttribute('href');
  free.setAttribute('aria-disabled', 'true');
  for (const a of $$('a[data-cta="plus"], a[data-cta="pro"]')) {
    if (a.dataset.cta === plan) { a.textContent = 'Your current plan'; a.removeAttribute('href'); a.setAttribute('aria-disabled', 'true'); }
    else if (plan && plan !== 'free') {
      const source = currentUser()?.plan?.source;
      a.textContent = source === 'apple' || source === 'google' ? 'Change it in your phone’s store' : `Switch to ${a.dataset.cta === 'pro' ? 'Pro' : 'Plus'}`;
      a.href = 'app.html#/settings';
    }
  }
}

try {
  const cfg = await api.get('/billing/config', { as: 'none' });
  if (!cfg.enabled) {
    for (const a of $$('a[data-cta="plus"], a[data-cta="pro"]')) {
      if (a.getAttribute('aria-disabled')) continue;
      a.textContent = 'Opening soon';
      a.removeAttribute('href');
      a.setAttribute('aria-disabled', 'true');
    }
    $('#billing-note').hidden = false;
  }
} catch { /* offline: leave the links as they are */ }
