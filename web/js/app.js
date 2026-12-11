// Wheelhouse web app: device roster, approvals, settings, and the viewer.

import { $, h, svgIcon, toast, dialog, timeAgo, platformName } from './util.js';
import {
  loadState, isSignedIn, currentUser, currentDevice, saveDevice, logout, api, updateMe, setUser, ApiError, API_BASE,
} from './api.js';
import { getIdentity, resetIdentity, pairCode, endorsementMessage } from './identity.js';
import { createTrust } from './trust.js';
import { createSignal } from './signal.js';
import { openViewer } from './viewer.js';
import qrcode from '../vendor/qrcode.mjs';

const native = window.wheelhouseNative;
const root = $('#root');

const app = {
  identity: null,
  trust: createTrust(),
  signal: null,
  roster: { devices: [], revokedKeys: [] },
  me: null,
  sessions: [],
  viewer: null,
  pendingToasts: new Map(),
};
window.__wheelhouse = app; // handy for debugging in devtools

// ---------- boot ----------
async function boot() {
  await loadState();
  if (!isSignedIn()) return location.replace('index.html');
  try {
    app.identity = await getIdentity();
  } catch (e) {
    root.replaceChildren(h('main.page', h('div.await', h('h1', 'This browser can’t hold a device key'), h('p', e.message))));
    return;
  }
  await ensureDevice();
  connectSignal();
  window.addEventListener('hashchange', route);
  route();
}

function guessName() {
  if (native?.defaultName) return native.defaultName;
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone'
    : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'this computer';
  return `${browser} on ${os}`;
}

async function ensureDevice() {
  const stored = currentDevice();
  if (stored?.deviceToken && stored.device?.publicKey === app.identity.publicKey) return;
  const r = await api.post('/devices', {
    name: guessName(),
    platform: native?.platform || 'web',
    caps: native?.caps || { host: false, control: true, input: 'none' },
    publicKey: app.identity.publicKey,
  });
  await saveDevice({ device: r.device, deviceToken: r.deviceToken });
  app.trust.pin(r.device.id, app.identity.publicKey);
}

function connectSignal() {
  const sig = createSignal(currentDevice().deviceToken);
  app.signal = sig;
  sig.on('hello', (m) => {
    app.me = m.device;
    app.roster = { devices: m.devices, revokedKeys: m.revokedKeys || [] };
    native?.onRoster?.(app.roster);
    render();
  });
  sig.on('presence', (m) => {
    const d = app.roster.devices.find((x) => x.id === m.deviceId);
    if (d) { d.online = m.online; if (!m.online) d.lastSeenAt = Date.now(); }
    render();
  });
  sig.on('devices.changed', refreshRoster);
  sig.on('account.changed', async () => {
    // Plan changes arrive from the billing webhook.
    const before = currentUser()?.plan?.id;
    try { const { user } = await api.get('/me'); await setUser(user); } catch { return; }
    if (currentUser()?.plan?.id !== before) toast(`You’re on the ${currentUser().plan.name} plan.`, { kind: 'success' });
    if ((location.hash || '').startsWith('#/settings')) renderSettings(); else render();
  });
  sig.on('device.trusted', async () => { await refreshRoster(); toast('This device is approved. You can connect now.', { kind: 'success' }); });
  sig.on('device.pending', (m) => {
    if (app.me?.trusted) {
      app.pendingToasts.set(m.device.id, toast(`${m.device.name} wants to join your devices.`, { action: { label: 'Review', run: () => approveFlow(m.device) }, ms: 12000 }));
    }
  });
  sig.on('revoked', async () => {
    // Removed from the account: start over, including pinned keys.
    await saveDevice(null);
    app.trust.clear();
    toast('This device was removed from your account.', { kind: 'error' });
    setTimeout(() => location.reload(), 1200);
  });
  sig.on('state', async (s) => {
    renderConnState();
    if (s === 'unauthorized') {
      // Device token no longer valid (removed elsewhere): register again.
      await saveDevice(null);
      app.trust.clear();
      await ensureDevice();
      location.reload();
    }
  });
  if (!native?.signalBridge) sig.connect();
  else if (sig.hello) sig.dispatchEvent(new CustomEvent('hello', { detail: sig.hello }));
}

async function refreshRoster() {
  try {
    const r = await api.get('/devices', { as: 'device' });
    app.roster = { devices: r.devices, revokedKeys: r.revokedKeys || [] };
    app.me = r.devices.find((d) => d.id === currentDevice().device.id) || app.me;
    for (const [id, el] of app.pendingToasts) {
      const d = r.devices.find((x) => x.id === id);
      if (!d || d.trusted) { el.remove(); app.pendingToasts.delete(id); }
    }
    native?.onRoster?.(app.roster);
    render();
  } catch (e) {
    if (e.status !== 401) toast(e.message, { kind: 'error' });
  }
}

