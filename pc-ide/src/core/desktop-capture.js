import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENTS } from '../../../shared-protocol/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JAVA_SRC = path.resolve(__dirname, '../java/ScreenCaptureWorker.java');
const JAVA_BIN_DIR = process.env.DSH_DATA_DIR
  ? path.join(process.env.DSH_DATA_DIR, 'java-bin')
  : path.resolve(__dirname, '../../data/java-bin');

function findJavaToolInDir(baseDir, name, depth = 0) {
  if (!baseDir || !fs.existsSync(baseDir)) return null;
  const direct = path.join(baseDir, 'bin', `${name}.exe`);
  if (fs.existsSync(direct)) return direct;
  if (depth >= 2) return null;
  try {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const found = findJavaToolInDir(path.join(baseDir, entry.name), name, depth + 1);
      if (found) return found;
    }
  } catch {}
  return null;
}

function findJavaTool(name) {
  const javaHome = process.env.JAVA_HOME;
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', `${name}.exe`);
    if (fs.existsSync(candidate)) return candidate;
  }
  const jdksRoot = path.join(os.homedir(), '.jdks');
  const fromUserJdks = findJavaToolInDir(jdksRoot, name, 0);
  if (fromUserJdks) return fromUserJdks;
  return name;
}

export class DesktopCaptureService {
  constructor({ configManager, emitEvent }) {
    this.configManager = configManager;
    this.emitEvent = emitEvent;
    this.subscribers = new Map();
    this.worker = null;
    this.loopTimer = null;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.lineBuffer = '';
    this.capturing = false;
    this.fps = configManager.get().desktop?.defaultFps || 1;
    this.quality = configManager.get().desktop?.quality || 55;
    this.maxWidth = configManager.get().desktop?.maxWidth || 960;
  }

