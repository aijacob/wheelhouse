// Bridge for the main window. Exposes exactly what the shared web UI needs
// (see web/js/*.js: window.wheelhouseNative) and nothing more.
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('native:info');

const listeners = new Set();
ipcRenderer.on('signal', (_e, kind, payload) => { for (const cb of listeners) cb(kind, payload); });

contextBridge.exposeInMainWorld('wheelhouseNative', {
  apiBase: info.apiBase,
  platform: info.platform,
  caps: info.caps,
  defaultName: info.defaultName,
  version: info.version,
  identity: {
    publicKey: info.publicKey,
    sign: (message) => ipcRenderer.invoke('identity:sign', String(message)),
  },
  resetIdentity: () => ipcRenderer.invoke('identity:reset'),
  secureStore: {
    get: (k) => ipcRenderer.invoke('store:get', String(k)),
    set: (k, v) => ipcRenderer.invoke('store:set', String(k), v ?? null),
  },
  pinStore: {
    getItem: () => ipcRenderer.sendSync('pins:get'),
    setItem: (_k, v) => ipcRenderer.sendSync('pins:set', String(v)),
    removeItem: () => ipcRenderer.sendSync('pins:set', null),
  },
  signalBridge: {
    send: (msg) => ipcRenderer.sendSync('signal:send', msg),
    state: () => ipcRenderer.sendSync('signal:state'),
    hello: () => ipcRenderer.sendSync('signal:hello'),
    subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
  },
  onRoster: (roster) => ipcRenderer.send('roster', roster),
});
