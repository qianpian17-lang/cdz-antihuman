import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_VERSION, PROTOCOL_VERSION } from '../../../shared-protocol/protocol.js';

export const DIAGNOSTIC_WINDOW_MS = 5 * 60 * 1000;
const MAX_BUFFER_EVENTS = 100;
const AUTO_REPORT_DEDUPE_MS = 5 * 60 * 1000;
const AUTO_REPORT_MAX_PER_WINDOW = 6;
const POST_TIMEOUT_MS = 8_000;

const BENIGN_ERROR_CODES = new Set([
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'TASK_CANCELLED',
  'ABORT_ERR',
  'FORBIDDEN'
]);

const VALID_FEEDBACK_CATEGORIES = new Set(['crash', 'freeze', 'ui', 'suggestion', 'other']);
const ALLOWED_META_KEYS = [
  'action',
  'pluginId',
  'statusCode',
  'exitCode',
  'signal',
  'durationMs',
  'readyState',
  'protocol',
  'phase',
  'queued'
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getSafeUsername() {
  try {
    return os.userInfo()?.username || '';
  } catch {
    return process.env.USERNAME || process.env.USER || '';
  }
}

export function sanitizeTelemetryText(input, ctx = {}) {
  if (input === null || input === undefined) return '';
  let s = String(input).replace(/\0/g, '').trim();
  if (!s) return '';

  // 1. Replace configured workspace / app / home paths first (case-insensitive on Windows)
  const replacements = [];
  if (ctx.workspaceRoot) replacements.push([ctx.workspaceRoot, '<WORKSPACE>']);
  if (ctx.appRoot) replacements.push([ctx.appRoot, '<APP>']);
  const homeDir = ctx.homeDir || os.homedir();
  if (homeDir) replacements.push([homeDir, '<HOME>']);

  replacements.sort((a, b) => b[0].length - a[0].length);
  for (const [rawPath, tag] of replacements) {
    const variants = new Set([
      rawPath,
      rawPath.replace(/\\/g, '/'),
      rawPath.replace(/\//g, '\\')
    ]);
    for (const v of variants) {
      if (v && v.length >= 3) {
        s = s.replace(new RegExp(escapeRegExp(v), 'gi'), tag);
      }
    }
  }

  // 2. Generic user home directory paths on Windows / macOS / Linux
  s = s.replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s:"']+/gi, '<HOME>');
  s = s.replace(/(\/(?:Users|home)\/)[^/\s:"']+/g, '<HOME>');
  s = s.replace(/file:\/\/\/[^\s)]+/gi, (match) => {
    let cleaned = match;
    if (homeDir) {
      cleaned = cleaned.replace(new RegExp(escapeRegExp(homeDir.replace(/\\/g, '/')), 'gi'), '<HOME>');
    }
    return cleaned.replace(/([A-Za-z]:\/+Users\/+)[^/\s:"']+/gi, '<HOME>');
  });

  // 3. Credentials, API keys, Bearer tokens, URL basic auth & sensitive query parameters
  s = s.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1<REDACTED>@');
  s = s.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <REDACTED>');
  s = s.replace(/\b(?:sk|pk|rk|ak|ghp|gho|ghu|xoxb|xoxp|AIza)[A-Za-z0-9_-]{8,}\b/g, '<REDACTED_KEY>');
  s = s.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1$2<REDACTED>'
  );
  s = s.replace(
    /([?&](?:key|api_key|apikey|token|access_token|secret|password|auth)=)[^&\s#]+/gi,
    '$1<REDACTED>'
  );

  // 4. Emails & private LAN IPs
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
  s = s.replace(/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[0-1]))\.\d{1,3}\.\d{1,3}\b/g, '<LAN_IP>');

  // 5. Machine hostname and OS username (token-bounded to avoid corrupting common words)
  const host = String(ctx.hostname ?? os.hostname() ?? '').trim();
  if (host && host.length >= 3) {
    s = s.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(host)}(?![A-Za-z0-9_-])`, 'gi'), '<HOST>');
  }
  const user = String(ctx.username ?? getSafeUsername() ?? '').trim();
  if (user && user.length >= 3 && !['root', 'user', 'admin', 'node'].includes(user.toLowerCase())) {
    s = s.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(user)}(?![A-Za-z0-9_-])`, 'gi'), '<USER>');
  }

  return s.slice(0, 600);
}

