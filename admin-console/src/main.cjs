const { app, BrowserWindow, Notification, clipboard, dialog, ipcMain, safeStorage, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  requestJson,
  sortReleaseArtifactsForUpload,
  uploadReleaseFile,
  scanDistArtifacts
} = require('./api-client.cjs');

let mainWindow = null;
let buildInProgress = false;

function getDefaultProjectRoot() {
  const candidates = [path.resolve(__dirname, '..', '..'), process.cwd()];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'scripts', 'release-desktop.mjs'))) {
      return dir;
    }
  }
  return '';
}

function getSettingsFilePath() {
  return path.join(app.getPath('userData'), 'console-settings.json');
}

function encryptToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return { encrypted: false, value: '' };
  try {
    if (safeStorage?.isEncryptionAvailable?.()) {
      return { encrypted: true, value: safeStorage.encryptString(clean).toString('base64') };
    }
  } catch {}
  return { encrypted: false, value: clean };
}

function decryptToken(stored) {
  if (!stored || typeof stored !== 'object' || !stored.value) return '';
  if (stored.encrypted) {
    try {
      if (safeStorage?.isEncryptionAvailable?.()) {
        return safeStorage.decryptString(Buffer.from(stored.value, 'base64'));
      }
    } catch {
      return '';
    }
  }
  return String(stored.value || '');
}

function loadSettings() {
  const defaults = {
    serverUrl: DEFAULT_SERVER_URL,
    adminToken: '',
    projectRoot: getDefaultProjectRoot(),
    pollIntervalSec: 30,
    notifyOnNewReports: true
  };
  const filePath = getSettingsFilePath();
  if (!fs.existsSync(filePath)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let serverUrl = defaults.serverUrl;
    try {
      serverUrl = normalizeServerUrl(raw.serverUrl || defaults.serverUrl);
    } catch {}
    const pollNum = Number(raw.pollIntervalSec);
    return {
      serverUrl,
      adminToken: decryptToken(raw.tokenBlob) || String(raw.adminToken || ''),
      projectRoot: String(raw.projectRoot || defaults.projectRoot).trim() || defaults.projectRoot,
      pollIntervalSec: [0, 15, 30, 60].includes(pollNum) ? pollNum : 30,
      notifyOnNewReports: raw.notifyOnNewReports !== undefined ? Boolean(raw.notifyOnNewReports) : true
    };
  } catch {
    return defaults;
  }
}

function saveSettings(patch = {}) {
  const cur = loadSettings();
  const next = { ...cur };
  if (patch.serverUrl !== undefined) {
    next.serverUrl = normalizeServerUrl(patch.serverUrl);
  }
  if (patch.adminToken !== undefined) {
    next.adminToken = String(patch.adminToken || '').trim();
  }
  if (patch.projectRoot !== undefined) {
    const p = String(patch.projectRoot || '').trim();
    if (p) next.projectRoot = p;
  }
  if (patch.pollIntervalSec !== undefined) {
    const n = Number(patch.pollIntervalSec);
    if ([0, 15, 30, 60].includes(n)) next.pollIntervalSec = n;
  }
  if (patch.notifyOnNewReports !== undefined) {
    next.notifyOnNewReports = Boolean(patch.notifyOnNewReports);
  }

  const filePath = getSettingsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const diskObj = {
    serverUrl: next.serverUrl,
    tokenBlob: encryptToken(next.adminToken),
    projectRoot: next.projectRoot,
    pollIntervalSec: next.pollIntervalSec,
    notifyOnNewReports: next.notifyOnNewReports
  };
  fs.writeFileSync(filePath, JSON.stringify(diskObj, null, 2), 'utf8');
  return next;
}

function toPublicSettings(cfg) {
  return {
    serverUrl: cfg.serverUrl,
    hasToken: Boolean(cfg.adminToken),
    adminToken: cfg.adminToken,
    projectRoot: cfg.projectRoot,
    pollIntervalSec: cfg.pollIntervalSec,
    notifyOnNewReports: cfg.notifyOnNewReports
  };
}

