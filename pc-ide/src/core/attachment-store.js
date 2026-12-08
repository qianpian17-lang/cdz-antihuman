import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_IMAGE_VISION_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_VISION_IMAGES = 4;
const MAX_TEXT_INFER_BYTES = 512 * 1024;
const MAX_STORED_EXCERPT_CHARS = 16000;
const MAX_PROMPT_PER_FILE_CHARS = 6000;
const MAX_PROMPT_TOTAL_CHARS = 15000;

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword'
};

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'application/pdf': '.pdf',
  'text/csv': '.csv'
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);
const VISION_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.css', '.scss', '.less', '.html', '.htm', '.xml', '.svg', '.yml', '.yaml', '.toml',
  '.ini', '.conf', '.env', '.py', '.java', '.kt', '.go', '.rs', '.c', '.cc', '.cpp',
  '.h', '.hpp', '.cs', '.php', '.rb', '.swift', '.sh', '.bash', '.ps1', '.bat', '.cmd',
  '.sql', '.csv', '.tsv', '.log', '.gitignore', '.dockerfile', '.vue', '.svelte', '.gradle'
]);
const BINARY_EXTS = new Set([
  '.pdf', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.apk', '.aab', '.ipa', '.jar',
  '.mp3', '.wav', '.ogg', '.mp4', '.mov', '.avi', '.mkv', '.webm', '.woff', '.woff2', '.ttf', '.otf'
]);

export function sanitizeSessionId(sessionId) {
  const clean = String(sessionId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return clean || 'global';
}

export function sanitizeFileName(name = '', mimeType = '') {
  const baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const base = path.basename(String(name || '').trim()).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  let safe = base && base !== '.' && base !== '..' ? base : '';
  if (!safe) {
    const ext = MIME_TO_EXT[baseMime] || (baseMime.startsWith('image/') ? '.png' : '.bin');
    safe = baseMime.startsWith('image/') ? `pasted-image${ext}` : `pasted-file${ext}`;
  } else if (!path.extname(safe) && MIME_TO_EXT[baseMime]) {
    safe = `${safe}${MIME_TO_EXT[baseMime]}`;
  }
  if (safe.length > 96) {
    const ext = path.extname(safe).slice(0, 16);
    const stem = safe.slice(0, Math.max(1, 96 - ext.length));
    safe = `${stem}${ext}`;
  }
  return safe;
}

function isProbablyUtf8Text(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_TEXT_INFER_BYTES) {
    return false;
  }
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) return false;
  }
  const text = buffer.toString('utf8');
  let replacementCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) replacementCount += 1;
  }
  return replacementCount <= Math.max(2, Math.floor(text.length * 0.01));
}

export function detectAttachmentKind(fileName = '', mimeType = '', buffer = null) {
  const baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (baseMime.startsWith('image/') || IMAGE_EXTS.has(ext)) {
    return 'image';
  }
  if (
    BINARY_EXTS.has(ext) ||
    baseMime === 'application/pdf' ||
    baseMime === 'application/zip' ||
    baseMime.startsWith('audio/') ||
    baseMime.startsWith('video/')
  ) {
    return 'file';
  }
  if (
    baseMime.startsWith('text/') ||
    baseMime === 'application/json' ||
    baseMime === 'application/javascript' ||
    baseMime === 'application/xml' ||
    TEXT_EXTS.has(ext)
  ) {
    return 'text';
  }
  if (Buffer.isBuffer(buffer) && isProbablyUtf8Text(buffer)) {
    return 'text';
  }
  return 'file';
}

function extractTextExcerpt(buffer, maxChars = MAX_STORED_EXCERPT_CHARS) {
  if (!Buffer.isBuffer(buffer)) return { textExcerpt: '', truncated: false };
  const raw = buffer.toString('utf8').replace(/\r\n/g, '\n');
  if (raw.length <= maxChars) {
    return { textExcerpt: raw, truncated: false };
  }
  return {
    textExcerpt: raw.slice(0, maxChars),
    truncated: true
  };
}

export function saveUploadedAttachment({ attachmentsDir, sessionId, fileName, mimeType = '', buffer }) {
  if (!attachmentsDir) throw new Error('attachmentsDir is required');
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('附件内容不能为空');
  }
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`单个附件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`);
  }

  const safeSessionId = sanitizeSessionId(sessionId);
  const safeName = sanitizeFileName(fileName, mimeType);
  const ext = path.extname(safeName).toLowerCase();
  const cleanMime =
    String(mimeType || '').split(';')[0].trim().toLowerCase() ||
    String(EXT_TO_MIME[ext] || 'application/octet-stream').split(';')[0];
  const kind = detectAttachmentKind(safeName, cleanMime, buffer);

  const id = `att-${crypto.randomUUID().slice(0, 8)}`;
  const storedName = `${id}-${safeName}`;
  const sessionDir = path.join(path.resolve(attachmentsDir), safeSessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  const absPath = path.join(sessionDir, storedName);
  fs.writeFileSync(absPath, buffer);

  let textExcerpt = '';
  let truncated = false;
  if (kind === 'text') {
    const extracted = extractTextExcerpt(buffer);
    textExcerpt = extracted.textExcerpt;
    truncated = extracted.truncated;
  }

  const previewUrl = `/api/attachments/raw?sessionId=${encodeURIComponent(safeSessionId)}&file=${encodeURIComponent(storedName)}`;
  return {
    id,
    sessionId: safeSessionId,
    name: safeName,
    storedName,
    mimeType: cleanMime,
    kind,
    size: buffer.length,
    absPath,
    previewUrl,
    textExcerpt,
    truncated
  };
}