// ---------- routing ----------
function route() {
  const hash = location.hash || '#/devices';
  const [, view, id] = hash.split('/');
  if (view !== 'connect' && app.viewer) { app.viewer.close(); app.viewer = null; }
  if (view === 'connect' && id) return showViewer(id);
  if (view === 'settings') return renderSettings();
  render();
}

function render() {
  const [, view] = (location.hash || '#/devices').split('/');
  if (view === 'connect') { app.viewer?.updateRoster?.(app.roster); return; }
  if (view === 'settings') return;
  renderDevices();
}

// ---------- shell ----------
function topbar() {
  const user = currentUser();
  const menu = accountMenu(user);
  return h('header.topbar',
    h('a.wordmark', { href: '#/devices' }, svgIcon('helm'), 'Wheelhouse'),
    h('nav', h('span.conn-state', { id: 'conn-state' }), menu));
}

function renderConnState() {
  const el = $('#conn-state');
  if (!el) return;
  const s = app.signal?.state;
  const map = { online: ['on', 'Connected'], connecting: ['wait', 'Connecting'], offline: ['stop', 'Reconnecting'], idle: ['off', 'Offline'] };
  const [cls, text] = map[s] || ['off', ''];
  el.replaceChildren(h(`i.light.${cls}`), h('span', text));
}