export function sanitizeTelemetryStack(stack, ctx = {}) {
  if (!stack) return '';
  const lines = String(stack).replace(/\0/g, '').split(/\r?\n/).slice(0, 12);
  const cleaned = lines.map((line) => sanitizeTelemetryText(line, ctx).slice(0, 220)).filter(Boolean);
  return cleaned.join('\n').slice(0, 1800);
}

function sanitizeMeta(rawMeta, ctx = {}) {
  const src = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
  const clean = {};
  for (const key of ALLOWED_META_KEYS) {
    const val = src[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'number' && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
    } else {
      const text = sanitizeTelemetryText(String(val), ctx).slice(0, 100);
      if (text) clean[key] = text;
    }
  }
  return clean;
}

export class TelemetryService {
  constructor({
    configManager,
    workspaceRoot = '',
    appRoot = '',
    dataDir = '',
    fetchImpl = globalThis.fetch
  } = {}) {
    this.configManager = configManager;
    this.dataDir = dataDir || configManager?.dataDir || '';
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : null;
    this.sanitizeCtx = {
      workspaceRoot: String(workspaceRoot || '').trim(),
      appRoot: String(appRoot || '').trim(),
      homeDir: os.homedir(),
      hostname: os.hostname(),
      username: getSafeUsername()
    };
    this.events = [];
    this.lastAutoReportByFp = new Map();
    this.autoReportTimestamps = [];
    this.startedAt = Date.now();
  }

  setWorkspaceRoot(nextRoot) {
    this.sanitizeCtx.workspaceRoot = String(nextRoot || '').trim();
  }

