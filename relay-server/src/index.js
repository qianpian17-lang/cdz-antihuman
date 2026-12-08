import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { renderTelemetryAdminHtml } from './admin-dashboard-html.js';
import { TelemetryStore } from './telemetry-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_ROOT = path.resolve(__dirname, '..');
const MAX_PAYLOAD = 8 * 1024 * 1024;
const MAX_TELEMETRY_BODY = 64 * 1024;
const MAX_RELEASE_UPLOAD_BYTES = 300 * 1024 * 1024;
const TELEMETRY_RATE_WINDOW_MS = 5 * 60 * 1000;
const TELEMETRY_RATE_LIMIT = 30;
const AUTH_TIMEOUT_MS = 5_000;
const SAFE_RELEASE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const ALLOWED_RELEASE_EXTS = new Set(['.yml', '.yaml', '.json', '.exe', '.blockmap', '.zip', '.dmg', '.appimage', '.sha256']);

function isSafeReleaseFilename(name = '') {
  if (!SAFE_RELEASE_NAME_RE.test(name) || name.includes('..')) return false;
  return ALLOWED_RELEASE_EXTS.has(path.extname(name).toLowerCase());
}

function getReleaseMimeType(name = '') {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.yml' || ext === '.yaml') return 'text/yaml; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.sha256') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || !String(rangeHeader).startsWith('bytes=')) return null;
  const spec = String(rangeHeader).slice(6).trim();
  if (!spec || spec.includes(',')) return { invalid: true };
  const dash = spec.indexOf('-');
  if (dash < 0) return { invalid: true };
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();
  if (!startRaw && !endRaw) return { invalid: true };

  let start;
  let end;
  if (!startRaw) {
    const suffixLen = Number(endRaw);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0 || totalSize === 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Number(endRaw) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end, invalid: false };
}

function streamUploadToFile(req, destFile, maxBytes = MAX_RELEASE_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const tmpFile = `${destFile}.${process.pid}.${Date.now()}.tmp`;
    const hash256 = crypto.createHash('sha256');
    const hash512 = crypto.createHash('sha512');
    let total = 0;
    let settled = false;
    const out = fs.createWriteStream(tmpFile);

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.destroy();
      out.destroy();
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {}
      reject(err);
    };

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Release asset too large');
        err.status = 413;
        fail(err);
        return;
      }
      hash256.update(chunk);
      hash512.update(chunk);
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      try {
        fs.renameSync(tmpFile, destFile);
        resolve({
          size: total,
          sha256: hash256.digest('hex'),
          sha512: hash512.digest('base64')
        });
      } catch (err) {
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch {}
        reject(err);
      }
    });
    req.pipe(out);
  });
}

function isLoopbackAddress(address = '') {
  const normalized = String(address).replace(/^::ffff:/i, '').toLowerCase();
  return normalized === '::1' || normalized === 'localhost' || (isIP(normalized) === 4 && normalized.startsWith('127.'));
}

function validateCredentials({ role, nodeId, secret, clientId }) {
  if (!['host', 'client'].includes(role)) return 'Invalid role';
  if (typeof nodeId !== 'string' || !nodeId.trim() || nodeId.length > 128) return 'Invalid nodeId';
  if (typeof secret !== 'string' || !secret || secret.length > 512) return 'Invalid secret';
  if (clientId !== undefined && (typeof clientId !== 'string' || clientId.length > 128)) return 'Invalid clientId';
  return '';
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = MAX_TELEMETRY_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Payload too large');
        err.status = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function resolveClientIp(req) {
  const remote = String(req.socket?.remoteAddress || '');
  if (isLoopbackAddress(remote)) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd.slice(0, 64);
  }
  return remote.replace(/^::ffff:/i, '').slice(0, 64) || 'unknown';
}