function accountMenu(user) {
  const wrap = h('div.menu');
  const btn = h('button.quiet', { 'aria-haspopup': 'true', 'aria-expanded': 'false' }, svgIcon('settings'), h('span', user?.name || 'Account'));
  let pop = null;
  const close = () => { pop?.remove(); pop = null; btn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', outside, true); };
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  btn.onclick = () => {
    if (pop) return close();
    pop = h('div.menu-pop', { role: 'menu' },
      h('button', { role: 'menuitem', onclick: () => { close(); location.hash = '#/devices'; } }, 'Devices'),
      h('button', { role: 'menuitem', onclick: () => { close(); location.hash = '#/settings'; } }, 'Account and security'),
      h('hr'),
      h('button.danger-item', { role: 'menuitem', onclick: () => { close(); signOutFlow(); } }, 'Sign out'));
    wrap.append(pop);
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', outside, true);
  };
  wrap.append(btn);
  return wrap;
}

async function signOutFlow() {
  const choice = await dialog({
    title: 'Sign out of Wheelhouse?',
    body: native?.caps?.host
      ? 'This computer will stop being reachable from your other devices until you sign in again.'
      : 'You’ll need to approve this browser again next time you sign in.',
    actions: [{ label: 'Cancel', value: false }, { label: 'Sign out', value: true, danger: true }],
  });
  if (!choice) return;
  app.signal?.close?.();
  await logout({ removeDevice: true });
  app.trust.clear();
  await resetIdentity();
  location.replace('index.html');
}

// ---------- devices view ----------
function renderDevices() {
  if (!app.me) {
    root.replaceChildren(topbar(), h('main.page', h('p.empty', 'Loading your devices…')));
    renderConnState();
    return;
  }
  if (!app.me.trusted) return renderAwaitingApproval();

  const devices = app.roster.devices;
  const waiting = devices.filter((d) => !d.trusted);
  const fleet = devices.filter((d) => d.trusted);

  const main = h('main.page');
  main.append(h('div.page-head',
    h('div', h('h1', 'Your devices'), h('p', summary(fleet)))));

  if (waiting.length) {
    main.append(h('section.waiting', { 'aria-label': 'Waiting for approval' },
      h('h2', waiting.length === 1 ? 'A device is waiting for approval' : `${waiting.length} devices are waiting for approval`),
      h('p', { style: { margin: 0, color: 'var(--ink-2)', fontSize: 'var(--fs-sm)' } }, 'Only approve devices you set up yourself.'),
      waiting.map((d) => h('div.item',
        h('span', h('strong', d.name), ' ', h('span', { style: { color: 'var(--ink-2)' } }, `${platformName(d.platform)}, added ${timeAgo(d.createdAt)}`)),
        h('div', { style: { display: 'flex', gap: '6px' } },
          h('button.quiet', { onclick: () => removeFlow(d) }, 'Remove'),
          h('button.primary', { onclick: () => approveFlow(d) }, 'Review and approve'))))));
  }

  const list = h('ul.roster');
  for (const d of sortFleet(fleet)) list.append(deviceRow(d));
  main.append(list);
  if (fleet.length === 1) {
    main.append(h('div.empty',
      h('h3', 'Add your next device'),
      h('p', 'Install Wheelhouse on your phone or another computer and sign in with this account. It will show up here for you to approve.')));
  }
  main.append(addDeviceSection(), historySection());

  root.replaceChildren(topbar(), main);
  renderConnState();
  loadHistory();
}

function summary(fleet) {
  const online = fleet.filter((d) => d.online).length;
  if (!fleet.length) return '';
  return `${online} of ${fleet.length} online`;
}

function sortFleet(list) {
  const meId = app.me.id;
  return [...list].sort((a, b) => (b.online - a.online) || ((a.id === meId) - (b.id === meId)) || a.name.localeCompare(b.name));
}

function deviceRow(d) {
  const isMe = d.id === app.me.id;
  const canHost = d.caps.host;
  const viewOnly = canHost && d.caps.input === 'none';
  const row = h(`li.vessel-row${d.online ? '' : '.offline'}`);
  row.append(h('div.glyph', svgIcon(d.platform)));

  const meta = h('div.vessel-meta',
    h('span.status', h(`i.light.${d.online ? 'on' : 'off'}`), d.online ? 'Online' : `Last seen ${timeAgo(d.lastSeenAt)}`),
    h('span', platformName(d.platform)));
  if (isMe) meta.append(h('span.tag.here', 'This device'));
  if (viewOnly) meta.append(h('span.tag', 'View only'));
  if (!canHost) meta.append(h('span.tag', 'Can control others'));
  if (canHost && !d.allowControl) meta.append(h('span.tag', 'Remote access off'));
  if (canHost && d.requireApproval) meta.append(h('span.tag', 'Asks before each connection'));
  row.append(h('div', h('div.vessel-name', d.name), meta));

  const actions = h('div.vessel-actions');
  if (canHost && !isMe) {
    const reason = !d.online ? `${d.name} is offline` : !d.allowControl ? 'Remote access is turned off on that device' : '';
    actions.append(h('button.primary', {
      disabled: !!reason, title: reason || undefined,
      onclick: () => { location.hash = `#/connect/${d.id}`; },
    }, viewOnly ? 'View screen' : 'Connect'));
  }
  actions.append(deviceMenu(d, isMe));
  row.append(actions);
  return row;
}

function deviceMenu(d, isMe) {
  const wrap = h('div.menu');
  const btn = h('button.quiet.icon-only', { 'aria-label': `Options for ${d.name}`, 'aria-haspopup': 'true' }, svgIcon('more'));
  let pop;
  const close = () => { pop?.remove(); pop = null; document.removeEventListener('click', outside, true); };
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const toggle = (label, key, help) => {
    const input = h('input', { type: 'checkbox', role: 'switch', checked: d[key] });
    input.onchange = async () => {
      try { await api.patch(`/devices/${d.id}`, { [key]: input.checked }); toast(help(input.checked), { kind: 'success' }); }
      catch (e) { input.checked = !input.checked; toast(e.message, { kind: 'error' }); }
    };
    return h('label.switch', h('span', label), input);
  };
  btn.onclick = () => {
    if (pop) return close();
    pop = h('div.menu-pop', { role: 'menu' },
      h('button', { onclick: () => { close(); renameFlow(d); } }, 'Rename'));
    if (d.caps.host) {
      pop.append(h('hr'),
        toggle('Allow remote access', 'allowControl', (v) => (v ? `${d.name} can be opened from your other devices.` : `Nobody can open ${d.name} until you turn this back on.`)),
        toggle('Ask before each connection', 'requireApproval', (v) => (v ? `Someone on ${d.name} must accept each connection.` : `${d.name} accepts your devices without asking.`)));
    }
    pop.append(h('hr'), h('button.danger-item', { onclick: () => { close(); isMe ? signOutFlow() : removeFlow(d); } }, isMe ? 'Sign out of this device' : 'Remove from account'));
    wrap.append(pop);
    document.addEventListener('click', outside, true);
  };
  wrap.append(btn);
  return wrap;
}

async function renameFlow(d) {
  const input = h('input', { value: d.name, maxlength: 60, name: 'name', 'aria-label': 'Device name' });
  const ok = await dialog({
    title: 'Rename device',
    body: h('label.field', 'Name', input),
    actions: [{ label: 'Cancel', value: false }, { label: 'Save name', value: true, primary: true }],
  });
  if (!ok) return;
  const name = input.value.trim();
  if (!name || name === d.name) return;
  try { await api.patch(`/devices/${d.id}`, { name }); toast('Name saved.', { kind: 'success' }); }
  catch (e) { toast(e.message, { kind: 'error' }); }
}

async function removeFlow(d) {
  const ok = await dialog({
    title: `Remove ${d.name}?`,
    body: d.trusted
      ? `${d.name} will be signed out and can no longer open or be opened by your other devices. You can add it again later.`
      : `${d.name} will be signed out. If you didn’t add it yourself, change your password too.`,
    actions: [{ label: 'Cancel', value: false }, { label: 'Remove device', value: true, danger: true }],
  });
  if (!ok) return;
  try { await api.del(`/devices/${d.id}`, { as: 'device' }); toast(`${d.name} removed.`); }
  catch (e) { toast(e.message, { kind: 'error' }); }
}

async function approveFlow(dev) {
  const d = app.roster.devices.find((x) => x.id === dev.id) || dev;
  if (d.trusted) return toast(`${d.name} is already approved.`);
  const code = await pairCode(d.publicKey);
  const ok = await dialog({
    title: `Approve ${d.name}?`,
    body: h('div',
      h('p', `${d.name} is showing a code on its screen. Approve only if it matches this one exactly.`),
      h('div.pair-code', { 'aria-label': `Code ${code}` }, code),
      h('p', { style: { fontSize: 'var(--fs-sm)' } }, 'Once approved, this device can open and control your other devices, and they can open it.')),
    actions: [{ label: 'Codes don’t match', value: 'nomatch' }, { label: 'Codes match, approve', value: true, primary: true }],
  });
  if (ok === 'nomatch') {
    const rm = await dialog({
      title: 'Remove the unknown device?',
      body: 'A mismatched code can mean someone else is trying to add a device to your account. Remove it and change your password.',
      actions: [{ label: 'Keep for now', value: false }, { label: 'Remove device', value: true, danger: true }],
    });
    if (rm) { try { await api.del(`/devices/${d.id}`, { as: 'device' }); location.hash = '#/settings'; } catch (e) { toast(e.message, { kind: 'error' }); } }
    return;
  }
  if (!ok) return;
  try {
    const signature = await app.identity.sign(endorsementMessage(d.id, d.publicKey));
    await api.post(`/devices/${d.id}/approve`, { signature }, { as: 'device' });
    app.trust.pin(d.id, d.publicKey);
    toast(`${d.name} approved.`, { kind: 'success' });
  } catch (e) {
    toast(e.message, { kind: 'error' });
  }
}

async function renderAwaitingApproval() {
  const code = await pairCode(app.identity.publicKey);
  const approvers = app.roster.devices.filter((d) => d.trusted && d.id !== app.me.id);
  const recovering = app.me.recoveryUntil && app.me.recoveryUntil > Date.now();
  const inner = recovering
    ? [
      h('h1', 'Account recovery in progress'),
      h('p', `Your account has no approved devices, so “${app.me.name}” becomes your approved device on ${new Date(app.me.recoveryUntil).toLocaleString()}. The wait stops someone with a stolen password from taking over straight away.`),
      h('p', 'Didn’t start this? Change your password now and remove this device from Account and security.'),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '16px' } },
        h('a.button', { href: '#/settings' }, 'Change password')),
    ]
    : [
      h('h1', 'Approve this device'),
      h('p', `To keep your account safe, a new device has to be approved from one you’ve already set up. This one is called “${app.me.name}”.`),
      h('div.pair-code', { 'aria-label': `Code ${code}` }, code),
      h('ol.steps',
        h('li', approvers.length === 0
          ? 'Open Wheelhouse on a computer or phone that’s already signed in.'
          : approvers.length <= 2
            ? `Open Wheelhouse on ${approvers.map((d) => d.name).join(' or ')}.`
            : `Open Wheelhouse on ${approvers[0].name}, ${approvers[1].name} or another device you’ve approved.`),
        h('li', `Choose “Review and approve” next to ${app.me.name}.`),
        h('li', 'Check the code there matches the one above, then approve.')),
      approvers.length
        ? h('p.hint-line', `Don’t recognise ${approvers.length === 1 ? 'that device' : 'one of those devices'}? Someone else may have your password. Change it from Account and security.`)
        : null,
      h('p.hint-line', 'This page updates by itself once you approve.'),
      h('button.link', { onclick: lostDevicesFlow }, 'Lost access to all your other devices?'),
    ];
  root.replaceChildren(topbar(), h('main.page', h('div.await', inner)));
  renderConnState();
}

