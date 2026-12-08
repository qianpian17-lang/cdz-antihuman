import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VALID_REPORT_TYPES = new Set(['auto_error', 'feedback']);
const VALID_CATEGORIES = new Set(['crash', 'freeze', 'ui', 'suggestion', 'other']);
const VALID_STATUSES = new Set(['open', 'resolved', 'ignored']);
const VALID_ENV_KEYS = [
  'appVersion',
  'protocolVersion',
  'platform',
  'arch',
  'osRelease',
  'nodeVersion',
  'installId',
  'windowMinutes',
  'uptimeSec',
  'userAgentShort'
];
const VALID_META_KEYS = [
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
const AGGREGATE_WINDOW_MS = 24 * 60 * 60 * 1000;

function trimString(value, maxLen = 500) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\0/g, '').trim().slice(0, maxLen);
}

function sanitizeEnv(rawEnv) {
  const src = rawEnv && typeof rawEnv === 'object' ? rawEnv : {};
  const clean = {};
  for (const key of VALID_ENV_KEYS) {
    const val = src[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'number' && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
    } else {
      const s = trimString(val, 120);
      if (s) clean[key] = s;
    }
  }
  return clean;
}

function sanitizeMeta(rawMeta) {
  const src = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
  const clean = {};
  for (const key of VALID_META_KEYS) {
    const val = src[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'number' && Number.isFinite(val)) {
      clean[key] = val;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
    } else {
      const s = trimString(val, 120);
      if (s) clean[key] = s;
    }
  }
  return clean;
}

function sanitizeEvent(rawEvent) {
  const src = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const ts = Number(src.ts);
  const safeTs = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : Date.now();
  const levelRaw = trimString(src.level, 16).toLowerCase();
  const level = ['error', 'warn', 'info'].includes(levelRaw) ? levelRaw : 'error';
  return {
    id: trimString(src.id, 64) || `evt-${safeTs.toString(36)}`,
    ts: safeTs,
    source: trimString(src.source, 32) || 'unknown',
    level,
    category: trimString(src.category, 32) || 'runtime',
    code: trimString(src.code, 64),
    module: trimString(src.module, 80),
    message: trimString(src.message, 600),
    stack: trimString(src.stack, 1800),
    meta: sanitizeMeta(src.meta)
  };
}

export function sanitizeIncomingReport(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const typeRaw = trimString(src.type, 24);
  const type = VALID_REPORT_TYPES.has(typeRaw) ? typeRaw : 'feedback';
  const catRaw = trimString(src.category, 24);
  const category = VALID_CATEGORIES.has(catRaw) ? catRaw : (type === 'auto_error' ? 'crash' : 'other');
  const description = trimString(src.description, 1500);
  const fingerprint = trimString(src.fingerprint, 180);
  const env = sanitizeEnv(src.env);
  const rawEvents = Array.isArray(src.events) ? src.events.slice(-100) : [];
  const events = rawEvents.map((evt) => sanitizeEvent(evt));
  const reportedAtNum = Number(src.reportedAt);
  const reportedAt = Number.isFinite(reportedAtNum) && reportedAtNum > 0 ? Math.floor(reportedAtNum) : Date.now();

  return {
    type,
    category,
    description,
    fingerprint,
    env,
    events,
    reportedAt
  };
}

export class TelemetryStore {
  constructor({ dataDir, maxInMemory = 2000 } = {}) {
    if (!dataDir) {
      throw new Error('TelemetryStore requires dataDir');
    }
    this.dataDir = dataDir;
    this.filePath = path.join(this.dataDir, 'telemetry-reports.jsonl');
    this.maxInMemory = Math.max(100, Number(maxInMemory) || 2000);
    this.reports = [];
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.#loadFromDisk();
  }

