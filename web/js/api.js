// REST client with token storage and silent refresh.

const native = window.wheelhouseNative;
export const API_BASE = native?.apiBase || location.origin;

const store = native?.secureStore || {
  get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => (v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v))),
};

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

let auth = null;      // { accessToken, refreshToken, accessExp, user }
let device = null;    // { device, deviceToken }
let refreshing = null;

export async function loadState() {
  auth = await store.get('wh.auth');
  device = await store.get('wh.device');
  return { auth, device };
}

async function saveAuth(a) {
  auth = a ? { accessToken: a.accessToken, refreshToken: a.refreshToken, accessExp: Date.now() + (a.accessExpiresIn || 900) * 1000 - 30_000, user: a.user } : null;
  await store.set('wh.auth', auth);
}
export async function saveDevice(d) { device = d; await store.set('wh.device', d); }

export const currentUser = () => auth?.user ?? null;
export const currentDevice = () => device;
export const isSignedIn = () => !!auth?.refreshToken;

async function refresh() {
  if (!auth?.refreshToken) throw new ApiError(401, 'unauthorized', 'Sign in again');
  refreshing ??= (async () => {
    try {
      const r = await raw('POST', '/auth/refresh', { refreshToken: auth.refreshToken });
      await saveAuth(r);
    } catch (e) {
      if (e.status === 401) await saveAuth(null);
      throw e;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function raw(method, path, body, headers = {}) {
  let res;
  try {
    res = await fetch(API_BASE + '/api' + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'offline', 'Can’t reach the Wheelhouse server. Check your connection.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error || 'error', json.message || `Request failed (${res.status})`);
  return json;
}

export async function call(method, path, body, { as = 'user' } = {}) {
  if (as === 'device') {
    if (!device?.deviceToken) throw new ApiError(401, 'no_device', 'This device is not registered');
    return raw(method, path, body, { authorization: `Device ${device.deviceToken}` });
  }
  if (as === 'none') return raw(method, path, body);
  if (!auth) throw new ApiError(401, 'unauthorized', 'Sign in again');
  if (Date.now() > auth.accessExp) await refresh();
  try {
    return await raw(method, path, body, { authorization: `Bearer ${auth.accessToken}` });
  } catch (e) {
    if (e.status !== 401 || e.code === 'bad_credentials' || e.code === 'bad_totp') throw e;
    await refresh();
    return raw(method, path, body, { authorization: `Bearer ${auth.accessToken}` });
  }
}

export async function signup(email, password, name) {
  await saveAuth(await raw('POST', '/auth/signup', { email, password, name }));
  return auth.user;
}
export async function login(email, password, totp) {
  await saveAuth(await raw('POST', '/auth/login', { email, password, totp: totp || undefined }));
  return auth.user;
}
export async function logout({ removeDevice = true } = {}) {
  try {
    if (removeDevice && device?.device?.id) await call('DELETE', `/devices/${device.device.id}`, null, { as: 'device' });
  } catch { /* best effort */ }
  try { if (auth?.refreshToken) await raw('POST', '/auth/logout', { refreshToken: auth.refreshToken }); } catch { /* ignore */ }
  await saveAuth(null);
  if (removeDevice) await saveDevice(null);
}
export async function updateMe(patch) {
  const r = await call('PATCH', '/me', patch);
  if (r.refreshToken) await saveAuth(r);
  else if (auth) { auth.user = r.user; await store.set('wh.auth', auth); }
  return r.user;
}
export async function setUser(user) { if (auth) { auth.user = user; await store.set('wh.auth', auth); } }

export const api = {
  get: (p, o) => call('GET', p, null, o),
  post: (p, b, o) => call('POST', p, b, o),
  patch: (p, b, o) => call('PATCH', p, b, o),
  del: (p, o = {}) => call('DELETE', p, o.body ?? null, o),
};