// Recovery when every approved device is lost. The server makes the next
// device wait (24 hours by default) before it is trusted, and removing an
// approved device needs the password and two-step code, so a stolen session
// alone can't do this.
async function lostDevicesFlow() {
  const others = app.roster.devices.filter((d) => d.trusted && d.id !== app.me.id);
  const pw = h('input', { type: 'password', name: 'password', autocomplete: 'current-password' });
  const code = h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code' });
  const ok = await dialog({
    title: 'Start over with this device?',
    body: h('div',
      h('p', `This removes your ${others.length === 1 ? 'other approved device' : `${others.length} other approved devices`} and signs them out. This device then becomes your approved device after a 24-hour wait.`),
      h('ul', others.map((d) => h('li', `${d.name} (${platformName(d.platform)})`))),
      h('label.field', 'Password', pw),
      currentUser()?.twoFactor ? h('label.field', 'Code from your authenticator app', code) : null),
    actions: [{ label: 'Cancel', value: false }, { label: 'Remove them and start the wait', value: true, danger: true }],
  });
  if (!ok) return;
  try {
    for (const d of others) {
      // A two-step code works once, so ask again for each extra device.
      const totp = d === others[0] ? code.value : await askCode();
      await api.del(`/devices/${d.id}`, { body: { password: pw.value, totp } });
    }
    // Re-register so the server starts the recovery wait for this device.
    await api.del(`/devices/${app.me.id}`, { as: 'device' }).catch(() => {});
    await saveDevice(null);
    app.trust.clear();
    location.reload();
  } catch (e) { toast(e.message, { kind: 'error' }); }
}