function createMainWindow() {
  const iconPath = path.resolve(__dirname, '..', 'assets', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#090a0d',
    autoHideMenuBar: true,
    icon: iconPath,
    title: 'DSH 发布与报错中心',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function registerIpc() {
  ipcMain.handle('admin:get-settings', () => toPublicSettings(loadSettings()));

  ipcMain.handle('admin:save-settings', (_ev, patch) => {
    const saved = saveSettings(patch || {});
    return toPublicSettings(saved);
  });

  ipcMain.handle('admin:pick-project-dir', async () => {
    const cfg = loadSettings();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 DSH IDE 项目根目录',
      defaultPath: fs.existsSync(cfg.projectRoot) ? cfg.projectRoot : undefined,
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths?.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('admin:pick-release-files', async () => {
    const cfg = loadSettings();
    const distDir = path.join(cfg.projectRoot, 'desktop-electron', 'dist');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要上传的安装包或版本文件',
      defaultPath: fs.existsSync(distDir) ? distDir : undefined,
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '发布产物 (.exe, .blockmap, .yml)', extensions: ['exe', 'blockmap', 'yml', 'yaml', 'zip'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    });
    if (res.canceled) return [];
    return res.filePaths.map((p) => {
      const st = fs.statSync(p);
      return { name: path.basename(p), path: p, size: st.size, mtimeMs: st.mtimeMs, recommended: true };
    });
  });

  ipcMain.handle('admin:health', async () => {
    const cfg = loadSettings();
    return requestJson(cfg.serverUrl, '/health', { timeoutMs: 6000 });
  });

  ipcMain.handle('admin:list-reports', async (_ev, params = {}) => {
    const cfg = loadSettings();
    if (!cfg.adminToken) {
      const err = new Error('请先在设置中填写管理口令 (RELAY_ADMIN_TOKEN)');
      err.status = 401;
      throw err;
    }
    const qs = new URLSearchParams({
      type: String(params.type || 'all'),
      status: String(params.status || 'all'),
      q: String(params.q || ''),
      limit: String(params.limit || 150)
    });
    return requestJson(cfg.serverUrl, `/api/telemetry/reports?${qs.toString()}`, {
      token: cfg.adminToken
    });
  });

  ipcMain.handle('admin:update-report-status', async (_ev, { id, status }) => {
    const cfg = loadSettings();
    return requestJson(cfg.serverUrl, `/api/telemetry/reports/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      token: cfg.adminToken,
      body: { status }
    });
  });

  ipcMain.handle('admin:delete-report', async (_ev, id) => {
    const cfg = loadSettings();
    return requestJson(cfg.serverUrl, `/api/telemetry/reports/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      token: cfg.adminToken
    });
  });

  ipcMain.handle('admin:copy-text', (_ev, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('admin:notify', (_ev, { title, body, reportId } = {}) => {
    if (!Notification.isSupported()) return false;
    const iconPath = path.resolve(__dirname, '..', 'assets', 'icon.png');
    const n = new Notification({
      title: String(title || 'DSH 内测新通知'),
      body: String(body || ''),
      icon: fs.existsSync(iconPath) ? iconPath : undefined
    });
    n.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('admin:focus-report', reportId || '');
      }
    });
    n.show();
    return true;
  });

  ipcMain.handle('admin:list-remote-releases', async () => {
    const cfg = loadSettings();
    if (!cfg.adminToken) {
      const err = new Error('请先在设置中填写管理口令');
      err.status = 401;
      throw err;
    }
    return requestJson(cfg.serverUrl, '/api/releases', { token: cfg.adminToken });
  });

  ipcMain.handle('admin:scan-local-dist', () => {
    const cfg = loadSettings();
    return scanDistArtifacts(cfg.projectRoot);
  });

  ipcMain.handle('admin:bump-version', (_ev, nextVersion) => {
    const cfg = loadSettings();
    const ver = String(nextVersion || '').trim();
    if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(ver)) {
      throw new Error('版本号格式无效，请输入类似 1.0.1 的语义化版本号');
    }
    const scriptPath = path.join(cfg.projectRoot, 'scripts', 'release-desktop.mjs');
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`未找到发布脚本: ${scriptPath}`);
    }
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath, 'bump', ver], {
        cwd: cfg.projectRoot,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true
      });
      let out = '';
      let errOut = '';
      child.stdout.on('data', (c) => (out += c.toString('utf8')));
      child.stderr.on('data', (c) => (errOut += c.toString('utf8')));
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve({ ok: true, version: ver, log: out.trim() });
        else reject(new Error(errOut.trim() || out.trim() || `bump 失败 (code=${code})`));
      });
    });
  });

  ipcMain.handle('admin:run-win-build', () => {
    if (buildInProgress) {
      throw new Error('当前正在打包构建中，请等待完成');
    }
    const cfg = loadSettings();
    if (!fs.existsSync(path.join(cfg.projectRoot, 'package.json'))) {
      throw new Error(`项目目录无效: ${cfg.projectRoot}`);
    }
    buildInProgress = true;
    const sendLog = (text) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('admin:build-log', text);
      }
    };
    return new Promise((resolve, reject) => {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const child = spawn(npmBin, ['run', 'build:win'], {
        cwd: cfg.projectRoot,
        shell: process.platform === 'win32',
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
          ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/'
        }
      });
      child.stdout.on('data', (c) => sendLog(c.toString('utf8')));
      child.stderr.on('data', (c) => sendLog(c.toString('utf8')));
      child.on('error', (err) => {
        buildInProgress = false;
        reject(err);
      });
      child.on('exit', (code) => {
        buildInProgress = false;
        if (code === 0) {
          resolve({ ok: true, dist: scanDistArtifacts(cfg.projectRoot) });
        } else {
          reject(new Error(`打包退出码 ${code}，请查看构建日志`));
        }
      });
    });
  });

  ipcMain.handle('admin:upload-files', async (_ev, filePaths = []) => {
    const cfg = loadSettings();
    if (!cfg.adminToken) {
      throw new Error('请先在设置中填写管理口令 (RELAY_ADMIN_TOKEN)');
    }
    const ordered = sortReleaseArtifactsForUpload(filePaths);
    if (ordered.length === 0) {
      throw new Error('请至少选择一个要上传的发布文件');
    }
    const results = [];
    const totalFiles = ordered.length;
    for (let i = 0; i < totalFiles; i += 1) {
      const fp = ordered[i];
      const res = await uploadReleaseFile(cfg.serverUrl, cfg.adminToken, fp, {
        onProgress: (p) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('admin:upload-progress', {
              index: i + 1,
              totalFiles,
              ...p
            });
          }
        }
      });
      results.push(res);
    }
    return { ok: true, results };
  });

  ipcMain.handle('admin:open-external', (_ev, url) => {
    if (/^https?:\/\//i.test(String(url || ''))) {
      return shell.openExternal(String(url));
    }
    return false;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('site.qianxiang.dshconsole');
    }
    registerIpc();
    createMainWindow();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
