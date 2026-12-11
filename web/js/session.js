// WebRTC session, both ends.
//
// HostSession runs on the device being controlled (desktop app's hidden
// session window, or a test harness). ControllerSession runs wherever the
// user is controlling from (browser, desktop app, mobile app uses its own
// Dart port of this file).
//
// Media and data go peer to peer over DTLS/SRTP. Before any of it flows,
// each side checks that the other side's DTLS certificate fingerprint was
// signed by that device's Ed25519 key (see identity.js handshakeMessage).

import { handshakeMessage, verifySignature, linkCode } from './identity.js';

const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const RPC_TIMEOUT = 30_000;

export class SessionError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// ---------- shared helpers ----------

function frame(xid, chunk) {
  const out = new Uint8Array(4 + chunk.byteLength);
  new DataView(out.buffer).setUint32(0, xid);
  out.set(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), 4);
  return out;
}

function waitDrain(dc) {
  if (dc.bufferedAmount < HIGH_WATER) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { dc.removeEventListener('bufferedamountlow', done); dc.removeEventListener('close', done); resolve(); };
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
}

async function sendStream(dc, xid, size, read, onProgress) {
  dc.bufferedAmountLowThreshold = 256 * 1024;
  let off = 0;
  while (off < size) {
    if (dc.readyState !== 'open') throw new SessionError('Connection closed during transfer', 'closed');
    await waitDrain(dc);
    const chunk = await read(off, Math.min(CHUNK, size - off));
    if (!chunk || chunk.byteLength === 0) throw new SessionError('File ended early', 'short_read');
    dc.send(frame(xid, chunk));
    off += chunk.byteLength;
    onProgress?.(off, size);
  }
}

class Rpc {
  constructor(send) { this.send = send; this.next = 1; this.pending = new Map(); }
  call(m, p = {}, timeout = RPC_TIMEOUT) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new SessionError(`${m} timed out`, 'timeout')); }, timeout);
      this.pending.set(id, { resolve, reject, t });
      this.send({ t: 'req', id, m, p });
    });
  }
  settle(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.t);
    this.pending.delete(msg.id);
    msg.ok ? p.resolve(msg.r) : p.reject(new SessionError(msg.e || 'Request failed', 'remote'));
  }
  failAll(err) { for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(err); } this.pending.clear(); }
}

class Base extends EventTarget {
  constructor({ signal, identity, iceServers }) {
    super();
    this.signal = signal;
    this.identity = identity;
    this.iceServers = iceServers;
    this.pc = null;
    this.channels = {};
    this.pendingCandidates = [];
    this.remoteSet = false;
    this.closed = false;
    this.offSignal = [];
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) { const h = (e) => fn(e.detail); this.addEventListener(type, h); return () => this.removeEventListener(type, h); }

