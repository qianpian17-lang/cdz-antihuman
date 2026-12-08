import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import {
  ACTIONS,
  ENVELOPE_TYPES,
  EVENTS,
  HOST_VERSION,
  PROTOCOL_VERSION,
  createEvent,
  createResponse
} from '../../../shared-protocol/protocol.js';
import { PC_IDE_ROOT, PROJECT_ROOT, getLanIpv4Addresses } from '../config.js';
import { detectAgentCli } from '../core/agent-cli-runner.js';
import { injectPluginBridgeIntoHtml } from '../core/app-plugin-manager.js';
import {
  MAX_ATTACHMENT_BYTES,
  resolveAttachmentFile,
  saveUploadedAttachment
} from '../core/attachment-store.js';
import { checkCliLatestVersion, getManagedCliSpec } from '../core/cli-manager.js';
import { detectCodexCli } from '../core/codex-cli-runner.js';
import { fetchRealModels, isLocalBaseUrl, normalizeApiProtocol, normalizeBaseUrl } from '../core/model-fetcher.js';
import { detectAvailableTerminalShells } from '../core/terminal-shell.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.rtf': 'application/rtf'
};

export class HttpWssServer {
  constructor({
    configManager,
    tlsCreds,
    db,
    workspace,
    sharedContextStore,
    pluginRuntime,
    appPluginManager = null,
    branchDispatcher,
    desktopCapture,
    monitorService,
    permissionGuard = null,
    telemetryService = null,
    relayClient,
    pcWebDir,
    mobileWebDir,
    sharedProtocolPath
  }) {
    this.configManager = configManager;
    this.tlsCreds = tlsCreds;
    this.db = db;
    this.workspace = workspace;
    this.sharedContextStore = sharedContextStore;
    this.pluginRuntime = pluginRuntime;
    this.appPluginManager = appPluginManager;
    this.branchDispatcher = branchDispatcher;
    this.desktopCapture = desktopCapture;
    this.monitorService = monitorService;
    this.permissionGuard = permissionGuard;
    this.telemetryService = telemetryService;
    this.relayClient = relayClient;
    this.pcWebDir = pcWebDir;
    this.mobileWebDir = mobileWebDir;
    this.sharedProtocolPath = sharedProtocolPath;
    this.attachmentsDir = path.join(this.configManager?.dataDir || path.join(PC_IDE_ROOT, 'data'), 'attachments');

    this.clients = new Map();
    this.eventSeq = 0;
    this.eventRing = [];
    this.maxEventRing = 500;
    this.httpsServer = null;
    this.loopbackHttpServer = null;
    this.wss = null;
    this.monitorTimer = null;
  }

  nextEventSeq() {
    this.eventSeq += 1;
    return this.eventSeq;
  }

  emitEvent(eventName, payload) {
    if (this.telemetryService && eventName === EVENTS.TASK_FAILED) {
      const taskObj = payload?.task || {};
      this.telemetryService.recordEvent({
        source: 'task',
        level: 'error',
        category: 'task_failed',
        code: payload?.code || taskObj.errorCode || 'TASK_FAILED',
        module: taskObj.pluginId || 'dispatcher',
        message: payload?.error || payload?.message || taskObj.error || 'Task failed',
        meta: {
          pluginId: taskObj.pluginId,
          durationMs: taskObj.durationMs,
          exitCode: payload?.exitCode,
          queued: taskObj.queued
        }
      });
    }
    const env = createEvent(this.nextEventSeq(), eventName, payload);
    this.eventRing.push(env);
    if (this.eventRing.length > this.maxEventRing) {
      this.eventRing.shift();
    }
    const serialized = JSON.stringify(env);
    for (const client of this.clients.values()) {
      if (client.authenticated) {
        client.send(serialized);
      }
    }
  }

  getClientMetrics() {
    let count = 0;
    let rttSum = 0;
    let rttCnt = 0;
    for (const c of this.clients.values()) {
      if (c.authenticated) {
        count += 1;
        if (typeof c.rttMs === 'number') {
          rttSum += c.rttMs;
          rttCnt += 1;
        }
      }
    }
    return {
      activeClients: count,
      avgRttMs: rttCnt > 0 ? Math.round(rttSum / rttCnt) : 0
    };
  }

  getPairingInfo() {
    const cfg = this.configManager.get();
    const lanIps = getLanIpv4Addresses();
    const primaryIp = lanIps[0] || '127.0.0.1';
    const actualPort = this.httpsServer?.address()?.port || cfg.port;
    const loopbackPort = this.loopbackHttpServer?.address()?.port || cfg.loopbackHttpPort;
    return {
      nodeId: cfg.nodeId,
      nodeName: cfg.nodeName,
      wsUrl: `wss://${primaryIp}:${actualPort}/ws`,
      allWsUrls: lanIps.map((ip) => `wss://${ip}:${actualPort}/ws`),
      loopbackWsUrl: `ws://127.0.0.1:${loopbackPort}/ws`,
      mobileWebUrl: `https://${primaryIp}:${actualPort}/mobile/`,
      mobileLoopbackUrl: `http://127.0.0.1:${loopbackPort}/mobile/`,
      certTrustUrl: `https://${primaryIp}:${actualPort}/api/health`,
      certFingerprint: this.tlsCreds.fingerprintSha256,
      accessToken: cfg.accessToken,
      relay: {
        enabled: cfg.relay.enabled,
        url: cfg.relay.url,
        nodeId: cfg.relay.nodeId,
        secret: cfg.relay.secret,
        status: this.relayClient?.status || 'disabled'
      }
    };
  }

  #resolveStaticFile(baseDir, rawSub = '') {
    const rawStr = String(rawSub || '');
    if (rawStr.includes('\0') || /^\\\\/.test(rawStr)) return null;
    const cleaned = rawStr.replace(/^[\\/]+/, '') || 'index.html';
    if (cleaned.includes('\0')) return null;
    const base = path.resolve(baseDir);
    const candidate = path.resolve(base, cleaned);
    const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
    const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (normCandidate !== normBase && !normCandidate.startsWith(normBase + path.sep)) {
      return null;
    }

