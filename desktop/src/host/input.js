// Injects remote mouse and keyboard input with nut-js.
//
// Events are applied strictly in order through a promise queue, because
// nut-js calls are async and a key-up overtaking its key-down would leave a
// key stuck.

import { screen } from 'electron';
import { nutKeyName } from './keymap.js';

let nut = null;
async function loadNut() {
  if (nut) return nut;
  const mod = await import('@nut-tree-fork/nut-js');
  mod.mouse.config.autoDelayMs = 0;
  mod.mouse.config.mouseSpeed = 100000;
  mod.keyboard.config.autoDelayMs = 0;
  nut = mod;
  return nut;
}

const MAX_TEXT = 4000;
const BUTTONS = ['LEFT', 'MIDDLE', 'RIGHT'];

export class InputInjector {
  constructor() {
    this.queue = Promise.resolve();
    this.heldKeys = new Set();
    this.heldButtons = new Set();
    this.scrollAcc = { x: 0, y: 0 };
    this.lastPoint = null;
  }

  // display: an Electron Display (bounds in DIP)
  handle(ev, display) {
    this.queue = this.queue.then(() => this.#apply(ev, display)).catch((e) => console.warn('[input]', e.message));
    return this.queue;
  }

  async #apply(ev, display) {
    if (!ev || typeof ev.t !== 'string') return;
    const n = await loadNut();
    switch (ev.t) {
      case 'mm': {
        const p = this.#toScreen(ev.x, ev.y, display);
        if (!p) return;
        this.lastPoint = p;
        await n.mouse.setPosition(new n.Point(p.x, p.y));
        return;
      }
      case 'md':
      case 'mu': {
        const b = BUTTONS[ev.b] ?? 'LEFT';
        if (ev.t === 'md') { this.heldButtons.add(b); await n.mouse.pressButton(n.Button[b]); }
        else { this.heldButtons.delete(b); await n.mouse.releaseButton(n.Button[b]); }
        return;
      }
      case 'wh': {
        // Pixel deltas from the controller become wheel notches.
        this.scrollAcc.y += clampNum(ev.dy, 5000);
        this.scrollAcc.x += clampNum(ev.dx, 5000);
        const STEP = 40;
        const ny = Math.trunc(this.scrollAcc.y / STEP);
        const nx = Math.trunc(this.scrollAcc.x / STEP);
        this.scrollAcc.y -= ny * STEP;
        this.scrollAcc.x -= nx * STEP;
        if (ny > 0) await n.mouse.scrollDown(ny);
        if (ny < 0) await n.mouse.scrollUp(-ny);
        if (nx > 0) await n.mouse.scrollRight(nx);
        if (nx < 0) await n.mouse.scrollLeft(-nx);
        return;
      }
      case 'kd':
      case 'ku': {
        const name = nutKeyName(ev.code);
        if (!name || n.Key[name] === undefined) return;
        if (ev.t === 'kd') { this.heldKeys.add(name); await n.keyboard.pressKey(n.Key[name]); }
        else { this.heldKeys.delete(name); await n.keyboard.releaseKey(n.Key[name]); }
        return;
      }
      case 'text': {
        const s = String(ev.s ?? '').slice(0, MAX_TEXT);
        if (s) await n.keyboard.type(s);
        return;
      }
      default:
    }
  }

  #toScreen(x, y, display) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !display) return null;
    const b = display.bounds;
    const dip = { x: b.x + Math.min(1, Math.max(0, x)) * (b.width - 1), y: b.y + Math.min(1, Math.max(0, y)) * (b.height - 1) };
    // Windows wants physical pixels; macOS and X11 use points.
    const p = process.platform === 'win32' ? screen.dipToScreenPoint(dip) : dip;
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }

  // Let go of anything still pressed when a session ends.
  releaseAll() {
    this.queue = this.queue.then(async () => {
      if (!nut) return;
      for (const k of this.heldKeys) await nut.keyboard.releaseKey(nut.Key[k]).catch(() => {});
      for (const b of this.heldButtons) await nut.mouse.releaseButton(nut.Button[b]).catch(() => {});
      this.heldKeys.clear();
      this.heldButtons.clear();
    });
    return this.queue;
  }
}

const clampNum = (v, max) => (Number.isFinite(v) ? Math.max(-max, Math.min(max, v)) : 0);
