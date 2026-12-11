// Wheelhouse desktop app, main process.
//
// - Serves the shared web UI from wheelhouse://app (bundled, never remote).
// - Keeps one signaling socket open so this computer can be reached any time.
// - When another of your devices connects, asks (if set to), then opens a
//   hidden session window that captures the screen and runs the WebRTC host.
//   Input, clipboard, files and app launching are done here in main.

import {
  app, BrowserWindow, protocol, net, ipcMain, Tray, Menu, nativeImage, screen, desktopCapturer,
  shell, clipboard, ClipboardItem, powerMonitor, Notification, session,
} from 'electron';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { store, getIdentity, resetIdentity } from './store.js';
import { MainSignal } from './signal.js';
import { InputInjector } from './host/input.js';
import { FileHandles, roots as fsRoots, list as fsList } from './host/files.js';
import { listApps, resolveApp } from './host/apps.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const WEB_DIR = path.join(ROOT, 'web-bundle');
const RENDERER_DIR = path.join(here, 'renderer');
const PLATFORM = { win32: 'windows', darwin: 'macos' }[process.platform] || 'linux';
const CAPS = { host: true, control: true, input: 'desktop', clipboard: true, files: true, apps: true };

const appConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'app-config.json'), 'utf8'));
const SERVER = (process.env.WHEELHOUSE_SERVER || store.get('desktop.server') || appConfig.serverUrl).replace(/\/$/, '');
const SERVER_ORIGIN = new URL(SERVER).origin;
const WS_ORIGIN = SERVER_ORIGIN.replace(/^http/, 'ws');

