// Turns pointer, touch, wheel and keyboard events on the viewer into the
// input protocol (docs/PROTOCOL.md). Works for desktop hosts (mouse +
// keyboard) and touch hosts (Android), from a mouse or a touchscreen.

const clamp01 = (v) => Math.min(1, Math.max(0, v));

// Where the video picture actually sits inside the <video> element
// (object-fit: contain leaves bars on two sides).
export function contentRect(video) {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth || r.width;
  const vh = video.videoHeight || r.height;
  const scale = Math.min(r.width / vw, r.height / vh);
  const w = vw * scale; const h = vh * scale;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
}

export function attachInput({ surface, video, session, hostInput, cursorEl, keyboardSink, onCursor }) {
  const state = {
    mode: matchMedia('(pointer: coarse)').matches ? 'trackpad' : 'direct',
    captureKeys: true,
    cursor: { x: 0.5, y: 0.5 },
    held: new Set(),
  };
  const send = (ev) => session.input(ev);
  const toNorm = (cx, cy) => {
    const r = contentRect(video);
    return { x: clamp01((cx - r.left) / r.width), y: clamp01((cy - r.top) / r.height) };
  };
  const desktopHost = hostInput === 'desktop';
  const touchHost = hostInput === 'touch';
  if (hostInput === 'none') return { setMode() {}, destroy() {}, state };

  // ---------- cursor overlay for trackpad mode ----------
  function drawCursor() {
    if (!cursorEl) return;
    const show = desktopHost && state.mode === 'trackpad';
    cursorEl.hidden = !show;
    if (!show) return;
    const r = contentRect(video);
    const s = surface.getBoundingClientRect();
    cursorEl.style.transform = `translate(${r.left - s.left + state.cursor.x * r.width}px, ${r.top - s.top + state.cursor.y * r.height}px)`;
  }

  // ---------- mouse / pen (direct) ----------
  let rafPending = null;
  function moveTo(p) {
    state.cursor = p;
    if (rafPending) { rafPending = p; return; }
    rafPending = p;
    requestAnimationFrame(() => { send({ t: 'mm', x: rafPending.x, y: rafPending.y }); rafPending = null; onCursor?.(state.cursor); drawCursor(); });
  }

  const touchGesture = { start: null };
  const pointers = new Map();
  let tp = null; // trackpad gesture state

  function onPointerDown(e) {
    surface.focus({ preventScroll: true });
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now() });
    surface.setPointerCapture?.(e.pointerId);
    if (e.pointerType === 'touch') return touchDown(e);
    e.preventDefault();
    const p = toNorm(e.clientX, e.clientY);
    if (desktopHost) { moveTo(p); send({ t: 'mm', ...p }); send({ t: 'md', b: e.button }); }
    else touchGesture.start = { ...p, t: performance.now(), button: e.button };
  }
  function onPointerMove(e) {
    if (e.pointerType === 'touch') return touchMove(e);
    if (desktopHost) moveTo(toNorm(e.clientX, e.clientY));
  }
  function onPointerUp(e) {
    pointers.delete(e.pointerId);
    if (e.pointerType === 'touch') return touchUp(e);
    const p = toNorm(e.clientX, e.clientY);
    if (desktopHost) { send({ t: 'mm', ...p }); send({ t: 'mu', b: e.button }); return; }
    // Mouse on a touch host: click = tap, right click / hold = long press, drag = swipe.
    const s = touchGesture.start; touchGesture.start = null;
    if (!s) return;
    const dt = performance.now() - s.t;
    const dist = Math.hypot(p.x - s.x, p.y - s.y);
    if (s.button === 2 || (dist < 0.01 && dt > 550)) send({ t: 'long', x: s.x, y: s.y });
    else if (dist < 0.01) send({ t: 'tap', x: p.x, y: p.y });
    else send({ t: 'swipe', x1: s.x, y1: s.y, x2: p.x, y2: p.y, ms: Math.round(Math.min(1500, Math.max(60, dt))) });
  }

  // ---------- touch ----------
  function touchDown(e) {
    e.preventDefault();
    const n = pointers.size;
    const p = toNorm(e.clientX, e.clientY);
    if (touchHost || state.mode === 'direct') {
      if (n === 1) touchGesture.start = { ...p, t: performance.now(), dragging: false };
      return;
    }
    // trackpad on a desktop host
    if (n === 1) {
      const now = performance.now();
      const dragFromTap = tp?.lastTapAt && now - tp.lastTapAt < 280;
      tp = { start: now, moved: 0, last: { x: e.clientX, y: e.clientY }, fingers: 1, drag: !!dragFromTap, lastTapAt: tp?.lastTapAt };
      if (tp.drag) send({ t: 'md', b: 0 });
    } else if (n === 2 && tp) {
      tp.fingers = 2; tp.scrollLast = midpoint();
    }
  }
  function midpoint() {
    const ps = [...pointers.values()];
    return { x: (ps[0].x + ps[1].x) / 2, y: (ps[0].y + ps[1].y) / 2 };
  }
  function touchMove(e) {
    const prev = pointers.get(e.pointerId);
    if (prev) { prev.x = e.clientX; prev.y = e.clientY; }
    if (touchHost || state.mode === 'direct') {
      const s = touchGesture.start;
      if (!s) return;
      const p = toNorm(e.clientX, e.clientY);
      if (desktopHost && !s.dragging && Math.hypot(p.x - s.x, p.y - s.y) > 0.015) {
        s.dragging = true; send({ t: 'mm', x: s.x, y: s.y }); send({ t: 'md', b: 0 });
      }
      if (desktopHost && s.dragging) moveTo(p);
      return;
    }
    if (!tp) return;
    if (tp.fingers === 2 && pointers.size >= 2) {
      const m = midpoint();
      const dy = m.y - tp.scrollLast.y; const dx = m.x - tp.scrollLast.x;
      tp.scrollLast = m; tp.moved += Math.abs(dx) + Math.abs(dy);
      send({ t: 'wh', dx: -dx * 2, dy: -dy * 2 });
      return;
    }
    const dx = e.clientX - tp.last.x; const dy = e.clientY - tp.last.y;
    tp.last = { x: e.clientX, y: e.clientY };
    tp.moved += Math.abs(dx) + Math.abs(dy);
    const r = contentRect(video);
    // Acceleration: faster swipes travel further.
    const speed = Math.hypot(dx, dy);
    const gain = 1.4 + Math.min(2.2, speed / 12);
    moveTo({ x: clamp01(state.cursor.x + (dx * gain) / r.width), y: clamp01(state.cursor.y + (dy * gain) / r.height) });
  }
  function touchUp(e) {
    const p = toNorm(e.clientX, e.clientY);
    if (touchHost) {
      const s = touchGesture.start; touchGesture.start = null;
      if (!s || pointers.size > 0) return;
      const dt = performance.now() - s.t;
      const dist = Math.hypot(p.x - s.x, p.y - s.y);
      if (dist < 0.012) send({ t: dt > 550 ? 'long' : 'tap', x: s.x, y: s.y });
      else send({ t: 'swipe', x1: s.x, y1: s.y, x2: p.x, y2: p.y, ms: Math.round(Math.min(1500, Math.max(60, dt))) });
      return;
    }
    if (state.mode === 'direct') {
      const s = touchGesture.start; touchGesture.start = null;
      if (!s) return;
      if (s.dragging) { moveTo(p); send({ t: 'mu', b: 0 }); return; }
      const long = performance.now() - s.t > 550;
      moveTo(s);
      send({ t: 'mm', x: s.x, y: s.y });
      const b = long ? 2 : 0;
      send({ t: 'md', b }); send({ t: 'mu', b });
      return;
    }
    if (!tp) return;
    const dt = performance.now() - tp.start;
    if (pointers.size > 0) return;
    if (tp.drag) { send({ t: 'mu', b: 0 }); tp = { lastTapAt: 0 }; return; }
    if (tp.moved < 10 && dt < 250) {
      const b = tp.fingers === 2 ? 2 : 0;
      send({ t: 'mm', ...state.cursor }); send({ t: 'md', b }); send({ t: 'mu', b });
      tp = { lastTapAt: b === 0 ? performance.now() : 0 };
      return;
    }
    tp = { lastTapAt: 0 };
  }

  // ---------- wheel ----------
  let wheelAcc = 0;
  function onWheel(e) {
    e.preventDefault();
    const mult = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
    if (desktopHost) { send({ t: 'wh', dx: e.deltaX * mult, dy: e.deltaY * mult }); return; }
    wheelAcc += e.deltaY * mult;
    if (Math.abs(wheelAcc) < 120) return;
    const p = toNorm(e.clientX, e.clientY);
    const dist = Math.max(-0.35, Math.min(0.35, wheelAcc / 1200));
    send({ t: 'swipe', x1: p.x, y1: p.y, x2: p.x, y2: clamp01(p.y - dist), ms: 180 });
    wheelAcc = 0;
  }

  // ---------- keyboard ----------
  const ALLOW_LOCAL = new Set(['F11']);
  function onKeyDown(e) {
    if (!state.captureKeys || e.isComposing || ALLOW_LOCAL.has(e.code)) return;
    if (e.target?.closest?.('input, textarea, [contenteditable]') && e.target !== keyboardSink) return;
    if (touchHost) {
      if (e.key === 'Backspace' || e.key === 'Enter') { e.preventDefault(); send({ t: 'key', code: e.key }); }
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && e.target !== keyboardSink) { e.preventDefault(); send({ t: 'text', s: e.key }); }
      return;
    }
    // Soft keyboards report "Unidentified"; the sink's input event handles those.
    if (e.key === 'Unidentified' || e.keyCode === 229) return;
    e.preventDefault();
    state.held.add(e.code);
    send({ t: 'kd', code: e.code, key: e.key });
  }
  function onKeyUp(e) {
    if (!state.held.has(e.code)) return;
    e.preventDefault();
    state.held.delete(e.code);
    send({ t: 'ku', code: e.code, key: e.key });
  }
  function releaseAll() {
    for (const code of state.held) send({ t: 'ku', code, key: '' });
    state.held.clear();
  }
  // Text from the on-screen keyboard (mobile browsers).
  function onSinkInput(e) {
    const v = keyboardSink.value;
    if (e.inputType === 'deleteContentBackward') {
      if (touchHost) send({ t: 'key', code: 'Backspace' });
      else { send({ t: 'kd', code: 'Backspace', key: 'Backspace' }); send({ t: 'ku', code: 'Backspace', key: 'Backspace' }); }
    } else if (e.inputType === 'insertLineBreak') {
      if (touchHost) send({ t: 'key', code: 'Enter' });
      else { send({ t: 'kd', code: 'Enter', key: 'Enter' }); send({ t: 'ku', code: 'Enter', key: 'Enter' }); }
    } else if (v) send({ t: 'text', s: v });
    keyboardSink.value = '';
  }

  const ctx = (e) => e.preventDefault();
  surface.addEventListener('pointerdown', onPointerDown);
  surface.addEventListener('pointermove', onPointerMove);
  surface.addEventListener('pointerup', onPointerUp);
  surface.addEventListener('pointercancel', onPointerUp);
  surface.addEventListener('wheel', onWheel, { passive: false });
  surface.addEventListener('contextmenu', ctx);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', releaseAll);
  keyboardSink?.addEventListener('input', onSinkInput);
  const ro = new ResizeObserver(drawCursor);
  ro.observe(surface);
  drawCursor();

  return {
    state,
    setMode(m) { state.mode = m; drawCursor(); },
    redraw: drawCursor,
    setCaptureKeys(v) { state.captureKeys = v; if (!v) releaseAll(); },
    // Send a key combination, e.g. ['ControlLeft', 'AltLeft', 'Delete'].
    combo(codes) {
      for (const c of codes) send({ t: 'kd', code: c, key: '' });
      for (const c of [...codes].reverse()) send({ t: 'ku', code: c, key: '' });
    },
    nav(a) { send({ t: 'nav', a }); },
    typeText(s) { send({ t: 'text', s }); },
    destroy() {
      releaseAll();
      surface.removeEventListener('pointerdown', onPointerDown);
      surface.removeEventListener('pointermove', onPointerMove);
      surface.removeEventListener('pointerup', onPointerUp);
      surface.removeEventListener('pointercancel', onPointerUp);
      surface.removeEventListener('wheel', onWheel);
      surface.removeEventListener('contextmenu', ctx);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', releaseAll);
      keyboardSink?.removeEventListener('input', onSinkInput);
      ro.disconnect();
    },
  };
}