    // Lexical containment is insufficient when a web root contains symlinks.
    // Check the real path of the nearest existing ancestor so even a not-yet-
    // created child cannot be resolved through a link that escapes the root.
    try {
      const realBase = fs.realpathSync(base);
      let ancestor = candidate;
      while (!fs.existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return null;
        ancestor = parent;
      }
      const realAncestor = fs.realpathSync(ancestor);
      const realBaseNorm = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
      const realAncestorNorm = process.platform === 'win32' ? realAncestor.toLowerCase() : realAncestor;
      if (
        realAncestorNorm !== realBaseNorm &&
        !realAncestorNorm.startsWith(realBaseNorm + path.sep)
      ) {
        return null;
      }
    } catch {
      return null;
    }
    return candidate;
  }

  #handleHttpRequest(req, res) {
    let reqUrl;
    let pathname;
    try {
      reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      pathname = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/api/attachments/upload' && req.method === 'POST') {
      const remoteAddr = req.socket.remoteAddress || '';
      const isLoopback =
        remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const headerToken = String(req.headers['x-access-token'] || '').trim();
      const authHeader = String(req.headers.authorization || '').trim();
      const bearerToken = /^bearer\s+/i.test(authHeader) ? authHeader.replace(/^bearer\s+/i, '').trim() : '';
      const tokenParam = reqUrl.searchParams.get('token') || '';
      const expectedToken = this.configManager.get().accessToken;
      if (!isLoopback && headerToken !== expectedToken && bearerToken !== expectedToken && tokenParam !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      const uploadSessionId = reqUrl.searchParams.get('sessionId') || '';
      if (uploadSessionId && this.permissionGuard?.isSessionIsolated?.(uploadSessionId)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '会话已开启隔绝保护，禁止上传或读取附件' }));
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          tooLarge = true;
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `单个附件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`
            })
          );
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge || res.writableEnded) return;
        try {
          const buffer = Buffer.concat(chunks);
          const attachment = saveUploadedAttachment({
            attachmentsDir: this.attachmentsDir,
            sessionId: reqUrl.searchParams.get('sessionId') || 'global',
            fileName: reqUrl.searchParams.get('name') || '',
            mimeType: reqUrl.searchParams.get('mime') || req.headers['content-type'] || '',
            buffer
          });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end(JSON.stringify({ ok: true, attachment }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err?.message || '附件保存失败' }));
        }
      });
      req.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '上传请求中断' }));
        }
      });
      return;
    }

    if (pathname === '/api/attachments/raw' && req.method === 'GET') {
      const remoteAddr = req.socket.remoteAddress || '';
      const isLoopback =
        remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const headerToken = String(req.headers['x-access-token'] || '').trim();
      const tokenParam = reqUrl.searchParams.get('token') || '';
      const expectedToken = this.configManager.get().accessToken;
      if (!isLoopback && headerToken !== expectedToken && tokenParam !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const rawSessionId = reqUrl.searchParams.get('sessionId') || '';
      if (rawSessionId && this.permissionGuard?.isSessionIsolated?.(rawSessionId)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('会话已开启隔绝保护，禁止访问或读取附件');
        return;
      }
      const resolved = resolveAttachmentFile({
        attachmentsDir: this.attachmentsDir,
        sessionId: reqUrl.searchParams.get('sessionId') || 'global',
        storedName: reqUrl.searchParams.get('file') || ''
      });
      if (!resolved) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(resolved.absPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || resolved.mimeType || 'application/octet-stream',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(resolved.fileName)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600'
      });
      const stream = fs.createReadStream(resolved.absPath);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end('Internal Server Error');
      });
      stream.pipe(res);
      return;
    }

    if (pathname === '/api/workspace/raw') {
      this.#serveWorkspaceAsset(req, res, reqUrl, reqUrl.searchParams.get('path') || '');
      return;
    }

    if (pathname === '/api/workspace/site' || pathname.startsWith('/api/workspace/site/')) {
      let relParam = 'index.html';
      if (pathname.length > '/api/workspace/site/'.length) {
        try {
          relParam = decodeURIComponent(pathname.slice('/api/workspace/site/'.length));
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad Request');
          return;
        }
      }
      this.#serveWorkspaceAsset(req, res, reqUrl, relParam, {
        allowDirectoryIndex: true,
        cookieScope: '/api/workspace/site'
      });
      return;
    }

    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          hostVersion: HOST_VERSION,
          protocolVersion: PROTOCOL_VERSION,
          nodeId: this.configManager.get().nodeId
        })
      );
      return;
    }

    if (pathname === '/api/local-bootstrap') {
      const remoteAddr = req.socket.remoteAddress || '';
      const isLoopback =
        remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (!isLoopback) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Loopback only' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(this.getPairingInfo()));
      return;
    }

    if (pathname === '/shared/protocol.js' || pathname === '/mobile/shared/protocol.js') {
      this.#serveFile(this.sharedProtocolPath, res);
      return;
    }

    if (pathname === '/mobile') {
      res.writeHead(302, { Location: '/mobile/' });
      res.end();
      return;
    }

    if (pathname.startsWith('/mobile/')) {
      const sub = pathname.replace(/^\/mobile\/?/, '') || 'index.html';
      const filePath = this.#resolveStaticFile(this.mobileWebDir, sub);
      if (!filePath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        this.#serveFile(filePath, res);
      } else {
        const indexPath = this.#resolveStaticFile(this.mobileWebDir, 'index.html');
        if (indexPath && fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
          this.#serveFile(indexPath, res);
        } else {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
        }
      }
      return;
    }

    if (pathname.startsWith('/app-plugins/')) {
      const rest = pathname.slice('/app-plugins/'.length);
      const slashIdx = rest.indexOf('/');
      let pluginId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      let relPath = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
      try {
        pluginId = decodeURIComponent(pluginId);
        relPath = decodeURIComponent(relPath);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      const resolved = this.appPluginManager?.resolveStaticFile?.(pluginId, relPath);
      if (!resolved || !fs.existsSync(resolved.filePath) || !fs.statSync(resolved.filePath).isFile()) {
        res.writeHead(404);
        res.end('App Plugin Asset Not Found');
        return;
      }
      const ext = path.extname(resolved.filePath).toLowerCase();
      if (ext === '.html' || ext === '.htm') {
        const rawHtml = fs.readFileSync(resolved.filePath, 'utf8');
        const bridged = injectPluginBridgeIntoHtml(rawHtml, resolved.plugin);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(bridged);
        return;
      }
      this.#serveFile(resolved.filePath, res);
      return;
    }

    const sub = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = this.#resolveStaticFile(this.pcWebDir, sub);
    if (!filePath) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      this.#serveFile(filePath, res);
      return;
    }
    const indexPath = this.#resolveStaticFile(this.pcWebDir, 'index.html');
    if (indexPath && fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      this.#serveFile(indexPath, res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  }

  #serveFile(filePath, res) {
    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    // The IDE serves its frontend directly from the working tree. Prevent the
    // browser from retaining an older JS bundle after a backend/frontend update,
    // otherwise the page can keep showing stale connection or orchestration
    // diagnostics even though the server is already running the new code.
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end('Internal Server Error');
    });
    stream.pipe(res);
  }

  #registerClient({ clientId, sendFn, isLocal = false, authenticated = isLocal }) {
    const client = {
      id: clientId,
      authenticated: Boolean(authenticated),
      rttMs: 1,
      send: sendFn,
      role: isLocal ? 'pc-ide' : 'remote'
    };
    this.clients.set(clientId, client);
    return client;
  }

  #disconnectClient(clientId) {
    this.clients.delete(clientId);
    this.desktopCapture.unsubscribe(clientId);
  }

  async #handleMessage(client, rawData) {
    let msg;
    try {
      msg = JSON.parse(String(rawData));
    } catch {
      client.send(JSON.stringify(createResponse(null, false, null, { code: 'BAD_JSON', message: 'Invalid JSON' })));
      return;
    }
    if (!msg || typeof msg !== 'object') {
      client.send(JSON.stringify(createResponse(null, false, null, { code: 'BAD_JSON', message: 'Message must be a JSON object' })));
      return;
    }

    if (msg.type === ENVELOPE_TYPES.PING) {
      if (typeof msg.rttMs === 'number') {
        client.rttMs = msg.rttMs;
      }
      client.send(JSON.stringify({ type: ENVELOPE_TYPES.PONG, clientTs: msg.ts, serverTs: Date.now() }));
      return;
    }

    if (msg.type === ENVELOPE_TYPES.AUTH) {
      const expected = this.configManager.get().accessToken;
      if (msg.token === expected) {
        client.authenticated = true;
        client.role = msg.clientKind || 'remote-mobile';
        client.send(
          JSON.stringify({
            type: ENVELOPE_TYPES.AUTH_OK,
            protocolVersion: PROTOCOL_VERSION,
            hostVersion: HOST_VERSION,
            nodeId: this.configManager.get().nodeId,
            latestEventSeq: this.eventSeq
          })
        );
      } else {
        this.db.addAuditLog({
          nodeId: this.configManager.get().nodeId,
          action: 'auth.rejected',
          severity: 'security',
          detail: { clientId: client.id, reason: 'invalid_token' }
        });
        client.send(
          JSON.stringify({
            type: ENVELOPE_TYPES.AUTH_ERR,
            code: 'INVALID_TOKEN',
            message: '访问令牌无效，连接被拒绝'
          })
        );
      }
      return;
    }

    if (msg.type !== ENVELOPE_TYPES.REQ) {
      return;
    }

    const validId = typeof msg.id === 'string' && msg.id.length > 0 && msg.id.length <= 128;
    const validAction =
      typeof msg.action === 'string' && msg.action.length > 0 && msg.action.length <= 128;
    const validPayload =
      msg.payload === undefined ||
      (msg.payload !== null && typeof msg.payload === 'object' && !Array.isArray(msg.payload));
    if (!validId || !validAction || !validPayload) {
      client.send(
        JSON.stringify(
          createResponse(msg.id ?? null, false, null, {
            code: 'BAD_REQUEST',
            message: 'Invalid RPC envelope'
          })
        )
      );
      return;
    }

    if (!client.authenticated) {
      client.send(
        JSON.stringify(
          createResponse(msg.id, false, null, {
            code: 'UNAUTHORIZED',
            message: '请先完成 Token 身份认证'
          })
        )
      );
      return;
    }

    try {
      const data = await this.#dispatchRpc(client, msg.action, msg.payload || {});
      client.send(JSON.stringify(createResponse(msg.id, true, data, null)));
    } catch (err) {
      if (this.telemetryService && !String(msg.action || '').startsWith('telemetry.')) {
        this.telemetryService.recordEvent({
          source: 'rpc',
          level: 'error',
          category: 'rpc_error',
          code: err?.code || 'RPC_ERROR',
          module: String(msg.action || 'rpc'),
          message: err?.message || 'RPC error',
          stack: err?.stack || '',
          meta: { action: String(msg.action || '') }
        });
      }
      client.send(
        JSON.stringify(
          createResponse(msg.id, false, null, {
            code: err.code || 'RPC_ERROR',
            message: err.message
          })
        )
      );
    }
  }

  async #dispatchRpc(client, action, payload) {
    switch (action) {
      case ACTIONS.CONNECTION_HANDSHAKE:
        return {
          protocolVersion: PROTOCOL_VERSION,
          hostVersion: HOST_VERSION,
          nodeId: this.configManager.get().nodeId,
          nodeName: this.configManager.get().nodeName,
          latestEventSeq: this.eventSeq
        };
      case ACTIONS.CONNECTION_PING:
        if (typeof payload.rttMs === 'number') client.rttMs = payload.rttMs;
        return { serverTs: Date.now(), latestEventSeq: this.eventSeq };
      case ACTIONS.CONNECTION_SYNC_SINCE: {
        const sinceSeq = Number(payload.lastSeq || 0);
        const missed = this.eventRing.filter((e) => e.seq > sinceSeq);
        const earliestSeq = this.eventRing.length > 0 ? this.eventRing[0].seq : this.eventSeq + 1;
        return {
          latestEventSeq: this.eventSeq,
          events: missed,
          truncated: sinceSeq < this.eventSeq && (this.eventRing.length === 0 || sinceSeq < earliestSeq - 1)
        };
      }
      case ACTIONS.CONNECTION_PAIRING_INFO:
        return this.getPairingInfo();
      case ACTIONS.NODE_GET_INFO:
        return {
          node: this.db.getNode(this.configManager.get().nodeId),
          pairing: this.getPairingInfo()
        };

      // Workspace
      case ACTIONS.WORKSPACE_GET_TREE: {
        const tree = this.workspace.getTree();
        return this.permissionGuard?.filterTreeForIsolation
          ? this.permissionGuard.filterTreeForIsolation(tree, this.workspace.getRoot())
          : tree;
      }
      case ACTIONS.WORKSPACE_READ_FILE:
        this.permissionGuard?.assertFileNotIsolated?.(
          client.role || 'pc-ide',
          payload.path,
          `workspace.readFile(${payload.path})`,
          { workspaceRoot: this.workspace.getRoot() }
        );
        return this.workspace.readFile(payload.path);
      case ACTIONS.WORKSPACE_PREVIEW_FILE:
        this.permissionGuard?.assertFileNotIsolated?.(
          client.role || 'pc-ide',
          payload.path,
          `workspace.previewFile(${payload.path})`,
          { workspaceRoot: this.workspace.getRoot() }
        );
        return this.workspace.previewFile(payload.path);
      case ACTIONS.WORKSPACE_REVEAL_IN_FOLDER:
        if (payload?.path) {
          this.permissionGuard?.assertFileNotIsolated?.(
            client.role || 'pc-ide',
            payload.path,
            `workspace.revealInFolder(${payload.path})`,
            { workspaceRoot: this.workspace.getRoot() }
          );
        }
        return this.workspace.revealInFolder(payload?.path || '');
      case ACTIONS.WORKSPACE_OPEN_EXTERNAL: {
        if (payload?.path) {
          this.permissionGuard?.assertFileNotIsolated?.(
            client.role || 'pc-ide',
            payload.path,
            `workspace.openExternal(${payload.path})`,
            { workspaceRoot: this.workspace.getRoot() }
          );
        }
        const loopbackPort = this.loopbackHttpServer?.address()?.port || null;
        const siteBaseUrl = loopbackPort ? `http://127.0.0.1:${loopbackPort}` : '';
        const res = await this.workspace.openExternal(payload?.path || '', {
          autoEnsureLauncher: Boolean(payload?.autoEnsureLauncher),
          pluginId: payload?.pluginId || 'ide',
          clientWillOpenUrl: Boolean(payload?.clientWillOpenUrl),
          siteBaseUrl
        });
        if (Array.isArray(res?.generatedFiles)) {
          for (const gf of res.generatedFiles) {
            this.emitEvent(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              path: gf.path,
              action: gf.action,
              pluginId: gf.pluginId
            });
          }
        }
        return res;
      }
      case ACTIONS.WORKSPACE_WRITE_FILE: {
        if (payload.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            `workspace.writeFile(${payload.path})`
          );
        }
        this.permissionGuard?.assertFileNotIsolated?.(
          client.role || 'pc-ide',
          payload.path,
          `workspace.writeFile(${payload.path})`,
          { sessionId: payload.sessionId || null, workspaceRoot: this.workspace.getRoot() }
        );
        this.permissionGuard?.assertWorkspaceWriteAllowed?.(
          'pc-ide',
          `workspace.writeFile(${payload.path})`,
          payload.sessionId || null
        );
        const res = this.workspace.writeFile(payload.path, payload.content, payload.actor || client.role);
        this.emitEvent('workspace.changed', res);
        return res;
      }
      case ACTIONS.WORKSPACE_GET_DIFF:
        this.permissionGuard?.assertFileNotIsolated?.(
          client.role || 'pc-ide',
          payload.path,
          `workspace.getDiff(${payload.path})`,
          { workspaceRoot: this.workspace.getRoot() }
        );
        return this.workspace.getDiff(payload.path);
      case ACTIONS.WORKSPACE_SET_ROOT: {
        if (payload.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            'workspace.setRoot'
          );
        }
        const root = this.workspace.setRoot(payload.rootDir, {
          createIfMissing: Boolean(payload.createIfMissing)
        });
        this.configManager.update({ workspaceRoot: root });
        if (payload.sessionId) {
          const updatedSession = this.db.updateSession(payload.sessionId, { workspacePath: root });
          if (updatedSession) {
            this.emitEvent('session.updated', { session: updatedSession });
          }
        }
        this.emitEvent('workspace.changed', { rootDir: root, action: 'root_changed' });
        return { rootDir: root };
      }
      case ACTIONS.WORKSPACE_PICK_FOLDER: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端弹出文件夹选择对话框');
        }
        return await this.workspace.pickFolderDialog(payload.initialDir || null);
      }
      case ACTIONS.WORKSPACE_BROWSE_DIRS: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端浏览磁盘目录');
        }
        return this.workspace.listLocalDirectories(payload?.dir || null);
      }
      case ACTIONS.WORKSPACE_CREATE_SUBDIR: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端新建磁盘目录');
        }
        return this.workspace.createLocalSubdir(payload?.parentDir || '', payload?.folderName || '');
      }
      case ACTIONS.WORKSPACE_RENAME_FOLDER: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端重命名磁盘文件夹');
        }
        this.permissionGuard?.assertWorkspaceWriteAllowed?.(
          'pc-ide',
          'workspace.renameFolder',
          payload.sessionId || null
        );
        const res = this.branchDispatcher.renameWorkspaceGroup({
          workspacePath: payload.workspacePath,
          newName: payload.newName,
          protectedRoots: [PROJECT_ROOT, PC_IDE_ROOT]
        });
        if (res.renamed && res.activeRootDir) {
          this.configManager.update({ workspaceRoot: res.activeRootDir });
        }
        return res;
      }
      case ACTIONS.WORKSPACE_COMPLETED_ARCHIVE_GET: {
        const archiveRoot = this.configManager.getCompletedArchiveRoot();
        const driveLabel = path.parse(archiveRoot).root || archiveRoot;
        return {
          archiveRoot,
          exists: fs.existsSync(archiveRoot),
          driveLabel
        };
      }
      case ACTIONS.WORKSPACE_COMPLETED_ARCHIVE_SET: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改已完成收纳目录');
        }
        const archiveRoot = this.configManager.setCompletedArchiveRoot(payload?.archiveRoot || '');
        const driveLabel = path.parse(archiveRoot).root || archiveRoot;
        return {
          archiveRoot,
          exists: fs.existsSync(archiveRoot),
          driveLabel
        };
      }
      case ACTIONS.WORKSPACE_STOW_COMPLETED_FOLDER: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端收纳已完成会话文件夹');
        }
        this.permissionGuard?.assertWorkspaceWriteAllowed?.(
          'pc-ide',
          'workspace.stowCompletedFolder',
          payload?.sessionId || null
        );
        const archiveRoot = payload?.archiveRoot
          ? this.configManager.setCompletedArchiveRoot(payload.archiveRoot)
          : this.configManager.getCompletedArchiveRoot();
        const res = this.branchDispatcher.stowCompletedWorkspaceGroup({
          workspacePath: payload?.workspacePath,
          archiveRoot,
          fallbackRootDir: path.join(PROJECT_ROOT, 'demo-workspace'),
          protectedRoots: [PROJECT_ROOT, PC_IDE_ROOT]
        });
        if (res.activeRootDir) {
          this.configManager.update({ workspaceRoot: res.activeRootDir });
        }
        return res;
      }
      case ACTIONS.WORKSPACE_RESTORE_COMPLETED_FOLDER: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端恢复已完成会话文件夹');
        }
        this.permissionGuard?.assertWorkspaceWriteAllowed?.(
          'pc-ide',
          'workspace.restoreCompletedFolder',
          payload?.sessionId || null
        );
        return this.branchDispatcher.restoreCompletedWorkspaceGroup({
          workspacePath: payload?.workspacePath,
          moveBack: payload?.moveBack !== false,
          protectedRoots: [PROJECT_ROOT, PC_IDE_ROOT]
        });
      }
      case ACTIONS.WORKSPACE_OPEN_PATH_IN_EXPLORER: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端打开系统文件夹');
        }
        const rawTarget = String(payload?.path || '').trim() || this.configManager.getCompletedArchiveRoot();
        const resolvedTarget = path.resolve(rawTarget);
        const archiveRoot = this.configManager.getCompletedArchiveRoot();
        const normPath = (p) => {
          const r = path.resolve(String(p || '').trim()).replace(/[\\/]+$/, '');
          return process.platform === 'win32' ? r.toLowerCase() : r;
        };
        const normTarget = normPath(resolvedTarget);
        const normArchive = normPath(archiveRoot);
        const knownPaths = new Set(
          this.db
            .listSessions()
            .map((s) => s.workspacePath)
            .filter(Boolean)
            .map((p) => normPath(p))
        );
        const insideArchive = normTarget === normArchive || normTarget.startsWith(`${normArchive}${path.sep.toLowerCase()}`);
        const isActiveRoot = normTarget === normPath(this.workspace.getRoot());
        if (!insideArchive && !knownPaths.has(normTarget) && !isActiveRoot) {
          throw new Error('安全拦截：仅允许打开已完成收纳目录或已登记的会话工作目录');
        }
        return this.workspace.openPathInExplorer(resolvedTarget, {
          createIfMissing: normTarget === normArchive
        });
      }
      case ACTIONS.WORKSPACE_MODE_GET: {
        const sid = payload?.sessionId || null;
        if (this.permissionGuard?.getWorkspaceModeState) {
          return this.permissionGuard.getWorkspaceModeState(sid);
        }
        const defaultMode = this.configManager.getWorkspaceMode();
        return { mode: defaultMode, defaultMode, isFromDefault: true, sessionId: sid };
      }
      case ACTIONS.WORKSPACE_MODE_SET: {
        const sid = payload?.sessionId || null;
        const modeState = this.permissionGuard?.setWorkspaceMode
          ? this.permissionGuard.setWorkspaceMode(payload.mode, sid)
          : (() => {
              const mode = this.configManager.setWorkspaceMode(payload.mode);
              return { mode, defaultMode: mode, isFromDefault: true, sessionId: sid };
            })();
        this.emitEvent(EVENTS.WORKSPACE_MODE_UPDATED, modeState);
        return modeState;
      }

      // Sessions & Shared Context
      case ACTIONS.SESSION_LIST:
        return this.branchDispatcher.listSessions();
      case ACTIONS.SESSION_CREATE: {
        const session = this.branchDispatcher.createSession(payload);
        if (session?.workspacePath) {
          this.configManager.update({ workspaceRoot: session.workspacePath });
        }
        return session;
      }
      case ACTIONS.SESSION_GET:
        return this.branchDispatcher.getSessionDetail(payload.sessionId);
      case ACTIONS.SESSION_UPDATE:
        return this.branchDispatcher.updateSessionMeta(payload.sessionId, {
          title: payload.title,
          status: payload.status
        });
      case ACTIONS.SESSION_SET_ISOLATION: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端开关会话隔绝保护');
        }
        return this.branchDispatcher.setSessionIsolation(payload.sessionId, Boolean(payload.isolated));
      }
      case ACTIONS.SESSION_UPDATE_CONTEXT: {
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload.sessionId,
          'session.updateContext'
        );
        const updatedSession = this.sharedContextStore.updateContext(payload.sessionId, payload.patch || {});
        this.emitEvent(EVENTS.SESSION_UPDATED, { session: updatedSession });
        return updatedSession;
      }
      case ACTIONS.SESSION_SWITCH_AGENT:
        return this.branchDispatcher.switchAgent(payload.sessionId, payload.targetPluginId, payload.reason);
      case ACTIONS.SESSION_HANDOFF_HISTORY: {
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload.sessionId,
          'session.getHandoffHistory'
        );
        const s = this.db.getSession(payload.sessionId);
        if (!s) throw new Error(`Session not found: ${payload.sessionId}`);
        return s.sharedContext?.handoffLogs || [];
      }
      case ACTIONS.SESSION_DELETE:
        return this.branchDispatcher.deleteSession(payload.sessionId);
      case ACTIONS.SESSION_DUPLICATE:
        return this.branchDispatcher.duplicateSession({
          sessionId: payload.sessionId,
          title: payload.title || null
        });
      case ACTIONS.SESSION_FORK:
        return this.branchDispatcher.forkSession({
          sessionId: payload.sessionId,
          upToMessageId: payload.upToMessageId || null,
          branchName: payload.branchName || null,
          title: payload.title || null
        });
      case ACTIONS.SESSION_ROLLBACK_PREVIEW:
        return this.branchDispatcher.previewRollbackLastTurn(
          payload.sessionId,
          payload.messageId || null
        );
      case ACTIONS.SESSION_ROLLBACK_LAST_TURN:
        return this.branchDispatcher.rollbackLastTurn(payload.sessionId, {
          messageId: payload.messageId || null,
          restoreFiles: payload.restoreFiles !== false
        });
      case ACTIONS.SESSION_SYNC_HIERARCHY_VIEW:
        return this.branchDispatcher.syncHierarchyView(payload.sessionId, {
          previousSessionId: payload.previousSessionId || null,
          collapseNow: Boolean(payload.collapseNow)
        });
      case ACTIONS.SESSION_DELETE_WORKSPACE_GROUP: {
        if (payload.deleteOnDisk && client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端删除磁盘目录');
        }
        if (payload.deleteOnDisk) {
          this.permissionGuard?.assertWorkspaceWriteAllowed?.(
            'pc-ide',
            'workspace.deleteOnDisk',
            payload.sessionId || null
          );
        }
        const res = this.branchDispatcher.deleteWorkspaceGroup({
          workspacePath: payload.workspacePath,
          deleteOnDisk: Boolean(payload.deleteOnDisk),
          fallbackRootDir: path.join(PROJECT_ROOT, 'demo-workspace'),
          protectedRoots: [PROJECT_ROOT, PC_IDE_ROOT]
        });
        if (res.deletedOnDisk && res.activeRootDir) {
          this.configManager.update({ workspaceRoot: res.activeRootDir });
        }
        return res;
      }

      // Tasks
      case ACTIONS.TASK_DISPATCH:
        return this.branchDispatcher.dispatchTask(payload.sessionId, payload);
      case ACTIONS.TASK_CANCEL:
        return this.branchDispatcher.cancelTask(payload.taskId);
      case ACTIONS.TASK_LIST: {
        if (payload.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            'task.list'
          );
        }
        const list = this.db.listTasks(payload.sessionId || null, payload.limit || 50);
        return payload.sessionId
          ? list
          : list.filter((t) => !this.permissionGuard?.isSessionIsolated?.(t.sessionId));
      }
      case ACTIONS.TASK_GET: {
        const t = this.db.getTask(payload.taskId);
        if (t?.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            t.sessionId,
            `task.get(${payload.taskId})`
          );
        }
        return t;
      }
      case ACTIONS.TASK_RECOMMEND_AGENT:
        return this.branchDispatcher.recommendAgent(payload.prompt);
      case ACTIONS.TASK_REVIEW:
        return this.branchDispatcher.reviewTask(payload.sessionId, payload);
      case ACTIONS.TASK_RETRY_SUBTASK:
        return this.branchDispatcher.retrySubtask(payload.sessionId, payload);
      case ACTIONS.WATCHDOG_CHECK_NOW:
        return this.branchDispatcher.inspectTaskNow(payload.taskId);
      case ACTIONS.WATCHDOG_RESPOND:
        return this.branchDispatcher.respondWatchdogAlert({
          alertId: payload.alertId,
          action: payload.action
        });

      // Messages
      case ACTIONS.MESSAGE_LIST:
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload.sessionId,
          'message.list'
        );
        return this.db.listMessages(payload.sessionId, payload.limit || 200);
      case ACTIONS.MESSAGE_SEARCH: {
        if (payload.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            'message.search'
          );
        }
        const hits = this.db.searchMessages(payload.query || '', payload.sessionId || null);
        return payload.sessionId
          ? hits
          : hits.filter((m) => !this.permissionGuard?.isSessionIsolated?.(m.sessionId));
      }

      // Plugins
      case ACTIONS.PLUGIN_CATALOG:
        return this.pluginRuntime.getCatalog();
      case ACTIONS.PLUGIN_LIST:
        return this.pluginRuntime.listInstalled();
      case ACTIONS.PLUGIN_INSTALL:
        return this.pluginRuntime.install(payload.pluginId);
      case ACTIONS.PLUGIN_START:
        return this.pluginRuntime.start(payload.pluginId);
      case ACTIONS.PLUGIN_STOP:
        return this.pluginRuntime.stop(payload.pluginId);
      case ACTIONS.PLUGIN_UNINSTALL:
        return this.pluginRuntime.uninstall(payload.pluginId);
      case ACTIONS.PLUGIN_CHECK_VERSION:
        return this.pluginRuntime.checkVersion(payload.pluginId);
      case ACTIONS.PLUGIN_UPDATE_PERMISSIONS:
        return this.pluginRuntime.updatePermissions(payload.pluginId, payload.permissions);
      case ACTIONS.PLUGIN_TEST_ISOLATION:
        return this.pluginRuntime.testIsolation(payload.pluginId, payload.capability);
      case ACTIONS.PLUGIN_CREATE_CUSTOM: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端创建自定义 CLI 插件');
        }
        const created = await this.pluginRuntime.createCustomCliPlugin(payload || {});
        if (payload?.initialModelConfig && typeof payload.initialModelConfig === 'object' && created?.id) {
          this.configManager.updateAgentModelConfig(created.id, payload.initialModelConfig);
          this.emitEvent('plugin.updated', { action: 'model_updated', pluginId: created.id });
        }
        return created;
      }
      case ACTIONS.PLUGIN_UPDATE_CUSTOM: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改自定义 CLI 插件');
        }
        const updatedPlugin = await this.pluginRuntime.updateCustomCliPlugin(payload?.pluginId, payload || {});
        const targetPid = updatedPlugin?.id || payload?.pluginId || payload?.id;
        if (payload?.initialModelConfig && typeof payload.initialModelConfig === 'object' && targetPid) {
          this.configManager.updateAgentModelConfig(targetPid, payload.initialModelConfig);
          this.emitEvent('plugin.updated', { action: 'model_updated', pluginId: targetPid });
        }
        return updatedPlugin;
      }

      // Application Plugins
      case ACTIONS.APP_PLUGIN_LIST:
        return this.appPluginManager ? this.appPluginManager.list() : [];
      case ACTIONS.APP_PLUGIN_CREATE:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端创建应用插件');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.create(payload || {});
      case ACTIONS.APP_PLUGIN_IMPORT_DIR:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端导入本地插件目录');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.importLocalDir(payload || {});
      case ACTIONS.APP_PLUGIN_UPDATE:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端修改应用插件');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.update(payload?.pluginId, payload || {});
      case ACTIONS.APP_PLUGIN_TOGGLE:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端启停应用插件');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.toggle(payload?.pluginId, payload?.enabled);
      case ACTIONS.APP_PLUGIN_DELETE:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端删除应用插件');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.delete(payload?.pluginId);
      case ACTIONS.APP_PLUGIN_REPAIR:
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端修复应用插件');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        return this.appPluginManager.repair(payload?.pluginId || null, {
          forceEnable: payload?.forceEnable !== false
        });
      case ACTIONS.APP_PLUGIN_OPEN_DIR: {
        if (client.role !== 'pc-ide') throw new Error('仅支持在 PC IDE 本地端打开插件目录');
        if (!this.appPluginManager) throw new Error('AppPluginManager is not initialized');
        const plugin = this.appPluginManager.get(payload?.pluginId);
        if (!plugin || !plugin.pluginDir) throw new Error('该应用插件无本地文件夹（外部 URL 模式）');
        return this.workspace.openPathInExplorer(plugin.pluginDir, { createIfMissing: true });
      }

      // Agent Models & Auth Modes
      case ACTIONS.AGENT_MODELS_LIST: {
        const extraIds = this.pluginRuntime.listInstalled().map((p) => p.id);
        return this.configManager.getSanitizedAgentModels(extraIds);
      }
      case ACTIONS.AGENT_MODEL_UPDATE: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改 Agent 模型配置');
        }
        if (!payload.pluginId) throw new Error('pluginId is required');
        const updated = this.configManager.updateAgentModelConfig(payload.pluginId, payload);
        this.emitEvent('plugin.updated', { action: 'model_updated', pluginId: payload.pluginId });
        return updated;
      }
      case ACTIONS.AGENT_MODELS_FETCH: {
        const pluginId = payload.pluginId;
        if (!pluginId) throw new Error('pluginId is required');
        const current = this.configManager.getAgentModelConfig(pluginId);
        if (!current) throw new Error(`Unsupported agent plugin: ${pluginId}`);

        const rawInputBase = String(payload.baseUrl || current.thirdPartyBaseUrl || '').trim();
        if (!rawInputBase) {
          throw new Error('请先填写第三方 API Base URL');
        }
        const normalizedInputBase = normalizeBaseUrl(rawInputBase);
        const apiKey = String(payload.apiKey || current.thirdPartyApiKey || '').trim();
        const localEndpoint = isLocalBaseUrl(normalizedInputBase);
        if (!apiKey && !localEndpoint) {
          throw new Error('请先输入第三方 API Key 后再拉取可用模型');
        }

        const targetProtocol = normalizeApiProtocol(payload.apiProtocol, current.apiProtocol || 'openai_chat');
        this.permissionGuard?.assertNetworkEndpointAllowed?.(
          pluginId,
          normalizedInputBase,
          'agent.fetchModels',
          payload.sessionId || null
        );
        const fetched = await fetchRealModels({
          rawBase: normalizedInputBase,
          apiKey,
          apiProtocol: targetProtocol
        });
        const updatePatch = {
          authMode: 'third_party_api',
          apiProtocol: fetched.apiProtocol,
          baseUrl: fetched.normalizedBase,
          apiKey: payload.apiKey || undefined,
          discoveredModels: fetched.models,
          mergeDetectedSpecs: fetched.modelSpecs
        };

        const agentModels = this.configManager.updateAgentModelConfig(pluginId, updatePatch);
        this.emitEvent('plugin.updated', { action: 'model_updated', pluginId });
        return {
          ok: true,
          pluginId,
          apiProtocol: fetched.apiProtocol,
          sourceUrl: fetched.sourceUrl,
          normalizedBase: fetched.normalizedBase,
          count: fetched.models.length,
          detectedSpecsCount: Object.keys(fetched.modelSpecs || {}).length,
          models: fetched.models,
          agentModels
        };
      }

      case ACTIONS.MODEL_PROVIDERS_LIST: {
        const extraIds = this.pluginRuntime.listInstalled().map((p) => p.id);
        return {
          providers: this.configManager.getSanitizedModelProviders(),
          agentModels: this.configManager.getSanitizedAgentModels(extraIds)
        };
      }
      case ACTIONS.MODEL_PROVIDER_UPSERT: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改模型卡片配置');
        }
        const res = this.configManager.upsertModelProvider(payload || {});
        const extraIds = this.pluginRuntime.listInstalled().map((p) => p.id);
        this.emitEvent('plugin.updated', {
          action: 'model_provider_updated',
          providerId: res.provider.id
        });
        return {
          ok: true,
          provider: res.provider,
          providers: res.providers,
          agentModels: this.configManager.getSanitizedAgentModels(extraIds)
        };
      }
      case ACTIONS.MODEL_PROVIDER_DELETE: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端删除模型卡片');
        }
        if (!payload?.id) throw new Error('modelProvider id is required');
        const res = this.configManager.deleteModelProvider(payload.id);
        const extraIds = this.pluginRuntime.listInstalled().map((p) => p.id);
        this.emitEvent('plugin.updated', {
          action: 'model_provider_deleted',
          providerId: payload.id
        });
        return {
          ok: true,
          providers: res.providers,
          agentModels: this.configManager.getSanitizedAgentModels(extraIds)
        };
      }
      case ACTIONS.MODEL_PROVIDER_FETCH: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端拉取模型列表');
        }
        const existing = payload?.id ? this.configManager.getModelProviderRaw(payload.id) : null;
        const rawInputBase = String(payload?.baseUrl || existing?.baseUrl || '').trim();
        if (!rawInputBase) {
          throw new Error('请先填写第三方 API Base URL');
        }
        const normalizedInputBase = normalizeBaseUrl(rawInputBase);
        const apiKey = String(payload?.apiKey || existing?.apiKey || '').trim();
        const localEndpoint = isLocalBaseUrl(normalizedInputBase);
        if (!apiKey && !localEndpoint) {
          throw new Error('请先输入第三方 API Key 后再拉取可用模型');
        }
        const targetProtocol = normalizeApiProtocol(
          payload?.apiProtocol,
          existing?.apiProtocol || 'openai_chat'
        );
        this.permissionGuard?.assertNetworkEndpointAllowed?.(
          'model-provider',
          normalizedInputBase,
          'modelProvider.fetch',
          payload?.sessionId || null
        );
        const fetched = await fetchRealModels({
          rawBase: normalizedInputBase,
          apiKey,
          apiProtocol: targetProtocol
        });
        return {
          ok: true,
          apiProtocol: fetched.apiProtocol,
          sourceUrl: fetched.sourceUrl,
          normalizedBase: fetched.normalizedBase,
          count: fetched.models.length,
          models: fetched.models,
          modelSpecs: fetched.modelSpecs
        };
      }

      case ACTIONS.CODEX_CLI_CHECK: {
        const cliPath =
          typeof payload?.cliPath === 'string' ? payload.cliPath : this.configManager.getCodexCliPath();
        const probe = await detectCodexCli(cliPath, { cliToolsDir: this.pluginRuntime.cliToolsDir });
        if (payload?.checkUpdate) {
          const upd = await checkCliLatestVersion('codex', {
            currentVersion: probe.parsedVersion || probe.version || '',
            cliToolsDir: this.pluginRuntime.cliToolsDir,
            forceRefresh: Boolean(payload?.forceRefresh)
          });
          return {
            ...probe,
            latestVersion: upd.latestVersion || '',
            updateAvailable: Boolean(upd.updateAvailable),
            checkedAt: upd.checkedAt || Date.now(),
            updateError: upd.error || ''
          };
        }
        return probe;
      }
      case ACTIONS.AGENT_CLI_CHECK: {
        const pid = String(payload?.pluginId || 'codex').trim().toLowerCase();
        const cfg = this.configManager.getAgentModelConfig?.(pid);
        const record = this.db.getPlugin(pid);
        const cliConfig = record?.manifest?.cliConfig || payload?.cliConfig || null;
        const cliPath = typeof payload?.cliPath === 'string' ? payload.cliPath : cfg?.cliPath || '';
        const probe = await detectAgentCli(pid, cliPath, {
          cliConfig,
          cliToolsDir: this.pluginRuntime.cliToolsDir
        });
        if (payload?.checkUpdate && getManagedCliSpec(pid)) {
          const upd = await checkCliLatestVersion(pid, {
            currentVersion: probe.parsedVersion || probe.version || '',
            cliToolsDir: this.pluginRuntime.cliToolsDir,
            forceRefresh: Boolean(payload?.forceRefresh)
          });
          return {
            ...probe,
            latestVersion: upd.latestVersion || '',
            updateAvailable: Boolean(upd.updateAvailable),
            checkedAt: upd.checkedAt || Date.now(),
            updateError: upd.error || ''
          };
        }
        return probe;
      }
      case ACTIONS.AGENT_CLI_SCAN_ALL:
        return await this.pluginRuntime.scanAllClis({ checkUpdates: Boolean(payload?.checkUpdates) });
      case ACTIONS.AGENT_CLI_CHECK_UPDATES:
        return await this.pluginRuntime.checkCliUpdates(payload?.pluginId || null, {
          forceRefresh: payload?.forceRefresh !== false
        });
      case ACTIONS.AGENT_CLI_INSTALL: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端安装或更新 CLI');
        }
        return await this.pluginRuntime.installAgentCli(payload?.pluginId, {
          version: payload?.version || 'latest',
          npmPackage: payload?.npmPackage || '',
          binName: payload?.binName || '',
          displayName: payload?.displayName || ''
        });
      }

      // Execution Policy & Approval
      case ACTIONS.POLICY_GET: {
        const sid = payload?.sessionId || null;
        if (this.permissionGuard?.getPolicyState) {
          return this.permissionGuard.getPolicyState(sid);
        }
        const defaultMode = this.configManager.getExecutionPolicy();
        return { mode: defaultMode, defaultMode, isFromSettings: true, sessionId: sid };
      }
      case ACTIONS.POLICY_SET: {
        const sid = payload?.sessionId || null;
        const applyGlobal = Boolean(payload?.applyGlobal);
        let stateRes;
        if (this.permissionGuard?.setPolicy) {
          stateRes = this.permissionGuard.setPolicy(payload.mode, sid, { applyGlobal });
        } else {
          const mode = this.configManager.setExecutionPolicy(payload.mode);
          stateRes = { mode, defaultMode: mode, isFromSettings: true, sessionId: sid };
        }
        this.emitEvent('policy.updated', stateRes);
        return stateRes;
      }
      case ACTIONS.POLICY_APPROVAL_RESPOND: {
        if (!this.permissionGuard) {
          throw new Error('PermissionGuard is not initialized');
        }
        const approvalRes = this.permissionGuard.resolveApproval(
          payload.approvalId,
          Boolean(payload.approved),
          payload.reason || '',
          { scope: payload?.scope || 'once' }
        );
        if (approvalRes?.policyState) {
          this.emitEvent('policy.updated', approvalRes.policyState);
        }
        return approvalRes;
      }

      // Concurrency Speed
      case ACTIONS.SPEED_GET:
        return this.branchDispatcher.getConcurrencyState();
      case ACTIONS.SPEED_SET: {
        const speedState = this.branchDispatcher.setConcurrency(payload.concurrency);
        this.emitEvent('speed.updated', speedState);
        return speedState;
      }

      // Integrated Terminal Shell
      case ACTIONS.TERMINAL_SHELL_GET:
        return {
          shell: this.configManager.getTerminalShell(),
          shells: detectAvailableTerminalShells()
        };
      case ACTIONS.TERMINAL_SHELL_SET: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改终端 Shell 设置');
        }
        const shell = this.configManager.setTerminalShell(payload?.shell);
        this.db.addAuditLog({
          nodeId: this.configManager.get().nodeId,
          action: 'terminal.setShell',
          severity: 'info',
          detail: { shell }
        });
        return {
          shell,
          shells: detectAvailableTerminalShells()
        };
      }

      // Desktop
      case ACTIONS.DESKTOP_CAPTURE_ONCE:
        return this.desktopCapture.captureOnce(payload);
      case ACTIONS.DESKTOP_SUBSCRIBE:
        return this.desktopCapture.subscribe(client.id, payload);
      case ACTIONS.DESKTOP_UNSUBSCRIBE:
        return this.desktopCapture.unsubscribe(client.id);
      case ACTIONS.DESKTOP_SET_CONFIG:
        return this.desktopCapture.setConfig(payload);

      // Monitor
      case ACTIONS.MONITOR_GET_SNAPSHOT:
        return this.monitorService.getSnapshot();
      case ACTIONS.MONITOR_GET_LLM_STATS:
        return this.monitorService.getLlmStats();
      case ACTIONS.MONITOR_PROBE_RELAY: {
        const llmCfg = this.configManager.get().llm || {};
        const probeTargetUrl = String(
          llmCfg.relayProbeUrl || (llmCfg.apiKey ? llmCfg.baseUrl || 'https://api.deepseek.com' : '')
        ).trim();
        if (probeTargetUrl) {
          this.permissionGuard?.assertNetworkEndpointAllowed?.(
            'pc-ide',
            probeTargetUrl,
            'monitor.probeRelay',
            payload?.sessionId || null
          );
        }
        return this.monitorService.probeRelay();
      }
      case ACTIONS.MONITOR_UPDATE_CONFIG: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改模型与中继配置');
        }
        const patch = {};
        if (payload?.llm && typeof payload.llm === 'object') {
          const llmPatch = {};
          for (const k of ['demoMode', 'baseUrl', 'model', 'apiKey', 'relayProbeUrl', 'monthlyBudgetUsd']) {
            if (payload.llm[k] !== undefined) llmPatch[k] = payload.llm[k];
          }
          patch.llm = llmPatch;
        }
        if (payload?.relay && typeof payload.relay === 'object') {
          const relayPatch = {};
          for (const k of ['enabled', 'url', 'nodeId', 'secret']) {
            if (payload.relay[k] !== undefined) relayPatch[k] = payload.relay[k];
          }
          patch.relay = relayPatch;
        }
        const updated = this.configManager.update(patch);
        if (patch.relay && this.relayClient) {
          this.relayClient.configure(updated.relay);
        }
        return {
          llm: { ...updated.llm, apiKey: updated.llm.apiKey ? '***' : '' },
          relay: updated.relay
        };
      }
      case ACTIONS.BILLING_GET:
        return this.monitorService.getLlmStats().billing;
      case ACTIONS.BILLING_UPDATE: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改预算与模型单价');
        }
        this.configManager.updateBillingConfig(payload || {});
        const billing = this.monitorService.getLlmStats().billing;
        this.emitEvent(EVENTS.BILLING_UPDATED, { billing });
        return billing;
      }

      // Requirement Assistant Memory
      case ACTIONS.ASSISTANT_MEMORY_GET: {
        if (payload?.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            ACTIONS.ASSISTANT_MEMORY_GET
          );
        }
        return this.branchDispatcher.getAssistantMemory(payload?.sessionId || null);
      }
      case ACTIONS.ASSISTANT_HABIT_UPSERT: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端修改全局助手习惯');
        }
        return this.branchDispatcher.upsertAssistantHabit(payload || {});
      }
      case ACTIONS.ASSISTANT_HABIT_DELETE: {
        if (client.role !== 'pc-ide') {
          throw new Error('仅支持在 PC IDE 本地端删除全局助手习惯');
        }
        return this.branchDispatcher.deleteAssistantHabit(payload?.habitId);
      }
      case ACTIONS.ASSISTANT_REQ_UPSERT: {
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload?.sessionId,
          ACTIONS.ASSISTANT_REQ_UPSERT
        );
        return this.branchDispatcher.upsertAssistantRequirement(payload?.sessionId, payload || {});
      }
      case ACTIONS.ASSISTANT_REQ_SET_STATUS: {
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload?.sessionId,
          ACTIONS.ASSISTANT_REQ_SET_STATUS
        );
        return this.branchDispatcher.setAssistantRequirementStatus(
          payload?.sessionId,
          payload?.reqId,
          payload?.status
        );
      }
      case ACTIONS.ASSISTANT_REQ_DELETE: {
        this.permissionGuard?.assertSessionNotIsolated?.(
          client.role || 'pc-ide',
          payload?.sessionId,
          ACTIONS.ASSISTANT_REQ_DELETE
        );
        return this.branchDispatcher.deleteAssistantRequirement(payload?.sessionId, payload?.reqId);
      }
      case ACTIONS.ASSISTANT_MEMORY_CONSOLIDATE: {
        if (payload?.sessionId) {
          this.permissionGuard?.assertSessionNotIsolated?.(
            client.role || 'pc-ide',
            payload.sessionId,
            ACTIONS.ASSISTANT_MEMORY_CONSOLIDATE
          );
        }
        return this.branchDispatcher.consolidateAssistantMemory(payload?.sessionId || null);
      }

      // Standalone Quick Chat (Pure Q&A, zero task/workspace side effects)
      case ACTIONS.QUICK_CHAT_ASK: {
        const chatId = String(payload?.chatId || `qchat-${crypto.randomUUID().slice(0, 8)}`).trim();
        return this.branchDispatcher.runQuickChat({
          chatId,
          prompt: payload?.prompt,
          history: Array.isArray(payload?.history) ? payload.history : [],
          preferredAgentId: payload?.preferredAgentId || null,
          webSearch: true,
          onDelta: (delta) => {
            if (delta) this.emitEvent(EVENTS.QUICK_CHAT_DELTA, { chatId, delta });
          },
          onStatus: (status) => {
            if (status) this.emitEvent(EVENTS.QUICK_CHAT_DELTA, { chatId, status });
          }
        });
      }
      case ACTIONS.QUICK_CHAT_CANCEL:
        return this.branchDispatcher.cancelQuickChat(payload?.chatId);

      // Audit
      case ACTIONS.AUDIT_LIST:
        return this.db.listAuditLogs(payload);

      // Beta Telemetry & Feedback (Zero PII, 5-minute rolling window)
      case ACTIONS.TELEMETRY_GET_CONFIG:
        return this.telemetryService?.getPublicConfig() || {
          enabled: false,
          autoReportErrors: false,
          endpointHost: '',
          recentErrorCount: 0,
          recentEventCount: 0,
          windowMinutes: 5
        };
      case ACTIONS.TELEMETRY_SET_CONFIG:
        return this.telemetryService?.updateSettings({
          autoReportErrors:
            payload?.autoReportErrors !== undefined ? Boolean(payload.autoReportErrors) : undefined
        }) || { enabled: false, autoReportErrors: false };
      case ACTIONS.TELEMETRY_REPORT_FRONTEND_ERROR: {
        const recorded = this.telemetryService?.ingestFrontendError(payload || {}) || null;
        return {
          recorded: Boolean(recorded),
          eventId: recorded?.id || '',
          config: this.telemetryService?.getPublicConfig() || null
        };
      }
      case ACTIONS.TELEMETRY_PREVIEW_FEEDBACK:
        return this.telemetryService?.buildFeedbackPayload({
          category: payload?.category,
          description: payload?.description,
          clientEvents: Array.isArray(payload?.clientEvents) ? payload.clientEvents : [],
          clientEnv: payload?.clientEnv || null
        }) || {
          type: 'feedback',
          category: 'other',
          description: '',
          env: {},
          events: [],
          reportedAt: Date.now()
        };
      case ACTIONS.TELEMETRY_SUBMIT_FEEDBACK:
        if (!this.telemetryService) {
          return { ok: false, delivered: false, error: 'Telemetry service unavailable' };
        }
        return this.telemetryService.submitFeedback({
          category: payload?.category,
          description: payload?.description,
          clientEvents: Array.isArray(payload?.clientEvents) ? payload.clientEvents : [],
          clientEnv: payload?.clientEnv || null
        });

      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  async start() {
    const cfg = this.configManager.get();

    this.httpsServer = https.createServer(
      { key: this.tlsCreds.key, cert: this.tlsCreds.cert },
      (req, res) => this.#handleHttpRequest(req, res)
    );

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

    const attachUpgrade = (srv, isLoopbackServer = false) => {
      srv.on('upgrade', (request, socket, head) => {
        let url;
        try {
          url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
        } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (url.pathname !== '/ws') {
          socket.destroy();
          return;
        }
        if (isLoopbackServer && request.headers.origin) {
          let originOk = false;
          try {
            const originUrl = new URL(request.headers.origin);
            const expectedPort = String(srv.address()?.port || cfg.loopbackHttpPort || '');
            originOk =
              (originUrl.hostname === '127.0.0.1' || originUrl.hostname === 'localhost') &&
              (!expectedPort || originUrl.port === expectedPort);
          } catch {
            originOk = false;
          }
          if (!originOk) {
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        }
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          const clientId = `ws-${crypto.randomUUID().slice(0, 8)}`;
          const queryToken = url.searchParams.get('token');
          const tokenMatches = Boolean(queryToken && queryToken === this.configManager.get().accessToken);
          const isLocal = Boolean(isLoopbackServer && url.searchParams.get('local') === '1');
          const authenticated = isLocal || tokenMatches;
          const client = this.#registerClient({
            clientId,
            isLocal,
            authenticated,
            sendFn: (str) => {
              if (ws.readyState === 1) ws.send(str);
            }
          });

          if (client.authenticated) {
            client.send(
              JSON.stringify({
                type: ENVELOPE_TYPES.AUTH_OK,
                protocolVersion: PROTOCOL_VERSION,
                hostVersion: HOST_VERSION,
                nodeId: this.configManager.get().nodeId,
                latestEventSeq: this.eventSeq
              })
            );
          }

          ws.on('message', (data) => {
            Promise.resolve(this.#handleMessage(client, data)).catch((err) => {
              this.db.addAuditLog({
                nodeId: this.configManager.get().nodeId,
                action: 'ws.handle_error',
                severity: 'error',
                detail: { clientId, error: err?.message || String(err) }
              });
            });
          });
          ws.on('close', () => this.#disconnectClient(clientId));
          ws.on('error', () => this.#disconnectClient(clientId));
        });
      });
    };

    attachUpgrade(this.httpsServer, false);

    await new Promise((resolve) => {
      this.httpsServer.listen(cfg.port, cfg.host, resolve);
    });

    if (cfg.enableLoopbackHttp) {
      this.loopbackHttpServer = http.createServer((req, res) => this.#handleHttpRequest(req, res));
      attachUpgrade(this.loopbackHttpServer, true);
      await new Promise((resolve) => {
        this.loopbackHttpServer.listen(cfg.loopbackHttpPort, cfg.loopbackHttpHost || '127.0.0.1', resolve);
      });
    }

    // Bind RelayClient virtual message handler (events flow strictly to authenticated relay:* clients in this.clients)
    if (this.relayClient) {
      this.relayClient.onVirtualMessage = (virtualClientId, rawPayload, replyFn) => {
        let client = this.clients.get(`relay:${virtualClientId}`);
        if (!client) {
          client = this.#registerClient({
            clientId: `relay:${virtualClientId}`,
            isLocal: false,
            authenticated: false,
            sendFn: (str) => replyFn(str)
          });
        }
        Promise.resolve(this.#handleMessage(client, rawPayload)).catch(() => {});
      };
      this.relayClient.onVirtualDisconnect = (virtualClientId) => {
        this.#disconnectClient(`relay:${virtualClientId}`);
      };
      this.relayClient.configure(cfg.relay);
    }

    this.monitorTimer = setInterval(() => {
      if (this.clients.size > 0) {
        this.emitEvent('monitor.snapshot', this.monitorService.getSnapshot());
      }
    }, 5000);

    return {
      httpsPort: this.httpsServer.address().port,
      loopbackHttpPort: this.loopbackHttpServer?.address()?.port || null
    };
  }

  /**
   * Serves a workspace file for either flat raw preview (/api/workspace/raw) or hierarchical site preview (/api/workspace/site/...).
   */
  #serveWorkspaceAsset(req, res, reqUrl, relParam, { allowDirectoryIndex = false, cookieScope = '' } = {}) {
    const remoteAddr = req.socket.remoteAddress || '';
    const isLoopback =
      remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    const expectedToken = this.configManager.get().accessToken;
    const tokenParam = reqUrl.searchParams.get('token') || '';
    let cookieToken = '';
    const cookieHeader = String(req.headers.cookie || '');
    if (cookieHeader) {
      for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx > 0 && part.slice(0, eqIdx).trim() === 'dsh_ws_token') {
          try {
            cookieToken = decodeURIComponent(part.slice(eqIdx + 1).trim());
          } catch {
            cookieToken = part.slice(eqIdx + 1).trim();
          }
          break;
        }
      }
    }
    if (!isLoopback && tokenParam !== expectedToken && cookieToken !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    try {
      const requested = String(relParam || '').trim() || (allowDirectoryIndex ? 'index.html' : '');
      let { target, relPath: cleanRel } = this.workspace.resolveSafePath(requested);
      if (allowDirectoryIndex && fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        const idxRel = cleanRel && cleanRel !== '.' ? `${cleanRel}/index.html` : 'index.html';
        ({ target, relPath: cleanRel } = this.workspace.resolveSafePath(idxRel));
      }
      if (!cleanRel || cleanRel === '.' || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      if (this.permissionGuard?.findIsolatedFileOwner?.(target, { workspaceRoot: this.workspace.getRoot() })) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('文件属于已隔绝会话，禁止读取或预览');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const fileName = path.basename(target);
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      };
      if (!isLoopback && cookieScope && tokenParam === expectedToken) {
        headers['Set-Cookie'] = `dsh_ws_token=${encodeURIComponent(expectedToken)}; Path=${cookieScope}; HttpOnly; SameSite=Lax`;
      }
      res.writeHead(200, headers);
      const stream = fs.createReadStream(target);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end('Internal Server Error');
      });
      stream.pipe(res);
    } catch {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
    }
  }

  async stop() {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.desktopCapture.shutdownWorker();
    this.relayClient?.stop();
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.close();
      }
      await new Promise((res) => this.wss.close(() => res()));
    }
    if (this.httpsServer) {
      await new Promise((res) => this.httpsServer.close(() => res()));
    }
    if (this.loopbackHttpServer) {
      await new Promise((res) => this.loopbackHttpServer.close(() => res()));
    }
  }
}
