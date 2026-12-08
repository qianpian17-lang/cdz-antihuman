const { contextBridge, ipcRenderer, webUtils } = require('electron');

function onChannel(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('dshAdminApi', {
  getSettings: () => ipcRenderer.invoke('admin:get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('admin:save-settings', patch),
  pickProjectDir: () => ipcRenderer.invoke('admin:pick-project-dir'),
  pickReleaseFiles: () => ipcRenderer.invoke('admin:pick-release-files'),
  getFilePath: (file) => {
    try {
      return webUtils?.getPathForFile ? webUtils.getPathForFile(file) : (file?.path || '');
    } catch {
      return file?.path || '';
    }
  },
  fetchHealth: () => ipcRenderer.invoke('admin:health'),
  listReports: (params) => ipcRenderer.invoke('admin:list-reports', params),
  updateReportStatus: (id, status) => ipcRenderer.invoke('admin:update-report-status', { id, status }),
  deleteReport: (id) => ipcRenderer.invoke('admin:delete-report', id),
  copyText: (text) => ipcRenderer.invoke('admin:copy-text', text),
  showNotification: (opts) => ipcRenderer.invoke('admin:notify', opts),
  onNotificationClick: (cb) => onChannel('admin:focus-report', cb),
  listRemoteReleases: () => ipcRenderer.invoke('admin:list-remote-releases'),
  scanLocalDist: () => ipcRenderer.invoke('admin:scan-local-dist'),
  bumpVersion: (nextVersion) => ipcRenderer.invoke('admin:bump-version', nextVersion),
  runWinBuild: () => ipcRenderer.invoke('admin:run-win-build'),
  onBuildLog: (cb) => onChannel('admin:build-log', cb),
  uploadFiles: (filePaths) => ipcRenderer.invoke('admin:upload-files', filePaths),
  onUploadProgress: (cb) => onChannel('admin:upload-progress', cb),
  openExternal: (url) => ipcRenderer.invoke('admin:open-external', url)
});
