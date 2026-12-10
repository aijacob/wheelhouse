// Small DOM and encoding helpers shared by every page.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// h('button.primary', { onclick, disabled: true }, 'Label', childNode)
export function h(tag, attrs = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = {};
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += (el.className ? ' ' : '') + v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const svgIcon = (name, cls = 'icon') => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `icons.svg#${name}`);
  s.append(u);
  return s;
};

export function b64u(bytes) {
  let s = '';
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64u(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export const utf8 = (s) => new TextEncoder().encode(s);
export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export function formatBytes(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

export function timeAgo(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  const d = Math.round(hr / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ts).toLocaleDateString();
}

export const platformName = (p) => ({
  windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android', ios: 'iPhone / iPad', web: 'Web browser',
}[p] || p);

let toastHost;
export function toast(message, { kind = 'info', ms = 4200, action } = {}) {
  if (!toastHost) {
    toastHost = h('div.toasts', { role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const t = h(`div.toast.${kind}`, h('span', message));
  if (action) t.append(h('button.link', { onclick: () => { action.run(); t.remove(); } }, action.label));
  toastHost.append(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
  return t;
}

// Promise-based modal dialog built on <dialog>. Resolves with the value of
// the button pressed, or null on Escape.
export function dialog({ title, body, actions = [{ label: 'OK', value: true, primary: true }], className = '' }) {
  return new Promise((resolve) => {
    const d = h(`dialog.modal${className ? '.' + className : ''}`);
    const form = h('form', { method: 'dialog' });
    form.append(h('h2', title));
    if (body) form.append(body instanceof Node ? body : h('p', body));
    const row = h('div.modal-actions');
    // Reverse DOM order (CSS flips it back) so Enter triggers the primary action.
    for (const a of [...actions].reverse()) {
      row.append(h(`button${a.primary ? '.primary' : ''}${a.danger ? '.danger' : ''}${!a.primary && !a.danger ? '.quiet' : ''}`,
        { value: String(a.value), type: a.submit === false ? 'button' : 'submit' }, a.label));
    }
    form.append(row);
    d.append(form);
    document.body.append(d);
    d.addEventListener('close', () => {
      const v = d.returnValue;
      const match = actions.find((a) => String(a.value) === v);
      d.remove();
      resolve(match ? match.value : null);
    });
    d.showModal();
    form.querySelector('input, button.primary, button')?.focus();
  });
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isTouchDevice() {
  return matchMedia('(pointer: coarse)').matches;
}