  #ensureCompiled() {
    fs.mkdirSync(JAVA_BIN_DIR, { recursive: true });
    const classFile = path.join(JAVA_BIN_DIR, 'ScreenCaptureWorker.class');
    const needCompile =
      !fs.existsSync(classFile) ||
      fs.statSync(JAVA_SRC).mtimeMs > fs.statSync(classFile).mtimeMs;
    if (needCompile) {
      const javacBin = findJavaTool('javac');
      execFileSync(javacBin, ['-encoding', 'UTF-8', '-d', JAVA_BIN_DIR, JAVA_SRC], { stdio: 'pipe' });
    }
  }

  #ensureWorker() {
    if (this.worker && !this.worker.killed) {
      return this.worker;
    }
    this.#ensureCompiled();
    const javaBin = findJavaTool('java');
    const child = spawn(javaBin, ['-cp', JAVA_BIN_DIR, 'ScreenCaptureWorker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    this.lineBuffer = '';
    child.stdout.on('data', (chunk) => {
      this.lineBuffer += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = this.lineBuffer.indexOf('\n')) >= 0) {
        const line = this.lineBuffer.slice(0, nlIdx).trim();
        this.lineBuffer = this.lineBuffer.slice(nlIdx + 1);
        this.#handleWorkerLine(line);
      }
    });

    child.stderr.on('data', () => {});

    child.on('error', (err) => {
      if (this.worker === child) {
        this.worker = null;
      }
      if (this.pendingReject) {
        const rej = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        rej(new Error(`Desktop capture worker error: ${err?.message || err}`));
      }
    });

    child.on('exit', () => {
      if (this.worker === child) {
        this.worker = null;
      }
      if (this.pendingReject) {
        this.pendingReject(new Error('Desktop capture worker exited'));
        this.pendingResolve = null;
        this.pendingReject = null;
      }
    });

    this.worker = child;
    return child;
  }

  #handleWorkerLine(line) {
    if (!line) return;
    if (line.startsWith('FRAME:')) {
      const first = line.indexOf(':', 6);
      const second = line.indexOf(':', first + 1);
      const width = Number(line.slice(6, first));
      const height = Number(line.slice(first + 1, second));
      const base64 = line.slice(second + 1);
      const frame = {
        mimeType: 'image/jpeg',
        width,
        height,
        base64,
        bytes: Math.floor((base64.length * 3) / 4),
        capturedAt: Date.now()
      };
      if (this.pendingResolve) {
        const res = this.pendingResolve;
        this.pendingResolve = null;
        this.pendingReject = null;
        res(frame);
      }
    } else if (line.startsWith('ERR:')) {
      const msg = line.slice(4);
      if (this.pendingReject) {
        const rej = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        rej(new Error(msg));
      }
    }
  }

  #destroyWorkerIfIdle() {
    if (this.subscribers.size === 0) {
      if (this.loopTimer) {
        clearInterval(this.loopTimer);
        this.loopTimer = null;
      }
      this.shutdownWorker();
    }
  }

  shutdownWorker() {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.worker) {
      try {
        this.worker.stdin.write('QUIT\n');
      } catch {
        // ignore
      }
      try {
        this.worker.kill();
      } catch {
        // ignore
      }
      this.worker = null;
    }
  }

  async captureOnce({ maxWidth = this.maxWidth, quality = this.quality } = {}) {
    if (this.capturing) {
      throw new Error('Capture already in progress');
    }
    this.capturing = true;
    const safeMaxW = Math.max(120, Math.min(3840, Math.round(Number(maxWidth) || this.maxWidth)));
    const safeQual = Math.max(25, Math.min(95, Math.round(Number(quality) || this.quality)));
    try {
      const worker = this.#ensureWorker();
      const frame = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (this.pendingReject) {
            const rej = this.pendingReject;
            this.pendingResolve = null;
            this.pendingReject = null;
            this.shutdownWorker();
            rej(new Error('Desktop capture timed out'));
          }
        }, 10_000);
        this.pendingResolve = (val) => {
          clearTimeout(timeout);
          resolve(val);
        };
        this.pendingReject = (err) => {
          clearTimeout(timeout);
          reject(err);
        };
        worker.stdin.write(`CAPTURE ${safeMaxW} ${safeQual}\n`, (err) => {
          if (err && this.pendingReject) {
            const rej = this.pendingReject;
            this.pendingResolve = null;
            this.pendingReject = null;
            rej(err);
          }
        });
      });
      return frame;
    } finally {
      this.capturing = false;
      if (this.subscribers.size === 0) {
        this.shutdownWorker();
      }
    }
  }

  subscribe(clientId, options = {}) {
    if (options.fps !== undefined) {
      this.fps = Math.max(0.5, Math.min(2.0, Number(options.fps) || 1));
    }
    if (options.quality !== undefined) {
      this.quality = Math.max(25, Math.min(85, Number(options.quality) || 55));
    }
    this.subscribers.set(clientId, { joinedAt: Date.now() });
    this.#restartLoop();
    return {
      subscribed: true,
      subscriberCount: this.subscribers.size,
      fps: this.fps,
      quality: this.quality
    };
  }

  unsubscribe(clientId) {
    this.subscribers.delete(clientId);
    this.#destroyWorkerIfIdle();
    return {
      subscribed: false,
      subscriberCount: this.subscribers.size
    };
  }

  setConfig({ fps, quality, maxWidth }) {
    if (fps !== undefined) this.fps = Math.max(0.5, Math.min(2.0, Number(fps) || 1));
    if (quality !== undefined) this.quality = Math.max(25, Math.min(85, Number(quality) || 55));
    if (maxWidth !== undefined) this.maxWidth = Math.max(480, Math.min(1600, Number(maxWidth) || 960));
    if (this.subscribers.size > 0) {
      this.#restartLoop();
    }
    return { fps: this.fps, quality: this.quality, maxWidth: this.maxWidth };
  }

  #restartLoop() {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    const intervalMs = Math.round(1000 / this.fps);
    const tick = async () => {
      if (this.subscribers.size === 0 || this.capturing) return;
      try {
        const frame = await this.captureOnce({ maxWidth: this.maxWidth, quality: this.quality });
        this.emitEvent?.(EVENTS.DESKTOP_FRAME, frame);
      } catch (err) {
        this.emitEvent?.(EVENTS.ALERT_EXCEPTION, {
          title: '桌面画面采集失败',
          message: err.message
        });
      }
    };
    this.loopTimer = setInterval(tick, intervalMs);
    setImmediate(tick);
  }
}