  makePc() {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers, bundlePolicy: 'max-bundle' });
    pc.onicecandidate = (e) => {
      if (e.candidate) this.signal.send({ type: 'signal', sessionId: this.sessionId, data: { candidate: e.candidate.toJSON() } });
    };
    pc.onconnectionstatechange = () => {
      this.emit('connection', pc.connectionState);
      if (pc.connectionState === 'failed') this.end('connection-failed');
    };
    this.pc = pc;
    return pc;
  }

  async addCandidate(c) {
    if (!this.remoteSet) { this.pendingCandidates.push(c); return; }
    try { await this.pc.addIceCandidate(c); } catch { /* stale candidate */ }
  }

  async flushCandidates() {
    this.remoteSet = true;
    for (const c of this.pendingCandidates.splice(0)) await this.addCandidate(c);
  }

  sendCtl(obj) {
    const dc = this.channels.ctl;
    if (dc?.readyState === 'open') dc.send(JSON.stringify(obj));
  }

  listenSignals() {
    this.offSignal.push(this.signal.on('signal', (m) => { if (m.sessionId === this.sessionId) this.onSignal(m.data); }));
    this.offSignal.push(this.signal.on('session.end', (m) => { if (m.sessionId === this.sessionId) this.end(m.reason || 'ended', { remote: true }); }));
  }

  async verifyPeer(role, sdp, sig) {
    const ok = sig && await verifySignature(this.peerKey, handshakeMessage(this.sessionId, role, sdp), sig);
    if (!ok) {
      this.end('security-check-failed');
      throw new SessionError('The other device could not prove its identity. The connection was stopped.', 'security');
    }
  }

  async stats() {
    if (!this.pc) return null;
    const report = await this.pc.getStats();
    const out = { rtt: null, fps: null, kbps: null, relay: false, codec: null };
    let pairId;
    report.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId; });
    report.forEach((s) => {
      if (s.type === 'candidate-pair' && (s.id === pairId || (!pairId && s.nominated && s.state === 'succeeded'))) {
        if (s.currentRoundTripTime != null) out.rtt = Math.round(s.currentRoundTripTime * 1000);
        const local = report.get(s.localCandidateId);
        const remote = report.get(s.remoteCandidateId);
        out.relay = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
      }
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        out.fps = s.framesPerSecond ?? null;
        if (this._lastIn && s.bytesReceived != null) {
          const dt = (s.timestamp - this._lastIn.t) / 1000;
          if (dt > 0) out.kbps = Math.round(((s.bytesReceived - this._lastIn.b) * 8) / dt / 1000);
        }
        this._lastIn = { t: s.timestamp, b: s.bytesReceived };
        const codec = report.get(s.codecId);
        out.codec = codec?.mimeType?.split('/')[1] ?? null;
      }
    });
    return out;
  }

  end(reason = 'ended', { remote = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    if (!remote) this.signal.send({ type: 'session.end', sessionId: this.sessionId, reason });
    this.offSignal.forEach((f) => f());
    this.rpc?.failAll(new SessionError('Session ended', 'closed'));
    try { this.pc?.close(); } catch { /* ignore */ }
    this.emit('end', reason);
  }
}

// ---------- controller ----------

export class ControllerSession extends Base {
  // target: device object; peerKey: verified Ed25519 public key of target.
  constructor({ signal, identity, iceServers, target, peerKey, mode = 'control' }) {
    super({ signal, identity, iceServers });
    this.target = target;
    this.peerKey = peerKey;
    this.mode = mode;
    this.hostInfo = null;
    this.downloads = new Map();
    this.rpc = new Rpc((o) => this.sendCtl(o));
  }

  async start() {
    const ref = Math.random().toString(36).slice(2);
    const sent = this.signal.send({ type: 'session.request', to: this.target.id, mode: this.mode, ref });
    if (!sent) throw new SessionError('Not connected to the Wheelhouse server', 'offline');
    this.emit('status', 'requesting');

    const first = await this.signal.waitFor((m) => m.ref === ref && (m.type === 'session.pending' || m.type === 'session.rejected'), 15_000)
      .catch(() => { throw new SessionError('The server did not answer. Check your connection.', 'server-timeout'); });
    if (first.type === 'session.rejected') throw new SessionError(first.message || rejectText(first.reason), first.reason);
    this.sessionId = first.sessionId;
    this.emit('status', this.target.requireApproval ? 'awaiting-approval' : 'waiting');

    // Listen before the host can answer so no offer is missed.
    this.listenSignals();
    const decided = await this.signal.waitFor((m) => m.sessionId === this.sessionId
      && (m.type === 'session.accepted' || m.type === 'session.rejected' || m.type === 'session.end'), 60_000)
      .catch(() => ({ type: 'session.rejected', reason: 'timeout' }));
    if (decided.type !== 'session.accepted') {
      this.end(decided.reason || 'rejected', { remote: true });
      throw new SessionError(rejectText(decided.reason), decided.reason);
    }
    this.emit('status', 'connecting');

    const pc = this.makePc();
    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      this.stream = stream;
      this.emit('stream', stream);
    };
    pc.ondatachannel = (e) => this.#bindChannel(e.channel);

