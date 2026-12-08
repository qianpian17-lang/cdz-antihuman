const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const DEFAULT_SERVER_URL = 'https://agent.qianxiang.site';

function normalizeServerUrl(rawUrl) {
  const input = String(rawUrl || '').trim() || DEFAULT_SERVER_URL;
  const parsed = new URL(input);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 服务器地址');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function getHttpClient(parsedUrl) {
  return parsedUrl.protocol === 'https:' ? https : http;
}

function requestJson(baseUrl, apiPath, { method = 'GET', token = '', body = null, timeoutMs = 12000 } = {}) {
  const cleanBase = normalizeServerUrl(baseUrl);
  const target = new URL(`${cleanBase}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`);
  const client = getHttpClient(target);
  const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;

  const headers = {
    Accept: 'application/json'
  };
  if (token) headers['X-Admin-Token'] = String(token).trim();
  if (payload !== null) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
  }

  return new Promise((resolve, reject) => {
    const req = client.request(
      target,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            const err = new Error(parsed.error || `HTTP ${res.statusCode}`);
            err.status = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function sortReleaseArtifactsForUpload(filePaths = []) {
  const list = Array.isArray(filePaths) ? [...filePaths].filter(Boolean) : [];
  const isManifest = (p) => {
    const ext = path.extname(String(p)).toLowerCase();
    return ext === '.yml' || ext === '.yaml' || ext === '.json';
  };
  return list.sort((a, b) => {
    const ma = isManifest(a) ? 1 : 0;
    const mb = isManifest(b) ? 1 : 0;
    if (ma !== mb) return ma - mb;
    return path.basename(a).localeCompare(path.basename(b));
  });
}

function uploadReleaseFile(baseUrl, token, filePath, { onProgress = null, timeoutMs = 15 * 60 * 1000 } = {}) {
  const cleanBase = normalizeServerUrl(baseUrl);
  const absPath = path.resolve(String(filePath || ''));
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return Promise.reject(new Error(`文件不存在: ${filePath}`));
  }
  const stat = fs.statSync(absPath);
  const totalBytes = stat.size;
  const fileName = path.basename(absPath);
  const target = new URL(`${cleanBase}/api/releases/${encodeURIComponent(fileName)}`);
  const client = getHttpClient(target);

  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(totalBytes)
    };
    if (token) headers['X-Admin-Token'] = String(token).trim();

    let settled = false;
    let sentBytes = 0;
    const req = client.request(target, { method: 'PUT', headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let json = {};
        try {
          json = text ? JSON.parse(text) : {};
        } catch {
          json = {};
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          onProgress?.({
            fileName,
            sentBytes: totalBytes,
            totalBytes,
            percent: 100
          });
          resolve(json);
        } else {
          const err = new Error(json.error || `上传失败 HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          reject(err);
        }
      });
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on('timeout', () => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`上传 ${fileName} 超时`));
    });

    if (totalBytes === 0) {
      onProgress?.({ fileName, sentBytes: 0, totalBytes: 0, percent: 100 });
      req.end();
      return;
    }

    const stream = fs.createReadStream(absPath, { highWaterMark: 128 * 1024 });
    stream.on('data', (chunk) => {
      sentBytes += chunk.length;
      const percent = Math.min(99, Math.round((sentBytes / totalBytes) * 100));
      onProgress?.({ fileName, sentBytes, totalBytes, percent });
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      req.destroy(err);
      reject(err);
    });
    stream.pipe(req);
  });
}

function scanDistArtifacts(projectRoot) {
  const cleanRoot = path.resolve(String(projectRoot || ''));
  const desktopPkgPath = path.join(cleanRoot, 'desktop-electron', 'package.json');
  const distDir = path.join(cleanRoot, 'desktop-electron', 'dist');
  let currentVersion = '';
  if (fs.existsSync(desktopPkgPath)) {
    try {
      currentVersion = String(JSON.parse(fs.readFileSync(desktopPkgPath, 'utf8')).version || '');
    } catch {}
  }

  const artifacts = [];
  if (fs.existsSync(distDir) && fs.statSync(distDir).isDirectory()) {
    for (const entry of fs.readdirSync(distDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!['.exe', '.blockmap', '.yml', '.yaml', '.zip'].includes(ext)) continue;
      const fullPath = path.join(distDir, entry.name);
      const st = fs.statSync(fullPath);
      const isCurrentTarget =
        entry.name === 'latest.yml' ||
        (currentVersion &&
          (entry.name === `CDZ-antihuman-Setup-${currentVersion}.exe` ||
            entry.name === `CDZ-antihuman-Setup-${currentVersion}.exe.blockmap` ||
            entry.name === `DSH-IDE-Setup-${currentVersion}.exe` ||
            entry.name === `DSH-IDE-Setup-${currentVersion}.exe.blockmap`));
      artifacts.push({
        name: entry.name,
        path: fullPath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        recommended: Boolean(isCurrentTarget)
      });
    }
  }
  artifacts.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  return {
    projectRoot: cleanRoot,
    currentVersion,
    distDir,
    artifacts
  };
}

module.exports = {
  DEFAULT_SERVER_URL,
  normalizeServerUrl,
  requestJson,
  sortReleaseArtifactsForUpload,
  uploadReleaseFile,
  scanDistArtifacts
};