async function askCode() {
  if (!currentUser()?.twoFactor) return undefined;
  const code = h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code' });
  const ok = await dialog({
    title: 'Next code, please',
    body: h('div', h('p', 'Wait for your authenticator app to show a new code, then enter it.'), h('label.field', 'Code', code)),
    actions: [{ label: 'Cancel', value: false }, { label: 'Continue', value: true, primary: true }],
  });
  if (!ok) throw new Error('Stopped before every device was removed.');
  return code.value;
}

// Pricing opens in the browser from the desktop app (the page and checkout
// live on the server, not inside the app).
const pricingUrl = () => new URL('pricing', API_BASE.endsWith('/') ? API_BASE : `${API_BASE}/`).href;
const pricingLink = (label, cls = 'a') => h(cls, { href: pricingUrl(), target: native ? '_blank' : null, rel: 'noopener' }, label);

function planUsage() {
  const plan = currentUser()?.plan;
  if (!plan) return null;
  const used = app.roster.devices.length;
  const full = used >= plan.limits.devices;
  return h(full ? 'p.plan-usage.full' : 'p.plan-usage',
    `${used} of ${plan.limits.devices} devices on your ${plan.name} plan. `,
    full ? 'Remove one you no longer use, or ' : null,
    plan.id === 'pro' ? null : pricingLink(full ? 'see bigger plans' : 'Compare plans'),
    full && plan.id !== 'pro' ? '.' : null);
}

function addDeviceSection() {
  const dl = native ? null : h('a', { href: '/download' }, 'Download for Windows');
  return h('section.add-device',
    h('h2', 'Add a device'),
    planUsage(),
    h('div.way', h('h3', svgIcon('windows'), 'Computers'),
      h('p', 'Install the desktop app and sign in. Your computer can then be opened and fully controlled from your other devices, even with the window closed.'), dl),
    h('div.way', h('h3', svgIcon('android'), 'Phones and tablets'),
      h('p', 'Install Wheelhouse for Android or iPhone. Phones can control your computers. Android phones can also be controlled; iPhones can share their screen to view.')),
    h('div.way', h('h3', svgIcon('web'), 'Any browser'),
      h('p', `Sign in at ${new URL(native?.apiBase || location.origin).host} from any browser to open your devices. Browsers can control others but can’t be controlled.`)));
}

function historySection() {
  return h('section.history', { id: 'history' }, h('h2', 'Recent sessions'), h('p.empty', { style: { padding: '8px 0' } }, 'Loading…'));
}