  #loadFromDisk() {
    if (!fs.existsSync(this.filePath)) return;
    let raw = '';
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    const lines = raw.split(/\r?\n/);
    const parsed = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && typeof obj.id === 'string') {
          parsed.push(obj);
        }
      } catch {
        // Ignore corrupted partial line safely
      }
    }
    this.reports = parsed.slice(-this.maxInMemory);
  }

  #rewriteDisk() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const lines = this.reports.map((r) => JSON.stringify(r)).join('\n');
    const content = lines ? `${lines}\n` : '';
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  #appendDisk(record) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  count() {
    return this.reports.length;
  }

  ingest(raw = {}) {
    const clean = sanitizeIncomingReport(raw);
    const now = Date.now();

    if (clean.type === 'auto_error' && clean.fingerprint) {
      for (let i = this.reports.length - 1; i >= 0; i -= 1) {
        const existing = this.reports[i];
        if (
          existing.type === 'auto_error' &&
          existing.status === 'open' &&
          existing.fingerprint === clean.fingerprint &&
          now - (existing.lastSeenAt || existing.receivedAt || 0) <= AGGREGATE_WINDOW_MS
        ) {
          existing.occurrences = (Number(existing.occurrences) || 1) + 1;
          existing.lastSeenAt = now;
          existing.env = { ...existing.env, ...clean.env };
          if (clean.events.length > 0) {
            const seenIds = new Set((existing.events || []).map((e) => e.id));
            const merged = [...(existing.events || [])];
            for (const evt of clean.events) {
              if (!seenIds.has(evt.id)) {
                merged.push(evt);
                seenIds.add(evt.id);
              }
            }
            existing.events = merged.slice(-40);
          }
          this.#rewriteDisk();
          return { report: existing, aggregated: true };
        }
      }
    }

    const record = {
      id: `rpt-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      type: clean.type,
      category: clean.category,
      description: clean.description,
      fingerprint: clean.fingerprint,
      status: 'open',
      occurrences: 1,
      receivedAt: now,
      lastSeenAt: now,
      reportedAt: clean.reportedAt,
      env: clean.env,
      events: clean.events.slice(-40)
    };

    this.reports.push(record);
    if (this.reports.length > this.maxInMemory) {
      this.reports = this.reports.slice(-this.maxInMemory);
      this.#rewriteDisk();
    } else {
      this.#appendDisk(record);
    }
    return { report: record, aggregated: false };
  }

  list({ type = 'all', status = 'all', q = '', limit = 100 } = {}) {
    const now = Date.now();
    const dayAgo = now - AGGREGATE_WINDOW_MS;
    const summary = {
      total: this.reports.length,
      open: 0,
      resolved: 0,
      ignored: 0,
      autoErrors: 0,
      feedbacks: 0,
      last24h: 0
    };

    for (const r of this.reports) {
      if (r.status === 'resolved') summary.resolved += 1;
      else if (r.status === 'ignored') summary.ignored += 1;
      else summary.open += 1;
      if (r.type === 'auto_error') summary.autoErrors += 1;
      else summary.feedbacks += 1;
      if ((r.lastSeenAt || r.receivedAt || 0) >= dayAgo) summary.last24h += 1;
    }

    const typeFilter = trimString(type, 24).toLowerCase();
    const statusFilter = trimString(status, 24).toLowerCase();
    const query = trimString(q, 120).toLowerCase();
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 100));

    const filtered = [];
    for (let i = this.reports.length - 1; i >= 0; i -= 1) {
      const r = this.reports[i];
      if (typeFilter && typeFilter !== 'all' && r.type !== typeFilter) continue;
      if (statusFilter && statusFilter !== 'all' && r.status !== statusFilter) continue;
      if (query) {
        const haystack = [
          r.id,
          r.category,
          r.description,
          r.fingerprint,
          r.env?.appVersion,
          r.env?.platform,
          ...(r.events || []).map((e) => `${e.source} ${e.code} ${e.module} ${e.message}`)
        ]
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      filtered.push(r);
      if (filtered.length >= maxItems) break;
    }

    return { summary, items: filtered };
  }

  updateStatus(id, nextStatus) {
    const cleanId = trimString(id, 80);
    const status = trimString(nextStatus, 24).toLowerCase();
    if (!VALID_STATUSES.has(status)) {
      const err = new Error('Invalid report status');
      err.code = 'INVALID_STATUS';
      throw err;
    }
    const target = this.reports.find((r) => r.id === cleanId);
    if (!target) return null;
    target.status = status;
    target.updatedAt = Date.now();
    this.#rewriteDisk();
    return target;
  }

  deleteReport(id) {
    const cleanId = trimString(id, 80);
    const idx = this.reports.findIndex((r) => r.id === cleanId);
    if (idx < 0) return false;
    this.reports.splice(idx, 1);
    this.#rewriteDisk();
    return true;
  }
}
