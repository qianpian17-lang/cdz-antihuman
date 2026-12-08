import { exec, execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildShellSpawnSpec, decodeShellOutput } from './terminal-shell.js';

const DIRECT_DELIVERABLE_TYPES = new Map([
  ['.html', { kind: 'html', labelPrefix: '直接打开网页', description: '在浏览器中直接打开网页（免控制台）', priority: 1 }],
  ['.htm', { kind: 'html', labelPrefix: '直接打开网页', description: '在浏览器中直接打开网页（免控制台）', priority: 1 }],
  ['.exe', { kind: 'app', labelPrefix: '直接运行程序', description: '直接启动可执行程序（.exe）', priority: 1 }],
  ['.pptx', { kind: 'ppt', labelPrefix: '直接打开 PPT', description: '调用系统演示软件直接打开 PPT（免控制台）', priority: 1 }],
  ['.ppt', { kind: 'ppt', labelPrefix: '直接打开 PPT', description: '调用系统演示软件直接打开 PPT（免控制台）', priority: 1 }],
  ['.msi', { kind: 'installer', labelPrefix: '直接打开安装包', description: '直接启动 Windows 安装包（.msi）', priority: 2 }],
  ['.apk', { kind: 'installer', labelPrefix: '打开安装包', description: '打开 Android 安装包（.apk）', priority: 2 }],
  ['.docx', { kind: 'doc', labelPrefix: '直接打开文档', description: '直接打开 Word 文档（免控制台）', priority: 2 }],
  ['.doc', { kind: 'doc', labelPrefix: '直接打开文档', description: '直接打开 Word 文档（免控制台）', priority: 2 }],
  ['.xlsx', { kind: 'sheet', labelPrefix: '直接打开表格', description: '直接打开 Excel 表格（免控制台）', priority: 2 }],
  ['.xls', { kind: 'sheet', labelPrefix: '直接打开表格', description: '直接打开 Excel 表格（免控制台）', priority: 2 }],
  ['.pdf', { kind: 'pdf', labelPrefix: '直接打开 PDF', description: '直接打开 PDF 文档（免控制台）', priority: 2 }]
]);

const DIRECT_SUBDIRS = ['output', 'out', 'dist', 'release', 'releases', 'docs', 'slides', 'deliverables', 'exports', 'public'];
const LAUNCHER_SCRIPT_NAMES = new Set([
  '启动项目.bat',
  '一键启动.bat',
  'start.bat',
  'run.bat',
  'launch.bat',
  'start.cmd',
  'start.ps1',
  'start.sh'
]);
const WEB_SERVER_MARKERS = /(flask|fastapi|uvicorn|streamlit|http\.server|django|gradio|dash|tornado|aiohttp|http\.createServer|express|koa|fastify|hono|\.listen\s*\()/i;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.gradle',
  'build',
  '.idea',
  '__pycache__',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.vercel',
  '.cache'
]);
const CLI_SNAPSHOT_IGNORED_DIRS = new Set([
  ...IGNORED_DIRS,
  '.dsh',
  'dist',
  'out'
]);
const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp']);
const TEXT_CODE_EXTS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.toml', '.ini', '.env',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.css', '.scss', '.less', '.sql',
  '.sh', '.bash', '.bat', '.cmd', '.ps1', '.java', '.go', '.rs', '.c', '.cpp', '.h', '.hpp',
  '.vue', '.svelte', '.conf', '.gitignore'
]);
const BINARY_FILE_EXTS = new Set([
  '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm',
  '.db', '.db-wal', '.db-shm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.tar', '.gz', '.7z', '.rar', '.wasm', '.exe', '.dll',
  '.so', '.dylib', '.bin', '.class', '.jar', '.pyc',
  '.ttf', '.otf', '.woff', '.woff2',
  '.mp3', '.mp4', '.wav', '.avi', '.mov'
]);

/**
 * Returns true if the path extension or sampled bytes indicate a binary file.
 */
function isBinaryFile(relPath = '', buf = null) {
  const clean = String(relPath || '');
  const ext = path.extname(clean).toLowerCase();
  if (BINARY_FILE_EXTS.has(ext) || /\.(sqlite|sqlite3|db)-(?:wal|shm|journal)$/i.test(clean)) {
    return true;
  }
  if (Buffer.isBuffer(buf) && buf.length > 0) {
    const sampleLen = Math.min(buf.length, 8192);
    let ctrlCount = 0;
    for (let i = 0; i < sampleLen; i += 1) {
      const b = buf[i];
      if (b === 0) return true;
      if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) {
        ctrlCount += 1;
      }
    }
    if (ctrlCount / sampleLen > 0.1) return true;
  }
  return false;
}

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(Number(dec)); } catch { return ''; }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function readZipEntryBuffer(zipBuf, entryName) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 DOCX/ZIP 文件');
  }
  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('DOCX 缺少 ZIP 目录尾标识');
  }
  const cdCount = zipBuf.readUInt16LE(eocdOffset + 10);
  let ptr = zipBuf.readUInt32LE(eocdOffset + 16);
  const targetLower = entryName.toLowerCase();

  for (let idx = 0; idx < cdCount && ptr + 46 <= zipBuf.length; idx += 1) {
    if (zipBuf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compMethod = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    const name = zipBuf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8').toLowerCase();
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name !== targetLower) continue;
    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('DOCX 本地文件头损坏');
    }
    const lfNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const compressed = zipBuf.slice(dataStart, dataStart + compSize);
    if (compMethod === 0) return compressed;
    if (compMethod === 8) return zlib.inflateRawSync(compressed);
    throw new Error(`不支持的 DOCX ZIP 压缩方式 (${compMethod})`);
  }
  throw new Error(`DOCX 内未找到 ${entryName}`);
}

function extractParagraphText(pXml) {
  const normalized = String(pXml || '')
    .replace(/<w:tab\b[^>]*\/?>/gi, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/?>/gi, '\n');
  const runs = [...normalized.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi)];
  return decodeXmlEntities(runs.map((m) => m[1]).join(''));
}

function detectDocxHeadingLevel(pXml) {
  const m = String(pXml || '').match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
  if (!m) return 0;
  const val = m[1].trim();
  if (/^title$/i.test(val)) return 1;
  if (/^subtitle$/i.test(val)) return 2;
  const numMatch = val.match(/(?:heading|标题|h)\s*([1-6])/i);
  if (numMatch) return Math.min(4, Math.max(1, Number(numMatch[1])));
  return 0;
}

export function extractDocxPreview(fileBuffer) {
  const docXmlBuf = readZipEntryBuffer(fileBuffer, 'word/document.xml');
  const xml = docXmlBuf.toString('utf8');
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  const blocks = [];
  const plainLines = [];
  const tokenRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi;
  let match;
  while ((match = tokenRe.exec(bodyXml)) !== null) {
    const chunk = match[0];
    if (chunk.startsWith('<w:tbl')) {
      const rows = [];
      for (const trMatch of chunk.matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/gi)) {
        const cells = [];
        for (const tcMatch of trMatch[0].matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/gi)) {
          const pTexts = [...tcMatch[0].matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)]
            .map((pm) => extractParagraphText(pm[0]).trim())
            .filter(Boolean);
          cells.push(pTexts.join('\n'));
        }
        if (cells.length > 0) {
          rows.push(cells);
          plainLines.push(cells.join(' | '));
        }
      }
      if (rows.length > 0) {
        blocks.push({ type: 'table', rows });
      }
    } else {
      const text = extractParagraphText(chunk).trim();
      if (!text) continue;
      const level = detectDocxHeadingLevel(chunk);
      if (level > 0) {
        blocks.push({ type: 'heading', level, text });
      } else {
        blocks.push({ type: 'paragraph', text });
      }
      plainLines.push(text);
    }
  }

  return {
    blocks,
    plainText: plainLines.join('\n\n')
  };
}