    return new Promise((resolve, reject) => {
      const offEnd = this.on('end', (r) => reject(new SessionError(rejectText(r), r)));
      const offReady = this.on('ready', () => { offEnd(); offReady(); resolve(this); });
      setTimeout(() => {
        if (!this.hostInfo && !this.closed) { this.end('connect-timeout'); }
      }, 45_000);
    });
  }

  async onSignal(data) {
    try {
      if (data.sdp?.type === 'offer') {
        await this.verifyPeer('offer', data.sdp.sdp, data.sig);
        await this.pc.setRemoteDescription(data.sdp);
        await this.flushCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        const sdp = this.pc.localDescription.sdp;
        const sig = await this.identity.sign(handshakeMessage(this.sessionId, 'answer', sdp));
        this.signal.send({ type: 'signal', sessionId: this.sessionId, data: { sdp: { type: 'answer', sdp }, sig } });
        this.linkCode = await linkCode(data.sdp.sdp, sdp);
        this.emit('verified', { linkCode: this.linkCode });
      } else if (data.candidate) {
        await this.addCandidate(data.candidate);
      }
    } catch (e) {
      this.emit('error', e);
    }
  }

  #bindChannel(dc) {
    dc.binaryType = 'arraybuffer';
    this.channels[dc.label] = dc;
    if (dc.label === 'ctl') {
      dc.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.t === 'hello') { this.hostInfo = m; this.emit('hello', m); this.#maybeReady(); }
        else if (m.t === 'res') this.rpc.settle(m);
        else if (m.t === 'evt') this.emit(m.e, m.r);
      };
    }
    if (dc.label === 'file') dc.onmessage = (e) => this.#onFileFrame(e.data);
    dc.onopen = () => this.#maybeReady();
    dc.onclose = () => { if (!this.closed && dc.label === 'ctl') this.end('channel-closed', { remote: true }); };
  }

  #maybeReady() {
    const ok = ['ctl', 'input', 'file'].every((l) => this.channels[l]?.readyState === 'open');
    if (ok && this.hostInfo && !this.ready) { this.ready = true; this.emit('ready', this.hostInfo); }
  }

  // ----- API used by the UI -----
  call(m, p, timeout) { return this.rpc.call(m, p, timeout); }

  input(ev) {
    const dc = this.channels.input;
    if (dc?.readyState === 'open') dc.send(JSON.stringify(ev));
  }

  async download(path, onProgress) {
    const meta = await this.call('fs.download', { path });
    return new Promise((resolve, reject) => {
      this.downloads.set(meta.xid, { meta, parts: [], got: 0, resolve, reject, onProgress });
      if (meta.size === 0) this.#finishDownload(meta.xid);
      this.on('fx.error', (r) => {
        if (r?.xid === meta.xid && this.downloads.has(meta.xid)) {
          this.downloads.delete(meta.xid);
          reject(new SessionError(r.e || 'Download failed', 'remote'));
        }
      });
    });
  }

  #onFileFrame(buf) {
    const view = new DataView(buf);
    const xid = view.getUint32(0);
    const d = this.downloads.get(xid);
    if (!d) return;
    const chunk = new Uint8Array(buf, 4);
    d.parts.push(chunk.slice());
    d.got += chunk.byteLength;
    d.onProgress?.(d.got, d.meta.size);
    if (d.got >= d.meta.size) this.#finishDownload(xid);
  }

  #finishDownload(xid) {
    const d = this.downloads.get(xid);
    this.downloads.delete(xid);
    d.resolve({ name: d.meta.name, blob: new Blob(d.parts) });
  }

  async upload(dir, file, onProgress) {
    const { xid } = await this.call('fs.upload', { dir, name: file.name, size: file.size });
    const saved = new Promise((resolve, reject) => {
      const offOk = this.on('fx.saved', (r) => { if (r?.xid === xid) { offOk(); offErr(); resolve(r); } });
      const offErr = this.on('fx.error', (r) => { if (r?.xid === xid) { offOk(); offErr(); reject(new SessionError(r.e, 'remote')); } });
    });
    await sendStream(this.channels.file, xid, file.size,
      async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer()), onProgress);
    if (file.size === 0) return saved;
    return saved;
  }
}