protocol.registerSchemesAsPrivileged([{
  scheme: 'wheelhouse',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
if (process.platform === 'win32') app.setAppUserModelId('ae.oldport.wheelhouse');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMain());
}

let mainWin = null;
let tray = null;
let bannerWin = null;
let quitting = false;
let roster = { devices: [], revokedKeys: [] };
const signal = new MainSignal(SERVER);
const injector = new InputInjector();
const files = new FileHandles();
const sessions = new Map(); // sessionId -> { win, peer, mode, display, sourceId, verified, linkCode }
const prompts = new Map();  // sessionId -> resolver

const settings = () => ({ openAtLogin: true, closeHint: true, ...(store.get('desktop.settings') || {}) });
const setSettings = (patch) => store.set('desktop.settings', { ...settings(), ...patch });

// ---------- helpers ----------
function deviceRecord() { return store.get('wh.device'); }
function myDevice() {
  const id = deviceRecord()?.device?.id;
  return roster.devices.find((d) => d.id === id) || deviceRecord()?.device || null;
}

async function deviceApi(method, p, body) {
  const token = deviceRecord()?.deviceToken;
  if (!token) throw new Error('This computer is not signed in');
  const res = await fetch(`${SERVER}/api${p}`, {
    method,
    headers: { authorization: `Device ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || `Request failed (${res.status})`);
  return json;
}

async function refreshRoster() {
  try { roster = await deviceApi('GET', '/devices'); } catch { /* offline */ }
  updateTray();
}

function broadcast(kind, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && w.__wantsSignal) w.webContents.send('signal', kind, payload);
  }
}

function icon(name) {
  const p = path.join(ROOT, 'build', name);
  return fs.existsSync(p) ? nativeImage.createFromPath(p) : nativeImage.createEmpty();
}

// ---------- the bundled UI ----------
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:", "font-src 'self'", `connect-src 'self' ${SERVER_ORIGIN} ${WS_ORIGIN}`,
  "base-uri 'none'", "form-action 'self'",
].join('; ');

// Screen capture for session windows: hand each one the display its session
// is showing. Other windows never get a capture source.
function registerCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const wc = request.frame && BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.mainFrame === request.frame.top);
      const s = wc && sessions.get(wc.__sessionId);
      if (!s) return callback({});
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((x) => String(x.display_id) === String(s.display.id)) || sources[0];
      callback(src ? { video: src } : {});
    } catch {
      callback({});
    }
  });
}

function registerProtocol() {
  protocol.handle('wheelhouse', async (req) => {
    const url = new URL(req.url);
    if (url.host !== 'app') return new Response('Not found', { status: 404 });
    let rel = decodeURIComponent(url.pathname);
    let base = WEB_DIR;
    if (rel.startsWith('/desktop/')) { base = RENDERER_DIR; rel = rel.slice('/desktop'.length); }
    if (rel === '/' || rel === '') rel = '/index.html';
    let file = path.normalize(path.join(base, rel));
    // Pages are linked without ".html" (privacy, terms), as on the server.
    if (!path.extname(file) && fs.existsSync(`${file}.html`)) file = `${file}.html`;
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    const res = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(res.headers);
    headers.set('Content-Security-Policy', CSP);
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, headers });
  });
}

function lockDown(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('wheelhouse://app/')) e.preventDefault(); });
  win.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'keyboardLock', 'pointerLock', 'media', 'display-capture'].includes(permission));
  });
}

function showMain() {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show(); mainWin.focus();
    return;
  }
  mainWin = new BrowserWindow({
    width: 1180, height: 820, minWidth: 420, minHeight: 560,
    title: 'Wheelhouse', backgroundColor: '#e6ecea', icon: icon('icon.png'), show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  mainWin.__wantsSignal = true;
  lockDown(mainWin);
  mainWin.loadURL('wheelhouse://app/app.html');
  mainWin.once('ready-to-show', () => mainWin.show());
  mainWin.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    mainWin.hide();
    if (settings().closeHint && Notification.isSupported()) {
      new Notification({ title: 'Wheelhouse is still running', body: 'Your other devices can still reach this computer. Quit from the tray icon to stop.' }).show();
      setSettings({ closeHint: false });
    }
  });
}

// ---------- tray ----------
function updateTray() {
  if (!tray) return;
  const me = myDevice();
  const online = signal.state === 'online';
  const statusText = !deviceRecord() ? 'Not signed in' : online ? (sessions.size ? `In use by ${[...sessions.values()].map((s) => s.peer.name).join(', ')}` : 'Ready for your devices') : 'Offline, reconnecting';
  const menu = Menu.buildFromTemplate([
    { label: statusText, enabled: false },
    { type: 'separator' },
    { label: 'Open Wheelhouse', click: showMain },
    ...(me ? [
      { label: 'Allow remote access', type: 'checkbox', checked: !!me.allowControl, click: (i) => setAccess({ allowControl: i.checked }) },
      { label: 'Ask before each connection', type: 'checkbox', checked: !!me.requireApproval, click: (i) => setAccess({ requireApproval: i.checked }) },
    ] : []),
    { label: process.platform === 'darwin' ? 'Open at login' : 'Start with Windows', visible: process.platform !== 'linux', type: 'checkbox', checked: settings().openAtLogin, click: (i) => setLogin(i.checked) },
    ...(sessions.size ? [{ type: 'separator' }, { label: 'End all sessions', click: endAllSessions }] : []),
    { type: 'separator' },
    { label: 'Quit Wheelhouse', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`Wheelhouse: ${statusText}`);
}

async function setAccess(patch) {
  try {
    await deviceApi('PATCH', '/devices/self', patch);
    if (patch.allowControl === false) endAllSessions();
    await refreshRoster();
  } catch (e) {
    new Notification({ title: 'Couldn’t change the setting', body: e.message }).show();
    updateTray();
  }
}

function setLogin(on) {
  setSettings({ openAtLogin: on });
  app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
  updateTray();
}

// ---------- signaling ----------
signal.on('state', (s) => {
  broadcast('state', s);
  updateTray();
  if (s === 'unauthorized' || s === 'revoked') {
    // This computer was removed from the account.
    store.set('wh.device', null);
    store.set('wh.pins', null); // start over: keys pinned under the old device go too
    endAllSessions();
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.reload();
  }
});

signal.on('message', (msg) => {
  broadcast('message', msg);
  switch (msg.type) {
    case 'hello':
      roster = { devices: msg.devices, revokedKeys: msg.revokedKeys || [] };
      updateTray();
      syncCaps();
      break;
    case 'devices.changed':
    case 'device.trusted':
      refreshRoster();
      break;
    case 'presence': {
      const d = roster.devices.find((x) => x.id === msg.deviceId);
      if (d) d.online = msg.online;
      break;
    }
    case 'session.incoming':
      onIncoming(msg);
      break;
    case 'session.end': {
      prompts.get(msg.sessionId)?.(false);
      break;
    }
    default:
  }
});

function syncCaps() {
  const me = myDevice();
  if (!me) return;
  if (JSON.stringify(me.caps) !== JSON.stringify(CAPS) || me.platform !== PLATFORM) {
    deviceApi('PATCH', '/devices/self', { platform: PLATFORM, caps: CAPS }).catch(() => {});
  }
}

// ---------- hosting ----------
// The session window first checks the controller's key against this
// computer's pinned keys (see renderer/host.js). Only a verified device gets
// the "Allow?" prompt or an accept, so a name the server makes up can never
// be shown in the prompt.
async function onIncoming(m) {
  await refreshRoster();
  const me = myDevice();
  if (!me?.allowControl) return signal.send({ type: 'session.reject', sessionId: m.sessionId, reason: 'disabled' });
  openSessionWindow(m);
}

ipcMain.handle('host:ready', async (e) => {
  const s = sessionFor(e);
  if (!s) return false;
  if (myDevice()?.requireApproval) {
    const ok = await askToAccept({ from: s.peer, mode: s.mode, sessionId: s.id });
    if (!ok || !sessions.has(s.id)) {
      sessions.delete(s.id);
      signal.send({ type: 'session.reject', sessionId: s.id, reason: 'declined' });
      if (!s.win.isDestroyed()) s.win.destroy();
      return false;
    }
  }
  signal.send({ type: 'session.accept', sessionId: s.id });
  s.accepted = true;
  updateBanner();
  updateTray();
  return true;
});

function askToAccept(m) {
  return new Promise((resolve) => {
    const { workArea } = screen.getPrimaryDisplay();
    const w = new BrowserWindow({
      width: 400, height: 220, x: workArea.x + workArea.width - 420, y: workArea.y + workArea.height - 240,
      frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, show: false, backgroundColor: '#16232a',
      webPreferences: { preload: path.join(here, 'preload-prompt.cjs'), contextIsolation: true, sandbox: true },
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    lockDown(w);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      prompts.delete(m.sessionId);
      clearTimeout(timer);
      if (!w.isDestroyed()) w.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 40_000);
    prompts.set(m.sessionId, finish);
    w.__prompt = { from: m.from, mode: m.mode, sessionId: m.sessionId };
    w.on('closed', () => finish(false));
    w.loadURL('wheelhouse://app/desktop/prompt.html');
    w.once('ready-to-show', () => { w.showInactive(); shell.beep(); });
  });
}

ipcMain.handle('prompt:info', (e) => BrowserWindow.fromWebContents(e.sender)?.__prompt);
ipcMain.on('prompt:answer', (e, ok) => {
  const p = BrowserWindow.fromWebContents(e.sender)?.__prompt;
  if (p) prompts.get(p.sessionId)?.(!!ok);
});

function displayInfo(d, i) {
  return {
    id: String(d.id),
    name: d.label || (d.id === screen.getPrimaryDisplay().id ? 'Main screen' : `Screen ${i + 1}`),
    w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor),
    primary: d.id === screen.getPrimaryDisplay().id,
  };
}

function openSessionWindow(m) {
  const display = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    show: false, width: 320, height: 200, skipTaskbar: true,
    webPreferences: {
      preload: path.join(here, 'preload-host.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false,
    },
  });
  win.__wantsSignal = true;
  lockDown(win);
  const s = { id: m.sessionId, win, peer: m.from, mode: m.mode, display, verified: false };
  sessions.set(m.sessionId, s);
  win.__sessionId = m.sessionId;
  win.on('closed', () => endSession(m.sessionId, 'host-stopped', { windowGone: true }));
  win.loadURL('wheelhouse://app/desktop/host.html');
  updateBanner();
  updateTray();
}

function endSession(id, reason = 'host-stopped', { windowGone = false } = {}) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  signal.send({ type: 'session.end', sessionId: id, reason });
  if (!windowGone && !s.win.isDestroyed()) s.win.destroy();
  if (!sessions.size) { injector.releaseAll(); files.closeAll(); }
  updateBanner();
  updateTray();
}
function endAllSessions() { for (const id of [...sessions.keys()]) endSession(id); }

const sessionFor = (e) => sessions.get(BrowserWindow.fromWebContents(e.sender)?.__sessionId);

ipcMain.handle('host:init', async (e) => {
  const s = sessionFor(e);
  if (!s) throw new Error('No session');
  await refreshRoster();
  const ice = await deviceApi('GET', '/ice').catch(() => ({ iceServers: signal.hello?.iceServers || [] }));
  return {
    sessionId: s.id, peer: s.peer, mode: s.mode, iceServers: ice.iceServers, roster,
    display: displayInfo(s.display, 0),
  };
});

ipcMain.handle('host:hello', (e) => {
  const s = sessionFor(e);
  return {
    platform: PLATFORM, name: myDevice()?.name || os.hostname(), caps: s.mode === 'control' ? CAPS : { ...CAPS, input: 'none' },
    screen: displayInfo(s.display, 0),
  };
});

ipcMain.on('host:input', (e, ev) => {
  const s = sessionFor(e);
  if (!s || !s.accepted || s.mode !== 'control') return;
  injector.handle(ev, s.display);
});

ipcMain.on('host:verified', (e, linkCode) => {
  const s = sessionFor(e);
  if (s) { s.verified = true; s.linkCode = linkCode; updateBanner(); }
});
ipcMain.on('host:ended', (e, reason) => {
  const s = sessionFor(e);
  if (s) endSession(s.id, reason || 'ended');
});

ipcMain.handle('host:rpc', async (e, method, p = {}) => {
  const s = sessionFor(e);
  if (!s || !s.accepted) throw new Error('No session');
  if (s.mode !== 'control') throw new Error('This is a view-only session');
  switch (method) {
    case 'clip.get': {
      // Electron 45+ clipboard is async and ClipboardItem based (like the web API).
      const items = await clipboard.read().catch(() => []);
      for (const item of items) {
        if (item.types.includes('image/png')) {
          const blob = await item.getType('image/png');
          if (blob.size < 12 * 1024 * 1024) return { png: Buffer.from(await blob.arrayBuffer()).toString('base64') };
        }
      }
      return { text: await clipboard.readText() };
    }
    case 'clip.set':
      if (typeof p.text === 'string') await clipboard.writeText(p.text.slice(0, 2_000_000));
      else if (typeof p.png === 'string') {
        const blob = new Blob([Buffer.from(p.png, 'base64')], { type: 'image/png' });
        await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      }
      return {};
    case 'fs.roots': return fsRoots();
    case 'fs.list': return fsList(p.path);
    case 'fs.open': {
      const err = await shell.openPath(String(p.path));
      if (err) throw new Error(err);
      return {};
    }
    case 'apps.list': return listApps();
    case 'apps.open': {
      const a = await resolveApp(p.id);
      if (!a) throw new Error('That app isn’t installed any more');
      if (process.platform === 'linux') {
        spawn('gio', ['launch', a.id], { detached: true, stdio: 'ignore' }).unref();
      } else {
        const err = await shell.openPath(a.id);
        if (err) throw new Error(err);
      }
      return {};
    }
    case 'screen.list':
      return screen.getAllDisplays().map(displayInfo);
    case 'power.lock':
      if (process.platform === 'win32') spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { detached: true });
      else if (process.platform === 'darwin') spawn('pmset', ['displaysleepnow'], { detached: true });
      else spawn('loginctl', ['lock-session'], { detached: true });
      return {};
    default:
      throw new Error(`${method} isn’t supported on this computer`);
  }
});

ipcMain.handle('host:select-screen', async (e, id) => {
  const s = sessionFor(e);
  const displays = screen.getAllDisplays();
  const i = displays.findIndex((d) => String(d.id) === String(id));
  if (i < 0) throw new Error('That screen was disconnected');
  s.display = displays[i];
  return { info: displayInfo(s.display, i) };
});

// File transfer (handles are per process, used by one session at a time).
ipcMain.handle('host:open-read', (e, p) => { if (!sessionFor(e)) throw new Error('No session'); return files.openRead(p); });
ipcMain.handle('host:read', (e, id, off, len) => { if (!sessionFor(e)) throw new Error('No session'); return files.read(id, off, len); });
ipcMain.handle('host:close-file', (e, id) => { if (!sessionFor(e)) throw new Error('No session'); return files.close(id); });
ipcMain.handle('host:open-write', (e, dir, name, size) => { if (!sessionFor(e)) throw new Error('No session'); return files.openWrite(dir, name, size); });
ipcMain.handle('host:write', (e, id, chunk) => { if (!sessionFor(e)) throw new Error('No session'); return files.write(id, chunk); });
ipcMain.handle('host:commit', (e, id) => { if (!sessionFor(e)) throw new Error('No session'); return files.commit(id); });

// ---------- "being controlled" banner ----------
function updateBanner() {
  if (![...sessions.values()].some((s) => s.accepted)) {
    if (bannerWin && !bannerWin.isDestroyed()) bannerWin.close();
    bannerWin = null;
    return;
  }
  if (!bannerWin || bannerWin.isDestroyed()) {
    const { workArea } = screen.getPrimaryDisplay();
    bannerWin = new BrowserWindow({
      width: 480, height: 52, x: Math.round(workArea.x + workArea.width / 2 - 240), y: workArea.y + 8,
      frame: false, resizable: false, alwaysOnTop: true, skipTaskbar: true, focusable: true, show: false,
      transparent: false, backgroundColor: '#16232a', hasShadow: true,
      webPreferences: { preload: path.join(here, 'preload-prompt.cjs'), contextIsolation: true, sandbox: true },
    });
    bannerWin.setAlwaysOnTop(true, 'screen-saver');
    bannerWin.setContentProtection(true); // keep the banner out of the shared picture
    lockDown(bannerWin);
    bannerWin.loadURL('wheelhouse://app/desktop/banner.html');
    bannerWin.once('ready-to-show', () => bannerWin?.showInactive());
  }
  bannerWin.__banner = [...sessions.values()].filter((s) => s.accepted).map((s) => ({ id: s.id, name: s.peer.name, mode: s.mode, verified: s.verified, linkCode: s.linkCode }));
  bannerWin.webContents.send('banner', bannerWin.__banner);
}
ipcMain.handle('banner:info', () => bannerWin?.__banner || []);
ipcMain.on('banner:end', (_e, id) => (id ? endSession(id, 'host-stopped') : endAllSessions()));

// ---------- main window bridge ----------
ipcMain.on('native:info', (e) => {
  e.returnValue = {
    apiBase: SERVER, platform: PLATFORM, caps: CAPS, publicKey: getIdentity().publicKey,
    defaultName: os.hostname().replace(/\.local$/, ''), version: app.getVersion(),
  };
});
// The device key only ever signs the two Wheelhouse message types, so a bug
// in a page can't turn it into a general-purpose signing oracle.
const SIGNABLE = /^wheelhouse\/(endorse|dtls)\/v1\|/;
ipcMain.handle('identity:sign', (_e, msg) => {
  if (!SIGNABLE.test(String(msg))) throw new Error('Refusing to sign an unknown message');
  return getIdentity().sign(msg);
});
ipcMain.handle('identity:reset', () => { resetIdentity(); return getIdentity().publicKey; });
ipcMain.handle('store:get', (_e, k) => (/^wh\./.test(k) ? store.get(k) : null));
ipcMain.handle('store:set', (_e, k, v) => {
  if (!/^wh\./.test(k)) return;
  store.set(k, v);
  if (k === 'wh.device') {
    if (v?.deviceToken) signal.start(v.deviceToken);
    else { signal.stop(); endAllSessions(); roster = { devices: [], revokedKeys: [] }; }
    updateTray();
  }
});
ipcMain.on('pins:get', (e) => { e.returnValue = store.get('wh.pins'); });
ipcMain.on('pins:set', (e, v) => { store.set('wh.pins', v); e.returnValue = true; });
ipcMain.on('signal:send', (e, msg) => { e.returnValue = signal.send(msg); });
ipcMain.on('signal:state', (e) => { e.returnValue = signal.state; });
ipcMain.on('signal:hello', (e) => { e.returnValue = signal.hello; });
ipcMain.on('roster', (_e, r) => { if (r?.devices) { roster = r; updateTray(); } });

// ---------- lifecycle ----------
app.whenReady().then(() => {
  registerProtocol();
  registerCapture();
  getIdentity();
  if (process.platform !== 'linux') app.setLoginItemSettings({ openAtLogin: settings().openAtLogin, args: ['--hidden'] });

  tray = new Tray(icon(process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  tray.on('click', showMain);
  updateTray();

  const dev = deviceRecord();
  if (dev?.deviceToken) signal.start(dev.deviceToken);
  if (!process.argv.includes('--hidden')) showMain();

  powerMonitor.on('resume', () => signal.nudge());
  powerMonitor.on('unlock-screen', () => signal.nudge());
  screen.on('display-removed', () => {
    for (const s of sessions.values()) {
      if (!screen.getAllDisplays().some((d) => d.id === s.display.id)) s.display = screen.getPrimaryDisplay();
    }
  });
});

app.on('window-all-closed', (e) => { e.preventDefault?.(); /* keep running in the tray */ });
app.on('before-quit', () => { quitting = true; endAllSessions(); });
app.on('activate', showMain);
