import crypto from 'node:crypto';
import WebSocket from 'ws';
import { createServer } from '../src/index.js';
import { loadConfig } from '../src/config.js';

export async function startServer(overrides = {}) {
  const cfg = loadConfig({
    NODE_ENV: 'test', DB_PATH: ':memory:', JWT_SECRET: 'x'.repeat(48), DATA_KEY: 'k'.repeat(48),
    TURN_URLS: 'turn:turn.example.com:3478', TURN_SECRET: 'turnsecret', SIGNUP_LIMIT: '1000',
    // Most tests aren't about plans; plans.test.js starts servers on the Free plan.
    DEFAULT_PLAN: 'pro', ...overrides,
  });
  const srv = createServer(cfg);
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  return { ...srv, base, wsBase: `ws://127.0.0.1:${addr.port}/ws` };
}

export function client(base) {
  const call = async (method, path, { body, token, device } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (device) headers.authorization = `Device ${device}`;
    const res = await fetch(base + '/api' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ...json };
  };
  return {
    get: (p, o) => call('GET', p, o),
    post: (p, body, o = {}) => call('POST', p, { ...o, body }),
    patch: (p, body, o = {}) => call('PATCH', p, { ...o, body }),
    del: (p, o = {}) => call('DELETE', p, o),
  };
}

export function newKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  return { pub, sign: (msg) => crypto.sign(null, Buffer.from(msg), privateKey).toString('base64url') };
}

export async function signupAndDevice(api, email, { platform = 'windows', caps } = {}) {
  const s = await api.post('/auth/signup', { email, password: 'correct horse battery', name: 'Test' });
  const keys = newKeys();
  const d = await api.post('/devices', {
    name: `${platform}-1`, platform, publicKey: keys.pub,
    caps: caps ?? { host: true, control: true, input: 'desktop', clipboard: true, files: true, apps: true },
  }, { token: s.accessToken });
  return { ...s, device: d.device, deviceToken: d.deviceToken, keys, pairCode: d.pairCode };
}

export function connectWs(wsBase, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}?token=${encodeURIComponent(token)}`);
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(msg); } else queue.push(msg);
    });
    ws.next = (pred, ms = 3000) => {
      const p = typeof pred === 'string' ? (m) => m.type === pred : pred;
      const i = queue.findIndex(p);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((res, rej) => {
        const w = { pred: p, resolve: res, timer: setTimeout(() => rej(new Error(`timeout waiting for ${pred}`)), ms) };
        waiters.push(w);
      });
    };
    ws.sendJson = (m) => ws.send(JSON.stringify(m));
    ws.closed = new Promise((res) => ws.on('close', (code, reason) => res({ code, reason: reason.toString() })));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}