function stripRtfToText(rawRtf = '') {
  return String(rawRtf)
    .replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gi, '')
    .replace(/\\par[d]?\b/gi, '\n')
    .replace(/\\line\b/gi, '\n')
    .replace(/\\tab\b/gi, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, n) => {
      const code = Number(n);
      return code >= 0 ? String.fromCharCode(code) : String.fromCharCode(code + 65536);
    })
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function computeLineDiff(beforeText, afterText, relPath) {
  const beforeLines = beforeText === null ? [] : beforeText.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterText === null ? [] : afterText.replace(/\r\n/g, '\n').split('\n');
  const hunks = [`--- a/${relPath}`, `+++ b/${relPath}`];
  let added = 0;
  let removed = 0;

  const m = beforeLines.length;
  const n = afterLines.length;
  if (m * n > 400_000) {
    const maxLen = Math.max(m, n);
    for (let i = 0; i < maxLen; i += 1) {
      const b = beforeLines[i];
      const a = afterLines[i];
      if (b === a) {
        hunks.push(` ${a ?? ''}`);
      } else {
        if (b !== undefined) {
          hunks.push(`-${b}`);
          removed += 1;
        }
        if (a !== undefined) {
          hunks.push(`+${a}`);
          added += 1;
        }
      }
    }
  } else {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      for (let j = n - 1; j >= 0; j -= 1) {
        if (beforeLines[i] === afterLines[j]) {
          row[j] = nextRow[j + 1] + 1;
        } else {
          row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (beforeLines[i] === afterLines[j]) {
        hunks.push(` ${beforeLines[i]}`);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        hunks.push(`-${beforeLines[i]}`);
        removed += 1;
        i += 1;
      } else {
        hunks.push(`+${afterLines[j]}`);
        added += 1;
        j += 1;
      }
    }
    while (i < m) {
      hunks.push(`-${beforeLines[i]}`);
      removed += 1;
      i += 1;
    }
    while (j < n) {
      hunks.push(`+${afterLines[j]}`);
      added += 1;
      j += 1;
    }
  }

  return {
    relPath,
    added,
    removed,
    hasChanges: added > 0 || removed > 0,
    unifiedDiff: hunks.join('\n')
  };
}

function isWithinDir(rootDir, targetPath) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const root = norm(rootDir);
  const target = norm(targetPath);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  return target === root || target.startsWith(rootWithSep);
}

function resolveDeepestExistingRealpath(targetPath) {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fs.existsSync(current) ? fs.realpathSync(current) : current;
}

export class WorkspaceService {
  constructor(rootDir, { registerExitHandler = true, createIfMissing = true, ignoredAbsDirs = [], getTerminalShell = null } = {}) {
    this.ignoredAbsDirs = (ignoredAbsDirs || []).filter(Boolean).map((d) => path.resolve(d));
    this.getTerminalShell = typeof getTerminalShell === 'function' ? getTerminalShell : () => 'powershell';
    this.setRoot(rootDir, { createIfMissing });
    this.baselines = new Map();
    this.modifiedMeta = new Map();
    this.runningServers = new Map();
    if (registerExitHandler) process.once('exit', () => {
      try {
        this.stopAllLaunchedServers();
      } catch {}
    });
  }