export function resolveAttachmentFile({ attachmentsDir, sessionId, storedName }) {
  if (!attachmentsDir || !storedName) return null;
  const rawStored = String(storedName || '').trim();
  if (!rawStored || rawStored.includes('/') || rawStored.includes('\\') || rawStored.includes('\0') || rawStored === '.' || rawStored === '..') {
    return null;
  }
  const safeSessionId = sanitizeSessionId(sessionId);
  const baseRoot = path.resolve(attachmentsDir);
  const sessionDir = path.resolve(baseRoot, safeSessionId);
  const target = path.resolve(sessionDir, rawStored);

  const normSession = process.platform === 'win32' ? sessionDir.toLowerCase() : sessionDir;
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  if (!normTarget.startsWith(`${normSession}${path.sep}`)) {
    return null;
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return null;
  }

  const ext = path.extname(rawStored).toLowerCase();
  const mimeType = EXT_TO_MIME[ext] || 'application/octet-stream';
  const strippedName = rawStored.replace(/^att-[a-f0-9]{8}-/i, '') || rawStored;
  return {
    absPath: target,
    mimeType,
    fileName: strippedName,
    storedName: rawStored,
    sessionId: safeSessionId
  };
}

export function normalizeAttachmentsForDispatch(rawAttachments, { attachmentsDir } = {}) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0 || !attachmentsDir) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object') continue;
    const storedName = String(item.storedName || '').trim();
    const sid = sanitizeSessionId(item.sessionId || '');
    const key = `${sid}/${storedName}`;
    if (!storedName || seen.has(key)) continue;

    const resolved = resolveAttachmentFile({ attachmentsDir, sessionId: sid, storedName });
    if (!resolved) continue;
    seen.add(key);

    const stat = fs.statSync(resolved.absPath);
    const mimeType = String(item.mimeType || resolved.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const displayName = sanitizeFileName(item.name || resolved.fileName, mimeType);
    const kind = detectAttachmentKind(displayName, mimeType);
    let textExcerpt = typeof item.textExcerpt === 'string' ? item.textExcerpt : '';
    let truncated = Boolean(item.truncated);

    if (kind === 'text' && !textExcerpt) {
      try {
        const buf = fs.readFileSync(resolved.absPath);
        const extracted = extractTextExcerpt(buf);
        textExcerpt = extracted.textExcerpt;
        truncated = extracted.truncated;
      } catch {
        // ignore read excerpt error
      }
    }

    const idMatch = resolved.storedName.match(/^(att-[a-f0-9]{8})-/i);
    const id = String(item.id || idMatch?.[1] || `att-${out.length + 1}`);
    const previewUrl = `/api/attachments/raw?sessionId=${encodeURIComponent(resolved.sessionId)}&file=${encodeURIComponent(resolved.storedName)}`;
    out.push({
      id,
      sessionId: resolved.sessionId,
      name: displayName,
      storedName: resolved.storedName,
      mimeType,
      kind,
      size: stat.size,
      absPath: resolved.absPath,
      previewUrl,
      textExcerpt,
      truncated
    });
  }
  return out;
}

export function loadVisionImagesFromAttachments(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out = [];
  for (const att of attachments) {
    if (!att || att.kind !== 'image' || !att.absPath) continue;
    const ext = path.extname(att.name || att.absPath).toLowerCase();
    let mime = String(att.mimeType || EXT_TO_MIME[ext] || '').split(';')[0].trim().toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!VISION_RASTER_MIMES.has(mime)) continue;
    try {
      if (!fs.existsSync(att.absPath)) continue;
      const stat = fs.statSync(att.absPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_VISION_BYTES) continue;
      const base64 = fs.readFileSync(att.absPath).toString('base64');
      out.push({
        name: att.name,
        mimeType: mime,
        base64,
        absPath: att.absPath
      });
      if (out.length >= MAX_VISION_IMAGES) break;
    } catch {
      // skip unreadable image
    }
  }
  return out;
}

function formatBytesHuman(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatAttachmentsPromptBlock(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const lines = ['[用户附带附件]'];
  let remainingTextBudget = MAX_PROMPT_TOTAL_CHARS;

  attachments.forEach((att, idx) => {
    const label = `${idx + 1}. ${att.name} (${att.kind}, ${formatBytesHuman(att.size)})`;
    lines.push(`${label}`);
    lines.push(`   本地路径: ${att.absPath}`);
    if (att.kind === 'text' && att.textExcerpt && remainingTextBudget > 0) {
      const cap = Math.min(MAX_PROMPT_PER_FILE_CHARS, remainingTextBudget);
      const snippet = att.textExcerpt.slice(0, cap);
      remainingTextBudget -= snippet.length;
      const wasClipped = att.truncated || att.textExcerpt.length > cap;
      lines.push(`   文本内容摘录${wasClipped ? '（已截断，完整内容请直接读取上述本地路径）' : ''}：`);
      lines.push('```text');
      lines.push(snippet);
      lines.push('```');
    } else if (att.kind === 'image') {
      lines.push('   说明: 已附加图像（若当前模型支持多模态视觉将直接可见；否则可按上述路径检查）。');
    } else {
      lines.push('   说明: 二进制/非纯文本文件，请按需使用工具或脚本读取上述本地路径。');
    }
  });

  return lines.join('\n');
}