function resolveOrCreateAdminToken(dataDir, explicitToken) {
  const cleanExplicit = String(explicitToken || '').trim();
  if (cleanExplicit) return { token: cleanExplicit, tokenFile: null, created: false };
  const tokenFile = path.join(dataDir, 'admin-token.txt');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(tokenFile)) {
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (saved) return { token: saved, tokenFile, created: false };
    } catch {}
  }
  const generated = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(tokenFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    fs.writeFileSync(tokenFile, `${generated}\n`, 'utf8');
  }
  return { token: generated, tokenFile, created: true };
}

function verifyAdminToken(req, expectedToken) {
  if (!expectedToken) return false;
  const authHeader = String(req.headers.authorization || '').trim();
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const xToken = String(req.headers['x-admin-token'] || '').trim();
  const provided = bearer || xToken;
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Optional WebSocket relay & beta telemetry collector. For internet deployment,
 * provide TLS material (or terminate TLS in Nginx/Caddy) and use wss:// / https://.
 */
export function startRelayServer({
  host = '127.0.0.1',
  port = 9550,
  tls = null,
  key = null,
  cert = null,
  allowInsecureRemote = false,
  enableTelemetry = true,
  telemetryDataDir = null,
  releasesDir = null,
  adminToken = process.env.RELAY_ADMIN_TOKEN || ''
} = {}) {
  const tlsOptions = tls || (key || cert ? { key, cert } : null);
  if (tlsOptions && (!tlsOptions.key || !tlsOptions.cert)) {
    throw new Error('Relay TLS requires both key and cert');
  }
  const isTls = Boolean(tlsOptions);
  const rooms = new Map();
  const resolvedDataDir = telemetryDataDir || path.join(RELAY_ROOT, 'data');
  const resolvedReleasesDir = releasesDir || path.join(resolvedDataDir, 'releases');
  const telemetryStore = enableTelemetry ? new TelemetryStore({ dataDir: resolvedDataDir }) : null;
  const tokenInfo = enableTelemetry
    ? resolveOrCreateAdminToken(resolvedDataDir, adminToken)
    : { token: '', tokenFile: null, created: false };
  const rateBuckets = new Map();

  function isTelemetryRateLimited(ip) {
    const now = Date.now();
    const cutoff = now - TELEMETRY_RATE_WINDOW_MS;
    const prev = rateBuckets.get(ip) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= TELEMETRY_RATE_LIMIT) {
      rateBuckets.set(ip, recent);
      return true;
    }
    recent.push(now);
    rateBuckets.set(ip, recent);
    if (rateBuckets.size > 1000) {
      for (const [k, list] of rateBuckets.entries()) {
        if (!list.some((ts) => ts > cutoff)) rateBuckets.delete(k);
      }
    }
    return false;
  }

  function getOrCreateRoom(nodeId, secret) {
    let room = rooms.get(nodeId);
    if (!room) {
      room = { nodeId, secret, hostWs: null, clients: new Map(), createdAt: Date.now() };
      rooms.set(nodeId, room);
    }
    return room;
  }

  function cleanupRoomIfEmpty(nodeId) {
    const room = rooms.get(nodeId);
    if (room && (!room.hostWs || room.hostWs.readyState !== 1) && room.clients.size === 0) {
      rooms.delete(nodeId);
    }
  }

  const handleHttpRequest = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      let hostsOnline = 0;
      let totalClients = 0;
      for (const room of rooms.values()) {
        if (room.hostWs?.readyState === 1) hostsOnline += 1;
        totalClients += room.clients.size;
      }
      sendJson(res, 200, {
        ok: true,
        secure: isTls,
        roomCount: rooms.size,
        hostsOnline,
        totalClients,
        telemetryReports: telemetryStore ? telemetryStore.count() : 0,
        uptimeSec: Math.round(process.uptime())
      });
      return;
    }

    if (telemetryStore) {
      const corsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      };

      if (req.method === 'OPTIONS' && url.pathname === '/api/telemetry/report') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/telemetry/report') {
        const ip = resolveClientIp(req);
        if (isTelemetryRateLimited(ip)) {
          sendJson(res, 429, { ok: false, error: 'Too many telemetry reports' }, corsHeaders);
          return;
        }
        try {
          const body = await readJsonBody(req, MAX_TELEMETRY_BODY);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: 'Expected JSON object' }, corsHeaders);
            return;
          }
          const { report, aggregated } = telemetryStore.ingest(body);
          sendJson(
            res,
            201,
            {
              ok: true,
              reportId: report.id,
              aggregated
            },
            corsHeaders
          );
        } catch (err) {
          sendJson(res, err.status || 400, { ok: false, error: err.message || 'Bad telemetry payload' }, corsHeaders);
        }
        return;
      }

      if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/telemetry')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(renderTelemetryAdminHtml());
        return;
      }

      if (url.pathname === '/api/telemetry/reports' && req.method === 'GET') {
        if (!verifyAdminToken(req, tokenInfo.token)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const data = telemetryStore.list({
          type: url.searchParams.get('type') || 'all',
          status: url.searchParams.get('status') || 'all',
          q: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') || '100'
        });
        sendJson(res, 200, { ok: true, ...data });
        return;
      }

      if (url.pathname.startsWith('/api/telemetry/reports/')) {
        if (!verifyAdminToken(req, tokenInfo.token)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const reportId = decodeURIComponent(url.pathname.slice('/api/telemetry/reports/'.length));
        if (req.method === 'PATCH') {
          try {
            const body = await readJsonBody(req, 8 * 1024);
            const updated = telemetryStore.updateStatus(reportId, body?.status);
            if (!updated) {
              sendJson(res, 404, { ok: false, error: 'Report not found' });
              return;
            }
            sendJson(res, 200, { ok: true, report: updated });
          } catch (err) {
            sendJson(res, err.status || 400, { ok: false, error: err.message || 'Failed to update status' });
          }
          return;
        }
        if (req.method === 'DELETE') {
          const removed = telemetryStore.deleteReport(reportId);
          if (!removed) {
            sendJson(res, 404, { ok: false, error: 'Report not found' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }
    }

    // Public auto-updater download & metadata hosting (/releases/:filename with HTTP Range support)
    if (url.pathname.startsWith('/releases/') && (req.method === 'GET' || req.method === 'HEAD')) {
      let fileName = '';
      try {
        fileName = decodeURIComponent(url.pathname.slice('/releases/'.length));
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      if (!isSafeReleaseFilename(fileName)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const filePath = path.join(resolvedReleasesDir, fileName);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const stat = fs.statSync(filePath);
      const totalSize = stat.size;
      const ext = path.extname(fileName).toLowerCase();
      const cacheControl = ['.yml', '.yaml', '.json'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
      const baseHeaders = {
        'Content-Type': getReleaseMimeType(fileName),
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff'
      };
      const rangeInfo = parseByteRange(req.headers.range, totalSize);
      if (rangeInfo?.invalid) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      if (rangeInfo) {
        const { start, end } = rangeInfo;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`,
          'Content-Length': String(end - start + 1)
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(totalSize) });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // Admin release list & upload APIs (protected by RELAY_ADMIN_TOKEN / admin-token.txt)
    if (url.pathname === '/api/releases' && req.method === 'GET') {
      if (!verifyAdminToken(req, tokenInfo.token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      fs.mkdirSync(resolvedReleasesDir, { recursive: true });
      const files = fs
        .readdirSync(resolvedReleasesDir, { withFileTypes: true })
        .filter((d) => d.isFile() && isSafeReleaseFilename(d.name))
        .map((d) => {
          const st = fs.statSync(path.join(resolvedReleasesDir, d.name));
          return { name: d.name, size: st.size, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      sendJson(res, 200, { ok: true, files });
      return;
    }

    if (url.pathname.startsWith('/api/releases/') && req.method === 'PUT') {
      if (!verifyAdminToken(req, tokenInfo.token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      let fileName = '';
      try {
        fileName = decodeURIComponent(url.pathname.slice('/api/releases/'.length));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid filename' });
        return;
      }
      if (!isSafeReleaseFilename(fileName)) {
        sendJson(res, 400, { ok: false, error: 'Unsupported or unsafe release filename' });
        return;
      }
      fs.mkdirSync(resolvedReleasesDir, { recursive: true });
      const destFile = path.join(resolvedReleasesDir, fileName);
      try {
        const uploaded = await streamUploadToFile(req, destFile, MAX_RELEASE_UPLOAD_BYTES);
        sendJson(res, 201, { ok: true, fileName, ...uploaded });
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: err.message || 'Release upload failed' });
      }
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  };

  const requestHandler = (req, res) => {
    Promise.resolve(handleHttpRequest(req, res)).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error' });
      }
    });
  };

  const server = isTls ? https.createServer(tlsOptions, requestHandler) : http.createServer(requestHandler);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

  function attachAuthenticatedSocket(ws, { role, nodeId, secret, clientId }) {
    const room = role === 'host' ? getOrCreateRoom(nodeId, secret) : rooms.get(nodeId);
    if (!room || room.secret !== secret) {
      ws.send(JSON.stringify({ relayType: 'auth_error', code: 'INVALID_CREDENTIALS' }));
      ws.close(4003, 'Forbidden');
      return;
    }
    if (role === 'client' && (!room.hostWs || room.hostWs.readyState !== 1)) {
      ws.send(JSON.stringify({ relayType: 'auth_error', code: 'HOST_OFFLINE' }));
      ws.close(4004, 'Host node offline');
      cleanupRoomIfEmpty(nodeId);
      return;
    }

    ws.send(JSON.stringify({ relayType: 'auth_ok', role, nodeId }));
    if (role === 'host') {
      if (room.hostWs && room.hostWs !== ws && room.hostWs.readyState === 1) {
        room.hostWs.close(4001, 'Replaced by new host');
      }
      room.hostWs = ws;
      ws.send(JSON.stringify({ relayType: 'host_ready', nodeId }));
      ws.on('message', (raw) => {
        let packet;
        try { packet = JSON.parse(String(raw)); } catch { return; }
        if (!packet || typeof packet !== 'object' || typeof packet.payload !== 'string') return;
        if (packet.relayType === 'to_client' && typeof packet.clientId === 'string' && packet.clientId) {
          const target = room.clients.get(packet.clientId);
          if (target?.readyState === 1) target.send(packet.payload);
        } else if (packet.relayType === 'broadcast') {
          for (const target of room.clients.values()) if (target.readyState === 1) target.send(packet.payload);
        }
      });
      ws.on('close', () => {
        if (room.hostWs === ws) room.hostWs = null;
        for (const client of room.clients.values()) {
          if (client.readyState === 1) client.send(JSON.stringify({ type: 'event', event: 'relay.hostOffline', payload: { nodeId } }));
        }
        cleanupRoomIfEmpty(nodeId);
      });
    } else {
      const resolvedClientId = clientId || `rc-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      const prevClient = room.clients.get(resolvedClientId);
      if (prevClient && prevClient !== ws && prevClient.readyState === 1) prevClient.close(4002, 'Replaced by duplicate clientId');
      room.clients.set(resolvedClientId, ws);
      room.hostWs.send(JSON.stringify({ relayType: 'client_connected', clientId: resolvedClientId }));
      ws.on('message', (raw) => {
        if (room.hostWs?.readyState === 1) {
          room.hostWs.send(JSON.stringify({ relayType: 'to_host', clientId: resolvedClientId, payload: String(raw) }));
        }
      });
      ws.on('close', () => {
        if (room.clients.get(resolvedClientId) === ws) {
          room.clients.delete(resolvedClientId);
          if (room.hostWs?.readyState === 1) room.hostWs.send(JSON.stringify({ relayType: 'client_disconnected', clientId: resolvedClientId }));
        }
        cleanupRoomIfEmpty(nodeId);
      });
    }
  }

  server.on('upgrade', (request, socket, head) => {
    let url;
    try { url = new URL(request.url, 'http://localhost'); }
    catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/' && url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const remoteIsLoopback = isLoopbackAddress(request.socket.remoteAddress);
    if (!isTls && !remoteIsLoopback && !allowInsecureRemote) {
      socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\nUse WSS for remote relay connections.');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      ws.on('error', () => {});
      let authenticated = false;
      const authTimer = setTimeout(() => ws.close(4005, 'Relay authentication timeout'), AUTH_TIMEOUT_MS);
      const authenticate = (credentials) => {
        if (authenticated) return;
        const err = validateCredentials(credentials);
        if (err) {
          ws.send(JSON.stringify({ relayType: 'auth_error', code: 'BAD_AUTH' }));
          ws.close(4003, 'Invalid authentication');
          return;
        }
        const { role, nodeId, secret, clientId } = credentials;
        const existing = rooms.get(nodeId);
        if (existing && existing.secret !== secret) {
          ws.send(JSON.stringify({ relayType: 'auth_error', code: 'INVALID_CREDENTIALS' }));
          ws.close(4003, 'Forbidden');
          return;
        }
        if (role === 'client' && (!existing?.hostWs || existing.hostWs.readyState !== 1)) {
          ws.send(JSON.stringify({ relayType: 'auth_error', code: 'HOST_OFFLINE' }));
          ws.close(4004, 'Host node offline');
          return;
        }
        authenticated = true;
        clearTimeout(authTimer);
        ws.off('message', firstMessageHandler);
        attachAuthenticatedSocket(ws, { role, nodeId, secret, clientId });
      };
      const firstMessageHandler = (raw) => {
        let packet;
        try { packet = JSON.parse(String(raw)); } catch {
          ws.close(4003, 'Invalid authentication');
          return;
        }
        if (!packet || packet.relayType !== 'auth') {
          ws.close(4003, 'Authentication required');
          return;
        }
        authenticate(packet);
      };

      const hasLegacyQuery = url.searchParams.has('role') || url.searchParams.has('nodeId') || url.searchParams.has('secret');
      if (hasLegacyQuery) {
        // Keep compatibility with older mobile clients, but never accept a
        // credential-bearing query string over cleartext from a remote host.
        if (!isTls && !remoteIsLoopback) {
          ws.close(4003, 'Legacy query authentication requires TLS');
          clearTimeout(authTimer);
          return;
        }
        authenticate({
          role: url.searchParams.get('role'),
          nodeId: url.searchParams.get('nodeId'),
          secret: url.searchParams.get('secret'),
          clientId: url.searchParams.get('clientId') || undefined
        });
      } else {
        ws.on('message', firstMessageHandler);
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve({
        port: addr.port,
        secure: isTls,
        host,
        resolvedAdminToken: tokenInfo.token,
        adminTokenFile: tokenInfo.tokenFile,
        releasesDir: resolvedReleasesDir,
        telemetryStore,
        close: () => new Promise((done, fail) => {
          for (const room of rooms.values()) {
            room.hostWs?.close();
            for (const client of room.clients.values()) client.close();
          }
          wss.close((err) => err ? fail(err) : server.close((closeErr) => closeErr ? fail(closeErr) : done()));
        })
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const port = Number(process.env.RELAY_PORT || 9550);
  const host = process.env.RELAY_HOST || '127.0.0.1';
  const certPath = process.env.RELAY_TLS_CERT;
  const keyPath = process.env.RELAY_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both RELAY_TLS_CERT and RELAY_TLS_KEY to enable relay TLS');
  const tls = certPath && keyPath ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) } : null;
  const srv = await startRelayServer({ host, port, tls });
  const scheme = srv.secure ? 'wss' : 'ws';
  const httpScheme = srv.secure ? 'https' : 'http';
  console.log(`[relay-server] listening on ${scheme}://${host}:${srv.port}${srv.secure ? '' : ' (loopback only; set RELAY_TLS_CERT and RELAY_TLS_KEY for remote access)'}`);
  if (srv.resolvedAdminToken) {
    console.log(`[relay-server] beta issue dashboard: ${httpScheme}://${host}:${srv.port}/admin${srv.adminTokenFile ? ` (token file: ${srv.adminTokenFile})` : ' (token from RELAY_ADMIN_TOKEN)'}`);
  }
}
