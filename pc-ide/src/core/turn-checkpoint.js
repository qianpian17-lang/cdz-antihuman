import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CHECKPOINT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '.cache',
  '.venv',
  '__pycache__',
  '.dsh-runtime',
  '.idea',
  '.vscode'
]);

const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_FILES = 1500;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

function isInsideDir(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInternalRuntimePath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return false;
  if (norm === '.dsh-runtime' || norm.startsWith('.dsh-runtime/')) return true;
  if (/^\.(codex|claude|dsh|zcode|antigravity)(-|$|\/)/i.test(norm)) return true;
  return false;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveRealRoot(rootDir) {
  const raw = String(rootDir || '').trim();
  if (!raw || !fs.existsSync(raw)) return null;
  try {
    const st = fs.statSync(raw);
    if (!st.isDirectory()) return null;
    return fs.realpathSync(raw);
  } catch {
    return null;
  }
}

function walkWorkspaceFiles(realRoot, { maxDepth = DEFAULT_MAX_DEPTH, maxFiles = DEFAULT_MAX_FILES } = {}) {
  const entriesOut = [];

  const walk = (dir, relBase, depth) => {
    if (depth > maxDepth || entriesOut.length >= maxFiles) return;
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (entriesOut.length >= maxFiles) break;
      if (CHECKPOINT_IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (isInternalRuntimePath(relPath)) continue;
      if (entry.isSymbolicLink()) {
        try {
          if (!isInsideDir(realRoot, fs.realpathSync(fullPath))) continue;
        } catch {
          continue;
        }
      }
      if (entry.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(fullPath);
          if (!st.isFile()) continue;
          entriesOut.push({ relPath, fullPath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore transient files
        }
      }
    }
  };

  walk(realRoot, '', 0);
  return entriesOut;
}

/**
 * Capture pre-turn file state and byte buffers for rollback within safe size caps.
 */
export function captureWorkspaceCheckpoint(
  rootDir,
  {
    maxDepth = DEFAULT_MAX_DEPTH,
    maxFiles = DEFAULT_MAX_FILES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES
  } = {}
) {
  const files = new Map();
  const realRoot = resolveRealRoot(rootDir);
  if (!realRoot) {
    return { rootDir: rootDir || '', capturedAt: Date.now(), files, totalStoredBytes: 0 };
  }

  let totalStoredBytes = 0;
  const walked = walkWorkspaceFiles(realRoot, { maxDepth, maxFiles });
  for (const item of walked) {
    try {
      const canReadContent =
        item.size <= maxFileBytes && totalStoredBytes + item.size <= maxTotalBytes;
      if (canReadContent) {
        const buf = fs.readFileSync(item.fullPath);
        totalStoredBytes += buf.length;
        files.set(item.relPath, {
          size: item.size,
          mtimeMs: item.mtimeMs,
          sha256: sha256Buffer(buf),
          contentBuffer: buf,
          tooLarge: false
        });
      } else {
        let sha256 = null;
        if (item.size <= maxFileBytes * 4) {
          sha256 = sha256Buffer(fs.readFileSync(item.fullPath));
        }
        files.set(item.relPath, {
          size: item.size,
          mtimeMs: item.mtimeMs,
          sha256,
          contentBuffer: null,
          tooLarge: true
        });
      }
    } catch {
      // ignore transient unreadable files
    }
  }

  return {
    rootDir: realRoot,
    capturedAt: Date.now(),
    files,
    totalStoredBytes
  };
}

/**
 * Compute created, modified, and deleted files relative to a captured checkpoint.
 */
export function diffWorkspaceCheckpoint(checkpoint, rootDir = checkpoint?.rootDir) {
  const prevFiles = checkpoint?.files instanceof Map ? checkpoint.files : new Map();
  const realRoot = resolveRealRoot(rootDir);
  if (!realRoot) {
    return { changes: [], totalCount: 0, restorableCount: 0, unrecoverablePaths: [] };
  }

  const currentList = walkWorkspaceFiles(realRoot);
  const currentMap = new Map(currentList.map((item) => [item.relPath, item]));
  const changes = [];
  const unrecoverablePaths = [];

  for (const [relPath, cur] of currentMap.entries()) {
    const prev = prevFiles.get(relPath);
    if (!prev) {
      changes.push({ path: relPath, action: 'created', restorable: true });
      continue;
    }
    let isModified = cur.size !== prev.size;
    if (!isModified && cur.mtimeMs !== prev.mtimeMs) {
      if (prev.sha256) {
        try {
          const curHash = sha256Buffer(fs.readFileSync(cur.fullPath));
          isModified = curHash !== prev.sha256;
        } catch {
          isModified = true;
        }
      } else {
        isModified = true;
      }
    }
    if (isModified) {
      const restorable = prev.contentBuffer !== null;
      changes.push({ path: relPath, action: 'modified', restorable });
      if (!restorable) unrecoverablePaths.push(relPath);
    }
  }

  for (const [relPath, prev] of prevFiles.entries()) {
    if (!currentMap.has(relPath)) {
      const restorable = prev.contentBuffer !== null;
      changes.push({ path: relPath, action: 'deleted', restorable });
      if (!restorable) unrecoverablePaths.push(relPath);
    }
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  const restorableCount = changes.filter((c) => c.restorable).length;
  return {
    changes,
    totalCount: changes.length,
    restorableCount,
    unrecoverablePaths
  };
}

function pruneEmptyParentDirs(realRoot, startFilePath) {
  let currentDir = path.dirname(startFilePath);
  while (currentDir && currentDir !== realRoot && isInsideDir(realRoot, currentDir)) {
    try {
      const items = fs.readdirSync(currentDir);
      if (items.length > 0) break;
      fs.rmdirSync(currentDir);
      currentDir = path.dirname(currentDir);
    } catch {
      break;
    }
  }
}

/**
 * Restore workspace files back to the captured checkpoint inside rootDir.
 */
export function restoreWorkspaceCheckpoint(checkpoint, rootDir = checkpoint?.rootDir) {
  const realRoot = resolveRealRoot(rootDir);
  if (!realRoot || !(checkpoint?.files instanceof Map)) {
    return {
      restoredFiles: [],
      skippedFiles: [],
      deletedCount: 0,
      modifiedCount: 0,
      recreatedCount: 0
    };
  }

  const diff = diffWorkspaceCheckpoint(checkpoint, realRoot);
  const restoredFiles = [];
  const skippedFiles = [];
  let deletedCount = 0;
  let modifiedCount = 0;
  let recreatedCount = 0;

  for (const item of diff.changes) {
    const absTarget = path.resolve(realRoot, item.path);
    if (!isInsideDir(realRoot, absTarget) || absTarget === realRoot) {
      skippedFiles.push({ path: item.path, action: item.action, reason: 'path_outside_root' });
      continue;
    }

    if (item.action === 'created') {
      try {
        if (fs.existsSync(absTarget)) {
          const st = fs.lstatSync(absTarget);
          if (st.isSymbolicLink() || st.isFile()) {
            fs.unlinkSync(absTarget);
            pruneEmptyParentDirs(realRoot, absTarget);
            deletedCount += 1;
            restoredFiles.push({ path: item.path, action: 'deleted_created' });
          }
        }
      } catch {
        skippedFiles.push({ path: item.path, action: item.action, reason: 'unlink_failed' });
      }
      continue;
    }

    const prev = checkpoint.files.get(item.path);
    if (!prev || prev.contentBuffer === null) {
      skippedFiles.push({ path: item.path, action: item.action, reason: 'exceeded_checkpoint_cap' });
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      const parentReal = fs.realpathSync(path.dirname(absTarget));
      if (!isInsideDir(realRoot, parentReal)) {
        skippedFiles.push({ path: item.path, action: item.action, reason: 'symlink_escape' });
        continue;
      }
      fs.writeFileSync(absTarget, prev.contentBuffer);
      if (item.action === 'modified') {
        modifiedCount += 1;
        restoredFiles.push({ path: item.path, action: 'restored_modified' });
      } else {
        recreatedCount += 1;
        restoredFiles.push({ path: item.path, action: 'restored_deleted' });
      }
    } catch {
      skippedFiles.push({ path: item.path, action: item.action, reason: 'write_failed' });
    }
  }

  return {
    restoredFiles,
    skippedFiles,
    deletedCount,
    modifiedCount,
    recreatedCount
  };
}
