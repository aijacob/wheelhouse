// Bridge for a hidden session window (one per incoming session).
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('native:info');
const listeners = new Set();
ipcRenderer.on('signal', (_e, kind, payload) => { for (const cb of listeners) cb(kind, payload); });

contextBridge.exposeInMainWorld('wheelhouseNative', {
  apiBase: info.apiBase,
  platform: info.platform,
  identity: {
    publicKey: info.publicKey,
    sign: (message) => ipcRenderer.invoke('identity:sign', String(message)),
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
  host: {
    init: () => ipcRenderer.invoke('host:init'),
    ready: () => ipcRenderer.invoke('host:ready'),
    hello: () => ipcRenderer.invoke('host:hello'),
    input: (ev) => ipcRenderer.send('host:input', ev),
    rpc: (method, params) => ipcRenderer.invoke('host:rpc', String(method), params),
    selectScreen: (id) => ipcRenderer.invoke('host:select-screen', String(id)),
    openRead: (p) => ipcRenderer.invoke('host:open-read', String(p)),
    read: (id, off, len) => ipcRenderer.invoke('host:read', id, off, len),
    closeFile: (id) => ipcRenderer.invoke('host:close-file', id),
    openWrite: (dir, name, size) => ipcRenderer.invoke('host:open-write', dir, String(name), Number(size)),
    write: (id, chunk) => ipcRenderer.invoke('host:write', id, chunk),
    commit: (id) => ipcRenderer.invoke('host:commit', id),
    verified: (linkCode) => ipcRenderer.send('host:verified', String(linkCode)),
    ended: (reason) => ipcRenderer.send('host:ended', String(reason || 'ended')),
  },
});