  #getCfg() {
    if (this.configManager?.getTelemetryConfig) {
      return this.configManager.getTelemetryConfig();
    }
    return {
      enabled: true,
      autoReportErrors: true,
      endpoint: 'https://agent.qianxiang.site',
      installId: 'ephemeral'
    };
  }

  #pruneEvents(now = Date.now()) {
    const cutoff = now - DIAGNOSTIC_WINDOW_MS;
    if (this.events.length > 0) {
      this.events = this.events.filter((e) => e.ts >= cutoff);
    }
    if (this.events.length > MAX_BUFFER_EVENTS) {
      this.events = this.events.slice(-MAX_BUFFER_EVENTS);
    }
  }

  #normalizeEvent(raw = {}, now = Date.now()) {
    const rawTs = Number(raw.ts);
    const ts = Number.isFinite(rawTs) && rawTs > 0 && rawTs <= now + 60_000 ? Math.floor(rawTs) : now;
    const levelRaw = String(raw.level || 'error').trim().toLowerCase();
    const level = ['error', 'warn', 'info'].includes(levelRaw) ? levelRaw : 'error';
    const message = sanitizeTelemetryText(raw.message || raw.err?.message || '', this.sanitizeCtx);
    const stack = sanitizeTelemetryStack(raw.stack || raw.err?.stack || '', this.sanitizeCtx);
    return {
      id: typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `evt-${ts.toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      ts,
      source: sanitizeTelemetryText(raw.source || 'backend', this.sanitizeCtx).slice(0, 32) || 'backend',
      level,
      category: sanitizeTelemetryText(raw.category || 'runtime', this.sanitizeCtx).slice(0, 32) || 'runtime',
      code: sanitizeTelemetryText(raw.code || raw.err?.code || '', this.sanitizeCtx).slice(0, 64),
      module: sanitizeTelemetryText(raw.module || '', this.sanitizeCtx).slice(0, 80),
      message: message || '(no message)',
      stack,
      meta: sanitizeMeta(raw.meta, this.sanitizeCtx)
    };
  }

  recordEvent(raw = {}) {
    const now = Date.now();
    this.#pruneEvents(now);
    const evt = this.#normalizeEvent(raw, now);
    if (evt.ts < now - DIAGNOSTIC_WINDOW_MS) {
      return null;
    }
    this.events.push(evt);
    this.#pruneEvents(now);

    if (evt.level === 'error' && !BENIGN_ERROR_CODES.has(evt.code)) {
      void this.#maybeAutoReport(evt, now);
    }
    return evt;
  }

  ingestFrontendError(payload = {}) {
    return this.recordEvent({
      source: 'frontend',
      level: payload.level || 'error',
      category: payload.category || 'ui_runtime',
      code: payload.code || 'FRONTEND_ERROR',
      module: payload.module || 'pc-web',
      message: payload.message || '',
      stack: payload.stack || '',
      meta: payload.meta || {},
      ts: payload.ts
    });
  }

  getRecentEvents(now = Date.now()) {
    this.#pruneEvents(now);
    return this.events.map((e) => ({ ...e, meta: { ...(e.meta || {}) } }));
  }

  getEnvSnapshot(clientEnv = null) {
    const cfg = this.#getCfg();
    const snap = {
      appVersion: String(process.env.DSH_APP_VERSION || HOST_VERSION).trim() || HOST_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      platform: os.platform(),
      arch: os.arch(),
      osRelease: os.release(),
      nodeVersion: process.version,
      installId: cfg.installId,
      windowMinutes: 5,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000)
    };
    if (clientEnv && typeof clientEnv.userAgentShort === 'string' && clientEnv.userAgentShort.trim()) {
      snap.userAgentShort = sanitizeTelemetryText(clientEnv.userAgentShort, this.sanitizeCtx).slice(0, 80);
    }
    return snap;
  }

  getPublicConfig() {
    const cfg = this.#getCfg();
    const recent = this.getRecentEvents();
    let endpointHost = 'agent.qianxiang.site';
    try {
      endpointHost = new URL(cfg.endpoint).host;
    } catch {}
    return {
      enabled: cfg.enabled,
      autoReportErrors: cfg.autoReportErrors,
      endpointHost,
      recentErrorCount: recent.filter((e) => e.level === 'error').length,
      recentEventCount: recent.length,
      windowMinutes: 5
    };
  }

  updateSettings({ autoReportErrors } = {}) {
    if (this.configManager?.updateTelemetryConfig) {
      this.configManager.updateTelemetryConfig({ autoReportErrors });
    }
    return this.getPublicConfig();
  }

  #buildFingerprint(evt) {
    return [evt.source, evt.code || '', evt.module || '', (evt.message || '').slice(0, 120)]
      .join('|')
      .slice(0, 180);
  }

  async #postReport(reportPayload) {
    const cfg = this.#getCfg();
    if (!cfg.enabled || !cfg.endpoint || !this.fetchImpl) {
      return { delivered: false, reason: 'telemetry_disabled_or_no_fetch' };
    }
    const targetUrl = `${cfg.endpoint.replace(/\/+$/, '')}/api/telemetry/report`;
    try {
      const res = await this.fetchImpl(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reportPayload),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS)
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { delivered: false, status: res.status, error: json.error || `HTTP ${res.status}` };
      }
      return {
        delivered: true,
        reportId: json.reportId || '',
        aggregated: Boolean(json.aggregated)
      };
    } catch (err) {
      return {
        delivered: false,
        error: sanitizeTelemetryText(err?.message || 'network_error', this.sanitizeCtx)
      };
    }
  }

  async #maybeAutoReport(evt, now = Date.now()) {
    const cfg = this.#getCfg();
    if (!cfg.enabled || !cfg.autoReportErrors) return { skipped: 'disabled' };

    const fp = this.#buildFingerprint(evt);
    const lastSent = this.lastAutoReportByFp.get(fp) || 0;
    if (now - lastSent < AUTO_REPORT_DEDUPE_MS) {
      return { skipped: 'deduped' };
    }

    const cutoff = now - AUTO_REPORT_DEDUPE_MS;
    this.autoReportTimestamps = this.autoReportTimestamps.filter((ts) => ts > cutoff);
    if (this.autoReportTimestamps.length >= AUTO_REPORT_MAX_PER_WINDOW) {
      return { skipped: 'rate_limited' };
    }

    this.lastAutoReportByFp.set(fp, now);
    this.autoReportTimestamps.push(now);

    const reportPayload = {
      type: 'auto_error',
      category: 'crash',
      description: '',
      fingerprint: fp,
      reportedAt: now,
      env: this.getEnvSnapshot(),
      events: this.getRecentEvents(now).slice(-25)
    };
    return this.#postReport(reportPayload);
  }

  #mergeEventsWithClient(clientEvents = [], now = Date.now()) {
    const cutoff = now - DIAGNOSTIC_WINDOW_MS;
    const mergedMap = new Map();
    for (const evt of this.getRecentEvents(now)) {
      mergedMap.set(evt.id, evt);
    }
    if (Array.isArray(clientEvents)) {
      for (const raw of clientEvents.slice(-50)) {
        const normalized = this.#normalizeEvent(raw, now);
        if (normalized.ts < cutoff) continue;
        const dup = [...mergedMap.values()].some(
          (e) =>
            e.id === normalized.id ||
            (e.source === normalized.source &&
              e.message === normalized.message &&
              Math.abs(e.ts - normalized.ts) < 2_000)
        );
        if (!dup) {
          mergedMap.set(normalized.id, normalized);
        }
      }
    }
    return [...mergedMap.values()].sort((a, b) => a.ts - b.ts).slice(-60);
  }

  buildFeedbackPayload({ category = 'crash', description = '', clientEvents = [], clientEnv = null } = {}) {
    const now = Date.now();
    const catRaw = String(category || 'other').trim().toLowerCase();
    const safeCategory = VALID_FEEDBACK_CATEGORIES.has(catRaw) ? catRaw : 'other';
    const safeDesc = sanitizeTelemetryText(String(description || '').slice(0, 1500), this.sanitizeCtx);
    const events = this.#mergeEventsWithClient(clientEvents, now);
    return {
      type: 'feedback',
      category: safeCategory,
      description: safeDesc,
      fingerprint: '',
      reportedAt: now,
      env: this.getEnvSnapshot(clientEnv),
      events
    };
  }

  #saveOutboxFallback(payload) {
    if (!this.dataDir) return null;
    try {
      const outboxDir = path.join(this.dataDir, 'feedback-outbox');
      fs.mkdirSync(outboxDir, { recursive: true });
      const localId = `local-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
      const filePath = path.join(outboxDir, `${localId}.json`);
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
      return { localId, filePath };
    } catch {
      return null;
    }
  }

  async submitFeedback({ category = 'crash', description = '', clientEvents = [], clientEnv = null } = {}) {
    const payload = this.buildFeedbackPayload({ category, description, clientEvents, clientEnv });
    const postRes = await this.#postReport(payload);
    const cfg = this.getPublicConfig();
    if (postRes.delivered) {
      return {
        ok: true,
        delivered: true,
        reportId: postRes.reportId,
        eventCount: payload.events.length,
        endpointHost: cfg.endpointHost
      };
    }
    const localSaved = this.#saveOutboxFallback(payload);
    return {
      ok: true,
      delivered: false,
      savedLocally: Boolean(localSaved),
      reportId: localSaved?.localId || '',
      eventCount: payload.events.length,
      endpointHost: cfg.endpointHost,
      error: postRes.error || 'network_unreachable'
    };
  }
}
