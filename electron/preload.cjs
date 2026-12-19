const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopWindow', {
  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  close: () => ipcRenderer.send('window:close'),
  setFullscreen: (flag) => ipcRenderer.invoke('window:set-fullscreen', flag),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  saveExportFile: (filename, content) => ipcRenderer.invoke('workspace:save-export', { filename, content }),
  onMaximizeChange: (callback) => {
    const listener = (_event, maximized) => callback(Boolean(maximized));
    ipcRenderer.on('window:maximized-changed', listener);
    return () => ipcRenderer.removeListener('window:maximized-changed', listener);
  },
});
