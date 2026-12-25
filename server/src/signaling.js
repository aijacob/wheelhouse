import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { sha256 } from './crypto.js';
import { publicDevice, revokedKey } from './db.js';
import { iceServersFor } from './turn.js';
import { securityLog, errorLog } from './log.js';
import { planFor } from './plans.js';

const PENDING_TIMEOUT_MS = 45_000;
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 25_000;
const MAX_MSG_PER_10S = 600;
const MAX_PENDING_PER_DEVICE = 3;

export class Hub {
  constructor({ cfg, db }) {
    this.cfg = cfg;
    this.db = db;
    this.sockets = new Map();   // deviceId -> ws
    this.byUser = new Map();    // userId -> Set<deviceId>
    this.sessions = new Map();  // sessionId -> session
    this.timeScale = cfg.sessionTimeScale || 1; // tests shrink plan time limits
  }

  attach(server) {
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
    this.wss.on('connection', (ws, req) => this.#onConnection(ws, req));
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { /* closed */ }
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const s of this.sessions.values()) clearTimeout(s.timer);
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.wss?.close();
  }

  // ---------- used by the REST API ----------
  isOnline = (deviceId) => this.sockets.has(deviceId);

  sendTo(deviceId, msg) {
    const ws = this.sockets.get(deviceId);
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  notifyUser(userId, msg, exceptDeviceId) {
    for (const id of this.byUser.get(userId) ?? []) if (id !== exceptDeviceId) this.sendTo(id, msg);
  }

  refreshDevice(row) {
    const ws = this.sockets.get(row.id);
    if (ws) ws.device = row;
  }

  revoke(deviceId) {
    const ws = this.sockets.get(deviceId);
    if (!ws) return;
    this.sendTo(deviceId, { type: 'revoked' });
    ws.close(4003, 'revoked');
  }

  // ---------- connection lifecycle ----------
  #onConnection(ws, req) {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.msgWindow = { start: Date.now(), n: 0 };
    // The proxy appends the address it saw, so only the last entry can be believed.
    ws.ip = (this.cfg.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim()) || req.socket.remoteAddress;

    const url = new URL(req.url, 'http://x');
    const qsToken = url.searchParams.get('token');
    if (qsToken) {
      this.#authenticate(ws, qsToken);
    } else {
      ws.authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), AUTH_TIMEOUT_MS);
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(4000, 'binary not supported');
      if (!this.#withinRate(ws)) { securityLog('ws_rate_limited', { device: ws.device?.id ?? null }); return ws.close(4008, 'rate limit'); }
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return this.#err(ws, 'bad_json', 'Malformed message'); }
      if (!msg || typeof msg.type !== 'string') return this.#err(ws, 'bad_message', 'Missing type');
      // Anything thrown in here would take the whole server down, and anyone can open a socket.
      try {
        if (ws.device) return this.#handle(ws, msg);
        if (msg.type === 'auth') return this.#authenticate(ws, msg.token);
        ws.close(4001, 'not authenticated');
      } catch (e) {
        errorLog('ws_message_failed', e);
        this.#err(ws, 'bad_message', 'Malformed message');
      }
    });

    ws.on('close', () => this.#onClose(ws));
    ws.on('error', () => {});
  }

  #withinRate(ws) {
    const t = Date.now();
    if (t - ws.msgWindow.start > 10_000) ws.msgWindow = { start: t, n: 0 };
    return ++ws.msgWindow.n <= MAX_MSG_PER_10S;
  }

  #authenticate(ws, token) {
    clearTimeout(ws.authTimer);
    const device = typeof token === 'string' && token ? this.db.findDeviceByTokenHash(sha256(token)) : null;
    if (!device) { securityLog('ws_bad_token', { ip: ws.ip }); return ws.close(4001, 'invalid token'); }

    // One live socket per device: a reconnect replaces the old one.
    const old = this.sockets.get(device.id);
    if (old && old !== ws) { old.replaced = true; old.close(4002, 'replaced'); }

    ws.device = device;
    this.sockets.set(device.id, ws);
    if (!this.byUser.has(device.user_id)) this.byUser.set(device.user_id, new Set());
    this.byUser.get(device.user_id).add(device.id);
    this.db.touchDevice(device.id);

    ws.send(JSON.stringify({
      type: 'hello',
      device: publicDevice(device, true),
      devices: this.db.listDevices(device.user_id).map((d) => publicDevice(d, this.isOnline(d.id))),
      revokedKeys: this.db.listRevokedDevices(device.user_id).map(revokedKey),
      iceServers: iceServersFor(this.cfg, device.id, { turn: !!device.trusted }),
    }));
    this.notifyUser(device.user_id, { type: 'presence', deviceId: device.id, online: true }, device.id);
  }

  #onClose(ws) {
    clearTimeout(ws.authTimer);
    const device = ws.device;
    if (!device || this.closed) return;
    if (this.sockets.get(device.id) === ws) {
      this.sockets.delete(device.id);
      this.byUser.get(device.user_id)?.delete(device.id);
      this.db.touchDevice(device.id);
      this.notifyUser(device.user_id, { type: 'presence', deviceId: device.id, online: false });
      for (const s of [...this.sessions.values()]) {
        if (s.from === device.id || s.to === device.id) this.#endSession(s, 'peer-disconnected', device.id);
      }
    }
  }

  #err(ws, code, message, ref) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'error', code, message, ...(ref ? { ref } : {}) }));
  }

  // ---------- messages ----------
  #handle(ws, msg) {
    const me = ws.device;
    switch (msg.type) {
      case 'ping':
        return ws.send(JSON.stringify({ type: 'pong', t: msg.t }));

      case 'session.request': {
        const target = this.db.findDevice(String(msg.to || ''));
        const mode = msg.mode === 'view' ? 'view' : 'control';
        const reject = (reason, message) => ws.send(JSON.stringify({ type: 'session.rejected', to: msg.to, ref: msg.ref, reason, message }));
        if (!target || target.user_id !== me.user_id) return reject('not_found', 'Device not found');
        if (target.id === me.id) return reject('self', 'A device cannot connect to itself');
        if (!me.trusted) return reject('untrusted_source', 'Approve this device from one of your other devices first');
        if (!target.trusted) return reject('untrusted_target', 'That device is waiting for approval');
        const caps = JSON.parse(target.caps);
        if (!caps.host) return reject('not_host', 'That device cannot be controlled');
        if (!target.allow_control) return reject('disabled', 'Remote access is turned off on that device');
        if (!this.isOnline(target.id)) return reject('offline', 'That device is offline');
        const pending = [...this.sessions.values()].filter((x) => x.from === me.id && x.state === 'pending').length;
        if (pending >= MAX_PENDING_PER_DEVICE) return reject('busy', 'Wait for your other connection requests to finish');
        const plan = planFor(this.db.findUser(me.user_id)?.plan);
        const open = [...this.sessions.values()].filter((x) => x.userId === me.user_id).length;
        if (open >= plan.limits.sessions) {
          return reject('plan_sessions', plan.limits.sessions === 1
            ? `Your ${plan.name} plan allows one session at a time. End the current session first, or change your plan.`
            : `Your ${plan.name} plan allows ${plan.limits.sessions} sessions at a time. End one first, or change your plan.`);
        }

        const s = {
          id: crypto.randomUUID(), userId: me.user_id, from: me.id, to: target.id, mode, state: 'pending',
        };
        s.timer = setTimeout(() => this.#endSession(s, 'timeout'), PENDING_TIMEOUT_MS);
        this.sessions.set(s.id, s);
        this.db.logSessionStart(s);
        this.sendTo(target.id, {
          type: 'session.incoming', sessionId: s.id, mode,
          from: { id: me.id, name: me.name, platform: me.platform, publicKey: me.public_key },
        });
        return ws.send(JSON.stringify({ type: 'session.pending', sessionId: s.id, to: target.id, ref: msg.ref }));
      }

      case 'session.accept': {
        const s = this.sessions.get(msg.sessionId);
        if (!s || s.to !== me.id || s.state !== 'pending') return this.#err(ws, 'bad_session', 'Unknown session', msg.sessionId);
        clearTimeout(s.timer);
        s.state = 'active';
        this.db.logSessionActive(s.id);
        this.#applyTimeLimit(s);
        return this.sendTo(s.from, { type: 'session.accepted', sessionId: s.id });
      }

      case 'session.reject': {
        const s = this.sessions.get(msg.sessionId);
        if (!s || s.to !== me.id || s.state !== 'pending') return this.#err(ws, 'bad_session', 'Unknown session', msg.sessionId);
        clearTimeout(s.timer);
        this.sessions.delete(s.id);
        this.db.logSessionEnd(s.id, 'rejected', String(msg.reason || 'declined').slice(0, 64));
        return this.sendTo(s.from, { type: 'session.rejected', sessionId: s.id, reason: String(msg.reason || 'declined').slice(0, 64) });
      }

      case 'session.end': {
        const s = this.sessions.get(msg.sessionId);
        if (!s || (s.from !== me.id && s.to !== me.id)) return;
        return this.#endSession(s, String(msg.reason || 'ended').slice(0, 64), me.id);
      }

      case 'signal': {
        const s = this.sessions.get(msg.sessionId);
        if (!s || s.state !== 'active' || (s.from !== me.id && s.to !== me.id)) {
          return this.#err(ws, 'bad_session', 'Unknown session', msg.sessionId);
        }
        if (!msg.data || typeof msg.data !== 'object') return this.#err(ws, 'bad_signal', 'Missing data');
        const other = s.from === me.id ? s.to : s.from;
        return this.sendTo(other, { type: 'signal', sessionId: s.id, data: msg.data });
      }

      default:
        return this.#err(ws, 'unknown_type', `Unknown message type ${msg.type}`);
    }
  }

  // Plans with a session length limit: warn both devices five minutes
  // before the end, then close the session. Reconnecting starts a new one.
  #applyTimeLimit(s) {
    const minutes = planFor(this.db.findUser(s.userId)?.plan).limits.sessionMinutes;
    if (!minutes) return;
    const total = minutes * 60_000 * this.timeScale;
    const warnAt = Math.max(0, total - 5 * 60_000 * this.timeScale);
    s.warnTimer = setTimeout(() => {
      for (const id of [s.from, s.to]) this.sendTo(id, { type: 'session.notice', sessionId: s.id, code: 'ending_soon', minutesLeft: Math.min(5, minutes) });
    }, warnAt);
    s.timer = setTimeout(() => this.#endSession(s, 'plan-time-limit'), total);
  }

  #endSession(s, reason, byDeviceId) {
    if (!this.sessions.has(s.id)) return;
    clearTimeout(s.timer);
    clearTimeout(s.warnTimer);
    this.sessions.delete(s.id);
    const wasPending = s.state === 'pending';
    this.db.logSessionEnd(s.id, wasPending ? 'missed' : 'ended', reason);
    for (const id of [s.from, s.to]) {
      if (id === byDeviceId) continue;
      if (wasPending && id === s.from) this.sendTo(id, { type: 'session.rejected', sessionId: s.id, reason });
      else this.sendTo(id, { type: 'session.end', sessionId: s.id, reason });
    }
  }
}