  #isInternalRuntimeFile(fullPath, relPath = '') {
    const cleanRel = String(relPath || '').replace(/\\/g, '/');
    if (cleanRel) {
      if (/^(?:.*\/)?pc-ide\/data(?:\/|$)/i.test(cleanRel)) return true;
      if (/\.(sqlite|sqlite3|db)(?:-(?:wal|shm|journal))?$/i.test(cleanRel)) return true;
    }
    if (fullPath && this.ignoredAbsDirs?.length > 0) {
      const resolvedFull = path.resolve(fullPath);
      for (const dir of this.ignoredAbsDirs) {
        if (isWithinDir(dir, resolvedFull)) return true;
      }
    }
    return false;
  }

  stopAllLaunchedServers() {
    if (!this.runningServers || this.runningServers.size === 0) return;
    for (const [key, entry] of this.runningServers.entries()) {
      const child = entry?.child;
      if (child && child.exitCode === null && !child.killed && child.pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true
            }).unref();
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
      }
      this.runningServers.delete(key);
    }
  }

  setRoot(rootDir, { createIfMissing = true } = {}) {
    if (!rootDir || typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new Error('工作区路径不能为空');
    }
    const resolved = path.resolve(rootDir.trim());
    if (!createIfMissing && !fs.existsSync(resolved)) {
      throw new Error(`文件夹不存在: ${resolved}`);
    }
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      throw new Error(`目标路径不是文件夹: ${resolved}`);
    }
    if (createIfMissing) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    this.rootDir = resolved;
    this.baselines?.clear();
    this.modifiedMeta?.clear();
    return this.rootDir;
  }

  /**
   * Return a lightweight workspace view bound to one session directory.
   * The dispatcher historically switched one mutable WorkspaceService root,
   * which allowed concurrent sessions to observe each other's cwd. A scoped
   * view keeps the same safety and helper methods while isolating root,
   * snapshots, changed-file metadata and launched processes per session.
   */
  createScoped(rootDir, { createIfMissing = false } = {}) {
    return new WorkspaceService(rootDir, { registerExitHandler: false, createIfMissing });
  }

  listLocalDirectories(targetDir = null) {
    const drives =
      process.platform === 'win32'
        ? Array.from({ length: 26 }, (_, idx) => `${String.fromCharCode(65 + idx)}:\\`).filter((d) => {
            try {
              return fs.existsSync(d);
            } catch {
              return false;
            }
          })
        : ['/'];

    let candidate = String(targetDir || '').trim() || this.rootDir || os.homedir() || drives[0] || process.cwd();
    candidate = path.resolve(candidate);
    while (candidate && (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory())) {
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
      candidate = path.resolve(this.rootDir && fs.existsSync(this.rootDir) ? this.rootDir : os.homedir() || drives[0] || process.cwd());
    }

    const parent = path.dirname(candidate);
    const parentDir = parent && parent !== candidate ? parent : null;

    const SKIP_SYSTEM_DIRS = new Set(['$recycle.bin', 'system volume information']);
    const dirs = [];
    let readError = '';
    try {
      const entries = fs.readdirSync(candidate, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry || !entry.name) continue;
        if (SKIP_SYSTEM_DIRS.has(entry.name.toLowerCase())) continue;
        let isDir = false;
        try {
          if (entry.isDirectory()) {
            isDir = true;
          } else if (entry.isSymbolicLink()) {
            isDir = fs.statSync(path.join(candidate, entry.name)).isDirectory();
          }
        } catch {
          isDir = false;
        }
        if (isDir) {
          dirs.push({
            name: entry.name,
            path: path.join(candidate, entry.name)
          });
        }
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
    } catch (err) {
      readError = err?.message || '无法读取该目录内容';
    }

    const breadcrumbs = [];
    const parsed = path.parse(candidate);
    const rootPart = parsed.root;
    if (rootPart) {
      breadcrumbs.push({ label: rootPart.replace(/[\\/]+$/, '') || rootPart, path: rootPart });
      const rel = candidate.slice(rootPart.length).split(/[/\\]+/).filter(Boolean);
      let acc = rootPart;
      for (const seg of rel) {
        acc = path.join(acc, seg);
        breadcrumbs.push({ label: seg, path: acc });
      }
    }

    return {
      currentDir: candidate,
      parentDir,
      drives,
      breadcrumbs,
      dirs,
      readError
    };
  }

  createLocalSubdir(parentDir, folderName) {
    const rawParent = String(parentDir || '').trim() || this.rootDir;
    if (!rawParent) throw new Error('父目录不能为空');
    const resolvedParent = path.resolve(rawParent);
    if (!fs.existsSync(resolvedParent) || !fs.statSync(resolvedParent).isDirectory()) {
      throw new Error(`父目录不存在: ${resolvedParent}`);
    }
    const cleanName = String(folderName || '').trim();
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(cleanName)) {
      throw new Error('文件夹名称不合法，请勿包含 \\ / : * ? " < > | 等字符');
    }
    const target = path.join(resolvedParent, cleanName);
    fs.mkdirSync(target, { recursive: true });
    return {
      path: target,
      name: cleanName
    };
  }

  pickFolderDialog(initialDir = null) {
    if (process.platform !== 'win32') {
      return Promise.resolve({ cancelled: true, unsupported: true, rootDir: null });
    }
    const outFile = path.join(
      os.tmpdir(),
      `dsh-folder-pick-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.txt`
    );
    const psExe = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const psBin = fs.existsSync(psExe) ? psExe : 'powershell.exe';
    const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.TopMost = $true
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择本地工作区文件夹'
$dlg.ShowNewFolderButton = $true
if ($env:DSH_INIT_DIR -and (Test-Path -LiteralPath $env:DSH_INIT_DIR)) {
  $dlg.SelectedPath = $env:DSH_INIT_DIR
}
$owner.Show()
$owner.Activate()
try {
  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
    [System.IO.File]::WriteAllText($env:DSH_PICK_OUT, $dlg.SelectedPath, [System.Text.UTF8Encoding]::new($false))
  }
} finally {
  $dlg.Dispose()
  $owner.Dispose()
}
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

    return new Promise((resolve, reject) => {
      execFile(
        psBin,
        ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          windowsHide: true,
          env: {
            ...process.env,
            DSH_INIT_DIR: String(initialDir || this.rootDir || '').trim(),
            DSH_PICK_OUT: outFile
          },
          timeout: 120_000,
          maxBuffer: 256 * 1024
        },
        (err, _stdout, stderr) => {
          let selected = '';
          try {
            if (fs.existsSync(outFile)) {
              selected = fs.readFileSync(outFile, 'utf8').trim();
            }
          } catch {
            // ignore read error
          } finally {
            try {
              fs.rmSync(outFile, { force: true });
            } catch {}
          }
          if (err) {
            reject(new Error(String(stderr || '').replace(/#< CLIXML[\s\S]*$/m, '').trim() || err.message));
            return;
          }
          resolve({ cancelled: !selected, rootDir: selected || null });
        }
      );
    });
  }

  getRoot() {
    return this.rootDir;
  }

  resolveSafePath(relPath) {
    if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) {
      throw new Error('Relative path is required');
    }
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.startsWith('//')) {
      throw new Error(`Path escape blocked: ${relPath}`);
    }
    const target = path.resolve(this.rootDir, cleanRel);
    if (!isWithinDir(this.rootDir, target)) {
      throw new Error(`Path escape blocked: ${relPath}`);
    }
    const realRoot = fs.existsSync(this.rootDir) ? fs.realpathSync(this.rootDir) : path.resolve(this.rootDir);
    const realAncestor = resolveDeepestExistingRealpath(target);
    if (!isWithinDir(realRoot, realAncestor)) {
      throw new Error(`Symlink escape blocked: ${relPath}`);
    }
    const canonicalRel = path.relative(this.rootDir, target).replace(/\\/g, '/');
    return { target, relPath: canonicalRel };
  }

  getTree(maxDepth = 4) {
    const realRoot = fs.existsSync(this.rootDir) ? fs.realpathSync(this.rootDir) : path.resolve(this.rootDir);
    const walk = (dir, relBase, depth) => {
      if (depth > maxDepth) return [];
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return [];
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const result = [];
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          try {
            if (!isWithinDir(realRoot, fs.realpathSync(full))) continue;
          } catch {
            continue;
          }
        }
        if (entry.isDirectory()) {
          result.push({
            name: entry.name,
            path: rel,
            type: 'dir',
            children: walk(full, rel, depth + 1)
          });
        } else {
          let stat;
          try {
            stat = fs.statSync(full);
            if (!stat.isFile()) continue;
          } catch {
            continue;
          }
          const meta = this.modifiedMeta.get(rel);
          result.push({
            name: entry.name,
            path: rel,
            type: 'file',
            ext: path.extname(entry.name).toLowerCase(),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            modifiedBy: meta?.pluginId || null,
            changeKind: meta?.action || null
          });
        }
      }
      return result;
    };
    return {
      rootDir: this.rootDir,
      tree: walk(this.rootDir, '', 0)
    };
  }

  readFile(relPath) {
    const { target, relPath: cleanRel } = this.resolveSafePath(relPath);
    if (!cleanRel || cleanRel === '.') {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`File not found: ${cleanRel}`);
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${cleanRel}`);
    }
    const rawBuf = fs.readFileSync(target);
    if (isBinaryFile(cleanRel, rawBuf)) {
      return {
        path: cleanRel,
        content: '',
        isBinary: true,
        size: rawBuf.length,
        message: '该文件为二进制文件，不支持以 UTF-8 文本方式预览或编辑。'
      };
    }
    const content = rawBuf.toString('utf8');
    if (!this.baselines.has(cleanRel)) {
      this.baselines.set(cleanRel, content);
    }
    return {
      path: cleanRel,
      content,
      isBinary: false,
      size: rawBuf.length
    };
  }

  writeFile(relPath, content, actor = 'ide') {
    const { target, relPath: cleanRel } = this.resolveSafePath(relPath);
    if (!cleanRel || cleanRel === '.') {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    const existed = fs.existsSync(target);
    if (existed && !fs.statSync(target).isFile()) {
      throw new Error(`Cannot overwrite directory: ${cleanRel}`);
    }
    if (!this.baselines.has(cleanRel)) {
      this.baselines.set(cleanRel, existed ? fs.readFileSync(target, 'utf8') : null);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    const action = existed ? 'modified' : 'created';
    this.modifiedMeta.set(cleanRel, { pluginId: actor, action, updatedAt: Date.now() });
    return {
      path: cleanRel,
      action,
      bytes: Buffer.byteLength(content, 'utf8')
    };
  }

  getDiff(relPath) {
    const { target, relPath: cleanRel } = this.resolveSafePath(relPath);
    if (!cleanRel || cleanRel === '.') {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    const hasFile = fs.existsSync(target) && fs.statSync(target).isFile();
    let current = null;
    if (hasFile) {
      const rawBuf = fs.readFileSync(target);
      if (isBinaryFile(cleanRel, rawBuf)) {
        return {
          path: cleanRel,
          isBinary: true,
          hasChanges: false,
          added: 0,
          removed: 0,
          unifiedDiff: '',
          baselineContent: '',
          currentContent: '',
          modifiedBy: this.modifiedMeta.get(cleanRel)?.pluginId || null,
          message: '二进制文件不支持文本 Diff 对比。'
        };
      }
      current = rawBuf.toString('utf8');
    }
    const baseline = this.baselines.has(cleanRel) ? this.baselines.get(cleanRel) : current;
    return {
      ...computeLineDiff(baseline, current, cleanRel),
      isBinary: false,
      baselineContent: baseline ?? '',
      currentContent: current ?? '',
      modifiedBy: this.modifiedMeta.get(cleanRel)?.pluginId || null
    };
  }

  searchText(query, { maxResults = 40, caseSensitive = false } = {}) {
    const q = String(query ?? '');
    if (!q.trim()) {
      throw new Error('searchText requires a non-empty query');
    }
    const limit = Math.max(1, Math.min(200, Number(maxResults) || 40));
    const needle = caseSensitive ? q : q.toLowerCase();
    const realRoot = fs.existsSync(this.rootDir) ? fs.realpathSync(this.rootDir) : path.resolve(this.rootDir);
    const matches = [];
    let totalMatches = 0;

    const walkSearch = (dir, relBase) => {
      if (matches.length >= limit) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (matches.length >= limit) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          try {
            if (!isWithinDir(realRoot, fs.realpathSync(full))) continue;
          } catch {
            continue;
          }
        }
        if (entry.isDirectory()) {
          walkSearch(full, rel);
          continue;
        }
        let stat;
        try {
          stat = fs.statSync(full);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
        } catch {
          continue;
        }
        let buf;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (isBinaryFile(rel, buf)) continue; // skip binary files
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const lineText = lines[i];
          const hay = caseSensitive ? lineText : lineText.toLowerCase();
          if (hay.includes(needle)) {
            totalMatches += 1;
            if (matches.length < limit) {
              matches.push({
                path: rel,
                line: i + 1,
                text: lineText.slice(0, 240)
              });
            }
          }
        }
      }
    };

    walkSearch(this.rootDir, '');
    return {
      query: q,
      totalMatches,
      truncated: totalMatches > matches.length,
      matches
    };
  }

  patchFile(relPath, oldText, newText, actor = 'ide', { replaceAll = false } = {}) {
    const { target, relPath: cleanRel } = this.resolveSafePath(relPath);
    if (!cleanRel || cleanRel === '.') {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    if (!oldText || typeof oldText !== 'string') {
      throw new Error('patchFile requires a non-empty oldText');
    }
    if (typeof newText !== 'string') {
      throw new Error('patchFile requires string newText');
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw new Error(`File not found: ${cleanRel}`);
    }
    const current = fs.readFileSync(target, 'utf8');
    let count = 0;
    let searchIdx = 0;
    while (true) {
      const idx = current.indexOf(oldText, searchIdx);
      if (idx < 0) break;
      count += 1;
      searchIdx = idx + oldText.length;
    }
    if (count === 0) {
      throw new Error(`oldText not found in ${cleanRel}`);
    }
    if (count > 1 && !replaceAll) {
      throw new Error(`oldText matched ${count} times in ${cleanRel}; provide more context or set replaceAll=true`);
    }
    if (!this.baselines.has(cleanRel)) {
      this.baselines.set(cleanRel, current);
    }
    const nextContent = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, newText);
    fs.writeFileSync(target, nextContent, 'utf8');
    this.modifiedMeta.set(cleanRel, { pluginId: actor, action: 'modified', updatedAt: Date.now() });
    const diff = computeLineDiff(current, nextContent, cleanRel);
    return {
      path: cleanRel,
      action: 'modified',
      bytes: Buffer.byteLength(nextContent, 'utf8'),
      replacements: replaceAll ? count : 1,
      diff
    };
  }

  recordExternalChange(rawPath, { pluginId = 'codex', action = 'modified' } = {}) {
    if (!rawPath || typeof rawPath !== 'string' || !this.rootDir) return null;
    const rawTrimmed = rawPath.trim();
    if (!rawTrimmed) return null;

    let candidate = rawTrimmed;
    if (path.isAbsolute(rawTrimmed)) {
      if (!isWithinDir(this.rootDir, rawTrimmed)) return null;
      candidate = path.relative(this.rootDir, rawTrimmed);
    }
    const cleanCandidate = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanCandidate || cleanCandidate === '.' || cleanCandidate.startsWith('..')) return null;

    const segments = cleanCandidate.split('/').filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => CLI_SNAPSHOT_IGNORED_DIRS.has(seg))) {
      return null;
    }

    let safe;
    try {
      safe = this.resolveSafePath(cleanCandidate);
    } catch {
      return null;
    }
    const { target, relPath: cleanRel } = safe;
    if (!cleanRel || cleanRel === '.') return null;
    if (this.#isInternalRuntimeFile(target, cleanRel)) return null;
    try {
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    } catch {
      return null;
    }

    if (!this.baselines.has(cleanRel)) {
      this.baselines.set(cleanRel, null);
    }
    const finalAction = action || 'modified';
    this.modifiedMeta.set(cleanRel, {
      pluginId: pluginId || 'codex',
      action: finalAction,
      updatedAt: Date.now()
    });
    return { path: cleanRel, action: finalAction, pluginId: pluginId || 'codex' };
  }

  captureFileSnapshot({ maxDepth = 6, maxFiles = 2000 } = {}) {
    const snap = new Map();
    if (!this.rootDir || !fs.existsSync(this.rootDir)) return snap;
    const realRoot = fs.realpathSync(this.rootDir);

    const walk = (dir, relBase, depth) => {
      if (depth > maxDepth || snap.size >= maxFiles) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (snap.size >= maxFiles) break;
        if (CLI_SNAPSHOT_IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (this.#isInternalRuntimeFile(full, rel)) continue;
        if (entry.isSymbolicLink()) {
          try {
            if (!isWithinDir(realRoot, fs.realpathSync(full))) continue;
          } catch {
            continue;
          }
        }
        if (entry.isDirectory()) {
          walk(full, rel, depth + 1);
        } else {
          try {
            const st = fs.statSync(full);
            if (!st.isFile()) continue;
            snap.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
          } catch {
            // ignore transient file
          }
        }
      }
    };

    walk(this.rootDir, '', 0);
    return snap;
  }

  detectExternalChanges(beforeSnapshot, { pluginId = 'codex' } = {}) {
    const prev = beforeSnapshot instanceof Map ? beforeSnapshot : new Map();
    const afterSnapshot = this.captureFileSnapshot();
    const changes = [];
    for (const [rel, meta] of afterSnapshot.entries()) {
      const old = prev.get(rel);
      const isNew = !old;
      const isModified = old && (old.size !== meta.size || old.mtimeMs !== meta.mtimeMs);
      if (!isNew && !isModified) continue;
      const rec = this.recordExternalChange(rel, {
        pluginId,
        action: isNew ? 'created' : 'modified'
      });
      if (rec) changes.push(rec);
    }
    return { changes, snapshot: afterSnapshot };
  }

  listChangedFiles() {
    const out = [];
    for (const [relPath, meta] of this.modifiedMeta.entries()) {
      try {
        const diffInfo = this.getDiff(relPath);
        out.push({
          path: relPath,
          action: meta.action || 'modified',
          pluginId: meta.pluginId || null,
          updatedAt: meta.updatedAt || null,
          added: diffInfo.added,
          removed: diffInfo.removed,
          hasChanges: diffInfo.hasChanges,
          unifiedDiff: diffInfo.unifiedDiff
        });
      } catch {
        // ignore removed/unreadable file
      }
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out;
  }

  runSafeCommand(command, { timeoutMs = 15_000, signal = null, terminalShell = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const blockedPattern = /(rm\s+-rf\s+\/|format\s+[a-z]:|shutdown\s+|del\s+\/s\s+\/q\s+[a-z]:\\)/i;
      if (blockedPattern.test(command)) {
        resolve({
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: 'Command blocked by workspace safety policy'
        });
        return;
      }
      const spec = buildShellSpawnSpec(terminalShell || this.getTerminalShell(), command, {
        cwd: this.rootDir,
        env: process.env
      });
      const MAX_BYTES = 512 * 1024;
      let timer;
      let finished = false;
      let stopping = null;
      const outChunks = [];
      const errChunks = [];
      let outBytes = 0;
      let errBytes = 0;
      const child = spawn(spec.file, spec.args, {
        cwd: this.rootDir,
        env: { ...process.env, ...spec.envPatch },
        windowsHide: true
      });
      child.stdout?.on('data', (chunk) => {
        if (outBytes >= MAX_BYTES) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = buf.subarray(0, MAX_BYTES - outBytes);
        outChunks.push(take);
        outBytes += take.length;
      });
      child.stderr?.on('data', (chunk) => {
        if (errBytes >= MAX_BYTES) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = buf.subarray(0, MAX_BYTES - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      });
      const finalize = (code, errObj = null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (stopping === 'cancelled') {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const stdout = decodeShellOutput(Buffer.concat(outChunks));
        const stderr = errObj && errChunks.length === 0
          ? String(errObj.message || errObj)
          : decodeShellOutput(Buffer.concat(errChunks));
        const exitCode = stopping ? -1 : typeof code === 'number' ? code : errObj ? 1 : 0;
        resolve({
          ok: !errObj && exitCode === 0 && !stopping,
          exitCode,
          terminationReason: stopping || (exitCode === 0 && !errObj ? 'completed' : 'nonzero_exit'),
          shell: spec.resolvedShellId,
          stdout: stdout.slice(0, 8000),
          stderr: stderr.slice(0, 4000)
        });
      };
      child.on('error', (err) => finalize(1, err));
      child.on('close', (code) => finalize(code, code === 0 ? null : new Error(`exit ${code}`)));
      const stop = (reason) => {
        if (finished || stopping) return;
        stopping = reason;
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
          killer.on('error', () => {
            try { child.kill(); } catch {}
          });
        } else {
          try { child.kill('SIGTERM'); } catch {}
        }
      };
      const onAbort = () => stop('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      timer = setTimeout(() => stop('timeout'), Math.max(1, timeoutMs));
    });
  }

  previewFile(relPath) {
    const { target, relPath: cleanRel } = this.resolveSafePath(relPath);
    if (!cleanRel || cleanRel === '.') {
      throw new Error(`Invalid file path: ${relPath}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`File not found: ${cleanRel}`);
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${cleanRel}`);
    }

    const ext = path.extname(cleanRel).toLowerCase();
    const dirNamePosix = path.posix.dirname(cleanRel);
    const relDir = dirNamePosix === '.' ? '' : dirNamePosix;
    const encodedSitePath = cleanRel
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const base = {
      path: cleanRel,
      name: path.posix.basename(cleanRel),
      ext,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      dirPath: path.dirname(target),
      relDir,
      rawUrl: `/api/workspace/raw?path=${encodeURIComponent(cleanRel)}`,
      siteUrl: `/api/workspace/site/${encodedSitePath}`,
      truncated: false
    };

    if (ext === '.pdf') {
      return { ...base, kind: 'pdf' };
    }
    if (IMAGE_EXTS.has(ext)) {
      return { ...base, kind: 'image' };
    }
    if (ext === '.doc') {
      return {
        ...base,
        kind: 'word_legacy',
        message: '旧版 .doc 二进制格式暂不支持浏览器内直出渲染，请点击「↗ 外部打开」在 Word/WPS 中查看，或转为 .docx 后预览。'
      };
    }
    if (ext === '.docx') {
      try {
        const buf = fs.readFileSync(target);
        const extracted = extractDocxPreview(buf);
        return {
          ...base,
          kind: 'docx',
          blocks: extracted.blocks,
          content: extracted.plainText
        };
      } catch (err) {
        return {
          ...base,
          kind: 'word_legacy',
          message: `DOCX 解析失败（${err?.message || '可能是加密或非标准格式'}），请点击「↗ 外部打开」查看原文件。`
        };
      }
    }

    const rawBuf = fs.readFileSync(target);
    const isTooLarge = rawBuf.length > MAX_PREVIEW_TEXT_BYTES;
    const sliceBuf = isTooLarge ? rawBuf.subarray(0, MAX_PREVIEW_TEXT_BYTES) : rawBuf;

    if (ext === '.rtf') {
      const rtfText = stripRtfToText(sliceBuf.toString('utf8'));
      return { ...base, kind: 'word_text', content: rtfText, truncated: isTooLarge };
    }
    if (ext === '.md' || ext === '.markdown') {
      return { ...base, kind: 'markdown', content: sliceBuf.toString('utf8'), truncated: isTooLarge };
    }
    if (ext === '.html' || ext === '.htm') {
      return { ...base, kind: 'html', content: sliceBuf.toString('utf8'), truncated: isTooLarge };
    }

    const hasNullByte = sliceBuf.includes(0);
    if (!hasNullByte && (TEXT_CODE_EXTS.has(ext) || !ext || sliceBuf.length <= MAX_PREVIEW_TEXT_BYTES)) {
      return { ...base, kind: 'text', content: sliceBuf.toString('utf8'), truncated: isTooLarge };
    }
    return { ...base, kind: 'binary' };
  }

  #openWindowsExplorer(target, { isFile = false } = {}) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return null;
    const psScript = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$target = $env:IDE_EXPLORER_TARGET",
      "if (-not $target) { exit 0 }",
      "$isFile = $env:IDE_EXPLORER_IS_FILE -eq '1'",
      "Add-Type -TypeDefinition @'",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class IdeExplorerShell {",
      "  [DllImport(\"shell32.dll\", CharSet = CharSet.Unicode)] public static extern IntPtr ILCreateFromPathW(string pszPath);",
      "  [DllImport(\"shell32.dll\")] public static extern void ILFree(IntPtr pidl);",
      "  [DllImport(\"shell32.dll\")] public static extern int SHOpenFolderAndSelectItems(IntPtr pidlFolder, uint cidl, IntPtr apidl, uint dwFlags);",
      "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
      "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
      "}",
      "'@",
      "$focusFolder = {",
      "  param([string]$dirPath)",
      "  $normDir = $dirPath.TrimEnd('\\', '/')",
      "  $shell = New-Object -ComObject Shell.Application",
      "  foreach ($w in @($shell.Windows())) {",
      "    try {",
      "      $loc = ''",
      "      if ($w.LocationURL) { try { $loc = ([Uri][string]$w.LocationURL).LocalPath } catch {} }",
      "      if (-not $loc) { try { $loc = [string]$w.Document.Folder.Self.Path } catch {} }",
      "      if ($loc -and $loc.TrimEnd('\\', '/').Equals($normDir, [StringComparison]::OrdinalIgnoreCase)) {",
      "        $w.Visible = $true",
      "        $hwnd = [IntPtr][int64]$w.HWND",
      "        [IdeExplorerShell]::ShowWindow($hwnd, 9) | Out-Null",
      "        [IdeExplorerShell]::SetForegroundWindow($hwnd) | Out-Null",
      "        return $true",
      "      }",
      "    } catch {}",
      "  }",
      "  return $false",
      "}",
      "if ($isFile) {",
      "  $pidl = [IdeExplorerShell]::ILCreateFromPathW($target)",
      "  $hr = -1",
      "  if ($pidl -ne [IntPtr]::Zero) {",
      "    try { $hr = [IdeExplorerShell]::SHOpenFolderAndSelectItems($pidl, 0, [IntPtr]::Zero, 0) } finally { [IdeExplorerShell]::ILFree($pidl) }",
      "  }",
      "  if ($hr -ne 0) {",
      "    Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,\"' + $target + '\"') -WindowStyle Normal | Out-Null",
      "  }",
      "  Start-Sleep -Milliseconds 250",
      "  $parentDir = [System.IO.Path]::GetDirectoryName($target)",
      "  if ($parentDir) { & $focusFolder $parentDir | Out-Null }",
      "} else {",
      "  $shell = New-Object -ComObject Shell.Application",
      "  $shell.Open($target)",
      "  Start-Sleep -Milliseconds 220",
      "  $focused = & $focusFolder $target",
      "  if (-not $focused) {",
      "    Start-Process -FilePath 'explorer.exe' -ArgumentList ('\"' + $target + '\"') -WindowStyle Normal | Out-Null",
      "    Start-Sleep -Milliseconds 250",
      "    & $focusFolder $target | Out-Null",
      "  }",
      "}"
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          IDE_EXPLORER_TARGET: cleanTarget,
          IDE_EXPLORER_IS_FILE: isFile ? '1' : '0'
        }
      }
    );
    child.unref();
    return child;
  }

  revealInFolder(relPath = '') {
    const rawRel = String(relPath || '').trim();
    const { target, relPath: cleanRel } = !rawRel || rawRel === '.'
      ? { target: this.rootDir, relPath: '' }
      : this.resolveSafePath(rawRel);
    if (!fs.existsSync(target)) {
      throw new Error(`路径不存在: ${cleanRel || target}`);
    }
    const stat = fs.statSync(target);
    const isFile = stat.isFile();
    const dirPath = isFile ? path.dirname(target) : target;

    if (process.platform === 'win32') {
      this.#openWindowsExplorer(target, { isFile });
    } else if (process.platform === 'darwin') {
      const args = isFile ? ['-R', target] : [target];
      const child = spawn('open', args, { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [dirPath], { detached: true, stdio: 'ignore' });
      child.unref();
    }

    return {
      ok: true,
      path: cleanRel,
      fullPath: target,
      dirPath
    };
  }

  #findDirectDeliverables(root, touchedFiles = []) {
    if (!root || !fs.existsSync(root)) return [];
    const results = [];
    const seen = new Set();

    const tryAdd = (relPath, sourceRank = 3) => {
      const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean || seen.has(clean)) return;
      const parts = clean.split('/');
      if (parts.some((seg) => IGNORED_DIRS.has(seg))) return;
      const ext = path.extname(clean).toLowerCase();
      const meta = DIRECT_DELIVERABLE_TYPES.get(ext);
      if (!meta) return;
      const full = path.join(root, clean);
      let stat;
      try {
        stat = fs.statSync(full);
        if (!stat.isFile()) return;
      } catch {
        return;
      }
      seen.add(clean);
      const baseName = path.posix.basename(clean);
      const boost = clean === 'index.html' ? -10 : baseName === 'index.html' ? -5 : 0;
      results.push({
        path: clean,
        kind: meta.kind,
        ext,
        label: `${meta.labelPrefix} ${baseName}`,
        description: meta.description,
        priority: meta.priority * 10 + sourceRank + boost,
        mtimeMs: stat.mtimeMs
      });
    };

    if (Array.isArray(touchedFiles)) {
      for (const tf of touchedFiles) {
        tryAdd(tf?.path, 0);
      }
    }
    for (const rel of ['index.html', 'public/index.html', 'dist/index.html', 'out/index.html']) {
      tryAdd(rel, 1);
    }
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isFile()) tryAdd(ent.name, 2);
      }
    } catch {}
    for (const sub of DIRECT_SUBDIRS) {
      const subDir = path.join(root, sub);
      try {
        if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
        for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (ent.isFile()) tryAdd(`${sub}/${ent.name}`, 3);
        }
      } catch {}
    }

    results.sort((a, b) => a.priority - b.priority || b.mtimeMs - a.mtimeMs);
    return results;
  }

  #inspectScriptWebCapability(absPath) {
    try {
      const fd = fs.openSync(absPath, 'r');
      const buf = Buffer.alloc(4096);
      const readBytes = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const snippet = buf.slice(0, readBytes).toString('utf8');
      const isWebApp = WEB_SERVER_MARKERS.test(snippet);
      let framework = '';
      let preferredPort = 3000;
      if (/streamlit/i.test(snippet)) {
        framework = 'streamlit';
        preferredPort = 8501;
      } else if (/uvicorn|fastapi/i.test(snippet)) {
        framework = 'fastapi';
        preferredPort = 8000;
      } else if (/flask/i.test(snippet)) {
        framework = 'flask';
        preferredPort = 5000;
      } else if (/django/i.test(snippet)) {
        framework = 'django';
        preferredPort = 8000;
      } else if (/gradio/i.test(snippet)) {
        framework = 'gradio';
        preferredPort = 7860;
      } else if (/http\.server/i.test(snippet)) {
        framework = 'python-http';
        preferredPort = 8000;
      }
      const portMatch = snippet.match(/(?:port|PORT)\s*[:=]\s*(\d{4,5})/);
      if (portMatch) {
        const parsedPort = Number(portMatch[1]);
        if (parsedPort >= 1024 && parsedPort <= 65535) preferredPort = parsedPort;
      }
      return { isWebApp, framework, preferredPort };
    } catch {
      return { isWebApp: false, framework: '', preferredPort: 3000 };
    }
  }

  #detectRunnableProject(root, specificScriptRel = '') {
    if (!root || !fs.existsSync(root)) return null;
    if (specificScriptRel) {
      const clean = String(specificScriptRel || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const full = path.join(root, clean);
      const ext = path.extname(clean).toLowerCase();
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        if (ext === '.py') {
          const info = this.#inspectScriptWebCapability(full);
          return { type: 'python', entryPath: clean, ...info };
        }
        if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
          const info = this.#inspectScriptWebCapability(full);
          return { type: 'node', entryPath: clean, ...info };
        }
      }
    }

    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
        const scriptName = scripts.dev ? 'dev' : scripts.start ? 'start' : scripts.preview ? 'preview' : '';
        if (scriptName) {
          const scriptBody = String(scripts[scriptName] || '');
          let framework = 'node';
          if (allDeps.next || /\bnext\b/i.test(scriptBody)) framework = 'next';
          else if (allDeps.vite || /\bvite\b/i.test(scriptBody)) framework = 'vite';
          else if (allDeps.astro || /\bastro\b/i.test(scriptBody)) framework = 'astro';
          else if (allDeps.nuxt || /\bnuxt\b/i.test(scriptBody)) framework = 'nuxt';
          else if (allDeps['react-scripts']) framework = 'cra';
          else if (allDeps.express || allDeps.koa || allDeps.fastify || allDeps.hono) framework = 'node-server';

          let preferredPort =
            framework === 'vite' && scriptName === 'preview'
              ? 4173
              : framework === 'vite'
                ? 5173
                : framework === 'astro'
                  ? 4321
                  : 3000;
          const portFlag = scriptBody.match(/(?:--port|-p)\s+(\d{4,5})/);
          if (portFlag) preferredPort = Number(portFlag[1]);

          const hasWebDep = Boolean(
            allDeps.next ||
              allDeps.vite ||
              allDeps.astro ||
              allDeps.nuxt ||
              allDeps['react-scripts'] ||
              allDeps['@vue/cli-service'] ||
              allDeps.svelte ||
              allDeps['@sveltejs/kit'] ||
              allDeps.express ||
              allDeps.koa ||
              allDeps.fastify ||
              allDeps.hono
          );
          const isWebApp = hasWebDep || scriptName === 'dev' || scriptName === 'preview' || /\b(serve|http|server)\b/i.test(scriptBody);
          return {
            type: 'node_pkg',
            entryPath: 'package.json',
            scriptName,
            scriptBody,
            framework,
            preferredPort,
            isWebApp
          };
        }
      } catch {
        // ignore malformed package.json
      }
    }

    const pyEntries = ['manage.py', 'app.py', 'main.py', 'server.py'];
    for (const ent of pyEntries) {
      const full = path.join(root, ent);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const info = this.#inspectScriptWebCapability(full);
        return { type: 'python', entryPath: ent, ...info };
      }
    }
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (ent.isFile() && /\.py$/i.test(ent.name)) {
          const info = this.#inspectScriptWebCapability(path.join(root, ent.name));
          return { type: 'python', entryPath: ent.name, ...info };
        }
      }
    } catch {}

    const nodeEntries = ['server.js', 'index.js', 'app.js', 'main.js', 'index.mjs'];
    for (const ent of nodeEntries) {
      const full = path.join(root, ent);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const info = this.#inspectScriptWebCapability(full);
        return { type: 'node', entryPath: ent, ...info };
      }
    }
    return null;
  }

  async #isPortOpen(port, host = '127.0.0.1') {
    const tryConnect = (h) =>
      new Promise((resolve) => {
        const socket = net.connect({ port, host: h });
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          try { socket.destroy(); } catch {}
          resolve(ok);
        };
        socket.setTimeout(350);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
      });
    if (await tryConnect(host)) return true;
    if (host === '127.0.0.1' || host === 'localhost') {
      return tryConnect('::1');
    }
    return false;
  }

  async #findAvailablePort(preferredPort = 3000) {
    const base = Math.max(1024, Math.min(65000, Number(preferredPort) || 3000));
    const tryBind = (port) =>
      new Promise((resolve) => {
        const srv = net.createServer();
        srv.unref();
        srv.once('error', () => resolve(null));
        srv.listen(port, '127.0.0.1', () => {
          const addr = srv.address();
          const chosen = typeof addr === 'object' && addr ? addr.port : port;
          srv.close(() => resolve(chosen));
        });
      });

    for (let offset = 0; offset < 25; offset += 1) {
      const p = await tryBind(base + offset);
      if (p) return p;
    }
    const fallback = await tryBind(0);
    return fallback || base;
  }

  async #probeHttpReady(targetUrl) {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return false;
    }
    const tryReq = (hostname) =>
      new Promise((resolve) => {
        const req = http.request(
          {
            hostname,
            port: parsed.port || 80,
            path: parsed.pathname || '/',
            method: 'GET',
            timeout: 600
          },
          (res) => {
            res.resume();
            resolve(Number(res.statusCode || 0) > 0);
          }
        );
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.on('error', () => resolve(false));
        req.end();
      });
    const primaryHost = parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname;
    if (await tryReq(primaryHost)) return true;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return tryReq('::1');
    }
    return false;
  }

  #resolveWindowsDefaultBrowser() {
    if (process.platform !== 'win32') return null;
    const now = Date.now();
    if (this._winBrowserCache && now - this._winBrowserCache.ts < 60_000) {
      return this._winBrowserCache.exe;
    }
    let exe = null;
    try {
      const r1 = spawnSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', '/v', 'ProgId'],
        { encoding: 'utf8', windowsHide: true, timeout: 1500 }
      );
      const m1 = String(r1.stdout || '').match(/ProgId\s+REG_SZ\s+([^\r\n]+)/i);
      const progId = m1 ? m1[1].trim() : '';
      if (progId) {
        const r2 = spawnSync(
          'reg.exe',
          ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'],
          { encoding: 'utf8', windowsHide: true, timeout: 1500 }
        );
        const m2 = String(r2.stdout || '').match(/REG_(?:SZ|EXPAND_SZ)\s+([^\r\n]+)/i);
        const cmdLine = m2 ? m2[1].trim() : '';
        const exeMatch = cmdLine.match(/^"([^"]+)"|^(\S+)/);
        const candidate = exeMatch ? (exeMatch[1] || exeMatch[2]) : '';
        if (candidate && fs.existsSync(candidate)) {
          exe = candidate;
        }
      }
    } catch {
      exe = null;
    }
    this._winBrowserCache = { ts: now, exe };
    return exe;
  }

  async #openSystemTarget(target) {
    const raw = String(target || '').trim();
    if (!raw) return { opened: false, error: 'empty target' };
    return new Promise((resolve) => {
      let child;
      let settled = false;
      const finish = (opened, error = '') => {
        if (settled) return;
        settled = true;
        resolve(opened ? { opened: true } : { opened: false, error });
      };
      try {
        let verifyEarlyExit = false;
        if (process.platform === 'win32') {
          if (/^https?:\/\//i.test(raw)) {
            const browserExe = this.#resolveWindowsDefaultBrowser();
            if (browserExe) {
              verifyEarlyExit = true;
              child = spawn(browserExe, [raw], {
                detached: true,
                stdio: 'ignore'
              });
            } else {
              const safeUrl = raw.replace(/&/g, '^&');
              child = spawn('cmd.exe', ['/d', '/c', `start "" "${safeUrl}"`], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                windowsVerbatimArguments: true
              });
            }
          } else {
            child = spawn('explorer.exe', [raw], {
              detached: true,
              stdio: 'ignore',
              windowsHide: false
            });
          }
        } else if (process.platform === 'darwin') {
          child = spawn('open', [raw], { detached: true, stdio: 'ignore' });
        } else {
          child = spawn('xdg-open', [raw], { detached: true, stdio: 'ignore' });
        }
        const waitMs = verifyEarlyExit ? 450 : 120;
        const timer = setTimeout(() => {
          try { child.unref(); } catch {}
          finish(true);
        }, waitMs);
        child.once('error', (err) => {
          clearTimeout(timer);
          finish(false, err?.message || String(err));
        });
        if (verifyEarlyExit) {
          child.once('exit', (code) => {
            clearTimeout(timer);
            if (code === 0) {
              finish(true);
            } else {
              finish(false, `browser exited with code ${code}`);
            }
          });
        } else {
          child.once('spawn', () => {
            clearTimeout(timer);
            try { child.unref(); } catch {}
            finish(true);
          });
        }
      } catch (err) {
        finish(false, err?.message || String(err));
      }
    });
  }

  #runSilentCommand(cmd, args, cwd, { timeoutMs = 90000, env = process.env, useShell = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd,
        env,
        windowsHide: true,
        shell: useShell,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let output = '';
      const append = (chunk) => {
        output = (output + String(chunk || '').replace(ANSI_ESCAPE_RE, '')).slice(-6000);
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true
            }).unref();
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
        reject(new Error(`后台执行超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? 0, output });
      });
    });
  }

  async #launchProjectSilently(root, projectInfo, { openBrowser = true } = {}) {
    const rootKey = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
    const baseEnv = { ...process.env, BROWSER: 'none', CI: process.env.CI || '0' };

    if (projectInfo.isWebApp) {
      const existing = this.runningServers.get(rootKey);
      if (existing?.child && existing.child.exitCode === null && !existing.child.killed) {
        const alive = await this.#isPortOpen(existing.port);
        if (alive) {
          const openRes = openBrowser ? await this.#openSystemTarget(existing.url) : { opened: false };
          return {
            ok: true,
            mode: 'web_server',
            reused: true,
            url: existing.url,
            port: existing.port,
            path: projectInfo.entryPath,
            launched: true,
            osOpened: Boolean(openRes.opened),
            generatedFiles: []
          };
        }
        this.runningServers.delete(rootKey);
      }

      if (projectInfo.type === 'node_pkg' && !fs.existsSync(path.join(root, 'node_modules'))) {
        const installRes = await this.#runSilentCommand(
          'npm',
          ['install'],
          root,
          { timeoutMs: 120000, env: baseEnv, useShell: process.platform === 'win32' }
        );
        if (installRes.exitCode !== 0) {
          const tail = installRes.output.trim().split(/\r?\n/).slice(-5).join(' | ');
          throw new Error(`自动安装依赖失败：${tail || `退出码 ${installRes.exitCode}`}`);
        }
      }

      const port = await this.#findAvailablePort(projectInfo.preferredPort || 3000);
      const env = {
        ...baseEnv,
        PORT: String(port),
        FLASK_RUN_PORT: String(port),
        VITE_PORT: String(port)
      };

      let cmd = process.execPath;
      let args = [];
      let useShell = false;

      if (projectInfo.type === 'node_pkg') {
        cmd = 'npm';
        useShell = process.platform === 'win32';
        args = projectInfo.scriptName === 'start' ? ['start'] : ['run', projectInfo.scriptName];
        if (projectInfo.framework === 'next' && !/--port|-p\b/.test(projectInfo.scriptBody || '')) {
          args.push('--', '-p', String(port));
        } else if (
          ['vite', 'astro', 'nuxt'].includes(projectInfo.framework) &&
          !/--port|-p\b/.test(projectInfo.scriptBody || '')
        ) {
          args.push('--', '--port', String(port));
        }
      } else if (projectInfo.type === 'python') {
        cmd = 'python';
        useShell = false;
        if (projectInfo.framework === 'django' || path.posix.basename(projectInfo.entryPath) === 'manage.py') {
          args = [projectInfo.entryPath, 'runserver', `127.0.0.1:${port}`];
        } else if (projectInfo.framework === 'streamlit') {
          args = ['-m', 'streamlit', 'run', projectInfo.entryPath, '--server.port', String(port), '--server.headless', 'true'];
        } else {
          args = [projectInfo.entryPath];
        }
      } else {
        cmd = process.execPath;
        useShell = false;
        args = [projectInfo.entryPath];
      }

      const beforeMap = new Map(this.#findDirectDeliverables(root).map((d) => [d.path, d.mtimeMs]));
      const child = spawn(cmd, args, {
        cwd: root,
        env,
        windowsHide: true,
        shell: useShell,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let logBuffer = '';
      let detectedPort = port;
      let detectedUrl = `http://127.0.0.1:${port}`;
      let exitedCode = null;
      let spawnErr = null;

      const consumeChunk = (chunk) => {
        const clean = String(chunk || '').replace(ANSI_ESCAPE_RE, '');
        logBuffer = (logBuffer + clean).slice(-5000);
        const urlMatch = clean.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d+)(?:\/[^\s"'<>)]*)?/i);
        if (urlMatch) {
          const parsedPort = Number(urlMatch[1]);
          if (parsedPort >= 1 && parsedPort <= 65535) {
            detectedPort = parsedPort;
            detectedUrl = urlMatch[0]
              .replace('0.0.0.0', '127.0.0.1')
              .replace('[::1]', '127.0.0.1');
          }
        }
      };

      child.stdout?.on('data', consumeChunk);
      child.stderr?.on('data', consumeChunk);
      child.once('error', (err) => {
        spawnErr = err;
      });
      child.once('exit', (code) => {
        exitedCode = code ?? 0;
        const cur = this.runningServers.get(rootKey);
        if (cur?.child === child) this.runningServers.delete(rootKey);
      });

      const deadline = Date.now() + 25000;
      while (Date.now() < deadline) {
        if (spawnErr) throw spawnErr;
        if (exitedCode !== null) {
          if (exitedCode === 0) {
            const after = this.#findDirectDeliverables(root);
            const changed = after.find((d) => !beforeMap.has(d.path) || d.mtimeMs > beforeMap.get(d.path)) || after[0];
            if (changed) {
              const absFile = path.join(root, changed.path);
              const openRes = openBrowser ? await this.#openSystemTarget(absFile) : { opened: false };
              return {
                ok: true,
                mode: 'generated_file',
                kind: changed.kind,
                path: changed.path,
                fullPath: absFile,
                launched: true,
                osOpened: Boolean(openRes.opened),
                generatedFiles: [{ path: changed.path, action: 'created', pluginId: 'ide' }]
              };
            }
          }
          const tail = logBuffer.trim().split(/\r?\n/).slice(-5).join(' | ');
          throw new Error(`后台服务退出（退出码 ${exitedCode}）：${tail || '无详细输出'}`);
        }
        if (await this.#probeHttpReady(detectedUrl)) {
          this.runningServers.set(rootKey, {
            child,
            port: detectedPort,
            url: detectedUrl,
            entryPath: projectInfo.entryPath,
            startedAt: Date.now()
          });
          const openRes = openBrowser ? await this.#openSystemTarget(detectedUrl) : { opened: false };
          return {
            ok: true,
            mode: 'web_server',
            reused: false,
            url: detectedUrl,
            port: detectedPort,
            path: projectInfo.entryPath,
            launched: true,
            osOpened: Boolean(openRes.opened),
            generatedFiles: []
          };
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      if (exitedCode === null && !spawnErr) {
        this.runningServers.set(rootKey, {
          child,
          port: detectedPort,
          url: detectedUrl,
          entryPath: projectInfo.entryPath,
          startedAt: Date.now()
        });
        const openRes = openBrowser ? await this.#openSystemTarget(detectedUrl) : { opened: false };
        return {
          ok: true,
          mode: 'web_server',
          reused: false,
          starting: true,
          url: detectedUrl,
          port: detectedPort,
          path: projectInfo.entryPath,
          launched: true,
          osOpened: Boolean(openRes.opened),
          generatedFiles: []
        };
      }
      throw spawnErr || new Error('后台服务启动失败');
    }

    // Non-web generator/script (e.g. generate_ppt.py or build_doc.js) -> run silently and open generated artifact
    const beforeList = this.#findDirectDeliverables(root);
    const beforeMap = new Map(beforeList.map((d) => [d.path, d.mtimeMs]));

    let cmd = process.execPath;
    let args = [projectInfo.entryPath];
    let useShell = false;
    if (projectInfo.type === 'node_pkg') {
      cmd = 'npm';
      args = projectInfo.scriptName === 'start' ? ['start'] : ['run', projectInfo.scriptName];
      useShell = process.platform === 'win32';
    } else if (projectInfo.type === 'python') {
      cmd = 'python';
      args = [projectInfo.entryPath];
    }

    const res = await this.#runSilentCommand(cmd, args, root, { timeoutMs: 45000, env: baseEnv, useShell });
    if (res.exitCode !== 0) {
      const tail = res.output.trim().split(/\r?\n/).slice(-5).join(' | ');
      throw new Error(`后台脚本执行失败（退出码 ${res.exitCode}）：${tail || '无详细输出'}`);
    }

    const afterList = this.#findDirectDeliverables(root);
    const changed = afterList.find((d) => !beforeMap.has(d.path) || d.mtimeMs > beforeMap.get(d.path)) || afterList[0];
    if (changed) {
      const absFile = path.join(root, changed.path);
      const openRes = openBrowser ? await this.#openSystemTarget(absFile) : { opened: false };
      return {
        ok: true,
        mode: 'generated_file',
        kind: changed.kind,
        path: changed.path,
        fullPath: absFile,
        launched: true,
        osOpened: Boolean(openRes.opened),
        generatedFiles: [{ path: changed.path, action: 'created', pluginId: 'ide' }]
      };
    }

    const urlMatch = res.output.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/[^\s"'<>)]*)?/i);
    if (urlMatch) {
      const openRes = openBrowser ? await this.#openSystemTarget(urlMatch[0]) : { opened: false };
      return {
        ok: true,
        mode: 'web_server',
        url: urlMatch[0],
        path: projectInfo.entryPath,
        launched: true,
        osOpened: Boolean(openRes.opened),
        generatedFiles: []
      };
    }

    return {
      ok: true,
      mode: 'silent_script',
      path: projectInfo.entryPath,
      launched: true,
      outputPreview: res.output.trim().slice(0, 300),
      generatedFiles: []
    };
  }

  ensureDeliverableLaunchers({ pluginId = 'codex', touchedFiles = [], allowAutoGenerate = true } = {}) {
    if (!this.rootDir || !fs.existsSync(this.rootDir)) {
      return { launchTargets: [], generatedFiles: [] };
    }
    const root = this.rootDir;
    const launchTargets = [];
    const seenPaths = new Set();
    const generatedFiles = [];

    const addTarget = (relPath, kind, label, description) => {
      const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean || seenPaths.has(clean)) return;
      const full = path.join(root, clean);
      try {
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return;
      } catch {
        return;
      }
      seenPaths.add(clean);
      launchTargets.push({ path: clean, kind, label, description });
    };

    // 1. Direct deliverable files (HTML, EXE/MSI/APK, PPT/PPTX, Word, Excel, PDF) - zero console required
    const directFiles = this.#findDirectDeliverables(root, touchedFiles);
    for (const df of directFiles) {
      addTarget(df.path, df.kind, df.label, df.description);
    }

    // 2. Genuine runnable web app server (no root index.html) - launched silently in background
    const projectInfo = this.#detectRunnableProject(root);
    const hasRootHtml = directFiles.some((df) => df.path === 'index.html');
    if (projectInfo?.isWebApp && !hasRootHtml) {
      addTarget(
        projectInfo.entryPath,
        'webapp',
        '一键启动并打开网页',
        '后台静默启动服务并直接打开浏览器（免控制台）'
      );
    }

    return { launchTargets, generatedFiles };
  }

  async #openDeliverableTarget(
    root,
    item,
    { siteBaseUrl = '', shouldOsOpenFile = true, mode = 'direct_file', generatedFiles = [] } = {}
  ) {
    const cleanRel = String(item?.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const fullPath = path.join(root, cleanRel);
    const ext = path.extname(cleanRel).toLowerCase();
    const isHtml = item?.kind === 'html' || ext === '.html' || ext === '.htm';
    if (isHtml && siteBaseUrl) {
      const encodedSitePath = cleanRel
        .split('/')
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      const url = `${String(siteBaseUrl).replace(/\/+$/, '')}/api/workspace/site/${encodedSitePath}`;
      const openRes = shouldOsOpenFile ? await this.#openSystemTarget(url) : { opened: false };
      return {
        ok: true,
        mode,
        kind: 'html',
        path: cleanRel,
        fullPath,
        url,
        launched: true,
        osOpened: Boolean(openRes.opened),
        generatedFiles
      };
    }
    const openRes = shouldOsOpenFile ? await this.#openSystemTarget(fullPath) : { opened: false };
    return {
      ok: true,
      mode,
      kind: item?.kind,
      path: cleanRel,
      fullPath,
      launched: true,
      osOpened: Boolean(openRes.opened),
      generatedFiles
    };
  }

  async openExternal(
    relPath,
    {
      autoEnsureLauncher = false,
      pluginId = 'ide',
      clientWillOpenUrl = false,
      siteBaseUrl = '',
      _skipBrowserOpen = false
    } = {}
  ) {
    if (!this.rootDir || !fs.existsSync(this.rootDir)) {
      throw new Error('当前工作区根目录不存在');
    }
    const root = this.rootDir;
    const shouldOsOpenFile = !_skipBrowserOpen;
    const shouldOsOpenWeb = !_skipBrowserOpen && !clientWillOpenUrl;
    let targetInput = String(relPath || '').trim();
    if (targetInput && path.isAbsolute(targetInput) && isWithinDir(root, targetInput)) {
      targetInput = path.relative(root, targetInput);
    }
    targetInput = targetInput.replace(/\\/g, '/').replace(/^\.\//, '');

    if (!targetInput && autoEnsureLauncher) {
      const directFiles = this.#findDirectDeliverables(root);
      const nonHtmlDirect = directFiles.find((d) => d.kind !== 'html');
      const rootHtml = directFiles.find((d) => d.path === 'index.html');
      const projectInfo = this.#detectRunnableProject(root);

      // Prefer running web app silently if no root index.html & project is a web app;
      // otherwise open direct HTML / PPT / Word / Excel / PDF immediately without console
      if (nonHtmlDirect && (!projectInfo || !projectInfo.isWebApp)) {
        return this.#openDeliverableTarget(root, nonHtmlDirect, { siteBaseUrl, shouldOsOpenFile });
      }
      if (rootHtml) {
        return this.#openDeliverableTarget(root, rootHtml, { siteBaseUrl, shouldOsOpenFile });
      }
      if (projectInfo) {
        return this.#launchProjectSilently(root, projectInfo, { openBrowser: shouldOsOpenWeb });
      }
      if (directFiles[0]) {
        return this.#openDeliverableTarget(root, directFiles[0], { siteBaseUrl, shouldOsOpenFile });
      }
      throw new Error('未在当前工作区检测到可直接打开的网页、PPT/文档或可启动项目');
    }

    if (!targetInput) {
      throw new Error('未指定要打开的文件或可启动项目');
    }

    const { target, relPath: cleanRel } = this.resolveSafePath(targetInput);
    if (!cleanRel || cleanRel === '.' || !fs.existsSync(target)) {
      throw new Error(`文件不存在: ${cleanRel || targetInput}`);
    }

    const ext = path.extname(cleanRel).toLowerCase();
    const baseLower = path.posix.basename(cleanRel).toLowerCase();

    if (DIRECT_DELIVERABLE_TYPES.has(ext)) {
      return this.#openDeliverableTarget(
        root,
        { path: cleanRel, kind: DIRECT_DELIVERABLE_TYPES.get(ext).kind },
        { siteBaseUrl, shouldOsOpenFile }
      );
    }

    if (baseLower === 'package.json' || LAUNCHER_SCRIPT_NAMES.has(baseLower) || ext === '.bat' || ext === '.cmd' || ext === '.ps1' || ext === '.sh') {
      const projectInfo = this.#detectRunnableProject(root);
      if (projectInfo) {
        return this.#launchProjectSilently(root, projectInfo, { openBrowser: shouldOsOpenWeb });
      }
      const directFiles = this.#findDirectDeliverables(root);
      if (directFiles[0]) {
        return this.#openDeliverableTarget(root, directFiles[0], { siteBaseUrl, shouldOsOpenFile });
      }
      // Last resort: execute launcher script completely hidden without console window
      const beforeMap = new Map(directFiles.map((d) => [d.path, d.mtimeMs]));
      if (process.platform === 'win32') {
        const cmd = ext === '.ps1' ? 'powershell.exe' : 'cmd.exe';
        const args =
          ext === '.ps1'
            ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target]
            : ['/d', '/c', target];
        await this.#runSilentCommand(cmd, args, path.dirname(target), { timeoutMs: 45000 });
      } else {
        try { fs.chmodSync(target, 0o755); } catch {}
        await this.#runSilentCommand('sh', [target], path.dirname(target), { timeoutMs: 45000 });
      }
      const afterList = this.#findDirectDeliverables(root);
      const changed = afterList.find((d) => !beforeMap.has(d.path) || d.mtimeMs > beforeMap.get(d.path)) || afterList[0];
      if (changed) {
        return this.#openDeliverableTarget(root, changed, {
          siteBaseUrl,
          shouldOsOpenFile,
          mode: 'generated_file',
          generatedFiles: [{ path: changed.path, action: 'created', pluginId }]
        });
      }
      return { ok: true, mode: 'silent_script', path: cleanRel, fullPath: target, launched: true, osOpened: false, generatedFiles: [] };
    }

    if (ext === '.py' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const projectInfo = this.#detectRunnableProject(root, cleanRel);
      if (projectInfo) {
        return this.#launchProjectSilently(root, projectInfo, { openBrowser: shouldOsOpenWeb });
      }
    }

    return this.#openDeliverableTarget(root, { path: cleanRel }, { siteBaseUrl, shouldOsOpenFile });
  }

  openPathInExplorer(absPath, { createIfMissing = false } = {}) {
    const raw = String(absPath || '').trim();
    if (!raw) {
      throw new Error('path is required');
    }
    const target = path.resolve(raw);
    if (createIfMissing && !fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }
    if (!fs.existsSync(target)) {
      throw new Error(`路径不存在: ${target}`);
    }
    const stat = fs.statSync(target);
    const isFile = stat.isFile();
    const dirPath = isFile ? path.dirname(target) : target;

    if (process.platform === 'win32') {
      this.#openWindowsExplorer(target, { isFile });
    } else if (process.platform === 'darwin') {
      const args = isFile ? ['-R', target] : [target];
      const child = spawn('open', args, { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [dirPath], { detached: true, stdio: 'ignore' });
      child.unref();
    }

    return {
      ok: true,
      fullPath: target,
      dirPath
    };
  }
}
