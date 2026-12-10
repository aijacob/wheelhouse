// Bridge for the small connection prompt and the "being controlled" banner.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wheelhousePrompt', {
  info: () => ipcRenderer.invoke('prompt:info'),
  answer: (ok) => ipcRenderer.send('prompt:answer', !!ok),
  bannerInfo: () => ipcRenderer.invoke('banner:info'),
  onBanner: (cb) => ipcRenderer.on('banner', (_e, list) => cb(list)),
  end: (id) => ipcRenderer.send('banner:end', id ?? null),
});