async function loadHistory() {
  try {
    const { sessions } = await api.get('/sessions');
    const el = $('#history');
    if (!el) return;
    if (!sessions.length) {
      el.replaceChildren(h('h2', 'Recent sessions'), h('p.empty', { style: { padding: '8px 0' } }, 'No sessions yet. Connect to a device to start one.'));
      return;
    }
    const rows = sessions.slice(0, 12).map((s) => h('tr',
      h('td', `${s.fromName || 'Removed device'} to ${s.toName || 'removed device'}`),
      h('td.hide-sm', statusText(s)),
      h('td.num', duration(s)),
      h('td.num', timeAgo(s.startedAt))));
    el.replaceChildren(h('h2', 'Recent sessions'), h('table',
      h('thead', h('tr', h('th', 'Connection'), h('th.hide-sm', 'Result'), h('th', 'Length'), h('th', 'When'))), h('tbody', rows)));
  } catch { /* history is optional */ }
}
const statusText = (s) => ({ ended: 'Completed', active: 'In progress', rejected: 'Declined', missed: 'Not answered' }[s.status] || s.status);
const duration = (s) => {
  if (!s.endedAt || s.status !== 'ended') return '';
  const sec = Math.round((s.endedAt - s.startedAt) / 1000);
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`;
};

// ---------- viewer ----------
function showViewer(id) {
  if (app.viewer?.deviceId === id) return;
  app.viewer?.close();
  const target = app.roster.devices.find((d) => d.id === id);
  if (!target) {
    if (!app.me) { setTimeout(() => showViewer(id), 300); return; }
    toast('That device isn’t on your account any more.', { kind: 'error' });
    location.hash = '#/devices';
    return;
  }
  app.viewer = openViewer({
    root, target, app,
    onExit: () => { app.viewer = null; location.hash = '#/devices'; },
  });
}

// ---------- settings ----------
async function renderSettings() {
  const user = currentUser();
  const main = h('main.page.settings');
  main.append(h('div.page-head', h('div', h('h1', 'Account and security'))));

  // Profile
  const nameForm = h('form', h('label.field', 'Name', h('input', { name: 'name', value: user.name, maxlength: 60 })),
    h('button.primary', { type: 'submit' }, 'Save name'));
  nameForm.onsubmit = async (e) => {
    e.preventDefault();
    try { await updateMe({ name: nameForm.name.value.trim() }); toast('Name saved.', { kind: 'success' }); }
    catch (err) { toast(err.message, { kind: 'error' }); }
  };
  main.append(h('section', h('div', h('h2', 'Profile'), h('p.desc', user.email)), nameForm));

  // Plan
  main.append(h('section', { id: 'plan' }, h('div', h('h2', 'Plan'), h('p.desc', 'No ads on any plan.')), planBody()));

  // Password
  const pwForm = h('form',
    h('label.field', 'Current password', h('input', { name: 'current', type: 'password', autocomplete: 'current-password' })),
    h('label.field', 'New password', h('input', { name: 'next', type: 'password', autocomplete: 'new-password', minlength: 10 }),
      h('span.hint', 'At least 10 characters. Changing it signs you out of other browsers.')),
    h('button.primary', { type: 'submit' }, 'Change password'));
  pwForm.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await updateMe({ currentPassword: pwForm.current.value, newPassword: pwForm.next.value });
      pwForm.reset();
      toast('Password changed.', { kind: 'success' });
    } catch (err) { toast(err.message, { kind: 'error' }); }
  };
  main.append(h('section', h('div', h('h2', 'Password')), pwForm));

  // Two-step sign-in
  const tfa = h('div');
  const drawTfa = () => {
    const on = currentUser().twoFactor;
    tfa.replaceChildren(
      h('p', on ? 'On. Signing in needs your password and a code from your authenticator app.' : 'Off. Turn it on so a stolen password isn’t enough to get into your account.'),
      h('button', { class: on ? 'danger' : 'primary', onclick: on ? disableTfa : enableTfa }, on ? 'Turn off two-step sign-in' : 'Turn on two-step sign-in'));
  };
  async function enableTfa() {
    const pw = h('input', { type: 'password', autocomplete: 'current-password', name: 'pw' });
    const ok = await dialog({ title: 'Confirm it’s you', body: h('label.field', 'Password', pw),
      actions: [{ label: 'Cancel', value: false }, { label: 'Continue', value: true, primary: true }] });
    if (!ok) return;
    let setup;
    try { setup = await api.post('/me/2fa/setup', { password: pw.value }); } catch (e) { return toast(e.message, { kind: 'error' }); }
    const qr = qrcode(0, 'M'); qr.addData(setup.otpauthUrl); qr.make();
    const code = h('input.code-input', { inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code', name: 'code' });
    const go = await dialog({
      title: 'Scan with your authenticator app',
      body: h('div',
        h('p', 'Use Google Authenticator, 1Password, Authy or any app that supports TOTP codes.'),
        h('div.qr', h('img', { src: qr.createDataURL(5, 0), alt: 'QR code for your authenticator app' })),
        h('p', { style: { fontSize: 'var(--fs-sm)' } }, 'Can’t scan? Enter this key instead:'),
        h('p.secret', setup.secret.match(/.{1,4}/g).join(' ')),
        h('label.field', 'Code from the app', code)),
      actions: [{ label: 'Cancel', value: false }, { label: 'Turn on', value: true, primary: true }],
    });
    if (!go) return;
    try {
      const r = await api.post('/me/2fa/enable', { code: code.value });
      await setUser(r.user);
      drawTfa();
      await dialog({
        title: 'Save your recovery codes',
        body: h('div', h('p', 'Each code works once if you lose your phone. Store them somewhere safe, like a password manager.'),
          h('div.codes', r.recoveryCodes.map((c) => h('span', c)))),
        actions: [{ label: 'I’ve saved them', value: true, primary: true }],
      });
    } catch (e) { toast(e.message, { kind: 'error' }); }
  }
  async function disableTfa() {
    const pw = h('input', { type: 'password', name: 'pw', autocomplete: 'current-password' });
    const code = h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code' });
    const ok = await dialog({ title: 'Turn off two-step sign-in?', body: h('div', h('label.field', 'Password', pw), h('label.field', 'Code or recovery code', code)),
      actions: [{ label: 'Cancel', value: false }, { label: 'Turn off', value: true, danger: true }] });
    if (!ok) return;
    try { const r = await api.post('/me/2fa/disable', { password: pw.value, code: code.value }); await setUser(r.user); drawTfa(); toast('Two-step sign-in is off.'); }
    catch (e) { toast(e.message, { kind: 'error' }); }
  }
  drawTfa();
  main.append(h('section', h('div', h('h2', 'Two-step sign-in'), h('p.desc', 'A code from your phone each time you sign in on a new browser or device.')), tfa));

  // Encryption explainer
  main.append(h('section', h('div', h('h2', 'How your sessions are protected')),
    h('div',
      h('p', 'Screens, keystrokes, clipboard and files travel straight between your devices over an encrypted WebRTC link (DTLS and SRTP). The relay server, when one is needed, only forwards encrypted packets.'),
      h('p', 'Each device holds its own signing key that never leaves it. Before a session starts, both devices sign their encryption certificates with those keys and check each other’s signature, so not even the Wheelhouse server can listen in or pose as one of your devices.'),
      h('p', 'New devices only join after you approve them from a device you already trust and compare a code on both screens.'))));

  // Activity
  const events = h('ul.events', h('li', h('span', 'Loading…')));
  main.append(h('section', h('div', h('h2', 'Security activity'), h('p.desc', 'Sign-ins and device changes on your account.')), events));
  // Delete account
  main.append(h('section', h('div', h('h2', 'Delete account'),
    h('p.desc', 'Erases your account, every device on it and your session history. This can’t be undone.')),
  h('div', h('button.danger', { onclick: deleteAccountFlow }, 'Delete account'))));

  root.replaceChildren(topbar(), main);
  renderConnState();
  try {
    const r = await api.get('/me/events');
    events.replaceChildren(...r.events.slice(0, 30).map((ev) => h('li', h('span', eventText(ev)), h('span', timeAgo(ev.created_at)))));
  } catch { events.replaceChildren(h('li', h('span', 'Couldn’t load activity.'))); }
}

const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function planBody() {
  const user = currentUser();
  const plan = user.plan || { id: 'free', name: 'Free', limits: { devices: 3, sessions: 1, sessionMinutes: 60 } };
  const l = plan.limits;
  const facts = [
    `${l.devices} devices`,
    l.sessions === 1 ? 'one session at a time' : `${l.sessions} sessions at a time`,
    l.sessionMinutes ? `sessions up to ${l.sessionMinutes} minutes` : 'no session time limit',
  ].join(', ');
  const body = h('div', h('p', h('strong', plan.name), `: ${facts}.`));
  if (plan.status === 'past_due') body.append(h('p.warn', 'Your last payment didn’t go through. Update your payment details so you keep this plan.'));
  else if (plan.cancelsAt) body.append(h('p.desc', `Ends on ${fmtDate(plan.cancelsAt)}. After that you move to Free.`));
  else if (plan.renewsAt) body.append(h('p.desc', `Renews on ${fmtDate(plan.renewsAt)}.`));

  const row = h('div.row', { style: { marginTop: '12px' } });
  if (plan.id === 'free') row.append(pricingLink('See plans', 'a.button.primary'));
  else if (plan.source === 'apple') body.append(h('p.desc', 'Billed through the App Store. Change or cancel it on your iPhone or iPad: Settings, your name, Subscriptions.'));
  else if (plan.source === 'google') body.append(h('p.desc', 'Billed through Google Play. Change or cancel it in the Play Store app: your profile, Payments and subscriptions.'));
  else if (user.canManageBilling) {
    row.append(h('button.primary', { onclick: changePlanFlow }, 'Change plan'), h('button', { onclick: openPortal }, 'Payment and invoices'));
  } else body.append(h('p.desc', 'Included by this Wheelhouse server.'));
  body.append(row);
  return body;
}

async function changePlanFlow() {
  const current = currentUser().plan.id;
  let plans;
  try { ({ plans } = await api.get('/plans', { as: 'none' })); } catch (e) { return toast(e.message, { kind: 'error' }); }
  const paid = plans.filter((p) => p.id !== 'free');
  const money = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  const choice = (name, value, label, checked) => h('label.choice', h('input', { type: 'radio', name, value, checked }), h('span', label));
  const planPick = h('fieldset.choices', h('legend', 'Plan'), ...paid.map((p) => choice('plan', p.id,
    `${p.name}: ${p.limits.devices} devices, ${p.limits.sessions} sessions at a time`, p.id !== current)));
  const intervalPick = h('fieldset.choices', h('legend', 'Billing'),
    ...['yearly', 'monthly'].map((i) => choice('interval', i, i === 'yearly' ? 'Yearly' : 'Monthly', i === 'yearly')));
  const priceLine = h('p.desc');
  const form = h('form', planPick, intervalPick, priceLine);
  const update = () => {
    const p = paid.find((x) => x.id === form.plan.value);
    const i = form.interval.value;
    priceLine.textContent = p ? `${money(p.price[i])} ${i === 'yearly' ? 'a year' : 'a month'}. Moving up is charged now for the rest of the period; moving down is credited.` : '';
  };
  form.onchange = update;
  update();
  const ok = await dialog({ title: 'Change plan', body: form, actions: [{ label: 'Cancel', value: false }, { label: 'Change plan', value: true, primary: true }] });
  if (!ok) return;
  try {
    const r = await api.post('/billing/change', { plan: form.plan.value, interval: form.interval.value });
    await setUser(r.user);
    toast(`You’re on the ${r.user.plan.name} plan.`, { kind: 'success' });
    renderSettings();
  } catch (e) { toast(e.message, { kind: 'error' }); }
}

async function openPortal() {
  // Open the tab first so pop-up blockers allow it, then point it at Paddle.
  const tab = native ? null : window.open('', '_blank');
  try {
    const { url } = await api.post('/billing/portal', {});
    if (tab) { tab.opener = null; tab.location.href = url; } else window.open(url, '_blank');
  } catch (e) { tab?.close(); toast(e.message, { kind: 'error' }); }
}

async function deleteAccountFlow() {
  const user = currentUser();
  const pw = h('input', { type: 'password', name: 'password', autocomplete: 'current-password' });
  const code = h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code' });
  const ok = await dialog({
    title: 'Delete your Wheelhouse account?',
    body: h('div',
      user.plan?.source === 'apple'
        ? h('p.warn', 'Your App Store subscription keeps renewing until you cancel it yourself: on your iPhone or iPad, open Settings, your name, Subscriptions. Apple doesn’t let us cancel it for you.')
        : user.plan?.id !== 'free' && user.plan?.source ? h('p', 'Your subscription is cancelled at the same time, with no further charges.') : null,
      h('p', `This erases ${user.email}, signs out all ${app.roster.devices.length === 1 ? 'of your devices' : `${app.roster.devices.length} of your devices`} and removes your session history. You can sign up again later with the same email.`),
      h('label.field', 'Password', pw),
      user.twoFactor ? h('label.field', 'Code from your authenticator app', code) : null),
    actions: [{ label: 'Keep my account', value: false }, { label: 'Delete account', value: true, danger: true }],
  });
  if (!ok) return;
  try {
    await api.del('/me', { body: { password: pw.value, totp: code.value || undefined } });
  } catch (e) { return toast(e.message, { kind: 'error' }); }
  app.signal?.close?.();
  await logout({ removeDevice: true });
  app.trust.clear();
  await resetIdentity();
  location.replace('index.html?deleted=1');
}

const eventText = (ev) => ({
  signup: 'Account created',
  login: `Signed in${ev.ip ? ` from ${ev.ip}` : ''}`,
  login_failed: `Failed sign-in (${ev.detail === '2fa' ? 'wrong code' : 'wrong password'})${ev.ip ? ` from ${ev.ip}` : ''}`,
  password_changed: 'Password changed',
  '2fa_enabled': 'Two-step sign-in turned on',
  '2fa_disabled': 'Two-step sign-in turned off',
  device_added: `Device added: ${ev.detail}`,
  device_approved: `Device approved: ${ev.detail}`,
  device_removed: `Device removed: ${ev.detail}`,
  device_recovered: ev.detail || 'Device approved after the recovery wait',
  plan_changed: `Plan changed to ${ev.detail}`,
  plan_change_requested: `Plan change requested (${ev.detail})`,
}[ev.kind] || ev.kind);

boot().catch((e) => {
  console.error(e);
  if (e instanceof ApiError && e.status === 401) return location.replace('index.html');
  root.replaceChildren(h('main.page', h('div.await', h('h1', 'Wheelhouse couldn’t start'), h('p', e.message),
    h('button.primary', { onclick: () => location.reload() }, 'Try again'))));
});
