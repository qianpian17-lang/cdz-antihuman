const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dshDesktopUpdater', {
  getInfo: () => ipcRenderer.invoke('desktop-updater:get-info'),
  checkForUpdates: () => ipcRenderer.invoke('desktop-updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('desktop-updater:download'),
  quitAndInstall: () => ipcRenderer.invoke('desktop-updater:install'),
  onStatus: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('desktop-updater:status', handler);
    return () => ipcRenderer.removeListener('desktop-updater:status', handler);
  }
});

contextBridge.exposeInMainWorld('dshDesktopWindow', {
  isFramelessDesktop: process.platform === 'win32',
  platform: process.platform,
  setTheme: (theme) => ipcRenderer.send('desktop-window:set-theme', theme === 'light' ? 'light' : 'dark')
});

if (process.platform === 'win32') {
  const applyDesktopClass = () => {
    if (document.documentElement) {
      document.documentElement.classList.add('is-desktop-electron');
    }
  };
  applyDesktopClass();
  window.addEventListener('DOMContentLoaded', applyDesktopClass);
}
