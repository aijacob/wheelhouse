// The computer's always-on connection to the Wheelhouse server. It lives in
// the main process so this machine stays reachable with every window closed.

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export class MainSignal extends EventEmitter {
  constructor(serverUrl) {
    super();
    this.url = serverUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
    this.ws = null;
    this.token = null;
    this.state = 'idle';
    this.hello = null;
    this.retry = 0;
  }

  start(token) {
    if (this.token === token && this.ws) return;
    this.stop();
    this.token = token;
    this.#connect();
  }

  stop() {
    this.token = null;
    clearTimeout(this.timer);
    clearInterval(this.pinger);
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(1000); } catch { /* ignore */ }
    this.hello = null;
    this.#setState('idle');
  }

  // Called when the network comes back or the computer wakes.
  nudge() {
    if (this.token && this.state !== 'online') { clearTimeout(this.timer); this.retry = 0; this.#connect(); }
  }

  #connect() {
    if (!this.token) return;
    this.#setState('connecting');
    const ws = new WebSocket(this.url, { handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.token })));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'hello') { this.hello = msg; this.retry = 0; this.#setState('online'); }
      this.emit('message', msg);
    });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pinger);
      if (code === 4003) return this.#setState('revoked');
      if (code === 4001) return this.#setState('unauthorized');
      if (!this.token) return this.#setState('idle');
      this.#setState('offline');
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++) * (0.75 + Math.random() / 2);
      this.timer = setTimeout(() => this.#connect(), delay);
    });
    ws.on('error', () => {});
    clearInterval(this.pinger);
    this.pinger = setInterval(() => this.send({ type: 'ping', t: Date.now() }), 20_000);
  }

  #setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', s);
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify(msg)); return true; }
    return false;
  }
}
