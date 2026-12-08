const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { autoUpdater } = require('electron-updater');

let activeHttpPort = Number(process.env.DSH_IDE_PORT || 9440);
const UPDATE_FEED_URL = String(process.env.DSH_UPDATE_URL || 'https://agent.qianxiang.site/releases').trim();

function getIdeUrl() {
  return `http://127.0.0.1:${activeHttpPort}`;
}

let mainWindow = null;
let backendChild = null;
let isQuitting = false;
let periodicCheckTimer = null;

const updaterState = {
  isDesktop: true,
  packaged: app.isPackaged,
  version: app.getVersion(),
  status: 'idle',
  latestVersion: '',
  releaseNotes: '',
  progress: 0,
  error: ''
};

function broadcastUpdaterState(patch = {}) {
  Object.assign(updaterState, patch);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop-updater:status', { ...updaterState });
  }
}

function checkBackendHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${getIdeUrl()}/api/health`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function findAvailablePort(preferredPort, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', (err) => {
      if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES') && preferredPort !== 0) {
        const fallback = net.createServer();
        fallback.unref();
        fallback.once('error', reject);
        fallback.listen(0, host, () => {
          const addr = fallback.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          fallback.close(() => resolve(port));
        });
        return;
      }
      reject(err);
    });
    probe.listen(preferredPort, host, () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : preferredPort;
      probe.close(() => resolve(port));
    });
  });
}

function appendTail(prev, chunk, max = 4000) {
  const combined = `${prev || ''}${chunk || ''}`;
  return combined.length > max ? combined.slice(-max) : combined;
}

async function waitForBackendReady(timeoutMs = 15000, getFailure = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkBackendHealth()) return true;
    const failure = typeof getFailure === 'function' ? getFailure({ timedOut: false }) : null;
    if (failure) {
      throw new Error(failure);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const timeoutFailure = typeof getFailure === 'function' ? getFailure({ timedOut: true }) : null;
  throw new Error(timeoutFailure || '等待本地 PC IDE 后台服务就绪超时');
}

function resolveRuntimePaths() {
  const runtimeRoot = app.isPackaged
    ? path.join(process.resourcesPath, 'runtime')
    : path.resolve(__dirname, '..', '..');
  const serverEntry = path.join(runtimeRoot, 'pc-ide', 'src', 'index.js');
  const dataDir = app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(runtimeRoot, 'pc-ide', 'data');
  const defaultWorkspace = path.join(app.getPath('documents'), 'CDZ-Workspace');
  return { runtimeRoot, serverEntry, dataDir, defaultWorkspace };
}

async function ensureBackendRunning() {
  if (!app.isPackaged && (await checkBackendHealth())) {
    return;
  }
  const { serverEntry, dataDir, defaultWorkspace } = resolveRuntimePaths();
  let wssPortEnv = {};
  if (app.isPackaged) {
    activeHttpPort = await findAvailablePort(Number(process.env.DSH_IDE_PORT || 9440), '127.0.0.1');
    const activeWssPort = await findAvailablePort(9443, '0.0.0.0');
    wssPortEnv = {
      DSH_IDE_PORT: String(activeHttpPort),
      DSH_WSS_PORT: String(activeWssPort)
    };
  }
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DATA_DIR: dataDir,
    DSH_DEFAULT_WORKSPACE: defaultWorkspace,
    DSH_APP_VERSION: app.getVersion(),
    ...wssPortEnv
  };

  const child = spawn(process.execPath, ['--no-warnings', serverEntry], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  backendChild = child;

  let exitState = null;
  let spawnError = null;
  let stdoutTail = '';
  let stderrTail = '';

  child.stdout?.on('data', (buf) => {
    stdoutTail = appendTail(stdoutTail, buf.toString('utf8'));
  });
  child.stderr?.on('data', (buf) => {
    stderrTail = appendTail(stderrTail, buf.toString('utf8'));
  });
  child.once('error', (err) => {
    spawnError = err;
  });
  child.once('exit', (code, signal) => {
    exitState = { code, signal };
    if (backendChild === child) {
      backendChild = null;
    }
  });

  const persistStartupFailureLog = (reason) => {
    try {
      const logPath = path.join(app.getPath('userData'), 'logs', 'backend-startup.log');
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const content = [
        `timestamp: ${new Date().toISOString()}`,
        `serverEntry: ${serverEntry}`,
        `activeHttpPort: ${activeHttpPort}`,
        `reason: ${reason}`,
        '--- stderrTail ---',
        stderrTail || '(empty)',
        '--- stdoutTail ---',
        stdoutTail || '(empty)',
        ''
      ].join('\n');
      fs.writeFileSync(logPath, content, 'utf8');
      return logPath;
    } catch {
      return '';
    }
  };

  await waitForBackendReady(15000, ({ timedOut } = {}) => {
    const snippetSource = (stderrTail || stdoutTail).trim();
    const snippet = snippetSource ? `\n\n${snippetSource.slice(-600)}` : '';
    if (spawnError) {
      const reason = `PC IDE 后台服务进程启动失败: ${spawnError.message}`;
      const logPath = persistStartupFailureLog(reason);
      return `${reason}${logPath ? `\n日志: ${logPath}` : ''}`;
    }
    if (exitState) {
      const sigPart = exitState.signal ? `, signal=${exitState.signal}` : '';
      const reason = `PC IDE 后台服务异常退出 (code=${exitState.code ?? 'null'}${sigPart})${snippet}`;
      const logPath = persistStartupFailureLog(reason);
      return `${reason}${logPath ? `\n\n日志: ${logPath}` : ''}`;
    }
    if (timedOut) {
      const reason = `等待本地 PC IDE 后台服务就绪超时${snippet}`;
      const logPath = persistStartupFailureLog(reason);
      return `${reason}${logPath ? `\n\n日志: ${logPath}` : ''}`;
    }
    return null;
  });
}

function stopBackendChild() {
  if (!backendChild) return Promise.resolve();
  const child = backendChild;
  backendChild = null;
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', done);
    try {
      child.kill();
    } catch {
      done();
    }
    setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch {}
      }
      done();
    }, 1800);
  });
}

function normalizeReleaseNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return notes.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (Array.isArray(notes)) {
    return notes
      .map((item) => (typeof item === 'string' ? item : `${item?.version || ''}: ${item?.note || ''}`))
      .join('；')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
  }
  return '';
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_FEED_URL });

  autoUpdater.on('checking-for-update', () => {
    broadcastUpdaterState({ status: 'checking', error: '' });
  });
  autoUpdater.on('update-available', (info) => {
    broadcastUpdaterState({
      status: 'available',
      latestVersion: String(info?.version || ''),
      releaseNotes: normalizeReleaseNotes(info?.releaseNotes),
      progress: 0,
      error: ''
    });
  });
  autoUpdater.on('update-not-available', (info) => {
    broadcastUpdaterState({
      status: 'up-to-date',
      latestVersion: String(info?.version || app.getVersion()),
      progress: 0,
      error: ''
    });
  });
  autoUpdater.on('download-progress', (prog) => {
    broadcastUpdaterState({
      status: 'downloading',
      progress: Math.max(0, Math.min(100, Math.round(Number(prog?.percent || 0))))
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    broadcastUpdaterState({
      status: 'downloaded',
      latestVersion: String(info?.version || updaterState.latestVersion || ''),
      progress: 100,
      error: ''
    });
  });
  autoUpdater.on('error', (err) => {
    broadcastUpdaterState({
      status: 'error',
      error: String(err?.message || '检查更新失败').slice(0, 240)
    });
  });
}

function registerUpdaterIpc() {
  ipcMain.handle('desktop-updater:get-info', () => ({ ...updaterState }));

  ipcMain.handle('desktop-updater:check', async () => {
    if (!app.isPackaged) {
      broadcastUpdaterState({ status: 'dev-disabled', error: '' });
      return { ok: true, devMode: true, state: { ...updaterState } };
    }
    try {
      await autoUpdater.checkForUpdates();
      return { ok: true, state: { ...updaterState } };
    } catch (err) {
      broadcastUpdaterState({ status: 'error', error: String(err?.message || '检查更新失败') });
      return { ok: false, error: updaterState.error, state: { ...updaterState } };
    }
  });

  ipcMain.handle('desktop-updater:download', async () => {
    if (!app.isPackaged) {
      return { ok: false, error: '开发模式不支持安装包下载' };
    }
    try {
      broadcastUpdaterState({ status: 'downloading', progress: 0, error: '' });
      await autoUpdater.downloadUpdate();
      return { ok: true, state: { ...updaterState } };
    } catch (err) {
      broadcastUpdaterState({ status: 'error', error: String(err?.message || '下载更新失败') });
      return { ok: false, error: updaterState.error, state: { ...updaterState } };
    }
  });

  ipcMain.handle('desktop-updater:install', async () => {
    if (!app.isPackaged) {
      return { ok: false, error: '开发模式不支持重启安装' };
    }
    isQuitting = true;
    await stopBackendChild();
    setImmediate(() => {
      autoUpdater.quitAndInstall(false, true);
    });
    return { ok: true };
  });
}

function registerWindowIpc() {
  ipcMain.on('desktop-window:set-theme', (_event, theme) => {
    if (!mainWindow || mainWindow.isDestroyed() || process.platform !== 'win32') return;
    const isLight = theme === 'light';
    try {
      mainWindow.setTitleBarOverlay({
        color: isLight ? '#e9e6e0' : '#030304',
        symbolColor: isLight ? '#2a2d34' : '#d4d7df',
        height: 43
      });
    } catch {}
  });
}

function createMainWindow() {
  const icoPath = path.resolve(__dirname, '..', 'assets', 'icon.ico');
  const pngPath = path.resolve(__dirname, '..', 'assets', 'icon.png');
  const iconPath = fs.existsSync(icoPath) ? icoPath : pngPath;
  const windowOptions = {
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#030304',
    autoHideMenuBar: true,
    icon: iconPath,
    title: 'CDZ antihuman',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  };
  if (process.platform === 'win32') {
    windowOptions.titleBarStyle = 'hidden';
    windowOptions.titleBarOverlay = {
      color: '#030304',
      symbolColor: '#d4d7df',
      height: 43
    };
  }
  mainWindow = new BrowserWindow(windowOptions);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(getIdeUrl())) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('did-finish-load', () => {
    broadcastUpdaterState({});
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadURL(getIdeUrl());
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    setupAutoUpdater();
    registerUpdaterIpc();
    registerWindowIpc();
    await ensureBackendRunning();
    createMainWindow();

    if (app.isPackaged) {
      setTimeout(() => {
        autoUpdater.checkForUpdates().catch(() => {});
      }, 6000);
      periodicCheckTimer = setInterval(() => {
        autoUpdater.checkForUpdates().catch(() => {});
      }, 4 * 60 * 60 * 1000);
    }
  }).catch((err) => {
    isQuitting = true;
    stopBackendChild().finally(() => {
      try {
        dialog.showErrorBox('CDZ antihuman 启动失败', String(err?.message || err || '未知错误'));
      } catch {}
      app.quit();
    });
  });

  app.on('before-quit', (event) => {
    if (isQuitting) return;
    if (periodicCheckTimer) {
      clearInterval(periodicCheckTimer);
      periodicCheckTimer = null;
    }
    if (backendChild) {
      event.preventDefault();
      isQuitting = true;
      stopBackendChild().finally(() => {
        app.quit();
      });
    } else {
      isQuitting = true;
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