function rejectText(reason) {
  return ({
    declined: 'The request was declined on that device.',
    timeout: 'Nobody answered on that device.',
    offline: 'That device is offline.',
    disabled: 'Remote access is turned off on that device.',
    untrusted_source: 'Approve this device from one of your other devices first.',
    untrusted_target: 'That device is waiting for approval.',
    not_host: 'That device can’t be controlled.',
    busy: 'That device is already in a session.',
    'peer-disconnected': 'The other device disconnected.',
    'connection-failed': 'The connection dropped. Both devices may be behind strict firewalls; a relay server fixes this.',
    'connect-timeout': 'Couldn’t establish a direct link in time.',
    'security-check-failed': 'The security check failed, so the session was stopped.',
    'channel-closed': 'The session closed.',
    'host-stopped': 'The session was ended on the other device.',
    'not-sharing': 'Sharing is turned off on that phone. Turn on “Let your devices open this phone” there.',
    security: 'That device couldn’t verify this one, so it refused the connection.',
    'screen-capture-failed': 'That computer couldn’t capture its screen. On a Mac, allow Screen Recording for Wheelhouse in System Settings.',
    ended: 'Session ended.',
  })[reason] || `Session ended (${reason}).`;
}
export { rejectText };

// ---------- host ----------

export class HostSession extends Base {
  // handlers: { hello(), rpc(method, params) -> result, input(ev),
  //             openRead(path) -> {name, size, read(off,len)},
  //             openWrite(dir, name, size) -> {write(chunk), close() -> path, abort()} }
  constructor({ signal, identity, iceServers, sessionId, peer, peerKey, stream, handlers, mode = 'control' }) {
    super({ signal, identity, iceServers });
    this.sessionId = sessionId;
    this.peer = peer;
    this.peerKey = peerKey;
    this.stream = stream;
    this.handlers = handlers;
    this.mode = mode;
    this.nextXid = 1;
    this.uploads = new Map();
  }

  async start() {
    this.listenSignals();
    const pc = this.makePc();
    this.sender = pc.addTrack(this.stream.getVideoTracks()[0], this.stream);
    this.#preferCodecs();
    for (const [label, opts] of [['ctl', {}], ['input', {}], ['file', {}]]) {
      const dc = pc.createDataChannel(label, { ordered: true, ...opts });
      dc.binaryType = 'arraybuffer';
      this.channels[label] = dc;
    }
    this.channels.ctl.onopen = async () => this.sendCtl({ t: 'hello', ...(await this.handlers.hello()) });
    this.channels.ctl.onmessage = (e) => this.#onCtl(e.data);
    this.channels.input.onmessage = (e) => {
      if (this.mode !== 'control') return;
      let ev; try { ev = JSON.parse(e.data); } catch { return; }
      this.handlers.input(ev);
    };
    this.channels.file.onmessage = (e) => this.#onFileFrame(e.data);
    this.channels.ctl.onclose = () => { if (!this.closed) this.end('channel-closed', { remote: true }); };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = pc.localDescription.sdp;
    this.offerSdp = sdp;
    const sig = await this.identity.sign(handshakeMessage(this.sessionId, 'offer', sdp));
    this.signal.send({ type: 'signal', sessionId: this.sessionId, data: { sdp: { type: 'offer', sdp }, sig } });
    this.setQuality({ maxBitrate: 6_000_000, maxFps: 30 });
  }

