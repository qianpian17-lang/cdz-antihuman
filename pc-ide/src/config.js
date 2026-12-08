import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampModelSpecLimits, parseTokenLimitValue } from './core/context-budget.js';
import { DEFAULT_BILLING_CONFIG, normalizeBillingConfig, sanitizeCustomPricesMap } from './core/model-pricing.js';
import { sanitizeAssistantHabits } from './core/assistant-memory.js';
import { normalizeTerminalShell } from './core/terminal-shell.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PC_IDE_ROOT = path.resolve(__dirname, '..');
export const PROJECT_ROOT = path.resolve(PC_IDE_ROOT, '..');

const VIRTUAL_IFACE_NAME_RE = /vethernet|wsl|hyper-v|vmware|virtualbox|loopback|npcap|docker|teredo|isatap/i;

function isPrivateLanIpv4(ip = '') {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  const parts = ip.split('.');
  if (parts[0] === '172') {
    const second = Number(parts[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

/**
 * 从网卡枚举中筛选并排序局域网 IPv4 地址：
 * 1) 当存在常规非 169.254.* IPv4 时过滤掉 APIPA 链路本地地址；
 * 2) 优先排列物理/私有局域网段，虚拟网卡靠后；
 * 3) 仅在无任何可用非 APIPA 地址时保留 169.254.* 作为最后兜底。
 */
export function selectLanIpv4Addresses(ifaces = {}) {
  const candidates = [];
  const seen = new Set();
  for (const [ifaceName, entries] of Object.entries(ifaces || {})) {
    for (const info of entries || []) {
      const family = info?.family === 'IPv4' || info?.family === 4;
      const ip = String(info?.address || '').trim();
      if (!family || info?.internal || !ip || seen.has(ip)) continue;
      seen.add(ip);
      const isApipa = ip.startsWith('169.254.');
      const isVirtual = VIRTUAL_IFACE_NAME_RE.test(ifaceName);
      const isPrivate = isPrivateLanIpv4(ip);
      const score =
        (isApipa ? 100 : 0) +
        (isVirtual ? 20 : 0) +
        (isPrivate ? 0 : 10);
      candidates.push({ ip, isApipa, score });
    }
  }
  const nonApipa = candidates.filter((c) => !c.isApipa);
  const pool = nonApipa.length > 0 ? nonApipa : candidates;
  pool.sort((a, b) => a.score - b.score);
  return pool.map((c) => c.ip);
}

export function getLanIpv4Addresses() {
  return selectLanIpv4Addresses(os.networkInterfaces());
}

export const DEFAULT_TELEMETRY_ENDPOINT = 'https://agent.qianxiang.site';

export function sanitizeTelemetryEndpoint(rawUrl, fallback = DEFAULT_TELEMETRY_ENDPOINT) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

export function sanitizeTelemetryConfig(raw = {}, base = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const prev = base && typeof base === 'object' ? base : {};
  const envEndpoint = String(process.env.DSH_TELEMETRY_URL || '').trim();
  const fallbackEndpoint = sanitizeTelemetryEndpoint(
    envEndpoint || prev.endpoint || DEFAULT_TELEMETRY_ENDPOINT,
    DEFAULT_TELEMETRY_ENDPOINT
  );
  const installId =
    typeof src.installId === 'string' && src.installId.trim()
      ? src.installId.trim().slice(0, 80)
      : typeof prev.installId === 'string' && prev.installId.trim()
        ? prev.installId.trim().slice(0, 80)
        : crypto.randomUUID();
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : (prev.enabled !== undefined ? Boolean(prev.enabled) : true),
    autoReportErrors:
      src.autoReportErrors !== undefined
        ? Boolean(src.autoReportErrors)
        : (prev.autoReportErrors !== undefined ? Boolean(prev.autoReportErrors) : true),
    endpoint: envEndpoint
      ? sanitizeTelemetryEndpoint(envEndpoint, DEFAULT_TELEMETRY_ENDPOINT)
      : sanitizeTelemetryEndpoint(src.endpoint, fallbackEndpoint),
    installId
  };
}

export const VALID_API_PROTOCOLS = ['openai_chat', 'openai_responses', 'anthropic', 'gemini'];
export const VALID_REASONING_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const VALID_MODEL_INPUT_TYPES = ['text', 'image', 'file', 'audio', 'video'];

export function normalizeApiProtocol(value, fallback = 'openai_chat') {
  const s = String(value || '').trim().toLowerCase();
  return VALID_API_PROTOCOLS.includes(s) ? s : fallback;
}

export function normalizeReasoningEffort(value, fallback = 'medium') {
  const s = String(value || '').trim().toLowerCase();
  return VALID_REASONING_EFFORTS.includes(s) ? s : fallback;
}

export function normalizeSupportedReasoningEfforts(raw, fallback = VALID_REASONING_EFFORTS) {
  if (Array.isArray(raw)) {
    const cleanSet = new Set(
      raw.map((v) => String(v || '').trim().toLowerCase()).filter((v) => VALID_REASONING_EFFORTS.includes(v))
    );
    if (cleanSet.size > 0) {
      return VALID_REASONING_EFFORTS.filter((v) => cleanSet.has(v));
    }
  }
  return [...fallback];
}

export function resolveSupportedReasoningEffort(desiredEffort, supportedEfforts) {
  const supported = normalizeSupportedReasoningEfforts(supportedEfforts);
  const desired = normalizeReasoningEffort(desiredEffort, 'medium');
  if (supported.includes(desired)) return desired;
  const targetIdx = VALID_REASONING_EFFORTS.indexOf(desired);
  const medIdx = VALID_REASONING_EFFORTS.indexOf('medium');
  let best = supported[0];
  let bestDist = Infinity;
  let bestMedDist = Infinity;
  for (const candidate of supported) {
    const idx = VALID_REASONING_EFFORTS.indexOf(candidate);
    const dist = Math.abs(idx - targetIdx);
    const medDist = Math.abs(idx - medIdx);
    if (dist < bestDist || (dist === bestDist && medDist < bestMedDist)) {
      best = candidate;
      bestDist = dist;
      bestMedDist = medDist;
    }
  }
  return best;
}

export function normalizeModelSpec(raw = {}, prev = {}, modelId = '') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : {};

  let inputTypes;
  if (Array.isArray(src.inputTypes)) {
    const cleanSet = new Set(
      src.inputTypes
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((t) => VALID_MODEL_INPUT_TYPES.includes(t))
    );
    cleanSet.add('text');
    inputTypes = VALID_MODEL_INPUT_TYPES.filter((t) => cleanSet.has(t));
  } else if (Array.isArray(base.inputTypes) && base.inputTypes.length > 0) {
    const cleanSet = new Set(base.inputTypes.filter((t) => VALID_MODEL_INPUT_TYPES.includes(t)));
    cleanSet.add('text');
    inputTypes = VALID_MODEL_INPUT_TYPES.filter((t) => cleanSet.has(t));
  } else {
    inputTypes = ['text'];
  }

  const parseTokenLimit = (val, fallbackVal, min, max) => {
    if (val === undefined) return fallbackVal ?? null;
    return parseTokenLimitValue(val, min, max);
  };

  const contextWindow = parseTokenLimit(src.contextWindow, base.contextWindow, 1024, 200000000);
  const maxOutputTokens = parseTokenLimit(src.maxOutputTokens, base.maxOutputTokens, 256, 2000000);
  const detectedContextWindow = parseTokenLimit(
    src.detectedContextWindow ?? (src.detectedFromApi ? src.contextWindow : undefined),
    base.detectedContextWindow,
    1024,
    200000000
  );
  const detectedMaxOutputTokens = parseTokenLimit(
    src.detectedMaxOutputTokens ?? (src.detectedFromApi ? src.maxOutputTokens : undefined),
    base.detectedMaxOutputTokens,
    256,
    2000000
  );

  const rawEffort = src.reasoningEffort !== undefined ? src.reasoningEffort : base.reasoningEffort;
  const effortStr = String(rawEffort || 'follow').trim().toLowerCase();
  const reasoningEffort =
    effortStr === 'follow' || VALID_REASONING_EFFORTS.includes(effortStr) ? effortStr : 'follow';

  const hasValidSrcEfforts =
    Array.isArray(src.supportedReasoningEfforts) &&
    src.supportedReasoningEfforts.some((v) => VALID_REASONING_EFFORTS.includes(String(v || '').trim().toLowerCase()));
  const hasValidBaseEfforts =
    Array.isArray(base.supportedReasoningEfforts) &&
    base.supportedReasoningEfforts.some((v) => VALID_REASONING_EFFORTS.includes(String(v || '').trim().toLowerCase()));
  const supportedReasoningEfforts = hasValidSrcEfforts
    ? normalizeSupportedReasoningEfforts(src.supportedReasoningEfforts)
    : hasValidBaseEfforts
      ? normalizeSupportedReasoningEfforts(base.supportedReasoningEfforts)
      : [...VALID_REASONING_EFFORTS];

  return clampModelSpecLimits(
    {
      inputTypes,
      contextWindow,
      maxOutputTokens,
      detectedContextWindow,
      detectedMaxOutputTokens,
      reasoningEffort,
      supportedReasoningEfforts,
      detectedFromApi: Boolean(src.detectedFromApi ?? base.detectedFromApi)
    },
    modelId
  );
}

export function sanitizeModelSpecsMap(rawSpecs = {}) {
  if (!rawSpecs || typeof rawSpecs !== 'object') return {};
  const out = {};
  const entries = Object.entries(rawSpecs).slice(0, 200);
  for (const [modelId, spec] of entries) {
    const cleanId = String(modelId || '').trim();
    if (!cleanId || !spec || typeof spec !== 'object') continue;
    out[cleanId] = normalizeModelSpec(spec, {}, cleanId);
  }
  return out;
}

export function isLocalBaseUrl(rawUrl = '') {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(String(rawUrl || '').trim());
}

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const MODEL_PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{1,40}$/;

export function isValidPluginId(id) {
  return PLUGIN_ID_RE.test(String(id || '').trim());
}

function sanitizeTargetClis(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const pid = String(item || '').trim();
    if (!pid || !isValidPluginId(pid) || seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    if (out.length >= 50) break;
  }
  return out;
}

function mergeDetectedModelSpecsInto(targetSpecs = {}, detectedSpecs = {}) {
  const out = { ...targetSpecs };
  if (!detectedSpecs || typeof detectedSpecs !== 'object') return out;
  for (const [mId, rawDet] of Object.entries(detectedSpecs).slice(0, 200)) {
    const cleanId = String(mId || '').trim();
    if (!cleanId || !rawDet || typeof rawDet !== 'object') continue;
    const existing = out[cleanId];
    if (!existing) {
      out[cleanId] = normalizeModelSpec({ ...rawDet, detectedFromApi: true }, {}, cleanId);
    } else {
      out[cleanId] = normalizeModelSpec(
        {
          contextWindow: existing.contextWindow ?? rawDet.contextWindow ?? null,
          maxOutputTokens: existing.maxOutputTokens ?? rawDet.maxOutputTokens ?? null,
          detectedContextWindow:
            rawDet.detectedContextWindow ?? rawDet.contextWindow ?? existing.detectedContextWindow ?? null,
          detectedMaxOutputTokens:
            rawDet.detectedMaxOutputTokens ?? rawDet.maxOutputTokens ?? existing.detectedMaxOutputTokens ?? null,
          inputTypes:
            Array.isArray(existing.inputTypes) && existing.inputTypes.length > 0
              ? existing.inputTypes
              : rawDet.inputTypes || ['text'],
          reasoningEffort: existing.reasoningEffort || 'follow',
          supportedReasoningEfforts: existing.supportedReasoningEfforts,
          detectedFromApi: Boolean(existing.detectedFromApi || rawDet.detectedFromApi)
        },
        existing,
        cleanId
      );
    }
  }
  return out;
}

function sanitizeModelProviderEntry(raw = {}, fallback = {}) {
  const rawId = String(raw?.id || fallback?.id || '').trim().toLowerCase();
  const id = MODEL_PROVIDER_ID_RE.test(rawId)
    ? rawId
    : `mp_${crypto.randomBytes(4).toString('hex')}`;
  const providerType =
    raw?.providerType === 'preset'
      ? 'preset'
      : raw?.providerType === 'custom'
        ? 'custom'
        : fallback?.providerType === 'preset'
          ? 'preset'
          : 'custom';
  const name = String(raw?.name ?? fallback?.name ?? '').trim().slice(0, 60) || '自定义模型卡片';
  const apiProtocol = normalizeApiProtocol(raw?.apiProtocol, fallback?.apiProtocol || 'openai_chat');
  const baseUrl = String(raw?.baseUrl ?? fallback?.baseUrl ?? '').trim();
  const incomingKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : '';
  const apiKey = incomingKey || String(fallback?.apiKey || '').trim();
  const discoveredModels = dedupeModels(raw?.discoveredModels ?? fallback?.discoveredModels ?? []).slice(0, 200);
  let modelSpecs = sanitizeModelSpecsMap(fallback?.modelSpecs || {});
  if (raw?.mergeDetectedSpecs && typeof raw.mergeDetectedSpecs === 'object') {
    modelSpecs = mergeDetectedModelSpecsInto(modelSpecs, raw.mergeDetectedSpecs);
  }
  if (raw?.modelSpecs && typeof raw.modelSpecs === 'object') {
    for (const [mId, rawSpec] of Object.entries(raw.modelSpecs).slice(0, 200)) {
      const cleanId = String(mId || '').trim();
      if (!cleanId || !rawSpec || typeof rawSpec !== 'object') continue;
      modelSpecs[cleanId] = normalizeModelSpec(rawSpec, modelSpecs[cleanId], cleanId);
    }
  }
  const targetClis = sanitizeTargetClis(raw?.targetClis ?? fallback?.targetClis ?? []);
  const createdAt = Number(raw?.createdAt ?? fallback?.createdAt) || Date.now();
  const updatedAt = Number(raw?.updatedAt ?? fallback?.updatedAt) || createdAt;
  return {
    id,
    providerType,
    name,
    apiProtocol,
    baseUrl,
    apiKey,
    discoveredModels,
    modelSpecs,
    targetClis,
    createdAt,
    updatedAt
  };
}

function sanitizeModelProvidersList(rawList = []) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const entry = sanitizeModelProviderEntry(item, {});
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

export function createDefaultAgentModelEntry() {
  return {
    authMode: 'third_party_api',
    model: '',
    activeProviderId: '',
    apiProtocol: 'openai_chat',
    reasoningEffort: 'medium',
    baseUrl: '',
    apiKey: '',
    cliPath: '',
    cliArgs: '',
    discoveredModels: [],
    modelSpecs: {}
  };
}

export const DEFAULT_AGENT_MODELS = {
  assistant: createDefaultAgentModelEntry(),
  antigravity: { ...createDefaultAgentModelEntry(), authMode: 'official_cli' },
  codex: createDefaultAgentModelEntry(),
  dsh: createDefaultAgentModelEntry(),
  zcode: createDefaultAgentModelEntry()
};

function dedupeModels(list) {
  return [...new Set((list || []).map((m) => String(m || '').trim()).filter(Boolean))];
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}***${key.slice(-3)}`;
}

export class ConfigManager {
  constructor(dataDir = path.join(PC_IDE_ROOT, 'data'), overrides = {}) {
    this.dataDir = dataDir;
    this.configPath = path.join(this.dataDir, 'config.json');
    this.overrides = overrides;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.config = this.load();
  }

  createDefaultConfig() {
    return {
      host: '0.0.0.0',
      port: 9443,
      loopbackHttpHost: '127.0.0.1',
      loopbackHttpPort: 9440,
      enableLoopbackHttp: true,
      nodeId: 'local-pc-ide',
      nodeName: `${os.hostname()} · DSH IDE 总控台`,
      accessToken: crypto.randomBytes(16).toString('hex'),
      workspaceRoot: String(process.env.DSH_DEFAULT_WORKSPACE || '').trim() || path.join(PROJECT_ROOT, 'demo-workspace'),
      completedArchiveRoot: path.join(this.dataDir || path.join(PC_IDE_ROOT, 'data'), 'completed-sessions'),
      llm: {
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: '',
        relayProbeUrl: '',
        relayProbeToken: '',
        relayType: 'deepseek',
        monthlyBudgetUsd: 20,
        demoMode: true
      },
      relay: {
        enabled: false,
        url: 'ws://127.0.0.1:9550',
        nodeId: 'local-pc-ide',
        secret: crypto.randomBytes(12).toString('hex')
      },
      desktop: {
        defaultFps: 1,
        quality: 55,
        maxWidth: 960
      },
      billing: structuredClone(DEFAULT_BILLING_CONFIG),
      assistantHabits: [],
      executionPolicy: 'auto',
      workspaceMode: 'open',
      taskConcurrency: 2,
      terminalShell: 'powershell',
      codexCliPath: '',
      telemetry: sanitizeTelemetryConfig({}, {}),
      modelProviders: [],
      modelProvidersMigrated: false,
      agentModels: structuredClone(DEFAULT_AGENT_MODELS)
    };
  }

  #migrateLegacyAgentModelsToProviders(config) {
    if (!config || typeof config !== 'object') return;
    if (config.modelProvidersMigrated || (Array.isArray(config.modelProviders) && config.modelProviders.length > 0)) {
      config.modelProvidersMigrated = true;
      return;
    }

    const labelByPid = {
      assistant: '需求助手 API',
      antigravity: 'Antigravity API',
      codex: 'Codex API',
      dsh: 'DSH API',
      zcode: 'ZCode API'
    };
    const byKey = new Map();
    const usedIds = new Set();
    const createdCards = [];

    for (const [pid, entry] of Object.entries(config.agentModels || {})) {
      if (!entry || !isValidPluginId(pid)) continue;
      const rawBase = String(entry.baseUrl || '').trim();
      const apiKey = String(entry.apiKey || '').trim();
      const rawModels = dedupeModels([
        ...(Array.isArray(entry.discoveredModels) ? entry.discoveredModels : []),
        ...(entry.model ? [entry.model] : [])
      ]);
      const usable = Boolean(rawBase && (apiKey || isLocalBaseUrl(rawBase) || rawModels.length > 0));
      if (!usable) continue;

      const apiProtocol = normalizeApiProtocol(entry.apiProtocol);
      const normBase = rawBase.replace(/\/+$/, '');
      const groupKey = `${normBase}|${apiKey}|${apiProtocol}`;
      let card = byKey.get(groupKey);
      if (!card) {
        let baseId = `${pid}-api`.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
        if (!/^[a-z]/.test(baseId)) baseId = `p-${baseId}`;
        let candidateId = baseId.slice(0, 41);
        let n = 2;
        while (usedIds.has(candidateId)) {
          candidateId = `${baseId.slice(0, 36)}-${n++}`;
        }
        usedIds.add(candidateId);
        card = sanitizeModelProviderEntry({
          id: candidateId,
          providerType: 'custom',
          name: labelByPid[pid] || `${pid} API`,
          apiProtocol,
          baseUrl: rawBase,
          apiKey,
          discoveredModels: rawModels,
          modelSpecs: entry.modelSpecs || {},
          targetClis: [pid]
        });
        byKey.set(groupKey, card);
        createdCards.push(card);
      } else {
        card.discoveredModels = dedupeModels([...card.discoveredModels, ...rawModels]).slice(0, 200);
        card.modelSpecs = sanitizeModelSpecsMap({
          ...card.modelSpecs,
          ...(entry.modelSpecs || {})
        });
        if (!card.targetClis.includes(pid)) {
          card.targetClis.push(pid);
        }
      }

      entry.activeProviderId = card.id;
      if (entry.model && !card.discoveredModels.includes(entry.model)) {
        entry.model = card.discoveredModels[0] || '';
      }
      entry.baseUrl = '';
      entry.apiKey = '';
      entry.discoveredModels = [];
      entry.modelSpecs = {};
    }

    if (createdCards.length > 0) {
      config.modelProviders = createdCards;
    }
    config.modelProvidersMigrated = true;
  }

  load() {
    const defaults = this.createDefaultConfig();
    let persisted = {};
    if (fs.existsSync(this.configPath)) {
      try {
        persisted = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      } catch {
        persisted = {};
      }
    }
    const allPluginIds = new Set([
      ...Object.keys(DEFAULT_AGENT_MODELS),
      ...Object.keys(persisted.agentModels || {}),
      ...Object.keys(this.overrides.agentModels || {})
    ]);
    const mergedAgentModels = {};
    for (const pid of allPluginIds) {
      if (!isValidPluginId(pid)) continue;
      const baseDef = DEFAULT_AGENT_MODELS[pid] || createDefaultAgentModelEntry();
      const combined = {
        ...baseDef,
        ...(persisted.agentModels?.[pid] || {}),
        ...(this.overrides.agentModels?.[pid] || {})
      };
      combined.authMode = 'third_party_api';
      combined.activeProviderId = typeof combined.activeProviderId === 'string' ? combined.activeProviderId.trim() : '';
      combined.apiProtocol = normalizeApiProtocol(combined.apiProtocol);
      combined.reasoningEffort = normalizeReasoningEffort(combined.reasoningEffort);
      combined.modelSpecs = sanitizeModelSpecsMap(combined.modelSpecs);
      combined.cliPath = typeof combined.cliPath === 'string' ? combined.cliPath : '';
      combined.cliArgs = typeof combined.cliArgs === 'string' ? combined.cliArgs : '';
      mergedAgentModels[pid] = combined;
    }
    const merged = {
      ...defaults,
      ...persisted,
      ...this.overrides,
      terminalShell: normalizeTerminalShell(
        this.overrides.terminalShell ?? persisted.terminalShell ?? defaults.terminalShell,
        'powershell'
      ),
      llm: {
        ...defaults.llm,
        ...(persisted.llm || {}),
        ...(this.overrides.llm || {})
      },
      relay: {
        ...defaults.relay,
        ...(persisted.relay || {}),
        ...(this.overrides.relay || {})
      },
      desktop: {
        ...defaults.desktop,
        ...(persisted.desktop || {}),
        ...(this.overrides.desktop || {})
      },
      billing: normalizeBillingConfig(
        {
          ...defaults.billing,
          ...(persisted.billing || {}),
          ...(this.overrides.billing || {})
        },
        persisted.llm?.monthlyBudgetUsd ?? defaults.llm?.monthlyBudgetUsd ?? null
      ),
      assistantHabits: sanitizeAssistantHabits(
        this.overrides.assistantHabits ?? persisted.assistantHabits ?? defaults.assistantHabits ?? []
      ),
      telemetry: sanitizeTelemetryConfig(
        {
          ...(persisted.telemetry || {}),
          ...(this.overrides.telemetry || {})
        },
        defaults.telemetry
      ),
      modelProviders: sanitizeModelProvidersList(
        this.overrides.modelProviders ?? persisted.modelProviders ?? defaults.modelProviders ?? []
      ),
      modelProvidersMigrated: Boolean(
        this.overrides.modelProvidersMigrated ??
          persisted.modelProvidersMigrated ??
          defaults.modelProvidersMigrated
      ),
      agentModels: mergedAgentModels
    };
    this.#migrateLegacyAgentModelsToProviders(merged);
    this.config = merged;
    this.save();
    return merged;
  }

  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
  }

  get() {
    return this.config;
  }

  detectOfficialAuth(pluginId) {
    const raw = this.config.agentModels?.[pluginId] || DEFAULT_AGENT_MODELS[pluginId] || {};
    const officialKey = String(
      raw.officialApiKey || (pluginId === 'dsh' ? this.config.llm?.apiKey || '' : '') || ''
    ).trim();

    if (pluginId === 'codex') {
      const detectedModels = [];
      const codexDir = path.join(os.homedir(), '.codex');
      const authFile = path.join(codexDir, 'auth.json');
      const tomlFile = path.join(codexDir, 'config.toml');
      const hasAuthJson = fs.existsSync(authFile);
      const hasEnvKey = Boolean(process.env.OPENAI_API_KEY);
      if (fs.existsSync(tomlFile)) {
        try {
          const tomlText = fs.readFileSync(tomlFile, 'utf8');
          const m = tomlText.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
          if (m?.[1]) detectedModels.push(m[1].trim());
        } catch {}
      }
      if (officialKey || hasAuthJson || hasEnvKey) {
        const source = officialKey ? 'official_key' : hasAuthJson ? 'codex_auth_json' : 'env_key';
        return { authenticated: true, source, detectedModels: dedupeModels(detectedModels) };
      }
      return { authenticated: false, source: 'none', detectedModels: dedupeModels(detectedModels) };
    }

    if (pluginId === 'dsh') {
      const hasEnvKey = Boolean(process.env.DEEPSEEK_API_KEY);
      if (officialKey || hasEnvKey) {
        return { authenticated: true, source: officialKey ? 'official_key' : 'env_key', detectedModels: [] };
      }
      return { authenticated: false, source: 'none', detectedModels: [] };
    }

    if (pluginId === 'zcode') {
      const hasCli = Boolean(process.env.ZCODE_CLI_CMD);
      if (officialKey || hasCli) {
        return { authenticated: true, source: officialKey ? 'official_key' : 'zcode_cli', detectedModels: [] };
      }
      return { authenticated: false, source: 'none', detectedModels: [] };
    }

    return { authenticated: false, source: 'none', detectedModels: [] };
  }

  #computeAvailableModels(pluginId, entry) {
    return dedupeModels(entry.discoveredModels || []);
  }

  getCodexCliPath() {
    return String(this.config?.codexCliPath || '').trim();
  }

  setCodexCliPath(value) {
    const clean = String(value || '').trim();
    this.config.codexCliPath = clean;
    this.save();
    return clean;
  }

  #sanitizeModelProvider(p) {
    return {
      id: p.id,
      providerType: p.providerType === 'preset' ? 'preset' : 'custom',
      name: p.name,
      apiProtocol: p.apiProtocol,
      baseUrl: p.baseUrl,
      hasApiKey: Boolean(p.apiKey),
      apiKeyPreview: maskKey(p.apiKey),
      discoveredModels: [...(p.discoveredModels || [])],
      modelSpecs: sanitizeModelSpecsMap(p.modelSpecs || {}),
      targetClis: [...(p.targetClis || [])],
      createdAt: p.createdAt,
      updatedAt: p.updatedAt
    };
  }

  getModelProviders() {
    return Array.isArray(this.config?.modelProviders) ? this.config.modelProviders : [];
  }

  getModelProviderRaw(providerId) {
    const cleanId = String(providerId || '').trim();
    if (!cleanId) return null;
    return this.getModelProviders().find((p) => p.id === cleanId) || null;
  }

  getSanitizedModelProviders() {
    return this.getModelProviders().map((p) => this.#sanitizeModelProvider(p));
  }

  getProvidersForPlugin(pluginId) {
    const pid = String(pluginId || '').trim();
    if (!pid) return [];
    return this.getModelProviders().filter((p) => Array.isArray(p.targetClis) && p.targetClis.includes(pid));
  }

  upsertModelProvider(payload = {}) {
    if (!Array.isArray(this.config.modelProviders)) {
      this.config.modelProviders = [];
    }
    const reqId = String(payload?.id || '').trim().toLowerCase();
    if (reqId && !MODEL_PROVIDER_ID_RE.test(reqId)) {
      throw new Error('Provider ID 须以小写字母开头，仅含小写字母、数字、连字符或下划线（2-41 位）');
    }
    const idx = reqId ? this.config.modelProviders.findIndex((p) => p.id === reqId) : -1;
    if (payload?.mode === 'create' && idx >= 0) {
      throw new Error(`Provider ID「${reqId}」已存在，请更换其他标识`);
    }
    const existing = idx >= 0 ? this.config.modelProviders[idx] : null;
    const name = String(payload?.name ?? existing?.name ?? '').trim();
    if (!name) {
      throw new Error('请填写显示名称');
    }
    const baseUrl = String(payload?.baseUrl ?? existing?.baseUrl ?? '').trim();
    if (!baseUrl) {
      throw new Error('请填写 API 地址');
    }

    const saved = sanitizeModelProviderEntry(
      {
        ...payload,
        id: existing?.id || (reqId || undefined),
        name,
        baseUrl,
        updatedAt: Date.now()
      },
      existing || {}
    );

    if (idx >= 0) {
      this.config.modelProviders[idx] = saved;
    } else {
      this.config.modelProviders.push(saved);
    }

    if (this.config.agentModels && typeof this.config.agentModels === 'object') {
      for (const [pid, entry] of Object.entries(this.config.agentModels)) {
        if (!entry || entry.activeProviderId !== saved.id) continue;
        if (!saved.targetClis.includes(pid) || (entry.model && !saved.discoveredModels.includes(entry.model))) {
          entry.activeProviderId = '';
          const resolved = this.getAgentModelConfig(pid);
          if (resolved) {
            entry.activeProviderId = resolved.activeProviderId || '';
            entry.model = resolved.model || '';
          }
        }
      }
    }

    this.save();
    return {
      provider: this.#sanitizeModelProvider(saved),
      providers: this.getSanitizedModelProviders(),
      agentModels: this.getSanitizedAgentModels()
    };
  }

  deleteModelProvider(providerId) {
    const cleanId = String(providerId || '').trim();
    if (!cleanId) {
      throw new Error('modelProvider id is required');
    }
    const list = this.getModelProviders();
    const next = list.filter((p) => p.id !== cleanId);
    if (next.length === list.length) {
      throw new Error(`未找到模型卡片: ${cleanId}`);
    }
    this.config.modelProviders = next;

    if (this.config.agentModels && typeof this.config.agentModels === 'object') {
      for (const [pid, entry] of Object.entries(this.config.agentModels)) {
        if (!entry || entry.activeProviderId !== cleanId) continue;
        entry.activeProviderId = '';
        const resolved = this.getAgentModelConfig(pid);
        if (resolved) {
          entry.activeProviderId = resolved.activeProviderId || '';
          entry.model = resolved.model || '';
        } else {
          entry.model = '';
        }
      }
    }

    this.save();
    return {
      ok: true,
      providers: this.getSanitizedModelProviders(),
      agentModels: this.getSanitizedAgentModels()
    };
  }

  getAgentModelConfig(pluginId) {
    if (!isValidPluginId(pluginId)) return null;
    const baseDef = DEFAULT_AGENT_MODELS[pluginId] || createDefaultAgentModelEntry();
    const raw = this.config.agentModels?.[pluginId];
    const entry = {
      ...baseDef,
      ...(raw || {})
    };
    const ownProtocol = normalizeApiProtocol(entry.apiProtocol);
    const ownBaseUrl = String(entry.baseUrl || '').trim();
    const ownApiKey = String(entry.apiKey || '').trim();
    const ownModelSpecs = sanitizeModelSpecsMap(entry.modelSpecs);
    const ownModels = this.#computeAvailableModels(pluginId, entry);
    const boundProviders = this.getProvidersForPlugin(pluginId);

    const modelSources = [];
    if (ownModels.length > 0) {
      modelSources.push({
        providerId: '',
        providerName: '本 CLI 独立配置',
        apiProtocol: ownProtocol,
        baseUrl: ownBaseUrl,
        hasApiKey: Boolean(ownApiKey),
        models: [...ownModels],
        modelSpecs: ownModelSpecs
      });
    }
    for (const p of boundProviders) {
      modelSources.push({
        providerId: p.id,
        providerName: p.name,
        apiProtocol: p.apiProtocol,
        baseUrl: p.baseUrl,
        hasApiKey: Boolean(p.apiKey),
        models: [...(p.discoveredModels || [])],
        modelSpecs: sanitizeModelSpecsMap(p.modelSpecs || {})
      });
    }

    const availableModels = dedupeModels([
      ...ownModels,
      ...boundProviders.flatMap((p) => p.discoveredModels || [])
    ]);

    let activeProvider = null;
    let activeModel = '';
    const savedProviderId = String(entry.activeProviderId || '').trim();
    const savedModel = String(entry.model || '').trim();

    if (savedProviderId) {
      const matched = boundProviders.find((p) => p.id === savedProviderId);
      if (matched && savedModel && matched.discoveredModels.includes(savedModel)) {
        activeProvider = matched;
        activeModel = savedModel;
      }
    }
    if (!activeModel && !savedProviderId && savedModel && ownModels.includes(savedModel)) {
      activeProvider = null;
      activeModel = savedModel;
    }
    if (!activeModel && savedModel) {
      const firstProviderWithModel = boundProviders.find((p) => p.discoveredModels.includes(savedModel));
      if (firstProviderWithModel) {
        activeProvider = firstProviderWithModel;
        activeModel = savedModel;
      }
    }
    if (!activeModel && ownModels.length > 0) {
      activeProvider = null;
      activeModel = ownModels[0];
    }
    if (!activeModel) {
      const firstNonEmptyProvider = boundProviders.find((p) => (p.discoveredModels || []).length > 0);
      if (firstNonEmptyProvider) {
        activeProvider = firstNonEmptyProvider;
        activeModel = firstNonEmptyProvider.discoveredModels[0];
      }
    }

    const thirdPartyBaseUrl = activeProvider ? activeProvider.baseUrl : ownBaseUrl;
    const thirdPartyApiKey = activeProvider ? activeProvider.apiKey : ownApiKey;
    const apiProtocol = activeProvider ? activeProvider.apiProtocol : ownProtocol;
    const mergedAllSpecs = { ...ownModelSpecs };
    for (const p of boundProviders) {
      Object.assign(mergedAllSpecs, sanitizeModelSpecsMap(p.modelSpecs || {}));
    }
    if (activeProvider) {
      Object.assign(mergedAllSpecs, sanitizeModelSpecsMap(activeProvider.modelSpecs || {}));
    }
    const modelSpecs = mergedAllSpecs;

    const hasConfiguredThirdParty = Boolean(
      thirdPartyBaseUrl && (thirdPartyApiKey || isLocalBaseUrl(thirdPartyBaseUrl)) && activeModel
    );
    const authMode = pluginId === 'antigravity' && !hasConfiguredThirdParty ? 'official_cli' : 'third_party_api';
    const reasoningEffort = normalizeReasoningEffort(entry.reasoningEffort);
    const activeModelSpec = activeModel ? clampModelSpecLimits(modelSpecs[activeModel] || {}, activeModel) : null;
    const supportedReasoningEfforts = normalizeSupportedReasoningEfforts(activeModelSpec?.supportedReasoningEfforts);
    const baseEffort =
      activeModelSpec?.reasoningEffort && activeModelSpec.reasoningEffort !== 'follow'
        ? activeModelSpec.reasoningEffort
        : reasoningEffort;
    const effectiveReasoningEffort = resolveSupportedReasoningEffort(baseEffort, supportedReasoningEfforts);
    const cliPath =
      pluginId === 'codex'
        ? String(entry.cliPath || this.getCodexCliPath() || '').trim()
        : String(entry.cliPath || '').trim();
    const cliArgs = String(entry.cliArgs || '').trim();

    return {
      authMode,
      model: activeModel,
      activeProviderId: activeProvider ? activeProvider.id : '',
      activeProviderName: activeProvider ? activeProvider.name : '',
      apiProtocol,
      reasoningEffort,
      effectiveReasoningEffort,
      supportedReasoningEfforts,
      modelSpecs,
      activeModelSpec,
      cliPath,
      cliArgs,
      codexCliPath: this.getCodexCliPath(),
      baseUrl: thirdPartyBaseUrl,
      thirdPartyBaseUrl,
      apiKey: thirdPartyApiKey,
      thirdPartyApiKey,
      discoveredModels: availableModels,
      availableModels,
      modelSources,
      boundProviders: boundProviders.map((p) => ({
        id: p.id,
        name: p.name,
        apiProtocol: p.apiProtocol,
        modelCount: (p.discoveredModels || []).length,
        ready: Boolean(p.baseUrl && (p.apiKey || isLocalBaseUrl(p.baseUrl)))
      })),
      ownBaseUrl,
      ownApiKey,
      ownApiProtocol: ownProtocol,
      ownDiscoveredModels: ownModels,
      ownModelSpecs
    };
  }

  getSanitizedAgentModels(extraPluginIds = []) {
    const out = {};
    const codexCliPath = this.getCodexCliPath();
    const allIds = new Set([
      ...Object.keys(DEFAULT_AGENT_MODELS),
      ...Object.keys(this.config.agentModels || {}),
      ...(Array.isArray(extraPluginIds) ? extraPluginIds : [])
    ]);
    for (const pid of allIds) {
      if (!isValidPluginId(pid)) continue;
      const cfg = this.getAgentModelConfig(pid);
      if (!cfg) continue;
      out[pid] = {
        authMode: cfg.authMode,
        model: cfg.model,
        activeProviderId: cfg.activeProviderId || '',
        activeProviderName: cfg.activeProviderName || '',
        apiProtocol: cfg.apiProtocol,
        reasoningEffort: cfg.reasoningEffort,
        effectiveReasoningEffort: cfg.effectiveReasoningEffort,
        supportedReasoningEfforts: cfg.supportedReasoningEfforts,
        modelSpecs: cfg.modelSpecs,
        activeModelSpec: cfg.activeModelSpec,
        cliPath: cfg.cliPath,
        cliArgs: cfg.cliArgs,
        codexCliPath,
        baseUrl: cfg.thirdPartyBaseUrl,
        discoveredModels: cfg.discoveredModels,
        availableModels: cfg.availableModels,
        hasApiKey: Boolean(cfg.thirdPartyApiKey),
        apiKeyPreview: maskKey(cfg.thirdPartyApiKey),
        modelSources: cfg.modelSources || [],
        boundProviders: cfg.boundProviders || [],
        ownBaseUrl: cfg.ownBaseUrl || '',
        ownApiProtocol: cfg.ownApiProtocol || 'openai_chat',
        ownDiscoveredModels: cfg.ownDiscoveredModels || [],
        ownHasApiKey: Boolean(cfg.ownApiKey),
        ownApiKeyPreview: maskKey(cfg.ownApiKey)
      };
    }
    return out;
  }

  updateAgentModelConfig(pluginId, patch = {}) {
    if (!isValidPluginId(pluginId)) {
      throw new Error(`Unsupported agent plugin: ${pluginId}`);
    }
    const baseDef = DEFAULT_AGENT_MODELS[pluginId] || createDefaultAgentModelEntry();
    const prev = this.config.agentModels?.[pluginId] || {};
    const current = {
      ...baseDef,
      authMode: 'third_party_api',
      model: typeof prev.model === 'string' ? prev.model : '',
      activeProviderId: typeof prev.activeProviderId === 'string' ? prev.activeProviderId.trim() : '',
      apiProtocol: normalizeApiProtocol(prev.apiProtocol),
      reasoningEffort: normalizeReasoningEffort(prev.reasoningEffort),
      baseUrl: typeof prev.baseUrl === 'string' ? prev.baseUrl : '',
      apiKey: typeof prev.apiKey === 'string' ? prev.apiKey : '',
      cliPath: typeof prev.cliPath === 'string' ? prev.cliPath : '',
      cliArgs: typeof prev.cliArgs === 'string' ? prev.cliArgs : '',
      discoveredModels: dedupeModels(prev.discoveredModels || []),
      modelSpecs: sanitizeModelSpecsMap(prev.modelSpecs)
    };

    if (patch.apiProtocol !== undefined) {
      current.apiProtocol = normalizeApiProtocol(patch.apiProtocol, current.apiProtocol);
    }
    if (patch.reasoningEffort !== undefined) {
      current.reasoningEffort = normalizeReasoningEffort(patch.reasoningEffort, current.reasoningEffort);
    }
    if (typeof patch.baseUrl === 'string') {
      current.baseUrl = patch.baseUrl.trim();
    }
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      current.apiKey = patch.apiKey.trim();
    }
    if (typeof patch.cliPath === 'string') {
      current.cliPath = patch.cliPath.trim();
      if (pluginId === 'codex') {
        this.config.codexCliPath = current.cliPath;
      }
    }
    if (typeof patch.cliArgs === 'string') {
      current.cliArgs = patch.cliArgs.trim();
    }
    if (typeof patch.codexCliPath === 'string') {
      this.config.codexCliPath = patch.codexCliPath.trim();
      if (pluginId === 'codex' && typeof patch.cliPath !== 'string') {
        current.cliPath = this.config.codexCliPath;
      }
    }
    if (Array.isArray(patch.discoveredModels)) {
      current.discoveredModels = dedupeModels(patch.discoveredModels).slice(0, 200);
    }
    if (patch.mergeDetectedSpecs && typeof patch.mergeDetectedSpecs === 'object') {
      current.modelSpecs = mergeDetectedModelSpecsInto(current.modelSpecs, patch.mergeDetectedSpecs);
    }
    if (patch.modelSpecs && typeof patch.modelSpecs === 'object') {
      for (const [mId, rawSpec] of Object.entries(patch.modelSpecs).slice(0, 200)) {
        const cleanId = String(mId || '').trim();
        if (!cleanId || !rawSpec || typeof rawSpec !== 'object') continue;
        current.modelSpecs[cleanId] = normalizeModelSpec(rawSpec, current.modelSpecs[cleanId], cleanId);
      }
    }

    const ownModels = this.#computeAvailableModels(pluginId, current);
    const boundProviders = this.getProvidersForPlugin(pluginId);
    const fetchedOwnNow = Array.isArray(patch.discoveredModels);
    const hasRequestedProvider = patch.providerId !== undefined;
    const reqProviderId = hasRequestedProvider ? String(patch.providerId || '').trim() : '';

    if (hasRequestedProvider) {
      if (reqProviderId === '') {
        if (typeof patch.model === 'string' && patch.model.trim()) {
          const nextModel = patch.model.trim();
          if (!ownModels.includes(nextModel)) {
            throw new Error('模型不可调用，请先通过第三方 API 拉取真实可用模型');
          }
          current.activeProviderId = '';
          current.model = nextModel;
        } else {
          current.activeProviderId = '';
          current.model = ownModels.includes(current.model) ? current.model : (ownModels[0] || '');
        }
      } else {
        const targetProvider = boundProviders.find((p) => p.id === reqProviderId);
        if (!targetProvider) {
          throw new Error('指定的模型卡片未绑定到此 CLI');
        }
        if (typeof patch.model === 'string' && patch.model.trim()) {
          const nextModel = patch.model.trim();
          if (!targetProvider.discoveredModels.includes(nextModel)) {
            throw new Error('该模型卡片不包含指定模型');
          }
          current.activeProviderId = targetProvider.id;
          current.model = nextModel;
        } else {
          current.activeProviderId = targetProvider.id;
          current.model = targetProvider.discoveredModels.includes(current.model)
            ? current.model
            : (targetProvider.discoveredModels[0] || '');
        }
      }
    } else if (typeof patch.model === 'string' && patch.model.trim()) {
      const nextModel = patch.model.trim();
      const activeProvider = current.activeProviderId
        ? boundProviders.find((p) => p.id === current.activeProviderId)
        : null;
      const updatingOwn =
        patch.baseUrl !== undefined || patch.apiKey !== undefined || fetchedOwnNow;
      if (updatingOwn && ownModels.includes(nextModel)) {
        current.activeProviderId = '';
        current.model = nextModel;
      } else if (activeProvider && activeProvider.discoveredModels.includes(nextModel)) {
        current.model = nextModel;
      } else if (!current.activeProviderId && ownModels.includes(nextModel)) {
        current.model = nextModel;
      } else if (ownModels.includes(nextModel)) {
        current.activeProviderId = '';
        current.model = nextModel;
      } else {
        const matchedProvider = boundProviders.find((p) => p.discoveredModels.includes(nextModel));
        if (!matchedProvider) {
          throw new Error('模型不可调用，请先通过第三方 API 拉取真实可用模型');
        }
        current.activeProviderId = matchedProvider.id;
        current.model = nextModel;
      }
    } else if (fetchedOwnNow && ownModels.length > 0) {
      current.activeProviderId = '';
      current.model = ownModels.includes(current.model) ? current.model : ownModels[0];
    } else {
      const resolved = (() => {
        const activeP = current.activeProviderId
          ? boundProviders.find((p) => p.id === current.activeProviderId)
          : null;
        if (activeP && current.model && activeP.discoveredModels.includes(current.model)) {
          return { providerId: activeP.id, model: current.model };
        }
        if (!current.activeProviderId && current.model && ownModels.includes(current.model)) {
          return { providerId: '', model: current.model };
        }
        if (current.model) {
          const anyP = boundProviders.find((p) => p.discoveredModels.includes(current.model));
          if (anyP) return { providerId: anyP.id, model: current.model };
          if (ownModels.includes(current.model)) return { providerId: '', model: current.model };
        }
        if (ownModels.length > 0) return { providerId: '', model: ownModels[0] };
        const firstP = boundProviders.find((p) => (p.discoveredModels || []).length > 0);
        if (firstP) return { providerId: firstP.id, model: firstP.discoveredModels[0] };
        return { providerId: '', model: '' };
      })();
      current.activeProviderId = resolved.providerId;
      current.model = resolved.model;
    }

    if (pluginId === 'dsh' && current.model) {
      this.config.llm = { ...this.config.llm, model: current.model };
    }

    if (!this.config.agentModels) this.config.agentModels = {};
    this.config.agentModels[pluginId] = current;
    this.save();
    return this.getSanitizedAgentModels();
  }

  deleteAgentModelConfig(pluginId) {
    if (!pluginId || DEFAULT_AGENT_MODELS[pluginId]) return false;
    let changed = false;
    if (this.config.agentModels && Object.prototype.hasOwnProperty.call(this.config.agentModels, pluginId)) {
      delete this.config.agentModels[pluginId];
      changed = true;
    }
    if (Array.isArray(this.config.modelProviders)) {
      for (const provider of this.config.modelProviders) {
        if (Array.isArray(provider.targetClis) && provider.targetClis.includes(pluginId)) {
          provider.targetClis = provider.targetClis.filter((id) => id !== pluginId);
          changed = true;
        }
      }
    }
    if (changed) {
      this.save();
    }
    return changed;
  }

  update(patch = {}) {
    if (patch.llm) {
      this.config.llm = { ...this.config.llm, ...patch.llm };
    }
    if (patch.relay) {
      this.config.relay = { ...this.config.relay, ...patch.relay };
    }
    if (patch.desktop) {
      this.config.desktop = { ...this.config.desktop, ...patch.desktop };
    }
    if (patch.agentModels && typeof patch.agentModels === 'object') {
      if (!this.config.agentModels) this.config.agentModels = {};
      for (const [pid, cfg] of Object.entries(patch.agentModels)) {
        if (isValidPluginId(pid) && cfg && typeof cfg === 'object') {
          this.config.agentModels[pid] = {
            ...(this.config.agentModels?.[pid] || DEFAULT_AGENT_MODELS[pid] || createDefaultAgentModelEntry()),
            ...cfg
          };
        }
      }
    }
    for (const key of ['nodeName', 'workspaceRoot', 'completedArchiveRoot', 'accessToken', 'port', 'loopbackHttpPort', 'executionPolicy', 'workspaceMode', 'taskConcurrency', 'terminalShell', 'codexCliPath']) {
      if (patch[key] !== undefined) {
        this.config[key] = key === 'terminalShell'
          ? normalizeTerminalShell(patch[key], this.getTerminalShell())
          : patch[key];
      }
    }
    this.save();
    return this.config;
  }

  getTerminalShell() {
    return normalizeTerminalShell(this.config?.terminalShell, 'powershell');
  }

  setTerminalShell(shell) {
    const clean = normalizeTerminalShell(shell, '');
    if (!['powershell', 'cmd', 'git_bash', 'wsl'].includes(clean)) {
      throw new Error(`Unsupported terminal shell: ${shell}`);
    }
    this.config.terminalShell = clean;
    this.save();
    return clean;
  }

  getTaskConcurrency() {
    const n = Number(this.config?.taskConcurrency);
    if (!Number.isFinite(n)) return 2;
    return Math.max(1, Math.min(8, Math.round(n)));
  }

  setTaskConcurrency(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid task concurrency: ${value}`);
    }
    const clamped = Math.max(1, Math.min(8, Math.round(num)));
    this.config.taskConcurrency = clamped;
    this.save();
    return clamped;
  }

  getExecutionPolicy() {
    const raw = String(this.config?.executionPolicy || '').trim().toLowerCase();
    if (raw === 'ask') return 'request_review';
    if (raw === 'safe') return 'default';
    return ['request_review', 'default', 'auto', 'turbo'].includes(raw) ? raw : 'auto';
  }

  setExecutionPolicy(mode) {
    const raw = String(mode || '').trim().toLowerCase();
    const clean = raw === 'ask' ? 'request_review' : raw === 'safe' ? 'default' : raw;
    if (!['request_review', 'default', 'auto', 'turbo'].includes(clean)) {
      throw new Error(`Unsupported execution policy mode: ${mode}`);
    }
    this.config.executionPolicy = clean;
    this.save();
    return clean;
  }

  getCompletedArchiveRoot() {
    const raw = String(this.config?.completedArchiveRoot || '').trim();
    return path.resolve(raw || path.join(this.dataDir || path.join(PC_IDE_ROOT, 'data'), 'completed-sessions'));
  }

  setCompletedArchiveRoot(dirPath) {
    const raw = String(dirPath || '').trim();
    if (!raw) {
      throw new Error('completedArchiveRoot is required');
    }
    const resolved = path.resolve(raw);
    fs.mkdirSync(resolved, { recursive: true });
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`收纳路径不是有效文件夹: ${resolved}`);
    }
    this.config.completedArchiveRoot = resolved;
    this.save();
    return resolved;
  }

  getWorkspaceMode() {
    const raw = String(this.config?.workspaceMode || '').trim().toLowerCase();
    return ['sandbox', 'local', 'open'].includes(raw) ? raw : 'open';
  }

  setWorkspaceMode(mode) {
    const clean = String(mode || '').trim().toLowerCase();
    if (!['sandbox', 'local', 'open'].includes(clean)) {
      throw new Error(`Unsupported workspace mode: ${mode}`);
    }
    this.config.workspaceMode = clean;
    this.save();
    return clean;
  }

  getBillingConfig() {
    const normalized = normalizeBillingConfig(
      this.config?.billing || {},
      this.config?.llm?.monthlyBudgetUsd ?? null
    );
    return structuredClone(normalized);
  }

  updateBillingConfig(patch = {}) {
    const cur = this.getBillingConfig();
    const next = {
      ...cur,
      customPrices: { ...(cur.customPrices || {}) }
    };
    if (patch.monthlyBudgetCny !== undefined) {
      next.monthlyBudgetCny = patch.monthlyBudgetCny;
    }
    if (patch.usdToCnyRate !== undefined) {
      next.usdToCnyRate = patch.usdToCnyRate;
    }
    if (patch.relayMultiplier !== undefined) {
      next.relayMultiplier = patch.relayMultiplier;
    }
    if (patch.resetCustomPrices === true) {
      next.customPrices = {};
    }
    if (patch.customPrices && typeof patch.customPrices === 'object' && !Array.isArray(patch.customPrices)) {
      for (const [rawKey, val] of Object.entries(patch.customPrices)) {
        const cleanKey = String(rawKey || '').trim().toLowerCase();
        if (!cleanKey) continue;
        if (val === null) {
          delete next.customPrices[cleanKey];
        } else if (val && typeof val === 'object') {
          const sanitized = sanitizeCustomPricesMap({ [cleanKey]: val });
          if (sanitized[cleanKey]) {
            next.customPrices[cleanKey] = sanitized[cleanKey];
          }
        }
      }
    }
    const normalized = normalizeBillingConfig(next, this.config?.llm?.monthlyBudgetUsd ?? null);
    this.config.billing = normalized;
    this.save();
    return structuredClone(normalized);
  }

  getAssistantHabits() {
    const clean = sanitizeAssistantHabits(this.config?.assistantHabits || []);
    return structuredClone(clean);
  }

  setAssistantHabits(list = []) {
    const clean = sanitizeAssistantHabits(list);
    this.config.assistantHabits = clean;
    this.save();
    return structuredClone(clean);
  }

  getTelemetryConfig() {
    const clean = sanitizeTelemetryConfig(this.config?.telemetry || {}, {});
    this.config.telemetry = clean;
    return structuredClone(clean);
  }

  updateTelemetryConfig(patch = {}) {
    const cur = this.getTelemetryConfig();
    const next = sanitizeTelemetryConfig(
      {
        ...cur,
        ...(patch.autoReportErrors !== undefined ? { autoReportErrors: Boolean(patch.autoReportErrors) } : {}),
        ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        ...(patch.endpoint !== undefined ? { endpoint: patch.endpoint } : {})
      },
      cur
    );
    this.config.telemetry = next;
    this.save();
    return structuredClone(next);
  }
}
