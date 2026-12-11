// The remote screen: video, input, and the tool panels (keys, clipboard,
// files, apps, screens, quality).

import { h, svgIcon, toast, formatBytes, isTouchDevice } from './util.js';
import { api, currentUser } from './api.js';
import { ControllerSession, SessionError } from './session.js';
import { attachInput } from './input.js';

export function openViewer({ root, target, app, onExit }) {
  document.body.classList.add('viewing');
  const prevTitle = document.title;
  document.title = `${target.name} | Wheelhouse`;

  // ---------- DOM ----------
  const video = h('video', { autoplay: true, playsinline: true, muted: true, disablepictureinpicture: true });
  const surface = h('div.surface', { tabindex: 0, role: 'application', 'aria-label': `Screen of ${target.name}. Keys you press are sent to it.` });
  const cursor = h('div.virtual-cursor', { hidden: true }, svgIcon('pointer'));
  const sink = h('textarea.kb-sink', { autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-label': `Type on ${target.name}` });
  const msg = h('div.stage-msg');
  const stats = h('div.stats', { hidden: true });
  const stage = h('div.stage', video, surface, cursor, sink, stats, msg);
  const whoSub = h('span', 'Starting');
  const toolsTop = h('div.tools');
  const toolsBottom = h('div.tools.bottom');
  const bar = h('div.viewer-bar',
    h('button.icon-only', { 'aria-label': 'Back to devices', onclick: () => exit() }, svgIcon('back')),
    h('div.who', h('strong', target.name), whoSub),
    toolsTop);
  const viewer = h('div.viewer', bar, stage, toolsBottom);
  root.replaceChildren(viewer);

  let session = null;
  let input = null;
  let panel = null;
  let statsTimer = null;
  let host = null;          // hello from host
  let closed = false;
  let roots = null;

  function setMsg(title, text, { spin = false, actions = [] } = {}) {
    msg.hidden = false;
    msg.replaceChildren(h('div.box',
      spin ? svgIcon('helm', 'helm-spin') : null,
      h('h2', title),
      text ? h('p', text) : null,
      actions.length ? h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'center', marginTop: '18px', flexWrap: 'wrap' } }, actions) : null));
  }
  const hideMsg = () => { msg.hidden = true; };
  const backBtn = () => h('button', { onclick: () => exit() }, 'Back to devices');
  const retryBtn = () => h('button.primary', { onclick: () => start() }, 'Try again');

  // ---------- session ----------
  async function start() {
    teardown();
    setMsg('Checking security', `Verifying ${target.name}’s device key.`, { spin: true });
    let peerKey;
    try {
      peerKey = await app.trust.keyFor(target.id, app.roster);
    } catch (e) {
      setMsg('Security check failed', e.message, { actions: [backBtn()] });
      return;
    }
    let iceServers = app.signal.hello?.iceServers;
    try { iceServers = (await api.get('/ice', { as: 'device' })).iceServers; } catch { /* use hello's */ }

    const viewOnly = target.caps.input === 'none';
    session = new ControllerSession({
      signal: app.signal, identity: app.identity, iceServers, target, peerKey, mode: viewOnly ? 'view' : 'control',
    });
    session.on('status', (s) => {
      if (s === 'requesting') setMsg(`Calling ${target.name}`, null, { spin: true });
      if (s === 'awaiting-approval') setMsg(`Waiting on ${target.name}`, 'Someone there needs to accept the request.', { spin: true, actions: [h('button', { onclick: () => session.end('cancelled') }, 'Cancel')] });
      if (s === 'waiting') setMsg(`Calling ${target.name}`, null, { spin: true });
      if (s === 'connecting') setMsg('Securing the link', 'Exchanging keys and finding the fastest route.', { spin: true });
    });
    session.on('stream', (stream) => { video.srcObject = stream; video.play().catch(() => {}); });
    session.on('verified', ({ linkCode }) => {
      whoSub.replaceChildren(svgIcon('shield'), h('span', 'Encrypted, identity verified'));
      whoSub.title = `Link code ${linkCode}. It matches the code shown on ${target.name} if nobody is in the middle.`;
    });
    session.on('screen', () => { input && requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))); });
    session.on('end', (reason) => {
      if (closed) return;
      cleanupInput();
      closePanel();
      toolsTop.replaceChildren();
      toolsBottom.replaceChildren();
      whoSub.textContent = 'Disconnected';
      setMsg('Session ended', textFor(reason), { actions: [backBtn(), h('button.primary', { onclick: () => start() }, 'Reconnect')] });
    });
    session.on('error', (e) => { if (e.code === 'security') toast(e.message, { kind: 'error' }); });

    try {
      await session.start();
    } catch (e) {
      if (closed) return;
      const m = e instanceof SessionError ? (knownReason(e.code) || e.message) : (e?.message || 'Couldn’t connect.');
      setMsg('Couldn’t connect', m, { actions: [backBtn(), retryBtn()] });
      return;
    }
    host = session.hostInfo;
    hideMsg();
    whoSub.title ||= '';
    setupInput();
    renderTools();
    startStats();
    surface.focus({ preventScroll: true });
    if (isTouchDevice() && host.caps.input === 'desktop') {
      const portrait = matchMedia('(orientation: portrait)').matches;
      toast(portrait ? 'Turn your phone sideways for a bigger view. Drag to move the pointer, tap to click.'
        : 'Drag to move the pointer, tap to click, two fingers to scroll or right-click.', { ms: 6500 });
    }
  }

  const knownReason = (reason) => (reason && reasons()[reason]) || null;
  const textFor = (reason) => knownReason(reason) || `The session closed (${reason}).`;
  function reasons() {
    return {
      'peer-disconnected': `${target.name} went offline.`,
      'host-stopped': `The session was ended on ${target.name}.`,
      'connection-failed': 'The network link dropped.',
      cancelled: 'You cancelled the request.',
      declined: `${target.name} declined the request.`,
      rejected: `${target.name} declined the request.`,
      timeout: `Nobody answered on ${target.name}.`,
      ended: 'The session was closed.',
      'plan-time-limit': (() => {
        const plan = currentUser()?.plan;
        const minutes = plan?.limits?.sessionMinutes || 60;
        return `${plan?.name || 'Free'} sessions last up to ${minutes} minutes. Reconnect to start a new one. Paid plans have no time limit.`;
      })(),
    };
  }

  // ---------- input ----------
  function setupInput() {
    cleanupInput();
    if (session.mode !== 'control') return;
    input = attachInput({ surface, video, session, hostInput: host.caps.input, cursorEl: cursor, keyboardSink: sink, onCursor: (c) => applyZoom(c) });
    stage.classList.toggle('direct-desktop', host.caps.input === 'desktop' && !isTouchDevice());
  }
  function cleanupInput() { input?.destroy(); input = null; }

  // Zoom follows the pointer so small text on a big screen is readable on a phone.
  let zoom = 1;
  function applyZoom(focus = input?.state.cursor || { x: 0.5, y: 0.5 }) {
    if (zoom === 1) { video.style.transform = ''; return; }
    // Picture rect at 1x, computed from sizes so the current transform doesn't matter.
    const s = stage.getBoundingClientRect();
    const vw = video.videoWidth || s.width; const vh = video.videoHeight || s.height;
    const k = Math.min(s.width / vw, s.height / vh);
    const px = (s.width - vw * k) / 2 + focus.x * vw * k;
    const py = (s.height - vh * k) / 2 + focus.y * vh * k;
    const clamp = (v, size) => Math.min(0, Math.max(size - zoom * size, v));
    const tx = clamp(s.width / 2 - zoom * px, s.width);
    const ty = clamp(s.height / 2 - zoom * py, s.height);
    video.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
  }
  function cycleZoom() {
    zoom = zoom >= 3 ? 1 : zoom + 1;
    applyZoom();
    requestAnimationFrame(() => input?.redraw());
    toast(zoom === 1 ? 'Zoom off' : `Zoom ${zoom}×. The view follows your pointer.`);
  }

  // ---------- tools ----------
  function renderTools() {
    const caps = host.caps;
    const control = session.mode === 'control';
    const list = [];
    const add = (icon, label, fn, opts = {}) => list.push({ icon, label, fn, ...opts });
    const sep = () => list.push({ sep: true });

    if (control && caps.input === 'touch') {
      add('back', 'Back', () => input.nav('back'));
      add('home', 'Home', () => input.nav('home'));
      add('recents', 'Recent apps', () => input.nav('recents'));
      sep();
      add('keyboard', 'Type', () => openPanel('type'));
    }
    if (control && caps.input === 'desktop') {
      if (isTouchDevice()) {
        add(input?.state.mode === 'trackpad' ? 'trackpad' : 'pointer', input?.state.mode === 'trackpad' ? 'Trackpad mode' : 'Touch mode', () => {
          input.setMode(input.state.mode === 'trackpad' ? 'direct' : 'trackpad');
          toast(input.state.mode === 'trackpad' ? 'Trackpad mode: drag to move the pointer, tap to click.' : 'Touch mode: tap exactly where you want to click.');
          renderTools();
        });
        add('keyboard', 'Keyboard', () => { sink.focus(); });
      }
      add('lock', 'Special keys', () => openPanel('keys'));
    }
    if (control && caps.clipboard) add('clipboard', 'Clipboard', () => openPanel('clipboard'));
    if (control && caps.files) add('folder', 'Files', () => openPanel('files'));
    if (control && caps.apps) add('apps', 'Apps', () => openPanel('apps'));
    if (control && caps.input === 'desktop') add('screens', 'Screens', () => openPanel('screens'));
    sep();
    if (session.mode === 'control' && caps.input === 'desktop') add('zoom', 'Zoom', cycleZoom);
    add('gauge', 'Quality', () => openPanel('quality'));
    if (document.fullscreenEnabled) add('expand', 'Full screen', toggleFullscreen);
    add('power', 'End session', () => exit(), { cls: 'end' });

    for (const box of [toolsTop, toolsBottom]) {
      box.replaceChildren(...list.map((t) => (t.sep ? h('span.sep') : h(`button.icon-only${t.cls ? '.' + t.cls : ''}`, {
        'aria-label': t.label, title: t.label, onclick: t.fn,
      }, svgIcon(t.icon)))));
    }
  }

  async function toggleFullscreen() {
    if (document.fullscreenElement) { await document.exitFullscreen(); return; }
    await viewer.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    // Let Esc, Alt+Tab and the Windows key reach the remote computer.
    try { await navigator.keyboard?.lock?.(); } catch { /* not supported */ }
  }

  // ---------- panels ----------
  function openPanel(name) {
    if (panel?.name === name) return closePanel();
    closePanel();
    const builders = { keys: keysPanel, clipboard: clipboardPanel, files: filesPanel, apps: appsPanel, screens: screensPanel, quality: qualityPanel, type: typePanel };
    const { title, body } = builders[name]();
    const el = h('aside.sheet', { role: 'dialog', 'aria-label': title },
      h('div.sheet-head', h('h2', title), h('button.quiet.icon-only', { 'aria-label': 'Close', onclick: closePanel }, svgIcon('close'))),
      h('div.sheet-body', body));
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closePanel(); } });
    stage.append(el);
    panel = { name, el };
    input?.setCaptureKeys(false);
    el.querySelector('input, textarea, button:not(.icon-only)')?.focus();
  }
  function closePanel() {
    if (!panel) return;
    panel.el.remove();
    panel = null;
    input?.setCaptureKeys(true);
    surface.focus({ preventScroll: true });
  }

  const isMac = () => host?.platform === 'macos';
  const mod = () => (isMac() ? 'MetaLeft' : 'ControlLeft');

  function keysPanel() {
    const k = (label, codes, note) => h('button', { onclick: () => { input.combo(codes); toast(`Sent ${label}`); }, title: note }, label);
    const body = h('div',
      h('p', { style: { color: 'var(--ink-2)', fontSize: 'var(--fs-sm)' } }, 'Shortcuts your own computer would otherwise catch. In full screen, most of these keys pass through directly.'),
      h('div.key-grid',
        isMac() ? k('Spotlight', ['MetaLeft', 'Space']) : k('Start menu', ['MetaLeft']),
        k(isMac() ? 'App switcher' : 'Alt + Tab', isMac() ? ['MetaLeft', 'Tab'] : ['AltLeft', 'Tab']),
        isMac() ? k('Force quit', ['MetaLeft', 'AltLeft', 'Escape']) : k('Task Manager', ['ControlLeft', 'ShiftLeft', 'Escape']),
        k(isMac() ? 'Show desktop' : 'Show desktop', isMac() ? ['F11'] : ['MetaLeft', 'KeyD']),
        k('Escape', ['Escape']),
        k(isMac() ? 'Close window' : 'Close window', isMac() ? ['MetaLeft', 'KeyW'] : ['AltLeft', 'F4']),
        k('Screenshot', isMac() ? ['MetaLeft', 'ShiftLeft', 'Digit4'] : ['MetaLeft', 'ShiftLeft', 'KeyS']),
        k('Select all', [mod(), 'KeyA'])),
      h('h3', 'Screen'),
      h('div.key-grid',
        h('button', { onclick: async () => { try { await session.call('power.lock'); toast(`${target.name} is locked.`); } catch (e) { toast(e.message, { kind: 'error' }); } } }, 'Lock computer')),
      h('p', { style: { color: 'var(--ink-2)', fontSize: 'var(--fs-sm)', marginTop: '14px' } },
        'Ctrl + Alt + Delete and the Windows sign-in screen can’t be reached remotely. Windows reserves them.'));
    return { title: 'Special keys', body };
  }

  function typePanel() {
    const ta = h('textarea', { placeholder: 'Type or paste text, then send it to the focused field', rows: 4 });
    const body = h('div',
      ta,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
        h('button.primary', { onclick: () => { if (ta.value) { input.typeText(ta.value); ta.value = ''; ta.focus(); } } }, 'Send text'),
        h('button', { onclick: () => session.input({ t: 'key', code: 'Backspace' }) }, 'Backspace'),
        h('button', { onclick: () => session.input({ t: 'key', code: 'Enter' }) }, 'Enter')));
    return { title: `Type on ${target.name}`, body };
  }

  function clipboardPanel() {
    const out = h('textarea', { placeholder: 'Text to send', rows: 4 });
    const incoming = h('div');
    const body = h('div',
      h('h3', { style: { marginTop: 0 } }, `Send to ${target.name}`),
      out,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
        h('button', { onclick: async () => { try { out.value = await navigator.clipboard.readText(); } catch { toast('Allow clipboard access in your browser, or paste into the box.', { kind: 'error' }); } } }, 'Use my clipboard'),
        h('button.primary', { onclick: async () => {
          if (!out.value) return;
          try { await session.call('clip.set', { text: out.value }); toast(`Copied to ${target.name}’s clipboard.`, { kind: 'success' }); } catch (e) { toast(e.message, { kind: 'error' }); }
        } }, 'Send'),
        host.caps.input === 'desktop' ? h('button', { onclick: async () => {
          if (!out.value) return;
          try { await session.call('clip.set', { text: out.value }); closePanel(); input.combo([mod(), 'KeyV']); } catch (e) { toast(e.message, { kind: 'error' }); }
        } }, 'Send and paste') : null),
      h('h3', `Get from ${target.name}`),
      h('button', { onclick: async () => {
        try {
          const r = await session.call('clip.get');
          if (r.png) {
            const src = `data:image/png;base64,${r.png}`;
            incoming.replaceChildren(h('img', { src, alt: 'Image from remote clipboard', style: { maxWidth: '100%', borderRadius: '6px', marginTop: '10px' } }),
              h('a.button', { href: src, download: 'clipboard.png', style: { marginTop: '8px' } }, 'Save image'));
          } else if (r.text) {
            const ta = h('textarea', { rows: 4, readonly: true }, r.text);
            incoming.replaceChildren(ta, h('button.primary', { style: { marginTop: '8px' }, onclick: async () => {
              try { await navigator.clipboard.writeText(r.text); toast('Copied to this device.', { kind: 'success' }); } catch { ta.select(); toast('Press Ctrl+C to copy the selected text.'); }
            } }, 'Copy to this device'));
          } else {
            incoming.replaceChildren(h('p', { style: { color: 'var(--ink-2)', marginTop: '8px' } }, 'The remote clipboard is empty.'));
          }
        } catch (e) { toast(e.message, { kind: 'error' }); }
      } }, 'Fetch clipboard'),
      incoming);
    return { title: 'Clipboard', body };
  }

  function filesPanel() {
    const crumbs = h('div.crumbs');
    const list = h('ul.file-list');
    const transfers = h('div');
    const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
    let cwd = null;

    async function showRoots() {
      cwd = null;
      try {
        roots ||= await session.call('fs.roots');
        crumbs.replaceChildren(h('span', 'Places'));
        list.replaceChildren(...roots.map((r) => h('li', svgIcon('folder'),
          h('button.name', { onclick: () => openDir(r.path) }, r.name), h('span'))));
      } catch (e) { list.replaceChildren(h('li', h('span'), h('span', e.message))); }
    }
    async function openDir(path) {
      list.replaceChildren(h('li', h('span'), h('span', { style: { color: 'var(--ink-2)' } }, 'Loading…')));
      try {
        const r = await session.call('fs.list', { path });
        cwd = r.path;
        crumbs.replaceChildren(
          h('button.quiet', { onclick: showRoots, style: { minHeight: '30px', padding: '0 6px' } }, 'Places'),
          h('span', '/'),
          h('span', { title: r.path }, r.path.length > 42 ? `…${r.path.slice(-42)}` : r.path));
        const rows = [];
        if (r.parent) rows.push(h('li', svgIcon('up'), h('button.name', { onclick: () => openDir(r.parent) }, 'Up one level'), h('span')));
        for (const e of r.entries) {
          if (e.dir) {
            rows.push(h('li', svgIcon('folder'), h('button.name', { onclick: () => openDir(e.path), title: e.name }, e.name), h('span')));
          } else {
            rows.push(h('li', svgIcon('file'),
              h('div', { style: { minWidth: 0 } }, h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: e.name }, e.name), h('span.size', formatBytes(e.size))),
              h('div.row-actions',
                h('button', { 'aria-label': `Open ${e.name} on ${target.name}`, title: `Open on ${target.name}`, onclick: () => openRemote(e) }, svgIcon('expand')),
                h('button', { 'aria-label': `Download ${e.name}`, title: 'Download to this device', onclick: () => download(e) }, svgIcon('download')))));
          }
        }
        if (!r.entries.length) rows.push(h('li', h('span'), h('span', { style: { color: 'var(--ink-2)' } }, 'This folder is empty.'), h('span')));
        list.replaceChildren(...rows);
      } catch (e) { toast(e.message, { kind: 'error' }); }
    }
    async function openRemote(e) {
      try { await session.call('fs.open', { path: e.path }); toast(`Opened ${e.name} on ${target.name}.`); closePanel(); }
      catch (err) { toast(err.message, { kind: 'error' }); }
    }
    function progressRow(label) {
      const bar = h('i');
      const row = h('div', { style: { marginTop: '10px', fontSize: 'var(--fs-sm)' } }, h('div', label), h('div.progress', bar));
      transfers.prepend(row);
      return { set: (n, total) => { bar.style.transform = `scaleX(${total ? n / total : 1})`; }, done: () => setTimeout(() => row.remove(), 1500) };
    }
    async function download(e) {
      const p = progressRow(`Downloading ${e.name}`);
      try {
        const { name, blob } = await session.download(e.path, p.set);
        const url = URL.createObjectURL(blob);
        const a = h('a', { href: url, download: name });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        toast(`${name} downloaded.`, { kind: 'success' });
      } catch (err) { toast(err.message, { kind: 'error' }); }
      p.done();
    }
    fileInput.onchange = async () => {
      const dir = cwd;
      for (const f of fileInput.files) await uploadTo(dir, f, progressRow);
      fileInput.value = '';
      if (dir) openDir(dir);
    };
    const body = h('div',
      h('div', { style: { display: 'flex', gap: '8px', marginBottom: '12px' } },
        h('button.primary', { onclick: () => {
          if (!cwd) return toast('Open a folder first, then send files into it.');
          fileInput.click();
        } }, svgIcon('upload'), 'Send files here'),
        fileInput),
      crumbs, list, transfers,
      h('p', { style: { color: 'var(--ink-2)', fontSize: 'var(--fs-sm)', marginTop: '14px' } }, 'Tip: drop files anywhere on the screen to send them to the Downloads folder.'));
    showRoots();
    return { title: `Files on ${target.name}`, body };
  }

  async function uploadTo(dir, file, makeProgress) {
    const p = makeProgress ? makeProgress(`Sending ${file.name}`) : null;
    const t0 = Date.now();
    try {
      const r = await session.upload(dir, file, p?.set);
      toast(`${file.name} saved to ${r.path}`, { kind: 'success' });
    } catch (e) {
      toast(`${file.name}: ${e.message}`, { kind: 'error' });
    }
    p?.done();
    return Date.now() - t0;
  }

  function appsPanel() {
    const search = h('input', { type: 'search', placeholder: 'Search apps', 'aria-label': 'Search apps' });
    const list = h('ul.app-grid');
    let all = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((a) => a.name.toLowerCase().includes(q)).slice(0, 200);
      list.replaceChildren(...shown.map((a) => h('li', h('button', { onclick: async () => {
        try { await session.call('apps.open', { id: a.id }); toast(`Opening ${a.name}`); closePanel(); }
        catch (e) { toast(e.message, { kind: 'error' }); }
      } }, a.name))));
      if (!shown.length) list.replaceChildren(h('li', h('p', { style: { color: 'var(--ink-2)', padding: '8px 0' } }, all.length ? 'No apps match.' : 'Loading apps…')));
    };
    search.oninput = draw;
    session.call('apps.list').then((r) => { all = r; draw(); }).catch((e) => toast(e.message, { kind: 'error' }));
    draw();
    return { title: `Open an app on ${target.name}`, body: h('div', search, h('div', { style: { height: '10px' } }), list) };
  }

  function screensPanel() {
    const list = h('div', h('p', 'Loading…'));
    session.call('screen.list').then((screens) => {
      list.replaceChildren(...screens.map((s) => h('button', {
        style: { width: '100%', justifyContent: 'space-between', marginBottom: '8px' },
        onclick: async () => { try { await session.call('screen.select', { id: s.id }); toast(`Showing ${s.name}`); closePanel(); } catch (e) { toast(e.message, { kind: 'error' }); } },
      }, h('span', s.name), h('span', { style: { color: 'var(--ink-2)', fontWeight: 400 } }, `${s.w} × ${s.h}${s.primary ? ', main' : ''}`))));
    }).catch((e) => list.replaceChildren(h('p', e.message)));
    return { title: 'Screens', body: list };
  }

  let quality = 'balanced';
  function qualityPanel() {
    const presets = {
      sharp: { label: 'Sharp', desc: 'Crisp text and smooth motion. Best on Wi-Fi.', maxBitrate: 10_000_000, maxFps: 60 },
      balanced: { label: 'Balanced', desc: 'Good for most connections.', maxBitrate: 4_000_000, maxFps: 30 },
      saver: { label: 'Data saver', desc: 'For mobile data or weak signal.', maxBitrate: 900_000, maxFps: 15 },
    };
    const seg = h('div.seg', { role: 'group', 'aria-label': 'Picture quality' });
    const desc = h('p', { style: { color: 'var(--ink-2)', marginTop: '10px' } }, presets[quality].desc);
    const draw = () => seg.replaceChildren(...Object.entries(presets).map(([k, p]) => h('button', {
      'aria-pressed': String(quality === k),
      onclick: async () => {
        quality = k; draw(); desc.textContent = p.desc;
        try { await session.call('quality.set', { maxBitrate: p.maxBitrate, maxFps: p.maxFps }); } catch (e) { toast(e.message, { kind: 'error' }); }
      },
    }, p.label)));
    draw();
    const statsToggle = h('input', { type: 'checkbox', role: 'switch', checked: !stats.hidden });
    statsToggle.onchange = () => { stats.hidden = !statsToggle.checked; };
    return {
      title: 'Picture quality',
      body: h('div', seg, desc, h('div', { style: { marginTop: '22px' } }, h('label.switch', h('span', 'Show connection stats'), statsToggle))),
    };
  }

  // ---------- stats ----------
  function startStats() {
    clearInterval(statsTimer);
    statsTimer = setInterval(async () => {
      const s = await session?.stats().catch(() => null);
      if (!s) return;
      const parts = [];
      if (s.rtt != null) parts.push(`${s.rtt} ms`);
      if (s.fps != null) parts.push(`${Math.round(s.fps)} fps`);
      if (s.kbps != null) parts.push(`${(s.kbps / 1000).toFixed(1)} Mbps`);
      parts.push(s.relay ? 'via relay' : 'direct');
      stats.replaceChildren(...parts.map((p, i) => h('span', { style: { marginLeft: i ? '12px' : 0 } }, p)));
    }, 2000);
  }

  // ---------- drag and drop ----------
  stage.addEventListener('dragover', (e) => { if (host?.caps.files && session?.mode === 'control') { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  stage.addEventListener('drop', async (e) => {
    if (!host?.caps.files || session?.mode !== 'control') return;
    e.preventDefault();
    try {
      roots ||= await session.call('fs.roots');
      const dest = (roots.find((r) => /download/i.test(r.name)) || roots[0])?.path;
      for (const f of e.dataTransfer.files) {
        toast(`Sending ${f.name} (${formatBytes(f.size)})`);
        await uploadTo(dest, f);
      }
    } catch (err) { toast(err.message, { kind: 'error' }); }
  });

  // ---------- lifecycle ----------
  function teardown() {
    clearInterval(statsTimer);
    cleanupInput();
    closePanel();
    // Session tools only make sense while connected.
    toolsTop.replaceChildren();
    toolsBottom.replaceChildren();
    if (session && !session.closed) session.end('ended');
    session = null;
    video.srcObject = null;
  }
  function exit() {
    close();
    onExit();
  }
  // The server warns before a plan's time limit ends the session.
  const offNotice = app.signal.on('session.notice', (m) => {
    if (m.code === 'ending_soon' && session && m.sessionId === session.sessionId) {
      toast(`This session ends in ${m.minutesLeft} minutes (your plan’s time limit). Reconnect afterwards to keep going.`, { ms: 9000 });
    }
  });

  function close() {
    if (closed) return;
    closed = true;
    offNotice();
    teardown();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    navigator.keyboard?.unlock?.();
    document.body.classList.remove('viewing');
    document.title = prevTitle;
  }
  const onKeyEsc = (e) => { if (e.key === 'Escape' && panel) closePanel(); };
  window.addEventListener('keydown', onKeyEsc);

  start();

  return {
    deviceId: target.id,
    get session() { return session; },
    close() { window.removeEventListener('keydown', onKeyEsc); close(); },
    updateRoster(roster) {
      const t = roster.devices.find((d) => d.id === target.id);
      if (!t && session) { session.end('removed'); setMsg('Device removed', `${target.name} is no longer on your account.`, { actions: [backBtn()] }); }
    },
  };
}