  #preferCodecs() {
    const tr = this.pc.getTransceivers().find((t) => t.sender === this.sender);
    const caps = RTCRtpSender.getCapabilities?.('video');
    if (!tr?.setCodecPreferences || !caps) return;
    const order = ['video/VP9', 'video/H264', 'video/VP8', 'video/AV1'];
    const sorted = [...caps.codecs].sort((a, b) => {
      const ia = order.indexOf(a.mimeType); const ib = order.indexOf(b.mimeType);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    try { tr.setCodecPreferences(sorted); } catch { /* keep defaults */ }
  }

  async onSignal(data) {
    try {
      if (data.sdp?.type === 'answer') {
        await this.verifyPeer('answer', data.sdp.sdp, data.sig);
        await this.pc.setRemoteDescription(data.sdp);
        await this.flushCandidates();
        this.linkCode = await linkCode(this.offerSdp, data.sdp.sdp);
        this.emit('verified', { linkCode: this.linkCode });
      } else if (data.candidate) {
        await this.addCandidate(data.candidate);
      }
    } catch (e) {
      this.emit('error', e);
    }
  }

  async setQuality({ maxBitrate, maxFps }) {
    const params = this.sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    if (maxBitrate) params.encodings[0].maxBitrate = maxBitrate;
    if (maxFps) params.encodings[0].maxFramerate = maxFps;
    params.degradationPreference = 'maintain-resolution';
    try { await this.sender.setParameters(params); } catch { /* not all browsers allow every field */ }
  }

  async replaceStream(stream, info) {
    const old = this.stream;
    this.stream = stream;
    await this.sender.replaceTrack(stream.getVideoTracks()[0]);
    old?.getTracks().forEach((t) => t.stop());
    if (info) this.sendCtl({ t: 'evt', e: 'screen', r: info });
  }

  async #onCtl(data) {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t !== 'req') return;
    const reply = (ok, r, e) => this.sendCtl({ t: 'res', id: m.id, ok, r, e });
    try {
      if (this.mode !== 'control' && !VIEW_SAFE.has(m.m)) throw new Error('This is a view-only session');
      if (m.m === 'quality.set') { await this.setQuality(m.p || {}); return reply(true, {}); }
      if (m.m === 'fs.download') return reply(true, await this.#startDownload(m.p?.path));
      if (m.m === 'fs.upload') return reply(true, await this.#startUpload(m.p || {}));
      reply(true, await this.handlers.rpc(m.m, m.p || {}, this));
    } catch (e) {
      reply(false, undefined, e?.message || String(e));
    }
  }

  async #startDownload(path) {
    const src = await this.handlers.openRead(path);
    const xid = this.nextXid++;
    // Reply first so the controller registers the transfer, then stream.
    queueMicrotask(async () => {
      try {
        await sendStream(this.channels.file, xid, src.size, src.read);
      } catch (e) {
        this.sendCtl({ t: 'evt', e: 'fx.error', r: { xid, e: e.message } });
      } finally {
        src.close?.();
      }
    });
    return { xid, name: src.name, size: src.size };
  }

  async #startUpload({ dir, name, size }) {
    if (!name || typeof size !== 'number' || size < 0) throw new Error('Bad upload request');
    const dest = await this.handlers.openWrite(dir, name, size);
    const xid = this.nextXid++;
    const u = { dest, size, got: 0, chain: Promise.resolve() };
    this.uploads.set(xid, u);
    if (size === 0) this.#finishUpload(xid);
    return { xid };
  }

  #onFileFrame(buf) {
    const xid = new DataView(buf).getUint32(0);
    const u = this.uploads.get(xid);
    if (!u) return;
    const chunk = new Uint8Array(buf.slice(4));
    u.got += chunk.byteLength;
    u.chain = u.chain.then(() => u.dest.write(chunk));
    if (u.got >= u.size) this.#finishUpload(xid);
  }

  #finishUpload(xid) {
    const u = this.uploads.get(xid);
    this.uploads.delete(xid);
    u.chain.then(() => u.dest.close())
      .then((path) => this.sendCtl({ t: 'evt', e: 'fx.saved', r: { xid, path } }))
      .catch((e) => { u.dest.abort?.(); this.sendCtl({ t: 'evt', e: 'fx.error', r: { xid, e: e.message } }); });
  }

  end(reason, opts) {
    for (const u of this.uploads.values()) u.dest.abort?.();
    this.uploads.clear();
    super.end(reason, opts);
  }
}

const VIEW_SAFE = new Set(['quality.set', 'screen.list']);
