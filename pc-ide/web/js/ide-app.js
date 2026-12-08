import {
  ACTIONS,
  CAPABILITIES,
  CAPABILITY_LABELS,
  EVENTS,
  createRequest,
  parseChoicePromptFromMessage,
  formatChoicePromptAnswer
} from '/shared/protocol.js';
import {
  LAYOUT_METRICS,
  computeResponsiveSidebarState,
  resolveManualSidebarToggle,
  clampSidebarDragWidth
} from '/js/responsive-layout.js';
import { buildWorkspaceBranchLayout } from '/js/session-branch-layout.js';
import { renderQrSvg } from '/js/qr-lite.js';
import {
  FEATURE_CATALOG,
  DEFAULT_RIGHT_SIDEBAR_SLOTS,
  MEMO_CATEGORY_LABELS,
  PROMPT_CATEGORIES,
  PROMPT_CATEGORY_LABELS,
  DEFAULT_PROMPT_TEMPLATES,
  setDynamicAppFeatures,
  getAllFeatures,
  getFeatureById,
  getAssignableRightFeatures,
  sanitizeRightSidebarSlots,
  replaceRightSidebarSlot,
  resolveActiveRightTab,
  sanitizeMemoList,
  createMemoItem,
  toggleMemoDone,
  toggleMemoPin,
  updateMemoItem,
  deleteMemoItem,
  filterAndSortMemos,
  sanitizePromptTemplates,
  createPromptTemplate,
  updatePromptTemplate,
  togglePromptTemplatePin,
  togglePromptTemplateActive,
  deletePromptTemplate,
  restoreDefaultPromptTemplates,
  filterAndSortPromptTemplates,
  composePromptWithActiveTemplates
} from '/js/feature-hub.js';

const $ = (id) => document.getElementById(id);

const AGENT_META = {
  assistant: { short: '助手', sub: '客户端需求助手', label: '客户端需求助手', dot: 'dot-assistant', icon: '/assets/icons/assistant.png' },
  codex: { short: 'Codex', sub: '架构规划', label: 'Codex 规划', dot: 'dot-codex', icon: '/assets/icons/codex.svg' },
  antigravity: { short: 'Antigravity', sub: 'Google CLI 只读规划', label: 'Antigravity 规划', dot: 'dot-codex', icon: '/assets/icons/antigravity.svg' },
  dsh: { short: 'DSH', sub: 'DeepSeek Harness', label: 'DSH 编码', dot: 'dot-dsh', icon: '/assets/icons/dsh.svg' },
  zcode: { short: 'ZCode', sub: '审查验证', label: 'ZCode 审查', dot: 'dot-zcode', icon: '/assets/icons/zcode.svg' }
};

function getAgentMeta(pluginId) {
  const pid = String(pluginId || '').trim();
  if (AGENT_META[pid]) return AGENT_META[pid];
  const catItem = (state?.catalog || []).find((c) => c.id === pid);
  const instItem = (state?.plugins || []).find((p) => p.id === pid);
  const manifest = instItem?.manifest || {};
  const short = manifest.shortName || catItem?.shortName || instItem?.name || catItem?.name || pid || '--';
  const sub = catItem?.badge || manifest.badge || catItem?.cliConfig?.command || '自定义 CLI';
  return {
    short,
    sub,
    label: short,
    dot: 'dot-dsh',
    icon: '',
    isCustom: true,
    cliConfig: catItem?.cliConfig || manifest.cliConfig || null
  };
}

function renderAgentIcon(pluginId, size = 'sm') {
  const meta = getAgentMeta(pluginId);
  if (meta?.icon) {
    return `<img class="agent-brand-icon agent-brand-icon-${size}" src="${meta.icon}" alt="${escapeHtml(meta.short)}" decoding="async" draggable="false" />`;
  }
  const abbr = String(meta?.short || pluginId || 'CL')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '')
    .slice(0, 2)
    .toUpperCase() || 'CL';
  return `<span class="agent-custom-badge agent-custom-badge-${size}">${escapeHtml(abbr)}</span>`;
}

const SPECIAL_TABS = {
  agent: { id: 'special:agent', title: 'Agent 对话', kind: 'agent', viewId: 'cview-agent', pinned: true },
  context: { id: 'special:context', title: '共享任务计划.md', kind: 'context', viewId: 'cview-context' },
  plugins: { id: 'special:plugins', title: '子分支插件', kind: 'plugins', viewId: 'cview-plugins' },
  pairing: { id: 'special:pairing', title: '手机配对', kind: 'pairing', viewId: 'cview-pairing' }
};

const API_PROTOCOL_META = {
  openai_chat: {
    label: 'OpenAI Chat',
    short: 'Chat',
    modelsPath: '/v1/models',
    hint: '/v1/models · /v1/chat/completions（Bearer）',
    basePlaceholder: 'https://api.openai.com'
  },
  openai_responses: {
    label: 'OpenAI Responses',
    short: 'Responses',
    modelsPath: '/v1/models',
    hint: '/v1/models · /v1/responses（Bearer）',
    basePlaceholder: 'https://api.openai.com'
  },
  anthropic: {
    label: 'Anthropic',
    short: 'Claude',
    modelsPath: '/v1/models',
    hint: '/v1/models · /v1/messages（x-api-key + anthropic-version）',
    basePlaceholder: 'https://api.anthropic.com'
  },
  gemini: {
    label: 'Gemini Native',
    short: 'Gemini',
    modelsPath: '/v1beta/models',
    hint: '/v1beta/models · generateContent（x-goog-api-key）',
    basePlaceholder: 'https://generativelanguage.googleapis.com'
  }
};

const VALID_CLIENT_REASONING_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const REASONING_EFFORT_META = {
  off: { short: '关', label: '关闭', hint: '关闭深度思考，直接输出回答（延迟最低）' },
  low: { short: 'Low', label: 'Low', hint: 'Low · 轻量思考推理，适合常规修改与简单问答' },
  medium: { short: 'Med', label: 'Medium', hint: 'Medium · 兼顾推理深度与响应延迟' },
  high: { short: 'High', label: 'High', hint: 'High · 深度思考推理，适合复杂架构与排错' },
  xhigh: { short: 'XHigh', label: 'XHigh', hint: 'XHigh · 极限深度推理预算，适合高难度推导' },
  max: { short: 'Max', label: 'Max', hint: 'Max · 最大思考强度，适合深度系统设计与疑难攻关' },
  ultra: { short: 'Ultra', label: 'Ultra', hint: 'Ultra · 超限思考强度，投入最高推理算力预算' }
};

const EFFORT_SLIDER_META = {
  off: {
    display: 'Off',
    title: '关闭 · Off',
    tag: '直出',
    desc: '直接作答',
    tick: '关闭',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>'
  },
  low: {
    display: 'Low',
    title: '轻量 · Low',
    tag: '快速',
    desc: '轻量快速',
    tick: 'Low',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 4v2"/><path d="M12 18v2"/></svg>'
  },
  medium: {
    display: 'Medium',
    title: '均衡 · Medium',
    tag: '默认',
    desc: '均衡默认',
    tick: 'Med',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>'
  },
  high: {
    display: 'High',
    title: '深度 · High',
    tag: '深思',
    desc: '深度推理',
    tick: 'High',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.54Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.54Z"/></svg>'
  },
  xhigh: {
    display: 'XHigh',
    title: '极限 · XHigh',
    tag: '满载',
    desc: '极限满载',
    tick: 'XHigh',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4"/><path d="M12 18v4"/><path d="m4.93 4.93 2.83 2.83"/><path d="m16.24 16.24 2.83 2.83"/><path d="M2 12h4"/><path d="M18 12h4"/><path d="m4.93 19.07 2.83-2.83"/><path d="m16.24 7.76 2.83-2.83"/></svg>'
  },
  max: {
    display: 'Max',
    title: '巅峰 · Max',
    tag: '最大',
    desc: '巅峰算力',
    tick: 'Max',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>'
  },
  ultra: {
    display: 'Ultra',
    title: '超限 · Ultra',
    tag: '旗舰',
    desc: '旗舰极致',
    tick: 'Ultra',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path class="ultra-sparkle-main" d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path class="ultra-sparkle-sub" d="M20 3v4"/><path class="ultra-sparkle-sub" d="M22 5h-4"/><path class="ultra-sparkle-sub is-alt" d="M4 17v2"/><path class="ultra-sparkle-sub is-alt" d="M5 18H3"/></svg>'
  }
};

const MODEL_INPUT_TYPES = ['text', 'image', 'file', 'audio', 'video'];
const MODEL_INPUT_TYPE_META = {
  text: { label: '文本', tag: '文' },
  image: { label: '图片', tag: '图' },
  file: { label: '文件', tag: '档' },
  audio: { label: '音频', tag: '音' },
  video: { label: '视频', tag: '视' }
};

function normalizeClientApiProtocol(v, fallback = 'openai_chat') {
  const s = String(v || '').trim().toLowerCase();
  return API_PROTOCOL_META[s] ? s : fallback;
}

function normalizeClientReasoningEffort(v, fallback = 'medium') {
  const s = String(v || '').trim().toLowerCase();
  return REASONING_EFFORT_META[s] ? s : fallback;
}

function normalizeClientSupportedEfforts(raw, fallback = VALID_CLIENT_REASONING_EFFORTS) {
  if (Array.isArray(raw)) {
    const cleanSet = new Set(
      raw.map((v) => String(v || '').trim().toLowerCase()).filter((v) => VALID_CLIENT_REASONING_EFFORTS.includes(v))
    );
    if (cleanSet.size > 0) {
      return VALID_CLIENT_REASONING_EFFORTS.filter((v) => cleanSet.has(v));
    }
  }
  return [...fallback];
}

function resolveClientSupportedEffort(desiredEffort, supportedEfforts) {
  const supported = normalizeClientSupportedEfforts(supportedEfforts);
  const desired = normalizeClientReasoningEffort(desiredEffort, 'medium');
  if (supported.includes(desired)) return desired;
  const targetIdx = VALID_CLIENT_REASONING_EFFORTS.indexOf(desired);
  const medIdx = VALID_CLIENT_REASONING_EFFORTS.indexOf('medium');
  let best = supported[0];
  let bestDist = Infinity;
  let bestMedDist = Infinity;
  for (const candidate of supported) {
    const idx = VALID_CLIENT_REASONING_EFFORTS.indexOf(candidate);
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

function parseClientTokenLimit(val, min = 1, max = 200000000) {
  if (val === null || val === undefined || val === '' || val === 0 || val === '0') return null;
  let num = null;
  if (typeof val === 'number') {
    num = val;
  } else {
    const cleaned = String(val).trim().replace(/[,\s_]+/g, '');
    if (!cleaned || cleaned === '0') return null;
    const match = cleaned.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
    if (!match) return null;
    const base = Number(match[1]);
    if (!Number.isFinite(base) || base <= 0) return null;
    const suffix = (match[2] || '').toLowerCase();
    const mult = suffix === 'm' ? 1000000 : suffix === 'k' ? 1000 : 1;
    num = base * mult;
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function formatTokenInputDisplay(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1000000 && num % 1000000 === 0) return `${num / 1000000}M`;
  if (num >= 1000 && num % 1000 === 0) return `${num / 1000}K`;
  return String(Math.round(num));
}

function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 999000) {
    if (Math.abs(num - 1048576) <= 64000 || num === 1000000) return '1M';
    return `${Number((num / 1000000).toFixed(1).replace(/\.0$/, ''))}M`;
  }
  if (num % 1024 === 0) return `${num / 1024}K`;
  if (num % 1000 === 0) return `${num / 1000}K`;
  return `${Math.max(1, Math.round(num / 1024))}K`;
}

function estimateClientTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) > 0x2e80) cjk += 1;
  }
  const ascii = s.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.9 + ascii * 0.28));
}

function formatContextCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 100000000) {
    return `${Number((num / 100000000).toFixed(1).replace(/\.0$/, ''))}亿`;
  }
  if (num < 1000) return String(Math.round(num));
  return formatTokenCount(num) || String(Math.round(num));
}

const CLIENT_MODEL_FAMILY_LIMITS = [
  { pattern: /gpt-5\.[4-9]|gpt-5-pro/i, contextWindow: 1048576, maxOutputTokens: 128000 },
  { pattern: /gpt-4\.1/i, contextWindow: 1047576, maxOutputTokens: 32768 },
  { pattern: /gpt-5|\bcodex\b|gpt-\d.*codex/i, contextWindow: 400000, maxOutputTokens: 128000 },
  { pattern: /\bo[134](?:-|$)/i, contextWindow: 200000, maxOutputTokens: 100000 },
  { pattern: /gpt-4o|gpt-4-turbo/i, contextWindow: 128000, maxOutputTokens: 16384 },
  { pattern: /gpt-4-32k/i, contextWindow: 32768, maxOutputTokens: 4096 },
  { pattern: /\bgpt-4\b/i, contextWindow: 8192, maxOutputTokens: 4096 },
  { pattern: /gpt-3\.5/i, contextWindow: 16384, maxOutputTokens: 4096 },
  { pattern: /claude-(?:sonnet-4|opus-4|haiku-4|4|3[.-]7)/i, contextWindow: 200000, maxOutputTokens: 16384 },
  { pattern: /claude-3/i, contextWindow: 200000, maxOutputTokens: 8192 },
  { pattern: /gemini-(?:2\.5|3)/i, contextWindow: 1048576, maxOutputTokens: 65536 },
  { pattern: /gemini-(?:1\.5|2\.0)/i, contextWindow: 1048576, maxOutputTokens: 8192 },
  { pattern: /deepseek-(?:v3|r1|chat|reasoner|coder)/i, contextWindow: 65536, maxOutputTokens: 8192 },
  { pattern: /\bglm-4/i, contextWindow: 131072, maxOutputTokens: 8192 },
  { pattern: /qwen-max/i, contextWindow: 32768, maxOutputTokens: 8192 },
  { pattern: /qwen3|qwen2\.5|qwen-plus|qwen-coder|\bqwq/i, contextWindow: 131072, maxOutputTokens: 8192 },
  { pattern: /llama-?3\.[123]/i, contextWindow: 131072, maxOutputTokens: 8192 },
  { pattern: /llama-?3/i, contextWindow: 8192, maxOutputTokens: 4096 },
  { pattern: /mistral|mixtral/i, contextWindow: 32768, maxOutputTokens: 8192 }
];

function inferClientModelLimits(modelId = '') {
  const id = String(modelId || '').trim();
  if (!id) return null;
  for (const rule of CLIENT_MODEL_FAMILY_LIMITS) {
    if (rule.pattern.test(id)) {
      return { contextWindow: rule.contextWindow, maxOutputTokens: rule.maxOutputTokens };
    }
  }
  return null;
}

function clampClientModelSpec(spec = {}, modelId = '') {
  const src = spec && typeof spec === 'object' ? spec : {};
  const inferred = inferClientModelLimits(modelId);
  const detectedContextWindow = src.detectedContextWindow || (src.detectedFromApi ? src.contextWindow : null) || null;
  const detectedMaxOutputTokens = src.detectedMaxOutputTokens || (src.detectedFromApi ? src.maxOutputTokens : null) || null;
  const supportedContextWindow =
    detectedContextWindow || inferred?.contextWindow || src.supportedContextWindow || null;
  const supportedMaxOutputTokens =
    detectedMaxOutputTokens || inferred?.maxOutputTokens || src.supportedMaxOutputTokens || null;

  let contextWindow = src.contextWindow || null;
  if (contextWindow && supportedContextWindow && contextWindow > supportedContextWindow) {
    contextWindow = supportedContextWindow;
  }
  const effectiveContextWindow = contextWindow || supportedContextWindow || 32768;
  const maxOutByContext = Math.max(256, Math.floor(effectiveContextWindow * 0.5));
  let maxOutputTokens = src.maxOutputTokens || null;
  if (maxOutputTokens) {
    if (supportedMaxOutputTokens && maxOutputTokens > supportedMaxOutputTokens) {
      maxOutputTokens = supportedMaxOutputTokens;
    }
    if (maxOutputTokens > maxOutByContext) {
      maxOutputTokens = maxOutByContext;
    }
  }
  return {
    ...src,
    contextWindow,
    maxOutputTokens,
    detectedContextWindow,
    detectedMaxOutputTokens,
    supportedContextWindow,
    supportedMaxOutputTokens,
    effectiveContextWindow
  };
}

function sanitizeClientModelSpec(raw = {}, prev = {}, modelId = '') {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : {};
  let inputTypes;
  if (Array.isArray(src.inputTypes)) {
    const s = new Set(src.inputTypes.map((t) => String(t || '').trim().toLowerCase()).filter((t) => MODEL_INPUT_TYPES.includes(t)));
    s.add('text');
    inputTypes = MODEL_INPUT_TYPES.filter((t) => s.has(t));
  } else if (Array.isArray(base.inputTypes) && base.inputTypes.length > 0) {
    const s = new Set(base.inputTypes.filter((t) => MODEL_INPUT_TYPES.includes(t)));
    s.add('text');
    inputTypes = MODEL_INPUT_TYPES.filter((t) => s.has(t));
  } else {
    inputTypes = ['text'];
  }
  const parseLim = (v, fb, min, max) => {
    if (v === undefined) return fb ?? null;
    return parseClientTokenLimit(v, min, max);
  };
  const rawEff = src.reasoningEffort !== undefined ? src.reasoningEffort : base.reasoningEffort;
  const effStr = String(rawEff || 'follow').trim().toLowerCase();
  const reasoningEffort = effStr === 'follow' || REASONING_EFFORT_META[effStr] ? effStr : 'follow';
  const hasValidSrcEfforts =
    Array.isArray(src.supportedReasoningEfforts) &&
    src.supportedReasoningEfforts.some((v) => VALID_CLIENT_REASONING_EFFORTS.includes(String(v || '').trim().toLowerCase()));
  const hasValidBaseEfforts =
    Array.isArray(base.supportedReasoningEfforts) &&
    base.supportedReasoningEfforts.some((v) => VALID_CLIENT_REASONING_EFFORTS.includes(String(v || '').trim().toLowerCase()));
  const supportedReasoningEfforts = hasValidSrcEfforts
    ? normalizeClientSupportedEfforts(src.supportedReasoningEfforts)
    : hasValidBaseEfforts
      ? normalizeClientSupportedEfforts(base.supportedReasoningEfforts)
      : [...VALID_CLIENT_REASONING_EFFORTS];
  const contextWindow = parseLim(src.contextWindow, base.contextWindow, 1024, 200000000);
  const maxOutputTokens = parseLim(src.maxOutputTokens, base.maxOutputTokens, 256, 2000000);
  const detectedContextWindow = parseLim(
    src.detectedContextWindow ?? (src.detectedFromApi ? src.contextWindow : undefined),
    base.detectedContextWindow,
    1024,
    200000000
  );
  const detectedMaxOutputTokens = parseLim(
    src.detectedMaxOutputTokens ?? (src.detectedFromApi ? src.maxOutputTokens : undefined),
    base.detectedMaxOutputTokens,
    256,
    2000000
  );
  return clampClientModelSpec(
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

function sanitizeClientModelSpecsMap(rawSpecs = {}) {
  if (!rawSpecs || typeof rawSpecs !== 'object') return {};
  const out = {};
  for (const [mId, spec] of Object.entries(rawSpecs)) {
    const cleanId = String(mId || '').trim();
    if (!cleanId || !spec || typeof spec !== 'object') continue;
    out[cleanId] = sanitizeClientModelSpec(spec, {}, cleanId);
  }
  return out;
}

function createClientDefaultAgentModel() {
  return {
    authMode: 'third_party_api',
    model: '',
    activeProviderId: '',
    activeProviderName: '',
    apiProtocol: 'openai_chat',
    reasoningEffort: 'medium',
    effectiveReasoningEffort: 'medium',
    supportedReasoningEfforts: [...VALID_CLIENT_REASONING_EFFORTS],
    modelSpecs: {},
    activeModelSpec: null,
    cliPath: '',
    cliArgs: '',
    codexCliPath: '',
    baseUrl: '',
    discoveredModels: [],
    availableModels: [],
    hasApiKey: false,
    apiKeyPreview: '',
    modelSources: [],
    boundProviders: [],
    ownBaseUrl: '',
    ownApiProtocol: 'openai_chat',
    ownDiscoveredModels: [],
    ownHasApiKey: false,
    ownApiKeyPreview: ''
  };
}

const DEFAULT_AGENT_MODELS_CLIENT = {
  assistant: createClientDefaultAgentModel(),
  codex: createClientDefaultAgentModel(),
  dsh: createClientDefaultAgentModel(),
  zcode: createClientDefaultAgentModel()
};

function getClientAgentConfig(pluginId) {
  return state.agentModels?.[pluginId] || DEFAULT_AGENT_MODELS_CLIENT[pluginId] || createClientDefaultAgentModel();
}

function mergeAgentModelsWithDefaults(rawMap = {}) {
  const out = {};
  const allIds = new Set([...Object.keys(DEFAULT_AGENT_MODELS_CLIENT), ...Object.keys(rawMap || {})]);
  for (const pid of allIds) {
    const def = DEFAULT_AGENT_MODELS_CLIENT[pid] || createClientDefaultAgentModel();
    const src = rawMap?.[pid] || {};
    const authMode = 'third_party_api';
    const apiProtocol = normalizeClientApiProtocol(src.apiProtocol, def.apiProtocol);
    const reasoningEffort = normalizeClientReasoningEffort(src.reasoningEffort, def.reasoningEffort);
    const modelSpecs = sanitizeClientModelSpecsMap(src.modelSpecs);
    const discoveredModels = Array.isArray(src.discoveredModels) ? [...src.discoveredModels] : [];
    const availableModels = Array.isArray(src.availableModels) ? [...src.availableModels] : discoveredModels;
    const model = typeof src.model === 'string' && availableModels.includes(src.model) ? src.model : '';
    const activeModelSpec = model && modelSpecs[model] ? modelSpecs[model] : null;
    const supportedReasoningEfforts = normalizeClientSupportedEfforts(activeModelSpec?.supportedReasoningEfforts);
    const baseEffort =
      activeModelSpec?.reasoningEffort && activeModelSpec.reasoningEffort !== 'follow'
        ? activeModelSpec.reasoningEffort
        : reasoningEffort;
    const effectiveReasoningEffort = resolveClientSupportedEffort(baseEffort, supportedReasoningEfforts);
    const rawCliPath = typeof src.cliPath === 'string' && src.cliPath.trim()
      ? src.cliPath
      : (pid === 'codex' && typeof src.codexCliPath === 'string' ? src.codexCliPath : '');
    out[pid] = {
      ...def,
      ...src,
      authMode,
      model,
      activeProviderId: typeof src.activeProviderId === 'string' ? src.activeProviderId : '',
      activeProviderName: typeof src.activeProviderName === 'string' ? src.activeProviderName : '',
      apiProtocol,
      reasoningEffort,
      effectiveReasoningEffort,
      supportedReasoningEfforts,
      modelSpecs,
      activeModelSpec,
      cliPath: rawCliPath,
      cliArgs: typeof src.cliArgs === 'string' ? src.cliArgs : '',
      codexCliPath: pid === 'codex' ? rawCliPath : (typeof src.codexCliPath === 'string' ? src.codexCliPath : ''),
      discoveredModels,
      availableModels,
      modelSources: Array.isArray(src.modelSources) ? src.modelSources : [],
      boundProviders: Array.isArray(src.boundProviders) ? src.boundProviders : [],
      ownBaseUrl: typeof src.ownBaseUrl === 'string' ? src.ownBaseUrl : '',
      ownApiProtocol: normalizeClientApiProtocol(src.ownApiProtocol, apiProtocol),
      ownDiscoveredModels: Array.isArray(src.ownDiscoveredModels) ? [...src.ownDiscoveredModels] : [],
      ownHasApiKey: Boolean(src.ownHasApiKey),
      ownApiKeyPreview: typeof src.ownApiKeyPreview === 'string' ? src.ownApiKeyPreview : ''
    };
  }
  return out;
}

function loadLocalAgentModels() {
  try {
    localStorage.removeItem('dsh_agent_models_cache');
    const cached = JSON.parse(localStorage.getItem('dsh_agent_models_real_v2') || '{}');
    return mergeAgentModelsWithDefaults(cached);
  } catch {
    return mergeAgentModelsWithDefaults({});
  }
}

function saveLocalAgentModels(modelsMap) {
  try {
    localStorage.setItem('dsh_agent_models_real_v2', JSON.stringify(modelsMap));
  } catch {}
}

function applyLocalAgentModelPatch(pluginId, patch = {}) {
  const base = mergeAgentModelsWithDefaults(state.agentModels);
  const existing = base[pluginId] || createClientDefaultAgentModel();
  const current = { ...existing, modelSpecs: { ...(existing.modelSpecs || {}) } };
  current.authMode = 'third_party_api';
  if (patch.apiProtocol !== undefined) {
    current.apiProtocol = normalizeClientApiProtocol(patch.apiProtocol, current.apiProtocol);
  }
  if (patch.reasoningEffort !== undefined) {
    current.reasoningEffort = normalizeClientReasoningEffort(patch.reasoningEffort, current.reasoningEffort);
  }
  if (typeof patch.baseUrl === 'string') {
    current.baseUrl = patch.baseUrl.trim();
  }
  if (typeof patch.cliPath === 'string') {
    const cliVal = patch.cliPath.trim();
    current.cliPath = cliVal;
    if (pluginId === 'codex') {
      current.codexCliPath = cliVal;
    }
  }
  if (typeof patch.cliArgs === 'string') {
    current.cliArgs = patch.cliArgs.trim();
  }
  if (typeof patch.codexCliPath === 'string') {
    const cliVal = patch.codexCliPath.trim();
    for (const k of Object.keys(base)) {
      base[k] = { ...base[k], codexCliPath: cliVal };
    }
    current.codexCliPath = cliVal;
    if (pluginId === 'codex' && typeof patch.cliPath !== 'string') {
      current.cliPath = cliVal;
    }
  }
  if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
    const k = patch.apiKey.trim();
    current.hasApiKey = true;
    current.apiKeyPreview = `${k.slice(0, 4)}***${k.slice(-3)}`;
  }
  if (patch.modelSpecs && typeof patch.modelSpecs === 'object') {
    for (const [mId, spec] of Object.entries(patch.modelSpecs)) {
      const cleanId = String(mId || '').trim();
      if (!cleanId || !spec || typeof spec !== 'object') continue;
      current.modelSpecs[cleanId] = sanitizeClientModelSpec(spec, current.modelSpecs[cleanId], cleanId);
    }
  }
  current.availableModels = [...(current.discoveredModels || [])];

  if (typeof patch.model === 'string' && patch.model.trim()) {
    const m = patch.model.trim();
    if (current.availableModels.includes(m)) {
      current.model = m;
    }
  } else if (!current.availableModels.includes(current.model)) {
    current.model = '';
  }
  current.activeModelSpec = current.model && current.modelSpecs[current.model] ? current.modelSpecs[current.model] : null;
  current.supportedReasoningEfforts = normalizeClientSupportedEfforts(current.activeModelSpec?.supportedReasoningEfforts);
  const baseEffort =
    current.activeModelSpec?.reasoningEffort && current.activeModelSpec.reasoningEffort !== 'follow'
      ? current.activeModelSpec.reasoningEffort
      : current.reasoningEffort;
  current.effectiveReasoningEffort = resolveClientSupportedEffort(baseEffort, current.supportedReasoningEfforts);
  base[pluginId] = current;
  state.agentModels = base;
  saveLocalAgentModels(base);
  return base;
}

function loadSidebarMeta() {
  const def = {
    pinnedSessions: [],
    unreadSessions: [],
    pinnedFolders: [],
    archivedSessions: [],
    archivedFolders: [],
    stowedSubtasks: [],
    renamedSessions: {},
    showArchived: false
  };
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_sidebar_ui_meta') || '{}');
    return {
      pinnedSessions: Array.isArray(raw.pinnedSessions) ? raw.pinnedSessions : [],
      unreadSessions: Array.isArray(raw.unreadSessions) ? raw.unreadSessions : [],
      pinnedFolders: Array.isArray(raw.pinnedFolders) ? raw.pinnedFolders : [],
      archivedSessions: Array.isArray(raw.archivedSessions) ? raw.archivedSessions : [],
      archivedFolders: Array.isArray(raw.archivedFolders) ? raw.archivedFolders : [],
      stowedSubtasks: Array.isArray(raw.stowedSubtasks) ? raw.stowedSubtasks : [],
      renamedSessions: raw.renamedSessions && typeof raw.renamedSessions === 'object' ? raw.renamedSessions : {},
      showArchived: Boolean(raw.showArchived)
    };
  } catch {
    return def;
  }
}

function saveSidebarMeta() {
  try {
    localStorage.setItem('dsh_sidebar_ui_meta', JSON.stringify(state.sidebarMeta));
  } catch {}
}

function loadRightSidebarSlots() {
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_right_sidebar_slots_v1') || 'null');
    return sanitizeRightSidebarSlots(raw);
  } catch {
    return [...DEFAULT_RIGHT_SIDEBAR_SLOTS];
  }
}

function saveRightSidebarSlots() {
  try {
    localStorage.setItem('dsh_right_sidebar_slots_v1', JSON.stringify(state.rightSidebarSlots));
  } catch {}
}

function loadLocalMemos() {
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_ide_memos_v1') || '[]');
    return sanitizeMemoList(raw);
  } catch {
    return [];
  }
}

function saveLocalMemos() {
  try {
    localStorage.setItem('dsh_ide_memos_v1', JSON.stringify(state.memos));
  } catch {}
}

function loadLocalPromptTemplates() {
  try {
    const rawStr = localStorage.getItem('dsh_ide_prompt_templates_v1');
    if (rawStr === null) {
      return sanitizePromptTemplates(DEFAULT_PROMPT_TEMPLATES);
    }
    const raw = JSON.parse(rawStr || '[]');
    return sanitizePromptTemplates(raw);
  } catch {
    return sanitizePromptTemplates(DEFAULT_PROMPT_TEMPLATES);
  }
}

function saveLocalPromptTemplates() {
  try {
    localStorage.setItem('dsh_ide_prompt_templates_v1', JSON.stringify(state.promptTemplates));
  } catch {}
}

const DEFAULT_ORCH_PRESETS = [
  { id: 'auto-full', name: '✦ 全自动', masterPluginId: 'auto', workerPluginIds: ['auto'], reviewerPluginId: 'auto' },
  { id: 'antigravity-dsh-zcode', name: 'Antigravity → DSH → ZCode', masterPluginId: 'antigravity', workerPluginIds: ['dsh'], reviewerPluginId: 'zcode' },
  { id: 'codex-dsh-zcode', name: 'Codex → DSH → ZCode', masterPluginId: 'codex', workerPluginIds: ['dsh'], reviewerPluginId: 'zcode' },
  { id: 'codex-dsh-manual', name: 'Codex → DSH · 手动验', masterPluginId: 'codex', workerPluginIds: ['dsh'], reviewerPluginId: null },
  { id: 'codex-multi-zcode', name: 'Codex → 双子 → ZCode', masterPluginId: 'codex', workerPluginIds: ['dsh', 'zcode'], reviewerPluginId: 'zcode' },
  { id: 'dsh-zcode-codex', name: 'DSH → ZCode → Codex', masterPluginId: 'dsh', workerPluginIds: ['zcode'], reviewerPluginId: 'codex' }
];

function loadOrchConfig() {
  const def = {
    v: 2,
    enabled: true,
    userExplicitlyDisabled: false,
    singlePluginId: 'dsh',
    masterPluginId: 'codex',
    workerPluginIds: ['dsh'],
    reviewerPluginId: 'zcode',
    customPresets: []
  };
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_agent_orchestration_v1') || '{}');
    const rawWorkers = Array.isArray(raw.workerPluginIds) ? raw.workerPluginIds.filter(Boolean) : ['dsh'];
    const workers = rawWorkers.includes('auto')
      ? ['auto']
      : rawWorkers.length > 0
      ? [...new Set(rawWorkers)]
      : ['dsh'];
    const hasV2 = Number(raw.v) >= 2;
    const explicitOff = Boolean(raw.userExplicitlyDisabled);
    const enabled = hasV2 ? raw.enabled !== false : !explicitOff;
    return {
      v: 2,
      enabled,
      userExplicitlyDisabled: !enabled,
      singlePluginId: typeof raw.singlePluginId === 'string' && raw.singlePluginId ? raw.singlePluginId : 'dsh',
      masterPluginId: typeof raw.masterPluginId === 'string' && raw.masterPluginId ? raw.masterPluginId : 'codex',
      workerPluginIds: workers,
      reviewerPluginId:
        raw.reviewerPluginId === null || raw.reviewerPluginId === ''
          ? null
          : raw.reviewerPluginId === 'auto'
          ? 'auto'
          : String(raw.reviewerPluginId || 'zcode'),
      customPresets: Array.isArray(raw.customPresets) ? raw.customPresets : []
    };
  } catch {
    return def;
  }
}

function saveOrchConfig() {
  try {
    localStorage.setItem('dsh_agent_orchestration_v1', JSON.stringify(state.orchestration));
  } catch {}
}

function normalizeClientPolicyMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  if (raw === 'ask') return 'request_review';
  if (raw === 'safe') return 'default';
  return ['request_review', 'default', 'auto', 'turbo'].includes(raw) ? raw : 'auto';
}

function loadLocalPolicyStore() {
  const def = { defaultMode: 'auto', bySession: {} };
  try {
    const rawV2 = localStorage.getItem('dsh_execution_policy_v2');
    if (rawV2) {
      const parsed = JSON.parse(rawV2);
      return {
        defaultMode: normalizeClientPolicyMode(parsed?.defaultMode),
        bySession: parsed?.bySession && typeof parsed.bySession === 'object' ? parsed.bySession : {}
      };
    }
    const legacy = localStorage.getItem('dsh_execution_policy');
    if (legacy) {
      return { defaultMode: normalizeClientPolicyMode(legacy), bySession: {} };
    }
  } catch {}
  return def;
}

function saveLocalPolicyStore(store) {
  try {
    localStorage.setItem('dsh_execution_policy_v2', JSON.stringify(store));
  } catch {}
}

function loadLocalConcurrency() {
  try {
    const n = Number(localStorage.getItem('dsh_task_concurrency'));
    if (Number.isFinite(n)) return Math.max(1, Math.min(8, Math.round(n)));
  } catch {}
  return 2;
}

function saveLocalConcurrency(n) {
  try {
    localStorage.setItem('dsh_task_concurrency', String(n));
  } catch {}
}

const DEFAULT_KEYBINDINGS = {
  cmdPalette: 'Ctrl+K',
  toggleLeft: 'Ctrl+B',
  toggleRight: 'Ctrl+L',
  newSession: 'Ctrl+N',
  pinSession: 'Alt+Shift+P',
  archiveSession: 'Ctrl+Alt+A'
};

const KEYBINDING_LABELS = {
  cmdPalette: '打开命令面板',
  toggleLeft: '显示 / 隐藏左侧边栏',
  toggleRight: '显示 / 隐藏右侧边栏',
  newSession: '新建协同会话',
  pinSession: '置顶 / 取消置顶当前会话',
  archiveSession: '归档 / 取消归档当前会话'
};

const DEFAULT_GENERAL_PREFS = {
  theme: 'dark',
  fontSize: 14,
  stepDisplay: 'detailed',
  stepCollapseTiming: 'after_reply',
  collapsedReplies: 'all',
  codeWorkView: true,
  terminalShell: 'powershell',
  linkOpenMode: 'in_app_sidebar',
  busySendMode: 'queue',
  perfDisplay: 'detailed',
  keybindings: { ...DEFAULT_KEYBINDINGS }
};

function loadGeneralPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_ide_general_prefs_v1') || '{}');
    const legacyTheme = localStorage.getItem('dsh_ide_theme');
    const theme = ['dark', 'light', 'system'].includes(raw.theme)
      ? raw.theme
      : legacyTheme === 'light' || legacyTheme === 'dark'
      ? legacyTheme
      : DEFAULT_GENERAL_PREFS.theme;
    const fontSize = Math.max(12, Math.min(18, Math.round(Number(raw.fontSize) || 14)));
    return {
      theme,
      fontSize,
      stepDisplay: ['detailed', 'compact', 'hidden'].includes(raw.stepDisplay) ? raw.stepDisplay : 'detailed',
      stepCollapseTiming: ['after_reply', 'never', 'always'].includes(raw.stepCollapseTiming)
        ? raw.stepCollapseTiming
        : 'after_reply',
      collapsedReplies: ['all', 'final_only'].includes(raw.collapsedReplies) ? raw.collapsedReplies : 'all',
      codeWorkView: typeof raw.codeWorkView === 'boolean' ? raw.codeWorkView : true,
      terminalShell: ['powershell', 'cmd', 'git_bash', 'wsl'].includes(raw.terminalShell) ? raw.terminalShell : 'powershell',
      linkOpenMode: ['in_app_sidebar', 'system_browser', 'new_tab'].includes(raw.linkOpenMode)
        ? raw.linkOpenMode
        : 'in_app_sidebar',
      busySendMode: ['queue', 'interrupt', 'block'].includes(raw.busySendMode) ? raw.busySendMode : 'queue',
      perfDisplay: ['detailed', 'compact', 'hidden'].includes(raw.perfDisplay) ? raw.perfDisplay : 'detailed',
      keybindings: {
        ...DEFAULT_KEYBINDINGS,
        ...(raw.keybindings && typeof raw.keybindings === 'object' ? raw.keybindings : {})
      }
    };
  } catch {
    return { ...DEFAULT_GENERAL_PREFS, keybindings: { ...DEFAULT_KEYBINDINGS } };
  }
}

function saveGeneralPrefs() {
  try {
    localStorage.setItem('dsh_ide_general_prefs_v1', JSON.stringify(state.generalPrefs));
  } catch {}
}

function formatKeyCombo(e) {
  const key = String(e.key || '');
  if (!key || ['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return '';
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  const normKey = key === ' ' ? 'Space' : key.length === 1 ? key.toUpperCase() : key;
  parts.push(normKey);
  return parts.join('+');
}

function matchesKeyCombo(e, combo) {
  if (!combo) return false;
  const pressed = formatKeyCombo(e);
  return pressed.toLowerCase() === String(combo).trim().toLowerCase();
}

const state = {
  ws: null,
  connected: false,
  reqId: 0,
  pending: new Map(),
  sessions: [],
  activeSessionId: null,
  activeSession: null,
  messages: [],
  plugins: [],
  catalog: [],
  cliProbeCache: {},
  cliInstalling: {},
  cliUpdateScanned: false,
  cliPresets: [],
  customCliEditId: null,
  customCliSelectedPreset: null,
  customCliIdTouched: false,
  flatFiles: [],
  openTabs: [{ ...SPECIAL_TABS.agent }],
  activeTabId: SPECIAL_TABS.agent.id,
  previousTabId: SPECIAL_TABS.agent.id,
  fileContents: new Map(),
  diffMode: false,
  activeTaskId: null,
  queuedTasks: [],
  taskStaleTimer: null,
  pendingAttachments: [],
  uploadingAttachmentCount: 0,
  optionPopup: {
    msgId: null,
    parsed: null,
    multiSelect: false,
    selectedKeys: [],
    customSelected: false,
    customText: '',
    collapsed: false,
    dismissedMsgIds: new Set()
  },
  streamBuffer: '',
  streamReasoningBuffer: '',
  streamReasoningCollapsed: true,
  streamDetailsExpanded: false,
  streamStartedAt: 0,
  streamElapsedTimer: null,
  streamCurrentActivity: '',
  streamSteps: [],
  streamDirty: false,
  streamRaf: null,
  outputFilter: 'all',
  selectedOutputFile: null,
  outputPreviewMode: 'code',
  outputPreviewText: '',
  outputPreviewReqSeq: 0,
  workspaceFileEntries: [],
  wsOutFilter: 'all',
  wsOutQuery: '',
  wsOutSelectedPath: null,
  wsOutPreviewMode: 'render',
  wsOutPreviewInfo: null,
  wsOutPreviewReqSeq: 0,
  workspaceRoot: '',
  defaultWorkspaceRoot: '',
  rightTab: 'changes',
  rightSidebarSlots: loadRightSidebarSlots(),
  billing: null,
  billingVendorFilter: 'all',
  billingSearch: '',
  assistantMemory: {
    sessionId: null,
    habits: [],
    requirements: [],
    reqFilter: 'all',
    query: '',
    editingHabitId: null,
    editingReqId: null,
    habitComposerOpen: false,
    reqComposerOpen: false,
    isolated: false
  },
  memos: loadLocalMemos(),
  memoFilter: 'all',
  memoQuery: '',
  memoCategory: 'todo',
  editingMemoId: null,
  promptTemplates: loadLocalPromptTemplates(),
  promptTplFilter: 'all',
  promptTplQuery: '',
  promptTplCategory: 'system',
  editingPromptTplId: null,
  promptComposerOpen: false,
  appPlugins: [],
  appPluginModalMode: 'template',
  appPluginModalTemplate: 'starter',
  appPluginEditId: null,
  newSessionWsMode: 'existing',
  agentModels: loadLocalAgentModels(),
  modelProviders: [],
  mpCardEditId: null,
  mpCardMode: 'custom',
  mpCardPresetId: '',
  mpCardProtocol: 'openai_chat',
  mpCardDraftModels: [],
  mpCardSelectedModels: [],
  mpCardModelFilter: '',
  mpCardDraftSpecs: {},
  mpCardSpecModel: '',
  mpCardSpecsOpen: false,
  mpCardTargetClis: [],
  reopenSettingsAfterMpCard: false,
  authModalPluginId: null,
  authModalCliOnly: false,
  authModalMode: 'official',
  authModalProtocol: 'openai_chat',
  authModalEffort: 'medium',
  authModalDraftSpecs: {},
  authModalSpecModel: '',
  collapsedWsGroups: new Set(),
  expandedMainDrawers: new Set(),
  collapsedBranchTrunks: new Set(),
  sessionBranchMetaMap: new Map(),
  completedArchiveRoot: '',
  completedArchiveDrive: '',
  completedDrawerOpen: false,
  expandedCompletedFolders: new Set(),
  lastAutoDrawerTargetId: null,
  pendingDelete: null,
  pendingRename: null,
  folderBrowser: { currentDir: '', parentDir: null, selectedDir: '', onSelect: null },
  ctxMenuAnchorRow: null,
  ctxMenuAnchorBtn: null,
  sidebarMeta: loadSidebarMeta(),
  orchestration: loadOrchConfig(),
  policyStore: loadLocalPolicyStore(),
  taskConcurrency: loadLocalConcurrency(),
  speedStats: { runningCount: 0, workerSliceCount: 0, activeConcurrency: 0, queuedCount: 0 },
  approvalQueue: [],
  activeApproval: null,
  turnRailExpanded: false,
  activeTurnIndex: 0,
  turnScrollRaf: null,
  turnFlashTimer: null,
  liveTask: null,
  liveContextUsage: null,
  recentClientErrors: [],
  telemetryConfig: {
    enabled: true,
    autoReportErrors: true,
    endpointHost: 'agent.qianxiang.site',
    recentErrorCount: 0,
    windowMinutes: 5
  },
  betaFeedback: {
    category: 'crash',
    submitting: false,
    previewTimer: null
  },
  forkingInProgress: false,
  pluginZoneFilter: 'all',
  pluginSearchQuery: '',
  expandedPluginPerms: new Set(),
  generalPrefs: loadGeneralPrefs(),
  clientAssistant: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('dsh_client_assistant_v1') || '{}');
      return {
        enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
        plannerPluginId: typeof raw.plannerPluginId === 'string' && raw.plannerPluginId.trim() ? raw.plannerPluginId.trim() : 'codex'
      };
    } catch {
      return { enabled: true, plannerPluginId: 'codex' };
    }
  })(),
  recordingKeybinding: null,
  settingsTab: 'general',
  pendingPreviewUrl: '',
  defenseBreaker: (() => {
    try {
      const raw = JSON.parse(localStorage.getItem('dsh_defense_breaker_v1') || '{}');
      const sens = ['strict', 'balanced', 'relaxed'].includes(raw.sensitivity) ? raw.sensitivity : 'balanced';
      const enabled = Boolean(raw.enabled);
      const hasMods =
        raw.antiStall !== undefined ||
        raw.antiGptDefensive !== undefined ||
        raw.antiDsOverthink !== undefined;
      return {
        enabled,
        antiStall: hasMods ? Boolean(raw.antiStall) : true,
        antiGptDefensive: hasMods ? Boolean(raw.antiGptDefensive) : true,
        antiDsOverthink: hasMods ? Boolean(raw.antiDsOverthink) : true,
        sensitivity: sens
      };
    } catch {
      return {
        enabled: false,
        antiStall: true,
        antiGptDefensive: true,
        antiDsOverthink: true,
        sensitivity: 'balanced'
      };
    }
  })(),
  watchdogRuntime: { taskId: null, estimatedSec: 0, startedAt: 0, timer: null, state: 'stopped' },
  activeWatchdogAlert: null,
  composerLayoutRaf: null,
  foldedComposerBottom: [],
  foldedComposerCtx: [],
  selectSessionReqSeq: 0,
  wsReconnectTimer: null
};

const TASK_STALE_AFTER_MS = 10 * 60 * 1000;
const TASK_STALE_POLL_MS = 15 * 1000;

function stopTaskStaleMonitor() {
  if (state.taskStaleTimer) clearInterval(state.taskStaleTimer);
  state.taskStaleTimer = null;
}

function refreshTaskStaleState() {
  const liveTask = state.liveTask;
  if (!liveTask || liveTask.taskId !== state.activeTaskId) return;
  const isStale = Date.now() - Number(liveTask.lastActivityAt || Date.now()) >= TASK_STALE_AFTER_MS;
  if (isStale === Boolean(liveTask.stalled)) return;
  liveTask.stalled = isStale;
  const meta = getAgentMeta(liveTask.pluginId);
  const stage = liveTask.stageLabel || (liveTask.orchestration?.enabled ? '规划执行' : '任务执行');
  const label = isStale
    ? `${meta.label} · ${stage} 已超过 10 分钟无进度，可点击停止任务`
    : state.streamCurrentActivity || (liveTask.stageLabel ? `${liveTask.stageLabel} (${meta.short})...` : `${meta.label} 执行中...`);
  if ($('streamAgentLabel')) $('streamAgentLabel').textContent = label;
  renderWorkTree();
}

function startTaskStaleMonitor() {
  stopTaskStaleMonitor();
  refreshTaskStaleState();
  state.taskStaleTimer = setInterval(() => {
    refreshTaskStaleState();
    const taskId = state.activeTaskId;
    if (!taskId) return;
    void rpc(ACTIONS.TASK_GET, { taskId })
      .then((task) => {
        if (state.activeTaskId !== taskId) return;
        if (!task || ['completed', 'failed', 'cancelled'].includes(task.status)) {
          const sessionId = state.activeSessionId;
          stopTaskStaleMonitor();
          if (sessionId) void selectSession(sessionId);
          return;
        }
        const updatedAt = Number(task.updatedAt || task.createdAt || 0);
        if (updatedAt > Number(state.liveTask?.lastActivityAt || 0)) {
          state.liveTask.lastActivityAt = updatedAt;
          refreshTaskStaleState();
        }
      })
      .catch(() => {});
  }, TASK_STALE_POLL_MS);
}

function noteLiveTaskActivity(taskId) {
  if (!state.liveTask || state.liveTask.taskId !== taskId) return;
  state.liveTask.lastActivityAt = Date.now();
  refreshTaskStaleState();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderMarkdownLite(mdText) {
  const src = String(mdText || '').replace(/\r\n?/g, '\n');
  const blocks = [];
  const withTokens = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push({ lang: lang || 'text', code });
    return `\n@@CODE_BLOCK_${idx}@@\n`;
  });

  const fmtInline = (t) => {
    const inlineCodes = [];
    const protectedText = String(t || '').replace(/`([^`\n]+)`/g, (_, code) => {
      const tok = `@@INLINECODE_${inlineCodes.length}@@`;
      inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
      return tok;
    });
    const formatted = escapeHtml(protectedText)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
        return `<a class="md-link" href="${url}" data-md-href="${url}">${label}</a>`;
      })
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    return formatted.replace(/@@INLINECODE_(\d+)@@/g, (_, idx) => inlineCodes[Number(idx)] || '');
  };

  const htmlLines = [];
  let listTag = null;
  let inQuote = false;
  const closeList = () => {
    if (listTag) {
      htmlLines.push(`</${listTag}>`);
      listTag = null;
    }
  };
  const closeQuote = () => {
    if (inQuote) {
      htmlLines.push('</blockquote>');
      inQuote = false;
    }
  };

  for (const rawLine of withTokens.split('\n')) {
    const line = rawLine.trimEnd();
    const blockMatch = line.match(/^@@CODE_BLOCK_(\d+)@@$/);
    if (blockMatch) {
      closeList();
      closeQuote();
      const b = blocks[Number(blockMatch[1])];
      const encoded = encodeURIComponent(b.code);
      htmlLines.push(
        `<div class="md-pre-wrap"><div class="md-pre-head"><span class="md-pre-lang">${escapeHtml(b.lang)}</span><button class="copy-code-btn" data-copy-code="${encoded}">复制</button></div><pre class="md-pre"><code>${escapeHtml(b.code)}</code></pre></div>`
      );
      continue;
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      closeList();
      if (!inQuote) {
        htmlLines.push('<blockquote class="md-quote">');
        inQuote = true;
      }
      const qInner = quoteMatch[1];
      const qHeading = qInner.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
      if (qHeading) {
        htmlLines.push(`<div class="md-quote-heading">${fmtInline(qHeading[2])}</div>`);
      } else if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(qInner)) {
        htmlLines.push('<hr class="md-hr">');
      } else if (/^\s*[-*]\s+/.test(qInner)) {
        htmlLines.push(`<div class="md-quote-li">• ${fmtInline(qInner.replace(/^\s*[-*]\s+/, ''))}</div>`);
      } else if (/^\s*\d+\.\s+/.test(qInner)) {
        htmlLines.push(`<div class="md-quote-li">${fmtInline(qInner.trim())}</div>`);
      } else if (qInner.trim()) {
        htmlLines.push(`<p>${fmtInline(qInner)}</p>`);
      }
      continue;
    }
    closeQuote();

    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      closeList();
      const level = Math.min(6, Math.max(1, headingMatch[1].length));
      htmlLines.push(`<h${level}>${fmtInline(headingMatch[2])}</h${level}>`);
    } else if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      closeList();
      htmlLines.push('<hr class="md-hr">');
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (listTag && listTag !== 'ul') closeList();
      if (!listTag) {
        htmlLines.push('<ul>');
        listTag = 'ul';
      }
      htmlLines.push(`<li>${fmtInline(line.replace(/^\s*[-*]\s+/, ''))}</li>`);
    } else if (/^\s*\d+\.\s+/.test(line)) {
      if (listTag && listTag !== 'ol') closeList();
      if (!listTag) {
        htmlLines.push('<ol>');
        listTag = 'ol';
      }
      htmlLines.push(`<li>${fmtInline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      htmlLines.push(`<p>${fmtInline(line)}</p>`);
    }
  }
  closeList();
  closeQuote();
  return `<div class="md-body">${htmlLines.join('')}</div>`;
}

function toast(title, body = '', kind = 'info') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<strong>${escapeHtml(title)}</strong>${body ? `<div class="small muted">${escapeHtml(body)}</div>` : ''}`;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function rpc(action, payload = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!state.ws || state.ws.readyState !== 1) {
      reject(new Error('WebSocket 未连接'));
      return;
    }
    const id = `pc-${++state.reqId}`;
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`RPC 超时: ${action}`));
    }, timeoutMs);
    state.pending.set(id, {
      action,
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); }
    });
    state.ws.send(JSON.stringify(createRequest(id, action, payload)));
  });
}

function updateWelcomeHeroVisibility() {
  const hero = $('chatWelcomeHero');
  if (!hero) return;
  const shouldShow = state.messages.length === 0 && !state.activeTaskId;
  hero.classList.toggle('hidden', !shouldShow);
}

function autoResizePrompt() {
  const el = $('promptInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(160, Math.max(24, el.scrollHeight))}px`;
  syncComposerSendButtons();
}

function connectWs() {
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?local=1`);
  state.ws = ws;

  ws.onopen = async () => {
    state.connected = true;
    $('wsStatusPill').textContent = '● WSS 在线';
    $('wsStatusPill').className = 'sf-pill ok';
    if ($('composerHostStatus')) {
      $('composerHostStatus').textContent = '● 本地内核在线 (WSS 已连接)';
      $('composerHostStatus').className = 'ctx-pop-status ok';
    }
    await bootstrapAll();
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'res' && msg.id && state.pending.has(msg.id)) {
      const h = state.pending.get(msg.id);
      state.pending.delete(msg.id);
      if (msg.ok) {
        h.resolve(msg.data);
      } else {
        const errCode = msg.error?.code || 'RPC_ERROR';
        const errMsg = msg.error?.message || 'RPC Error';
        const err = new Error(errMsg);
        err.code = errCode;
        if (
          !String(h.action || '').startsWith('telemetry.') &&
          !CLIENT_BENIGN_RPC_CODES.has(errCode)
        ) {
          recordClientDiagnosticError({
            category: 'rpc_failure',
            code: errCode,
            module: String(h.action || 'rpc'),
            message: errMsg,
            meta: { action: String(h.action || '') }
          });
        }
        h.reject(err);
      }
      return;
    }
    if (msg.type === 'event') handleEvent(msg.event, msg.payload);
  };

  ws.onclose = () => {
    state.connected = false;
    for (const [id, h] of state.pending.entries()) {
      state.pending.delete(id);
      try {
        h.reject(new Error('WebSocket 连接已断开'));
      } catch {}
    }
    $('wsStatusPill').textContent = '● 连接断开';
    $('wsStatusPill').className = 'sf-pill err';
    if ($('composerHostStatus')) {
      $('composerHostStatus').textContent = '● 连接已断开，重连中...';
      $('composerHostStatus').className = 'ctx-pop-status err';
    }
    if (!state.wsReconnectTimer) {
      state.wsReconnectTimer = setTimeout(() => {
        state.wsReconnectTimer = null;
        connectWs();
      }, 2000);
    }
  };
}

function normalizeLiveStageKey(text = '') {
  return String(text || '')
    .replace(/(?:\s*·\s*)?已用\s*\d+\s*s/gi, '')
    .replace(/\.+$/g, '')
    .trim();
}

function formatLiveToolLabel(toolName = '', summary = '', args = null) {
  const raw = String(toolName || 'tool').trim();
  const base = raw.replace(/^(?:codex|zcode|dsh|antigravity)\./i, '').toLowerCase();
  const labelMap = {
    read_file: '读取文件',
    write_file: '写入文件',
    patch_file: '补丁修改',
    list_files: '扫描目录',
    search_text: '检索代码',
    get_diff: '差异比对',
    run_command: '执行命令',
    command: '执行命令',
    file_change: '文件变更',
    reasoning: '深度思考',
    web_search: '联网检索',
    plan: '梳理计划',
    inspect: '审查代码',
    cli: '运行 CLI',
    mcp: '调用工具'
  };
  const label = labelMap[base] || raw;
  const argObj = args && typeof args === 'object' ? args : {};
  const argHint = argObj.path || argObj.command || argObj.query || '';
  const cleanSummary = String(summary || '').trim();
  const detail = cleanSummary && cleanSummary !== 'running' ? cleanSummary : String(argHint || raw).trim();
  return { label, detail };
}

function formatCompactDuration(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin}分 ${sec}秒` : `${totalMin}分`;
  const hr = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hr}时 ${remMin}分` : `${hr}时`;
}

function cleanActivityLine(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function setStreamActivitySummary(text) {
  const cleaned = cleanActivityLine(text) || '执行中...';
  state.streamCurrentActivity = cleaned;
  const el = $('streamAgentLabel');
  if (el) el.textContent = cleaned;
}

function formatWorkTreeDuration(ms, isLive = false) {
  const safeMs = Math.max(0, Number(ms) || 0);
  if (isLive) return formatCompactDuration(safeMs);
  if (safeMs <= 0) return '';
  if (safeMs < 60000) return `${(safeMs / 1000).toFixed(1)}s`;
  return formatCompactDuration(safeMs);
}

function updateWorkTreeElapsedUi() {
  const body = $('workTreeBody');
  if (!body) return;
  const now = Date.now();
  body.querySelectorAll('[data-wt-started-at]').forEach((el) => {
    const startMs = Number(el.dataset.wtStartedAt || 0);
    if (!Number.isFinite(startMs) || startMs <= 0) return;
    el.textContent = formatWorkTreeDuration(Math.max(0, now - startMs), true);
  });
}

function updateStreamElapsedUi() {
  const elapsedMs = state.streamStartedAt > 0 ? Math.max(0, Date.now() - state.streamStartedAt) : 0;
  const durText = formatCompactDuration(elapsedMs);
  if ($('streamWorkedLabel')) $('streamWorkedLabel').textContent = `正在执行 ${durText}`;
  if ($('streamElapsedLabel')) $('streamElapsedLabel').textContent = durText;
  updateWorkTreeElapsedUi();
}

function startStreamElapsedTimer(startedAtMs = Date.now()) {
  stopStreamElapsedTimer();
  state.streamStartedAt = Number(startedAtMs) > 0 ? Number(startedAtMs) : Date.now();
  updateStreamElapsedUi();
  state.streamElapsedTimer = setInterval(updateStreamElapsedUi, 1000);
}

function stopStreamElapsedTimer() {
  if (state.streamElapsedTimer) clearInterval(state.streamElapsedTimer);
  state.streamElapsedTimer = null;
}

function buildChecklistSvgIcon(status) {
  if (status === 'done') {
    return '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.2"/><path d="M5.4 8.1l1.8 1.8 3.5-3.6"/></svg>';
  }
  if (status === 'running') {
    return '<svg class="stream-dots-icon" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="5.2" cy="5.2" r="1.45"/><circle cx="10.8" cy="5.2" r="1.45"/><circle cx="5.2" cy="10.8" r="1.45"/><circle cx="10.8" cy="10.8" r="1.45"/></svg>';
  }
  if (status === 'error') {
    return '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/></svg>';
  }
  return '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="6.2"/></svg>';
}

function deriveStreamChecklistItems() {
  const milestones = Array.isArray(state.activeSession?.sharedContext?.milestones)
    ? state.activeSession.sharedContext.milestones
    : [];
  const orch = state.liveTask?.orchestration;
  if (milestones.length > 0) {
    const mapped = milestones
      .filter((m) => m && m.title)
      .map((m) => ({
        title: String(m.title),
        status:
          m.status === 'completed'
            ? 'done'
            : m.status === 'failed' || m.status === 'error'
              ? 'error'
              : m.status === 'in_progress' || m.status === 'running'
                ? 'running'
                : 'pending'
      }));
    if (mapped.length > 6) {
      const activeIdx = mapped.findIndex((item) => item.status === 'running' || item.status === 'pending');
      const start = activeIdx >= 0 ? Math.max(0, Math.min(mapped.length - 6, activeIdx - 2)) : Math.max(0, mapped.length - 6);
      return mapped.slice(start, start + 6);
    }
    return mapped;
  }

  if (orch?.enabled) {
    const completedRoles = new Set(state.liveTask?.completedStageRoles || []);
    const activeRole = state.liveTask?.activeStageRole || '';
    const mLabel = AGENT_META[orch.masterPluginId]?.short || orch.masterPluginId || 'Codex';
    const wLabels = (orch.workerPluginIds || []).map((id) => AGENT_META[id]?.short || id).join(' + ') || 'DSH';
    const items = [];

    const masterDone = completedRoles.has('master_plan') || ['worker_exec', 'reviewer_verify'].includes(activeRole);
    items.push({
      title: `主 Agent 规划分工 (${mLabel})`,
      status: masterDone ? 'done' : 'running'
    });

    const workerDone = completedRoles.has('worker_exec') || activeRole === 'reviewer_verify';
    items.push({
      title: `子 Agent 编码实现 (${wLabels})`,
      status: workerDone ? 'done' : masterDone ? 'running' : 'pending'
    });

    if (orch.reviewerPluginId) {
      const rLabel = AGENT_META[orch.reviewerPluginId]?.short || orch.reviewerPluginId;
      const reviewDone = completedRoles.has('reviewer_verify');
      items.push({
        title: `验收 Agent 质量验收 (${rLabel})`,
        status: reviewDone ? 'done' : workerDone ? 'running' : 'pending'
      });
    }
    return items;
  }

  const stageSteps = (Array.isArray(state.streamSteps) ? state.streamSteps : []).filter((s) => s.kind === 'stage');
  const deduped = [];
  const seenKeys = new Set();
  for (const s of stageSteps) {
    const clean = cleanActivityLine(s.detail || s.label);
    if (!clean || /正在执行第\s*\d+\s*步/.test(clean)) continue;
    const key = normalizeLiveStageKey(clean);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push({
      title: clean,
      status: s.status === 'error' ? 'error' : s.status === 'running' ? 'running' : 'done'
    });
  }
  return deduped.length >= 2 ? deduped.slice(-6) : [];
}

function renderStreamChecklist() {
  const box = $('streamChecklistBox');
  const list = $('streamChecklistList');
  if (!box || !list) return;
  const items = deriveStreamChecklistItems();
  if (!items || items.length === 0) {
    box.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  list.innerHTML = items
    .map((item) => {
      const cls =
        item.status === 'done'
          ? 'is-done'
          : item.status === 'running'
            ? 'is-running'
            : item.status === 'error'
              ? 'is-error'
              : 'is-pending';
      return `<div class="stream-checklist-item ${cls}"><span class="stream-checklist-icon">${buildChecklistSvgIcon(item.status)}</span><span class="stream-checklist-text">${escapeHtml(item.title)}</span></div>`;
    })
    .join('');
}

function renderStreamStepIcon(status = 'done') {
  if (status === 'running') {
    return '<svg class="stream-step-ring is-spin" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.5"/><path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }
  if (status === 'error') {
    return '<svg class="stream-step-ring" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.35" stroke-dasharray="2.5 2"/><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/></svg>';
  }
  return '<svg class="stream-step-ring" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity="0.32" stroke-width="1.3"/><path d="M5.3 8.15l1.95 1.95 3.65-4.1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function renderLiveStepsList() {
  const list = $('streamStepsList');
  const countEl = $('streamStepsCount');
  const steps = Array.isArray(state.streamSteps) ? state.streamSteps : [];
  if (countEl) countEl.textContent = `${steps.length} 步`;
  if (list) {
    list.innerHTML = steps
      .map((s) => {
        const cls = s.status === 'running' ? 'is-running' : s.status === 'error' ? 'is-error' : 'is-done';
        const icon = renderStreamStepIcon(s.status === 'running' ? 'running' : s.status === 'error' ? 'error' : 'done');
        const durSec =
          s.startedAt && s.finishedAt && s.finishedAt >= s.startedAt
            ? `${Math.max(0.1, (s.finishedAt - s.startedAt) / 1000).toFixed(1)}s`
            : s.startedAt && s.status === 'running'
              ? `${Math.max(0, Math.round((Date.now() - s.startedAt) / 1000))}s`
              : '';
        return `
        <div class="stream-step-row ${cls}" title="${escapeHtml(s.detail || s.label)}">
          <span class="stream-step-dot ${cls}">${icon}</span>
          <span class="stream-step-badge">${escapeHtml(s.label || '步骤')}</span>
          <span class="stream-step-detail">${escapeHtml(s.detail || '')}</span>
          ${durSec ? `<span class="stream-step-time">${escapeHtml(durSec)}</span>` : ''}
        </div>`;
      })
      .join('');
    if (state.streamDetailsExpanded) list.scrollTop = list.scrollHeight;
  }
  renderStreamChecklist();
  syncStreamDetailsDrawer();
}

function upsertLiveStep({ kind = 'tool', tool = '', label = '', detail = '', status = 'done' } = {}) {
  if (!Array.isArray(state.streamSteps)) state.streamSteps = [];
  const steps = state.streamSteps;
  const cleanDetail = String(detail || '').trim();
  const cleanLabel = String(label || tool || '步骤').trim();
  if (!cleanDetail && !cleanLabel) return;
  const now = Date.now();

  if (kind === 'tool' && (status === 'done' || status === 'error')) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].kind === 'tool' && steps[i].tool === tool && steps[i].status === 'running') {
        steps[i].status = status;
        if (cleanDetail) steps[i].detail = cleanDetail;
        steps[i].finishedAt = now;
        renderLiveStepsList();
        return;
      }
    }
  }

  if (kind === 'stage') {
    const nextKey = normalizeLiveStageKey(cleanDetail);
    const last = steps[steps.length - 1];
    if (last && last.kind === 'stage' && normalizeLiveStageKey(last.detail) === nextKey) {
      last.detail = cleanDetail;
      last.status = status;
      last.updatedAt = now;
      if (status === 'done') last.finishedAt = now;
      renderLiveStepsList();
      return;
    }
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      if (steps[i].kind === 'stage' && steps[i].status === 'running') {
        steps[i].status = 'done';
        steps[i].finishedAt = now;
      }
    }
  }

  if (steps.length >= 40) steps.shift();
  steps.push({
    kind,
    tool,
    label: cleanLabel,
    detail: cleanDetail || cleanLabel,
    status,
    startedAt: now,
    ...(status === 'done' || status === 'error' ? { finishedAt: now } : {})
  });
  renderLiveStepsList();
}

function syncStreamDetailsDrawer() {
  const liveBox = $('streamLiveBox');
  const drawer = $('streamDetailsDrawer');
  const stepsBox = $('streamStepsBox');
  const rBox = $('streamReasoningBox');
  const emptyEl = $('streamDetailsEmpty');
  const rMeta = $('streamReasoningMeta');
  const rText = $('streamReasoningContent');
  const workedBtn = $('btnToggleStreamWorked');
  const detailsBtn = $('btnToggleStreamDetails');

  const expanded = Boolean(state.streamDetailsExpanded);
  const steps = Array.isArray(state.streamSteps) ? state.streamSteps : [];
  const hasSteps = steps.length > 0;
  const hasReasoning = Boolean(state.streamReasoningBuffer && state.streamReasoningBuffer.trim());

  if (liveBox) liveBox.setAttribute('data-details-open', expanded ? 'true' : 'false');
  if (workedBtn) workedBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (detailsBtn) detailsBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

  if (drawer) drawer.classList.toggle('hidden', !expanded);
  if (stepsBox) stepsBox.classList.toggle('hidden', !hasSteps);
  if (rBox) rBox.classList.toggle('hidden', !hasReasoning);
  if (rMeta) rMeta.textContent = hasReasoning ? `${state.streamReasoningBuffer.length} 字` : '0 字';
  if (emptyEl) emptyEl.classList.toggle('hidden', !expanded || hasSteps || hasReasoning);

  if (expanded) {
    if ($('streamStepsList')) $('streamStepsList').scrollTop = $('streamStepsList').scrollHeight;
    if (rText) rText.scrollTop = rText.scrollHeight;
  }
}

function syncStreamReasoningUi() {
  syncStreamDetailsDrawer();
}

function resetLiveStreamPanels({ preserveExpanded = false } = {}) {
  state.streamBuffer = '';
  state.streamReasoningBuffer = '';
  state.streamSteps = [];
  state.streamCurrentActivity = '';
  state.streamDirty = false;
  if (!preserveExpanded) {
    state.streamDetailsExpanded = false;
  }
  state.streamReasoningCollapsed = !state.streamDetailsExpanded;
  if ($('streamLiveContent')) {
    $('streamLiveContent').textContent = '';
    $('streamLiveContent').classList.add('hidden');
  }
  if ($('streamReasoningContent')) $('streamReasoningContent').textContent = '';
  if ($('streamReasoningBox')) $('streamReasoningBox').classList.add('hidden');
  if ($('streamStepsList')) $('streamStepsList').innerHTML = '';
  if ($('streamStepsBox')) $('streamStepsBox').classList.add('hidden');
  if ($('streamToolStrip')) {
    $('streamToolStrip').innerHTML = '';
    $('streamToolStrip').classList.add('hidden');
  }
  renderStreamChecklist();
  syncStreamDetailsDrawer();
}

function toggleStreamDetailsDrawer() {
  state.streamDetailsExpanded = !state.streamDetailsExpanded;
  state.streamReasoningCollapsed = !state.streamDetailsExpanded;
  syncStreamDetailsDrawer();
}

$('btnToggleStreamWorked')?.addEventListener('click', toggleStreamDetailsDrawer);
$('btnToggleStreamDetails')?.addEventListener('click', toggleStreamDetailsDrawer);

function scheduleStreamFlush() {
  if (state.streamRaf) return;
  state.streamRaf = requestAnimationFrame(() => {
    state.streamRaf = null;
    if (!state.streamDirty) return;
    state.streamDirty = false;
    const liveEl = $('streamLiveContent');
    if (liveEl) {
      const hasBody = Boolean(state.streamBuffer);
      liveEl.classList.toggle('hidden', !hasBody);
      liveEl.textContent = state.streamBuffer;
      liveEl.scrollTop = liveEl.scrollHeight;
    }
    const rEl = $('streamReasoningContent');
    if (rEl) {
      rEl.textContent = state.streamReasoningBuffer;
      if (state.streamDetailsExpanded) {
        rEl.scrollTop = rEl.scrollHeight;
      }
    }
    syncStreamDetailsDrawer();
  });
}

function appendUniqueMessage(m) {
  if (!m) return;
  if (m.id && state.messages.some((existing) => existing.id === m.id)) return;
  state.messages.push(m);
  appendMessageCard(m);
  if (state.activeSession) syncBranchHeaderUi(state.activeSession);
  renderContextMeter();
}

function syncComposerSendButtons() {
  const hasActive = Boolean(state.activeTaskId);
  const hasInput = Boolean(
    $('promptInput')?.value?.trim() ||
    (Array.isArray(state.pendingAttachments) && state.pendingAttachments.length > 0)
  );
  const cancelBtn = $('btnCancelTask');
  const sendBtn = $('btnDispatchTask');

  if (hasInput) {
    cancelBtn?.classList.add('hidden');
    if (sendBtn) {
      sendBtn.classList.remove('hidden', 'is-idle-wave');
      sendBtn.classList.add('is-enter-send');
      sendBtn.title = hasActive
        ? '排队发送下一条任务 (Enter) · Ctrl/Cmd+Enter 中断当前并立即发送'
        : '发送指令 (Enter)';
    }
  } else if (hasActive) {
    cancelBtn?.classList.remove('hidden');
    if (sendBtn) {
      sendBtn.classList.add('hidden');
      sendBtn.classList.remove('is-enter-send');
    }
  } else {
    cancelBtn?.classList.add('hidden');
    if (sendBtn) {
      sendBtn.classList.remove('hidden', 'is-enter-send');
      sendBtn.classList.add('is-idle-wave');
      sendBtn.title = '输入内容后按 Enter 发送';
    }
  }
}

function renderComposerQueueBar() {
  const bar = $('composerQueueBar');
  if (!bar) return;
  const items = Array.isArray(state.queuedTasks) ? state.queuedTasks : [];
  if (items.length === 0) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    syncComposerSendButtons();
    return;
  }
  const MAX_VISIBLE_QUEUE_ITEMS = 3;
  const visibleItems = items.slice(0, MAX_VISIBLE_QUEUE_ITEMS);
  const overflowItems = items.slice(MAX_VISIBLE_QUEUE_ITEMS);
  const overflowCount = overflowItems.length;
  const overflowTitle = overflowItems
    .map((q, i) => `#${MAX_VISIBLE_QUEUE_ITEMS + i + 1} ${String(q.prompt || '排队任务').replace(/\s+/g, ' ').trim()}`)
    .join('\n');

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="composer-queue-head">
      <span class="composer-queue-badge">排队等待 · ${items.length} 项</span>
      <span class="composer-queue-head-right">
        <span class="composer-queue-hint">前序完成后自动思考</span>
        ${items.length >= 2 ? '<button type="button" class="composer-queue-clear-all" data-cancel-all-queued="1" title="取消全部排队任务">清空</button>' : ''}
      </span>
    </div>
    <div class="composer-queue-list">
      ${visibleItems
        .map((q, idx) => {
          const text = String(q.prompt || '排队任务').replace(/\s+/g, ' ').trim();
          return `
            <div class="composer-queue-item" data-queue-task-id="${escapeHtml(q.taskId)}">
              <span class="composer-queue-idx">#${idx + 1}</span>
              <span class="composer-queue-text" title="${escapeHtml(text)}">${escapeHtml(text)}</span>
              <span class="composer-queue-status">排队中</span>
              <button type="button" class="composer-queue-cancel" data-cancel-queued-task="${escapeHtml(q.taskId)}" title="取消该排队任务" aria-label="取消排队任务">×</button>
            </div>
          `;
        })
        .join('')}
      ${overflowCount > 0 ? `
        <div class="composer-queue-more" title="${escapeHtml(overflowTitle)}">
          <span class="composer-queue-more-pill">+${overflowCount}</span>
          <span>还有 ${overflowCount} 项排队等待…</span>
        </div>
      ` : ''}
    </div>
  `;
  bar.querySelectorAll('[data-cancel-queued-task]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const tid = btn.dataset.cancelQueuedTask;
      if (!tid) return;
      try {
        await rpc(ACTIONS.TASK_CANCEL, { taskId: tid });
      } catch (err) {
        toast('取消排队任务失败', err?.message || '请稍后重试', 'warn');
      }
    };
  });
  bar.querySelector('[data-cancel-all-queued]')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const ids = items.map((q) => q.taskId).filter(Boolean);
    if (ids.length === 0) return;
    const results = await Promise.allSettled(ids.map((tid) => rpc(ACTIONS.TASK_CANCEL, { taskId: tid })));
    const failedCount = results.filter((r) => r.status === 'rejected').length;
    if (failedCount > 0) {
      toast('部分排队任务取消失败', `${failedCount} 项未能取消，请稍后重试`, 'warn');
    }
  });
  syncComposerSendButtons();
}

function handleQueuedTaskSettledEvent(payload) {
  const evtTaskId = payload?.task?.id || '';
  if (!evtTaskId || evtTaskId === state.activeTaskId) return false;
  if (!Array.isArray(state.queuedTasks) || !state.queuedTasks.some((q) => q.taskId === evtTaskId)) {
    return false;
  }
  state.queuedTasks = state.queuedTasks.filter((q) => q.taskId !== evtTaskId);
  if (payload.session) {
    const sIdx = state.sessions.findIndex((item) => item.id === payload.session.id);
    if (sIdx >= 0) state.sessions[sIdx] = payload.session;
    if (payload.sessionId === state.activeSessionId) state.activeSession = payload.session;
  }
  if (payload.sessionId === state.activeSessionId) {
    if (payload.message) appendUniqueMessage(payload.message);
    renderComposerQueueBar();
    updateWelcomeHeroVisibility();
    renderWorkTree();
    renderSpeedUI();
  } else {
    renderComposerQueueBar();
  }
  refreshMonitorSnapshot();
  return true;
}

function handleEvent(eventName, payload) {
  switch (eventName) {
    case EVENTS.TASK_STARTED:
      if (payload.sessionId === state.activeSessionId) {
        const isQueuedEvent = Boolean(payload.queued || payload.task?.status === 'queued');
        if (isQueuedEvent && state.activeTaskId && state.activeTaskId !== payload.task?.id) {
          if (payload.triggerUserMessage) appendUniqueMessage(payload.triggerUserMessage);
          if (payload.compiledAssistantMessage) appendUniqueMessage(payload.compiledAssistantMessage);
          if (payload.handoffMessage) appendUniqueMessage(payload.handoffMessage);
          if (payload.userMessage) appendUniqueMessage(payload.userMessage);
          if (payload.routingMessage) appendUniqueMessage(payload.routingMessage);
          const qEntry = {
            taskId: payload.task.id,
            prompt: payload.userMessage?.content || payload.task.prompt || '排队任务',
            pluginId: payload.task.pluginId,
            createdAt: Number(payload.task.createdAt || Date.now()),
            queueReason: payload.queueReason || '排队等待中...'
          };
          const qIdx = (state.queuedTasks || []).findIndex((q) => q.taskId === qEntry.taskId);
          if (qIdx >= 0) state.queuedTasks[qIdx] = qEntry;
          else state.queuedTasks = [...(state.queuedTasks || []), qEntry];
          renderComposerQueueBar();
          syncComposerOptionPopup();
          updateWelcomeHeroVisibility();
          renderWorkTree();
          renderSpeedUI();
          toast('已加入排队', payload.queueReason || '当前任务完成后将自动开始思考与执行');
          break;
        }

        state.queuedTasks = (state.queuedTasks || []).filter((q) => q.taskId !== payload.task?.id);
        state.activeTaskId = payload.task.id;
        state.liveContextUsage = null;
        renderDefenseBreakerUi();
        const taskStartedAt = Number(payload.task?.createdAt || Date.now());
        state.liveTask = {
          taskId: payload.task.id,
          pluginId: payload.task.pluginId,
          progressPct: payload.task.progressPct || (isQueuedEvent ? 0 : 5),
          stageLabel: isQueuedEvent ? (payload.queueReason || '排队等待前序任务完成...') : '',
          startedAt: taskStartedAt,
          stageStartedAt: taskStartedAt,
          lastActivityAt: Date.now(),
          stalled: false,
          orchestration: payload.orchestration || null,
          completedStageRoles: []
        };
        startTaskStaleMonitor();
        resetLiveStreamPanels({ preserveExpanded: false });
        startStreamElapsedTimer(Number(payload.task?.createdAt || Date.now()));
        $('streamLiveBox').classList.remove('hidden');
        if (isQueuedEvent) {
          setStreamActivitySummary(payload.queueReason || '排队等待前序任务完成...');
        } else if (payload.clientAssistant) {
          setStreamActivitySummary('客户端需求助手正在分析需求...');
        } else if (payload.orchestration?.enabled) {
          const mLabel = AGENT_META[payload.orchestration.masterPluginId]?.short || payload.orchestration.masterPluginId;
          const autoPrefix = payload.orchestration?.autoRouting?.used ? '自动指派 · ' : '';
          setStreamActivitySummary(`${autoPrefix}主 Agent (${mLabel}) 规划分工中...`);
        } else {
          setStreamActivitySummary(`${AGENT_META[payload.task.pluginId]?.label || payload.task.pluginId} 执行中...`);
        }
        renderStreamChecklist();
        upsertLiveStep({
          kind: 'stage',
          label: isQueuedEvent ? '排队等待' : '启动任务',
          detail: state.streamCurrentActivity.replace(/\.+$/, ''),
          status: 'running'
        });
        $('streamPctLabel').textContent = isQueuedEvent ? '排队中' : `${payload.task.progressPct || 5}%`;
        renderComposerQueueBar();
        if (payload.triggerUserMessage) appendUniqueMessage(payload.triggerUserMessage);
        if (payload.compiledAssistantMessage) appendUniqueMessage(payload.compiledAssistantMessage);
        if (payload.handoffMessage) appendUniqueMessage(payload.handoffMessage);
        if (payload.userMessage) appendUniqueMessage(payload.userMessage);
        if (payload.routingMessage) appendUniqueMessage(payload.routingMessage);
        syncComposerOptionPopup();
        updateWelcomeHeroVisibility();
        renderWorkTree();
        renderSpeedUI();
        syncBranchHeaderUi(state.activeSession);
        renderContextMeter();
      }
      break;
    case EVENTS.TASK_TOOL:
      if (payload.sessionId === state.activeSessionId && (!payload.taskId || payload.taskId === state.activeTaskId)) {
        noteLiveTaskActivity(payload.taskId || state.activeTaskId);
        const toolName = String(payload.tool || 'tool');
        const toolStatus = String(payload.status || 'done');
        const { label, detail } = formatLiveToolLabel(toolName, payload.summary, payload.args);
        upsertLiveStep({
          kind: 'tool',
          tool: toolName,
          label,
          detail,
          status: toolStatus
        });
        setStreamActivitySummary(detail ? `${label} · ${detail}` : label);
      }
      break;
    case EVENTS.TASK_REASONING:
      if (payload.sessionId === state.activeSessionId && (!payload.taskId || payload.taskId === state.activeTaskId)) {
        noteLiveTaskActivity(payload.taskId || state.activeTaskId);
        const chunk = String(payload.delta || '');
        if (chunk) {
          if (state.streamReasoningBuffer.length < 16000) {
            state.streamReasoningBuffer += chunk.slice(0, 16000 - state.streamReasoningBuffer.length);
          }
          const lastStep = state.streamSteps?.[state.streamSteps.length - 1];
          const hasActiveReasoningStep =
            lastStep && lastStep.status === 'running' && /reasoning|思考/i.test(String(lastStep.tool || lastStep.label || ''));
          if (!hasActiveReasoningStep) {
            upsertLiveStep({
              kind: 'tool',
              tool: 'reasoning',
              label: '深度思考',
              detail: payload.stageLabel ? `${payload.stageLabel} · 推理中` : '正在分析与推理方案',
              status: 'running'
            });
          }
          if (!state.streamCurrentActivity || /准备|启动|思考/.test(state.streamCurrentActivity)) {
            setStreamActivitySummary(payload.stageLabel ? `${payload.stageLabel} · 正在思考...` : '正在深度思考...');
          }
          state.streamDirty = true;
          scheduleStreamFlush();
        }
      }
      break;
    case EVENTS.TASK_DELTA:
      if (payload.sessionId === state.activeSessionId && (!payload.taskId || payload.taskId === state.activeTaskId)) {
        noteLiveTaskActivity(payload.taskId || state.activeTaskId);
        state.streamBuffer += payload.delta;
        state.streamDirty = true;
        scheduleStreamFlush();
      }
      break;
    case EVENTS.TASK_PROGRESS:
      if (
        payload.sessionId === state.activeSessionId &&
        payload.queued &&
        payload.taskId &&
        payload.taskId !== state.activeTaskId
      ) {
        const qItem = (state.queuedTasks || []).find((q) => q.taskId === payload.taskId);
        if (qItem && payload.stageLabel) {
          qItem.queueReason = payload.stageLabel;
          renderComposerQueueBar();
        }
        break;
      }
      if (payload.sessionId === state.activeSessionId && (!payload.taskId || payload.taskId === state.activeTaskId)) {
        noteLiveTaskActivity(payload.taskId || state.activeTaskId);
        $('streamPctLabel').textContent = `${payload.progressPct}%`;
        if (payload.contextUsage) {
          state.liveContextUsage = payload.contextUsage;
          renderContextMeter();
        }
        if (payload.contextUsage?.note) {
          upsertLiveStep({
            kind: 'stage',
            label: '上下文压缩',
            detail: payload.contextUsage.note,
            status: 'done'
          });
        }
        if (payload.stageLabel) {
          const shortAgent = AGENT_META[payload.pluginId]?.short || payload.pluginId;
          setStreamActivitySummary(`${payload.stageLabel} (${shortAgent})`);
          if (!payload.contextUsage?.note) {
            upsertLiveStep({
              kind: 'stage',
              label: '阶段进度',
              detail: payload.stageLabel,
              status: Number(payload.progressPct) >= 95 ? 'done' : 'running'
            });
          }
        }
        if (state.liveTask) {
          state.liveTask.pluginId = payload.pluginId || state.liveTask.pluginId;
          state.liveTask.progressPct = payload.progressPct || state.liveTask.progressPct;
          state.liveTask.stageLabel = payload.stageLabel || state.liveTask.stageLabel;
          renderStreamChecklist();
          renderWorkTree();
        }
      }
      break;
    case EVENTS.TASK_STAGE_COMPLETED:
      if (payload.session) {
        const sIdx = state.sessions.findIndex((item) => item.id === payload.session.id);
        if (sIdx >= 0) state.sessions[sIdx] = payload.session;
      }
      if (payload.sessionId === state.activeSessionId) {
        noteLiveTaskActivity(payload.taskId || state.activeTaskId);
        if (payload.handoffMessage) appendUniqueMessage(payload.handoffMessage);
        if (payload.message) appendUniqueMessage(payload.message);
        if (state.liveTask && payload.stageRole) {
          state.liveTask.completedStageRoles.push(payload.stageRole);
        }
        resetLiveStreamPanels({ preserveExpanded: true });
        if (state.liveTask && state.liveTask.taskId === payload.taskId) {
          const orch = state.liveTask.orchestration;
          let nextPluginId = null;
          let nextStageLabel = '';
          let nextStageRole = '';
          if (payload.stageRole === 'master_plan' && orch?.enabled) {
            nextPluginId = orch.workerPluginIds?.[0] || state.liveTask.pluginId;
            nextStageLabel = '主 Agent 已完成规划 · 子 Agent 启动中';
            nextStageRole = 'worker_exec';
          } else if (
            payload.stageRole === 'worker_exec' &&
            orch?.reviewerPluginId &&
            Array.isArray(orch.workerPluginIds) &&
            orch.workerPluginIds.length === 1
          ) {
            nextPluginId = orch.reviewerPluginId;
            nextStageLabel = '子 Agent 已完成执行 · 验收 Agent 启动中';
            nextStageRole = 'reviewer_verify';
          }
          if (nextPluginId) {
            state.liveTask.pluginId = nextPluginId;
            state.liveTask.stageLabel = nextStageLabel;
            state.liveTask.activeStageRole = nextStageRole;
            state.liveTask.stageStartedAt = Date.now();
            state.liveTask.lastActivityAt = Date.now();
            state.liveTask.stalled = false;
            const nextMeta = getAgentMeta(nextPluginId);
            setStreamActivitySummary(`${nextMeta.label} · ${nextStageLabel}`);
            renderStreamChecklist();
          }
        }
        updateWelcomeHeroVisibility();
        if (payload.session) {
          state.activeSession = payload.session;
          renderTaskWidget();
          renderSharedContext();
          const newlyTouched = payload.message?.metadata?.touchedFiles || [];
          const latestPath = newlyTouched[newlyTouched.length - 1]?.path || null;
          renderOutputFilesPanel({ autoSelectPath: latestPath });
          loadFileTree();
        }
        renderWorkTree();
      }
      refreshMonitorSnapshot();
      break;
    case EVENTS.TASK_COMPLETED:
      if (handleQueuedTaskSettledEvent(payload)) break;
      if(state.activeTaskId&&payload.task?.id&&payload.task.id!==state.activeTaskId)break;
      if (payload.session) {
        const sIdx = state.sessions.findIndex((item) => item.id === payload.session.id);
        if (sIdx >= 0) state.sessions[sIdx] = payload.session;
      }
      if (payload.sessionId === state.activeSessionId) {
        stopTaskStaleMonitor();
        stopStreamElapsedTimer();
        stopWatchdogRuntime();
        state.activeTaskId = null;
        state.liveTask = null;
        state.liveContextUsage = null;
        state.streamDetailsExpanded = false;
        $('streamLiveBox').classList.add('hidden');
        syncComposerSendButtons();
        if (payload.handoffMessage) appendUniqueMessage(payload.handoffMessage);
        if (payload.message) appendUniqueMessage(payload.message);
        updateWelcomeHeroVisibility();
        state.activeSession = payload.session;
        renderTaskWidget();
        renderSharedContext();
        const newlyTouched = payload.message?.metadata?.touchedFiles || [];
        const latestPath = newlyTouched[newlyTouched.length - 1]?.path || null;
        renderOutputFilesPanel({ autoSelectPath: latestPath });
        loadFileTree();
        renderWorkTree();
        const timing = state.generalPrefs?.stepCollapseTiming || 'after_reply';
        if (timing === 'after_reply' || timing === 'always') {
          setTaskStepsCollapsed(true);
        }
        renderSpeedUI();
        syncBranchHeaderUi(state.activeSession);
        renderContextMeter();
        syncComposerOptionPopup();
      }
      refreshMonitorSnapshot();
      break;
    case EVENTS.TASK_FAILED:
    case EVENTS.TASK_CANCELLED:
      if (handleQueuedTaskSettledEvent(payload)) break;
      if(state.activeTaskId&&payload.task?.id&&payload.task.id!==state.activeTaskId)break;
      if (payload.sessionId === state.activeSessionId) {
        stopTaskStaleMonitor();
        const isCurrentOrUnset = !state.activeTaskId || !payload.task?.id || payload.task.id === state.activeTaskId;
        if (isCurrentOrUnset) {
          stopStreamElapsedTimer();
          stopWatchdogRuntime();
          state.activeTaskId = null;
          state.liveTask = null;
          state.liveContextUsage = null;
          state.streamDetailsExpanded = false;
          $('streamLiveBox').classList.add('hidden');
          syncComposerSendButtons();
        }
        if (payload.message) {
          appendUniqueMessage(payload.message);
        }
        updateWelcomeHeroVisibility();
        renderWorkTree();
        renderSpeedUI();
        syncBranchHeaderUi(state.activeSession);
        renderContextMeter();
        syncComposerOptionPopup();
      }
      break;
    case EVENTS.SESSION_AGENT_SWITCHED:
      toast('子分支切换成功', `已切至 ${AGENT_META[payload.toPlugin]?.label || payload.toPlugin} 并同步共享上下文`);
      loadSessions(payload.session.id);
      break;
    case EVENTS.SESSION_CREATED:
      if (payload?.silentSelect && payload?.session) {
        const idx = state.sessions.findIndex((item) => item.id === payload.session.id);
        if (idx >= 0) state.sessions[idx] = payload.session;
        else state.sessions.unshift(payload.session);
        renderSidebarSessions();
      } else {
        loadSessions(payload.session.id);
      }
      break;
    case EVENTS.SESSION_DELETED: {
      const deleted = payload?.deletedSessionIds || [];
      if (state.activeSessionId && deleted.includes(state.activeSessionId)) {
        state.activeSessionId = null;
        state.activeSession = null;
      }
      loadSessions();
      if (payload?.deletedOnDisk) loadFileTree();
      break;
    }
    case EVENTS.SESSION_UPDATED:
      if (payload.session) {
        const idx = state.sessions.findIndex((item) => item.id === payload.session.id);
        if (idx >= 0) {
          state.sessions[idx] = payload.session;
        } else {
          state.sessions.unshift(payload.session);
        }
        if (state.sidebarMeta?.renamedSessions?.[payload.session.id] === payload.session.title) {
          delete state.sidebarMeta.renamedSessions[payload.session.id];
          saveSidebarMeta();
        }
        renderSidebarSessions();
        syncRetryControlsInMessages(payload.session);
        if (
          state.liveTask &&
          state.activeSessionId &&
          (payload.session.parentSessionId === state.activeSessionId ||
            payload.session.sessionHierarchy?.rootSessionId === state.activeSessionId)
        ) {
          renderWorkTree();
        }
      }
      if (payload.session?.id === state.activeSessionId) {
        if (payload.rollback && !state._rollbackInFlight) {
          selectSession(payload.session.id, { userInitiated: false });
          break;
        }
        state.activeSession = payload.session;
        $('agentSessionTitle').textContent = getSessionHeaderTitle(payload.session);
        if (isSessionIsolated(payload.session)) {
          renderSessionIsolationState(payload.session);
        } else {
          renderSessionIsolationState(null);
          $('activeSessionGoal').textContent = payload.session.goal;
          syncBranchHeaderUi(payload.session);
          renderTaskWidget();
          renderSharedContext();
          renderOutputFilesPanel();
        }
      } else if (state.activeSession) {
        syncBranchHeaderUi(state.activeSession);
      }
      break;
    case EVENTS.WORKSPACE_CHANGED: {
      if (state._fileTreeRefreshTimer) clearTimeout(state._fileTreeRefreshTimer);
      state._fileTreeRefreshTimer = setTimeout(() => {
        state._fileTreeRefreshTimer = null;
        loadFileTree();
      }, 250);
      const changedItems = Array.isArray(payload.files) && payload.files.length > 0
        ? payload.files
        : payload.path
          ? [{ path: payload.path, action: payload.action, pluginId: payload.pluginId }]
          : [];
      for (const ch of changedItems) {
        if (!ch?.path) continue;
        if (payload.sessionId === state.activeSessionId) {
          upsertLiveOutputFile({
            path: ch.path,
            action: ch.action || payload.action,
            pluginId: ch.pluginId || payload.pluginId,
            summary: '任务执行中写入'
          });
        } else if (ch.path === state.selectedOutputFile) {
          loadOutputFilePreview(ch.path);
        }
        if (ch.path === state.wsOutSelectedPath) {
          loadWorkspaceOutputPreview(ch.path);
        }
        if (state.activeTabId === `file:${ch.path}`) openFileTab(ch.path, state.diffMode);
      }
      break;
    }
    case EVENTS.CLI_INSTALL_PROGRESS: {
      const pid = String(payload?.pluginId || '').trim().toLowerCase();
      if (!pid) break;
      const pct = Math.max(0, Math.min(100, Math.round(Number(payload?.progress) || 20)));
      if (payload?.stage === 'done') {
        const nextInst = { ...(state.cliInstalling || {}) };
        delete nextInst[pid];
        state.cliInstalling = nextInst;
      } else {
        state.cliInstalling = {
          ...(state.cliInstalling || {}),
          [pid]: {
            message: payload?.message || '正在安装...',
            progress: pct,
            npmPackage: payload?.npmPackage || ''
          }
        };
      }
      if (state.authModalPluginId === pid && !$('modalAgentAuth')?.classList.contains('hidden')) {
        setFetchStatusLine('codexCliStatusLine', payload?.message || '正在处理 CLI 安装...', payload?.stage === 'done' ? 'ok' : 'muted');
        const modalBtn = $('btnInstallAgentCli');
        if (modalBtn && payload?.stage !== 'done') {
          modalBtn.disabled = true;
          modalBtn.textContent = `安装中 ${pct}%`;
        }
      }
      if (!$('modalCustomCliPlugin')?.classList.contains('hidden')) {
        const modalPid = (state.customCliModalInstallingPid || $('customCliId')?.value || '').trim().toLowerCase();
        if (modalPid && modalPid === pid) {
          $('customCliNpmProgress')?.classList.remove('hidden');
          if ($('customCliNpmProgressMsg')) {
            $('customCliNpmProgressMsg').textContent = payload?.message || '正在下载并安装...';
          }
          if ($('customCliNpmProgressPct')) {
            $('customCliNpmProgressPct').textContent = `${pct}%`;
          }
          if ($('customCliNpmProgressFill')) {
            $('customCliNpmProgressFill').style.width = `${Math.max(4, pct)}%`;
          }
        }
      }
      if (payload?.stage === 'done' || !updateCliInstallProgressDom(pid)) {
        renderCliPluginsSection();
      }
      break;
    }
    case EVENTS.PLUGIN_UPDATED:
      if (payload?.probe && payload?.pluginId) {
        state.cliProbeCache = { ...(state.cliProbeCache || {}), [payload.pluginId]: payload.probe };
      }
      if (payload?.category === 'app') {
        loadAppPlugins();
      } else {
        loadPlugins();
        if (
          ['model_updated', 'model_provider_updated', 'model_provider_deleted', 'create_custom', 'update_custom', 'uninstall'].includes(
            payload?.action
          )
        ) {
          loadAgentModels();
          if (typeof loadModelProviders === 'function') loadModelProviders();
        }
      }
      break;
    case EVENTS.DESKTOP_FRAME:
      break;
    case EVENTS.MONITOR_SNAPSHOT:
      renderMonitorSnapshot(payload);
      break;
    case EVENTS.ALERT_SECURITY:
      toast(payload.title || '安全越权拦截', payload.message, 'security');
      break;
    case EVENTS.ALERT_EXCEPTION:
      toast(payload.title || '异常提醒', payload.message, 'warn');
      break;
    case EVENTS.POLICY_UPDATED:
      if (payload?.mode) {
        const cleanMode = normalizeClientPolicyMode(payload.mode);
        if (payload.defaultMode) {
          state.policyStore.defaultMode = normalizeClientPolicyMode(payload.defaultMode);
        }
        const keySid = getPolicySessionKey(payload.rootSessionId || payload.sessionId || null);
        if (keySid) {
          if (cleanMode === state.policyStore.defaultMode) {
            delete state.policyStore.bySession[keySid];
          } else {
            state.policyStore.bySession[keySid] = cleanMode;
          }
          if (payload.sessionId && payload.sessionId !== keySid) {
            delete state.policyStore.bySession[payload.sessionId];
          }
        } else {
          state.policyStore.defaultMode = cleanMode;
        }
        saveLocalPolicyStore(state.policyStore);
        renderPolicyUI();
      }
      break;
    case EVENTS.APPROVAL_REQUIRED:
      enqueueApprovalRequest(payload);
      break;
    case EVENTS.SPEED_UPDATED:
      if (payload && Number.isFinite(Number(payload.concurrency))) {
        state.taskConcurrency = Math.max(1, Math.min(8, Math.round(Number(payload.concurrency))));
        applySpeedStatsPayload(payload);
        saveLocalConcurrency(state.taskConcurrency);
        renderSpeedUI();
      }
      break;
    case EVENTS.WATCHDOG_STATUS:
      if (payload?.sessionId === state.activeSessionId) {
        handleWatchdogStatusEvent(payload);
      }
      break;
    case EVENTS.WATCHDOG_ALERT:
      if (payload?.alertId) {
        openWatchdogAlertModal(payload);
      }
      break;
    case EVENTS.BILLING_UPDATED:
      if (payload?.billing) {
        state.billing = payload.billing;
        if (!$('modalSettings')?.classList.contains('hidden') && state.settingsTab === 'account') {
          renderAccountBillingPane(payload.billing);
        }
      }
      break;
    case EVENTS.ASSISTANT_MEMORY_UPDATED:
      if (payload) {
        if (Array.isArray(payload.habits)) {
          state.assistantMemory.habits = payload.habits;
        }
        if (Array.isArray(payload.requirements) && (!payload.sessionId || payload.sessionId === state.activeSessionId)) {
          state.assistantMemory.requirements = payload.requirements;
          state.assistantMemory.sessionId = payload.sessionId || state.activeSessionId;
          state.assistantMemory.isolated = false;
        }
        renderAssistantMemoryPanel();
      }
      break;
    case EVENTS.QUICK_CHAT_DELTA:
      if (payload?.chatId) {
        if (payload.status) updateQuickChatStatus(payload.chatId, payload.status);
        if (payload.delta) appendQuickChatDelta(payload.chatId, payload.delta);
      }
      break;
    default:
      break;
  }
}

async function bootstrapAll() {
  state.cliUpdateScanned = false;
  state.cliScanPromise = null;
  await Promise.allSettled([
    loadFileTree(),
    loadCompletedArchiveConfig(),
    loadPlugins(),
    loadAppPlugins(),
    loadAgentModels(),
    loadModelProviders(),
    loadSessions(),
    loadExecutionPolicy(),
    loadSpeedConfig(),
    loadTerminalShellSetting(),
    loadAssistantMemory(),
    loadTelemetryConfig(),
    refreshMonitorSnapshot()
  ]);
  renderTabs();
  const hasCurrent = state.activeTabId && state.openTabs.some((t) => t.id === state.activeTabId);
  activateTab(hasCurrent ? state.activeTabId : SPECIAL_TABS.agent.id);
}

// --- Multi-Tab Editor & Gutter ---
function openSpecialTab(key) {
  const def = SPECIAL_TABS[key];
  if (!def) return;
  if (!state.openTabs.some((t) => t.id === def.id)) {
    state.openTabs.push({ ...def });
  }
  activateTab(def.id);
}

function toggleSpecialTab(key) {
  const def = SPECIAL_TABS[key];
  if (!def) return;
  if (state.activeTabId === def.id) {
    const prevId = state.previousTabId;
    const canRestore = prevId && prevId !== def.id && state.openTabs.some((t) => t.id === prevId);
    activateTab(canRestore ? prevId : SPECIAL_TABS.agent.id);
    return;
  }
  openSpecialTab(key);
}

async function openFileTab(relPath, showDiff = false) {
  const tabId = `file:${relPath}`;
  const isDirty = state.dirtyFiles?.has?.(relPath);
  if (!isDirty) {
    try {
      const file = await rpc(ACTIONS.WORKSPACE_READ_FILE, { path: relPath });
      if (file.isBinary) {
        toast('二进制文件不支持源码编辑', file.message || relPath, 'info');
        return;
      }
      state.fileContents.set(relPath, file.content ?? '');
    } catch (err) {
      toast('无法打开文件', err?.message || relPath, 'warn');
      return;
    }
  }
  if (!state.openTabs.some((t) => t.id === tabId)) {
    state.openTabs.push({
      id: tabId,
      title: relPath.split('/').pop(),
      kind: 'file',
      path: relPath,
      viewId: 'cview-code'
    });
  }
  state.diffMode = showDiff;
  activateTab(tabId);
  if (showDiff) {
    try {
      await refreshDiffViewer(relPath);
    } catch (err) {
      toast('加载 Diff 失败', err?.message || relPath, 'warn');
    }
  }
}

function closeTab(tabId) {
  const idx = state.openTabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  if (state.openTabs[idx].pinned) return;
  const [removed] = state.openTabs.splice(idx, 1);
  if (removed?.kind === 'file' && removed.path) {
    state.fileContents.delete(removed.path);
    state.dirtyFiles?.delete?.(removed.path);
  }
  if (state.openTabs.length === 0) {
    state.openTabs.push({ ...SPECIAL_TABS.agent });
  }
  if (state.activeTabId === tabId) {
    const next = state.openTabs[Math.max(0, idx - 1)];
    activateTab(next.id);
  } else {
    renderTabs();
  }
}

function activateTab(tabId) {
  if (state.activeTabId && state.activeTabId !== tabId) {
    const prevTab = state.openTabs.find((t) => t.id === state.activeTabId);
    if (prevTab?.kind === 'file' && prevTab.path && $('codeEditor')) {
      state.fileContents.set(prevTab.path, $('codeEditor').value);
    }
    state.previousTabId = state.activeTabId;
  }
  state.activeTabId = tabId;
  const tab = state.openTabs.find((t) => t.id === tabId) || state.openTabs[0];
  renderTabs();

  document.querySelectorAll('.center-view').forEach((v) => v.classList.add('hidden'));
  $(tab.viewId).classList.remove('hidden');

  $('btnLeftPlugins')?.classList.toggle('active', tab.id === SPECIAL_TABS.plugins.id);
  $('btnLeftContext')?.classList.toggle('active', tab.id === SPECIAL_TABS.context.id);
  $('btnSidebarPairing')?.classList.toggle('active', tab.id === SPECIAL_TABS.pairing.id);

  const isFile = tab.kind === 'file';
  $('fileToolbar').classList.toggle('hidden', !isFile);
  if (isFile) {
    $('codeEditor').value = state.fileContents.get(tab.path) ?? '';
    updateLineNumbers();
    updateCursorPos();
    setEditorDiffMode(state.diffMode);
    if (state.diffMode) {
      refreshDiffViewer(tab.path).catch((err) => toast('加载 Diff 失败', err?.message || tab.path, 'warn'));
    }
  } else if (tab.kind === 'pairing') {
    loadPairingInfo();
  } else if (tab.id === SPECIAL_TABS.plugins.id) {
    ensureInitialCliScan();
  }
  syncFileTreeSelection();
  if (state.flatFiles.length === 0 && state.connected) {
    loadFileTree().catch(() => {});
  }
}

function renderTabs() {
  const bar = $('editorTabs');
  if (bar) bar.innerHTML = '';
}

function updateLineNumbers() {
  const text = $('codeEditor').value || '';
  const lineCount = text.split('\n').length;
  const nums = [];
  for (let i = 1; i <= lineCount; i += 1) nums.push(i);
  $('lineGutter').textContent = nums.join('\n');
}

function updateCursorPos() {
  const ed = $('codeEditor');
  const before = ed.value.slice(0, ed.selectionStart || 0).split('\n');
  $('sbCursorPos').textContent = `Ln ${before.length}, Col ${(before[before.length - 1]?.length || 0) + 1}`;
}

$('codeEditor').addEventListener('input', () => {
  const activeTab = state.openTabs.find((t) => t.id === state.activeTabId);
  if (activeTab?.kind === 'file' && activeTab.path) {
    state.fileContents.set(activeTab.path, $('codeEditor').value);
    if (!state.dirtyFiles) state.dirtyFiles = new Set();
    state.dirtyFiles.add(activeTab.path);
  }
  updateLineNumbers();
  updateCursorPos();
});
$('codeEditor').addEventListener('scroll', () => {
  $('lineGutter').scrollTop = $('codeEditor').scrollTop;
});
$('codeEditor').addEventListener('click', updateCursorPos);
$('codeEditor').addEventListener('keyup', updateCursorPos);

function setEditorDiffMode(isDiff) {
  state.diffMode = isDiff;
  $('btnModeCode').classList.toggle('active', !isDiff);
  $('btnModeDiff').classList.toggle('active', isDiff);
  $('codeModeWrap').classList.toggle('hidden', isDiff);
  $('diffViewer').classList.toggle('hidden', !isDiff);
}

async function refreshDiffViewer(relPath) {
  const diff = await rpc(ACTIONS.WORKSPACE_GET_DIFF, { path: relPath });
  if (diff.isBinary) {
    $('diffViewer').innerHTML = '<div class="of-empty">二进制文件不支持文本 Diff 对比</div>';
    return;
  }
  const lines = (diff.unifiedDiff || '(无变更差异)').split('\n');
  $('diffViewer').innerHTML = lines
    .map((ln) => {
      const cls = ln.startsWith('+++') || ln.startsWith('---') ? 'hdr' : ln.startsWith('+') ? 'add' : ln.startsWith('-') ? 'del' : '';
      return `<div class="diff-line ${cls}">${escapeHtml(ln)}</div>`;
    })
    .join('');
}

// --- Workspace Tree & File Output ---
function extBadge(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (ext === 'docx' || ext === 'doc' || ext === 'rtf') return '<span class="ext-tag ext-docx">W</span>';
  if (ext === 'pdf') return '<span class="ext-tag ext-pdf">PDF</span>';
  if (ext === 'html' || ext === 'htm') return '<span class="ext-tag ext-html">HTML</span>';
  if (ext === 'md' || ext === 'markdown') return '<span class="ext-tag ext-md">MD</span>';
  if (ext === 'txt' || ext === 'log' || ext === 'csv' || ext === 'tsv') return '<span class="ext-tag ext-txt">TXT</span>';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return '<span class="ext-tag ext-img">IMG</span>';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return '<span class="ext-tag ext-js">JS</span>';
  if (ext === 'py') return '<span class="ext-tag ext-py">PY</span>';
  if (ext === 'json') return '<span class="ext-tag ext-json">{}</span>';
  return '<span class="ext-tag muted">•</span>';
}

function classifyOutputFile(entry) {
  const ext = String(entry?.ext || `.${String(entry?.name || '').split('.').pop()}`).toLowerCase();
  if (['.bat', '.cmd', '.ps1', '.sh'].includes(ext)) return 'launcher';
  if (['.docx', '.doc', '.rtf'].includes(ext)) return 'word';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.pdf') return 'pdf';
  if (['.txt', '.log', '.csv', '.tsv'].includes(ext)) return 'txt';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(ext)) return 'image';
  return 'other';
}

function formatBytesShort(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function revealFileInFolder(relPath = '') {
  try {
    const res = await rpc(ACTIONS.WORKSPACE_REVEAL_IN_FOLDER || 'workspace.revealInFolder', { path: relPath || '' });
    toast('已打开所在目录', res?.dirPath || relPath || state.workspaceRoot);
  } catch (err) {
    toast('打开文件夹失败', err?.message || '请稍后重试', 'warn');
  }
}

async function openFileExternally(relPath, { autoEnsureLauncher = false, triggerBtn = null } = {}) {
  if (!relPath && !autoEnsureLauncher) return;
  const origHtml = triggerBtn ? triggerBtn.innerHTML : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg><span>启动中...</span>';
  }
  try {
    const res = await rpc(
      ACTIONS.WORKSPACE_OPEN_EXTERNAL || 'workspace.openExternal',
      {
        path: relPath || '',
        autoEnsureLauncher: Boolean(autoEnsureLauncher),
        pluginId: getActivePluginId(),
        clientWillOpenUrl: false
      },
      120000
    );
    const launchedPath = res?.path || relPath || '';
    if (res?.generatedFiles?.length > 0 || res?.mode === 'generated_file') {
      await loadFileTree();
    }
    if (res?.url) {
      let openedInBrowser = Boolean(res.osOpened);
      if (!openedInBrowser) {
        try {
          const w = window.open(res.url, '_blank');
          if (w && !w.closed) {
            try { w.focus(); } catch {}
            openedInBrowser = true;
          }
        } catch {}
      }
      const actionsRow = triggerBtn?.closest?.('.msg-deliverable-actions');
      if (actionsRow) {
        let liveLink = actionsRow.querySelector('[data-live-url]');
        if (!liveLink) {
          liveLink = document.createElement('a');
          liveLink.className = 'msg-launch-sub-btn';
          liveLink.dataset.liveUrl = '1';
          liveLink.target = '_blank';
          liveLink.rel = 'noopener noreferrer';
          actionsRow.appendChild(liveLink);
        }
        liveLink.href = res.url;
        liveLink.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg><span>${escapeHtml(res.url)}</span>`;
      }
      if (openedInBrowser) {
        toast(
          res.osOpened
            ? res.reused
              ? '已在默认浏览器打开运行中页面'
              : '已在默认浏览器打开网页'
            : '已在浏览器新标签打开网页',
          res.url
        );
      } else {
        toast('服务已启动，请点击卡片中的网址打开', res.url, 'warn');
      }
      return;
    }

    if (res?.osOpened === false) {
      toast('打开动作未确认，请检查本地关联程序', launchedPath || res?.url || '', 'warn');
    } else if (res?.mode === 'generated_file') {
      toast('已后台生成并直接打开文件', launchedPath);
    } else if (/\.(pptx?|ppt)$/i.test(launchedPath)) {
      toast('已直接打开 PPT 文件', launchedPath);
    } else if (/\.html?$/i.test(launchedPath)) {
      toast('已在默认浏览器打开网页', launchedPath);
    } else if (/\.(docx?|xlsx?|pdf)$/i.test(launchedPath)) {
      toast('已直接打开文档文件', launchedPath);
    } else if (res?.mode === 'silent_script') {
      toast('已静默执行完成', launchedPath);
    } else {
      toast('已调用系统程序打开', launchedPath);
    }
  } catch (err) {
    toast('启动或打开失败', err?.message || '请稍后重试', 'warn');
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = origHtml;
    }
  }
}

function getRecentWorkspaces() {
  try {
    const raw = JSON.parse(localStorage.getItem('dsh_recent_workspaces') || '[]');
    return Array.isArray(raw) ? raw.filter((p) => typeof p === 'string' && p.trim()) : [];
  } catch {
    return [];
  }
}

function recordRecentWorkspace(dirPath) {
  if (!dirPath) return;
  const list = [dirPath, ...getRecentWorkspaces().filter((p) => p !== dirPath)].slice(0, 8);
  try { localStorage.setItem('dsh_recent_workspaces', JSON.stringify(list)); } catch {}
}

async function loadFileTree() {
  const res = await rpc(ACTIONS.WORKSPACE_GET_TREE);
  state.workspaceRoot = res.rootDir;
  if (!state.defaultWorkspaceRoot) state.defaultWorkspaceRoot = res.rootDir;
  recordRecentWorkspace(res.rootDir);

  const folderName = res.rootDir.split(/[/\\]/).filter(Boolean).pop() || 'WORKSPACE';
  $('workspaceFolderName').textContent = folderName.toUpperCase();
  if ($('composerFolderLabel')) $('composerFolderLabel').textContent = folderName;

  const container = $('fileTree');
  container.innerHTML = '';
  const flat = [];
  const entries = [];

  const renderNodes = (nodes, depth) => {
    for (const node of nodes) {
      const row = document.createElement('div');
      const isSelected = state.activeTabId === `file:${node.path}`;
      row.className = `tree-row ${isSelected ? 'active' : ''}`;
      row.style.paddingLeft = `${8 + depth * 12}px`;

      if (node.type === 'dir') {
        row.innerHTML = `<span class="tree-name"><span class="muted">▾</span> ${escapeHtml(node.name)}</span><button type="button" class="tree-row-reveal" title="在系统文件管理器打开此目录">${SVG_FOLDER_OPEN}</button>`;
        row.querySelector('.tree-row-reveal').onclick = (e) => {
          e.stopPropagation();
          revealFileInFolder(node.path);
        };
      } else {
        flat.push(node.path);
        const parts = String(node.path || '').split('/');
        parts.pop();
        entries.push({
          name: node.name,
          path: node.path,
          dir: parts.join('/'),
          ext: node.ext || `.${String(node.name || '').split('.').pop().toLowerCase()}`,
          size: node.size || 0,
          mtimeMs: node.mtimeMs || 0,
          modifiedBy: node.modifiedBy || null,
          changeKind: node.changeKind || null
        });
        row.dataset.treePath = node.path;
        const gitMark = node.modifiedBy
          ? `<span class="git-badge ${node.changeKind === 'created' ? 'git-u' : 'git-m'}" title="由 ${escapeHtml(node.modifiedBy)} 修改">${node.changeKind === 'created' ? 'U' : 'M'}</span>`
          : '';
        row.innerHTML = `<span class="tree-name">${extBadge(node.name)}${escapeHtml(node.name)}</span>${gitMark}<button type="button" class="tree-row-reveal" title="跳转至该文件所在文件夹">${SVG_FOLDER_OPEN}</button>`;
        row.querySelector('.tree-row-reveal').onclick = (e) => {
          e.stopPropagation();
          revealFileInFolder(node.path);
        };
        row.onclick = () => {
          const cat = classifyOutputFile({ name: node.name, ext: node.ext });
          if (['word', 'pdf', 'html', 'image'].includes(cat)) {
            state.wsOutSelectedPath = node.path;
            setRightCollapsed(false);
            setRightTab('files');
            loadWorkspaceOutputPreview(node.path);
          } else {
            openFileTab(node.path, false);
          }
        };
      }
      container.appendChild(row);
      if (node.children?.length) renderNodes(node.children, depth + 1);
    }
  };
  renderNodes(res.tree, 0);
  state.flatFiles = flat;
  entries.sort((a, b) => {
    const aIsDoc = classifyOutputFile(a) !== 'other' ? 1 : 0;
    const bIsDoc = classifyOutputFile(b) !== 'other' ? 1 : 0;
    if (aIsDoc !== bIsDoc) return bIsDoc - aIsDoc;
    return (b.mtimeMs || 0) - (a.mtimeMs || 0) || a.path.localeCompare(b.path);
  });
  state.workspaceFileEntries = entries;
  if ($('wsOutputFilesCount')) {
    $('wsOutputFilesCount').textContent = String(entries.length);
  }
  renderWorkspaceOutputFiles();
  scheduleComposerResponsiveLayout();
}

function syncFileTreeSelection() {
  const container = $('fileTree');
  if (!container) return;
  container.querySelectorAll('.tree-row[data-tree-path]').forEach((row) => {
    row.classList.toggle('active', state.activeTabId === `file:${row.dataset.treePath}`);
  });
}

function getParentDir(dirPath) {
  const clean = String(dirPath || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '';
  const idx = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('/'));
  if (idx < 0) return '';
  const parent = clean.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  return parent || '/';
}

function joinDirPath(parentDir, folderName) {
  const base = String(parentDir || '').trim().replace(/[\\/]+$/, '');
  const name = String(folderName || '').trim();
  if (!base) return name;
  if (!name) return base;
  const sep = base.includes('\\') || /^[a-zA-Z]:/.test(base) ? '\\' : '/';
  return `${base}${sep}${name}`;
}

function isValidFolderName(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  return !/[<>:"/\\|?*]/.test(trimmed);
}

function removeRecentWorkspace(dirPath) {
  if (!dirPath) return;
  const norm = dirPath.trim().replace(/[\\/]+$/, '').toLowerCase();
  const list = getRecentWorkspaces().filter((p) => p.trim().replace(/[\\/]+$/, '').toLowerCase() !== norm);
  try { localStorage.setItem('dsh_recent_workspaces', JSON.stringify(list)); } catch {}
}

// --- Sessions & Agent Canvas ---
const SVG_FOLDER =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const SVG_FOLDER_OPEN =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';
const SVG_NEW_WINDOW =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
const SVG_FOLDER_CHECK =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="m9 14 2 2 4-4"/></svg>';
const SVG_PLUS =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const SVG_MORE =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const SVG_RENAME =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const SVG_PIN =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const SVG_PIN_MINI =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const SVG_UNREAD =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8"/><circle cx="19" cy="5" r="2.5" fill="currentColor" stroke="none"/></svg>';
const SVG_COPY =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const SVG_SPLIT =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7" height="16" rx="1.5"/><rect x="14" y="4" width="7" height="9" rx="1.5"/><line x1="17.5" y1="16" x2="17.5" y2="21"/><line x1="15" y1="18.5" x2="20" y2="18.5"/></svg>';
const SVG_ARCHIVE =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><polyline points="10 13 12 15 14 13"/><line x1="12" y1="11" x2="12" y2="15"/></svg>';
const SVG_ISOLATE =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><rect x="9" y="11" width="6" height="5" rx="1"/><path d="M10 11V9a2 2 0 0 1 4 0v2"/></svg>';
const SVG_TRASH =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>';
const SVG_BRANCH =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
const SVG_BRANCH_MINI =
  '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
const SVG_RETRY =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';

function getSubtaskRetryStatus(session) {
  if (!session) return { role: 'main', retryable: false, isRunning: false, isRecovered: false, kind: '' };
  const role = getSessionRole(session);
  if (role !== 'subtask' && role !== 'review') {
    return { role, retryable: false, isRunning: false, isRecovered: false, kind: '' };
  }
  const hier = session.sessionHierarchy || session.sharedContext?.sessionHierarchy || {};
  const execStatus = hier.executionStatus || '';
  const reviewStatus = hier.reviewStatus || '';
  const isRunning = execStatus === 'running' || reviewStatus === 'running';
  if (role === 'review') {
    const isCancelled = execStatus === 'cancelled' || reviewStatus === 'cancelled';
    const retryable = !isRunning && (isCancelled || execStatus === 'failed' || reviewStatus === 'failed');
    const isRecovered = !isRunning && execStatus === 'completed' && reviewStatus === 'passed';
    return {
      role,
      retryable,
      isRunning,
      isRecovered,
      kind: isCancelled ? 'cancelled' : 'review_failed'
    };
  }
  const isCancelled = execStatus === 'cancelled' || reviewStatus === 'cancelled';
  const retryable =
    !isRunning && (isCancelled || execStatus === 'failed' || reviewStatus === 'failed' || reviewStatus === 'needs_fix');
  const isRecovered =
    !isRunning &&
    execStatus === 'completed' &&
    reviewStatus !== 'failed' &&
    reviewStatus !== 'needs_fix';
  const kind = isCancelled
    ? 'cancelled'
    : execStatus === 'failed'
    ? 'exec_failed'
    : reviewStatus === 'needs_fix'
    ? 'needs_fix'
    : 'review_failed';
  return { role, retryable, isRunning, isRecovered, kind };
}

function syncRetryControlsInMessages(session) {
  if (!session?.id) return;
  const st = getSubtaskRetryStatus(session);
  const escId =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(session.id) : session.id;
  document.querySelectorAll(`[data-retry-slot="${escId}"]`).forEach((slot) => {
    if (st.isRecovered) {
      slot.innerHTML = '<span class="sess-status-pill is-ok">✓ 已恢复完成</span>';
    } else if (st.isRunning) {
      slot.innerHTML = `<span class="sess-status-pill is-running">${st.kind === 'cancelled' ? '▶ 继续执行中...' : '↻ 重试恢复中...'}</span>`;
    } else if (st.retryable) {
      const btnText = st.kind === 'cancelled' ? '▶ 从当前进度继续' : '↻ 重试恢复';
      const btnTitle = st.kind === 'cancelled' ? '承接上次打断前进度继续执行，跳过重复规划' : '原地重试恢复并自动刷新交付入口';
      slot.innerHTML = `<button type="button" class="msg-retry-subtask-btn" data-retry-subtask="${escapeHtml(
        session.id
      )}" title="${btnTitle}">${btnText}</button>`;
      slot.querySelectorAll('[data-retry-subtask]').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          retrySubtaskSession(btn.dataset.retrySubtask, { triggerBtn: btn });
        };
      });
    }
  });
  document.querySelectorAll(`.msg-alert-retry-btn[data-retry-subtask="${escId}"]`).forEach((btn) => {
    if (st.isRecovered) {
      btn.disabled = true;
      btn.textContent = '✓ 已恢复完成';
      btn.classList.add('is-done');
    } else if (st.isRunning) {
      btn.disabled = true;
      btn.textContent = st.kind === 'cancelled' ? '▶ 继续执行中...' : '↻ 重试恢复中...';
    } else if (st.retryable) {
      btn.disabled = false;
      btn.textContent = st.kind === 'cancelled' ? '▶ 从当前进度继续' : '↻ 重试恢复此子任务';
    }
  });
}

function normalizeWsKey(rawPath) {
  return String(rawPath || '').trim().replace(/[\\/]+$/, '').toLowerCase() || '__unbound__';
}

const initSearchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
const initWorkspaceParam = (initSearchParams.get('workspace') || '').trim();
const initSessionParam = (initSearchParams.get('session') || '').trim();
state.windowFocus = {
  workspacePath: initWorkspaceParam,
  workspaceKey: initWorkspaceParam ? normalizeWsKey(initWorkspaceParam) : '',
  initialSessionId: initSessionParam,
  appliedInitial: false
};

function getFocusedFolderLabel(workspacePath = state.windowFocus?.workspacePath || '') {
  const clean = String(workspacePath || '').trim().replace(/[\\/]+$/, '');
  if (!clean) return '全部项目';
  return clean.split(/[/\\]/).filter(Boolean).pop() || clean;
}

function syncWindowDocumentTitle(session = state.activeSession) {
  const focusedPath = state.windowFocus?.workspacePath || '';
  if (!focusedPath) {
    document.title = 'CDZ antihuman';
    return;
  }
  const folderName = getFocusedFolderLabel(focusedPath);
  const sessTitle = session ? getSessionDisplayTitle(session) : '';
  document.title = sessTitle ? `${sessTitle} · ${folderName} · CDZ antihuman` : `${folderName} · CDZ antihuman`;
}

function clearWindowWorkspaceFocus() {
  state.windowFocus.workspacePath = '';
  state.windowFocus.workspaceKey = '';
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch {}
  syncWindowDocumentTitle(state.activeSession);
  renderSidebarSessions(state.activeSessionId);
}

function openWorkspacePopupWindow({ workspacePath = '', sessionId = '', label = '' } = {}) {
  const url = new URL(window.location.origin + window.location.pathname);
  if (workspacePath) url.searchParams.set('workspace', workspacePath);
  if (sessionId) url.searchParams.set('session', sessionId);

  const count = ((state.newWindowCascadeCount || 0) % 6);
  state.newWindowCascadeCount = count + 1;
  const availW = Math.max(900, window.screen?.availWidth || window.innerWidth || 1280);
  const availH = Math.max(660, window.screen?.availHeight || window.innerHeight || 820);
  const width = Math.min(1360, Math.max(960, Math.round(availW * 0.84)));
  const height = Math.min(920, Math.max(680, Math.round(availH * 0.86)));
  const offset = count * 30;
  const maxLeft = Math.max(0, availW - width);
  const maxTop = Math.max(0, availH - height);
  const left = Math.min(maxLeft, 48 + offset);
  const top = Math.min(maxTop, 36 + offset);

  const keyRaw = sessionId || workspacePath || 'root';
  const slug = String(keyRaw).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-36) || 'main';
  const winName = `dsh-win-${slug}`;
  const features = `popup=yes,resizable=yes,scrollbars=yes,width=${width},height=${height},left=${left},top=${top}`;
  const win = window.open(url.toString(), winName, features);
  if (!win) {
    toast('无法打开新窗口', '请允许浏览器弹出本站点窗口后重试', 'warn');
    return null;
  }
  try {
    win.focus?.();
  } catch {}
  if (label) {
    toast('已在新窗口打开', label);
  }
  return win;
}

function pickBestSessionInGroup(group) {
  const list = Array.isArray(group?.sessions) ? group.sessions : [];
  if (list.length === 0) return null;
  if (state.activeSessionId && list.some((s) => s.id === state.activeSessionId)) {
    return list.find((s) => s.id === state.activeSessionId);
  }
  return (
    list.find((s) => !isSessionArchived(s, group.key) && !isSessionCompletedStowed(s) && !isSessionIsolated(s)) ||
    list.find((s) => !isSessionArchived(s, group.key) && !isSessionCompletedStowed(s)) ||
    list[0]
  );
}

function openFolderInNewWindow(group) {
  const bestSession = pickBestSessionInGroup(group);
  const workspacePath = group?.path || bestSession?.workspacePath || state.workspaceRoot || '';
  return openWorkspacePopupWindow({
    workspacePath,
    sessionId: bestSession?.id || '',
    label: `项目「${group?.name || getFocusedFolderLabel(workspacePath)}」`
  });
}

function openSessionInNewWindow(session, group = null) {
  if (!session?.id) return null;
  const workspacePath = session.workspacePath || group?.path || state.workspaceRoot || '';
  return openWorkspacePopupWindow({
    workspacePath,
    sessionId: session.id,
    label: getSessionDisplayTitle(session)
  });
}

function getSessionDisplayTitle(s) {
  if (!s) return '';
  return state.sidebarMeta?.renamedSessions?.[s.id] || s.title;
}

function getSessionHeaderTitle(s) {
  if (!s) return '';
  const meta = state.sessionBranchMetaMap?.get?.(s.id);
  if (meta?.branchPrefix) {
    return `${meta.branchPrefix} · ${meta.displayTitle || getSessionDisplayTitle(s)}`;
  }
  return getSessionDisplayTitle(s);
}

function getSessionRole(s) {
  if (!s) return 'main';
  return s.sessionRole || s.sessionHierarchy?.role || s.sharedContext?.sessionHierarchy?.role || (s.branchMeta || s.sharedContext?.branch ? 'branch' : 'main');
}

function getSessionUsedAgents(s) {
  if (!s) return [];
  const raw = Array.isArray(s.usedAgents)
    ? s.usedAgents
    : Array.isArray(s.sharedContext?.usedAgents)
    ? s.sharedContext.usedAgents
    : [];
  const seen = new Set();
  const list = [];
  for (const pid of raw) {
    if (typeof pid === 'string' && pid.trim() && !seen.has(pid.trim())) {
      seen.add(pid.trim());
      list.push(pid.trim());
    }
  }
  if (s.activePluginId && !seen.has(s.activePluginId)) {
    list.push(s.activePluginId);
  }
  return list;
}

function getSessionParentId(s) {
  return (
    s?.parentSessionId ||
    s?.sessionHierarchy?.parentSessionId ||
    s?.branchMeta?.parentSessionId ||
    s?.sharedContext?.sessionHierarchy?.parentSessionId ||
    s?.sharedContext?.branch?.parentSessionId ||
    null
  );
}

function isSubtaskCollapsedToDrawer(s) {
  if (getSessionRole(s) !== 'subtask') return false;
  const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy;
  return Boolean(
    h &&
    h.executionStatus === 'completed' &&
    h.reviewStatus === 'passed' &&
    (h.collapsedToDrawer === true || state.sidebarMeta?.stowedSubtasks?.includes?.(s.id))
  );
}

function buildSessionTreeOrder(sessions) {
  const byId = new Map();
  for (const s of sessions) byId.set(s.id, s);

  const childrenMap = new Map();
  const roots = [];
  for (const s of sessions) {
    const pid = getSessionParentId(s);
    if (pid && pid !== s.id && byId.has(pid)) {
      if (!childrenMap.has(pid)) childrenMap.set(pid, []);
      childrenMap.get(pid).push(s);
    } else {
      roots.push(s);
    }
  }

  const sortByPin = (arr) =>
    arr.sort((a, b) => (isSessionPinned(b.id) ? 1 : 0) - (isSessionPinned(a.id) ? 1 : 0));

  sortByPin(roots);
  for (const list of childrenMap.values()) sortByPin(list);

  const ordered = [];
  const visited = new Set();
  const visit = (s, depth, parentSession) => {
    if (!s || visited.has(s.id)) return;
    visited.add(s.id);
    const kids = childrenMap.get(s.id) || [];
    ordered.push({
      session: s,
      depth: Math.min(3, depth),
      childCount: kids.length,
      parentSession
    });
    for (const child of kids) {
      visit(child, depth + 1, s);
    }
  };

  for (const r of roots) visit(r, 0, null);
  for (const s of sessions) {
    if (!visited.has(s.id)) visit(s, 0, null);
  }
  return ordered;
}

function isForkableAssistantMessage(m) {
  if (!m || m.role !== 'assistant' || !m.id) return false;
  if (!String(m.content || '').trim()) return false;
  if (m.metadata?.failed === true || m.metadata?.streaming === true) return false;
  const stageLabel = String(m.metadata?.orchestrationStageLabel || '');
  if (stageLabel.includes('异常')) return false;
  return true;
}

function getLastForkableMessage(messages = state.messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (isForkableAssistantMessage(list[i])) return list[i];
  }
  return null;
}

function canForkActiveSession() {
  if (!state.activeSession) {
    return { ok: false, reason: '请先选择会话' };
  }
  if (state.liveTask) {
    return { ok: false, reason: '模型正在输出中，请等待输出结束后再创建分支' };
  }
  const targetMessage = getLastForkableMessage(state.messages);
  if (!targetMessage) {
    return { ok: false, reason: '需等待模型输出完成后才可创建分支' };
  }
  return { ok: true, targetMessage };
}

function syncBranchHeaderUi() {
  const stream = $('chatStream');
  if (stream) {
    stream.classList.toggle('is-task-running', Boolean(state.liveTask));
  }
}

async function duplicateSessionAction(session) {
  if (!session?.id) return;
  try {
    const created = await rpc(ACTIONS.SESSION_DUPLICATE, { sessionId: session.id });
    if (created?.id) {
      await loadSessions(created.id);
      openSpecialTab('agent');
      toast('已复制会话', created.title || '新副本已创建在当前会话文件夹内');
    }
  } catch (err) {
    toast('复制会话失败', err?.message || '请稍后重试', 'security');
  }
}

async function forkSessionAction(session, { upToMessageId = null, branchName = null } = {}) {
  if (!session?.id || state.forkingInProgress) return;
  let resolvedMsgId = upToMessageId || null;
  if (session.id === state.activeSessionId) {
    if (state.liveTask) {
      toast('暂不可创建分支', '当前模型正在输出中，请等待输出结束后再创建分支', 'warn');
      return;
    }
    if (resolvedMsgId) {
      const targetMsg = state.messages.find((item) => item.id === resolvedMsgId);
      if (!isForkableAssistantMessage(targetMsg)) {
        toast('暂不可创建分支', '仅允许在模型输出结束的回复内容后创建分支', 'warn');
        return;
      }
    } else {
      const lastForkable = getLastForkableMessage(state.messages);
      if (!lastForkable) {
        toast('暂不可创建分支', '当前会话尚无已完成的模型输出内容，暂不可创建分支', 'warn');
        return;
      }
      resolvedMsgId = lastForkable.id;
    }
  }

  state.forkingInProgress = true;
  try {
    const created = await rpc(ACTIONS.SESSION_FORK, {
      sessionId: session.id,
      upToMessageId: resolvedMsgId,
      branchName
    });
    if (created?.id) {
      await loadSessions(created.id);
      openSpecialTab('agent');
      const seqLabel = created.branchMeta?.branchPointSeq || created.sharedContext?.branch?.branchPointSeq;
      const msgSuffix = seqLabel ? `（基于模型回复 #${seqLabel}）` : '';
      toast('已创建会话分支', `${created.title || '新分支已就绪'}${msgSuffix}`);
    }
  } catch (err) {
    toast('创建会话分支失败', err?.message || '请稍后重试', 'security');
  } finally {
    state.forkingInProgress = false;
  }
}

function isSessionPinned(sessionId) {
  return state.sidebarMeta.pinnedSessions.includes(sessionId);
}

function isSessionUnread(sessionId) {
  return state.sidebarMeta.unreadSessions.includes(sessionId);
}

function isFolderPinned(groupKey) {
  return state.sidebarMeta.pinnedFolders.includes(groupKey);
}

function isSessionArchived(s, groupKey = null) {
  if (!s) return false;
  const gKey = groupKey || normalizeWsKey(s.workspacePath || state.workspaceRoot || '');
  return (
    s.status === 'archived' ||
    state.sidebarMeta.archivedSessions.includes(s.id) ||
    state.sidebarMeta.archivedFolders.includes(gKey)
  );
}

function isSessionCompletedStowed(s) {
  return Boolean(s && (s.status === 'completed_stowed' || s.sharedContext?.completedArchive?.stowed));
}

function formatArchiveShortPath(absPath) {
  const clean = String(absPath || '').trim();
  if (!clean) return '默认归档目录';
  const parts = clean.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `${parts[0]}\\...\\${parts[parts.length - 1]}`;
}

function renderCompletedArchivePathUi() {
  const root = String(state.completedArchiveRoot || '').trim();
  const drive = String(state.completedArchiveDrive || '').trim() || (root.match(/^[a-zA-Z]:[\\/]?/)?.[0] || '目录');
  if ($('completedArchiveDrivePill')) {
    $('completedArchiveDrivePill').textContent = drive.replace(/[\\/]+$/, '') || '目录';
  }
  if ($('completedArchivePathLabel')) {
    $('completedArchivePathLabel').textContent = root ? formatArchiveShortPath(root) : '未设置目录';
  }
  if ($('completedArchivePathText')) {
    $('completedArchivePathText').title = root ? `存放路径：${root}` : '尚未选择归档目录';
  }
  if ($('completedArchiveDriveBadge')) {
    $('completedArchiveDriveBadge').textContent = root ? formatArchiveShortPath(root) : '默认归档目录';
    $('completedArchiveDriveBadge').title = root || '点击“存盘”选择归档存放盘符与目录';
  }
}

function setCompletedDrawerOpen(open) {
  state.completedDrawerOpen = Boolean(open);
  $('completedFoldersDrawer')?.classList.toggle('hidden', !state.completedDrawerOpen);
  $('btnToggleCompletedDrawer')?.classList.toggle('is-open', state.completedDrawerOpen);
  if ($('completedDrawerChevron')) {
    $('completedDrawerChevron').textContent = state.completedDrawerOpen ? '▾' : '▴';
  }
}

async function loadCompletedArchiveConfig() {
  try {
    const res = await rpc(ACTIONS.WORKSPACE_COMPLETED_ARCHIVE_GET);
    state.completedArchiveRoot = res?.archiveRoot || '';
    state.completedArchiveDrive = res?.driveLabel || '';
    renderCompletedArchivePathUi();
  } catch {}
}

async function chooseCompletedArchiveRootAction() {
  openFolderBrowserModal({
    initialDir: state.completedArchiveRoot || state.workspaceRoot || null,
    title: '选择已完成会话的存放目录',
    onSelect: async (chosenDir) => {
      try {
        const saved = await rpc(ACTIONS.WORKSPACE_COMPLETED_ARCHIVE_SET, { archiveRoot: chosenDir });
        state.completedArchiveRoot = saved.archiveRoot || chosenDir;
        state.completedArchiveDrive = saved.driveLabel || '';
        renderCompletedArchivePathUi();
        toast('已完成收纳存放盘已更新', state.completedArchiveRoot);
      } catch (err) {
        toast('设置收纳路径失败', err?.message || '请检查目录权限', 'security');
      }
    }
  });
}

async function openCompletedArchivePathInExplorer(targetPath = null) {
  const pathToOpen = String(targetPath || state.completedArchiveRoot || '').trim();
  if (!pathToOpen) {
    toast('未配置收纳目录', '请先点击“存盘”选择已完成会话的存放目录', 'warn');
    return;
  }
  try {
    await rpc(ACTIONS.WORKSPACE_OPEN_PATH_IN_EXPLORER, { path: pathToOpen });
  } catch (err) {
    toast('打开文件夹失败', err?.message || '目录不存在或不可访问', 'security');
  }
}

async function stowCompletedFolderAction(group) {
  if (!group?.path) {
    toast('无法归档文件夹', '该分组未绑定物理磁盘目录', 'warn');
    return;
  }
  try {
    const res = await rpc(ACTIONS.WORKSPACE_STOW_COMPLETED_FOLDER, {
      workspacePath: group.path,
      archiveRoot: state.completedArchiveRoot || null,
      sessionId: state.activeSessionId || null
    });
    if (res?.archiveRoot) {
      state.completedArchiveRoot = res.archiveRoot;
      renderCompletedArchivePathUi();
    }
    const groupSessionIds = new Set((group.sessions || []).map((s) => s.id));
    state.sidebarMeta.archivedFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== group.key);
    state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => !groupSessionIds.has(id));
    saveSidebarMeta();
    await Promise.all([loadSessions(), loadFileTree()]);
    setCompletedDrawerOpen(true);
    const noteSuffix = res?.moveNote ? ` (${res.moveNote})` : '';
    toast('已归档至已完成会话', `${res?.stowedPath || group.name}${noteSuffix}`);
  } catch (err) {
    toast('归档文件夹失败', err?.message || '请稍后重试', 'security');
  }
}

async function restoreCompletedFolderAction(group) {
  if (!group) return;
  try {
    const hasStowed = (group.sessions || []).some((s) => isSessionCompletedStowed(s));
    let restoredPath = group.path || group.name || '';
    if (hasStowed && group.path) {
      const res = await rpc(ACTIONS.WORKSPACE_RESTORE_COMPLETED_FOLDER, {
        workspacePath: group.path,
        moveBack: true,
        sessionId: state.activeSessionId || null
      });
      if (res?.restoredPath) restoredPath = res.restoredPath;
    }

    const logicalIds = collectDescendantSessionIdsClient(
      (group.sessions || [])
        .filter((s) => !isSessionCompletedStowed(s) && isSessionArchived(s, group.key))
        .map((s) => s.id)
    );
    for (const sid of logicalIds) {
      try {
        await rpc(ACTIONS.SESSION_UPDATE, { sessionId: sid, status: 'active' });
      } catch (err) {
        if (!/Unknown action|未连接/i.test(err?.message || '')) throw err;
      }
    }

    const restoredSessionIds = new Set([...(group.sessions || []).map((s) => s.id), ...logicalIds]);
    state.sidebarMeta.archivedFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== group.key);
    state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => !restoredSessionIds.has(id));
    saveSidebarMeta();

    await Promise.all([loadSessions(group.sessions?.[0]?.id || null), loadFileTree()]);
    toast('已恢复至活动会话', restoredPath || group.name);
  } catch (err) {
    toast('恢复文件夹失败', err?.message || '请稍后重试', 'security');
  }
}

function renderCompletedFoldersList(stowedSessions, targetId) {
  const listEl = $('completedFoldersList');
  const countEl = $('completedFoldersCount');
  const groups = buildSidebarGroups(stowedSessions);
  if (countEl) countEl.textContent = String(groups.length);
  if (!listEl) return;
  listEl.innerHTML = '';

  if (groups.length === 0) {
    listEl.innerHTML =
      '<div class="completed-empty-hint">暂无已归档会话<br/>在上方文件夹或会话右侧 <strong>···</strong> 菜单中点击「归档」即可收纳至此（文件夹将移入所选归档目录）。</div>';
    return;
  }

  for (const group of groups) {
    const isOpen = state.expandedCompletedFolders.has(group.key);
    const hasStowed = (group.sessions || []).some((s) => isSessionCompletedStowed(s));
    const sampleMeta = group.sessions.find((s) => s.sharedContext?.completedArchive)?.sharedContext?.completedArchive || null;
    const stowedAtText = sampleMeta?.stowedAt
      ? new Date(sampleMeta.stowedAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
      : '';
    const driveHint = group.path?.match(/^[a-zA-Z]:/)?.[0] || '';
    const metaText = [driveHint, stowedAtText || (hasStowed ? '' : '已归档'), `${group.sessions.length} 会话`]
      .filter(Boolean)
      .join(' · ');

    const card = document.createElement('div');
    card.className = `completed-folder-card${isOpen ? ' is-open' : ''}`;

    const head = document.createElement('div');
    head.className = 'completed-folder-head';
    head.title = group.path || group.name;
    head.innerHTML = `
      <span class="completed-folder-left">
        <span class="chev">${isOpen ? '▾' : '▸'}</span>
        ${SVG_FOLDER_CHECK}
        <span class="completed-folder-name">${escapeHtml(group.name)}</span>
      </span>
      <span class="completed-folder-right">
        <span class="completed-folder-meta">${escapeHtml(metaText)}</span>
        <button type="button" class="swb-btn completed-mini-btn" data-cf-open="1" title="在资源管理器中打开该目录">打开</button>
        <button type="button" class="swb-btn completed-mini-btn" data-cf-restore="1" title="取消归档并恢复到活动会话">恢复</button>
      </span>
    `;
    head.onclick = (e) => {
      if (e.target.closest('button')) return;
      if (state.expandedCompletedFolders.has(group.key)) state.expandedCompletedFolders.delete(group.key);
      else state.expandedCompletedFolders.add(group.key);
      renderCompletedFoldersList(stowedSessions, targetId);
    };
    head.querySelector('[data-cf-open]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openCompletedArchivePathInExplorer(group.path);
    });
    head.querySelector('[data-cf-restore]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      restoreCompletedFolderAction(group);
    });
    card.appendChild(head);

    if (isOpen) {
      const sessWrap = document.createElement('div');
      sessWrap.className = 'completed-folder-sessions';
      const layout = buildGroupBranchLayout(group.sessions);
      const renderedIds = new Set();
      const appendItem = (s) => {
        if (!s || renderedIds.has(s.id)) return;
        renderedIds.add(s.id);
        const bMeta = layout.metaById.get(s.id) || {};
        const title = bMeta.branchPrefix
          ? `${bMeta.branchPrefix} · ${bMeta.displayTitle || getSessionDisplayTitle(s)}`
          : (bMeta.displayTitle || getSessionDisplayTitle(s));
        const row = document.createElement('div');
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.className = `completed-sess-item${s.id === targetId ? ' active' : ''}`;
        row.title = `${title}\n存放目录：${group.path || '未绑定目录'}`;
        const agentIconsHtml = getSessionUsedAgents(s).map((pid) => renderAgentIcon(pid, 'xs')).join('');
        const restoreBtnHtml = !isSessionCompletedStowed(s)
          ? '<button type="button" class="swb-btn completed-mini-btn completed-sess-restore" data-cs-restore="1" title="取消归档并恢复此会话">恢复</button>'
          : '';
        row.innerHTML = `<span class="completed-sess-title">${escapeHtml(title)}</span><span class="completed-sess-right"><span class="completed-sess-agents">${agentIconsHtml}</span>${restoreBtnHtml}</span>`;
        row.onclick = (e) => {
          if (e.target.closest('button')) return;
          selectSession(s.id, { userInitiated: true });
          openSpecialTab('agent');
        };
        row.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (e.target.closest('button')) return;
            selectSession(s.id, { userInitiated: true });
            openSpecialTab('agent');
          }
        };
        row.querySelector('[data-cs-restore]')?.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleArchiveSession(s);
        });
        sessWrap.appendChild(row);
        for (const child of layout.sortVisibleChildren(s.id, layout.childrenMap.get(s.id) || [])) {
          appendItem(child);
        }
      };
      for (const r of layout.orderedRoots) appendItem(r);
      for (const s of group.sessions) appendItem(s);
      card.appendChild(sessWrap);
    }

    listEl.appendChild(card);
  }
}

function setSessionUnread(sessionId, unread) {
  const list = state.sidebarMeta.unreadSessions.filter((id) => id !== sessionId);
  if (unread) list.push(sessionId);
  state.sidebarMeta.unreadSessions = list;
  saveSidebarMeta();
}

function buildSidebarGroups(sessions) {
  const groupsMap = new Map();
  for (const s of sessions) {
    const rawPath = (s.workspacePath || state.workspaceRoot || '').trim();
    const key = normalizeWsKey(rawPath);
    if (!groupsMap.has(key)) {
      const folderName = rawPath.split(/[/\\]/).filter(Boolean).pop() || '未绑定目录';
      groupsMap.set(key, { key, path: rawPath, name: folderName, sessions: [] });
    }
    groupsMap.get(key).sessions.push(s);
  }
  const groups = [...groupsMap.values()];
  groups.sort((a, b) => {
    const pinDiff = (isFolderPinned(b.key) ? 1 : 0) - (isFolderPinned(a.key) ? 1 : 0);
    return pinDiff;
  });
  for (const g of groups) {
    g.sessions.sort((a, b) => {
      const pinDiff = (isSessionPinned(b.id) ? 1 : 0) - (isSessionPinned(a.id) ? 1 : 0);
      return pinDiff;
    });
  }
  return groups;
}

function buildGroupBranchLayout(sessions) {
  return buildWorkspaceBranchLayout(sessions, {
    getRole: getSessionRole,
    getParentId: getSessionParentId,
    isPinned: isSessionPinned,
    getDisplayTitle: getSessionDisplayTitle,
    isRenamed: (s) => Boolean(state.sidebarMeta?.renamedSessions?.[s.id])
  });
}

function renderWorkspaceGroupElement(group, targetId, { isArchivedGroup = false, branchLayout = null } = {}) {
  const grpEl = document.createElement('div');
  const isCollapsed = state.collapsedWsGroups.has(group.key);
  const pinnedFolder = isFolderPinned(group.key);
  grpEl.className = `ws-group ${isCollapsed ? 'is-collapsed' : ''} ${isArchivedGroup ? 'is-archived' : ''}`;

  const head = document.createElement('div');
  head.className = 'ws-group-head';
  head.title = group.path || '未绑定目录';
  head.innerHTML = `
    <div class="ws-group-left">
      <span class="chev">${isCollapsed ? '▸' : '▾'}</span>
      ${SVG_FOLDER}
      <span class="ws-group-name">${escapeHtml(group.name)}</span>
      ${pinnedFolder ? `<span class="pin-indicator" title="已置顶文件夹">${SVG_PIN_MINI}</span>` : ''}
      <span class="ws-group-count">${group.sessions.length}</span>
    </div>
    <div class="ws-group-actions">
      <button type="button" class="ws-act-btn ws-newwin-btn" title="在新窗口中打开「${escapeHtml(group.name)}」" aria-label="在新窗口中打开此文件夹">${SVG_NEW_WINDOW}</button>
      <button type="button" class="ws-act-btn ws-add-sess-btn" title="在「${escapeHtml(group.name)}」中快速新建会话" aria-label="在此文件夹中新建会话">${SVG_PLUS}</button>
      <button type="button" class="ws-more-btn" title="文件夹操作菜单">${SVG_MORE}</button>
    </div>
  `;
  head.onclick = (e) => {
    if (e.target.closest('button')) return;
    const nowCollapsed = grpEl.classList.toggle('is-collapsed');
    if (nowCollapsed) state.collapsedWsGroups.add(group.key);
    else state.collapsedWsGroups.delete(group.key);
    head.querySelector('.chev').textContent = nowCollapsed ? '▸' : '▾';
  };
  const newWinBtn = head.querySelector('.ws-newwin-btn');
  if (newWinBtn) {
    newWinBtn.onclick = (e) => {
      e.stopPropagation();
      openFolderInNewWindow(group);
    };
  }
  const addBtn = head.querySelector('.ws-add-sess-btn');
  if (addBtn) {
    addBtn.onclick = (e) => {
      e.stopPropagation();
      state.collapsedWsGroups.delete(group.key);
      openNewSessionModal('existing', group.path);
    };
  }
  const moreBtn = head.querySelector('.ws-more-btn');
  moreBtn.onclick = (e) => {
    e.stopPropagation();
    openFolderContextMenu(group, moreBtn, head, isArchivedGroup);
  };
  grpEl.appendChild(head);

  const layout = branchLayout || buildGroupBranchLayout(group.sessions);
  for (const [sid, meta] of layout.metaById.entries()) {
    state.sessionBranchMetaMap.set(sid, meta);
  }
  const { childrenMap, orderedRoots, hasBothRootKinds, metaById, sortVisibleChildren } = layout;

  const buildStatusPillHtml = (s, role, hier, { inDrawer = false, parentSession = null } = {}) => {
    if (isSessionIsolated(s)) {
      return '<span class="sess-status-pill is-isolated" title="会话已隔绝：禁止读取/篡改及访问产出文件">已隔绝</span>';
    }
    if (role !== 'subtask' && role !== 'review') return '';
    const execStatus = hier?.executionStatus || '';
    const reviewStatus = hier?.reviewStatus || '';
    if (role === 'subtask') {
      if (execStatus === 'cancelled' || reviewStatus === 'cancelled') {
        return `<button type="button" class="sess-status-pill is-stopped is-retry-btn" data-retry-subtask="${escapeHtml(
          s.id
        )}" title="任务已打断停止，点击从当前进度继续执行">已停止 · ▶继续</button>`;
      }
      if (execStatus === 'failed') {
        return `<button type="button" class="sess-status-pill is-err is-retry-btn" data-retry-subtask="${escapeHtml(
          s.id
        )}" title="子任务执行失败，点击一键原地重试恢复">✕ 失败 · ↻重试</button>`;
      }
      if (execStatus === 'running') return '<span class="sess-status-pill is-running">执行中</span>';
      if (reviewStatus === 'failed') {
        return `<button type="button" class="sess-status-pill is-err is-retry-btn" data-retry-subtask="${escapeHtml(
          s.id
        )}" title="子任务验收异常，点击一键重试恢复">✕ 验败 · ↻重试</button>`;
      }
      if (reviewStatus === 'needs_fix') {
        return `<button type="button" class="sess-status-pill is-err is-retry-btn" data-retry-subtask="${escapeHtml(
          s.id
        )}" title="验收待修复，点击按验收反馈一键重试修复">✕ 需修复 · ↻重试</button>`;
      }
      if (reviewStatus === 'running') return '<span class="sess-status-pill is-running">验收中</span>';
      if (reviewStatus === 'pending') return '<span class="sess-status-pill is-pending-view">待验收</span>';
      if (reviewStatus === 'passed') {
        if (inDrawer || isSubtaskCollapsedToDrawer(s)) {
          return '<span class="sess-status-pill is-ok">✓ 通过</span>';
        }
        return `<button type="button" class="sess-status-pill is-ok is-stow-btn" data-stow-session="${escapeHtml(
          s.id
        )}" title="点击确认并立即收纳该子任务及验收会话至底部 ···">✓ 待查看</button>`;
      }
      if (execStatus === 'completed') return '<span class="sess-status-pill is-ok">✓ 完成</span>';
      return '';
    }
    // review role
    if (execStatus === 'cancelled' || reviewStatus === 'cancelled') {
      return `<button type="button" class="sess-status-pill is-stopped is-retry-btn" data-retry-subtask="${escapeHtml(
        s.id
      )}" title="验收任务已停止，点击从当前进度继续验收">已停止 · ▶继续</button>`;
    }
    if (execStatus === 'running' || reviewStatus === 'running') {
      return '<span class="sess-status-pill is-running">审查中</span>';
    }
    if (execStatus === 'failed' || reviewStatus === 'failed') {
      return `<button type="button" class="sess-status-pill is-err is-retry-btn" data-retry-subtask="${escapeHtml(
        s.id
      )}" title="验收会话执行异常，点击一键重试验收">✕ 失败 · ↻重试</button>`;
    }
    if (reviewStatus === 'needs_fix') {
      return '<span class="sess-status-pill is-err">✕ 需修复</span>';
    }
    if (reviewStatus === 'passed') {
      const parentHier = parentSession?.sessionHierarchy || parentSession?.sharedContext?.sessionHierarchy || null;
      if (
        !inDrawer &&
        parentSession &&
        getSessionRole(parentSession) === 'subtask' &&
        parentHier?.executionStatus === 'completed' &&
        parentHier?.reviewStatus === 'passed' &&
        !isSubtaskCollapsedToDrawer(parentSession)
      ) {
        return `<button type="button" class="sess-status-pill is-ok is-stow-btn" data-stow-session="${escapeHtml(
          s.id
        )}" title="点击确认验收通过并立即收纳所属子任务至底部 ···">✓ 通过</button>`;
      }
      return '<span class="sess-status-pill is-ok">✓ 通过</span>';
    }
    return '';
  };

  const createSessionRowEl = (s, depth, parentSession, opts = {}) => {
    const role = getSessionRole(s);
    const hier = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || null;
    const execStatus = hier?.executionStatus || '';
    const reviewStatus = hier?.reviewStatus || '';
    const rawTitle = getSessionDisplayTitle(s);
    const bMeta = metaById.get(s.id) || {};
    const isTrunkRoot = Boolean(bMeta.isTrunkRoot);
    const branchDescendantCount = bMeta.branchDescendantCount || 0;
    const isTrunkCollapsed = branchDescendantCount > 0 && state.collapsedBranchTrunks.has(s.id);
    const displayTitle = bMeta.displayTitle || rawTitle;
    const titleTooltip = bMeta.branchPrefix
      ? `${bMeta.branchPrefix} · ${bMeta.fullTitle || rawTitle}`
      : rawTitle;
    const pinned = isSessionPinned(s.id);
    const unread = isSessionUnread(s.id);
    const isolated = isSessionIsolated(s);
    const archived = isArchivedGroup || isSessionArchived(s, group.key);
    const parentLabel = parentSession
      ? getSessionDisplayTitle(parentSession)
      : hier?.parentTitle || s.branchMeta?.parentTitle || s.sharedContext?.branch?.parentTitle || '';

    const usedAgents = getSessionUsedAgents(s);
    const usedTip = usedAgents.map((pid) => AGENT_META[pid]?.short || pid).join(' / ');
    const agentsInlineHtml = usedAgents.length
      ? `<span class="session-title-agents" title="使用 Agent：${escapeHtml(usedTip)}">${usedAgents
          .map((pid) => renderAgentIcon(pid, 'xs'))
          .join('')}</span>`
      : '';

    let roleIconHtml = '';
    if (role === 'subtask') {
      roleIconHtml = `<span class="session-role-badge is-subtask" title="${escapeHtml(
        parentLabel ? `主会话「${parentLabel}」的子任务` : '子会话'
      )}">子</span>`;
    } else if (role === 'review') {
      roleIconHtml = `<span class="session-role-badge is-review" title="${escapeHtml(
        parentLabel ? `对「${parentLabel}」的第三方模型验收` : '验收会话'
      )}">验</span>`;
    } else if (isTrunkRoot && role === 'main') {
      roleIconHtml = `<span class="session-role-badge is-trunk" title="主干会话（含 ${branchDescendantCount} 个分支）">主干</span>`;
    } else if (depth > 0 || Boolean(getSessionParentId(s))) {
      roleIconHtml = `<span class="session-branch-icon" title="${escapeHtml(
        parentLabel ? `分支自「${parentLabel}」` : '会话分支'
      )}">${SVG_BRANCH_MINI}</span>`;
    }

    const branchSeqHtml =
      role === 'branch' && bMeta.branchPrefix
        ? `<span class="session-branch-seq" title="${escapeHtml(bMeta.branchPrefix)}">${escapeHtml(bMeta.branchPrefix)}</span>`
        : '';

    const branchCountPillHtml =
      branchDescendantCount > 0
        ? `<button type="button" class="branch-count-pill is-toggle" data-toggle-trunk="${escapeHtml(s.id)}" title="${
            isTrunkCollapsed ? `展开分支 (${branchDescendantCount})` : `收起分支 (${branchDescendantCount})`
          }">${SVG_BRANCH_MINI}<span>${branchDescendantCount}</span><span class="branch-pill-chev">${isTrunkCollapsed ? '▸' : '▾'}</span></button>`
        : '';

    const statusPillHtml = buildStatusPillHtml(s, role, hier, { ...opts, parentSession });
    const isErrState = execStatus === 'failed' || reviewStatus === 'failed' || reviewStatus === 'needs_fix';
    const isCompletedState =
      Boolean(opts.inDrawer) &&
      !isErrState &&
      execStatus !== 'running' &&
      execStatus !== 'cancelled' &&
      reviewStatus !== 'running' &&
      ((role === 'subtask' &&
        (reviewStatus === 'passed' ||
          (execStatus === 'completed' && (!reviewStatus || reviewStatus === 'none')))) ||
        (role === 'review' && (reviewStatus === 'passed' || execStatus === 'completed')));

    const row = document.createElement('div');
    row.className = [
      'session-row',
      s.id === targetId ? 'active' : '',
      unread ? 'is-unread' : '',
      isolated ? 'is-isolated' : '',
      archived ? 'is-archived' : '',
      depth > 0 ? 'is-branch' : '',
      isTrunkRoot ? 'is-trunk-root' : '',
      isTrunkCollapsed ? 'is-trunk-collapsed' : '',
      role === 'branch' && bMeta.isLastBranch ? 'is-last-branch' : '',
      `is-role-${role}`,
      opts.inDrawer ? 'in-drawer' : '',
      isCompletedState ? 'is-completed' : '',
      reviewStatus === 'needs_fix' ? 'is-needs-fix' : isErrState ? 'is-failed' : ''
    ]
      .filter(Boolean)
      .join(' ');
    if (depth > 0) {
      row.style.setProperty('--branch-depth', String(Math.min(3, depth)));
    }
    if (opts.inDrawer) {
      row.style.setProperty(
        '--drawer-rel-depth',
        String(Math.max(0, Math.min(2, depth - (opts.drawerBaseDepth ?? depth))))
      );
    }
    row.innerHTML = `
      <span class="session-row-left">
        ${unread ? '<span class="unread-dot" title="未读"></span>' : ''}
        ${roleIconHtml}
        ${branchSeqHtml}
        <span class="session-row-title" title="${escapeHtml(titleTooltip)}">${escapeHtml(displayTitle)}</span>
        ${agentsInlineHtml}
      </span>
      <span class="session-row-right">
        ${statusPillHtml}
        ${branchCountPillHtml}
        ${pinned ? `<span class="pin-indicator" title="已置顶会话">${SVG_PIN_MINI}</span>` : ''}
        <button type="button" class="session-more-btn" title="会话操作菜单">${SVG_MORE}</button>
      </span>
    `;
    row.onclick = (e) => {
      if (e.target.closest('.session-more-btn, .is-stow-btn, .is-retry-btn, .branch-count-pill.is-toggle')) return;
      if (isSessionUnread(s.id)) {
        setSessionUnread(s.id, false);
      }
      selectSession(s.id, { userInitiated: true });
      openSpecialTab('agent');
    };
    const trunkToggleBtn = row.querySelector('.branch-count-pill.is-toggle');
    if (trunkToggleBtn) {
      trunkToggleBtn.onclick = (e) => {
        e.stopPropagation();
        const tid = trunkToggleBtn.dataset.toggleTrunk;
        if (!tid) return;
        if (state.collapsedBranchTrunks.has(tid)) state.collapsedBranchTrunks.delete(tid);
        else state.collapsedBranchTrunks.add(tid);
        renderSidebarSessions();
      };
    }
    const stowBtn = row.querySelector('.is-stow-btn');
    if (stowBtn) {
      stowBtn.onclick = (e) => {
        e.stopPropagation();
        stowSubtaskToDrawer(stowBtn.dataset.stowSession);
      };
    }
    const retryBtn = row.querySelector('.is-retry-btn');
    if (retryBtn) {
      retryBtn.onclick = (e) => {
        e.stopPropagation();
        retrySubtaskSession(retryBtn.dataset.retrySubtask, { triggerBtn: retryBtn });
      };
    }
    const sessMoreBtn = row.querySelector('.session-more-btn');
    sessMoreBtn.onclick = (e) => {
      e.stopPropagation();
      openSessionContextMenu(s, group, sessMoreBtn, row);
    };
    return row;
  };

  const itemsWrap = document.createElement('div');
  itemsWrap.className = 'ws-group-items';
  const visited = new Set();

  const sortDrawerKidsChronological = (arr) =>
    [...arr].sort((a, b) => {
      const hA = a.sessionHierarchy || a.sharedContext?.sessionHierarchy || {};
      const hB = b.sessionHierarchy || b.sharedContext?.sessionHierarchy || {};
      const tA = hA.completedAt || hA.collapsedAt || a.createdAt || 0;
      const tB = hB.completedAt || hB.collapsedAt || b.createdAt || 0;
      if (tA !== tB) return tA - tB;
      const sA = hA.sliceIndex ?? 0;
      const sB = hB.sliceIndex ?? 0;
      if (sA !== sB) return sA - sB;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

  const renderSubtree = (s, depth, parentSession, containerEl, opts = {}) => {
    if (!s || visited.has(s.id)) return;
    visited.add(s.id);

    const directKids = childrenMap.get(s.id) || [];
    const collapsedSubtasks = [];
    const visibleKids = [];
    const isParentTrunkCollapsed = state.collapsedBranchTrunks.has(s.id);
    for (const c of directKids) {
      if (isSubtaskCollapsedToDrawer(c)) collapsedSubtasks.push(c);
      else if (!(isParentTrunkCollapsed && getSessionRole(c) === 'branch')) visibleKids.push(c);
    }

    containerEl.appendChild(createSessionRowEl(s, depth, parentSession, opts));

    for (const child of sortVisibleChildren(s.id, visibleKids)) {
      renderSubtree(child, depth + 1, s, containerEl, opts);
    }

    if (collapsedSubtasks.length > 0) {
      const orderedCollapsed = sortDrawerKidsChronological(collapsedSubtasks);
      const isDrawerExpanded = state.expandedMainDrawers.has(s.id);
      const drawerWrap = document.createElement('div');
      drawerWrap.className = `session-drawer-wrap${isDrawerExpanded ? ' is-open' : ''}`;
      drawerWrap.style.setProperty('--branch-depth', String(Math.min(3, depth + 1)));

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = `session-drawer-toggle ${isDrawerExpanded ? 'is-open' : ''}`;
      toggleBtn.title = isDrawerExpanded ? '收起已验收子任务' : '展开查看已验收子任务（按时间顺序）';
      toggleBtn.innerHTML = `
        <span class="session-drawer-dots">${SVG_MORE}</span>
        <span class="session-drawer-tag">已收纳</span>
        <span class="session-drawer-label">已验收子任务 (${orderedCollapsed.length})</span>
        <span class="chev">${isDrawerExpanded ? '▾' : '▸'}</span>
      `;
      toggleBtn.onclick = (e) => {
        e.stopPropagation();
        if (state.expandedMainDrawers.has(s.id)) state.expandedMainDrawers.delete(s.id);
        else state.expandedMainDrawers.add(s.id);
        renderSidebarSessions();
      };
      drawerWrap.appendChild(toggleBtn);

      if (isDrawerExpanded) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'session-drawer-body';
        for (const cs of orderedCollapsed) {
          renderSubtree(cs, depth + 1, s, bodyEl, { inDrawer: true, drawerBaseDepth: depth + 1 });
        }
        drawerWrap.appendChild(bodyEl);
      }

      containerEl.appendChild(drawerWrap);
    }
  };

  let sawBranchedRoot = false;
  for (const r of orderedRoots) {
    const rMeta = metaById.get(r.id);
    const isBranched = Boolean(rMeta?.isBranchedRoot);
    if (isBranched && !sawBranchedRoot) {
      sawBranchedRoot = true;
      if (hasBothRootKinds) {
        const divider = document.createElement('div');
        divider.className = 'session-group-subhead';
        divider.innerHTML = '<span class="subhead-line"></span><span>主干与分支</span><span class="subhead-line"></span>';
        itemsWrap.appendChild(divider);
      }
    }
    if (isBranched) {
      const trunkWrap = document.createElement('div');
      trunkWrap.className = 'session-trunk-group';
      renderSubtree(r, 0, null, trunkWrap);
      itemsWrap.appendChild(trunkWrap);
    } else {
      renderSubtree(r, 0, null, itemsWrap);
    }
  }
  for (const s of group.sessions) {
    if (!visited.has(s.id)) renderSubtree(s, 0, null, itemsWrap);
  }

  grpEl.appendChild(itemsWrap);
  return grpEl;
}

function renderSidebarSessions(preferredTargetId = null) {
  closeSidebarContextMenu();
  const targetId = preferredTargetId || state.activeSessionId;
  const box = $('sessionList');
  const menu = $('sessionPickerMenu');
  if (!box || !menu) return;

  box.innerHTML = '';
  menu.innerHTML = '';
  state.sessionBranchMetaMap.clear();

  const focusKey = state.windowFocus?.workspaceKey || '';
  const allActiveSessions = [];
  const allCompletedArchivedSessions = [];
  for (const s of state.sessions) {
    const gKey = normalizeWsKey(s.workspacePath || state.workspaceRoot || '');
    if (isSessionCompletedStowed(s) || isSessionArchived(s, gKey)) {
      allCompletedArchivedSessions.push(s);
    } else {
      allActiveSessions.push(s);
    }
  }
  const activeSessions = focusKey
    ? allActiveSessions.filter((s) => normalizeWsKey(s.workspacePath || state.workspaceRoot || '') === focusKey)
    : allActiveSessions;
  const completedArchivedSessions = focusKey
    ? allCompletedArchivedSessions.filter((s) => normalizeWsKey(s.workspacePath || state.workspaceRoot || '') === focusKey)
    : allCompletedArchivedSessions;

  if (focusKey) {
    state.collapsedWsGroups.delete(focusKey);
  }

  renderCompletedFoldersList(completedArchivedSessions, targetId);

  const activeGroups = buildSidebarGroups(activeSessions);
  const completedArchivedGroups = buildSidebarGroups(completedArchivedSessions);
  const allGroupsWithLayouts = [...activeGroups, ...completedArchivedGroups].map((g) => {
    const layout = buildGroupBranchLayout(g.sessions);
    for (const [sid, meta] of layout.metaById.entries()) {
      state.sessionBranchMetaMap.set(sid, meta);
    }
    return { group: g, layout };
  });

  const appendPickerTreeItems = (group, layout) => {
    const pickerVisited = new Set();
    const visitPicker = (s, depth) => {
      if (!s || pickerVisited.has(s.id)) return;
      pickerVisited.add(s.id);
      const meta = AGENT_META[s.activePluginId] || { short: s.activePluginId || '--', dot: 'dot-dsh' };
      const wsName = (s.workspacePath || state.workspaceRoot || '').trim().split(/[/\\]/).filter(Boolean).pop() || '未绑定目录';
      const bMeta = layout.metaById.get(s.id) || {};
      const displayTitle = bMeta.displayTitle || getSessionDisplayTitle(s);
      const role = getSessionRole(s);
      const indent = depth > 0 ? `${'\u00A0\u00A0'.repeat(Math.min(3, depth))}` : '';
      let pickerPrefix = '';
      if (role === 'subtask') pickerPrefix = '↳ [子] ';
      else if (role === 'review') pickerPrefix = '✓ [验] ';
      else if (role === 'branch') pickerPrefix = bMeta.branchPrefix ? `⑂ ${bMeta.branchPrefix} · ` : '⑂ ';
      else if (bMeta.isTrunkRoot) pickerPrefix = '[主干] ';
      const pickerTitle = `${indent}${pickerPrefix}${displayTitle}`;

      const mItem = document.createElement('button');
      mItem.className = `popover-item ${s.id === targetId ? 'active' : ''}`;
      mItem.innerHTML = `<span class="row-gap-xs">${escapeHtml(pickerTitle)}${getSessionUsedAgents(s).map((pid) => renderAgentIcon(pid, 'xs')).join('')}</span><span class="small muted">${escapeHtml(wsName)} · ${escapeHtml(meta.short)}</span>`;
      mItem.onclick = () => {
        menu.classList.add('hidden');
        selectSession(s.id, { userInitiated: true });
        openSpecialTab('agent');
      };
      menu.appendChild(mItem);

      const kids = layout.sortVisibleChildren(s.id, layout.childrenMap.get(s.id) || []);
      for (const child of kids) {
        visitPicker(child, depth + 1);
      }
    };

    for (const r of layout.orderedRoots) visitPicker(r, 0);
    for (const s of group.sessions) {
      if (!pickerVisited.has(s.id)) visitPicker(s, 0);
    }
  };

  for (const { group, layout } of allGroupsWithLayouts) {
    appendPickerTreeItems(group, layout);
  }

  if ($('sessionCountBadge')) $('sessionCountBadge').textContent = String(activeSessions.length);

  if (focusKey) {
    const focusBanner = document.createElement('div');
    focusBanner.className = 'sidebar-focus-banner';
    const focusLabel = getFocusedFolderLabel(state.windowFocus.workspacePath);
    focusBanner.innerHTML = `
      <span class="sidebar-focus-label" title="${escapeHtml(state.windowFocus.workspacePath)}">
        ${SVG_FOLDER}
        <span>聚焦：${escapeHtml(focusLabel)}</span>
      </span>
      <button type="button" class="sidebar-focus-reset" id="btnClearWorkspaceFocus" title="恢复显示全部项目文件夹">全部项目</button>
    `;
    focusBanner.querySelector('#btnClearWorkspaceFocus').onclick = () => clearWindowWorkspaceFocus();
    box.appendChild(focusBanner);
  }

  if (state.sessions.length === 0) {
    box.innerHTML = '<div class="small muted" style="padding:10px 8px;">暂无会话，点击上方「创建会话」开始</div>';
    return;
  }

  if (activeSessions.length === 0) {
    const emptyNote = document.createElement('div');
    emptyNote.className = 'small muted';
    emptyNote.style.padding = '8px 6px';
    emptyNote.textContent = focusKey
      ? '该项目下暂无活动会话（可在下方查看已归档会话，或点击「全部项目」）'
      : '暂无活动会话（可在下方「已完成会话」查看已归档记录，或新建会话）';
    box.appendChild(emptyNote);
  } else {
    allGroupsWithLayouts.slice(0, activeGroups.length).forEach(({ group, layout }) => {
      box.appendChild(renderWorkspaceGroupElement(group, targetId, { isArchivedGroup: false, branchLayout: layout }));
    });
  }

  if (state.activeSession && $('agentSessionTitle')) {
    $('agentSessionTitle').textContent = getSessionHeaderTitle(state.activeSession);
  }
}

async function loadSessions(selectId = null) {
  state.sessions = await rpc(ACTIONS.SESSION_LIST);
  const focusKey = state.windowFocus?.workspaceKey || '';
  const initialUrlSessionId =
    !state.windowFocus?.appliedInitial && state.windowFocus?.initialSessionId
      ? state.windowFocus.initialSessionId
      : null;
  if (state.windowFocus) state.windowFocus.appliedInitial = true;

  const isInFocusedGroup = (s) =>
    !focusKey || normalizeWsKey(s.workspacePath || state.workspaceRoot || '') === focusKey;
  const isReadableSession = (s) => !isSessionArchived(s) && !isSessionCompletedStowed(s);
  const isSelectableSession = (s) => isReadableSession(s) && !isSessionIsolated(s);
  const existsCurrent =
    state.activeSessionId &&
    state.sessions.some((s) => s.id === state.activeSessionId && isReadableSession(s));
  const requestedId = selectId || initialUrlSessionId;
  const targetId =
    requestedId && state.sessions.some((s) => s.id === requestedId)
      ? requestedId
      : existsCurrent
      ? state.activeSessionId
      : state.sessions.find((s) => isInFocusedGroup(s) && isSelectableSession(s))?.id ||
        state.sessions.find((s) => isInFocusedGroup(s) && isReadableSession(s))?.id ||
        state.sessions.find((s) => isSelectableSession(s))?.id ||
        state.sessions.find((s) => isReadableSession(s))?.id ||
        null;

  renderSidebarSessions(targetId);

  if (targetId) {
    await selectSession(targetId);
  } else {
    state.activeSessionId = null;
    state.activeSession = null;
    state.messages = [];
    syncWindowDocumentTitle(null);
    $('agentSessionTitle').textContent = '暂无会话';
    $('activeSessionGoal').textContent = '点击左侧「创建会话」开始新的协同任务';
    $('twCountPill').textContent = '0/0';
    $('twMilestones').innerHTML = '<div class="small muted">暂无里程碑</div>';
    $('chatStream').innerHTML = '';
    state.liveTask = null;
    syncBranchHeaderUi(null);
    setTurnRailExpanded(false);
    renderChatTurnRail();
    renderWorkTree();
    updateWelcomeHeroVisibility();
    renderOutputFilesPanel();
    syncActiveModelDisplay();
  }
}

async function retrySubtaskSession(targetSessionId, { triggerBtn = null, customNote = '' } = {}) {
  if (!targetSessionId) return;
  const targetSess = (state.sessions || []).find((item) => item.id === targetSessionId) || null;
  if (!state._retryingSubtaskIds) state._retryingSubtaskIds = new Set();
  if (state._retryingSubtaskIds.has(targetSessionId)) return;

  const st = getSubtaskRetryStatus(targetSess);
  if (st.isRunning) {
    toast('子任务正在重试恢复中', getSessionDisplayTitle(targetSess) || targetSessionId, 'info');
    return;
  }

  state._retryingSubtaskIds.add(targetSessionId);
  const origHtml = triggerBtn ? triggerBtn.innerHTML : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '↻ 重试中...';
  }

  try {
    const res = await rpc(ACTIONS.TASK_RETRY_SUBTASK, {
      sessionId: targetSessionId,
      customNote,
      executionPolicy: getCurrentPolicyMode()
    });
    if (res?.session) {
      const idx = state.sessions.findIndex((item) => item.id === res.session.id);
      if (idx >= 0) state.sessions[idx] = res.session;
      renderSidebarSessions();
      syncRetryControlsInMessages(res.session);
    } else {
      await loadSessions();
    }
    if (state.activeSessionId === targetSessionId) {
      await selectSession(targetSessionId, { silent: true });
    }
    toast(
      st.kind === 'cancelled' ? '已从当前进度继续执行' : '已启动子任务重试恢复',
      `${st.kind === 'cancelled' ? '正在接续执行' : '正在重新执行'}「${getSessionDisplayTitle(res?.session || targetSess) || targetSessionId}」`
    );
  } catch (err) {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = origHtml;
    }
    toast('启动子任务重试失败', err?.message || '请稍后重试', 'security');
  } finally {
    state._retryingSubtaskIds.delete(targetSessionId);
  }
}

async function stowSubtaskToDrawer(targetSessionId) {
  if (!targetSessionId) return;
  const clickedSession = (state.sessions || []).find((item) => item.id === targetSessionId) || null;
  let resolvedSubtask = null;
  if (clickedSession) {
    if (getSessionRole(clickedSession) === 'subtask') {
      resolvedSubtask = clickedSession;
    } else if (getSessionRole(clickedSession) === 'review') {
      const pid = getSessionParentId(clickedSession);
      const parent = pid ? (state.sessions || []).find((item) => item.id === pid) : null;
      if (parent && getSessionRole(parent) === 'subtask') resolvedSubtask = parent;
    }
  }
  const resolvedMainId =
    getSessionParentId(resolvedSubtask) ||
    resolvedSubtask?.sessionHierarchy?.rootSessionId ||
    resolvedSubtask?.sharedContext?.sessionHierarchy?.rootSessionId ||
    null;

  try {
    let syncRes = null;
    let usedFallback = false;
    try {
      syncRes = await rpc(ACTIONS.SESSION_SYNC_HIERARCHY_VIEW, {
        sessionId: targetSessionId,
        collapseNow: true
      });
    } catch (err) {
      if (!/Unknown action/i.test(err?.message || '') || !resolvedSubtask) {
        throw err;
      }
      usedFallback = true;
      const now = Date.now();
      const hierPatch = {
        seenAfterReview: true,
        lastViewedAt: now,
        collapsedToDrawer: true,
        collapsedAt: now
      };
      const updatedRemote = await rpc(ACTIONS.SESSION_UPDATE_CONTEXT, {
        sessionId: resolvedSubtask.id,
        patch: { sessionHierarchy: hierPatch }
      }).catch(() => null);
      const localUpdated = updatedRemote || {
        ...resolvedSubtask,
        sessionHierarchy: { ...(resolvedSubtask.sessionHierarchy || {}), ...hierPatch },
        sharedContext: {
          ...(resolvedSubtask.sharedContext || {}),
          sessionHierarchy: { ...(resolvedSubtask.sharedContext?.sessionHierarchy || {}), ...hierPatch }
        }
      };
      const list = Array.isArray(state.sidebarMeta.stowedSubtasks) ? state.sidebarMeta.stowedSubtasks : [];
      if (!list.includes(resolvedSubtask.id)) {
        state.sidebarMeta.stowedSubtasks = [...list, resolvedSubtask.id];
        saveSidebarMeta();
      }
      syncRes = {
        updatedSessions: [localUpdated],
        collapsedCount: 1,
        collapsedSubtaskId: resolvedSubtask.id,
        mainSessionId: resolvedMainId
      };
    }

    if (Array.isArray(syncRes?.updatedSessions)) {
      for (const u of syncRes.updatedSessions) {
        const idx = state.sessions.findIndex((item) => item.id === u.id);
        if (idx >= 0) state.sessions[idx] = u;
      }
    }
    if (!usedFallback && syncRes?.collapsedSubtaskId && Array.isArray(state.sidebarMeta.stowedSubtasks)) {
      if (state.sidebarMeta.stowedSubtasks.includes(syncRes.collapsedSubtaskId)) {
        state.sidebarMeta.stowedSubtasks = state.sidebarMeta.stowedSubtasks.filter(
          (id) => id !== syncRes.collapsedSubtaskId
        );
        saveSidebarMeta();
      }
    }
    if ((syncRes?.collapsedCount || 0) > 0) {
      if (syncRes.mainSessionId) {
        state.expandedMainDrawers.delete(syncRes.mainSessionId);
      }
      const isViewingStowed =
        state.activeSessionId === syncRes.collapsedSubtaskId ||
        (state.activeSession && getSessionParentId(state.activeSession) === syncRes.collapsedSubtaskId);
      if (isViewingStowed && syncRes.mainSessionId) {
        await selectSession(syncRes.mainSessionId, { userInitiated: false });
      } else {
        renderSidebarSessions();
      }
      toast('已收纳子任务', '已连同验收会话收纳至主会话底部「···」');
    }
  } catch (err) {
    toast('收纳子任务失败', err?.message || '请稍后重试', 'warn');
  }
}

async function selectSession(sessionId, { userInitiated = false } = {}) {
  const reqSeq = ++state.selectSessionReqSeq;
  const prevSessionId = state.activeSessionId;
  state.activeSessionId = sessionId;
  state.liveTask = null;
  if (prevSessionId && prevSessionId !== sessionId && Array.isArray(state.pendingAttachments) && state.pendingAttachments.length > 0) {
    clearPendingAttachments();
  }
  setTurnRailExpanded(false);
  const clearedUnread = isSessionUnread(sessionId);
  if (clearedUnread) setSessionUnread(sessionId, false);

  if (userInitiated && sessionId) {
    try {
      const syncRes = await rpc(ACTIONS.SESSION_SYNC_HIERARCHY_VIEW, {
        sessionId,
        previousSessionId: prevSessionId
      });
      if (reqSeq !== state.selectSessionReqSeq) return;
      if (Array.isArray(syncRes?.updatedSessions)) {
        for (const u of syncRes.updatedSessions) {
          const idx = state.sessions.findIndex((item) => item.id === u.id);
          if (idx >= 0) state.sessions[idx] = u;
        }
      }
      if ((syncRes?.collapsedCount || 0) > 0) {
        toast('已收纳并发子任务', `已将 ${syncRes.collapsedCount} 个已查看且验收通过的并发子任务收纳至主会话底部「···」`);
      }
    } catch {
      // ignore view-sync failure cleanly
    }
  }
  if (reqSeq !== state.selectSessionReqSeq) return;

  const cachedSession = (state.sessions || []).find((item) => item.id === sessionId) || null;
  if (isSessionIsolated(cachedSession)) {
    state.activeSession = cachedSession;
    state.messages = [];
    state.activeTaskId = null;
    state.liveTask = null;
    state.liveContextUsage = null;
    stopTaskStaleMonitor();
    stopStreamElapsedTimer();
    stopWatchdogRuntime();
    if ($('agentSessionTitle')) $('agentSessionTitle').textContent = getSessionHeaderTitle(cachedSession);
    syncBranchHeaderUi(cachedSession);
    syncWindowDocumentTitle(cachedSession);
    renderSessionIsolationState(cachedSession);
    renderSidebarSessions(sessionId);
    renderOutputFilesPanel();
    loadAssistantMemory(null, { isolated: true });
    return;
  }

  let detail;
  try {
    detail = await rpc(ACTIONS.SESSION_GET, { sessionId });
  } catch (err) {
    if (reqSeq === state.selectSessionReqSeq) {
      if (/隔绝/.test(String(err?.message || ''))) {
        const lockedStub = cachedSession || { id: sessionId, title: sessionId, isolated: true, sharedContext: { isolation: { enabled: true } } };
        state.activeSession = lockedStub;
        state.messages = [];
        renderSessionIsolationState(lockedStub);
        renderSidebarSessions(sessionId);
      } else {
        toast('加载会话失败', err?.message || sessionId, 'warn');
      }
    }
    return;
  }
  if (reqSeq !== state.selectSessionReqSeq) return;
  renderSessionIsolationState(null);

  state.activeSession = detail.session;
  state.messages = detail.messages || [];

  const sessionIdx = state.sessions.findIndex((item) => item.id === detail.session.id);
  if (sessionIdx >= 0) state.sessions[sessionIdx] = detail.session;

  if (state.lastAutoDrawerTargetId !== sessionId) {
    state.lastAutoDrawerTargetId = sessionId;
    let cur = detail.session;
    while (cur) {
      if (isSubtaskCollapsedToDrawer(cur)) {
        const mainPid = getSessionParentId(cur);
        if (mainPid) state.expandedMainDrawers.add(mainPid);
        break;
      }
      const pid = getSessionParentId(cur);
      if (!pid || pid === cur.id) break;
      cur = state.sessions.find((item) => item.id === pid) || null;
    }
  }

  const sessionWs = detail.session.workspacePath;
  if (sessionWs && sessionWs !== state.workspaceRoot) {
    try {
      const res = await rpc(ACTIONS.WORKSPACE_SET_ROOT, { rootDir: sessionWs, createIfMissing: false });
      if (reqSeq !== state.selectSessionReqSeq) return;
      state.workspaceRoot = res.rootDir;
      state.fileContents.clear();
      const hadFileTab = state.openTabs.some((t) => t.kind === 'file');
      state.openTabs = state.openTabs.filter((t) => t.kind !== 'file');
      if (hadFileTab && !state.openTabs.some((t) => t.id === state.activeTabId)) {
        activateTab(SPECIAL_TABS.agent.id);
      } else {
        renderTabs();
      }
      await loadFileTree();
      if (reqSeq !== state.selectSessionReqSeq) return;
    } catch (err) {
      toast('会话绑定目录不可用', err.message, 'warn');
    }
  }

  // Sync live running-task UI strictly to the newly selected session
  stopTaskStaleMonitor();
  resetLiveStreamPanels();
  const sessionTasks = Array.isArray(detail.tasks) ? detail.tasks : [];
  const runningOnly = sessionTasks.find((t) => t.status === 'running') || null;
  const queuedList = sessionTasks
    .filter((t) => t.status === 'queued')
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  const runningTask = runningOnly || queuedList[0] || null;
  state.queuedTasks = (runningOnly ? queuedList : queuedList.slice(1)).map((t) => ({
    taskId: t.id,
    prompt: t.prompt || '排队任务',
    pluginId: t.pluginId,
    createdAt: Number(t.createdAt || Date.now()),
    queueReason: '排队等待前序任务完成...'
  }));
  if (runningTask) {
    const taskMessages = (detail.messages || []).filter((message) => message.taskId === runningTask.id);
    const taskStartMessage = taskMessages.find((message) => message.role === 'user');
    const activeTaskChildren = state.sessions.filter((session) => {
      const hierarchy = session.sessionHierarchy || session.sharedContext?.sessionHierarchy;
      return hierarchy?.taskId === runningTask.id && ['subtask', 'review'].includes(hierarchy.role || session.sessionRole);
    });
    const activeReview = activeTaskChildren.find((session) => {
      const hierarchy = session.sessionHierarchy || session.sharedContext?.sessionHierarchy;
      return (hierarchy?.role || session.sessionRole) === 'review' &&
        ['running', 'pending'].includes(hierarchy?.executionStatus || hierarchy?.reviewStatus);
    });
    const activeWorker = activeTaskChildren.find((session) => {
      const hierarchy = session.sessionHierarchy || session.sharedContext?.sessionHierarchy;
      return (hierarchy?.role || session.sessionRole) === 'subtask' && hierarchy?.executionStatus === 'running';
    });
    const activeStageSession = activeReview || activeWorker;
    const activeStageRole = activeReview ? 'review' : activeWorker ? 'subtask' : null;
    const activeStagePluginId = activeStageSession?.activePluginId || runningTask.pluginId;
    const activeStageLabel = runningTask.status === 'queued'
      ? '排队中...'
      : activeStageRole === 'review'
        ? '独立验收中'
        : activeStageRole === 'subtask'
          ? '子 Agent 执行中'
          : '执行中...';
    const taskStartedAt = Number(runningTask.createdAt || Date.now());
    const activeStageStartedAt = Number(
      activeStageSession?.sessionHierarchy?.lastRetryAt ||
        activeStageSession?.sessionHierarchy?.createdAt ||
        activeStageSession?.createdAt ||
        taskStartedAt
    );
    state.activeTaskId = runningTask.id;
    state.liveTask = {
      taskId: runningTask.id,
      pluginId: activeStagePluginId,
      progressPct: runningTask.progressPct || 0,
      stageLabel: activeStageLabel,
      activeStageRole:
        activeStageRole === 'review' ? 'reviewer_verify' : activeStageRole === 'subtask' ? 'worker_exec' : '',
      startedAt: taskStartedAt,
      stageStartedAt: activeStageStartedAt,
      lastActivityAt: Number(runningTask.updatedAt || runningTask.createdAt || Date.now()),
      stalled: false,
      orchestration: taskStartMessage?.metadata?.orchestration || null,
      completedStageRoles: [...new Set(taskMessages.map((message) => message.metadata?.orchestrationStage).filter(Boolean))]
    };
    resetLiveStreamPanels({ preserveExpanded: false });
    startStreamElapsedTimer(Number(runningTask.createdAt || Date.now()));
    $('streamLiveBox')?.classList.remove('hidden');
    setStreamActivitySummary(`${AGENT_META[activeStagePluginId]?.label || activeStagePluginId} ${activeStageLabel}`);
    if ($('streamPctLabel')) $('streamPctLabel').textContent = `${runningTask.progressPct || 0}%`;
    upsertLiveStep({
      kind: 'stage',
      label: '当前状态',
      detail: `${AGENT_META[activeStagePluginId]?.short || activeStagePluginId} ${activeStageLabel}`,
      status: 'running'
    });
    renderStreamChecklist();
    renderComposerQueueBar();
    startTaskStaleMonitor();
  } else {
    stopTaskStaleMonitor();
    stopStreamElapsedTimer();
    stopWatchdogRuntime();
    state.activeTaskId = null;
    state.liveTask = null;
    state.streamDetailsExpanded = false;
    $('streamLiveBox')?.classList.add('hidden');
    renderComposerQueueBar();
  }
  renderDefenseBreakerUi();

  const meta = getAgentMeta(detail.session.activePluginId);
  $('agentSessionTitle').textContent = getSessionHeaderTitle(detail.session);
  $('activeSessionGoal').textContent = detail.session.goal;
  syncBranchHeaderUi(detail.session);
  syncWindowDocumentTitle(detail.session);

  state.selectedOutputFile = null;
  syncActiveModelDisplay();
  renderOrchControls();
  loadExecutionPolicy(sessionId);
  renderSidebarSessions(sessionId);
  renderMessages();
  renderTaskWidget();
  renderSharedContext();
  renderOutputFilesPanel();
  loadAssistantMemory(sessionId);
}

function renderMessages() {
  const box = $('chatStream');
  box.innerHTML = '';
  for (const m of state.messages) appendMessageCard(m, false, false);
  syncLatestUserRollbackButtons();
  updateWelcomeHeroVisibility();
  const scroller = $('chatScrollArea');
  scroller.scrollTop = scroller.scrollHeight;
  renderChatTurnRail();
  renderWorkTree();
  renderContextMeter();
  syncComposerOptionPopup();
}

function normalizeDisplayRelPath(rawPath) {
  let s = String(rawPath || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, ''));
  }
  const sFwd = s.replace(/\\/g, '/').replace(/^\/+([A-Za-z]:\/)/, '$1');
  const rootFwd = String(state.workspaceRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (rootFwd) {
    const rootWithSlash = `${rootFwd}/`;
    if (sFwd.toLowerCase().startsWith(rootWithSlash.toLowerCase())) {
      return sFwd.slice(rootWithSlash.length).replace(/^\.\//, '');
    }
    if (sFwd.toLowerCase() === rootFwd.toLowerCase()) return '';
  }
  return sFwd.replace(/^\.\//, '');
}

const DIRECT_DELIVERABLE_LAUNCH_SPECS = [
  { re: /\.html?$/i, kind: 'html', labelPrefix: '直接打开网页', description: '在浏览器中直接打开网页（免控制台）', priority: 1 },
  { re: /\.exe$/i, kind: 'app', labelPrefix: '直接运行程序', description: '直接启动可执行程序（.exe）', priority: 1 },
  { re: /\.pptx?$/i, kind: 'ppt', labelPrefix: '直接打开 PPT', description: '调用系统演示软件直接打开 PPT（免控制台）', priority: 1 },
  { re: /\.msi$/i, kind: 'installer', labelPrefix: '直接打开安装包', description: '直接启动 Windows 安装包（.msi）', priority: 2 },
  { re: /\.apk$/i, kind: 'installer', labelPrefix: '打开安装包', description: '打开 Android 安装包（.apk）', priority: 2 },
  { re: /\.docx?$/i, kind: 'doc', labelPrefix: '直接打开文档', description: '直接打开 Word 文档（免控制台）', priority: 2 },
  { re: /\.xlsx?$/i, kind: 'sheet', labelPrefix: '直接打开表格', description: '直接打开 Excel 表格（免控制台）', priority: 2 },
  { re: /\.pdf$/i, kind: 'pdf', labelPrefix: '直接打开 PDF', description: '直接打开 PDF 文档（免控制台）', priority: 2 }
];

function matchDirectDeliverableSpec(filePath = '') {
  const p = String(filePath || '').trim();
  if (!p) return null;
  for (const spec of DIRECT_DELIVERABLE_LAUNCH_SPECS) {
    if (spec.re.test(p)) return spec;
  }
  return null;
}

function normalizeAllowedLaunchTarget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cleanPath = normalizeDisplayRelPath(raw.path || '');
  if (cleanPath && (cleanPath.startsWith('.next/') || cleanPath.includes('node_modules/'))) return null;
  const spec = matchDirectDeliverableSpec(cleanPath);
  if (spec) {
    const base = cleanPath.split('/').pop() || cleanPath;
    const isLegacyLauncher = raw.kind === 'launcher' || /^一键静默启动\b/.test(String(raw.label || ''));
    return {
      path: cleanPath,
      kind: spec.kind,
      label: !raw.label || isLegacyLauncher ? `${spec.labelPrefix} ${base}` : raw.label,
      description: !raw.description || isLegacyLauncher ? spec.description : raw.description,
      autoEnsureLauncher: Boolean(raw.autoEnsureLauncher),
      _priority: spec.priority
    };
  }
  if (raw.kind === 'webapp' && !/\.(sh|ps1|bat|cmd|bash)$/i.test(cleanPath)) {
    return {
      path: cleanPath,
      kind: 'webapp',
      label: raw.label || '一键启动并打开网页',
      description: raw.description || '后台静默启动服务并直接打开浏览器（免控制台）',
      autoEnsureLauncher: Boolean(raw.autoEnsureLauncher),
      _priority: 3
    };
  }
  return null;
}

function resolveMessageLaunchTargets(m, normalizedTouched = []) {
  const seen = new Set();
  if (Array.isArray(m.metadata?.launchTargets)) {
    const filtered = [];
    for (const raw of m.metadata.launchTargets) {
      const normalized = normalizeAllowedLaunchTarget(raw);
      if (!normalized) continue;
      const dedupeKey = normalized.path || '__auto_webapp__';
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const { _priority, ...publicTarget } = normalized;
      filtered.push(publicTarget);
    }
    return filtered;
  }
  const inferred = [];
  for (const f of normalizedTouched) {
    const p = normalizeDisplayRelPath(f.path || '');
    if (!p || seen.has(p) || p.startsWith('.next/') || p.includes('node_modules/')) continue;
    const spec = matchDirectDeliverableSpec(p);
    if (!spec) continue;
    seen.add(p);
    const base = p.split('/').pop() || p;
    const boost = p === 'index.html' ? -10 : base === 'index.html' ? -5 : 0;
    inferred.push({
      path: p,
      kind: spec.kind,
      label: `${spec.labelPrefix} ${base}`,
      description: spec.description,
      _priority: spec.priority * 10 + boost
    });
  }
  inferred.sort((a, b) => a._priority - b._priority);
  return inferred.map(({ _priority, ...publicTarget }) => publicTarget);
}

const SVG_MSG_COPY =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const SVG_MSG_COPIED =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const SVG_MSG_ROLLBACK =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';

function createMsgRollbackButton(msg) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-rollback-btn';
  btn.title = '回退此轮任务到输入框修改后重发';
  btn.setAttribute('aria-label', '回退到输入框');
  btn.innerHTML = `${SVG_MSG_ROLLBACK}<span>回退</span>`;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await handleRollbackLastTurnClick(msg, btn);
  });
  return btn;
}

function syncLatestUserRollbackButtons() {
  const box = $('chatStream');
  if (!box) return;
  box.querySelectorAll('.msg-rollback-btn').forEach((el) => el.remove());
  const userNodes = box.querySelectorAll('.msg-user');
  if (userNodes.length === 0) return;
  const lastNode = userNodes[userNodes.length - 1];
  const actions = lastNode.querySelector('.msg-user-actions');
  const msg = lastNode._msgData;
  if (!actions || !msg) return;
  actions.prepend(createMsgRollbackButton(msg));
}

function createMsgCopyButton(rawText) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'msg-copy-btn';
  btn.title = '复制内容';
  btn.setAttribute('aria-label', '复制内容');
  btn.innerHTML = SVG_MSG_COPY;
  let resetTimer = null;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await copyTextWithToast(String(rawText || ''), '已复制消息内容');
    btn.classList.add('is-copied');
    btn.title = '已复制';
    btn.innerHTML = SVG_MSG_COPIED;
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      btn.classList.remove('is-copied');
      btn.title = '复制内容';
      btn.innerHTML = SVG_MSG_COPY;
    }, 1500);
  });
  return btn;
}

function appendMessageCard(m, scroll = true, refreshTurnRail = true) {
  const box = $('chatStream');
  const div = document.createElement('div');
  const metaInfo = AGENT_META[m.pluginId] || { label: m.pluginId || 'IDE 主控', dot: 'dot-dsh' };
  div.dataset.msgId = m.id || '';

  if (m.role === 'user') {
    const turnNum = box.querySelectorAll('.msg-user').length + 1;
    div.className = 'msg-user';
    div.dataset.turnIndex = String(turnNum);
    const bubble = document.createElement('div');
    bubble.className = 'msg-user-bubble';
    const userAttachments = Array.isArray(m.metadata?.attachments) ? m.metadata.attachments : [];
    if (userAttachments.length > 0) {
      const attWrap = document.createElement('div');
      attWrap.className = 'msg-user-attachments';
      for (const att of userAttachments) {
        if (!att) continue;
        if (att.kind === 'image' && att.previewUrl) {
          const img = document.createElement('img');
          img.className = 'msg-user-att-img';
          img.src = att.previewUrl;
          img.alt = att.name || '图片附件';
          img.title = `${att.name || '图片'}（点击查看大图）`;
          img.onclick = () => openImageLightbox(att.previewUrl, att.name || '图片预览');
          attWrap.appendChild(img);
        } else {
          const fileChip = document.createElement('div');
          fileChip.className = 'msg-user-att-file';
          fileChip.title = att.absPath ? `${att.name}\n${att.absPath}` : att.name || '文件附件';
          const badge = getAttachmentExtBadge(att.name, att.mimeType);
          fileChip.innerHTML = `<span class="composer-att-ext">${escapeHtml(badge)}</span><span class="msg-user-att-file-name">${escapeHtml(att.name || '文件')}</span><span class="msg-user-att-file-size">${escapeHtml(formatFileSize(att.size))}</span>`;
          attWrap.appendChild(fileChip);
        }
      }
      bubble.appendChild(attWrap);
    }
    const textSpan = document.createElement('span');
    textSpan.className = 'msg-user-text';
    textSpan.textContent = m.content;
    bubble.appendChild(textSpan);
    div.appendChild(bubble);
    div._msgData = m;
    const actions = document.createElement('div');
    actions.className = 'msg-user-actions';
    if (String(m.content || '').trim()) {
      actions.appendChild(createMsgCopyButton(m.content));
    }
    div.appendChild(actions);
  } else if (m.role === 'handoff') {
    div.className = 'msg-handoff';
    const textSpan = document.createElement('span');
    textSpan.textContent = `⇄ ${m.content}`;
    div.appendChild(textSpan);
    if (m.metadata?.jumpSessionId) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'msg-handoff-jump-btn';
      jumpBtn.textContent =
        m.metadata.jumpSessionRole === 'review'
          ? '查看验收会话 ↗'
          : m.metadata.jumpSessionRole === 'recovery'
          ? '前往破局会话 ↗'
          : m.metadata.jumpSessionRole === 'source'
          ? '返回原异常会话 ↗'
          : '查看子会话 ↗';
      jumpBtn.onclick = () => {
        selectSession(m.metadata.jumpSessionId, { userInitiated: true });
        openSpecialTab('agent');
      };
      div.appendChild(jumpBtn);
    }
  } else if (m.role === 'alert') {
    const activeRetrySt = getSubtaskRetryStatus(state.activeSession);
    if (activeRetrySt.retryable && state.activeSession?.id) {
      div.className = 'msg-alert has-retry';
      const txtSpan = document.createElement('span');
      txtSpan.className = 'msg-alert-text';
      txtSpan.textContent = `⚠ ${m.content}`;
      div.appendChild(txtSpan);
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'msg-retry-subtask-btn msg-alert-retry-btn';
      retryBtn.dataset.retrySubtask = state.activeSession.id;
      retryBtn.textContent = activeRetrySt.kind === 'cancelled' ? '▶ 从当前进度继续' : '↻ 重试恢复此子任务';
      retryBtn.onclick = (e) => {
        e.stopPropagation();
        retrySubtaskSession(state.activeSession.id, { triggerBtn: retryBtn });
      };
      div.appendChild(retryBtn);
    } else {
      div.className = 'msg-alert';
      div.textContent = `⚠ ${m.content}`;
    }
  } else {
    const stageRole = m.metadata?.orchestrationStage;
    const isIntermediate =
      (stageRole === 'master_plan' || stageRole === 'worker_exec') && m.metadata?.allowManualReview !== true;
    const isStructuredSummary = Boolean(m.metadata?.structuredSummary);
    div.className = `msg-ai${isIntermediate ? ' is-intermediate-stage' : ''}${isStructuredSummary ? ' is-structured-summary' : ''}`;
    const isClientAssistantMsg = Boolean(m.pluginId === 'assistant' || m.metadata?.clientAssistant);
    const touched = (m.metadata?.touchedFiles || []).map((f) => ({
      ...f,
      path: normalizeDisplayRelPath(f.path || '')
    })).filter((f) => f.path);
    const hasLaunchTargetsField = Array.isArray(m.metadata?.launchTargets);
    const hasExplicitLaunch = hasLaunchTargetsField && m.metadata.launchTargets.length > 0;
    const isPassedManualReview =
      stageRole === 'reviewer_verify' && m.metadata?.reviewVerdict === 'passed' && !m.metadata?.subtaskSessionId;
    const isOrchSummary =
      stageRole === 'orchestration_summary' ||
      String(m.metadata?.orchestrationStageLabel || '').includes('协同总览');
    const missingDeliverableNote = /尚未生成网页或可直接打开的成品入口/.test(String(m.content || ''));
    let launchTargets =
      !isClientAssistantMsg &&
      stageRole !== 'master_plan' &&
      stageRole !== 'read_only_analysis' &&
      stageRole !== 'clarify_interview' &&
      (hasExplicitLaunch || isOrchSummary || isPassedManualReview || stageRole !== 'reviewer_verify')
        ? resolveMessageLaunchTargets(m, touched)
        : [];
    if (
      !hasLaunchTargetsField &&
      launchTargets.length === 0 &&
      (isOrchSummary || isPassedManualReview) &&
      m.metadata?.failed !== true &&
      !missingDeliverableNote
    ) {
      launchTargets = [
        {
          path: '',
          autoEnsureLauncher: true,
          kind: 'webapp',
          label: '一键打开网页/产物',
          description: '自动检测当前工作区网页、PPT/文档或静默启动服务（免控制台）'
        }
      ];
    }
    const deliverableSvgMap = {
      html: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
      webapp: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>',
      app: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
      installer: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
      ppt: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="8" y1="21" x2="16" y2="21"/></svg>',
      pdf: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
      doc: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
      sheet: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>',
      default: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>'
    };
    const launchHtml = launchTargets.length
      ? `<div class="msg-deliverable-card">
          <div class="msg-deliverable-head">
            <span class="msg-deliverable-title"><span class="msg-deliverable-dot"></span>最终交付</span>
            <span class="msg-deliverable-sub">${escapeHtml(launchTargets[0]?.description || launchTargets[0]?.path || '直接运行当前项目产物')}</span>
          </div>
          <div class="msg-deliverable-actions">
            ${launchTargets
              .map((lt) => {
                const iconSvg = deliverableSvgMap[lt.kind] || deliverableSvgMap.default;
                return lt.autoEnsureLauncher
                  ? `<button type="button" class="msg-launch-btn" data-launch-auto="1" title="${escapeHtml(lt.description || lt.label)}">${iconSvg}<span>${escapeHtml(lt.label)}</span></button>`
                  : `<button type="button" class="msg-launch-btn" data-launch-path="${escapeHtml(lt.path)}" data-launch-kind="${escapeHtml(lt.kind || '')}" title="${escapeHtml(lt.path)}">${iconSvg}<span>${escapeHtml(lt.label)}</span></button>`;
              })
              .join('')}
            ${
              launchTargets[0]?.kind === 'html' && launchTargets[0]?.path
                ? `<button type="button" class="msg-launch-sub-btn" data-preview-html="${escapeHtml(launchTargets[0].path)}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg><span>预览源码/网页</span></button>`
                : ''
            }
            <button type="button" class="msg-launch-sub-btn" data-reveal-ws="${escapeHtml(launchTargets[0]?.path || '')}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg><span>打开所在目录</span></button>
          </div>
        </div>`
      : '';

    const modelBadge = m.metadata?.model
      ? `<span class="msg-model-badge">${escapeHtml(m.metadata.model)}</span>`
      : '';
    const stageBadgeMap = {
      clarify_interview: {
        cls: 'stage-assistant',
        text: m.metadata?.orchestrationStageLabel || '💬 需求澄清 · 等待回复'
      },
      master_plan: { cls: 'stage-master', text: '主 Agent · 规划分工' },
      worker_exec: { cls: 'stage-worker', text: m.metadata?.orchestrationStageLabel || '子 Agent · 执行' },
      reviewer_verify: { cls: 'stage-reviewer', text: '验收 Agent · 质量验收' },
      orchestration_summary: { cls: 'stage-reviewer', text: '协同总览 · 汇总完成' },
      assistant_review_report: {
        cls: 'stage-assistant-report',
        text: m.metadata?.orchestrationStageLabel || '✨ 需求助手 · 验收失败报告'
      }
    };
    const stageInfo = stageBadgeMap[stageRole] || (isClientAssistantMsg ? { cls: 'stage-assistant', text: '✨ 客户端需求助手 · 纯对话' } : null);
    const stageBadgeHtml = stageInfo
      ? `<span class="msg-stage-badge ${stageInfo.cls}">${escapeHtml(stageInfo.text)}</span>`
      : '';

    const usageObj = m.metadata?.usage;
    const totalTok = (usageObj?.promptTokens || 0) + (usageObj?.completionTokens || 0);
    const latMs = m.metadata?.latencyMs;
    const perfParts = [];
    if (totalTok > 0) perfParts.push(`${totalTok} tok`);
    if (latMs) perfParts.push(`${(latMs / 1000).toFixed(1)}s`);
    const perfHtml = perfParts.length ? `<span class="msg-perf-extra">${escapeHtml(perfParts.join(' · '))}</span>` : '';

    const showReviewBar = Boolean(m.metadata?.allowManualReview);
    const reviewAgents = getAvailableAgentChoices();
    const reviewBarHtml = showReviewBar
      ? `<div class="msg-review-bar">
          <span class="msg-review-label">选择验收 Agent：</span>
          ${reviewAgents
            .map(
              (ag) =>
                `<button type="button" class="msg-review-btn" data-review-agent="${escapeHtml(ag.id)}" data-review-task="${escapeHtml(m.taskId || '')}">
                  ${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)} 验收</span>
                </button>`
            )
            .join('')}
        </div>`
      : '';

    const jumpSid = m.metadata?.jumpSessionId;
    let jumpBarHtml = '';
    if (jumpSid) {
      const targetSess = state.sessions.find((item) => item.id === jumpSid) || null;
      const targetRole = m.metadata?.jumpSessionRole || (targetSess ? getSessionRole(targetSess) : 'subtask');
      const targetTitle =
        (targetSess && getSessionDisplayTitle(targetSess)) ||
        m.metadata?.jumpSessionTitle ||
        (targetRole === 'review' ? '验收会话' : '子会话');
      const targetAgent = targetSess?.activePluginId || m.pluginId;
      const verdict = m.metadata?.reviewVerdict || targetSess?.sessionHierarchy?.reviewStatus || '';
      const targetExecStatus = targetSess?.sessionHierarchy?.executionStatus || '';
      const isFailed = Boolean(m.metadata?.failed) || verdict === 'failed' || verdict === 'needs_fix';
      const isInterrupted = Boolean(m.metadata?.interrupted) || targetExecStatus === 'cancelled' || verdict === 'cancelled';
      const verdictPill =
        verdict === 'passed'
          ? '<span class="sess-status-pill is-ok">✓ 验收通过</span>'
          : verdict === 'needs_fix'
          ? '<span class="sess-status-pill is-err">✕ 需修复</span>'
          : isInterrupted && !isFailed
          ? '<span class="sess-status-pill is-stopped">已停止</span>'
          : verdict === 'failed' || m.metadata?.failed
          ? '<span class="sess-status-pill is-err">✕ 执行异常</span>'
          : '';
      const btnLabel = targetRole === 'review' ? '进入验收会话查看报告 ↗' : '进入子会话查看全过程 ↗';
      const canShowRetrySlot = (isFailed || isInterrupted) && (targetRole === 'subtask' || targetRole === 'review');
      const liveSt = getSubtaskRetryStatus(targetSess);
      let retrySlotInner = '';
      if (canShowRetrySlot) {
        if (targetSess && liveSt.isRecovered) {
          retrySlotInner = '<span class="sess-status-pill is-ok">✓ 已恢复完成</span>';
        } else if (targetSess && liveSt.isRunning) {
          retrySlotInner = `<span class="sess-status-pill is-running">${liveSt.kind === 'cancelled' ? '▶ 继续执行中...' : '↻ 重试恢复中...'}</span>`;
        } else {
          const isCancelKind = isInterrupted && !isFailed;
          retrySlotInner = `<button type="button" class="msg-retry-subtask-btn" data-retry-subtask="${escapeHtml(
            jumpSid
          )}" title="${isCancelKind ? '承接上次打断前进度继续执行，跳过重复规划' : '原地重试恢复并自动刷新交付入口'}">${isCancelKind ? '▶ 从当前进度继续' : '↻ 重试恢复'}</button>`;
        }
      }
      const retrySlotHtml = canShowRetrySlot
        ? `<span class="msg-retry-slot" data-retry-slot="${escapeHtml(jumpSid)}">${retrySlotInner}</span>`
        : '';
      jumpBarHtml = `<div class="msg-jump-session-bar">
        <button type="button" class="msg-jump-session-btn ${isFailed ? 'is-err' : ''}" data-jump-session="${escapeHtml(jumpSid)}" title="${escapeHtml(targetTitle)}">
          ${renderAgentIcon(targetAgent, 'xs')}
          <span class="session-role-badge ${targetRole === 'review' ? 'is-review' : 'is-subtask'}">${targetRole === 'review' ? '验' : '子'}</span>
          <span class="msg-jump-title">${escapeHtml(targetTitle)}</span>
          ${verdictPill}
          <span class="msg-jump-cta">${escapeHtml(btnLabel)}</span>
        </button>
        ${retrySlotHtml}
      </div>`;
    }

    const canCopyAiContent = Boolean(String(m.content || '').trim());
    const canForkAiMsg = isForkableAssistantMessage(m);
    const forkFooterHtml =
      canForkAiMsg || canCopyAiContent
        ? `<div class="msg-ai-footer${!canForkAiMsg ? ' is-copy-only' : ''}">
            ${
              canForkAiMsg
                ? `<button type="button" class="msg-fork-btn" data-fork-msg-id="${escapeHtml(m.id)}" title="从此模型输出结束后创建独立分支">${SVG_BRANCH_MINI}<span>从此处分支</span></button>`
                : ''
            }
          </div>`
        : '';

    const devPromptText = typeof m.metadata?.devPrompt === 'string' && m.metadata.devPrompt.trim() ? m.metadata.devPrompt.trim() : '';
    let devPromptCardHtml = '';
    if (devPromptText) {
      const targetChoices = getAvailableAgentChoices();
      const suggestedTarget = m.metadata?.suggestedPlannerId || state.clientAssistant?.plannerPluginId || 'codex';
      const optsHtml = targetChoices
        .map(
          (ag) =>
            `<option value="${escapeHtml(ag.id)}" ${ag.id === suggestedTarget ? 'selected' : ''}>${escapeHtml(ag.label || ag.short || ag.id)}</option>`
        )
        .join('');
      devPromptCardHtml = `
        <div class="dev-prompt-card">
          <div class="dev-prompt-head">
            <span class="dev-prompt-title">📋 结构化《开发提示词任务单》</span>
            <button type="button" class="tb-btn" data-copy-dev-prompt="1">复制提示词</button>
          </div>
          <pre class="dev-prompt-pre mono">${escapeHtml(devPromptText)}</pre>
          <div class="dev-prompt-footer">
            <label class="dev-prompt-target-wrap">
              <span class="small muted">目标规划 Agent：</span>
              <select class="ide-input dev-prompt-target-select">${optsHtml}</select>
            </label>
            <button type="button" class="btn-primary-xs" data-publish-dev-prompt="1" style="padding:5px 12px;">🚀 发布任务给规划 Agent</button>
          </div>
        </div>`;
    }

    const savedReasoning = typeof m.metadata?.reasoningSummary === 'string' ? m.metadata.reasoningSummary.trim() : '';
    const savedNarration = typeof m.metadata?.processNarration === 'string' ? m.metadata.processNarration.trim() : '';
    const savedSteps = Array.isArray(m.metadata?.executionSteps) ? m.metadata.executionSteps : [];
    let traceHtml = '';
    if (savedReasoning || savedNarration || savedSteps.length > 0) {
      const latencyMs = Number(m.metadata?.latencyMs || 0);
      const summaryTitle =
        latencyMs > 0
          ? `已执行 ${formatCompactDuration(latencyMs)}`
          : savedSteps.length > 0
            ? `已执行 ${savedSteps.length} 步`
            : savedNarration
              ? '过程独白'
              : '已思考';
      const summaryExtras = [];
      if (latencyMs > 0 && savedSteps.length > 0) summaryExtras.push(`${savedSteps.length} 步`);
      if (savedNarration) {
        summaryExtras.push(summaryTitle === '过程独白' ? `${savedNarration.length} 字` : `过程独白 ${savedNarration.length} 字`);
      }
      if (savedReasoning) summaryExtras.push(`思考 ${savedReasoning.length} 字`);
      const summaryText =
        summaryExtras.length > 0 ? `${summaryTitle} · ${summaryExtras.join(' · ')}` : summaryTitle;

      const stepsBlockHtml = savedSteps.length > 0
        ? `<div class="stream-detail-section">
            <div class="stream-detail-head"><span>调用过程</span><span class="stream-steps-count">${savedSteps.length} 步</span></div>
            <div class="msg-trace-steps">${savedSteps
              .map((s) => {
                const cls = s.status === 'error' ? 'is-error' : s.status === 'running' ? 'is-running' : 'is-done';
                const icon = renderStreamStepIcon(s.status === 'error' ? 'error' : s.status === 'running' ? 'running' : 'done');
                const durSec =
                  s.startedAt && s.finishedAt && s.finishedAt >= s.startedAt
                    ? `${Math.max(0.1, (s.finishedAt - s.startedAt) / 1000).toFixed(1)}s`
                    : '';
                return `<div class="stream-step-row ${cls}"><span class="stream-step-dot ${cls}">${icon}</span><span class="stream-step-badge">${escapeHtml(s.label || '步骤')}</span><span class="stream-step-detail">${escapeHtml(s.detail || '')}</span>${durSec ? `<span class="stream-step-time">${escapeHtml(durSec)}</span>` : ''}</div>`;
              })
              .join('')}</div>
          </div>`
        : '';
      const narrationBlockHtml = savedNarration
        ? `<div class="stream-detail-section">
            <div class="stream-detail-head"><span>中间工具独白（已默认收纳）</span><span class="stream-reasoning-meta">${savedNarration.length} 字</span></div>
            <pre class="msg-trace-reasoning">${escapeHtml(savedNarration)}</pre>
          </div>`
        : '';
      const reasoningBlockHtml = savedReasoning
        ? `<div class="stream-detail-section">
            <div class="stream-detail-head"><span>详细思考</span><span class="stream-reasoning-meta">${savedReasoning.length} 字</span></div>
            <pre class="msg-trace-reasoning">${escapeHtml(savedReasoning)}</pre>
          </div>`
        : '';
      traceHtml = `
        <details class="msg-trace-box">
          <summary class="msg-trace-summary">
            <span>${escapeHtml(summaryText)}</span>
            <svg class="msg-trace-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
          </summary>
          <div class="msg-trace-body">
            ${stepsBlockHtml}
            ${narrationBlockHtml}
            ${reasoningBlockHtml}
          </div>
        </details>`;
    }

    div.innerHTML = `
      <div class="msg-ai-head">
        <span class="row-gap-xs">${renderAgentIcon(m.pluginId, 'sm')}<strong>${escapeHtml(metaInfo.label)}</strong>${stageBadgeHtml}${modelBadge}</span>
        <span class="msg-ai-meta-right">${perfHtml}<span>#${m.seq ?? '-'} · ${new Date(m.createdAt || Date.now()).toLocaleTimeString()}</span></span>
      </div>
      ${traceHtml}
      ${renderAssistantBodyWithLegacyFold(m)}
      ${launchHtml}
      ${devPromptCardHtml}
      ${jumpBarHtml}
      ${reviewBarHtml}
      ${forkFooterHtml}
    `;
    if (canCopyAiContent) {
      const aiFooter = div.querySelector('.msg-ai-footer');
      if (aiFooter) aiFooter.prepend(createMsgCopyButton(m.content));
    }
    const copyDevBtn = div.querySelector('[data-copy-dev-prompt]');
    if (copyDevBtn && devPromptText) {
      copyDevBtn.onclick = async () => {
        await navigator.clipboard.writeText(devPromptText).catch(() => {});
        toast('已复制开发提示词', '可直接粘贴或点击下方按钮一键发布任务', 'info');
      };
    }
    const publishDevBtn = div.querySelector('[data-publish-dev-prompt]');
    if (publishDevBtn && devPromptText) {
      publishDevBtn.onclick = async () => {
        const targetSel = div.querySelector('.dev-prompt-target-select');
        const targetId = targetSel?.value || state.clientAssistant?.plannerPluginId || 'codex';
        await publishDevPromptToPlanner(devPromptText, targetId, publishDevBtn);
      };
    }
    div.querySelectorAll('[data-jump-session]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sid = btn.dataset.jumpSession;
        if (sid) {
          selectSession(sid, { userInitiated: true });
          openSpecialTab('agent');
        }
      };
    });
    div.querySelectorAll('[data-retry-subtask]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sid = btn.dataset.retrySubtask;
        if (sid) {
          retrySubtaskSession(sid, { triggerBtn: btn });
        }
      };
    });
    div.querySelectorAll('[data-fork-msg-id]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        if (state.liveTask) {
          toast('暂不可创建分支', '当前模型正在输出中，请等待输出结束后再创建分支', 'warn');
          return;
        }
        if (state.activeSession) {
          forkSessionAction(state.activeSession, { upToMessageId: btn.dataset.forkMsgId });
        }
      };
    });
    div.querySelectorAll('[data-copy-code]').forEach((btn) => {
      btn.onclick = async () => {
        await navigator.clipboard.writeText(decodeURIComponent(btn.dataset.copyCode)).catch(() => {});
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1500);
      };
    });
    div.querySelectorAll('[data-launch-path]').forEach((btn) => {
      const kind = btn.dataset.launchKind || '';
      btn.onclick = () =>
        openFileExternally(btn.dataset.launchPath, {
          triggerBtn: btn,
          expectWebUrl: kind === 'webapp'
        });
    });
    div.querySelectorAll('[data-launch-auto]').forEach((btn) => {
      btn.onclick = () =>
        openFileExternally('', {
          autoEnsureLauncher: true,
          triggerBtn: btn,
          expectWebUrl: true
        });
    });
    div.querySelectorAll('[data-preview-html]').forEach((btn) => {
      btn.onclick = () => {
        state.wsOutSelectedPath = btn.dataset.previewHtml;
        renderWorkspaceOutputFiles({ autoSelectPath: btn.dataset.previewHtml });
        openFileTab(btn.dataset.previewHtml, false);
      };
    });
    div.querySelectorAll('[data-reveal-ws]').forEach((btn) => {
      btn.onclick = () => revealFileInFolder(btn.dataset.revealWs || '');
    });
    div.querySelectorAll('a[href]').forEach((link) => {
      const rawHref = String(link.getAttribute('href') || '').trim();
      if (!rawHref || /^(https?:|mailto:|#)/i.test(rawHref)) return;
      const cleanRel = normalizeDisplayRelPath(rawHref);
      if (!cleanRel || /^[A-Za-z]:\//.test(cleanRel)) return;
      link.addEventListener('click', (e) => {
        e.preventDefault();
        if (/\.(html?|exe|msi|apk|pdf|docx?|pptx?|xlsx?)$/i.test(cleanRel)) {
          openFileExternally(cleanRel);
        } else {
          openFileTab(cleanRel, false);
        }
      });
    });
    div.querySelectorAll('[data-review-agent]').forEach((btn) => {
      btn.onclick = () => triggerManualReview(btn.dataset.reviewAgent, btn.dataset.reviewTask || null);
    });
  }

  box.appendChild(div);
  if (scroll) {
    const scroller = $('chatScrollArea');
    scroller.scrollTop = scroller.scrollHeight;
  }
  if (refreshTurnRail && m.role === 'user') {
    syncLatestUserRollbackButtons();
    renderChatTurnRail();
  }
}

const LEGACY_NARRATION_LINE_RE =
  /^(?:我将(?:对会话|以第三方验收|先|开始|逐一|并行)|首先(?:并行)?(?:获取|读取|查看|检查|搜索)|现在(?:并行)?(?:获取|读取|查看|检查|搜索)|继续(?:批量)?(?:搜索|读取|核对|查看|检查|获取)|并行(?:搜索|读取|获取|查看)|接下来(?:我将|并行|读取|搜索|查看))|(?:内容在约\s*[\d/]+\s*处被截断|文件较大仍被截断|读取在末尾被截断|区间未完整可见|需要读取该区间|需要看到\s*\d+\s*行.*完整上下|需要确认其导出对象完整|通过并行搜索关键|工作区结构完整。现在并行读取|核心入口、服务器、自检脚本均完整。继续读取)/i;

function renderAssistantBodyWithLegacyFold(m) {
  const raw = String(m?.content || '');
  if (!raw || m?.metadata?.structuredSummary || m?.metadata?.processNarration) {
    return renderMarkdownLite(raw);
  }
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const firstTrimmed = lines[0]?.trim() || '';

  // Case 1: legacy head-truncated review/summary card (with or without "### " prefix)
  if (
    /^(?:#{1,6}\s*|\*\*\s*)?(?:人工验收结论|验收结论|协同集成验收结论|验收会话重试完成)/.test(firstTrimmed) &&
    !raw.includes('**实现方案**')
  ) {
    const bodyLines = lines.slice(1).filter((l) => l.trim());
    const narrationLines = bodyLines.filter((l) =>
      LEGACY_NARRATION_LINE_RE.test(l.trim().replace(/`([^`]+)`/g, '$1'))
    );
    if (narrationLines.length >= 2) {
      const footerLines = bodyLines.filter((l) => /^(?:完整验收过程已保存至|查看对应子会话)/.test(l.trim()));
      const nonNarrationClosing = bodyLines.filter(
        (l) => !footerLines.includes(l) && !narrationLines.includes(l)
      );
      const snippetRaw = narrationLines.join('\n').trim();
      const jumpHint = m?.metadata?.jumpSessionId
        ? '历史记录由旧版从开头截断生成；点击下方按钮可进入子级验收会话查看完整实现与结论。'
        : '历史记录由旧版从开头截断生成；完整过程片段已默认折叠。';
      return [
        renderMarkdownLite(firstTrimmed),
        `<div class="msg-legacy-notice">${escapeHtml(jumpHint)}</div>`,
        `<details class="msg-legacy-trace"><summary>展开历史过程片段（${narrationLines.length} 条）</summary><pre class="msg-trace-reasoning">${escapeHtml(snippetRaw)}</pre></details>`,
        nonNarrationClosing.length > 0 ? renderMarkdownLite(nonNarrationClosing.join('\n\n')) : '',
        footerLines.length > 0 ? renderMarkdownLite(footerLines.join('\n\n')) : ''
      ]
        .filter(Boolean)
        .join('');
    }
  }

  // Case 2: legacy raw reply with leading tool-reading monologue before real conclusion headings
  let idx = 0;
  let leadingNarration = 0;
  while (idx < lines.length) {
    const t = lines[idx].trim();
    if (!t) {
      idx += 1;
      continue;
    }
    if (LEGACY_NARRATION_LINE_RE.test(t.replace(/`([^`]+)`/g, '$1'))) {
      leadingNarration += 1;
      idx += 1;
      continue;
    }
    break;
  }
  if (leadingNarration >= 2 && idx < lines.length) {
    const rest = lines.slice(idx).join('\n').trim();
    if (rest.length >= 30) {
      const leadingRaw = lines
        .slice(0, idx)
        .filter((l) => l.trim())
        .join('\n')
        .trim();
      return `<details class="msg-legacy-trace"><summary>已收纳 ${leadingNarration} 条历史过程独白（点击展开）</summary><pre class="msg-trace-reasoning">${escapeHtml(leadingRaw)}</pre></details>${renderMarkdownLite(rest)}`;
    }
  }

  return renderMarkdownLite(raw);
}

function setTurnRailExpanded(expanded) {
  state.turnRailExpanded = Boolean(expanded);
  const rail = $('chatTurnRail');
  if (rail) {
    rail.classList.toggle('is-expanded', state.turnRailExpanded);
  }
  const compactBtn = $('btnCompactTurnNav');
  if (compactBtn) {
    compactBtn.setAttribute('aria-expanded', state.turnRailExpanded ? 'true' : 'false');
    compactBtn.classList.toggle('is-open', state.turnRailExpanded);
  }
  if (!state.turnRailExpanded) {
    hideTurnPreview();
  }
}

function hideTurnPreview() {
  const preview = $('chatTurnPreview');
  if (preview) {
    preview.classList.add('hidden');
  }
}

function showTurnPreviewForItem(itemBtn, turnNum, previewText) {
  const rail = $('chatTurnRail');
  const preview = $('chatTurnPreview');
  if (!rail || !preview || !itemBtn) return;
  const railRect = rail.getBoundingClientRect();
  const itemRect = itemBtn.getBoundingClientRect();
  if (railRect.height <= 0) return;

  const relTop = Math.max(14, Math.min(railRect.height - 14, itemRect.top + itemRect.height / 2 - railRect.top));
  preview.style.top = `${Math.round(relTop)}px`;
  preview.innerHTML = `<span class="turn-preview-idx">#${turnNum}</span>${escapeHtml(previewText || '(空消息)')}`;
  preview.classList.remove('hidden');
}

function syncActiveTurnButtons() {
  const track = $('chatTurnTrack');
  if (!track) return;
  const btns = [...track.querySelectorAll('.chat-turn-item')];
  for (const btn of btns) {
    btn.classList.toggle('is-active', Number(btn.dataset.turnIndex) === state.activeTurnIndex);
  }
  const compactLabel = $('compactTurnNavLabel');
  if (compactLabel) {
    const total = btns.length;
    compactLabel.textContent = state.activeTurnIndex > 0 && total > 0 ? `${state.activeTurnIndex}/${total}` : `${total}轮`;
  }
}

function syncActiveTurnFromScroll() {
  const scroller = $('chatScrollArea');
  const stream = $('chatStream');
  if (!scroller || !stream) return;
  const userEls = [...stream.querySelectorAll('.msg-user[data-turn-index]')];
  if (userEls.length === 0) {
    state.activeTurnIndex = 0;
    return;
  }

  const scRect = scroller.getBoundingClientRect();
  const threshold = scRect.top + scRect.height * 0.38;
  let active = Number(userEls[0].dataset.turnIndex) || 1;
  for (const el of userEls) {
    const r = el.getBoundingClientRect();
    if (r.top <= threshold) {
      active = Number(el.dataset.turnIndex) || active;
    } else {
      break;
    }
  }
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
  if (nearBottom) {
    active = Number(userEls[userEls.length - 1].dataset.turnIndex) || active;
  }

  if (state.activeTurnIndex !== active) {
    state.activeTurnIndex = active;
    syncActiveTurnButtons();
  }
}

function jumpToChatTurn(turnIndex) {
  const scroller = $('chatScrollArea');
  const stream = $('chatStream');
  if (!scroller || !stream) return;
  const target = stream.querySelector(`.msg-user[data-turn-index="${turnIndex}"]`);
  if (!target) return;

  const scRect = scroller.getBoundingClientRect();
  const elRect = target.getBoundingClientRect();
  const top = Math.max(0, scroller.scrollTop + (elRect.top - scRect.top) - 16);
  scroller.scrollTo({ top, behavior: 'smooth' });

  stream.querySelectorAll('.msg-user.is-turn-flash').forEach((el) => el.classList.remove('is-turn-flash'));
  if (state.turnFlashTimer) {
    clearTimeout(state.turnFlashTimer);
    state.turnFlashTimer = null;
  }
  void target.offsetWidth;
  target.classList.add('is-turn-flash');
  state.turnFlashTimer = setTimeout(() => {
    target.classList.remove('is-turn-flash');
    state.turnFlashTimer = null;
  }, 1100);

  state.activeTurnIndex = Number(turnIndex);
  syncActiveTurnButtons();
  hideTurnPreview();
  setTurnRailExpanded(false);
}

function renderChatTurnRail() {
  const rail = $('chatTurnRail');
  const track = $('chatTurnTrack');
  const stream = $('chatStream');
  if (!rail || !track || !stream) return;

  const userEls = [...stream.querySelectorAll('.msg-user[data-turn-index]')];
  const agentView = $('cview-agent');
  const compactBtn = $('btnCompactTurnNav');
  const compactLabel = $('compactTurnNavLabel');
  if (agentView) agentView.classList.toggle('has-turn-rail', userEls.length > 0);
  if (compactBtn) compactBtn.classList.toggle('hidden', userEls.length === 0);
  if (userEls.length === 0) {
    rail.classList.add('hidden');
    track.innerHTML = '';
    setTurnRailExpanded(false);
    state.activeTurnIndex = 0;
    if (compactLabel) compactLabel.textContent = '0轮';
    return;
  }

  rail.classList.remove('hidden');
  track.innerHTML = '';
  for (const el of userEls) {
    const turnNum = Number(el.dataset.turnIndex);
    const textEl = el.querySelector('.msg-user-text');
    const rawText = String(textEl ? textEl.textContent : el.textContent || '').replace(/\s+/g, ' ').trim();
    const summary = rawText.length > 32 ? `${rawText.slice(0, 32)}…` : rawText;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-turn-item';
    btn.dataset.turnIndex = String(turnNum);
    btn.setAttribute('role', 'listitem');
    btn.setAttribute('aria-label', `第 ${turnNum} 轮对话：${summary || '空消息'}`);
    btn.innerHTML = `<span class="chat-turn-num">${turnNum}</span><span class="chat-turn-dash"></span>`;

    btn.onclick = (e) => {
      e.stopPropagation();
      if (!state.turnRailExpanded) {
        closeAllPopovers('chatTurnRail');
        setTurnRailExpanded(true);
        return;
      }
      jumpToChatTurn(turnNum);
    };
    btn.onmouseenter = () => showTurnPreviewForItem(btn, turnNum, summary);
    btn.onfocus = () => showTurnPreviewForItem(btn, turnNum, summary);
    btn.onmouseleave = hideTurnPreview;
    btn.onblur = hideTurnPreview;

    track.appendChild(btn);
  }

  if (!state.activeTurnIndex || state.activeTurnIndex > userEls.length) {
    state.activeTurnIndex = userEls.length;
  }
  syncActiveTurnFromScroll();
  syncActiveTurnButtons();
}

$('btnCompactTurnNav')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!state.turnRailExpanded) {
    closeAllPopovers('chatTurnRail');
    setTurnRailExpanded(true);
  } else {
    setTurnRailExpanded(false);
  }
});
$('chatTurnRail')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!state.turnRailExpanded) {
    closeAllPopovers('chatTurnRail');
    setTurnRailExpanded(true);
  }
});
$('chatTurnTrack')?.addEventListener('mouseleave', hideTurnPreview);
$('chatTurnTrack')?.addEventListener('scroll', hideTurnPreview);
$('chatScrollArea')?.addEventListener('scroll', () => {
  if (state.turnScrollRaf) return;
  state.turnScrollRaf = requestAnimationFrame(() => {
    state.turnScrollRaf = null;
    syncActiveTurnFromScroll();
  });
});

function renderTaskWidget() {
  const s = state.activeSession;
  if (!s) return;
  const ms = s.sharedContext?.milestones || [];
  const doneCnt = ms.filter((m) => m.status === 'completed').length;
  $('twCountPill').textContent = `${doneCnt}/${ms.length}`;
  $('twMilestones').innerHTML =
    ms
      .map(
        (m) => `
      <div class="tw-ms-row ${m.status === 'completed' ? 'tw-ms-done' : m.status === 'in_progress' ? 'tw-ms-prog' : 'muted'}">
        <span>${m.status === 'completed' ? '✓' : m.status === 'in_progress' ? '◐' : '○'}</span>
        <span>${escapeHtml(m.title)}</span>
      </div>`
      )
      .join('') || '<div class="small muted">暂无里程碑</div>';
}

function renderSharedContext() {
  const s = state.activeSession;
  if (!s) return;
  const ctx = s.sharedContext || {};
  $('goalInput').value = ctx.goal || s.goal || '';

  const milestones = ctx.milestones || [];
  const doneCnt = milestones.filter((m) => m.status === 'completed').length;
  const pct = milestones.length > 0 ? Math.round((doneCnt / milestones.length) * 100) : 0;
  $('milestoneProgressBadge').textContent = `已完成 ${doneCnt}/${milestones.length} 步`;
  $('milestoneBarFill').style.width = `${pct}%`;

  const friendlyAgentName = (pluginId, fallback = '系统') => {
    const pid = String(pluginId || '').trim();
    if (!pid || pid === 'ide') return fallback;
    return getAgentMeta(pid)?.short || pid;
  };

  $('milestonesList').innerHTML =
    milestones
      .map((m) => {
        const cls = m.status === 'completed' ? 'ok' : m.status === 'in_progress' ? 'warn' : '';
        const statusText = m.status === 'completed' ? '✓ 已完成' : m.status === 'in_progress' ? '● 进行中' : '○ 待开始';
        const ownerName = friendlyAgentName(m.ownerPlugin, '系统');
        return `<div class="badge-pill plan-ms-row ${cls}"><span>${statusText} · ${escapeHtml(m.title)}</span><span class="plan-ms-owner">负责：${escapeHtml(ownerName)}</span></div>`;
      })
      .join('') || '<div class="small muted">还没有拆出分步任务。发出指令后，助手会自动把进度列在这里。</div>';

  $('touchedFilesList').innerHTML =
    (ctx.touchedFiles || [])
      .map((f) => {
        const actRaw = String(f.action || '').toLowerCase();
        const actionLabel =
          actRaw === 'created' || actRaw === 'added'
            ? '新增'
            : actRaw === 'deleted' || actRaw === 'removed'
            ? '删除'
            : '修改';
        const agentName = friendlyAgentName(f.pluginId, '助手');
        return `<button class="file-chip-btn plan-file-btn" data-ctx-file="${escapeHtml(f.path)}"><span>${escapeHtml(f.path)}</span><span class="plan-file-meta">由 ${escapeHtml(agentName)} ${actionLabel}</span></button>`;
      })
      .join('') || '<div class="small muted">目前还没有改过任何文件。</div>';
  $('touchedFilesList').querySelectorAll('[data-ctx-file]').forEach((b) => {
    b.onclick = () => openFileTab(b.dataset.ctxFile, true);
  });

  $('decisionsList').innerHTML =
    (ctx.decisions || []).map((d) => `<div class="small">• ${escapeHtml(d)}</div>`).join('') ||
    '<div class="small muted">暂无约定记录。后续确认的重要规则或方案决定会写在这里。</div>';

  $('handoffTimeline').innerHTML =
    (ctx.handoffLogs || [])
      .slice()
      .reverse()
      .map((h) => {
        const toName = friendlyAgentName(h.toPlugin, '下一位助手');
        const routeText = h.fromPlugin
          ? `${friendlyAgentName(h.fromPlugin, '上一位助手')} 交接给 ${toName}`
          : `初始交由 ${toName}`;
        return `
      <div class="audit-item">
        <strong>${escapeHtml(routeText)}</strong>
        <span class="small muted"> (${new Date(h.createdAt).toLocaleTimeString()})</span>
        <div class="small muted">已同步总目标「${escapeHtml(h.pack?.goal || '')}」 · 附带改动文件 ${h.pack?.touchedFiles?.length || 0} 个</div>
      </div>`;
      })
      .join('') || '<div class="small muted">还没有换过助手。在对话输入框左下角切换其他 AI 助手时，系统会自动把进度接力给对方。</div>';
}

function getAgentIconSvg(pluginId) {
  const cls =
    pluginId === 'codex' || pluginId === 'antigravity' || pluginId === 'zcode' || pluginId === 'dsh'
      ? pluginId
      : 'dsh';
  return `<span class="ap-icon ap-icon-${cls}" aria-hidden="true">${renderAgentIcon(pluginId, 'sm')}</span>`;
}

function getWorkTreeRoleInfo(roleStage, stageLabel) {
  if (roleStage === 'master_plan') return { text: '主规划', cls: 'stage-master' };
  if (roleStage === 'worker_exec') {
    const raw = String(stageLabel || '');
    const shardMatch = raw.match(/#\s*(\d+)/);
    if (shardMatch) return { text: `#${shardMatch[1]}`, cls: 'stage-worker' };
    if (raw.includes('并行')) return { text: '并行', cls: 'stage-worker' };
    return { text: '子执行', cls: 'stage-worker' };
  }
  if (roleStage === 'reviewer_verify') return { text: '验收', cls: 'stage-reviewer' };
  if (roleStage === 'orchestration_summary') return { text: '汇总', cls: 'stage-reviewer' };
  return { text: '执行', cls: '' };
}

function getWorkTreeLayoutMetrics(bodyEl) {
  const fallbackW = $('outputFilesPanel')?.clientWidth || 340;
  const rawW = Number(bodyEl?.clientWidth || 0) || fallbackW;
  const canvasW = Math.max(200, rawW - 20);
  if (canvasW < 340) return { mode: 'compact', maxCols: 1, singleMaxWidth: '100%' };
  if (canvasW < 520) return { mode: 'medium', maxCols: 2, singleMaxWidth: '380px' };
  if (canvasW < 720) return { mode: 'wide', maxCols: 3, singleMaxWidth: '440px' };
  return { mode: 'ultra', maxCols: 4, singleMaxWidth: '520px' };
}

function setWorkTreeExpanded(expanded) {
  const next = Boolean(expanded);
  state.workTreeExpanded = next;
  const panel = $('outputFilesPanel');
  if (panel) panel.classList.toggle('is-wt-expanded', next);
  const btn = $('btnToggleWorkTreeExpand');
  if (btn) {
    btn.classList.toggle('is-active', next);
    btn.title = next ? '还原侧栏宽度 (Esc)' : '放大查看工作树';
    btn.setAttribute('aria-label', next ? '还原侧栏宽度' : '放大查看工作树');
    btn.innerHTML = next
      ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
      : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
  }
  requestAnimationFrame(() => renderWorkTree());
}

function ensureWorkTreeResizeObserver() {
  const body = $('workTreeBody');
  if (!body || state._wtResizeObserver || typeof ResizeObserver !== 'function') return;
  const ro = new ResizeObserver(() => {
    if (state._wtResizeRaf) cancelAnimationFrame(state._wtResizeRaf);
    state._wtResizeRaf = requestAnimationFrame(() => {
      state._wtResizeRaf = null;
      if (state.rightTab !== 'tree') return;
      const b = $('workTreeBody');
      if (!b || b.clientWidth <= 0) return;
      const next = getWorkTreeLayoutMetrics(b);
      const nextKey = `${next.mode}:${next.maxCols}`;
      if (nextKey !== state._wtLayoutKey) {
        renderWorkTree();
      }
    });
  });
  ro.observe(body);
  state._wtResizeObserver = ro;
}

function buildWorkTreeRounds() {
  const rounds = [];
  let currentRound = null;
  let pendingEntryBadge = '';

  const ensureRound = (promptText = '历史协同执行', anchorTs = 0) => {
    if (!currentRound) {
      currentRound = {
        turnNum: rounds.length + 1,
        userMsgId: '',
        prompt: promptText,
        entryBadge: pendingEntryBadge,
        lastAnchorTs: Number(anchorTs || 0),
        nodes: [],
        layers: []
      };
      pendingEntryBadge = '';
      rounds.push(currentRound);
    }
    return currentRound;
  };

  for (const m of state.messages || []) {
    if (m.role === 'handoff') {
      const kind = m.metadata?.kind || '';
      if (kind === 'session_branch') pendingEntryBadge = '⑂ 分支起点';
      else if (kind === 'auto_orchestration_route') pendingEntryBadge = '✦ 模型自动路由';
      else if (String(kind).startsWith('watchdog_')) pendingEntryBadge = '🛡⚡ 破解防御介入';
      else pendingEntryBadge = '⇄ 子分支交接';
    } else if (m.role === 'user') {
      const clean = String(m.content || '').replace(/\s+/g, ' ').trim();
      const userTs = Number(m.createdAt || 0);
      currentRound = {
        turnNum: rounds.length + 1,
        userMsgId: m.id || '',
        prompt: clean || '(空消息)',
        entryBadge: pendingEntryBadge,
        lastAnchorTs: userTs,
        nodes: [],
        layers: []
      };
      pendingEntryBadge = '';
      rounds.push(currentRound);
    } else if ((m.role === 'assistant' || m.role === 'alert') && m.pluginId) {
      const round = ensureRound();
      const roleStage = m.metadata?.orchestrationStage || '';
      const msgTs = Number(m.createdAt || 0);
      let latencyMs = Number(m.metadata?.latencyMs || 0);
      if (latencyMs <= 0 && msgTs > 0 && round.lastAnchorTs > 0) {
        const diff = msgTs - round.lastAnchorTs;
        if (diff > 0 && diff < 12 * 3600 * 1000) {
          latencyMs = diff;
        }
      }
      if (roleStage !== 'worker_exec' && msgTs > 0) {
        round.lastAnchorTs = msgTs;
      }
      round.nodes.push({
        msgId: m.id || '',
        pluginId: m.pluginId,
        roleStage,
        stageLabel: m.metadata?.orchestrationStageLabel || '',
        model: m.metadata?.model || '',
        latencyMs,
        touchedCount: Array.isArray(m.metadata?.touchedFiles) ? m.metadata.touchedFiles.length : 0,
        status: m.role === 'alert' ? 'error' : 'done',
        taskId: m.taskId || '',
        isLive: false
      });
    }
  }

  if (state.liveTask) {
    const lt = state.liveTask;
    const round = ensureRound('正在执行任务', Number(lt.startedAt || state.streamStartedAt || Date.now()));
    const liveFallbackStart = Number(lt.stageStartedAt || lt.startedAt || state.streamStartedAt || Date.now());
    const runningChildren = (state.sessions || [])
      .filter((s) => {
        if (!s || s.id === state.activeSessionId) return false;
        const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
        const role = h.role || s.sessionRole || 'main';
        if (role !== 'subtask' && role !== 'review') return false;
        if (s.parentSessionId !== state.activeSessionId && h.rootSessionId !== state.activeSessionId) return false;
        if (lt.taskId && h.taskId && h.taskId !== lt.taskId) return false;
        return h.executionStatus === 'running' || (role === 'review' && h.reviewStatus === 'running');
      })
      .sort((a, b) => {
        const ha = a.sessionHierarchy || a.sharedContext?.sessionHierarchy || {};
        const hb = b.sessionHierarchy || b.sharedContext?.sessionHierarchy || {};
        const sa = Number.isFinite(Number(ha.sliceIndex)) ? Number(ha.sliceIndex) : 9999;
        const sb = Number.isFinite(Number(hb.sliceIndex)) ? Number(hb.sliceIndex) : 9999;
        if (sa !== sb) return sa - sb;
        return Number(a.createdAt || 0) - Number(b.createdAt || 0);
      });

    if (runningChildren.length > 0) {
      const runningReviews = runningChildren.filter((s) => (s.sessionHierarchy?.role || s.sessionRole) === 'review');
      const runningSubtasks = runningChildren.filter((s) => (s.sessionHierarchy?.role || s.sessionRole) === 'subtask');
      if (runningReviews.length > 0) {
        for (const s of runningReviews) {
          const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
          round.nodes.push({
            msgId: '',
            pluginId: s.activePluginId || lt.pluginId,
            roleStage: 'reviewer_verify',
            stageLabel: '验收中',
            model: '',
            touchedCount: 0,
            status: lt.stalled ? 'stalled' : 'running',
            progressPct: lt.progressPct || 85,
            taskId: lt.taskId,
            startedAt: Number(h.lastRetryAt || h.createdAt || s.createdAt || liveFallbackStart),
            isLive: true
          });
        }
      } else {
        for (const s of runningSubtasks) {
          const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
          const shardNum = Number.isFinite(Number(h.sliceIndex)) ? Number(h.sliceIndex) + 1 : null;
          round.nodes.push({
            msgId: '',
            pluginId: s.activePluginId || lt.pluginId,
            roleStage: 'worker_exec',
            stageLabel: shardNum ? `并行 #${shardNum}` : (h.focus || '并行执行'),
            model: s.title ? String(s.title).replace(/^子任务\s*#\d+\s*·\s*/, '') : '',
            touchedCount: 0,
            status: lt.stalled ? 'stalled' : 'running',
            progressPct: lt.progressPct || 35,
            taskId: lt.taskId,
            startedAt: Number(h.lastRetryAt || h.createdAt || s.createdAt || liveFallbackStart),
            isLive: true
          });
        }
      }
    } else {
      const orch = lt.orchestration;
      if (orch?.enabled) {
        const doneRoles = new Set(lt.completedStageRoles || []);
        const hasMasterDone = doneRoles.has('master_plan');
        const hasWorkerDone = round.nodes.some((n) => n.taskId === lt.taskId && n.roleStage === 'worker_exec');
        if (!hasMasterDone) {
          round.nodes.push({
            msgId: '',
            pluginId: orch.masterPluginId || lt.pluginId,
            roleStage: 'master_plan',
            stageLabel: '规划中',
            model: '',
            touchedCount: 0,
            status: lt.stalled ? 'stalled' : 'running',
            progressPct: lt.progressPct || 10,
            taskId: lt.taskId,
            startedAt: liveFallbackStart,
            isLive: true
          });
        } else if (!hasWorkerDone) {
          const workers = Array.isArray(orch.workerPluginIds) && orch.workerPluginIds.length ? orch.workerPluginIds : [lt.pluginId];
          for (const wid of workers) {
            round.nodes.push({
              msgId: '',
              pluginId: wid,
              roleStage: 'worker_exec',
              stageLabel: workers.length > 1 ? '并行执行中' : '执行中',
              model: '',
              touchedCount: 0,
              status: lt.stalled ? 'stalled' : 'running',
              progressPct: lt.progressPct || 35,
              taskId: lt.taskId,
              startedAt: liveFallbackStart,
              isLive: true
            });
          }
        } else if (orch.reviewerPluginId) {
          round.nodes.push({
            msgId: '',
            pluginId: orch.reviewerPluginId,
            roleStage: 'reviewer_verify',
            stageLabel: '验收中',
            model: '',
            touchedCount: 0,
            status: lt.stalled ? 'stalled' : 'running',
            progressPct: lt.progressPct || 85,
            taskId: lt.taskId,
            startedAt: liveFallbackStart,
            isLive: true
          });
        }
      } else {
        round.nodes.push({
          msgId: '',
          pluginId: lt.pluginId,
          roleStage: '',
          stageLabel: '执行中',
          model: '',
          touchedCount: 0,
          status: lt.stalled ? 'stalled' : 'running',
          progressPct: lt.progressPct || 20,
          taskId: lt.taskId,
          startedAt: liveFallbackStart,
          isLive: true
        });
      }
    }
  }

  // Convert flat node sequence in each round into top-to-bottom layers (grouping concurrent worker_exec steps)
  for (const r of rounds) {
    const layers = [];
    let i = 0;
    while (i < r.nodes.length) {
      const cur = r.nodes[i];
      if (cur.roleStage === 'worker_exec' && cur.taskId) {
        const group = [cur];
        let j = i + 1;
        while (
          j < r.nodes.length &&
          r.nodes[j].roleStage === 'worker_exec' &&
          r.nodes[j].taskId === cur.taskId
        ) {
          group.push(r.nodes[j]);
          j += 1;
        }
        layers.push(group);
        i = j;
      } else {
        layers.push([cur]);
        i += 1;
      }
    }
    r.layers = layers;
  }

  return rounds.filter((r) => r.nodes.length > 0);
}

function renderConnectorHtml(prevCount, nextCount, edgeLabel = '') {
  const vPrev = Math.max(1, Math.min(4, Number(prevCount) || 1));
  const vNext = Math.max(1, Math.min(4, Number(nextCount) || 1));
  const prevX = Array.from({ length: vPrev }, (_, i) => Number((((i + 0.5) / vPrev) * 100).toFixed(2)));
  const nextX = Array.from({ length: vNext }, (_, i) => Number((((i + 0.5) / vNext) * 100).toFixed(2)));
  const lines = [];

  if (vPrev === 1 && vNext === 1) {
    lines.push('<line x1="50" y1="0" x2="50" y2="22" />');
  } else if (vPrev === 1 && vNext > 1) {
    lines.push('<line x1="50" y1="0" x2="50" y2="11" />');
    lines.push(`<line x1="${nextX[0]}" y1="11" x2="${nextX[nextX.length - 1]}" y2="11" />`);
    for (const x of nextX) {
      lines.push(`<line x1="${x}" y1="11" x2="${x}" y2="22" />`);
    }
  } else if (vPrev > 1 && vNext === 1) {
    for (const x of prevX) {
      lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="11" />`);
    }
    lines.push(`<line x1="${prevX[0]}" y1="11" x2="${prevX[prevX.length - 1]}" y2="11" />`);
    lines.push('<line x1="50" y1="11" x2="50" y2="22" />');
  } else {
    for (const x of prevX) {
      lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="11" />`);
    }
    const minX = Math.min(prevX[0], nextX[0]);
    const maxX = Math.max(prevX[prevX.length - 1], nextX[nextX.length - 1]);
    lines.push(`<line x1="${minX}" y1="11" x2="${maxX}" y2="11" />`);
    for (const x of nextX) {
      lines.push(`<line x1="${x}" y1="11" x2="${x}" y2="22" />`);
    }
  }

  const headSvg = '<svg class="wt-head-svg" viewBox="0 0 8 6" aria-hidden="true"><polygon points="4,6 0,0 8,0" fill="currentColor"/></svg>';
  const heads = nextX.map(() => `<div class="wt-head-cell">${headSvg}</div>`).join('');
  const labelHtml = edgeLabel ? `<span class="fc-edge-label">${escapeHtml(edgeLabel)}</span>` : '';

  return `
    <div class="wt-connector ${edgeLabel ? 'has-label' : ''}" aria-hidden="true">
      <svg class="wt-conn-svg" viewBox="0 0 100 22" preserveAspectRatio="none">
        <g stroke="currentColor" stroke-width="1.6" fill="none" vector-effect="non-scaling-stroke">
          ${lines.join('')}
        </g>
      </svg>
      ${labelHtml}
      <div class="wt-conn-heads" style="grid-template-columns: repeat(${vNext}, minmax(0, 1fr));">
        ${heads}
      </div>
    </div>
  `;
}

function jumpToMessageById(msgId, isLive = false) {
  if (state.activeTabId !== SPECIAL_TABS.agent.id) {
    activateTab(SPECIAL_TABS.agent.id);
  }
  const scroller = $('chatScrollArea');
  const stream = $('chatStream');
  if (!scroller || !stream) return;
  const target = isLive
    ? $('streamLiveBox')
    : stream.querySelector(`[data-msg-id="${CSS.escape(msgId)}"]`);
  if (!target || target.classList.contains('hidden')) return;
  if (getComputedStyle(target).display === 'none') {
    const collapsedParent = target.closest('.is-collapsed, .hidden');
    if (collapsedParent) {
      collapsedParent.classList.remove('is-collapsed', 'hidden');
    }
  }
  if (getComputedStyle(target).display === 'none') return;

  const scRect = scroller.getBoundingClientRect();
  const elRect = target.getBoundingClientRect();
  const top = Math.max(0, scroller.scrollTop + (elRect.top - scRect.top) - 16);
  scroller.scrollTo({ top, behavior: 'smooth' });

  stream.querySelectorAll('.is-turn-flash').forEach((el) => el.classList.remove('is-turn-flash'));
  if (state.turnFlashTimer) {
    clearTimeout(state.turnFlashTimer);
    state.turnFlashTimer = null;
  }
  void target.offsetWidth;
  target.classList.add('is-turn-flash');
  state.turnFlashTimer = setTimeout(() => {
    target.classList.remove('is-turn-flash');
    state.turnFlashTimer = null;
  }, 1100);
}

function renderWorkTree() {
  const rounds = buildWorkTreeRounds();
  const totalCalls = rounds.reduce((acc, r) => acc + r.nodes.length, 0);

  const badge = $('workTreeCount');
  if (badge) {
    badge.textContent = String(totalCalls);
    badge.classList.toggle('hidden', totalCalls === 0);
  }
  const quickBadge = $('quickWorkTreeCount');
  if (quickBadge) {
    quickBadge.textContent = String(totalCalls);
    quickBadge.classList.toggle('hidden', totalCalls === 0);
  }
  const summary = $('workTreeSummary');
  if (summary) {
    summary.textContent = totalCalls > 0 ? `共 ${rounds.length} 轮 · ${totalCalls} 节点` : '暂无流程记录';
  }

  const body = $('workTreeBody');
  if (!body) return;
  body.innerHTML = '';

  const wtMetrics = getWorkTreeLayoutMetrics(body);
  state._wtLayoutKey = `${wtMetrics.mode}:${wtMetrics.maxCols}`;
  ensureWorkTreeResizeObserver();

  if (rounds.length === 0) {
    body.innerHTML =
      '<div class="wt-empty">当前会话尚无 Agent 流程记录。<br/>发送任务后，将在此生成包含「输入 → 规划 → 并行分支 → 验收 → 结束」的竖向流程图。</div>';
    return;
  }

  const flowCanvas = document.createElement('div');
  flowCanvas.className = `fc-canvas is-wt-${wtMetrics.mode}`;
  flowCanvas.style.setProperty('--wt-single-max', wtMetrics.singleMaxWidth);

  const parentId = getSessionParentId(state.activeSession);
  const startLabel = parentId ? '分支流程起点' : '开始 · 会话流程';
  const parentTitle =
    state.activeSession?.branchMeta?.parentTitle ||
    state.activeSession?.sharedContext?.branch?.parentTitle ||
    '';

  let html = `
    <div class="fc-terminal-row">
      <div class="fc-terminal is-start" title="${escapeHtml(parentTitle ? `分支自：${parentTitle}` : '流程起点')}">
        <span class="fc-term-dot"></span>
        <span>${escapeHtml(startLabel)}</span>
      </div>
    </div>
  `;

  let prevVisualCols = 1;
  rounds.forEach((r, rIdx) => {
    const entryEdgeLabel = r.entryBadge || (rIdx > 0 ? '下一轮' : '');
    html += renderConnectorHtml(prevVisualCols, 1, entryEdgeLabel);
    html += `
      <div class="wt-layer">
        <button type="button" class="fc-input-node" data-fc-user-msg="${escapeHtml(r.userMsgId)}" data-fc-turn="${r.turnNum}" title="点击定位到第 ${r.turnNum} 轮用户输入：${escapeHtml(r.prompt)}">
          <span class="fc-port fc-port-top" aria-hidden="true"></span>
          <div class="fc-input-head">
            <span class="wt-round-idx">#${r.turnNum}</span>
            <span class="fc-io-tag">用户输入</span>
            <span class="wt-round-count">${r.nodes.length} 节点</span>
          </div>
          <div class="fc-input-prompt">${escapeHtml(r.prompt)}</div>
          <span class="fc-port fc-port-bottom" aria-hidden="true"></span>
        </button>
      </div>
    `;

    prevVisualCols = 1;
    r.layers.forEach((layer) => {
      const isParallel = layer.length > 1;
      const visualCols = isParallel ? Math.min(layer.length, wtMetrics.maxCols) : 1;
      const edgeLabel = isParallel ? `并行 ×${layer.length}` : prevVisualCols > 1 ? '汇合' : '';
      html += renderConnectorHtml(prevVisualCols, visualCols, edgeLabel);
      const nodesHtml = layer
        .map((n) => {
          const agentShort = AGENT_META[n.pluginId]?.short || n.pluginId;
          const roleInfo = getWorkTreeRoleInfo(n.roleStage, n.stageLabel);
          const stageAccentCls =
            n.status === 'stalled'
              ? 'accent-stalled'
              : n.status === 'error'
              ? 'accent-error'
              : n.status === 'running'
              ? 'accent-running'
              : n.roleStage === 'master_plan'
              ? 'accent-master'
              : n.roleStage === 'reviewer_verify' || n.roleStage === 'orchestration_summary'
              ? 'accent-reviewer'
              : 'accent-worker';
          const stateCls =
            n.status === 'running'
              ? 'is-running'
              : n.status === 'stalled'
                ? 'is-stalled'
                : n.status === 'error'
                  ? 'is-error'
                  : '';
          const statusHtml =
            n.status === 'running'
              ? `<span class="wt-status-pill is-running"><span class="wt-status-dot"></span>${n.progressPct || 0}%</span>`
              : n.status === 'stalled'
              ? '<span class="wt-status-pill is-stalled">⚠ 无进展</span>'
              : n.status === 'error'
              ? '<span class="wt-status-pill is-error">✕ 异常</span>'
              : '<span class="wt-status-pill is-done">✓ 完成</span>';
          const clockSvg = '<svg class="wt-node-dur-ico" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>';
          let durHtml = '';
          if (n.isLive) {
            const liveStart = Number(n.startedAt || state.liveTask?.stageStartedAt || state.liveTask?.startedAt || state.streamStartedAt || Date.now());
            const liveDurText = formatWorkTreeDuration(Math.max(0, Date.now() - liveStart), true);
            durHtml = `<span class="wt-node-duration is-live" title="已进行时长">${clockSvg}<span data-wt-started-at="${liveStart}">${escapeHtml(liveDurText)}</span></span>`;
          } else if (n.latencyMs > 0) {
            const doneDurText = formatWorkTreeDuration(n.latencyMs, false);
            if (doneDurText) {
              durHtml = `<span class="wt-node-duration" title="执行耗时">${clockSvg}<span>${escapeHtml(doneDurText)}</span></span>`;
            }
          }
          const filesHtml = n.touchedCount > 0 ? `<span class="wt-node-files">+${n.touchedCount} 文件</span>` : '';
          const statsHtml = durHtml || filesHtml ? `<span class="wt-node-stats">${durHtml}${filesHtml}</span>` : '';
          const metaRow =
            n.model || statsHtml
              ? `<div class="wt-node-meta"><span class="wt-node-model">${escapeHtml(n.model || '')}</span>${statsHtml}</div>`
              : '';
          const nodeTitle = `${agentShort}${n.stageLabel ? ` · ${n.stageLabel}` : ''}${n.model ? ` (${n.model})` : ''}`;

          return `
            <button type="button" class="wt-node fc-node ${stageAccentCls} ${stateCls}" data-wt-msg="${escapeHtml(n.msgId)}" data-wt-live="${n.isLive ? '1' : '0'}" title="点击定位：${escapeHtml(nodeTitle)}">
              <span class="fc-port fc-port-top" aria-hidden="true"></span>
              <div class="wt-node-top">
                ${getAgentIconSvg(n.pluginId)}
                <span class="wt-node-name">${escapeHtml(agentShort)}</span>
                <span class="wt-role-tag ${roleInfo.cls}">${escapeHtml(roleInfo.text)}</span>
                ${statusHtml}
              </div>
              ${metaRow}
              <span class="fc-port fc-port-bottom" aria-hidden="true"></span>
            </button>
          `;
        })
        .join('');

      if (isParallel) {
        const doneCnt = layer.filter((n) => n.status === 'done').length;
        const runCnt = layer.filter((n) => n.status === 'running' || n.status === 'stalled').length;
        const errCnt = layer.filter((n) => n.status === 'error').length;
        const statParts = [];
        if (runCnt > 0) statParts.push(`进行中 ${runCnt}`);
        if (doneCnt > 0) statParts.push(`已完成 ${doneCnt}/${layer.length}`);
        if (errCnt > 0) statParts.push(`异常 ${errCnt}`);
        html += `
          <div class="wt-parallel-group" data-cols="${visualCols}">
            <div class="wt-parallel-head">
              <span class="wt-parallel-badge">并行分支 ×${layer.length}</span>
              <span class="wt-parallel-stat">${escapeHtml(statParts.join(' · ') || `${layer.length} 路`)}</span>
            </div>
            <div class="wt-layer is-parallel" style="grid-template-columns: repeat(${visualCols}, minmax(0, 1fr));">${nodesHtml}</div>
          </div>
        `;
      } else {
        html += `<div class="wt-layer">${nodesHtml}</div>`;
      }
      prevVisualCols = visualCols;
    });
  });

  html += renderConnectorHtml(prevVisualCols, 1);
  if (state.liveTask) {
    const totalLiveStart = Number(state.liveTask?.startedAt || state.streamStartedAt || Date.now());
    const totalLiveText = formatWorkTreeDuration(Math.max(0, Date.now() - totalLiveStart), true);
    html += `
      <div class="fc-terminal-row">
        <div class="fc-terminal is-running">
          <span class="wt-status-dot"></span>
          <span>流程运行中</span>
          <span class="wt-term-elapsed" data-wt-started-at="${totalLiveStart}">${escapeHtml(totalLiveText)}</span>
        </div>
      </div>
    `;
  } else {
    html += `
      <div class="fc-terminal-row">
        <div class="fc-terminal is-end">
          <span class="fc-term-square"></span>
          <span>结束 · 共 ${totalCalls} 次调用</span>
        </div>
      </div>
    `;
  }

  flowCanvas.innerHTML = html;
  flowCanvas.querySelectorAll('.wt-node').forEach((btn) => {
    btn.onclick = () => {
      jumpToMessageById(btn.dataset.wtMsg || '', btn.dataset.wtLive === '1');
    };
  });
  flowCanvas.querySelectorAll('.fc-input-node').forEach((btn) => {
    btn.onclick = () => {
      const msgId = btn.dataset.fcUserMsg;
      if (msgId) jumpToMessageById(msgId, false);
      else jumpToChatTurn(Number(btn.dataset.fcTurn || 1));
    };
  });
  body.appendChild(flowCanvas);
}

// --- Right Sidebar: Changes / Output Files & Preview ---
function getSessionOutputFiles() {
  const files = (state.activeSession?.sharedContext?.touchedFiles || []).filter(
    (f) => !/(?:^|\/)pc-ide\/data\/dsh_platform\.sqlite(?:-(?:wal|shm|journal))?$/i.test(String(f?.path || ''))
  );
  return [...files].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function upsertLiveOutputFile({ path, action, pluginId, summary = '' }) {
  if (!path || !state.activeSession) return;
  if (!state.activeSession.sharedContext) {
    state.activeSession.sharedContext = {};
  }
  if (!Array.isArray(state.activeSession.sharedContext.touchedFiles)) {
    state.activeSession.sharedContext.touchedFiles = [];
  }
  const list = state.activeSession.sharedContext.touchedFiles;
  const idx = list.findIndex((item) => item.path === path);
  const entry = {
    path,
    action: action || 'modified',
    pluginId: pluginId || state.activeSession.activePluginId || 'dsh',
    summary: summary || list[idx]?.summary || '',
    updatedAt: Date.now()
  };
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...entry };
  } else {
    list.push(entry);
  }
  renderOutputFilesPanel({ autoSelectPath: path });
}

function renderOutputFilesPanel({ autoSelectPath = null } = {}) {
  const allFiles = getSessionOutputFiles();
  $('outputFilesCount').textContent = String(allFiles.length);
  const quickCount = $('quickOutputFilesCount');
  if (quickCount) quickCount.textContent = String(allFiles.length);

  document.querySelectorAll('.of-filter-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ofFilter === state.outputFilter);
  });

  const filtered =
    state.outputFilter === 'all'
      ? allFiles
      : allFiles.filter((f) => f.pluginId === state.outputFilter);

  if (autoSelectPath && allFiles.some((f) => f.path === autoSelectPath)) {
    if (state.outputFilter !== 'all' && !filtered.some((f) => f.path === autoSelectPath)) {
      state.outputFilter = 'all';
      document.querySelectorAll('.of-filter-chip').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.ofFilter === 'all');
      });
    }
    state.selectedOutputFile = autoSelectPath;
  }

  const visibleFiles =
    state.outputFilter === 'all'
      ? allFiles
      : allFiles.filter((f) => f.pluginId === state.outputFilter);

  if (!state.selectedOutputFile || !visibleFiles.some((f) => f.path === state.selectedOutputFile)) {
    state.selectedOutputFile = visibleFiles[0]?.path || null;
  }

  const box = $('outputFilesList');
  box.innerHTML = '';

  if (visibleFiles.length === 0) {
    const emptyMsg =
      allFiles.length === 0
        ? '当前会话暂无变更文件<br/>下发编码任务后，新增或修改的文件会自动汇总到此处。'
        : `当前筛选（${escapeHtml(AGENT_META[state.outputFilter]?.short || state.outputFilter)}）下暂无变更文件`;
    box.innerHTML = `<div class="of-empty">${emptyMsg}</div>`;
    loadOutputFilePreview(null);
    return;
  }

  for (const f of visibleFiles) {
    const parts = f.path.split('/');
    const fileName = parts.pop() || f.path;
    const dirName = parts.join('/');
    const meta = AGENT_META[f.pluginId] || { short: f.pluginId || 'IDE', dot: 'dot-dsh' };
    const isCreated = f.action === 'created';
    const timeStr = f.updatedAt ? new Date(f.updatedAt).toLocaleTimeString() : '--';

    const card = document.createElement('div');
    card.className = `of-item ${f.path === state.selectedOutputFile ? 'active' : ''}`;
    card.innerHTML = `
      <div class="of-item-top">
        <div class="of-file-title" title="${escapeHtml(f.path)}">
          ${extBadge(fileName)}
          <span class="of-file-name">${escapeHtml(fileName)}</span>
          ${dirName ? `<span class="of-file-dir">${escapeHtml(dirName)}</span>` : ''}
        </div>
        <span class="${isCreated ? 'of-badge-created' : 'of-badge-modified'}">${isCreated ? '新增' : '修改'}</span>
      </div>
      <div class="of-item-meta">
        <span class="row-gap-xs">${renderAgentIcon(f.pluginId, 'xs')}<span>${escapeHtml(meta.short)}</span></span>
        <span class="muted">${escapeHtml(timeStr)}</span>
      </div>
      ${f.summary ? `<div class="of-item-summary" title="${escapeHtml(f.summary)}">${escapeHtml(f.summary)}</div>` : ''}
      <div class="of-item-actions">
        <button class="of-action-btn" data-of-open="code">打开源码</button>
        <button class="of-action-btn" data-of-open="diff">查看 Diff</button>
      </div>
    `;

    card.onclick = () => {
      state.selectedOutputFile = f.path;
      box.querySelectorAll('.of-item').forEach((el) => el.classList.remove('active'));
      card.classList.add('active');
      loadOutputFilePreview(f.path);
    };

    card.querySelectorAll('[data-of-open]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        state.selectedOutputFile = f.path;
        openFileTab(f.path, btn.dataset.ofOpen === 'diff');
      };
    });

    box.appendChild(card);
  }

  loadOutputFilePreview(state.selectedOutputFile);
}

async function loadOutputFilePreview(relPath) {
  const seq = ++state.outputPreviewReqSeq;
  $('btnOfPreviewCode').classList.toggle('active', state.outputPreviewMode === 'code');
  $('btnOfPreviewDiff').classList.toggle('active', state.outputPreviewMode === 'diff');

  if (!relPath) {
    $('ofPreviewPath').textContent = '未选择文件';
    $('ofPreviewPath').title = '';
    $('ofPreviewMeta').textContent = '点击上方变更文件以快速预览源码或 Diff';
    $('outputPreviewBody').innerHTML = '<div class="of-empty">选择上方任意变更文件即可在此预览源码或 Diff</div>';
    state.outputPreviewText = '';
    return;
  }

  const entry = getSessionOutputFiles().find((f) => f.path === relPath);
  const agentLabel = AGENT_META[entry?.pluginId]?.short || entry?.pluginId || 'IDE';
  const actionLabel = entry?.action === 'created' ? '新增' : '修改';

  $('ofPreviewPath').textContent = relPath;
  $('ofPreviewPath').title = relPath;
  $('ofPreviewMeta').textContent = `由 ${agentLabel} ${actionLabel} · 正在加载...`;
  $('outputPreviewBody').innerHTML = '<div class="small muted">加载预览中...</div>';

  try {
    if (state.outputPreviewMode === 'diff') {
      const diff = await rpc(ACTIONS.WORKSPACE_GET_DIFF, { path: relPath });
      if (seq !== state.outputPreviewReqSeq) return;
      if (diff.isBinary) {
        state.outputPreviewText = '';
        $('ofPreviewMeta').textContent = `由 ${agentLabel} ${actionLabel} · 二进制文件`;
        $('outputPreviewBody').innerHTML = `
          <div class="wsout-binary-card">
            <div><strong>${escapeHtml(relPath)}</strong></div>
            <div class="muted">${escapeHtml(diff.message || '二进制文件不支持文本 Diff 对比，避免出现乱码。')}</div>
            <div class="row-gap-xs">
              <button type="button" class="btn-primary-xs" id="btnOfBinReveal">${SVG_FOLDER_OPEN}<span>跳转所在文件夹</span></button>
            </div>
          </div>`;
        $('outputPreviewBody').querySelector('#btnOfBinReveal')?.addEventListener('click', () => revealFileInFolder(relPath));
        return;
      }
      const diffText = diff.unifiedDiff || '(无变更差异)';
      state.outputPreviewText = diffText;
      $('ofPreviewMeta').textContent = `由 ${agentLabel} ${actionLabel} · +${diff.added || 0} / -${diff.removed || 0}`;
      $('outputPreviewBody').innerHTML = diffText
        .split('\n')
        .map((ln) => {
          const cls =
            ln.startsWith('+++') || ln.startsWith('---')
              ? 'hdr'
              : ln.startsWith('+')
              ? 'add'
              : ln.startsWith('-')
              ? 'del'
              : '';
          return `<div class="diff-line ${cls}">${escapeHtml(ln)}</div>`;
        })
        .join('');
    } else {
      const file = await rpc(ACTIONS.WORKSPACE_READ_FILE, { path: relPath });
      if (seq !== state.outputPreviewReqSeq) return;
      if (file.isBinary) {
        state.outputPreviewText = '';
        $('ofPreviewMeta').textContent = `由 ${agentLabel} ${actionLabel} · 二进制文件 · ${formatBytesShort(file.size || 0)}`;
        $('outputPreviewBody').innerHTML = `
          <div class="wsout-binary-card">
            <div><strong>${escapeHtml(relPath)}</strong></div>
            <div class="muted">${escapeHtml(file.message || '该文件为二进制文件，不支持以源码文本查看。')}</div>
            <div class="row-gap-xs">
              <button type="button" class="btn-primary-xs" id="btnOfBinReveal">${SVG_FOLDER_OPEN}<span>跳转所在文件夹</span></button>
              <button type="button" class="tb-btn" id="btnOfBinExt">↗ 外部打开</button>
            </div>
          </div>`;
        $('outputPreviewBody').querySelector('#btnOfBinReveal')?.addEventListener('click', () => revealFileInFolder(relPath));
        $('outputPreviewBody').querySelector('#btnOfBinExt')?.addEventListener('click', () => openFileExternally(relPath));
        return;
      }
      const content = file.content ?? '';
      state.outputPreviewText = content;
      const lineCnt = content ? content.split('\n').length : 0;
      $('ofPreviewMeta').textContent = `由 ${agentLabel} ${actionLabel} · ${lineCnt} 行 · ${file.size ?? new Blob([content]).size} B`;
      $('outputPreviewBody').innerHTML = `<pre class="of-code-pre">${escapeHtml(content)}</pre>`;
    }
  } catch (err) {
    if (seq !== state.outputPreviewReqSeq) return;
    state.outputPreviewText = '';
    $('ofPreviewMeta').textContent = `预览加载失败 (${relPath})`;
    $('outputPreviewBody').innerHTML = `<div class="msg-alert">${escapeHtml(err.message)}</div>`;
  }
}

const WSOUT_TYPE_LABELS = {
  launcher: '启动脚本',
  word: 'Word',
  md: 'Markdown',
  html: 'HTML',
  pdf: 'PDF',
  txt: '文本',
  image: '图片',
  other: '源码'
};

function renderDocxBlocksHtml(blocks = []) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return '<div class="muted small">DOCX 文档内容为空或仅包含非文本元素</div>';
  }
  return blocks
    .map((blk) => {
      if (blk.type === 'heading') {
        const lvl = Math.min(4, Math.max(1, Number(blk.level) || 2));
        return `<h${lvl}>${escapeHtml(blk.text || '')}</h${lvl}>`;
      }
      if (blk.type === 'table' && Array.isArray(blk.rows)) {
        const rowsHtml = blk.rows
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${escapeHtml(cell || '').replace(/\n/g, '<br/>')}</td>`).join('')}</tr>`
          )
          .join('');
        return `<div class="wsout-doc-table-wrap"><table class="wsout-doc-table"><tbody>${rowsHtml}</tbody></table></div>`;
      }
      return `<p>${escapeHtml(blk.text || '').replace(/\n/g, '<br/>')}</p>`;
    })
    .join('');
}

function renderWorkspaceOutputFiles({ autoSelectPath = null } = {}) {
  const listEl = $('wsOutList');
  const treeEl = $('fileTree');
  if (!listEl) return;

  const isTreeMode = state.wsOutFilter === 'tree';
  listEl.classList.toggle('hidden', isTreeMode);
  treeEl?.classList.toggle('hidden', !isTreeMode);

  $('wsOutFilters')?.querySelectorAll('[data-wsout-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wsoutFilter === state.wsOutFilter);
  });
  if (isTreeMode) return;

  const allEntries = Array.isArray(state.workspaceFileEntries) ? state.workspaceFileEntries : [];
  const q = String(state.wsOutQuery || '').trim().toLowerCase();
  const filtered = allEntries
    .filter((item) => {
      const cat = classifyOutputFile(item);
      if (state.wsOutFilter === 'docs' && cat === 'other') return false;
      if (['word', 'md', 'html', 'pdf', 'txt'].includes(state.wsOutFilter) && cat !== state.wsOutFilter) return false;
      if (q && !item.path.toLowerCase().includes(q) && !item.name.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => {
      const rank = (entry) => {
        const c = classifyOutputFile(entry);
        if (c === 'launcher') return 0;
        if (c === 'html' && /^index\.html?$/i.test(entry.path)) return 1;
        if (c === 'html') return 2;
        if (c === 'md' || c === 'word' || c === 'pdf') return 3;
        return 4;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return (b.mtimeMs || 0) - (a.mtimeMs || 0);
    });

  if (autoSelectPath && allEntries.some((x) => x.path === autoSelectPath)) {
    state.wsOutSelectedPath = autoSelectPath;
  } else if (!state.wsOutSelectedPath || !filtered.some((x) => x.path === state.wsOutSelectedPath)) {
    state.wsOutSelectedPath = filtered[0]?.path || null;
  }

  listEl.innerHTML = '';
  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="of-empty">${
      allEntries.length === 0
        ? '当前工作区暂无文件<br/>Agent 输出文档或代码后会自动出现在此处。'
        : '当前筛选条件下未匹配到文件，可切换上方分类标签或清空搜索词。'
    }</div>`;
    loadWorkspaceOutputPreview(null);
    return;
  }

  for (const item of filtered) {
    const cat = classifyOutputFile(item);
    const card = document.createElement('div');
    card.className = `wsout-card ${item.path === state.wsOutSelectedPath ? 'active' : ''}`;
    const timeStr = item.mtimeMs ? new Date(item.mtimeMs).toLocaleTimeString() : '--';
    const openBtnLabel = cat === 'launcher' ? '▶ 一键启动' : cat === 'html' ? '🌐 浏览器打开' : '↗ 系统打开';
    card.innerHTML = `
      <div class="wsout-card-top">
        <div class="wsout-card-title" title="${escapeHtml(item.path)}">
          ${extBadge(item.name)}
          <span class="wsout-card-name">${escapeHtml(item.name)}</span>
        </div>
        <span class="wsout-type-pill">${escapeHtml(WSOUT_TYPE_LABELS[cat] || '文件')}</span>
      </div>
      <div class="wsout-card-meta">
        <span class="wsout-card-dir" title="${escapeHtml(item.dir || '工作区根目录')}"><span class="inline-folder-icon">${SVG_FOLDER}</span><span>${escapeHtml(item.dir || '根目录')}</span></span>
        <span>${escapeHtml(formatBytesShort(item.size))} · ${escapeHtml(timeStr)}</span>
      </div>
      <div class="wsout-card-actions">
        <button type="button" class="of-action-btn" data-wsout-reveal="${escapeHtml(item.path)}" title="打开文件所在文件夹并选中该文件">${SVG_FOLDER_OPEN}<span>跳转文件夹</span></button>
        <button type="button" class="of-action-btn ${cat === 'launcher' || cat === 'html' ? 'is-launch' : ''}" data-wsout-ext="${escapeHtml(item.path)}" title="直接运行或使用系统默认软件打开">${openBtnLabel}</button>
      </div>
    `;
    card.onclick = () => {
      state.wsOutSelectedPath = item.path;
      listEl.querySelectorAll('.wsout-card').forEach((el) => el.classList.remove('active'));
      card.classList.add('active');
      loadWorkspaceOutputPreview(item.path);
    };
    card.ondblclick = async (e) => {
      if (e.target.closest('button')) return;
      e.stopPropagation();
      state.wsOutSelectedPath = item.path;
      listEl.querySelectorAll('.wsout-card').forEach((el) => el.classList.remove('active'));
      card.classList.add('active');
      if (state.wsOutPreviewInfo?.path === item.path) {
        openWorkspacePreviewStandalone(state.wsOutPreviewInfo);
        return;
      }
      const winName = buildStandaloneWindowName(item.path);
      const preWin = window.open('', winName, getStandalonePopupFeatures());
      if (preWin) {
        try {
          preWin.document.open();
          preWin.document.write('<!doctype html><html><body style="background:#0f1116;color:#9ca3af;font-family:sans-serif;padding:24px;">正在加载独立预览窗口...</body></html>');
          preWin.document.close();
        } catch {}
      }
      try {
        const info = await rpc(ACTIONS.WORKSPACE_PREVIEW_FILE || 'workspace.previewFile', { path: item.path }, 15000);
        state.wsOutPreviewInfo = info;
        openWorkspacePreviewStandalone(info, preWin);
      } catch (err) {
        if (preWin) {
          try { preWin.close(); } catch {}
        }
        toast('打开独立窗口失败', err?.message || '无法加载文件预览', 'warn');
      }
    };
    card.querySelector('[data-wsout-reveal]').onclick = (e) => {
      e.stopPropagation();
      revealFileInFolder(item.path);
    };
    card.querySelector('[data-wsout-ext]').onclick = (e) => {
      e.stopPropagation();
      openFileExternally(item.path);
    };
    listEl.appendChild(card);
  }

  loadWorkspaceOutputPreview(state.wsOutSelectedPath);
}

function buildStandaloneWindowName(filePath = '') {
  const clean = String(filePath || 'preview').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40) || 'file';
  return `dsh_preview_${clean}`;
}

function getStandalonePopupFeatures() {
  const width = Math.min(1200, Math.max(820, Math.round((window.screen?.availWidth || 1440) * 0.78)));
  const height = Math.min(860, Math.max(620, Math.round((window.screen?.availHeight || 900) * 0.82)));
  const left = Math.max(0, Math.round(((window.screen?.availWidth || 1440) - width) / 2));
  const top = Math.max(0, Math.round(((window.screen?.availHeight || 900) - height) / 2));
  return `popup=yes,width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`;
}

function appendCacheBustParam(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  return `${s}${s.includes('?') ? '&' : '?'}t=${Date.now()}`;
}

function buildStandalonePreviewDocumentHtml(info, mode = state.wsOutPreviewMode) {
  const theme = document.documentElement?.dataset?.theme === 'light' ? 'light' : 'dark';
  const title = escapeHtml(info?.name || info?.path || '文件预览');
  const subtitle = escapeHtml([info?.path || '', info?.size ? formatBytesShort(info.size) : ''].filter(Boolean).join(' · '));
  const isLight = theme === 'light';
  const bg = isLight ? '#f4f2ed' : '#0f1116';
  const panelBg = isLight ? '#ebe8e1' : '#161922';
  const border = isLight ? '#d8d3c8' : '#262b38';
  const text = isLight ? '#1f2328' : '#e6edf3';
  const muted = isLight ? '#57606a' : '#8b949e';

  let bodyInner = '';
  let extraScript = '';
  if (info?.kind === 'image') {
    const imgUrl = escapeHtml(appendCacheBustParam(info.rawUrl || ''));
    bodyInner = `
      <div class="img-stage">
        <img id="standaloneImg" src="${imgUrl}" alt="${title}" class="fit-mode" />
      </div>`;
    extraScript = `
      const img = document.getElementById('standaloneImg');
      const zoomBtn = document.getElementById('btnToggleZoom');
      function toggleZoom() {
        const isActual = img.classList.toggle('actual-mode');
        img.classList.toggle('fit-mode', !isActual);
        if (zoomBtn) zoomBtn.textContent = isActual ? '适应窗口' : '100% 原始尺寸';
      }
      img?.addEventListener('click', toggleZoom);
      zoomBtn?.addEventListener('click', toggleZoom);
    `;
  } else if (info?.kind === 'markdown' && mode !== 'source') {
    bodyInner = `<div class="doc-wrap md-body">${renderMarkdownLite(info.content || '')}</div>`;
  } else if (info?.kind === 'docx' && mode !== 'source') {
    bodyInner = `<div class="doc-wrap md-body">${renderDocxBlocksHtml(info.blocks || [])}</div>`;
  } else {
    bodyInner = `<pre class="code-wrap">${escapeHtml(info?.content || '')}</pre>`;
  }

  const zoomControl = info?.kind === 'image'
    ? '<button type="button" class="tb-btn" id="btnToggleZoom">100% 原始尺寸</button>'
    : '';
  const openRawLink = info?.rawUrl
    ? `<a class="tb-btn" href="${escapeHtml(appendCacheBustParam(info.rawUrl))}" target="_blank" rel="noopener noreferrer">新标签打开 ↗</a>`
    : '';

  return `<!doctype html>
<html lang="zh-CN" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title} - 独立预览</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; background: ${bg}; color: ${text}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    .shell { display: flex; flex-direction: column; height: 100%; }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; background: ${panelBg}; border-bottom: 1px solid ${border}; flex-shrink: 0; }
    .title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .title { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sub { font-size: 11.5px; color: ${muted}; font-family: Consolas, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
    .tb-btn { display: inline-flex; align-items: center; padding: 5px 10px; border-radius: 7px; border: 1px solid ${border}; background: transparent; color: ${text}; font-size: 12px; text-decoration: none; cursor: pointer; }
    .tb-btn:hover { background: rgba(128,128,128,0.14); }
    .content { flex: 1; min-height: 0; overflow: auto; }
    .img-stage { min-height: 100%; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .img-stage img.fit-mode { max-width: 100%; max-height: calc(100vh - 96px); object-fit: contain; border-radius: 8px; cursor: zoom-in; box-shadow: 0 8px 32px rgba(0,0,0,0.28); }
    .img-stage img.actual-mode { max-width: none; max-height: none; cursor: zoom-out; }
    .doc-wrap { max-width: 920px; margin: 20px auto; padding: 22px 26px; background: ${panelBg}; border: 1px solid ${border}; border-radius: 12px; line-height: 1.7; font-size: 14px; }
    .doc-wrap h1 { font-size: 20px; margin: 12px 0 8px; }
    .doc-wrap h2 { font-size: 17px; margin: 12px 0 6px; }
    .doc-wrap h3 { font-size: 15px; margin: 10px 0 5px; }
    .doc-wrap pre, .doc-wrap code { font-family: Consolas, monospace; font-size: 12.5px; }
    .doc-wrap .md-pre { padding: 10px 12px; border-radius: 8px; background: ${bg}; border: 1px solid ${border}; overflow: auto; }
    .doc-wrap .md-quote { margin: 8px 0; padding: 6px 12px; border-left: 3px solid ${border}; color: ${muted}; }
    .code-wrap { margin: 0; padding: 18px 20px; font-family: Consolas, "Cascadia Code", monospace; font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <div class="shell">
    <div class="topbar">
      <div class="title-wrap">
        <div class="title">${title}</div>
        <div class="sub">${subtitle}</div>
      </div>
      <div class="actions">
        ${zoomControl}
        ${openRawLink}
      </div>
    </div>
    <div class="content">${bodyInner}</div>
  </div>
  ${extraScript ? `<script>${extraScript}<\/script>` : ''}
</body>
</html>`;
}

function openWorkspacePreviewStandalone(infoOverride = null, preOpenedWin = null) {
  const info = infoOverride || state.wsOutPreviewInfo;
  if (!info) {
    if (preOpenedWin) {
      try { preOpenedWin.close(); } catch {}
    }
    return false;
  }

  const winName = buildStandaloneWindowName(info.path || info.name);
  const features = getStandalonePopupFeatures();
  const isUrlDirect =
    (info.kind === 'html' && state.wsOutPreviewMode !== 'source') ||
    info.kind === 'pdf';

  if (isUrlDirect) {
    const rawTarget = info.kind === 'html' ? (info.siteUrl || info.rawUrl || '') : (info.rawUrl || '');
    const targetUrl = appendCacheBustParam(rawTarget);
    if (!targetUrl) {
      if (preOpenedWin) {
        try { preOpenedWin.close(); } catch {}
      }
      return false;
    }
    const win = preOpenedWin || window.open(targetUrl, winName, features);
    if (preOpenedWin) {
      try { preOpenedWin.location.href = targetUrl; } catch {}
    }
    if (!win) {
      openUrlInPreferredViewer(targetUrl);
      return false;
    }
    try { win.focus(); } catch {}
    return true;
  }

  if (['docx', 'markdown', 'html', 'word_text', 'text', 'image'].includes(info.kind)) {
    const htmlDoc = buildStandalonePreviewDocumentHtml(info, state.wsOutPreviewMode);
    const win = preOpenedWin || window.open('', winName, features);
    if (!win) {
      if (info.kind === 'image' && info.rawUrl) {
        openImageLightbox(appendCacheBustParam(info.rawUrl), info.name || info.path || '图片预览');
      } else {
        toast('独立窗口被浏览器拦截', '请允许当前站点弹出窗口后重试', 'warn');
      }
      return false;
    }
    win.document.open();
    win.document.write(htmlDoc);
    win.document.close();
    try { win.focus(); } catch {}
    return true;
  }

  if (preOpenedWin) {
    try { preOpenedWin.close(); } catch {}
  }
  if (info.path) openFileExternally(info.path);
  return false;
}

async function loadWorkspaceOutputPreview(relPath) {
  const seq = ++state.wsOutPreviewReqSeq;
  $('btnWsOutModeRender')?.classList.toggle('active', state.wsOutPreviewMode === 'render');
  $('btnWsOutModeSource')?.classList.toggle('active', state.wsOutPreviewMode === 'source');

  const bodyEl = $('wsOutPreviewBody');
  const titleEl = $('wsOutPreviewTitle');
  const metaEl = $('wsOutPreviewMeta');
  if (!bodyEl || !titleEl || !metaEl) return;

  if (!relPath) {
    state.wsOutPreviewInfo = null;
    titleEl.textContent = '未选择文件';
    titleEl.title = '';
    metaEl.textContent = '支持 Word (.docx) / Markdown / HTML / PDF / TXT / 图片及源码直接预览';
    bodyEl.innerHTML = '<div class="of-empty">点击上方任意文件即可在此输出预览，或点击「跳转文件夹」定位磁盘目录。</div>';
    return;
  }

  titleEl.textContent = relPath;
  titleEl.title = relPath;
  metaEl.textContent = '正在加载文件预览...';
  bodyEl.innerHTML = '<div class="small muted">正在解析文件内容...</div>';

  try {
    const info = await rpc(ACTIONS.WORKSPACE_PREVIEW_FILE || 'workspace.previewFile', { path: relPath }, 15000);
    if (seq !== state.wsOutPreviewReqSeq) return;
    state.wsOutPreviewInfo = info;

    const dirLabel = info.relDir ? `目录 ${info.relDir}` : '工作区根目录';
    const timeLabel = info.mtimeMs ? new Date(info.mtimeMs).toLocaleString() : '';
    const truncNote = info.truncated ? ' · 仅预览前 512 KB' : '';
    metaEl.textContent = `${dirLabel} · ${formatBytesShort(info.size)}${timeLabel ? ` · ${timeLabel}` : ''}${truncNote}`;
    titleEl.title = info.dirPath ? `${relPath} (${info.dirPath})` : relPath;

    const showSourceSwitch = ['docx', 'markdown', 'html', 'word_text'].includes(info.kind);
    $('wsOutModeGroup')?.classList.toggle('hidden', !showSourceSwitch);

    if (info.kind === 'pdf') {
      bodyEl.innerHTML = `<iframe class="wsout-iframe wsout-pdf-frame" src="${escapeHtml(info.rawUrl)}&t=${Date.now()}" title="${escapeHtml(info.name)}"></iframe>`;
      return;
    }

    if (info.kind === 'image') {
      bodyEl.innerHTML = `<div class="wsout-image-wrap"><img class="wsout-preview-img" src="${escapeHtml(info.rawUrl)}&t=${Date.now()}" alt="${escapeHtml(info.name)}" /></div>`;
      return;
    }

    if (info.kind === 'html') {
      if (state.wsOutPreviewMode === 'source') {
        bodyEl.innerHTML = `<pre class="of-code-pre">${escapeHtml(info.content || '')}</pre>`;
      } else {
        const previewSrc = info.siteUrl || info.rawUrl || '';
        const sep = previewSrc.includes('?') ? '&' : '?';
        bodyEl.innerHTML = `<iframe class="wsout-iframe" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals" src="${escapeHtml(previewSrc)}${sep}t=${Date.now()}" title="${escapeHtml(info.name)}"></iframe>`;
        const frame = bodyEl.querySelector('iframe');
        if (frame) {
          frame.addEventListener('load', () => {
            try {
              const doc = frame.contentDocument;
              if (doc && !doc.__dshDblClickBound) {
                doc.__dshDblClickBound = true;
                doc.addEventListener('dblclick', () => openWorkspacePreviewStandalone(info));
              }
            } catch {}
          });
        }
      }
      return;
    }

    if (info.kind === 'markdown') {
      if (state.wsOutPreviewMode === 'source') {
        bodyEl.innerHTML = `<pre class="of-code-pre">${escapeHtml(info.content || '')}</pre>`;
      } else {
        bodyEl.innerHTML = `<div class="wsout-doc-sheet">${renderMarkdownLite(info.content || '')}</div>`;
      }
      return;
    }

    if (info.kind === 'docx') {
      if (state.wsOutPreviewMode === 'source') {
        bodyEl.innerHTML = `<pre class="of-code-pre">${escapeHtml(info.content || '')}</pre>`;
      } else {
        bodyEl.innerHTML = `<div class="wsout-doc-sheet">${renderDocxBlocksHtml(info.blocks || [])}</div>`;
      }
      return;
    }

    if (info.kind === 'word_text' || info.kind === 'text') {
      bodyEl.innerHTML = `<pre class="of-code-pre">${escapeHtml(info.content || '')}</pre>`;
      return;
    }

    bodyEl.innerHTML = `
      <div class="wsout-binary-card">
        <div><strong>${escapeHtml(info.name || relPath)}</strong></div>
        <div class="muted">${escapeHtml(info.message || '该文件为二进制格式，建议使用系统默认程序打开或在文件夹中查看。')}</div>
        <div class="row-gap-xs">
          <button type="button" class="btn-primary-xs" id="btnWsOutInlineReveal">${SVG_FOLDER_OPEN}<span>跳转所在文件夹</span></button>
          <button type="button" class="tb-btn" id="btnWsOutInlineExt">↗ 系统默认程序打开</button>
        </div>
      </div>`;
    bodyEl.querySelector('#btnWsOutInlineReveal')?.addEventListener('click', () => revealFileInFolder(relPath));
    bodyEl.querySelector('#btnWsOutInlineExt')?.addEventListener('click', () => openFileExternally(relPath));
  } catch (err) {
    if (seq !== state.wsOutPreviewReqSeq) return;
    state.wsOutPreviewInfo = null;
    metaEl.textContent = `预览失败 (${relPath})`;
    bodyEl.innerHTML = `<div class="msg-alert">${escapeHtml(err?.message || '无法加载文件预览')}</div>`;
  }
}

// --- Plugins ---
function syncPluginSectionCollapse() {
  if (!state.collapsedPluginSections) {
    state.collapsedPluginSections = { cli: false, app: null };
  }
  const zone = state.pluginZoneFilter || 'all';
  const hasSearch = Boolean(String(state.pluginSearchQuery || '').trim());
  const appCount = Array.isArray(state.appPlugins) ? state.appPlugins.length : 0;

  const cliCollapsed = !hasSearch && zone === 'all' && state.collapsedPluginSections.cli === true;
  const appPref = state.collapsedPluginSections.app;
  const appCollapsed =
    !hasSearch &&
    zone === 'all' &&
    (appPref === null || appPref === undefined ? appCount === 0 : appPref === true);

  const cliSec = $('cliPluginsSection');
  const appSec = $('appPluginsSection');
  if (cliSec) cliSec.classList.toggle('is-collapsed', cliCollapsed);
  if (appSec) appSec.classList.toggle('is-collapsed', appCollapsed);

  const cliToggle = document.querySelector('[data-toggle-plugin-section="cli"]');
  const appToggle = document.querySelector('[data-toggle-plugin-section="app"]');
  if (cliToggle) cliToggle.setAttribute('aria-expanded', cliCollapsed ? 'false' : 'true');
  if (appToggle) appToggle.setAttribute('aria-expanded', appCollapsed ? 'false' : 'true');

  $('btnRepairAllAppPlugins')?.classList.toggle('hidden', appCount === 0);
}

function applyPluginZoneVisibility() {
  const zone = state.pluginZoneFilter || 'all';
  document.querySelectorAll('#pluginsZoneTabs [data-plugin-zone]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.pluginZone === zone);
  });
  const appSec = $('appPluginsSection');
  const cliSec = $('cliPluginsSection');
  const divider = $('pluginsZoneDivider');
  if (appSec) appSec.classList.toggle('hidden', zone === 'cli');
  if (cliSec) cliSec.classList.toggle('hidden', zone === 'app');
  if (divider) divider.classList.toggle('hidden', zone !== 'all');
  syncPluginSectionCollapse();
}

function matchesPluginSearch(fields = []) {
  const q = String(state.pluginSearchQuery || '').trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => String(f || '').toLowerCase().includes(q));
}

const MANAGED_CLI_IDS = new Set(['dsh', 'codex', 'zcode']);

function updateCliInstallProgressDom(pid) {
  const cleanPid = String(pid || '').trim().toLowerCase();
  const task = state.cliInstalling?.[cleanPid];
  if (!cleanPid || !task) return false;
  const bar = [...document.querySelectorAll('[data-cli-progress-card]')].find(
    (el) => el.dataset.cliProgressCard === cleanPid
  );
  if (!bar) return false;
  const pct = Math.max(0, Math.min(100, Math.round(Number(task.progress) || 12)));
  const pctEl = bar.querySelector('[data-cli-pct]');
  if (pctEl) pctEl.textContent = `${pct}%`;
  const fillEl = bar.querySelector('[data-cli-fill]');
  if (fillEl) fillEl.style.width = `${Math.max(4, Math.min(100, pct))}%`;
  const msgEl = bar.querySelector('[data-cli-msg]');
  if (msgEl) {
    const msg = task.message || '正在下载并安装...';
    msgEl.textContent = msg;
    msgEl.title = msg;
  }
  return true;
}

async function installManagedAgentCli(pluginId) {
  const pid = String(pluginId || '').trim().toLowerCase();
  if (!pid) return null;
  if (state.cliInstalling?.[pid]) {
    toast('正在安装中', `${getAgentMeta(pid).short} CLI 正在后台安装，请稍候`, 'info');
    return null;
  }
  state.cliInstalling = {
    ...(state.cliInstalling || {}),
    [pid]: { message: '正在准备安装...', progress: 10 }
  };
  renderCliPluginsSection();
  const modalBtn = $('btnInstallAgentCli');
  if (state.authModalPluginId === pid && modalBtn) {
    modalBtn.disabled = true;
    modalBtn.textContent = '安装中...';
    setFetchStatusLine('codexCliStatusLine', `正在从 npm 安装 ${getAgentCliMeta(pid).cmd} CLI，请稍候...`, 'muted');
  }
  try {
    const res = await rpc(ACTIONS.AGENT_CLI_INSTALL || 'agent.cli.install', { pluginId: pid }, 240000);
    if (res?.probe) {
      state.cliProbeCache = { ...(state.cliProbeCache || {}), [pid]: res.probe };
    }
    const nextInst = { ...(state.cliInstalling || {}) };
    delete nextInst[pid];
    state.cliInstalling = nextInst;
    toast(`${getAgentMeta(pid).short} CLI 安装完成`, `v${res?.version || '-'} (${res?.resolvedPath || ''})`, 'info');
    await loadPlugins();
    if (state.authModalPluginId === pid && !$('modalAgentAuth')?.classList.contains('hidden')) {
      checkCodexCliStatus($('agentCodexCliPath')?.value?.trim() || '', pid);
    }
    return res;
  } catch (err) {
    const nextInst = { ...(state.cliInstalling || {}) };
    delete nextInst[pid];
    state.cliInstalling = nextInst;
    renderCliPluginsSection();
    if (state.authModalPluginId === pid && modalBtn) {
      modalBtn.disabled = false;
      modalBtn.textContent = '⬇ 重试安装 CLI';
      setFetchStatusLine('codexCliStatusLine', `✕ 安装失败：${err?.message || '请检查网络或 npm 配置'}`, 'err');
    }
    toast(`安装 ${getAgentMeta(pid).short} CLI 失败`, err?.message || '请稍后重试', 'security');
    return null;
  }
}

async function checkAllCliUpdates({ silent = false } = {}) {
  const res = await rpc(ACTIONS.AGENT_CLI_CHECK_UPDATES || 'agent.cli.checkUpdates', { forceRefresh: true }, 20000);
  if (res?.plugins) {
    state.cliProbeCache = { ...(state.cliProbeCache || {}), ...res.plugins };
  }
  renderCliPluginsSection();
  if (!silent) {
    const entries = Object.values(res?.plugins || {});
    const updates = entries.filter((x) => x?.updateAvailable);
    const installedCnt = entries.filter((x) => x?.available).length;
    if (updates.length > 0) {
      const names = updates.map((u) => `${getAgentMeta(u.pluginId).short}(v${u.currentVersion || '?'}→v${u.latestVersion})`).join('、');
      toast(`发现 ${updates.length} 个 CLI 新版本`, names, 'warn');
    } else {
      toast('CLI 版本检测完成', `已安装 ${installedCnt}/${entries.length} 个托管 CLI，均为最新版本`, 'info');
    }
  }
  return res;
}

function ensureInitialCliScan() {
  if (state.cliUpdateScanned) return state.cliScanPromise || Promise.resolve();
  state.cliUpdateScanned = true;
  state.cliScanPromise = rpc(ACTIONS.AGENT_CLI_SCAN_ALL, { checkUpdates: false }, 15000)
    .then((res) => {
      if (res?.plugins) state.cliProbeCache = { ...(state.cliProbeCache || {}), ...res.plugins };
      if (Array.isArray(res?.presets)) state.cliPresets = res.presets;
      renderCliPluginsSection();
      updateCombinedPluginBadge();
      renderOrchControls();
      // Non-blocking background update check so npm registry latency never blocks local CLI detection
      rpc(ACTIONS.AGENT_CLI_CHECK_UPDATES, { forceRefresh: false }, 18000)
        .then((updRes) => {
          if (updRes?.plugins) {
            state.cliProbeCache = { ...(state.cliProbeCache || {}), ...updRes.plugins };
            renderCliPluginsSection();
            updateCombinedPluginBadge();
            renderOrchControls();
          }
        })
        .catch(() => {});
      return res;
    })
    .catch(() => {
      state.cliUpdateScanned = false;
      return null;
    });
  return state.cliScanPromise;
}

async function loadPlugins() {
  const [catalog, installed] = await Promise.all([rpc(ACTIONS.PLUGIN_CATALOG), rpc(ACTIONS.PLUGIN_LIST)]);
  state.catalog = catalog;
  state.plugins = installed;
  renderCliPluginsSection();
  updateCombinedPluginBadge();
  syncDynamicAgentSelectors();
  renderOrchControls();
  ensureInitialCliScan();
}

function renderCliPluginsSection() {
  const catalog = Array.isArray(state.catalog) ? state.catalog : [];
  const installed = Array.isArray(state.plugins) ? state.plugins : [];
  const installedMap = new Map(installed.map((p) => [p.id, p]));
  const runningCnt = catalog.filter(
    (item) => installedMap.get(item.id)?.status === 'running' && Boolean(state.cliProbeCache?.[item.id]?.available)
  ).length;
  const countText = `${runningCnt}/${catalog.length}`;
  if ($('cliPluginCountBadge')) $('cliPluginCountBadge').textContent = countText;
  if ($('pluginsTabCliCount')) $('pluginsTabCliCount').textContent = countText;
  const box = $('pluginCards');
  if (!box) return;
  box.innerHTML = '';

  const filtered = catalog.filter((item) => {
    const agentCfg = getClientAgentConfig(item.id);
    const cliMeta = getAgentCliMeta(item.id);
    const configuredCmd = agentCfg?.cliPath || item.cliConfig?.command || cliMeta.cmd;
    return matchesPluginSearch([item.id, item.name, item.description, item.badge, configuredCmd]);
  });

  if (filtered.length === 0) {
    box.innerHTML = `
      <div class="plugin-empty-search" style="grid-column:1 / -1;">
        未找到匹配「${escapeHtml(state.pluginSearchQuery.trim())}」的 AI 助手 / CLI 插件
      </div>
    `;
    return;
  }

  for (const item of filtered) {
    const inst = installedMap.get(item.id);
    const grantedCnt = inst ? CAPABILITIES.filter((cap) => Boolean(inst.permissions?.[cap])).length : 0;
    const isPermsOpen = Boolean(inst && state.expandedPluginPerms?.has(item.id));
    const card = document.createElement('div');

    const permsHtml = inst
      ? CAPABILITIES.map(
          (cap) => `
          <div class="perm-row" title="${escapeHtml(CAPABILITY_LABELS[cap] || cap)}">
            <div>
              <div class="mono">${escapeHtml(cap)}</div>
              <div class="muted" style="font-size:10px;">${escapeHtml(CAPABILITY_LABELS[cap] || '')}</div>
            </div>
            <label class="switch">
              <input type="checkbox" data-perm-plugin="${escapeHtml(item.id)}" data-perm-cap="${escapeHtml(cap)}" ${inst.permissions?.[cap] ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </div>`
        ).join('')
      : '';

    const agentCfg = getClientAgentConfig(item.id);
    const cliMeta = getAgentCliMeta(item.id);
    const configuredCmd = agentCfg?.cliPath || item.cliConfig?.command || cliMeta.cmd;
    const probe = state.cliProbeCache?.[item.id] || null;
    const installTask = state.cliInstalling?.[item.id] || null;
    const isManagedCli = MANAGED_CLI_IDS.has(item.id) || Boolean(probe?.canInstall);
    const isUpdating = Boolean(probe?.available && probe?.updateAvailable);
    const installPct = installTask
      ? Math.max(0, Math.min(100, Math.round(Number(installTask.progress) || 12)))
      : 0;
    const cliBadgeCls = installTask ? 'is-installing' : probe ? (probe.available ? 'is-ok' : 'is-warn') : '';
    const cliBadgeText = installTask
      ? isUpdating
        ? '正在更新'
        : '正在安装'
      : probe
        ? probe.available
          ? `✓ ${probe.version || configuredCmd}`
          : `⚠ 未检测到 ${configuredCmd}`
        : '待探测';
    const sourceTagHtml =
      probe?.available && probe?.source
        ? `<span class="plugin-cli-source-tag">${probe.source === 'platform' ? '平台托管' : probe.source === 'custom' ? '自定义路径' : '系统 PATH'}</span>`
        : '';
    const updatePillHtml =
      !installTask && probe?.updateAvailable && probe?.latestVersion
        ? `<span class="plugin-cli-pill is-update" title="当前 ${escapeHtml(probe.currentVersion || probe.parsedVersion || '?')} -> 最新 v${escapeHtml(probe.latestVersion)}">⬆ 可更新 v${escapeHtml(probe.latestVersion)}</span>`
        : '';
    const installBtnHtml = isManagedCli && !installTask
      ? probe && !probe.available
        ? `<button type="button" class="btn-primary-xs btn-cli-install" data-act="installcli" data-id="${escapeHtml(item.id)}">⬇ 安装 CLI</button>`
        : probe?.updateAvailable
          ? `<button type="button" class="tb-btn btn-cli-install is-update" data-act="installcli" data-id="${escapeHtml(item.id)}">⬆ 更新 CLI</button>`
          : ''
      : '';

    const isPluginRunning = inst?.status === 'running';
    let statusLabel = '未安装';
    let statusCls = '';
    let statusTitle = '插件尚未安装';
    let isCliRunning = false;
    if (inst && !isPluginRunning) {
      statusLabel = '已停用';
      statusCls = 'warn';
      statusTitle = '插件已停用';
    } else if (inst && isPluginRunning) {
      if (installTask) {
        statusLabel = isUpdating ? '更新中' : '安装中';
        statusCls = 'is-installing';
        statusTitle = installTask.message || '正在后台安装 CLI...';
      } else if (!probe) {
        statusLabel = '检测中...';
        statusCls = '';
        statusTitle = '正在探测本机或平台托管 CLI 程序...';
      } else if (!probe.available) {
        statusLabel = '未安装 CLI';
        statusCls = 'warn';
        statusTitle = `本机尚未安装 ${configuredCmd} CLI（支持点击“⬇ 安装 CLI”直接安装，或回退使用内置 API 工具引擎）`;
      } else {
        statusLabel = '运行中';
        statusCls = 'ok';
        statusTitle = `${probe.version || configuredCmd} 已就绪 (${probe.resolvedPath || ''})`;
        isCliRunning = true;
      }
    }
    card.className = `plugin-card cli-plugin-card${isCliRunning ? '' : ' is-inactive'}`;
    const primaryToggleBtn = !inst
      ? `<button type="button" class="btn-primary-xs" data-act="install" data-id="${escapeHtml(item.id)}">安装</button>`
      : inst.status === 'running'
      ? `<button type="button" class="tb-btn" data-act="stop" data-id="${escapeHtml(item.id)}">停用</button>`
      : `<button type="button" class="btn-primary-xs" data-act="start" data-id="${escapeHtml(item.id)}">启动</button>`;

    const cliBarHtml = installTask
      ? `
      <div class="plugin-cli-bar is-installing" data-cli-progress-card="${escapeHtml(item.id)}">
        <div class="plugin-cli-bar-top">
          <div class="plugin-cli-info">
            <span class="mono plugin-cli-cmd" title="${escapeHtml(configuredCmd)}">CLI: ${escapeHtml(configuredCmd)}</span>
            <span class="plugin-cli-pill is-installing"><span class="cli-dl-dot" aria-hidden="true"></span>${
              isUpdating && probe?.latestVersion
                ? `正在更新 v${escapeHtml(probe.latestVersion)}`
                : escapeHtml(cliBadgeText)
            }</span>
            ${sourceTagHtml}
          </div>
          <div class="plugin-cli-bar-actions">
            <span class="plugin-cli-pct mono" data-cli-pct>${installPct}%</span>
            <button type="button" class="tb-btn" data-act="cfgcli" data-id="${escapeHtml(item.id)}">⚙ CLI / API</button>
          </div>
        </div>
        <div class="plugin-cli-progress">
          <div class="plugin-cli-progress-track">
            <div class="plugin-cli-progress-fill" data-cli-fill style="width:${Math.max(4, installPct)}%">
              <span class="plugin-cli-progress-sheen" aria-hidden="true"></span>
            </div>
          </div>
          <div class="plugin-cli-progress-foot">
            <span class="plugin-cli-progress-msg" data-cli-msg title="${escapeHtml(installTask.message || '正在下载并安装...')}">${escapeHtml(installTask.message || '正在下载并安装...')}</span>
            ${installTask.npmPackage ? `<span class="plugin-cli-progress-pkg mono">${escapeHtml(installTask.npmPackage)}</span>` : ''}
          </div>
        </div>
      </div>`
      : `
      <div class="plugin-cli-bar">
        <div class="plugin-cli-info">
          <span class="mono plugin-cli-cmd" title="${escapeHtml(configuredCmd)}">CLI: ${escapeHtml(configuredCmd)}</span>
          <span class="plugin-cli-pill ${cliBadgeCls}">${escapeHtml(cliBadgeText)}</span>
          ${sourceTagHtml}
          ${updatePillHtml}
        </div>
        <div class="row-gap-xs">
          ${installBtnHtml}
          <button type="button" class="tb-btn" data-act="cfgcli" data-id="${escapeHtml(item.id)}">⚙ 配置</button>
        </div>
      </div>`;

    const overflowMenuItems = [
      `<button type="button" class="plugin-more-item" data-act="checkcli" data-id="${escapeHtml(item.id)}">检测 CLI 状态</button>`,
      `<button type="button" class="plugin-more-item" data-act="version" data-id="${escapeHtml(item.id)}">查看版本详情</button>`,
      item.isCustom
        ? `<button type="button" class="plugin-more-item" data-act="editcli" data-id="${escapeHtml(item.id)}">编辑自定义 CLI</button>`
        : '',
      inst?.status === 'running'
        ? `<button type="button" class="plugin-more-item is-danger" data-act="probe" data-id="${escapeHtml(item.id)}" title="演练未授权文件写入拦截">安全越权演练</button>`
        : '',
      inst
        ? `<button type="button" class="plugin-more-item is-danger" data-act="uninstall" data-id="${escapeHtml(item.id)}">卸载插件</button>`
        : ''
    ]
      .filter(Boolean)
      .join('');

    card.innerHTML = `
      <div class="plugin-card-head">
        <div class="plugin-card-title-wrap">
          <div class="row-gap-xs" style="min-width:0;">
            ${renderAgentIcon(item.id, 'md')}
            <strong class="plugin-card-title">${escapeHtml(item.name)}</strong>
            ${item.isCustom ? '<span class="plugin-custom-tag">自定义 CLI</span>' : ''}
          </div>
          <div class="plugin-card-badges">
            <span class="badge-pill">${escapeHtml(item.badge || item.adapterType)}</span>
            <span class="badge-pill ${statusCls}" title="${escapeHtml(statusTitle)}">${escapeHtml(statusLabel)}</span>
          </div>
        </div>
        <div class="plugin-card-primary-act">
          ${primaryToggleBtn}
        </div>
      </div>
      <div class="plugin-card-desc" title="${escapeHtml(item.description)}">${escapeHtml(item.description)}</div>
      ${cliBarHtml}
      <div class="plugin-card-footer">
        <div class="plugin-card-footer-left">
          ${
            inst
              ? `<button type="button" class="plugin-perm-toggle${isPermsOpen ? ' is-open' : ''}" data-toggle-perms="${escapeHtml(item.id)}">🛡 安全权限 · <span data-perm-count="${escapeHtml(item.id)}">${grantedCnt}/${CAPABILITIES.length}</span> <span class="chev">▾</span></button>`
              : '<span class="small muted">安装后可配置独立权限隔离</span>'
          }
        </div>
        <div class="plugin-card-footer-right">
          <details class="plugin-more-menu">
            <summary class="plugin-more-trigger" title="更多操作" aria-label="更多操作">⋯</summary>
            <div class="plugin-more-panel">${overflowMenuItems}</div>
          </details>
        </div>
      </div>
      ${inst ? `<div class="plugin-perm-drawer${isPermsOpen ? '' : ' hidden'}" data-perm-drawer="${escapeHtml(item.id)}"><div class="perm-list">${permsHtml}</div></div>` : ''}
    `;
    box.appendChild(card);
  }

  syncPluginSectionCollapse();

  box.querySelectorAll('button[data-toggle-perms]').forEach((btn) => {
    btn.onclick = () => {
      const pid = btn.dataset.togglePerms;
      if (!pid) return;
      const cardEl = btn.closest('.plugin-card');
      const drawer = cardEl?.querySelector(`[data-perm-drawer="${CSS.escape(pid)}"]`);
      const nextOpen = !state.expandedPluginPerms.has(pid);
      if (nextOpen) {
        state.expandedPluginPerms.add(pid);
      } else {
        state.expandedPluginPerms.delete(pid);
      }
      btn.classList.toggle('is-open', nextOpen);
      if (drawer) drawer.classList.toggle('hidden', !nextOpen);
    };
  });

  box.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      const parentDetails = btn.closest('details.plugin-more-menu');
      if (parentDetails) parentDetails.open = false;
      if (act === 'cfgcli') {
        openAgentAuthModal(id, { cliOnly: true });
        return;
      }
      if (act === 'editcli') {
        const targetItem = (state.catalog || []).find((c) => c.id === id);
        if (targetItem) openCustomCliModal(targetItem);
        return;
      }
      if (act === 'installcli') {
        await installManagedAgentCli(id);
        return;
      }
      if (act === 'checkcli') {
        try {
          const cfg = getClientAgentConfig(id);
          const info = await rpc(
            ACTIONS.AGENT_CLI_CHECK || 'agent.cli.check',
            { pluginId: id, cliPath: cfg?.cliPath || '', checkUpdate: true },
            10000
          );
          state.cliProbeCache = { ...(state.cliProbeCache || {}), [id]: info };
          const updateSuffix = info?.updateAvailable ? ` · 发现新版本 v${info.latestVersion}` : info?.latestVersion ? ` (最新 v${info.latestVersion})` : '';
          toast(
            info?.available ? `✓ 本机 ${getAgentMeta(id).short} CLI 可用` : `⚠ 未检测到 ${getAgentMeta(id).short} CLI`,
            info?.available
              ? `${info.version} (${info.resolvedPath})${updateSuffix}`
              : `${info?.error || '将自动回退内置工具引擎'}${info?.latestVersion ? ` · npm 最新 v${info.latestVersion}` : ''}`,
            info?.updateAvailable ? 'warn' : info?.available ? 'info' : 'warn'
          );
          await loadPlugins();
        } catch (err) {
          toast('检测 CLI 失败', err?.message || '请稍后重试', 'security');
        }
        return;
      }
      try {
        if (act === 'install') await rpc(ACTIONS.PLUGIN_INSTALL, { pluginId: id });
        if (act === 'start') await rpc(ACTIONS.PLUGIN_START, { pluginId: id });
        if (act === 'stop') await rpc(ACTIONS.PLUGIN_STOP, { pluginId: id });
        if (act === 'uninstall') {
          state.expandedPluginPerms.delete(id);
          await rpc(ACTIONS.PLUGIN_UNINSTALL, { pluginId: id });
        }
        if (act === 'version') {
          const v = await rpc(ACTIONS.PLUGIN_CHECK_VERSION, { pluginId: id });
          let cliNote = '';
          if (MANAGED_CLI_IDS.has(id)) {
            try {
              const cliUpd = await rpc(ACTIONS.AGENT_CLI_CHECK_UPDATES || 'agent.cli.checkUpdates', { pluginId: id, forceRefresh: true }, 12000);
              const pInfo = cliUpd?.plugins?.[id];
              if (pInfo) {
                state.cliProbeCache = { ...(state.cliProbeCache || {}), [id]: pInfo };
                cliNote = pInfo.available
                  ? ` ｜ CLI 当前 v${pInfo.parsedVersion || pInfo.version || '?'} / 最新 v${pInfo.latestVersion || '?'}${pInfo.updateAvailable ? ' (可更新)' : ''}`
                  : ` ｜ CLI 未安装（npm 最新 v${pInfo.latestVersion || '?'}，可一键安装）`;
              }
            } catch {}
          }
          toast(`版本检测 (${id})`, `插件 v${v.currentVersion || '-'} / 最新 v${v.latestVersion} · 主机兼容: ${v.hostCompatible ? '通过' : '不兼容'}${cliNote}`);
        }
        if (act === 'probe') {
          await rpc(ACTIONS.PLUGIN_TEST_ISOLATION, { pluginId: id, capability: 'workspace.write' });
          toast(`权限验证 (${id})`, '当前拥有 workspace.write 权限；关闭该开关后再次点击即可演示越权拦截！');
        }
        await loadPlugins();
      } catch (err) {
        toast(`安全拦截 (${id})`, err.message, 'security');
      }
    };
  });

  box.querySelectorAll('input[data-perm-plugin]').forEach((chk) => {
    chk.onchange = async () => {
      const nextChecked = chk.checked;
      const pid = chk.dataset.permPlugin;
      const cap = chk.dataset.permCap;
      try {
        await rpc(ACTIONS.PLUGIN_UPDATE_PERMISSIONS, {
          pluginId: pid,
          permissions: { [cap]: nextChecked }
        });
        const inst = (state.plugins || []).find((p) => p.id === pid);
        if (inst) {
          inst.permissions = { ...(inst.permissions || {}), [cap]: nextChecked };
          const countSpan = box.querySelector(`[data-perm-count="${CSS.escape(pid)}"]`);
          if (countSpan) {
            const cnt = CAPABILITIES.filter((c) => Boolean(inst.permissions?.[c])).length;
            countSpan.textContent = `${cnt}/${CAPABILITIES.length}`;
          }
        }
        toast('权限配置已更新', `${pid} -> ${cap}: ${nextChecked ? '允许' : '拒绝'}`);
      } catch (err) {
        chk.checked = !nextChecked;
        toast('权限更新失败', err?.message || '请稍后重试', 'security');
      }
    };
  });
}

function updateCombinedPluginBadge() {
  const badge = $('leftPluginCountBadge');
  if (!badge) return;
  const cliRunning = (state.plugins || []).filter(
    (p) => p.status === 'running' && Boolean(state.cliProbeCache?.[p.id]?.available)
  ).length;
  const cliTotal = (state.catalog || []).length;
  const appEnabled = (state.appPlugins || []).filter((p) => p.enabled !== false).length;
  const appTotal = (state.appPlugins || []).length;
  badge.textContent = `${cliRunning + appEnabled}/${cliTotal + appTotal}`;
}

async function loadAppPlugins() {
  try {
    const list = await rpc(ACTIONS.APP_PLUGIN_LIST);
    state.appPlugins = Array.isArray(list) ? list : [];
  } catch {
    state.appPlugins = [];
  }
  setDynamicAppFeatures(state.appPlugins);
  updateCombinedPluginBadge();
  renderAppPluginsSection();
  applyRightSidebarSlots();
  renderFeatureHub();
}

function renderAppPluginsSection() {
  const box = $('appPluginCards');
  if (!box) return;
  const list = state.appPlugins || [];
  const enabledCnt = list.filter((p) => p.enabled !== false).length;
  const countText = `${enabledCnt}/${list.length}`;
  if ($('appPluginCountBadge')) $('appPluginCountBadge').textContent = countText;
  if ($('pluginsTabAppCount')) $('pluginsTabAppCount').textContent = countText;

  syncPluginSectionCollapse();
  box.innerHTML = '';
  if (list.length === 0) {
    box.innerHTML = `
      <div class="app-empty-inline" style="grid-column:1 / -1;">
        <span class="app-empty-inline-label">暂无应用功能插件</span>
        <div class="app-empty-inline-links">
          <button type="button" class="app-empty-link-btn" data-quick-app="template">模板创建</button>
          <span class="app-empty-sep" aria-hidden="true">·</span>
          <button type="button" class="app-empty-link-btn" data-quick-app="import">导入目录</button>
          <span class="app-empty-sep" aria-hidden="true">·</span>
          <button type="button" class="app-empty-link-btn" data-quick-app="url">接入网页</button>
        </div>
      </div>
    `;
    box.querySelector('[data-quick-app="template"]')?.addEventListener('click', () => openAppPluginModal(null, 'template'));
    box.querySelector('[data-quick-app="import"]')?.addEventListener('click', openQuickImportAppPluginDir);
    box.querySelector('[data-quick-app="url"]')?.addEventListener('click', () => openAppPluginModal(null, 'url'));
    return;
  }

  const filtered = list.filter((item) =>
    matchesPluginSearch([item.id, item.name, item.description, item.url, item.entry])
  );
  if (filtered.length === 0) {
    box.innerHTML = `
      <div class="plugin-empty-search" style="grid-column:1 / -1;">
        未找到匹配「${escapeHtml(state.pluginSearchQuery.trim())}」的应用功能插件
      </div>
    `;
    return;
  }

  for (const item of filtered) {
    const enabled = item.enabled !== false;
    const isUrl = item.mode === 'url';
    const featureId = `app:${item.id}`;
    const slotIdx = state.rightSidebarSlots.indexOf(featureId);
    const inRight = slotIdx >= 0;
    const warnings = Array.isArray(item.warnings) ? item.warnings : [];
    const hasWarn = warnings.length > 0 || item.health !== 'ok';

    const card = document.createElement('div');
    card.className = `plugin-card app-plugin-card${enabled ? '' : ' is-disabled'}`;
    card.innerHTML = `
      <div class="plugin-card-head">
        <div class="plugin-card-title-wrap">
          <div class="row-gap-xs" style="min-width:0;">
            <strong class="plugin-card-title">${escapeHtml(item.name)}</strong>
            <span class="app-plugin-mode-pill ${isUrl ? 'is-url' : 'is-local'}">${isUrl ? '外部网页' : '本地应用'}</span>
            ${inRight ? `<span class="badge-pill ok">右侧槽位 ${slotIdx + 1}</span>` : ''}
          </div>
        </div>
        <span class="badge-pill ${enabled ? 'ok' : ''}">${enabled ? '已启用' : '已停用'}</span>
      </div>
      <div class="plugin-card-desc" title="${escapeHtml(item.description || (isUrl ? item.url : '本地应用功能插件'))}">${escapeHtml(item.description || (isUrl ? item.url : '本地应用功能插件'))}</div>
      <div class="app-plugin-meta-row">
        <span class="app-plugin-health-pill ${hasWarn ? 'is-warn' : 'is-ok'}" title="${escapeHtml(warnings.join('\n') || '入口文件、清单与桥接状态正常')}">
          ${hasWarn ? `已自动适配 (${warnings.length})` : '✓ 自适配健康'}
        </span>
        <span class="small muted mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(isUrl ? item.url : item.pluginDir || '')}">
          ${escapeHtml(isUrl ? item.url : `入口: ${item.entry || 'index.html'}`)}
        </span>
      </div>
      ${
        warnings.length > 0
          ? `<div class="app-plugin-warn-note">${escapeHtml(warnings[0])}</div>`
          : ''
      }
      <div class="plugin-card-footer">
        <div class="plugin-card-footer-left">
          <button type="button" class="btn-primary-xs" data-app-open="1">${enabled ? '打开使用' : '启用并打开'}</button>
          <button type="button" class="tb-btn" data-app-slot="1">${inRight ? '切到右侧栏' : '放入右侧栏'}</button>
        </div>
        <div class="plugin-card-footer-right">
          <details class="plugin-more-menu">
            <summary class="plugin-more-trigger" title="更多操作" aria-label="更多操作">⋯</summary>
            <div class="plugin-more-panel">
              <button type="button" class="plugin-more-item" data-app-toggle="1">${enabled ? '停用插件' : '启用插件'}</button>
              <button type="button" class="plugin-more-item" data-app-repair="1" title="自动检测入口与清单并修复启用">体检修复</button>
              <button type="button" class="plugin-more-item" data-app-edit="1">编辑配置</button>
              ${!isUrl ? '<button type="button" class="plugin-more-item" data-app-dir="1">打开目录</button>' : ''}
              <button type="button" class="plugin-more-item is-danger" data-app-del="1">删除插件</button>
            </div>
          </details>
        </div>
      </div>
    `;

    card.querySelectorAll('.plugin-more-item').forEach((menuBtn) => {
      menuBtn.addEventListener('click', () => {
        const det = menuBtn.closest('details.plugin-more-menu');
        if (det) det.open = false;
      });
    });

    card.querySelector('[data-app-open]').onclick = async () => {
      if (!enabled) {
        await rpc(ACTIONS.APP_PLUGIN_TOGGLE, { pluginId: item.id, enabled: true });
        await loadAppPlugins();
      }
      openFeatureModule(featureId);
    };
    card.querySelector('[data-app-slot]').onclick = async () => {
      if (!enabled) {
        await rpc(ACTIONS.APP_PLUGIN_TOGGLE, { pluginId: item.id, enabled: true });
        await loadAppPlugins();
      }
      if (inRight) {
        setRightCollapsed(false);
        setRightTab(featureId, { allowTransient: true });
      } else {
        replaceRightSlotAndOpen(state.rightSidebarSlots.length - 1, featureId);
      }
    };
    card.querySelector('[data-app-toggle]').onclick = async () => {
      try {
        await rpc(ACTIONS.APP_PLUGIN_TOGGLE, { pluginId: item.id, enabled: !enabled });
        await loadAppPlugins();
        toast(enabled ? '应用插件已停用' : '应用插件已启用', item.name);
      } catch (err) {
        toast('操作失败', err?.message || '请稍后重试', 'security');
      }
    };
    card.querySelector('[data-app-repair]').onclick = async () => {
      try {
        await rpc(ACTIONS.APP_PLUGIN_REPAIR, { pluginId: item.id, forceEnable: true });
        await loadAppPlugins();
        toast('体检修复完成', `${item.name} 已校验并保持可用`);
      } catch (err) {
        toast('修复失败', err?.message || '请检查插件文件', 'security');
      }
    };
    card.querySelector('[data-app-edit]').onclick = () => openAppPluginModal(item);
    card.querySelector('[data-app-dir]')?.addEventListener('click', async () => {
      try {
        await rpc(ACTIONS.APP_PLUGIN_OPEN_DIR, { pluginId: item.id });
      } catch (err) {
        toast('打开目录失败', err?.message || '', 'warn');
      }
    });
    card.querySelector('[data-app-del]').onclick = async () => {
      try {
        await rpc(ACTIONS.APP_PLUGIN_DELETE, { pluginId: item.id });
        await loadAppPlugins();
        toast('已移除应用插件', item.name);
      } catch (err) {
        toast('删除失败', err?.message || '', 'security');
      }
    };

    box.appendChild(card);
  }
}

async function refreshMonitorSnapshot() {
  try {
    const snap = await rpc(ACTIONS.MONITOR_GET_SNAPSHOT);
    renderMonitorSnapshot(snap);
  } catch {}
}

function renderMonitorSnapshot(snap) {
  if (!snap) return;
  const mobileCnt = Math.max(0, (snap.network?.activeClients || 1) - 1);
  if ($('mobileCountPill')) $('mobileCountPill').textContent = `手机端 ${mobileCnt}`;
}

// --- Command Palette (Ctrl+K) ---
function openCommandPalette() {
  $('modalCmdPalette').classList.remove('hidden');
  $('cmdSearchInput').value = '';
  renderCmdResults('');
  setTimeout(() => $('cmdSearchInput').focus(), 20);
}

function renderCmdResults(query) {
  const q = query.trim().toLowerCase();
  const commands = [
    { label: '💬 打开 Agent 对话', hint: 'View', run: () => openSpecialTab('agent') },
    { label: '⚡ 新建协同任务会话', hint: 'Session', run: openNewSessionModal },
    ...(state.activeSession
      ? [
          {
            label: '📄 复制当前会话（同文件夹）',
            hint: 'Duplicate',
            run: () => duplicateSessionAction(state.activeSession)
          },
          ...(canForkActiveSession().ok
            ? [
                {
                  label: '⑂ 从当前模型输出创建分支',
                  hint: 'Branch',
                  run: () => forkSessionAction(state.activeSession)
                }
              ]
            : [])
        ]
      : []),
    { label: '⇄ 切换子分支 ➔ Codex 架构规划', hint: 'Switch Agent', run: () => switchAgentCmd('codex') },
    { label: '⇄ 切换子分支 ➔ DSH 主力编码', hint: 'Switch Agent', run: () => switchAgentCmd('dsh') },
    { label: '⇄ 切换子分支 ➔ ZCode 审查验证', hint: 'Switch Agent', run: () => switchAgentCmd('zcode') },
    { label: '📋 打开 共享任务计划.md', hint: 'View', run: () => openSpecialTab('context') },
    { label: '🧩 打开 子分支插件与权限管理', hint: 'View', run: () => openSpecialTab('plugins') },
    { label: '🤖 管理模型卡片与提供商', hint: 'Models', run: () => openSettingsModal('models') },
    { label: '📂 切换本地工作区文件夹', hint: 'Workspace', run: openWorkspaceModal },
    { label: '📁 浏览工作区文件', hint: 'Panel', run: () => { setRightCollapsed(false); setRightTab('files'); } },
    { label: '📱 打开 手机配对', hint: 'View', run: openPairingPage },
    { label: '⚙ 打开 模型与中继设置', hint: 'Modal', run: openSettingsModal },
    ...state.flatFiles.map((f) => ({ label: `📄 打开文件: ${f}`, hint: 'File', run: () => openFileTab(f, false) }))
  ];

  const matched = commands.filter((c) => !q || c.label.toLowerCase().includes(q)).slice(0, 14);
  state.cmdPaletteItems = matched;
  state.cmdPaletteIdx = matched.length > 0 ? Math.min(state.cmdPaletteIdx || 0, matched.length - 1) : -1;
  const box = $('cmdResultList');
  box.innerHTML = '';
  matched.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.className = `cmd-row ${idx === state.cmdPaletteIdx ? 'is-active' : ''}`;
    btn.innerHTML = `<span>${escapeHtml(item.label)}</span><span class="small muted">${escapeHtml(item.hint)}</span>`;
    btn.onmouseenter = () => {
      state.cmdPaletteIdx = idx;
      syncCmdPaletteHighlight();
    };
    btn.onclick = () => {
      $('modalCmdPalette').classList.add('hidden');
      item.run();
    };
    box.appendChild(btn);
  });
}

function syncCmdPaletteHighlight() {
  const rows = $('cmdResultList')?.querySelectorAll('.cmd-row') || [];
  rows.forEach((row, idx) => {
    const active = idx === state.cmdPaletteIdx;
    row.classList.toggle('is-active', active);
    if (active) row.scrollIntoView({ block: 'nearest' });
  });
}

async function switchAgentCmd(targetPluginId) {
  if (!state.activeSessionId || state.activeSession?.activePluginId === targetPluginId) return;
  try {
    await rpc(ACTIONS.SESSION_SWITCH_AGENT, {
      sessionId: state.activeSessionId,
      targetPluginId,
      reason: 'pc-ide-switch'
    });
  } catch (err) {
    toast('切换 Agent 失败', err?.message || targetPluginId, 'security');
  }
}

if ($('btnOpenCmdPalette')) $('btnOpenCmdPalette').onclick = openCommandPalette;
$('cmdSearchInput').addEventListener('input', (e) => {
  state.cmdPaletteIdx = 0;
  renderCmdResults(e.target.value);
});
$('cmdSearchInput').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  const list = state.cmdPaletteItems || [];
  if (list.length === 0) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    state.cmdPaletteIdx = (Number(state.cmdPaletteIdx || 0) + 1) % list.length;
    syncCmdPaletteHighlight();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    state.cmdPaletteIdx = (Number(state.cmdPaletteIdx || 0) - 1 + list.length) % list.length;
    syncCmdPaletteHighlight();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const chosen = list[Math.max(0, Number(state.cmdPaletteIdx || 0))];
    if (chosen) {
      $('modalCmdPalette').classList.add('hidden');
      chosen.run();
    }
  }
});
$('modalCmdPalette').addEventListener('click', (e) => {
  if (e.target === $('modalCmdPalette')) $('modalCmdPalette').classList.add('hidden');
});

window.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (state.recordingKeybinding) return;
  const kb = state.generalPrefs?.keybindings || DEFAULT_KEYBINDINGS;
  if (matchesKeyCombo(e, kb.cmdPalette)) {
    e.preventDefault();
    openCommandPalette();
  } else if (matchesKeyCombo(e, kb.toggleLeft)) {
    e.preventDefault();
    setLeftCollapsed(!isLeftCollapsed());
  } else if (matchesKeyCombo(e, kb.toggleRight)) {
    e.preventDefault();
    setRightCollapsed(!$('outputFilesPanel').classList.contains('hidden'));
  } else if (matchesKeyCombo(e, kb.newSession)) {
    e.preventDefault();
    openNewSessionModal();
  } else if (matchesKeyCombo(e, kb.pinSession)) {
    if (state.activeSession) {
      e.preventDefault();
      togglePinSession(state.activeSession);
    }
  } else if (matchesKeyCombo(e, kb.archiveSession)) {
    if (state.activeSession) {
      e.preventDefault();
      toggleArchiveSession(state.activeSession);
    }
  } else if (e.key === 'Escape') {
    const fbModal = $('modalFolderBrowser');
    if (fbModal && !fbModal.classList.contains('hidden')) {
      closeFolderBrowserModal();
      return;
    }
    $('modalCmdPalette')?.classList.add('hidden');
    $('modalRenameItem')?.classList.add('hidden');
    $('modalConfirmDelete')?.classList.add('hidden');
    $('modalNewSession')?.classList.add('hidden');
    $('modalWorkspace')?.classList.add('hidden');
    $('modalAgentAuth')?.classList.add('hidden');
    $('modalSettings')?.classList.add('hidden');
    $('modalCustomCliPlugin')?.classList.add('hidden');
    $('modalAppPlugin')?.classList.add('hidden');
    closeRollbackConfirmModal();
    stopKeybindingCapture();
    closeWebPreviewModal();
    closeImageLightbox();
    windowDragDepth = 0;
    setGlobalDragActive(false);
    $('modalWatchdogAlert')?.classList.add('hidden');
    setTerminalShellMenuOpen(false);
    setTurnRailExpanded(false);
    if (state.workTreeExpanded) setWorkTreeExpanded(false);
    closeOverlayDrawers();
    closeAllPopovers();
  }
});

// --- Layout Toggles, Collapse Persistence, Responsive Auto-Collapse & Drag Resizers ---
const layoutState = {
  userLeftCollapsed: false,
  userRightCollapsed: true,
  autoCollapsedLeft: false,
  autoCollapsedRight: false,
  leftCollapsed: false,
  rightCollapsed: true,
  leftOverlay: false,
  rightOverlay: false,
  leftHidden: false,
  leftExpandedWidth: LAYOUT_METRICS.DEFAULT_LEFT_WIDTH,
  rightExpandedWidth: LAYOUT_METRICS.DEFAULT_RIGHT_WIDTH,
  resizeRaf: null
};

function isLeftCollapsed() {
  const left = $('leftSidebar');
  return left.classList.contains('is-rail-collapsed') || left.classList.contains('is-auto-hidden');
}

function isRightCollapsed() {
  return $('outputFilesPanel').classList.contains('hidden');
}

function saveLayoutPrefs() {
  try {
    localStorage.setItem(
      'dsh_ide_layout',
      JSON.stringify({
        leftCollapsed: layoutState.userLeftCollapsed,
        rightCollapsed: layoutState.userRightCollapsed
      })
    );
  } catch {}
}

function syncSidebarFooterLayout() {
  const footer = $('sidebarFooter');
  if (!footer) return;
  const isOverlay = Boolean(layoutState.leftOverlay && !layoutState.leftCollapsed);
  const isHidden = Boolean(layoutState.leftCollapsed && layoutState.leftHidden && !isOverlay);
  const isRail = Boolean(layoutState.leftCollapsed && !isHidden && !isOverlay);

  footer.classList.toggle('hidden', isHidden);
  footer.classList.toggle('is-rail-collapsed', isRail);
  footer.classList.toggle('is-overlay-drawer', isOverlay);

  if (isRail) {
    footer.style.width = `${LAYOUT_METRICS.LEFT_RAIL_WIDTH}px`;
  } else if (!isHidden && !isOverlay) {
    footer.style.width = `${layoutState.leftExpandedWidth}px`;
  } else {
    footer.style.width = '';
  }
}

function syncCenterResponsiveClasses() {
  const centerArea = document.querySelector('.center-area');
  if (!centerArea) return;
  const centerWidth = centerArea.clientWidth || window.innerWidth || 0;
  centerArea.classList.toggle('is-rail-tight', centerWidth > 0 && centerWidth < 900);
  centerArea.classList.toggle('is-compact-center', centerWidth > 0 && centerWidth < 680);
  centerArea.classList.toggle('is-narrow-center', centerWidth > 0 && centerWidth < 560);
}

function applySidebarDomState({ persist = false } = {}) {
  const left = $('leftSidebar');
  const right = $('outputFilesPanel');
  const resizeLeft = $('resizeLeft');
  const resizeRight = $('resizeRight');
  const leftCollapsed = Boolean(layoutState.leftCollapsed);
  const rightCollapsed = Boolean(layoutState.rightCollapsed);
  const leftOverlay = Boolean(layoutState.leftOverlay) && !leftCollapsed;
  const rightOverlay = Boolean(layoutState.rightOverlay) && !rightCollapsed;
  const leftHidden = Boolean(layoutState.leftHidden) && leftCollapsed && !leftOverlay;

  left.classList.remove('hidden');
  left.classList.toggle('is-rail-collapsed', leftCollapsed && !leftOverlay);
  left.classList.toggle('is-auto-hidden', leftHidden);
  left.classList.toggle('is-overlay-drawer', leftOverlay);
  if (!leftCollapsed && !leftOverlay) {
    left.style.width = `${layoutState.leftExpandedWidth}px`;
  } else if (leftCollapsed || leftOverlay) {
    left.style.width = '';
  }
  resizeLeft?.classList.toggle('hidden', leftCollapsed || leftOverlay);
  $('btnToggleLeft')?.classList.toggle('active', !leftCollapsed);
  if (leftCollapsed) closeSidebarContextMenu();
  const edgeLeft = $('edgeToggleLeft');
  if (edgeLeft) {
    edgeLeft.textContent = leftCollapsed ? '›' : '‹';
    edgeLeft.title = leftCollapsed ? '展开左侧边栏 (Ctrl+B)' : '收纳左侧边栏 (Ctrl+B)';
  }

  right.classList.toggle('hidden', rightCollapsed);
  right.classList.toggle('is-overlay-drawer', rightOverlay);
  if (!rightCollapsed && !rightOverlay) {
    right.style.width = `${layoutState.rightExpandedWidth}px`;
  } else if (rightOverlay) {
    right.style.width = '';
  }
  resizeRight?.classList.toggle('hidden', rightCollapsed || rightOverlay);
  $('btnToggleRight')?.classList.toggle('active', !rightCollapsed);
  $('rightCollapsedTabs')?.classList.toggle('hidden', !rightCollapsed);
  const edgeRight = $('edgeToggleRight');
  if (edgeRight) {
    edgeRight.textContent = rightCollapsed ? '‹' : '›';
    edgeRight.title = rightCollapsed ? '展开右侧面板 (Ctrl+L)' : '收纳右侧面板 (Ctrl+L)';
  }

  $('layoutDrawerBackdrop')?.classList.toggle('hidden', !(leftOverlay || rightOverlay));

  syncSidebarFooterLayout();
  syncCenterResponsiveClasses();
  scheduleComposerResponsiveLayout();
  if (persist) saveLayoutPrefs();
}

function getCurrentLayoutSnapshot() {
  const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
  return {
    viewportWidth: vw,
    leftWidth: layoutState.leftExpandedWidth,
    rightWidth: layoutState.rightExpandedWidth,
    leftCollapsed: layoutState.leftCollapsed,
    rightCollapsed: layoutState.rightCollapsed,
    userLeftCollapsed: layoutState.userLeftCollapsed,
    userRightCollapsed: layoutState.userRightCollapsed,
    autoCollapsedLeft: layoutState.autoCollapsedLeft,
    autoCollapsedRight: layoutState.autoCollapsedRight,
    leftOverlay: layoutState.leftOverlay,
    rightOverlay: layoutState.rightOverlay,
    leftHidden: layoutState.leftHidden
  };
}

function applyResolvedSidebarResult(next, { persist = false } = {}) {
  const changed =
    layoutState.leftCollapsed !== next.leftCollapsed ||
    layoutState.rightCollapsed !== next.rightCollapsed ||
    layoutState.autoCollapsedLeft !== next.autoCollapsedLeft ||
    layoutState.autoCollapsedRight !== next.autoCollapsedRight ||
    layoutState.leftOverlay !== next.leftOverlay ||
    layoutState.rightOverlay !== next.rightOverlay ||
    layoutState.leftHidden !== next.leftHidden ||
    (typeof next.userLeftCollapsed === 'boolean' && layoutState.userLeftCollapsed !== next.userLeftCollapsed) ||
    (typeof next.userRightCollapsed === 'boolean' && layoutState.userRightCollapsed !== next.userRightCollapsed);

  layoutState.leftCollapsed = next.leftCollapsed;
  layoutState.rightCollapsed = next.rightCollapsed;
  layoutState.autoCollapsedLeft = next.autoCollapsedLeft;
  layoutState.autoCollapsedRight = next.autoCollapsedRight;
  layoutState.leftOverlay = next.leftOverlay;
  layoutState.rightOverlay = next.rightOverlay;
  layoutState.leftHidden = next.leftHidden;
  if (typeof next.userLeftCollapsed === 'boolean') layoutState.userLeftCollapsed = next.userLeftCollapsed;
  if (typeof next.userRightCollapsed === 'boolean') layoutState.userRightCollapsed = next.userRightCollapsed;

  if (changed || persist) {
    applySidebarDomState({ persist });
  } else {
    syncCenterResponsiveClasses();
  }
}

function setLeftCollapsed(collapsed, { source = 'user' } = {}) {
  if (source !== 'user') {
    layoutState.leftCollapsed = Boolean(collapsed);
    layoutState.leftOverlay = false;
    layoutState.leftHidden = Boolean(collapsed) && (window.innerWidth || 1440) < LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW;
    applySidebarDomState({ persist: false });
    return;
  }
  const next = resolveManualSidebarToggle({
    ...getCurrentLayoutSnapshot(),
    side: 'left',
    targetCollapsed: Boolean(collapsed)
  });
  applyResolvedSidebarResult(next, { persist: true });
}

function setRightCollapsed(collapsed, { source = 'user' } = {}) {
  if (Boolean(collapsed) && state.workTreeExpanded) {
    setWorkTreeExpanded(false);
  }
  if (source !== 'user') {
    layoutState.rightCollapsed = Boolean(collapsed);
    layoutState.rightOverlay = false;
    applySidebarDomState({ persist: false });
    return;
  }
  const next = resolveManualSidebarToggle({
    ...getCurrentLayoutSnapshot(),
    side: 'right',
    targetCollapsed: Boolean(collapsed)
  });
  applyResolvedSidebarResult(next, { persist: true });
}

function closeOverlayDrawers() {
  if (!layoutState.leftOverlay && !layoutState.rightOverlay) return;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
  if (layoutState.leftOverlay) {
    layoutState.leftCollapsed = true;
    layoutState.autoCollapsedLeft = true;
    layoutState.leftOverlay = false;
    layoutState.leftHidden = vw < LAYOUT_METRICS.HIDE_LEFT_RAIL_BELOW;
  }
  if (layoutState.rightOverlay) {
    layoutState.rightCollapsed = true;
    layoutState.autoCollapsedRight = true;
    layoutState.rightOverlay = false;
  }
  applySidebarDomState({ persist: false });
}

function syncResponsiveLayout() {
  const next = computeResponsiveSidebarState(getCurrentLayoutSnapshot());
  applyResolvedSidebarResult(next, { persist: false });
}

function scheduleResponsiveLayout() {
  if (layoutState.resizeRaf) return;
  layoutState.resizeRaf = requestAnimationFrame(() => {
    layoutState.resizeRaf = null;
    syncResponsiveLayout();
  });
}

function pushThemeToAppPluginFrame(theme = null) {
  const frame = $('appPluginFrame');
  if (!frame?.contentWindow) return;
  const resolved = theme || document.documentElement.getAttribute('data-theme') || 'dark';
  try {
    frame.contentWindow.postMessage({ type: 'dsh-plugin:theme', theme: resolved }, '*');
  } catch {}
}

function getAppPluginKvStore(pluginId) {
  try {
    const raw = JSON.parse(localStorage.getItem(`dsh_app_plugin_kv_${pluginId}`) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveAppPluginKvStore(pluginId, obj) {
  try {
    localStorage.setItem(`dsh_app_plugin_kv_${pluginId}`, JSON.stringify(obj || {}));
  } catch {}
}

window.addEventListener('message', (ev) => {
  const data = ev?.data;
  if (!data || typeof data !== 'object' || typeof data.type !== 'string' || !data.type.startsWith('dsh-plugin:')) {
    return;
  }
  const frameWin = $('appPluginFrame')?.contentWindow;
  if (frameWin && ev.source && ev.source !== frameWin) return;

  const pluginId = String(data.pluginId || state.activeAppPluginId || 'custom-app').trim();
  const reply = (resData, ok = true, errMsg = '') => {
    if (!data.reqId || !ev.source) return;
    try {
      ev.source.postMessage(
        { type: 'dsh-plugin:reply', reqId: data.reqId, ok, data: resData, error: errMsg },
        '*'
      );
    } catch {}
  };

  if (data.type === 'dsh-plugin:init') {
    const theme = document.documentElement.getAttribute('data-theme') || 'dark';
    reply({ pluginId, theme });
    return;
  }
  if (data.type === 'dsh-plugin:storage:get') {
    const kv = getAppPluginKvStore(pluginId);
    const key = String(data.payload?.key || '');
    reply(Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : null);
    return;
  }
  if (data.type === 'dsh-plugin:storage:set') {
    const kv = getAppPluginKvStore(pluginId);
    const key = String(data.payload?.key || '');
    if (key) {
      kv[key] = data.payload?.value;
      saveAppPluginKvStore(pluginId, kv);
    }
    reply(true);
    return;
  }
  if (data.type === 'dsh-plugin:storage:remove') {
    const kv = getAppPluginKvStore(pluginId);
    const key = String(data.payload?.key || '');
    if (key) {
      delete kv[key];
      saveAppPluginKvStore(pluginId, kv);
    }
    reply(true);
    return;
  }
  if (data.type === 'dsh-plugin:insertPrompt') {
    const text = String(data.payload?.text || '');
    const input = $('promptInput');
    if (input && text) {
      const prefix = input.value.trim() ? `${input.value}\n` : '';
      input.value = `${prefix}${text}`;
      input.focus();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      toast('已从应用插件填入对话输入框');
    }
    reply(true);
    return;
  }
  if (data.type === 'dsh-plugin:toast') {
    toast(
      String(data.payload?.title || '应用插件通知'),
      String(data.payload?.detail || ''),
      data.payload?.level || 'info'
    );
    reply(true);
  }
});

function renderAppPluginRuntimePane(featureId, { forceReload = false } = {}) {
  const feat = getFeatureById(featureId);
  const plugin = state.appPlugins.find((p) => `app:${p.id}` === featureId) || null;
  state.activeAppPluginId = plugin?.id || feat?.pluginId || null;

  if ($('appPluginPaneTitle')) {
    $('appPluginPaneTitle').textContent = plugin?.name || feat?.fullName || feat?.name || '应用插件';
  }
  const badge = $('appPluginPaneBadge');
  if (badge) {
    const isUrl = (plugin?.mode || feat?.mode) === 'url';
    badge.textContent = isUrl ? '外部网页' : '本地应用';
    badge.className = `app-plugin-mode-pill ${isUrl ? 'is-url' : 'is-local'}`;
  }

  const inSlot = state.rightSidebarSlots.includes(featureId);
  $('btnPinAppPluginToRightSlot')?.classList.toggle('hidden', inSlot || !feat);
  $('btnOpenActiveAppPluginDir')?.classList.toggle('hidden', !plugin || plugin.mode === 'url');
  $('btnOpenActiveAppPluginUrl')?.classList.toggle('hidden', !plugin || plugin.mode !== 'url');

  const noticeEl = $('appPluginPaneNotice');
  if (noticeEl) {
    const warns = Array.isArray(plugin?.warnings) ? plugin.warnings : [];
    if (warns.length > 0) {
      noticeEl.textContent = `自动适配提示：${warns[0]}`;
      noticeEl.classList.remove('hidden');
    } else {
      noticeEl.classList.add('hidden');
    }
  }

  const frame = $('appPluginFrame');
  if (!frame) return;
  const targetUrl =
    plugin?.mode === 'url'
      ? plugin.url
      : plugin?.entryUrl
      ? `${plugin.entryUrl}?v=${encodeURIComponent(String(plugin.updatedAt || Date.now()))}`
      : feat?.url || feat?.entryUrl || 'about:blank';

  if (forceReload || frame.dataset.loadedSrc !== targetUrl) {
    frame.dataset.loadedSrc = targetUrl;
    frame.src = targetUrl;
  } else {
    pushThemeToAppPluginFrame();
  }
}

function setRightTab(tabName, { allowTransient = false } = {}) {
  const nextTab = resolveActiveRightTab(tabName, state.rightSidebarSlots, { allowTransient });
  state.rightTab = nextTab;

  const builtInIds = ['changes', 'files', 'tree', 'memo', 'prompts', 'assistant-memory'];
  for (const id of builtInIds) {
    const feat = getFeatureById(id);
    if (!feat) continue;
    const isActive = state.rightTab === feat.id;
    $(feat.tabBtnId)?.classList.toggle('active', isActive);
    $(feat.paneId)?.classList.toggle('hidden', !isActive);
  }

  document.querySelectorAll('[data-dynamic-app-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dynamicAppTab === state.rightTab);
  });

  const isAppTab = state.rightTab.startsWith('app:');
  $('rpPaneAppPlugin')?.classList.toggle('hidden', !isAppTab);

  const memoBtn = $('btnPinMemoToRightSlot');
  if (memoBtn) {
    const isTransientMemo = state.rightTab === 'memo' && !state.rightSidebarSlots.includes('memo');
    memoBtn.classList.toggle('hidden', !isTransientMemo);
  }
  const promptsBtn = $('btnPinPromptsToRightSlot');
  if (promptsBtn) {
    const isTransientPrompts = state.rightTab === 'prompts' && !state.rightSidebarSlots.includes('prompts');
    promptsBtn.classList.toggle('hidden', !isTransientPrompts);
  }
  const amBtn = $('btnPinAssistantMemoryToRightSlot');
  if (amBtn) {
    const isTransientAm =
      state.rightTab === 'assistant-memory' && !state.rightSidebarSlots.includes('assistant-memory');
    amBtn.classList.toggle('hidden', !isTransientAm);
  }
  if (state.rightTab !== 'tree' && state.workTreeExpanded) {
    setWorkTreeExpanded(false);
  }
  if (state.rightTab === 'tree') {
    renderWorkTree();
  } else if (state.rightTab === 'files') {
    renderWorkspaceOutputFiles();
  } else if (state.rightTab === 'memo') {
    renderMemoPanel();
  } else if (state.rightTab === 'prompts') {
    renderPromptTemplatesPanel();
  } else if (state.rightTab === 'assistant-memory') {
    renderAssistantMemoryPanel();
    loadAssistantMemory(isSessionIsolated(state.activeSession) ? null : state.activeSessionId, {
      isolated: isSessionIsolated(state.activeSession)
    });
  } else if (isAppTab) {
    renderAppPluginRuntimePane(state.rightTab);
  }
}

function applyRightSidebarSlots({ autoSwitchTo = null } = {}) {
  state.rightSidebarSlots = sanitizeRightSidebarSlots(state.rightSidebarSlots);

  document.querySelectorAll('[data-dynamic-app-tab]').forEach((el) => el.remove());

  for (const id of ['changes', 'files', 'tree', 'memo', 'prompts', 'assistant-memory']) {
    const feat = getFeatureById(id);
    if (!feat) continue;
    const slotIdx = state.rightSidebarSlots.indexOf(feat.id);
    const inSlot = slotIdx >= 0;
    const tabBtn = $(feat.tabBtnId);
    const quickBtn = $(feat.quickBtnId);
    if (tabBtn) {
      tabBtn.classList.toggle('hidden', !inSlot);
      tabBtn.style.order = inSlot ? String(slotIdx) : '';
    }
    if (quickBtn) {
      quickBtn.classList.toggle('hidden', !inSlot);
      quickBtn.style.order = inSlot ? String(slotIdx) : '';
    }
  }

  const rpTabsEl = document.querySelector('#outputFilesPanel .rp-tabs');
  const quickTabsEl = $('rightCollapsedTabs');
  state.rightSidebarSlots.forEach((slotId, slotIdx) => {
    if (!slotId.startsWith('app:')) return;
    const feat = getFeatureById(slotId);
    if (!feat) return;
    if (rpTabsEl) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rp-tab';
      btn.dataset.dynamicAppTab = feat.id;
      btn.style.order = String(slotIdx);
      btn.title = feat.fullName || feat.name;
      btn.innerHTML = `<span>${escapeHtml(feat.name)}</span>`;
      btn.onclick = () => setRightTab(feat.id, { allowTransient: true });
      rpTabsEl.appendChild(btn);
    }
    if (quickTabsEl) {
      const qBtn = document.createElement('button');
      qBtn.type = 'button';
      qBtn.className = 'rp-tab';
      qBtn.dataset.dynamicAppTab = feat.id;
      qBtn.style.order = String(slotIdx);
      qBtn.title = `展开右侧面板：${feat.fullName || feat.name}`;
      qBtn.innerHTML = `<span>${escapeHtml(feat.name)}</span>`;
      qBtn.onclick = () => {
        setRightCollapsed(false);
        setRightTab(feat.id, { allowTransient: true });
      };
      quickTabsEl.appendChild(qBtn);
    }
  });

  const targetTab = autoSwitchTo || resolveActiveRightTab(state.rightTab, state.rightSidebarSlots, { allowTransient: true });
  setRightTab(targetTab, { allowTransient: true });
  renderFeatureHub();
}

function replaceRightSlotAndOpen(slotIndex, nextFeatureId) {
  const feat = getFeatureById(nextFeatureId);
  if (!feat || !feat.assignableToRightSidebar) return;
  const prevId = state.rightSidebarSlots[slotIndex];
  const prevFeat = getFeatureById(prevId);
  state.rightSidebarSlots = replaceRightSidebarSlot(state.rightSidebarSlots, slotIndex, feat.id);
  saveRightSidebarSlots();
  applyRightSidebarSlots({ autoSwitchTo: feat.id });
  setRightCollapsed(false);
  if (prevId !== feat.id) {
    toast('右侧边栏已更新', `槽位 ${slotIndex + 1}：已用「${feat.name}」替换「${prevFeat?.name || prevId}」`);
  }
}

function openFeatureModule(featureId) {
  const feat = getFeatureById(featureId);
  if (!feat) return;
  if (feat.status !== 'ready' || !feat.assignableToRightSidebar) {
    toast('功能规划中', `「${feat.name}」将在后续版本补全接入`);
    return;
  }
  closeAllPopovers();
  setRightCollapsed(false);
  setRightTab(feat.id, { allowTransient: true });
}

const FEATURE_HUB_ICONS = {
  changes:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M3 12h18"/><rect x="3" y="3" width="18" height="18" rx="3"/></svg>',
  files:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  tree:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="12" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.7 7.5 15.3 10.5"/><path d="M15.3 13.5 8.7 16.5"/></svg>',
  memo:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
  prompts:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  'assistant-memory':
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a7 7 0 0 0-7 7c0 2.5 1.3 4.7 3.3 6l.7 3h6l.7-3c2-1.3 3.3-3.5 3.3-6a7 7 0 0 0-7-7z"/><path d="M9 21h6"/></svg>',
  default:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>'
};

const FEATURE_HUB_SHORT_DESC = {
  changes: '源码修改与 Diff 预览',
  files: '工作区文档与产物浏览',
  tree: '多 Agent 执行流程图',
  memo: '待办、灵感与排错备忘',
  prompts: '前置约束与提示词模板',
  'assistant-memory': '助手习惯与需求清单总结'
};

function renderFeatureHub() {
  const slotsBar = $('featureHubSlotsBar');
  const catalogEl = $('featureHubCatalog');
  const soonFooterEl = $('featureHubSoonFooter');
  if (!slotsBar || !catalogEl) return;

  slotsBar.innerHTML = '';
  state.rightSidebarSlots.forEach((slotFeatId, idx) => {
    const feat = getFeatureById(slotFeatId);
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'fh-slot-pill';
    pill.title = `右侧栏槽位 ${idx + 1} · 点击直接打开`;
    pill.innerHTML = `<span class="fh-slot-num">${idx + 1}</span><span class="fh-slot-name">${escapeHtml(feat?.name || slotFeatId)}</span>`;
    pill.addEventListener('click', () => openFeatureModule(slotFeatId));
    slotsBar.appendChild(pill);
  });

  const openMemoCount = state.memos.filter((m) => !m.done).length;
  const activePromptCount = state.promptTemplates.filter((t) => t.active).length;
  const allFeatures = getAllFeatures();
  const readyFeatures = allFeatures.filter((f) => f.status === 'ready');
  const soonFeatures = allFeatures.filter((f) => f.status !== 'ready');

  catalogEl.innerHTML = '';
  for (const feat of readyFeatures) {
    const slotIdx = state.rightSidebarSlots.indexOf(feat.id);
    const isInRight = slotIdx >= 0;

    const row = document.createElement('div');
    row.className = `fh-row${isInRight ? ' is-slotted' : ''}`;
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.title = feat.desc || feat.name;

    let badgeHtml = '';
    if (feat.id === 'memo' && openMemoCount > 0) {
      badgeHtml = `<span class="fh-count-badge">${openMemoCount}</span>`;
    } else if (feat.id === 'prompts' && activePromptCount > 0) {
      badgeHtml = `<span class="fh-count-badge">${activePromptCount} 生效</span>`;
    }

    const iconSvg = FEATURE_HUB_ICONS[feat.id] || FEATURE_HUB_ICONS.default;
    const shortDesc = FEATURE_HUB_SHORT_DESC[feat.id] || feat.desc || '';
    const slotButtonsHtml = state.rightSidebarSlots
      .map((_, i) => {
        const isHere = slotIdx === i;
        const btnTitle = isHere ? `当前在槽位 ${i + 1} · 点击打开` : `固定到右侧栏槽位 ${i + 1}`;
        return `<button type="button" class="fh-slot-btn${isHere ? ' is-active' : ''}" data-fh-slot="${i}" title="${btnTitle}">${i + 1}</button>`;
      })
      .join('');

    row.innerHTML = `
      <span class="fh-row-icon">${iconSvg}</span>
      <div class="fh-row-info">
        <div class="fh-row-title"><span>${escapeHtml(feat.name)}</span>${badgeHtml}</div>
        <div class="fh-row-desc">${escapeHtml(shortDesc)}</div>
      </div>
      <div class="fh-slot-seg" role="group" aria-label="右侧栏槽位">${slotButtonsHtml}</div>
    `;

    row.addEventListener('click', () => openFeatureModule(feat.id));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openFeatureModule(feat.id);
      }
    });
    row.querySelectorAll('[data-fh-slot]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const targetSlot = Number(btn.dataset.fhSlot);
        if (slotIdx === targetSlot) {
          openFeatureModule(feat.id);
        } else {
          replaceRightSlotAndOpen(targetSlot, feat.id);
        }
      });
    });

    catalogEl.appendChild(row);
  }

  if (soonFooterEl) {
    if (soonFeatures.length > 0) {
      soonFooterEl.textContent = `后续规划：${soonFeatures.map((f) => f.name).join(' · ')}`;
      soonFooterEl.classList.remove('hidden');
    } else {
      soonFooterEl.textContent = '';
      soonFooterEl.classList.add('hidden');
    }
  }
}

function updateMemoBadges() {
  const openCount = state.memos.filter((m) => !m.done).length;
  const totalCount = state.memos.length;
  if ($('memoSummaryText')) {
    $('memoSummaryText').textContent = `${openCount} 条待办 · 共 ${totalCount} 条`;
  }
  for (const id of ['memoTabCount', 'quickMemoCount', 'featureHubMemoBadge']) {
    const el = $(id);
    if (!el) continue;
    el.textContent = String(openCount);
    el.classList.toggle('hidden', openCount === 0);
  }
}

function renderMemoPanel() {
  updateMemoBadges();
  const listEl = $('memoList');
  if (!listEl) return;

  $('memoCategoryChips')?.querySelectorAll('[data-memo-cat]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.memoCat === state.memoCategory);
  });
  $('memoFilters')?.querySelectorAll('[data-memo-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.memoFilter === state.memoFilter);
  });

  const items = filterAndSortMemos(state.memos, {
    filter: state.memoFilter,
    query: state.memoQuery
  });

  listEl.innerHTML = '';
  if (items.length === 0) {
    listEl.innerHTML =
      '<div class="small muted" style="padding:18px 8px; text-align:center;">暂无匹配的备忘录。<br/>可在上方记录待办、思路或调试要点。</div>';
    return;
  }

  for (const item of items) {
    const isEditing = state.editingMemoId === item.id;
    const catLabel = MEMO_CATEGORY_LABELS[item.category] || '记录';
    const timeStr = new Date(item.updatedAt || item.createdAt || Date.now()).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

    const card = document.createElement('div');
    card.className = `memo-card${item.pinned ? ' is-pinned' : ''}${item.done ? ' is-done' : ''}`;

    if (isEditing) {
      card.innerHTML = `
        <textarea class="memo-textarea ide-input" rows="3" data-memo-edit-input="1">${escapeHtml(item.content)}</textarea>
        <div class="row-between">
          <span class="small muted">${escapeHtml(catLabel)}</span>
          <div class="row-gap-xs">
            <button type="button" class="swb-btn" data-memo-edit-cancel="1">取消</button>
            <button type="button" class="btn-primary-xs" data-memo-edit-save="1">保存</button>
          </div>
        </div>
      `;
      const editInput = card.querySelector('[data-memo-edit-input]');
      card.querySelector('[data-memo-edit-cancel]')?.addEventListener('click', () => {
        state.editingMemoId = null;
        renderMemoPanel();
      });
      card.querySelector('[data-memo-edit-save]')?.addEventListener('click', () => {
        const nextText = editInput?.value?.trim() || '';
        if (!nextText) {
          toast('内容不能为空', '', 'warn');
          return;
        }
        state.memos = updateMemoItem(state.memos, item.id, { content: nextText });
        state.editingMemoId = null;
        saveLocalMemos();
        renderMemoPanel();
        renderFeatureHub();
      });
      listEl.appendChild(card);
      continue;
    }

    card.innerHTML = `
      <div class="memo-card-head">
        <label class="memo-check-wrap" title="${item.done ? '标为未完成' : '标为已完成'}">
          <input type="checkbox" class="memo-check" ${item.done ? 'checked' : ''} />
          <span class="memo-cat-badge is-cat-${escapeHtml(item.category)}">${escapeHtml(catLabel)}</span>
        </label>
        <span class="memo-time">${escapeHtml(timeStr)}</span>
        <div class="memo-card-actions">
          <button type="button" class="icon-xs${item.pinned ? ' is-pin-active' : ''}" data-memo-pin="1" title="${item.pinned ? '取消置顶' : '置顶'}">📌</button>
          <button type="button" class="icon-xs" data-memo-send="1" title="填入对话输入框">↗</button>
          <button type="button" class="icon-xs" data-memo-edit="1" title="编辑">✎</button>
          <button type="button" class="icon-xs" data-memo-del="1" title="删除">✕</button>
        </div>
      </div>
      <div class="memo-card-body">${escapeHtml(item.content)}</div>
      ${item.sessionTitle ? `<div class="memo-card-session">来源：${escapeHtml(item.sessionTitle)}</div>` : ''}
    `;

    card.querySelector('.memo-check')?.addEventListener('change', () => {
      state.memos = toggleMemoDone(state.memos, item.id);
      saveLocalMemos();
      renderMemoPanel();
      renderFeatureHub();
    });
    card.querySelector('[data-memo-pin]')?.addEventListener('click', () => {
      state.memos = toggleMemoPin(state.memos, item.id);
      saveLocalMemos();
      renderMemoPanel();
    });
    card.querySelector('[data-memo-send]')?.addEventListener('click', () => {
      const input = $('promptInput');
      if (input) {
        const prefix = input.value.trim() ? `${input.value}\n` : '';
        input.value = `${prefix}${item.content}`;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        toast('已填入对话输入框');
      }
    });
    card.querySelector('[data-memo-edit]')?.addEventListener('click', () => {
      state.editingMemoId = item.id;
      renderMemoPanel();
    });
    card.querySelector('[data-memo-del]')?.addEventListener('click', () => {
      state.memos = deleteMemoItem(state.memos, item.id);
      saveLocalMemos();
      renderMemoPanel();
      renderFeatureHub();
    });

    listEl.appendChild(card);
  }
}

function submitQuickMemo() {
  const input = $('memoQuickInput');
  const text = input?.value?.trim() || '';
  if (!text) {
    toast('请输入备忘录内容', '', 'warn');
    input?.focus();
    return;
  }
  const sessionTitle = state.activeSession ? getSessionDisplayTitle(state.activeSession) : '';
  const created = createMemoItem({
    content: text,
    category: state.memoCategory,
    sessionTitle
  });
  if (!created) return;
  state.memos = [created, ...state.memos];
  saveLocalMemos();
  if (input) input.value = '';
  renderMemoPanel();
  renderFeatureHub();
}

function updatePromptTemplateBadges() {
  const activeCount = state.promptTemplates.filter((t) => t.active).length;
  const totalCount = state.promptTemplates.length;
  if ($('promptsSummaryText')) {
    $('promptsSummaryText').textContent = `${activeCount} 条生效 · 共 ${totalCount} 条`;
  }
  for (const id of ['promptsTabCount', 'quickPromptsCount']) {
    const el = $(id);
    if (!el) continue;
    el.textContent = String(activeCount);
    el.classList.toggle('hidden', activeCount === 0);
  }
}

function renderComposerActivePrompts() {
  const strip = $('composerActivePromptsStrip');
  if (!strip) return;
  const activeItems = state.promptTemplates.filter((t) => t.active && String(t.content || '').trim());
  if (activeItems.length === 0) {
    strip.innerHTML = '';
    strip.classList.add('hidden');
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = '';
  for (const item of activeItems) {
    const catLabel = PROMPT_CATEGORY_LABELS[item.category] || '规范';
    const pill = document.createElement('span');
    pill.className = 'composer-active-prompt-pill';
    pill.title = `[${catLabel}] ${item.title}\n${item.content}`;
    pill.innerHTML = `
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
      <span>${escapeHtml(item.title)}</span>
      <button type="button" class="composer-active-prompt-close" title="停用此模板">×</button>
    `;
    pill.querySelector('.composer-active-prompt-close')?.addEventListener('click', () => {
      state.promptTemplates = togglePromptTemplateActive(state.promptTemplates, item.id);
      saveLocalPromptTemplates();
      renderPromptTemplatesPanel();
      renderComposerActivePrompts();
      renderFeatureHub();
    });
    strip.appendChild(pill);
  }
}

function renderPromptTemplatesPanel() {
  updatePromptTemplateBadges();
  $('promptTplComposer')?.classList.toggle('hidden', !state.promptComposerOpen);
  if ($('btnTogglePromptComposer')) {
    $('btnTogglePromptComposer').textContent = state.promptComposerOpen ? '收起新建' : '+ 新建';
  }
  $('promptTplCategoryChips')?.querySelectorAll('[data-pt-cat]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ptCat === state.promptTplCategory);
  });
  $('promptTplFilters')?.querySelectorAll('[data-pt-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ptFilter === state.promptTplFilter);
  });

  const listEl = $('promptTplList');
  if (!listEl) return;

  const items = filterAndSortPromptTemplates(state.promptTemplates, {
    filter: state.promptTplFilter,
    query: state.promptTplQuery
  });

  listEl.innerHTML = '';
  if (items.length === 0) {
    listEl.innerHTML =
      '<div class="small muted" style="padding:18px 8px; text-align:center;">暂无匹配的提示词模板。<br/>可点击右上角「+ 新建」或「恢复默认」。</div>';
    return;
  }

  for (const item of items) {
    const isEditing = state.editingPromptTplId === item.id;
    const catLabel = PROMPT_CATEGORY_LABELS[item.category] || '系统提示';
    const card = document.createElement('div');
    card.className = `pt-card${item.pinned ? ' is-pinned' : ''}${item.active ? ' is-active' : ''}`;

    if (isEditing) {
      const catOptions = PROMPT_CATEGORIES.map(
        (cat) =>
          `<option value="${cat}"${item.category === cat ? ' selected' : ''}>${escapeHtml(PROMPT_CATEGORY_LABELS[cat] || cat)}</option>`
      ).join('');
      card.innerHTML = `
        <input class="ide-input" data-pt-edit-title="1" value="${escapeHtml(item.title)}" placeholder="模板标题..." />
        <textarea class="memo-textarea ide-input" rows="4" data-pt-edit-content="1" placeholder="提示词模板正文...">${escapeHtml(item.content)}</textarea>
        <div class="row-between">
          <select class="ide-input pt-edit-select" data-pt-edit-cat="1">${catOptions}</select>
          <div class="row-gap-xs">
            <button type="button" class="swb-btn" data-pt-edit-cancel="1">取消</button>
            <button type="button" class="btn-primary-xs" data-pt-edit-save="1">保存</button>
          </div>
        </div>
      `;
      const titleInput = card.querySelector('[data-pt-edit-title]');
      const contentInput = card.querySelector('[data-pt-edit-content]');
      const catSelect = card.querySelector('[data-pt-edit-cat]');
      card.querySelector('[data-pt-edit-cancel]')?.addEventListener('click', () => {
        state.editingPromptTplId = null;
        renderPromptTemplatesPanel();
      });
      card.querySelector('[data-pt-edit-save]')?.addEventListener('click', () => {
        const nextTitle = titleInput?.value?.trim() || '';
        const nextContent = contentInput?.value?.trim() || '';
        if (!nextTitle || !nextContent) {
          toast('标题和内容均不能为空', '', 'warn');
          return;
        }
        state.promptTemplates = updatePromptTemplate(state.promptTemplates, item.id, {
          title: nextTitle,
          content: nextContent,
          category: catSelect?.value || item.category
        });
        state.editingPromptTplId = null;
        saveLocalPromptTemplates();
        renderPromptTemplatesPanel();
        renderComposerActivePrompts();
        renderFeatureHub();
      });
      listEl.appendChild(card);
      continue;
    }

    card.innerHTML = `
      <div class="pt-card-head">
        <div class="pt-card-title-row">
          <span class="pt-cat-badge is-cat-${escapeHtml(item.category)}">${escapeHtml(catLabel)}</span>
          <strong class="pt-card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</strong>
        </div>
        <div class="pt-card-actions">
          <button type="button" class="icon-xs${item.pinned ? ' is-pin-active' : ''}" data-pt-pin="1" title="${item.pinned ? '取消置顶' : '置顶'}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>
          </button>
          <button type="button" class="icon-xs" data-pt-copy="1" title="复制模板内容">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          </button>
          <button type="button" class="icon-xs" data-pt-edit="1" title="编辑">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
          </button>
          <button type="button" class="icon-xs" data-pt-del="1" title="删除">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </div>
      <div class="pt-card-body">${escapeHtml(item.content)}</div>
      <div class="pt-card-foot">
        <button type="button" class="pt-active-toggle${item.active ? ' is-on' : ''}" data-pt-active="1" title="启用后将在每次发送任务时自动附带为前置约束">${item.active ? '✓ 生效中' : '设为前置规范'}</button>
        <button type="button" class="pt-insert-btn" data-pt-insert="1" title="将此模板内容填入对话输入框">填入输入框 ↗</button>
      </div>
    `;

    card.querySelector('[data-pt-pin]')?.addEventListener('click', () => {
      state.promptTemplates = togglePromptTemplatePin(state.promptTemplates, item.id);
      saveLocalPromptTemplates();
      renderPromptTemplatesPanel();
    });
    card.querySelector('[data-pt-copy]')?.addEventListener('click', () => {
      copyTextWithToast(item.content, '已复制提示词模板');
    });
    card.querySelector('[data-pt-edit]')?.addEventListener('click', () => {
      state.editingPromptTplId = item.id;
      renderPromptTemplatesPanel();
    });
    card.querySelector('[data-pt-del]')?.addEventListener('click', () => {
      state.promptTemplates = deletePromptTemplate(state.promptTemplates, item.id);
      saveLocalPromptTemplates();
      renderPromptTemplatesPanel();
      renderComposerActivePrompts();
      renderFeatureHub();
    });
    card.querySelector('[data-pt-active]')?.addEventListener('click', () => {
      state.promptTemplates = togglePromptTemplateActive(state.promptTemplates, item.id);
      saveLocalPromptTemplates();
      renderPromptTemplatesPanel();
      renderComposerActivePrompts();
      renderFeatureHub();
    });
    card.querySelector('[data-pt-insert]')?.addEventListener('click', () => {
      const input = $('promptInput');
      if (input) {
        const prefix = input.value.trim() ? `${input.value}\n\n` : '';
        input.value = `${prefix}${item.content}`;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        toast('已填入对话输入框', item.title);
      }
    });

    listEl.appendChild(card);
  }
}

function submitQuickPromptTemplate() {
  const titleEl = $('promptTplTitleInput');
  const contentEl = $('promptTplContentInput');
  const title = titleEl?.value?.trim() || '';
  const content = contentEl?.value?.trim() || '';
  if (!title) {
    toast('请输入模板标题', '', 'warn');
    titleEl?.focus();
    return;
  }
  if (!content) {
    toast('请输入提示词内容', '', 'warn');
    contentEl?.focus();
    return;
  }
  const created = createPromptTemplate({
    title,
    content,
    category: state.promptTplCategory
  });
  if (!created) return;
  state.promptTemplates = [created, ...state.promptTemplates];
  saveLocalPromptTemplates();
  if (titleEl) titleEl.value = '';
  if (contentEl) contentEl.value = '';
  state.promptComposerOpen = false;
  renderPromptTemplatesPanel();
  renderComposerActivePrompts();
  renderFeatureHub();
  toast('已保存提示词模板', created.title);
}

try {
  const savedLayout = JSON.parse(localStorage.getItem('dsh_ide_layout') || '{}');
  const prefs = state.generalPrefs || DEFAULT_GENERAL_PREFS;
  const hasSavedLeft = typeof savedLayout.leftCollapsed === 'boolean';
  const hasSavedRight = typeof savedLayout.rightCollapsed === 'boolean';
  layoutState.userLeftCollapsed = hasSavedLeft ? savedLayout.leftCollapsed : false;
  layoutState.userRightCollapsed = hasSavedRight ? savedLayout.rightCollapsed : !prefs.codeWorkView;
} catch {
  layoutState.userLeftCollapsed = false;
  layoutState.userRightCollapsed = true;
}
layoutState.leftCollapsed = layoutState.userLeftCollapsed;
layoutState.rightCollapsed = layoutState.userRightCollapsed;
applySidebarDomState({ persist: false });
syncResponsiveLayout();

function resolveEffectiveTheme(themePref) {
  if (themePref === 'light' || themePref === 'dark') return themePref;
  return window.matchMedia?.('(prefers-color-scheme: light)')?.matches ? 'light' : 'dark';
}

function applyGeneralPrefs({ syncLayout = false } = {}) {
  const p = state.generalPrefs || DEFAULT_GENERAL_PREFS;
  const root = document.documentElement;
  const resolvedTheme = resolveEffectiveTheme(p.theme);
  const prevTheme = root.getAttribute('data-theme');
  if (prevTheme && prevTheme !== resolvedTheme) {
    root.classList.add('is-theme-switching');
  }
  root.setAttribute('data-theme', resolvedTheme);
  if (document.body) document.body.setAttribute('data-theme', resolvedTheme);
  root.style.colorScheme = resolvedTheme;
  root.style.setProperty('--chat-font-size', `${p.fontSize || 14}px`);
  root.setAttribute('data-step-display', p.stepDisplay || 'detailed');
  root.setAttribute('data-collapsed-replies', p.collapsedReplies || 'all');
  root.setAttribute('data-code-work-view', p.codeWorkView ? 'on' : 'off');
  root.setAttribute('data-perf-display', p.perfDisplay || 'detailed');
  if (prevTheme && prevTheme !== resolvedTheme) {
    void root.offsetHeight;
    requestAnimationFrame(() => root.classList.remove('is-theme-switching'));
  }
  if (p.stepCollapseTiming === 'always') {
    setTaskStepsCollapsed(true);
  } else if (p.stepCollapseTiming === 'never') {
    setTaskStepsCollapsed(false);
  }
  if (syncLayout) {
    setRightCollapsed(!p.codeWorkView);
  }
  pushThemeToAppPluginFrame(resolvedTheme);
  if (window.dshDesktopWindow && typeof window.dshDesktopWindow.setTheme === 'function') {
    window.dshDesktopWindow.setTheme(resolvedTheme);
  }
}

applyGeneralPrefs({ syncLayout: false });

window.matchMedia?.('(prefers-color-scheme: light)')?.addEventListener?.('change', () => {
  if (state.generalPrefs?.theme === 'system') {
    applyGeneralPrefs();
  }
});

function closeWebPreviewModal() {
  $('modalWebPreview')?.classList.add('hidden');
  if ($('webPreviewFrame')) {
    $('webPreviewFrame').src = 'about:blank';
  }
  state.pendingPreviewUrl = '';
}

function openWebPreviewLink(url) {
  const cleanUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) return;
  const mode = state.generalPrefs?.linkOpenMode || 'in_app_sidebar';
  if (mode === 'in_app_sidebar' && $('modalWebPreview') && $('webPreviewFrame')) {
    state.pendingPreviewUrl = cleanUrl;
    if ($('webPreviewUrl')) $('webPreviewUrl').textContent = cleanUrl;
    $('webPreviewFrame').src = cleanUrl;
    $('modalWebPreview').classList.remove('hidden');
    return;
  }
  window.open(cleanUrl, '_blank', 'noopener,noreferrer');
}

$('modalWebPreview')?.addEventListener('click', (e) => {
  if (e.target === $('modalWebPreview')) closeWebPreviewModal();
});

$('chatStream')?.addEventListener('click', (e) => {
  const link = e.target.closest('a.md-link');
  if (!link) return;
  e.preventDefault();
  openWebPreviewLink(link.dataset.mdHref || link.getAttribute('href'));
});

$('btnWebPreviewExternal')?.addEventListener('click', () => {
  if (state.pendingPreviewUrl) {
    window.open(state.pendingPreviewUrl, '_blank', 'noopener,noreferrer');
  }
});

$('btnToggleLeft').onclick = () => setLeftCollapsed(!isLeftCollapsed());
$('edgeToggleLeft').onclick = () => setLeftCollapsed(!isLeftCollapsed());
$('btnRailSessions').onclick = () => setLeftCollapsed(false);
$('btnRailCompletedArchive')?.addEventListener('click', () => {
  setLeftCollapsed(false);
  setCompletedDrawerOpen(true);
});
$('btnToggleCompletedDrawer')?.addEventListener('click', () => {
  setCompletedDrawerOpen(!state.completedDrawerOpen);
});
$('btnPickCompletedArchiveRoot')?.addEventListener('click', () => chooseCompletedArchiveRootAction());
$('btnChooseCompletedArchivePath')?.addEventListener('click', () => chooseCompletedArchiveRootAction());
$('btnRevealCompletedArchiveRoot')?.addEventListener('click', () => {
  openCompletedArchivePathInExplorer(state.completedArchiveRoot);
});
$('btnOpenCompletedArchiveDir')?.addEventListener('click', () => {
  openCompletedArchivePathInExplorer(state.completedArchiveRoot);
});
renderCompletedArchivePathUi();

$('btnToggleRight').onclick = () => setRightCollapsed(!$('outputFilesPanel').classList.contains('hidden'));
$('edgeToggleRight').onclick = () => setRightCollapsed(!$('outputFilesPanel').classList.contains('hidden'));
$('btnCollapseRight').onclick = () => setRightCollapsed(true);
$('btnToggleWorkTreeExpand')?.addEventListener('click', () => setWorkTreeExpanded(!state.workTreeExpanded));
$('btnRightTabChanges').onclick = () => setRightTab('changes');
$('btnRightTabFiles').onclick = () => setRightTab('files');
$('btnRightTabTree').onclick = () => setRightTab('tree');
$('btnRightTabMemo')?.addEventListener('click', () => setRightTab('memo', { allowTransient: true }));
$('btnRightTabPrompts')?.addEventListener('click', () => setRightTab('prompts', { allowTransient: true }));
$('btnQuickTabChanges').onclick = () => { setRightCollapsed(false); setRightTab('changes'); };
$('btnQuickTabFiles').onclick = () => { setRightCollapsed(false); setRightTab('files'); };
$('btnQuickTabTree').onclick = () => { setRightCollapsed(false); setRightTab('tree'); };
$('btnQuickTabMemo')?.addEventListener('click', () => {
  setRightCollapsed(false);
  setRightTab('memo', { allowTransient: true });
});
$('btnQuickTabPrompts')?.addEventListener('click', () => {
  setRightCollapsed(false);
  setRightTab('prompts', { allowTransient: true });
});
$('btnRightTabAssistantMemory')?.addEventListener('click', () => setRightTab('assistant-memory', { allowTransient: true }));
$('btnQuickTabAssistantMemory')?.addEventListener('click', () => {
  setRightCollapsed(false);
  setRightTab('assistant-memory', { allowTransient: true });
});
$('btnPinAssistantMemoryToRightSlot')?.addEventListener('click', () => {
  replaceRightSlotAndOpen(state.rightSidebarSlots.length - 1, 'assistant-memory');
});

$('btnOpenFeatureHub')?.addEventListener('click', (e) => {
  e.stopPropagation();
  renderFeatureHub();
  togglePopover('featureHubPopover');
});
$('featureHubPopover')?.addEventListener('click', (e) => e.stopPropagation());
$('btnResetRightSlots')?.addEventListener('click', () => {
  state.rightSidebarSlots = [...DEFAULT_RIGHT_SIDEBAR_SLOTS];
  saveRightSidebarSlots();
  applyRightSidebarSlots({ autoSwitchTo: state.rightSidebarSlots[0] });
  toast('已恢复右侧边栏默认展示', '变更文件 / 文件输出 / 工作树');
});

$('btnAddMemo')?.addEventListener('click', submitQuickMemo);
$('memoQuickInput')?.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    submitQuickMemo();
  }
});
$('memoCategoryChips')?.querySelectorAll('[data-memo-cat]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.memoCategory = btn.dataset.memoCat || 'todo';
    renderMemoPanel();
  });
});
$('memoFilters')?.querySelectorAll('[data-memo-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.memoFilter = btn.dataset.memoFilter || 'all';
    renderMemoPanel();
  });
});
$('memoSearchInput')?.addEventListener('input', (e) => {
  state.memoQuery = e.target.value || '';
  renderMemoPanel();
});
$('btnPinMemoToRightSlot')?.addEventListener('click', () => {
  replaceRightSlotAndOpen(state.rightSidebarSlots.length - 1, 'memo');
});

$('btnTogglePromptComposer')?.addEventListener('click', () => {
  state.promptComposerOpen = !state.promptComposerOpen;
  renderPromptTemplatesPanel();
  if (state.promptComposerOpen) {
    setTimeout(() => $('promptTplTitleInput')?.focus(), 20);
  }
});
$('btnCancelPromptComposer')?.addEventListener('click', () => {
  state.promptComposerOpen = false;
  renderPromptTemplatesPanel();
});
$('btnAddPromptTpl')?.addEventListener('click', submitQuickPromptTemplate);
$('promptTplContentInput')?.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    submitQuickPromptTemplate();
  }
});
$('btnRestoreDefaultPrompts')?.addEventListener('click', () => {
  const before = state.promptTemplates.length;
  state.promptTemplates = restoreDefaultPromptTemplates(state.promptTemplates);
  const added = state.promptTemplates.length - before;
  saveLocalPromptTemplates();
  renderPromptTemplatesPanel();
  renderComposerActivePrompts();
  renderFeatureHub();
  toast(added > 0 ? '已恢复内置提示词模板' : '内置模板已完整', added > 0 ? `补充了 ${added} 条默认模板` : '无需重复补充');
});
$('promptTplCategoryChips')?.querySelectorAll('[data-pt-cat]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.promptTplCategory = btn.dataset.ptCat || 'system';
    renderPromptTemplatesPanel();
  });
});
$('promptTplFilters')?.querySelectorAll('[data-pt-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.promptTplFilter = btn.dataset.ptFilter || 'all';
    renderPromptTemplatesPanel();
  });
});
$('promptTplSearchInput')?.addEventListener('input', (e) => {
  state.promptTplQuery = e.target.value || '';
  renderPromptTemplatesPanel();
});
$('btnPinPromptsToRightSlot')?.addEventListener('click', () => {
  replaceRightSlotAndOpen(state.rightSidebarSlots.length - 1, 'prompts');
});
$('btnUnlockIsolatedSession')?.addEventListener('click', () => {
  if (state.activeSession) toggleSessionIsolation(state.activeSession);
});

const AM_HABIT_CAT_LABELS = { language: '语言', style: '风格', workflow: '流程', other: '其他' };

async function loadAssistantMemory(sessionId = state.activeSessionId, { isolated = false } = {}) {
  const effectiveIsolated = isolated || isSessionIsolated(state.activeSession);
  const targetSid = effectiveIsolated ? null : sessionId || null;
  try {
    const res = await rpc(ACTIONS.ASSISTANT_MEMORY_GET, { sessionId: targetSid });
    state.assistantMemory.habits = Array.isArray(res?.habits) ? res.habits : [];
    state.assistantMemory.requirements = targetSid && Array.isArray(res?.requirements) ? res.requirements : [];
    state.assistantMemory.sessionId = targetSid;
    state.assistantMemory.isolated = effectiveIsolated;
    renderAssistantMemoryPanel();
  } catch {
    renderAssistantMemoryPanel();
  }
}

function renderAssistantMemoryPanel() {
  const am = state.assistantMemory;
  const habits = Array.isArray(am.habits) ? am.habits : [];
  const reqs = Array.isArray(am.requirements) ? am.requirements : [];
  const enabledHabitsCount = habits.filter((h) => h.enabled !== false).length;
  const activeReqsCount = reqs.filter((r) => r.status === 'active').length;
  const deprecatedReqsCount = reqs.filter((r) => r.status === 'deprecated').length;
  const badgeTotal = enabledHabitsCount + activeReqsCount;

  for (const countEl of [$('assistantMemoryTabCount'), $('quickAssistantMemoryCount')]) {
    if (!countEl) continue;
    countEl.textContent = String(badgeTotal);
    countEl.classList.toggle('hidden', badgeTotal === 0);
  }
  if ($('assistantMemorySummaryText')) {
    $('assistantMemorySummaryText').textContent =
      deprecatedReqsCount > 0
        ? `${enabledHabitsCount} 习惯 · ${activeReqsCount} 生效 / ${deprecatedReqsCount} 废除`
        : `${enabledHabitsCount} 习惯 · ${activeReqsCount} 生效`;
  }

  $('habitComposer')?.classList.toggle('hidden', !am.habitComposerOpen);
  $('reqComposer')?.classList.toggle('hidden', !am.reqComposerOpen);
  $('assistantReqFilters')?.querySelectorAll('[data-am-req-filter]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.amReqFilter || 'all') === am.reqFilter);
  });

  const query = String(am.query || '').trim().toLowerCase();

  const habitsEl = $('assistantHabitsList');
  if (habitsEl) {
    const visibleHabits = habits.filter((h) => {
      if (!query) return true;
      return `${h.content} ${AM_HABIT_CAT_LABELS[h.category] || ''}`.toLowerCase().includes(query);
    });
    if (visibleHabits.length === 0) {
      habitsEl.innerHTML = `<div class="am-empty">${habits.length === 0 ? '暂无全局习惯（例如“全程英语对话”会自动记入或点击上方快捷添加）' : '无匹配的习惯条目'}</div>`;
    } else {
      habitsEl.innerHTML = visibleHabits
        .map((h) => {
          const isEditing = am.editingHabitId === h.id;
          const catLabel = AM_HABIT_CAT_LABELS[h.category] || '其他';
          const srcLabel = h.source === 'manual' ? '手动' : '自动';
          const checkedAttr = h.enabled !== false ? 'checked' : '';
          return `
            <div class="am-card ${h.enabled === false ? 'is-disabled' : ''}" data-habit-id="${escapeHtml(h.id)}">
              <div class="am-card-head">
                <label class="switch am-switch" title="${h.enabled !== false ? '点击暂停该习惯' : '点击重新启用'}">
                  <input type="checkbox" class="am-habit-toggle" data-habit-id="${escapeHtml(h.id)}" ${checkedAttr} />
                  <span class="slider"></span>
                </label>
                <span class="am-cat-badge is-cat-${escapeHtml(h.category || 'other')}">${escapeHtml(catLabel)}</span>
                <span class="am-src-badge">${srcLabel}</span>
                <div class="am-card-actions">
                  <button type="button" class="icon-xs" data-am-action="edit-habit" data-habit-id="${escapeHtml(h.id)}" title="编辑习惯">✎</button>
                  <button type="button" class="icon-xs" data-am-action="del-habit" data-habit-id="${escapeHtml(h.id)}" title="删除习惯">✕</button>
                </div>
              </div>
              ${
                isEditing
                  ? `<div class="am-inline-edit">
                      <select class="ide-input am-edit-habit-cat">
                        <option value="language" ${h.category === 'language' ? 'selected' : ''}>语言</option>
                        <option value="style" ${h.category === 'style' ? 'selected' : ''}>风格</option>
                        <option value="workflow" ${h.category === 'workflow' ? 'selected' : ''}>流程</option>
                        <option value="other" ${h.category === 'other' || !h.category ? 'selected' : ''}>其他</option>
                      </select>
                      <input class="ide-input am-edit-habit-text" value="${escapeHtml(h.content)}" />
                      <div class="am-inline-edit-btns">
                        <button type="button" class="swb-btn" data-am-action="cancel-edit-habit">取消</button>
                        <button type="button" class="btn-primary-xs" data-am-action="save-edit-habit" data-habit-id="${escapeHtml(h.id)}">保存</button>
                      </div>
                    </div>`
                  : `<div class="am-card-body">${escapeHtml(h.content)}</div>`
              }
            </div>
          `;
        })
        .join('');
    }
  }

  const reqsEl = $('assistantReqsList');
  if (reqsEl) {
    if (am.isolated) {
      reqsEl.innerHTML = '<div class="am-empty">当前会话已开启隐私隔绝，已暂停读取本会话需求清单</div>';
      return;
    }
    if (!state.activeSessionId) {
      reqsEl.innerHTML = '<div class="am-empty">请先新建或选择一个会话</div>';
      return;
    }
    const visibleReqs = reqs.filter((r) => {
      if (am.reqFilter !== 'all' && r.status !== am.reqFilter) return false;
      if (!query) return true;
      return `${r.title} ${r.detail}`.toLowerCase().includes(query);
    });
    if (visibleReqs.length === 0) {
      reqsEl.innerHTML = `<div class="am-empty">${reqs.length === 0 ? '本会话暂无已提取的需求条目，对话需求助手或点击“+ 新建需求”即可添加' : '当前筛选条件下无需求条目'}</div>`;
    } else {
      reqsEl.innerHTML = visibleReqs
        .map((r) => {
          const isDep = r.status === 'deprecated';
          const isEditing = am.editingReqId === r.id;
          const srcLabel = r.source === 'manual' ? '手动' : '自动';
          const statusBadge = isDep
            ? '<span class="am-status-badge is-deprecated" title="已废除红线：禁止助手恢复或写入 DEV_PROMPT">已废除</span>'
            : '<span class="am-status-badge is-active">生效中</span>';
          return `
            <div class="am-card ${isDep ? 'is-deprecated' : ''}" data-req-id="${escapeHtml(r.id)}">
              <div class="am-card-head">
                ${statusBadge}
                <span class="am-src-badge">${srcLabel}</span>
                <div class="am-card-actions">
                  <button type="button" class="icon-xs" data-am-action="edit-req" data-req-id="${escapeHtml(r.id)}" title="编辑需求">✎</button>
                  <button type="button" class="swb-btn am-dep-btn" data-am-action="${isDep ? 'restore-req' : 'deprecate-req'}" data-req-id="${escapeHtml(r.id)}" title="${isDep ? '恢复为生效需求' : '废除旧需求（红线禁止再引入）'}">${isDep ? '恢复' : '废除'}</button>
                  <button type="button" class="icon-xs" data-am-action="del-req" data-req-id="${escapeHtml(r.id)}" title="彻底删除">✕</button>
                </div>
              </div>
              ${
                isEditing
                  ? `<div class="am-inline-edit">
                      <input class="ide-input am-edit-req-title" value="${escapeHtml(r.title)}" placeholder="需求标题" />
                      <textarea class="memo-textarea ide-input am-edit-req-detail" rows="2" placeholder="需求详细约束">${escapeHtml(r.detail)}</textarea>
                      <div class="am-inline-edit-btns">
                        <button type="button" class="swb-btn" data-am-action="cancel-edit-req">取消</button>
                        <button type="button" class="btn-primary-xs" data-am-action="save-edit-req" data-req-id="${escapeHtml(r.id)}">保存</button>
                      </div>
                    </div>`
                  : `<div class="am-card-title">${escapeHtml(r.title)}</div>
                     ${r.detail && r.detail !== r.title ? `<div class="am-card-body">${escapeHtml(r.detail)}</div>` : ''}`
              }
            </div>
          `;
        })
        .join('');
    }
  }
}

$('btnToggleHabitComposer')?.addEventListener('click', () => {
  state.assistantMemory.habitComposerOpen = !state.assistantMemory.habitComposerOpen;
  renderAssistantMemoryPanel();
  if (state.assistantMemory.habitComposerOpen) $('habitContentInput')?.focus();
});
$('btnCancelHabitComposer')?.addEventListener('click', () => {
  state.assistantMemory.habitComposerOpen = false;
  renderAssistantMemoryPanel();
});
$('btnSaveHabitComposer')?.addEventListener('click', async () => {
  const category = $('habitCategorySelect')?.value || 'other';
  const content = String($('habitContentInput')?.value || '').trim();
  if (!content) {
    toast('请输入习惯内容', '', 'warn');
    return;
  }
  try {
    await rpc(ACTIONS.ASSISTANT_HABIT_UPSERT, { category, content });
    if ($('habitContentInput')) $('habitContentInput').value = '';
    state.assistantMemory.habitComposerOpen = false;
    toast('全局助手习惯已添加');
  } catch (err) {
    toast('添加习惯失败', err?.message || '请稍后重试', 'warn');
  }
});
$('btnQuickHabitEnglish')?.addEventListener('click', async () => {
  try {
    await rpc(ACTIONS.ASSISTANT_HABIT_UPSERT, {
      category: 'language',
      content: '持续使用英语（English）进行对话与回复'
    });
    toast('已启用「全程英语对话」', '后续所有新/旧会话的需求助手都会持续以英文回复');
  } catch (err) {
    toast('添加习惯失败', err?.message || '请稍后重试', 'warn');
  }
});
$('btnQuickHabitOneQ')?.addEventListener('click', async () => {
  try {
    await rpc(ACTIONS.ASSISTANT_HABIT_UPSERT, {
      category: 'workflow',
      content: '澄清需求时每次只问一个最关键问题（一次一问）'
    });
    toast('已启用「一次一问」习惯');
  } catch (err) {
    toast('添加习惯失败', err?.message || '请稍后重试', 'warn');
  }
});

$('btnToggleReqComposer')?.addEventListener('click', () => {
  if (!state.activeSessionId) {
    toast('请先打开一个会话', '', 'warn');
    return;
  }
  state.assistantMemory.reqComposerOpen = !state.assistantMemory.reqComposerOpen;
  renderAssistantMemoryPanel();
  if (state.assistantMemory.reqComposerOpen) $('reqTitleInput')?.focus();
});
$('btnCancelReqComposer')?.addEventListener('click', () => {
  state.assistantMemory.reqComposerOpen = false;
  renderAssistantMemoryPanel();
});
$('btnSaveReqComposer')?.addEventListener('click', async () => {
  if (!state.activeSessionId) return;
  const title = String($('reqTitleInput')?.value || '').trim();
  const detail = String($('reqDetailInput')?.value || '').trim();
  if (!title && !detail) {
    toast('请填写需求标题或详情', '', 'warn');
    return;
  }
  try {
    await rpc(ACTIONS.ASSISTANT_REQ_UPSERT, {
      sessionId: state.activeSessionId,
      title: title || detail.slice(0, 48),
      detail: detail || title
    });
    if ($('reqTitleInput')) $('reqTitleInput').value = '';
    if ($('reqDetailInput')) $('reqDetailInput').value = '';
    state.assistantMemory.reqComposerOpen = false;
    toast('需求已加入当前会话清单');
  } catch (err) {
    toast('保存需求失败', err?.message || '请稍后重试', 'warn');
  }
});

$('assistantReqFilters')?.querySelectorAll('[data-am-req-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.assistantMemory.reqFilter = btn.dataset.amReqFilter || 'all';
    renderAssistantMemoryPanel();
  });
});
$('assistantMemorySearchInput')?.addEventListener('input', (e) => {
  state.assistantMemory.query = e.target.value || '';
  renderAssistantMemoryPanel();
});
$('btnConsolidateAssistantMemory')?.addEventListener('click', async () => {
  try {
    const targetSid = isSessionIsolated(state.activeSession) ? null : state.activeSessionId;
    const res = await rpc(ACTIONS.ASSISTANT_MEMORY_CONSOLIDATE, { sessionId: targetSid });
    toast(
      '需求记忆已整理',
      `合并重复习惯 ${res?.removedHabits || 0} 条、重复需求 ${res?.removedReqs || 0} 条`
    );
  } catch (err) {
    toast('整理失败', err?.message || '请稍后重试', 'warn');
  }
});

$('rpPaneAssistantMemory')?.addEventListener('change', async (e) => {
  const toggle = e.target.closest('.am-habit-toggle');
  if (!toggle) return;
  const habitId = toggle.dataset.habitId;
  const cur = (state.assistantMemory.habits || []).find((h) => h.id === habitId);
  if (!cur) return;
  try {
    await rpc(ACTIONS.ASSISTANT_HABIT_UPSERT, {
      id: cur.id,
      category: cur.category,
      content: cur.content,
      enabled: Boolean(toggle.checked)
    });
  } catch (err) {
    toast('更新习惯状态失败', err?.message || '请稍后重试', 'warn');
    renderAssistantMemoryPanel();
  }
});

$('rpPaneAssistantMemory')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-am-action]');
  if (!btn) return;
  const action = btn.dataset.amAction;
  const habitId = btn.dataset.habitId;
  const reqId = btn.dataset.reqId;

  if (action === 'edit-habit' && habitId) {
    state.assistantMemory.editingHabitId = habitId;
    renderAssistantMemoryPanel();
    return;
  }
  if (action === 'cancel-edit-habit') {
    state.assistantMemory.editingHabitId = null;
    renderAssistantMemoryPanel();
    return;
  }
  if (action === 'save-edit-habit' && habitId) {
    const card = btn.closest('.am-card');
    const category = card?.querySelector('.am-edit-habit-cat')?.value || 'other';
    const content = String(card?.querySelector('.am-edit-habit-text')?.value || '').trim();
    if (!content) {
      toast('习惯内容不能为空', '', 'warn');
      return;
    }
    try {
      state.assistantMemory.editingHabitId = null;
      await rpc(ACTIONS.ASSISTANT_HABIT_UPSERT, { id: habitId, category, content });
      toast('习惯已更新');
    } catch (err) {
      toast('保存失败', err?.message || '请稍后重试', 'warn');
    }
    return;
  }
  if (action === 'del-habit' && habitId) {
    try {
      await rpc(ACTIONS.ASSISTANT_HABIT_DELETE, { habitId });
      toast('已删除习惯');
    } catch (err) {
      toast('删除失败', err?.message || '请稍后重试', 'warn');
    }
    return;
  }

  if (action === 'edit-req' && reqId) {
    state.assistantMemory.editingReqId = reqId;
    renderAssistantMemoryPanel();
    return;
  }
  if (action === 'cancel-edit-req') {
    state.assistantMemory.editingReqId = null;
    renderAssistantMemoryPanel();
    return;
  }
  if (action === 'save-edit-req' && reqId && state.activeSessionId) {
    const card = btn.closest('.am-card');
    const title = String(card?.querySelector('.am-edit-req-title')?.value || '').trim();
    const detail = String(card?.querySelector('.am-edit-req-detail')?.value || '').trim();
    if (!title && !detail) {
      toast('需求内容不能为空', '', 'warn');
      return;
    }
    try {
      state.assistantMemory.editingReqId = null;
      await rpc(ACTIONS.ASSISTANT_REQ_UPSERT, {
        sessionId: state.activeSessionId,
        id: reqId,
        title: title || detail.slice(0, 48),
        detail: detail || title
      });
      toast('需求已更新');
    } catch (err) {
      toast('保存需求失败', err?.message || '请稍后重试', 'warn');
    }
    return;
  }
  if ((action === 'deprecate-req' || action === 'restore-req') && reqId && state.activeSessionId) {
    const nextStatus = action === 'deprecate-req' ? 'deprecated' : 'active';
    try {
      await rpc(ACTIONS.ASSISTANT_REQ_SET_STATUS, {
        sessionId: state.activeSessionId,
        reqId,
        status: nextStatus
      });
      toast(nextStatus === 'deprecated' ? '已废除该需求（已加入助手红线，仅支持人工手动恢复）' : '已恢复该需求为生效状态');
    } catch (err) {
      toast('操作失败', err?.message || '请稍后重试', 'warn');
    }
    return;
  }
  if (action === 'del-req' && reqId && state.activeSessionId) {
    try {
      await rpc(ACTIONS.ASSISTANT_REQ_DELETE, { sessionId: state.activeSessionId, reqId });
      toast('已删除该需求');
    } catch (err) {
      toast('删除需求失败', err?.message || '请稍后重试', 'warn');
    }
  }
});

applyRightSidebarSlots();
renderMemoPanel();
renderPromptTemplatesPanel();
renderAssistantMemoryPanel();
renderComposerActivePrompts();
renderFeatureHub();

$('toggleSessionsSec').onclick = () => {
  const sec = $('toggleSessionsSec').parentElement;
  const collapsed = sec.classList.toggle('is-collapsed');
  $('toggleSessionsSec').querySelector('.chev').textContent = collapsed ? '▸' : '▾';
};

$('layoutDrawerBackdrop')?.addEventListener('click', () => closeOverlayDrawers());

function attachHorizontalResize(handleEl, targetEl, invert = false) {
  handleEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = targetEl.getBoundingClientRect().width;
    const onMove = (ev) => {
      const delta = invert ? startX - ev.clientX : ev.clientX - startX;
      const vw = window.innerWidth || document.documentElement.clientWidth || 1440;
      const side = invert ? 'right' : 'left';
      let otherSidebarWidth = 0;
      let resizersWidth = LAYOUT_METRICS.RESIZER_WIDTH;
      if (invert) {
        if (!isLeftCollapsed() && !layoutState.leftOverlay) {
          otherSidebarWidth = $('leftSidebar')?.getBoundingClientRect().width || layoutState.leftExpandedWidth;
          resizersWidth += LAYOUT_METRICS.RESIZER_WIDTH;
        } else if (isLeftCollapsed() && !layoutState.leftHidden && !layoutState.leftOverlay) {
          otherSidebarWidth = LAYOUT_METRICS.LEFT_RAIL_WIDTH;
        }
      } else if (!isRightCollapsed() && !layoutState.rightOverlay) {
        otherSidebarWidth = $('outputFilesPanel')?.getBoundingClientRect().width || layoutState.rightExpandedWidth;
        resizersWidth += LAYOUT_METRICS.RESIZER_WIDTH;
      }

      const nextW = clampSidebarDragWidth({
        side,
        desiredWidth: startW + delta,
        viewportWidth: vw,
        otherSidebarWidth,
        resizersWidth
      });
      targetEl.style.width = `${nextW}px`;
      if (invert) {
        layoutState.rightExpandedWidth = nextW;
      } else {
        layoutState.leftExpandedWidth = nextW;
        syncSidebarFooterLayout();
      }
      syncCenterResponsiveClasses();
      scheduleComposerResponsiveLayout();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      syncCenterResponsiveClasses();
      scheduleComposerResponsiveLayout();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

attachHorizontalResize($('resizeLeft'), $('leftSidebar'), false);
attachHorizontalResize($('resizeRight'), $('outputFilesPanel'), true);

// Popovers & Modals
const POPOVER_IDS = [
  'sessionPickerMenu',
  'featureHubPopover',
  'modelPopover',
  'effortPopover',
  'speedPopover',
  'policyPopover',
  'composerHostPopover',
  'composerFolderPopover',
  'composerOrchPopover',
  'clientAssistantPopover',
  'defenseBreakerPopover',
  'composerBarMorePopover',
  'composerCtxMorePopover'
];

function closeAllPopovers(exceptId = null) {
  for (const id of POPOVER_IDS) {
    if (id !== exceptId) $(id)?.classList.add('hidden');
  }
  if (exceptId !== 'sidebarContextMenu') {
    closeSidebarContextMenu();
  }
  if (exceptId !== 'chatTurnRail') {
    setTurnRailExpanded(false);
  }
}

function clampPopoverToViewport(el) {
  if (!el) return;
  el.style.transform = '';
  const clipParent = el.closest('.center-area');
  const clipRect = clipParent ? clipParent.getBoundingClientRect() : null;
  const minLeft = clipRect ? Math.max(8, Math.ceil(clipRect.left + 8)) : 8;
  const maxRight = clipRect ? Math.min(window.innerWidth - 8, Math.floor(clipRect.right - 8)) : window.innerWidth - 8;
  const availW = Math.max(220, maxRight - minLeft);
  el.style.maxWidth = `${availW}px`;
  el.style.maxHeight = 'calc(100vh - 24px)';
  requestAnimationFrame(() => {
    if (el.classList.contains('hidden')) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width) return;
    let dx = 0;
    let dy = 0;
    if (rect.right > maxRight) {
      dx = Math.floor(maxRight - rect.right);
    }
    if (rect.left + dx < minLeft) {
      dx += Math.ceil(minLeft - (rect.left + dx));
    }
    if (rect.top < 8) {
      dy = Math.ceil(8 - rect.top);
    } else if (rect.bottom > window.innerHeight - 8) {
      dy = Math.floor(window.innerHeight - 8 - rect.bottom);
    }
    if (dx !== 0 || dy !== 0) {
      el.style.transform = `translate(${dx}px, ${dy}px)`;
    }
  });
}

function togglePopover(id) {
  const el = $(id);
  if (!el) return;
  const willOpen = el.classList.contains('hidden');
  closeAllPopovers(willOpen ? id : null);
  el.classList.toggle('hidden', !willOpen);
  if (willOpen) {
    clampPopoverToViewport(el);
  }
}

function renderComposerFolderPopover() {
  const box = $('composerFolderRecentList');
  if (!box) return;
  const paths = [...new Set([state.workspaceRoot, state.defaultWorkspaceRoot, ...getRecentWorkspaces()].filter(Boolean))].slice(0, 6);
  box.innerHTML = '';
  for (const p of paths) {
    const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
    const isActive = p === state.workspaceRoot;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ctx-pop-item ${isActive ? 'active' : ''}`;
    btn.title = p;
    btn.innerHTML = `<span class="ctx-pop-label"><span class="ctx-pop-icon">${SVG_FOLDER}</span><span class="ctx-pop-text">${escapeHtml(name)}</span></span>${isActive ? '<span class="small ctx-pop-tag">当前</span>' : ''}`;
    btn.onclick = async () => {
      closeAllPopovers();
      if (!isActive) await switchWorkspaceRoot(p);
    };
    box.appendChild(btn);
  }
}

$('btnSessionPicker').onclick = (e) => {
  e.stopPropagation();
  togglePopover('sessionPickerMenu');
};
$('btnModelPicker').onclick = (e) => {
  e.stopPropagation();
  renderModelPopover($('modelFilterInput')?.value || '');
  togglePopover('modelPopover');
};
$('modelPopover')?.addEventListener('click', (e) => e.stopPropagation());

// --- Per-Agent Model & Dual Auth Switching ---
function getActivePluginId() {
  return state.activeSession?.activePluginId || 'dsh';
}

async function loadModelProviders() {
  try {
    const res = await rpc(ACTIONS.MODEL_PROVIDERS_LIST);
    state.modelProviders = Array.isArray(res?.providers) ? res.providers : [];
    if (res?.agentModels) {
      state.agentModels = mergeAgentModelsWithDefaults(res.agentModels);
      saveLocalAgentModels(state.agentModels);
    }
  } catch {
    state.modelProviders = Array.isArray(state.modelProviders) ? state.modelProviders : [];
  }
  syncActiveModelDisplay();
  renderQuickChatModelOptions();
  if (!$('modelPopover')?.classList.contains('hidden')) {
    renderModelPopover($('modelFilterInput')?.value || '');
  }
  if (typeof renderOrchControls === 'function') renderOrchControls();
  if (typeof renderSettingsModelsPane === 'function') renderSettingsModelsPane();
}

async function loadAgentModels() {
  try {
    const serverModels = await rpc(ACTIONS.AGENT_MODELS_LIST);
    state.agentModels = mergeAgentModelsWithDefaults(serverModels);
    saveLocalAgentModels(state.agentModels);
  } catch {
    state.agentModels = loadLocalAgentModels();
  }
  syncActiveModelDisplay();
  renderQuickChatModelOptions();
  if (!$('modelPopover')?.classList.contains('hidden')) {
    renderModelPopover($('modelFilterInput')?.value || '');
  }
  renderOrchControls();
  if (typeof renderSettingsModelsPane === 'function') {
    renderSettingsModelsPane();
  }
}

function renderContextMeter() {
  const meter = $('composerContextMeter');
  if (!meter) return;
  const pid = getActivePluginId();
  const cfg = getClientAgentConfig(pid);
  const activeModel = cfg?.model || '';
  const rawSpec = cfg?.activeModelSpec || (activeModel ? cfg?.modelSpecs?.[activeModel] : null) || {};
  const spec = clampClientModelSpec(rawSpec, activeModel);
  const modelLimit = Math.max(1024, Number(spec?.effectiveContextWindow || spec?.contextWindow || 32768));
  const historyUsed = (Array.isArray(state.messages) ? state.messages : []).reduce(
    (sum, m) => sum + estimateClientTokens(m?.content || ''),
    0
  );
  const liveUsage = state.liveTask ? state.liveContextUsage : null;
  const liveUsed = Number(liveUsage?.usedTokens || 0);
  const limit = Math.max(1024, Number(liveUsage?.contextWindow || modelLimit));
  const used = liveUsed > 0 ? Math.max(historyUsed, liveUsed) : historyUsed;
  const ratio = used / limit;
  const willDistill = ratio >= 0.7;
  const overWindow = used > limit;
  const compactedCount = Number(liveUsage?.compactedCount || 0);
  const usedText = formatContextCount(used);
  const limitText = formatContextCount(limit);
  meter.textContent = overWindow
    ? `${usedText} / ${limitText} · 自动蒸馏`
    : compactedCount > 0 && state.liveTask
    ? `${usedText} / ${limitText} · 已压缩`
    : `${usedText} / ${limitText}`;
  meter.classList.toggle('is-warn', ratio >= 0.7 && ratio < 0.82);
  meter.classList.toggle('is-danger', ratio >= 0.82);
  const tipLines = [
    liveUsed > 0
      ? `当前实时上下文约 ${used.toLocaleString()} tokens（历史消息 ${historyUsed.toLocaleString()}） · 模型窗口上限 ${limitText} (${limit.toLocaleString()} tokens)`
      : `当前会话历史约 ${used.toLocaleString()} tokens · 模型窗口上限 ${limitText} (${limit.toLocaleString()} tokens)`,
    '分级自动压缩策略：70% 自动折叠旧工具日志 · 82% 生成结构化工作记忆 · 92%/超限自动多轮降窗兜底'
  ];
  if (liveUsage?.note) tipLines.push(`最近一次：${liveUsage.note}`);
  else if (willDistill) tipLines.push('已进入高水位区：执行及工具循环将自动分级压缩并保留关键记忆。');
  meter.title = tipLines.join('\n');
}

function syncActiveModelDisplay() {
  const pid = getActivePluginId();
  const cfg = getClientAgentConfig(pid);
  const meta = getAgentMeta(pid);
  const nameEl = $('activeModelName');
  const activeModel = cfg?.model || '';
  if (nameEl) {
    nameEl.textContent = activeModel || '未配置模型';
    nameEl.classList.toggle('is-empty', !activeModel);
  }
  const tag = $('activeAuthModeTag');
  if (tag) {
    tag.textContent = API_PROTOCOL_META[cfg?.apiProtocol]?.short || 'Chat';
    tag.classList.add('is-api');
  }
  const eff = cfg?.effectiveReasoningEffort || cfg?.reasoningEffort || 'medium';
  const pickerBtn = $('btnModelPicker');
  if (pickerBtn) {
    const protoLabel = API_PROTOCOL_META[cfg?.apiProtocol]?.label || 'OpenAI Chat';
    const effLabel = REASONING_EFFORT_META[eff]?.label || eff;
    const spec = cfg?.activeModelSpec || (activeModel ? cfg?.modelSpecs?.[activeModel] : null);
    const tipParts = [`协议: ${protoLabel}`, `思考强度: ${effLabel}`];
    if (cfg?.activeProviderName) tipParts.unshift(`卡片: ${cfg.activeProviderName}`);
    const effCtx = spec?.effectiveContextWindow || spec?.contextWindow;
    if (effCtx) tipParts.push(`上下文: ${formatTokenCount(effCtx)}`);
    if (spec?.inputTypes?.length) {
      tipParts.push(`输入: ${spec.inputTypes.map((t) => MODEL_INPUT_TYPE_META[t]?.label || t).join('/')}`);
    }
    pickerBtn.title = `${meta.short} · ${activeModel || '未配置模型'} (${tipParts.join(' · ')})`;
  }
  if ($('modelPopoverTitle')) {
    const protoShort = API_PROTOCOL_META[cfg?.apiProtocol]?.label || 'OpenAI Chat';
    $('modelPopoverTitle').textContent = `${meta.short} 模型 · ${protoShort}`;
  }
  renderEffortUI();
  renderContextMeter();
  if (typeof renderClientAssistantUi === 'function') renderClientAssistantUi();
  scheduleComposerResponsiveLayout();
}

syncActiveModelDisplay();

async function updateAgentModelWithFallback(pluginId, patch, { silentToast = false } = {}) {
  try {
    const serverModels = await rpc(ACTIONS.AGENT_MODEL_UPDATE, { pluginId, ...patch });
    state.agentModels = mergeAgentModelsWithDefaults(serverModels);
    saveLocalAgentModels(state.agentModels);
    return { synced: true };
  } catch (err) {
    if (/Unknown action|未连接/i.test(err?.message || '')) {
      applyLocalAgentModelPatch(pluginId, patch);
      if (!silentToast) {
        toast('后端尚未更新', '请重启 PC IDE 服务（npm run start:ide）以启用真实模型鉴权与拉取', 'warn');
      }
      return { synced: false, error: err };
    }
    if (!silentToast) {
      toast('操作失败', err.message, 'security');
    }
    return { synced: false, error: err };
  }
}

async function selectAgentModel(pluginId, modelId, providerId = undefined) {
  const cleanModel = String(modelId || '').trim();
  if (!cleanModel) return;
  const payload = { authMode: 'third_party_api', model: cleanModel };
  if (providerId !== undefined) {
    payload.providerId = String(providerId || '');
  }
  const res = await updateAgentModelWithFallback(pluginId, payload);
  syncActiveModelDisplay();
  renderQuickChatModelOptions();
  if (typeof renderSettingsModelsPane === 'function') renderSettingsModelsPane();
  if ($('modelFilterInput')) $('modelFilterInput').value = '';
  if (res.synced) {
    closeAllPopovers();
    const srcName = getClientAgentConfig(pluginId)?.activeProviderName;
    const prefix = srcName ? `${getAgentMeta(pluginId).short} (${srcName})` : getAgentMeta(pluginId).short;
    toast('模型已切换', `${prefix} ➔ ${cleanModel}`);
  }
}

async function fetchRealModelsForAgent(pluginId) {
  const cfg = getClientAgentConfig(pluginId);
  const targetBase = cfg.baseUrl || '';
  const looksLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(String(targetBase || '').trim());
  if (!cfg.baseUrl || (!cfg.hasApiKey && !looksLocal)) {
    openModelCardForPluginOrSettings(pluginId);
    return;
  }
  if (cfg.activeProviderId) {
    openModelCardForPluginOrSettings(pluginId);
    return;
  }
  const reqSeq = (state.agentModelsFetchSeq = (state.agentModelsFetchSeq || 0) + 1);
  try {
    toast('正在拉取真实可用模型...', targetBase);
    const res = await rpc(
      ACTIONS.AGENT_MODELS_FETCH,
      {
        pluginId,
        authMode: 'third_party_api',
        apiProtocol: cfg.apiProtocol || 'openai_chat',
        sessionId: state.activeSessionId || null
      },
      25000
    );
    if (reqSeq !== state.agentModelsFetchSeq) return;
    state.agentModels = mergeAgentModelsWithDefaults(res.agentModels);
    saveLocalAgentModels(state.agentModels);
    syncActiveModelDisplay();
    renderModelPopover($('modelFilterInput')?.value || '');
    toast('已拉取真实可用模型', `共发现 ${res.count} 个可调用模型`);
  } catch (err) {
    const msg = /Unknown action/i.test(err.message)
      ? '请重启 PC IDE 后端进程以启用 /v1/models 真实拉取'
      : err.message;
    toast('拉取模型失败', msg, 'security');
  }
}

function formatModelSpecBadgesHtml(spec) {
  if (!spec || typeof spec !== 'object') return '';
  const tags = [];
  const ctxLabel = formatTokenCount(spec.contextWindow);
  if (ctxLabel) {
    tags.push(`<span class="model-cap-tag">${escapeHtml(ctxLabel)}</span>`);
  }
  const modalities = (spec.inputTypes || []).filter((t) => t !== 'text');
  if (modalities.length > 0) {
    const modText = modalities.map((t) => MODEL_INPUT_TYPE_META[t]?.tag || t).join('');
    tags.push(`<span class="model-cap-tag">${escapeHtml(modText)}</span>`);
  }
  const supported = normalizeClientSupportedEfforts(spec.supportedReasoningEfforts);
  if (supported.length === 1) {
    const only = supported[0];
    const lbl = only === 'off' ? '无思考' : REASONING_EFFORT_META[only]?.short || only;
    tags.push(`<span class="model-cap-tag is-effort">${escapeHtml(lbl)}</span>`);
  } else if (supported.length < VALID_CLIENT_REASONING_EFFORTS.length) {
    tags.push(`<span class="model-cap-tag is-effort">${supported.length}档思考</span>`);
  } else if (spec.reasoningEffort && spec.reasoningEffort !== 'follow') {
    const effShort = REASONING_EFFORT_META[spec.reasoningEffort]?.short || spec.reasoningEffort;
    tags.push(`<span class="model-cap-tag is-effort">${escapeHtml(effShort)}</span>`);
  }
  return tags.join('');
}

function renderModelPopover(filterQuery = '') {
  const pid = getActivePluginId();
  const cfg = getClientAgentConfig(pid);
  const available = Array.isArray(cfg.availableModels) ? cfg.availableModels : [];
  const rawSources = Array.isArray(cfg.modelSources) && cfg.modelSources.length > 0
    ? cfg.modelSources
    : available.length > 0
      ? [{ providerId: '', providerName: '第三方 API 可用模型', models: available }]
      : [];
  const totalCount = rawSources.reduce((sum, s) => sum + (Array.isArray(s?.models) ? s.models.length : 0), 0);

  $('modelFilterRow')?.classList.toggle('hidden', totalCount === 0);

  const q = String(filterQuery || '').trim().toLowerCase();
  const box = $('modelOptionsList');
  if (!box) return;
  box.innerHTML = '';

  const looksLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(String(cfg.baseUrl || '').trim());

  if (totalCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'model-empty-box';
    empty.innerHTML = `
      <div>暂无可用模型。创建并绑定「模型卡片」即可分配给任意 CLI 使用。</div>
      <div class="row-gap-xs" style="justify-content:center;flex-wrap:wrap;">
        <button type="button" class="btn-primary-xs" id="btnEmptyCreateModelCard">+ 创建 / 绑定模型卡片</button>
      </div>
    `;
    box.appendChild(empty);
    empty.querySelector('#btnEmptyCreateModelCard').onclick = () => {
      closeAllPopovers();
      openSettingsModal('models');
    };
    return;
  }

  let matchedTotal = 0;
  for (const src of rawSources) {
    const models = Array.isArray(src?.models) ? src.models : [];
    const matched = models.filter((m) => !q || m.toLowerCase().includes(q));
    if (matched.length === 0) continue;
    matchedTotal += matched.length;

    const srcProviderId = String(src.providerId || '');
    const hdr = document.createElement('div');
    hdr.className = 'model-group-title';
    const badgeHtml = srcProviderId
      ? '<span class="model-group-provider-badge">卡片</span>'
      : '';
    hdr.innerHTML = `${escapeHtml(src.providerName || '第三方 API')} (${matched.length})${badgeHtml}`;
    box.appendChild(hdr);

    for (const m of matched) {
      const isActive =
        m === cfg.model && srcProviderId === String(cfg.activeProviderId || '');
      const spec = src.modelSpecs?.[m] || cfg.modelSpecs?.[m] || null;
      const badgesHtml = formatModelSpecBadgesHtml(spec);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `model-opt-item ${isActive ? 'active' : ''}`;
      btn.innerHTML = `
        <span class="model-opt-main" title="${escapeHtml(m)}">${escapeHtml(m)}</span>
        <span class="model-opt-badges">${badgesHtml}<span>${isActive ? '✓' : ''}</span></span>
      `;
      btn.onclick = () => selectAgentModel(pid, m, srcProviderId);
      box.appendChild(btn);
    }
  }

  if (matchedTotal === 0) {
    box.innerHTML = '<div class="small muted" style="padding:8px;">没有匹配当前筛选关键词的可用模型</div>';
  }
}

$('modelFilterInput').addEventListener('input', (e) => renderModelPopover(e.target.value));
$('btnFetchModelsNow').onclick = () => fetchRealModelsForAgent(getActivePluginId());

function getModalSpecModels(pid) {
  const cfg = getClientAgentConfig(pid);
  if (Array.isArray(cfg.ownDiscoveredModels) && cfg.ownDiscoveredModels.length > 0) {
    return [...cfg.ownDiscoveredModels];
  }
  return Array.isArray(cfg.discoveredModels) ? [...cfg.discoveredModels] : [];
}

function getDraftSpecForModel(modelId) {
  const existing = state.authModalDraftSpecs?.[modelId];
  return sanitizeClientModelSpec(existing || {}, {}, modelId);
}

function commitCurrentSpecEdits({ notifyClamp = false, formatInputs = false } = {}) {
  const modelId = state.authModalSpecModel;
  if (!modelId) return;
  const activeInputs = [];
  $('agentSpecInputGroup')?.querySelectorAll('[data-spec-input].active').forEach((btn) => {
    activeInputs.push(btn.dataset.specInput);
  });
  const activeEfforts = [];
  const primaryActive = $('agentEffortGroup')?.querySelectorAll('[data-agent-effort].active');
  if (primaryActive && primaryActive.length > 0) {
    primaryActive.forEach((btn) => activeEfforts.push(btn.dataset.agentEffort));
  } else {
    $('agentSpecEffortGroup')?.querySelectorAll('[data-spec-effort].active').forEach((btn) => {
      activeEfforts.push(btn.dataset.specEffort);
    });
  }
  const supportedReasoningEfforts = normalizeClientSupportedEfforts(activeEfforts, ['medium']);

  const ctxInput = $('agentSpecContextWindow');
  const outInput = $('agentSpecMaxOutput');
  const ctxRaw = ctxInput?.value?.trim() || '';
  const outRaw = outInput?.value?.trim() || '';
  const prev = state.authModalDraftSpecs[modelId] || {};
  const reqCtx = ctxRaw ? parseClientTokenLimit(ctxRaw, 1024, 200000000) : null;
  const reqOut = outRaw ? parseClientTokenLimit(outRaw, 256, 2000000) : null;
  const ctxInvalid = Boolean(ctxRaw && reqCtx === null);
  const outInvalid = Boolean(outRaw && reqOut === null);
  ctxInput?.classList.toggle('is-invalid', ctxInvalid);
  outInput?.classList.toggle('is-invalid', outInvalid);

  const clamped = sanitizeClientModelSpec(
    {
      inputTypes: activeInputs.length > 0 ? activeInputs : ['text'],
      contextWindow: ctxInvalid ? prev.contextWindow ?? null : reqCtx,
      maxOutputTokens: outInvalid ? prev.maxOutputTokens ?? null : reqOut,
      reasoningEffort: 'follow',
      supportedReasoningEfforts,
      detectedFromApi: prev.detectedFromApi
    },
    prev,
    modelId
  );
  state.authModalDraftSpecs[modelId] = clamped;

  const ctxWasClamped = reqCtx && clamped.contextWindow && reqCtx > clamped.contextWindow;
  const outWasClamped = reqOut && clamped.maxOutputTokens && reqOut > clamped.maxOutputTokens;
  if (ctxInput && !ctxInvalid && (ctxWasClamped || (formatInputs && clamped.contextWindow))) {
    ctxInput.value = formatTokenInputDisplay(clamped.contextWindow);
  }
  if (outInput && !outInvalid && (outWasClamped || (formatInputs && clamped.maxOutputTokens))) {
    outInput.value = formatTokenInputDisplay(clamped.maxOutputTokens);
  }
  if (notifyClamp && (ctxWasClamped || outWasClamped)) {
    const msgs = [];
    if (ctxWasClamped) msgs.push(`上下文上限 ${formatTokenCount(clamped.contextWindow)}`);
    if (outWasClamped) msgs.push(`最大输出 ${formatTokenCount(clamped.maxOutputTokens)}`);
    toast('已按模型支持上限自动校准', `${modelId}: ${msgs.join(' · ')}`, 'warn');
  }
}

function loadModelSpecIntoForm(modelId) {
  state.authModalSpecModel = modelId || '';
  if (!modelId) return;
  const spec = getDraftSpecForModel(modelId);
  $('agentSpecInputGroup')?.querySelectorAll('[data-spec-input]').forEach((btn) => {
    const kind = btn.dataset.specInput;
    btn.classList.toggle('active', kind === 'text' || spec.inputTypes.includes(kind));
  });
  const supportedEfforts = normalizeClientSupportedEfforts(spec.supportedReasoningEfforts);
  if ($('agentEffortModelSelect') && !$('agentEffortModelSelect').classList.contains('hidden')) {
    $('agentEffortModelSelect').value = modelId;
  }
  syncModalEffortRangeUi(supportedEfforts);
  if ($('agentSpecContextWindow')) {
    $('agentSpecContextWindow').classList.remove('is-invalid');
    $('agentSpecContextWindow').placeholder = spec.supportedContextWindow
      ? `如 128K / ${formatTokenCount(spec.supportedContextWindow)}`
      : '如 128K / 272K / 400K';
    $('agentSpecContextWindow').value = spec.contextWindow ? formatTokenInputDisplay(spec.contextWindow) : '';
  }
  if ($('agentSpecCtxHint')) {
    $('agentSpecCtxHint').textContent = spec.supportedContextWindow
      ? `可填 K/M · 上限 ${formatTokenCount(spec.supportedContextWindow)}`
      : '支持 K / M';
  }
  if ($('agentSpecMaxOutput')) {
    const effCtx = spec.contextWindow || spec.supportedContextWindow || 32768;
    const maxOutCap = Math.min(spec.supportedMaxOutputTokens || 2000000, Math.max(256, Math.floor(effCtx * 0.5)));
    $('agentSpecMaxOutput').classList.remove('is-invalid');
    $('agentSpecMaxOutput').placeholder = `上限 ${formatTokenCount(maxOutCap)}`;
    $('agentSpecMaxOutput').value = spec.maxOutputTokens ? formatTokenInputDisplay(spec.maxOutputTokens) : '';
  }
  if ($('agentSpecDetectedNote')) {
    const capParts = [];
    if (spec.supportedContextWindow) capParts.push(formatTokenCount(spec.supportedContextWindow));
    if (spec.supportedMaxOutputTokens) capParts.push(formatTokenCount(spec.supportedMaxOutputTokens));
    if (capParts.length > 0) {
      $('agentSpecDetectedNote').textContent = `${spec.detectedFromApi ? 'API 上限' : '模型上限'} ${capParts.join(' / ')}`;
    } else {
      $('agentSpecDetectedNote').textContent = '默认预算 32K';
    }
  }
  syncSpecPresetHighlights();
}

function syncSpecPresetHighlights() {
  const modelId = state.authModalSpecModel || '';
  const spec = modelId ? getDraftSpecForModel(modelId) : {};
  const maxCtx = spec.supportedContextWindow || null;
  const ctxVal = parseClientTokenLimit($('agentSpecContextWindow')?.value || '', 1024, 200000000) || 0;
  const effCtx = ctxVal || maxCtx || 32768;
  const maxOut = Math.min(spec.supportedMaxOutputTokens || 2000000, Math.max(256, Math.floor(effCtx * 0.5)));
  if ($('agentSpecOutHint')) {
    $('agentSpecOutHint').textContent = `上限 ${formatTokenCount(maxOut)}`;
  }

  $('agentModelSpecSection')?.querySelectorAll('[data-ctx-preset]').forEach((btn) => {
    const p = Number(btn.dataset.ctxPreset);
    const over = Boolean(maxCtx && p > maxCtx);
    btn.disabled = over;
    const label = btn.textContent.trim();
    if (over) {
      btn.title = `超出当前模型上限 (${formatTokenCount(maxCtx)})`;
    } else if (!btn.dataset.baseTitle) {
      btn.dataset.baseTitle = btn.title || '';
    }
    if (!over) btn.title = btn.dataset.baseTitle || '';
    const matches =
      !over &&
      ctxVal > 0 &&
      (ctxVal === p || formatTokenCount(ctxVal) === label || (p === 128000 && ctxVal === 131072) || (p === 64000 && ctxVal === 65536) || (p === 32000 && ctxVal === 32768));
    btn.classList.toggle('active', matches);
  });
  const outVal = parseClientTokenLimit($('agentSpecMaxOutput')?.value || '', 256, 2000000) || 0;
  $('agentModelSpecSection')?.querySelectorAll('[data-out-preset]').forEach((btn) => {
    const p = Number(btn.dataset.outPreset);
    const over = p > maxOut;
    btn.disabled = over;
    const label = btn.textContent.trim();
    if (over) {
      btn.title = `超出最大输出上限 (${formatTokenCount(maxOut)})`;
    } else if (!btn.dataset.baseTitle) {
      btn.dataset.baseTitle = btn.title || '';
    }
    if (!over) btn.title = btn.dataset.baseTitle || '';
    const matches =
      !over &&
      outVal > 0 &&
      (outVal === p || formatTokenCount(outVal) === label || (p === 8000 && outVal === 8192) || (p === 16000 && outVal === 16384) || (p === 32000 && outVal === 32768) || (p === 64000 && outVal === 65536));
    btn.classList.toggle('active', matches);
  });
}

function renderAgentModalSpecsSection() {
  const pid = state.authModalPluginId || getActivePluginId();
  const cfg = getClientAgentConfig(pid);
  const models = getModalSpecModels(pid);
  if ($('agentSpecModelCount')) {
    $('agentSpecModelCount').textContent = String(models.length);
  }
  const effortSel = $('agentEffortModelSelect');
  if (models.length === 0) {
    state.authModalSpecModel = '';
    if (effortSel) {
      effortSel.innerHTML = '';
      effortSel.classList.add('hidden');
    }
    syncModalEffortRangeUi(state.authModalDefaultEfforts || VALID_CLIENT_REASONING_EFFORTS);
    $('agentSpecEmptyHint')?.classList.remove('hidden');
    $('agentSpecEditor')?.classList.add('hidden');
    return;
  }
  $('agentSpecEmptyHint')?.classList.add('hidden');
  $('agentSpecEditor')?.classList.remove('hidden');

  const optionsHtml = models
    .map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`)
    .join('');
  const sel = $('agentSpecModelSelect');
  const preferred = models.includes(state.authModalSpecModel)
    ? state.authModalSpecModel
    : models.includes(cfg.model)
    ? cfg.model
    : models[0];
  if (sel) {
    sel.innerHTML = optionsHtml;
    sel.value = preferred;
  }
  if (effortSel) {
    effortSel.innerHTML = optionsHtml;
    effortSel.classList.remove('hidden');
    effortSel.value = preferred;
  }
  loadModelSpecIntoForm(preferred);
}

function setAuthModalProtocol(proto) {
  state.authModalProtocol = normalizeClientApiProtocol(proto, 'openai_chat');
  const meta = API_PROTOCOL_META[state.authModalProtocol];
  $('agentProtocolGroup')?.querySelectorAll('[data-api-proto]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.apiProto === state.authModalProtocol);
  });
  if ($('agentProtocolHint')) {
    $('agentProtocolHint').textContent = meta.short || meta.label || state.authModalProtocol;
    $('agentProtocolHint').title = meta.hint || '';
  }
  if ($('agentThirdPartyBaseLabel')) {
    $('agentThirdPartyBaseLabel').textContent = 'Base URL';
  }
  if ($('agentApiBaseUrl')) {
    $('agentApiBaseUrl').placeholder = meta.basePlaceholder;
  }
  if ($('btnModalFetchModels')) {
    $('btnModalFetchModels').textContent = '↻ 拉取模型';
    $('btnModalFetchModels').title = `拉取可用模型 (${meta.modelsPath})`;
  }
}

const EFFORT_RANGE_NAMES = {
  off: '关闭',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra'
};

function formatEffortRangeLabel(supportedEfforts) {
  const list = normalizeClientSupportedEfforts(supportedEfforts);
  if (list.length === 1) {
    return `仅 ${EFFORT_RANGE_NAMES[list[0]] || list[0]}`;
  }
  const indices = list
    .map((k) => VALID_CLIENT_REASONING_EFFORTS.indexOf(k))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b);
  if (indices.length === list.length && indices[indices.length - 1] - indices[0] + 1 === list.length) {
    const first = EFFORT_RANGE_NAMES[VALID_CLIENT_REASONING_EFFORTS[indices[0]]];
    const last = EFFORT_RANGE_NAMES[VALID_CLIENT_REASONING_EFFORTS[indices[indices.length - 1]]];
    return `${first} ~ ${last} · ${list.length} 档`;
  }
  const labels = list.map((k) => EFFORT_RANGE_NAMES[k] || k);
  return `${labels.join(' / ')} · ${list.length} 档`;
}

function syncModalEffortRangeUi(supportedEfforts) {
  const normalized = normalizeClientSupportedEfforts(supportedEfforts);
  state.authModalDefaultEfforts = normalized;
  const activeFlags = VALID_CLIENT_REASONING_EFFORTS.map((k) => normalized.includes(k));
  $('agentEffortGroup')?.querySelectorAll('[data-agent-effort]').forEach((btn) => {
    const key = btn.dataset.agentEffort;
    const idx = VALID_CLIENT_REASONING_EFFORTS.indexOf(key);
    const isOn = idx >= 0 && activeFlags[idx];
    const prevOn = idx > 0 && activeFlags[idx - 1];
    const nextOn = idx >= 0 && idx < activeFlags.length - 1 && activeFlags[idx + 1];
    btn.classList.toggle('active', isOn);
    btn.classList.toggle('is-range-start', isOn && !prevOn);
    btn.classList.toggle('is-range-end', isOn && !nextOn);
    btn.classList.toggle('is-range-mid', isOn && prevOn && nextOn);
    btn.title = `${REASONING_EFFORT_META[key]?.hint || key}（点击${isOn ? '取消' : '启用'}）`;
  });
  $('agentSpecEffortGroup')?.querySelectorAll('[data-spec-effort]').forEach((btn) => {
    btn.classList.toggle('active', normalized.includes(btn.dataset.specEffort));
  });
  const summary = formatEffortRangeLabel(normalized);
  if ($('agentEffortRangeLabel')) {
    $('agentEffortRangeLabel').textContent = summary;
  }
  if ($('agentSpecEffortSummary')) {
    $('agentSpecEffortSummary').textContent = summary;
  }
}

function toggleModalEffortLevel(effortKey) {
  const cleanKey = normalizeClientReasoningEffort(effortKey, '');
  if (!cleanKey) return;
  const current = [];
  const primaryBtns = $('agentEffortGroup')?.querySelectorAll('[data-agent-effort].active');
  if (primaryBtns && primaryBtns.length > 0) {
    primaryBtns.forEach((b) => current.push(b.dataset.agentEffort));
  } else {
    $('agentSpecEffortGroup')?.querySelectorAll('[data-spec-effort].active').forEach((b) => {
      current.push(b.dataset.specEffort);
    });
  }
  const hasKey = current.includes(cleanKey);
  if (hasKey && current.length <= 1) {
    toast('至少保留 1 个思考档位', '', 'warn');
    return;
  }
  const next = hasKey ? current.filter((k) => k !== cleanKey) : [...current, cleanKey];
  const normalized = normalizeClientSupportedEfforts(next, [cleanKey]);
  syncModalEffortRangeUi(normalized);
  state.authModalEffort = resolveClientSupportedEffort(state.authModalEffort, normalized);
  commitCurrentSpecEdits();
}

function setAuthModalEffort(effort) {
  state.authModalEffort = normalizeClientReasoningEffort(effort, 'medium');
}

const AGENT_CLI_META = {
  codex: {
    cmd: 'codex',
    titleSuffix: 'Codex CLI',
    fallbackLabel: 'Codex 只读全仓架构分析引擎'
  },
  dsh: {
    cmd: 'dsh',
    titleSuffix: 'DSH CLI',
    fallbackLabel: 'DSH 全协议读/补丁/写/测编码引擎'
  },
  zcode: {
    cmd: 'zcode',
    titleSuffix: 'ZCode CLI',
    fallbackLabel: 'ZCode 全量 Diff 审查与单测引擎'
  }
};

function getAgentCliMeta(pluginId) {
  if (AGENT_CLI_META[pluginId]) return AGENT_CLI_META[pluginId];
  const meta = getAgentMeta(pluginId);
  const cliCfg = meta.cliConfig || {};
  const fallbackMode = cliCfg.fallbackMode || 'coding';
  const fallbackLabel =
    fallbackMode === 'readonly'
      ? `${meta.short} 只读全仓分析引擎`
      : fallbackMode === 'review'
        ? `${meta.short} Diff 审查与单测引擎`
        : `${meta.short} 完整读写/补丁/命令工具引擎`;
  return {
    cmd: cliCfg.command || pluginId || 'agent',
    titleSuffix: `${meta.short} CLI`,
    fallbackLabel
  };
}

async function checkCodexCliStatus(cliPathOverride = null, pluginIdOverride = null, { forceRefresh = false } = {}) {
  const pid = pluginIdOverride || state.authModalPluginId || getActivePluginId();
  const cliMeta = getAgentCliMeta(pid);
  const cliPath = cliPathOverride !== null ? cliPathOverride : $('agentCodexCliPath')?.value?.trim() || '';
  const reqSeq = (state.codexCliCheckSeq = (state.codexCliCheckSeq || 0) + 1);
  const isManagedCli = MANAGED_CLI_IDS.has(pid);
  const installBtn = $('btnInstallAgentCli');
  const updateBtn = $('btnCheckAgentCliUpdate');
  const installing = state.cliInstalling?.[pid];
  if (installBtn) {
    installBtn.classList.toggle('hidden', !isManagedCli);
    installBtn.disabled = Boolean(installing);
    if (installing) installBtn.textContent = '安装中...';
  }
  if (updateBtn) {
    updateBtn.classList.toggle('hidden', !isManagedCli);
  }
  setFetchStatusLine('codexCliStatusLine', `正在检测本机 ${cliMeta.cmd} 程序与最新版本...`, 'muted');
  try {
    let info;
    try {
      info = await rpc(
        ACTIONS.AGENT_CLI_CHECK || 'agent.cli.check',
        { pluginId: pid, cliPath, checkUpdate: isManagedCli, forceRefresh },
        10000
      );
    } catch (rpcErr) {
      if (pid === 'codex' && /Unknown action/i.test(rpcErr?.message || '')) {
        info = await rpc(ACTIONS.CODEX_CLI_CHECK, { cliPath, checkUpdate: true, forceRefresh }, 10000);
      } else {
        throw rpcErr;
      }
    }
    if (reqSeq !== state.codexCliCheckSeq) return;
    if (info) {
      state.cliProbeCache = { ...(state.cliProbeCache || {}), [pid]: info };
    }
    if (installBtn && isManagedCli && !state.cliInstalling?.[pid]) {
      installBtn.disabled = false;
      installBtn.textContent = !info?.available
        ? '⬇ 安装 CLI'
        : info?.updateAvailable
          ? `⬆ 更新至 v${info.latestVersion}`
          : '↻ 重装 CLI';
    }
    const verNote = info?.updateAvailable
      ? ` · 发现新版本 v${info.latestVersion}`
      : info?.latestVersion
        ? `（最新 v${info.latestVersion}）`
        : '';
    const srcNote = info?.source === 'platform' ? ' · 平台托管' : info?.source === 'system' ? ' · 系统 PATH' : '';
    if (info?.available) {
      if ($('agentAuthCliDot')) {
        $('agentAuthCliDot').className = `agent-auth-cli-dot ${info?.updateAvailable ? 'is-warn' : 'is-ok'}`;
      }
      setFetchStatusLine(
        'codexCliStatusLine',
        `✓ 已检测到 ${cliMeta.cmd}：${info.version} (${info.resolvedPath})${srcNote}${verNote}`,
        info?.updateAvailable ? 'warn' : 'ok'
      );
    } else {
      if ($('agentAuthCliDot')) {
        $('agentAuthCliDot').className = 'agent-auth-cli-dot is-warn';
      }
      const availLatest = info?.latestVersion ? ` · npm 最新 v${info.latestVersion}（可点击“安装 CLI”一键部署）` : '';
      setFetchStatusLine(
        'codexCliStatusLine',
        `⚠ 未检测到本机 ${cliMeta.cmd}（${info?.error || 'PATH 中未找到'}）${availLatest}；也可直接回退 ${cliMeta.fallbackLabel}`,
        'warn'
      );
    }
  } catch (err) {
    if (reqSeq !== state.codexCliCheckSeq) return;
    if ($('agentAuthCliDot')) {
      $('agentAuthCliDot').className = 'agent-auth-cli-dot is-warn';
    }
    const msg = /Unknown action/i.test(err?.message || '')
      ? `请重启 PC IDE 后端服务以启用本机 ${cliMeta.cmd} CLI 检测`
      : err?.message || '检测失败';
    setFetchStatusLine('codexCliStatusLine', `⚠ ${msg}`, 'warn');
  }
}

function setAgentAuthModalTab(tab = 'api') {
  const isAssistant = state.authModalPluginId === 'assistant';
  const next = tab === 'cli' && !isAssistant ? 'cli' : tab === 'specs' ? 'specs' : 'api';
  $('agentAuthTabs')?.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.authTab === next);
  });
  $('authTabPaneApi')?.classList.toggle('hidden', next !== 'api');
  $('codexCliConfigSection')?.classList.toggle('hidden', next !== 'cli' || isAssistant);
  $('agentModelSpecSection')?.classList.toggle('hidden', next !== 'specs');
}

function openAgentAuthModal(pluginId, { cliOnly = false } = {}) {
  const pid = pluginId || getActivePluginId();
  state.authModalPluginId = pid;
  state.authFetchSeq = (state.authFetchSeq || 0) + 1;
  state.authModalMode = 'third_party_api';
  const cfg = getClientAgentConfig(pid);
  const meta = getAgentMeta(pid);
  const cliMeta = getAgentCliMeta(pid);
  const savedCliPath = cfg.cliPath || (pid === 'codex' ? cfg.codexCliPath || '' : '');
  const isAssistantCfg = pid === 'assistant';
  const isCliOnly = Boolean(cliOnly && !isAssistantCfg);
  state.authModalCliOnly = isCliOnly;
  $('btnAuthTabCli')?.classList.toggle('hidden', isAssistantCfg);
  $('agentEffortDivider')?.classList.toggle('hidden', isAssistantCfg || isCliOnly);
  $('agentEffortRangeSection')?.classList.toggle('hidden', isAssistantCfg || isCliOnly);
  const authCardEl = document.querySelector('#modalAgentAuth .agent-auth-modal-card');
  authCardEl?.classList.toggle('is-assistant-modal', isAssistantCfg);
  authCardEl?.classList.toggle('is-cli-only', isCliOnly);
  if ($('agentAuthCliDot')) {
    $('agentAuthCliDot').className = 'agent-auth-cli-dot';
  }
  if (isCliOnly) {
    $('agentAuthModalTitle').textContent = `${meta.short} · 本机 CLI 路径与检测`;
    if ($('agentAuthModalSubtitle')) {
      $('agentAuthModalSubtitle').textContent = `配置本机 ${cliMeta.cmd} CLI 路径、启动参数与在线检测。`;
    }
  } else if (isAssistantCfg) {
    $('agentAuthModalTitle').textContent = '需求助手 · 模型配置';
    if ($('agentAuthModalSubtitle')) {
      $('agentAuthModalSubtitle').textContent = '用于需求梳理与提示词生成，未单独配置时复用已有模型。';
    }
  } else {
    $('agentAuthModalTitle').textContent = `${meta.short} 接入配置`;
    if ($('agentAuthModalSubtitle')) {
      $('agentAuthModalSubtitle').textContent = `优先调用本机 ${cliMeta.cmd} CLI，未安装时自动回退第三方 API。`;
    }
  }
  if ($('agentCliSectionLabel')) {
    $('agentCliSectionLabel').textContent = `本机 ${cliMeta.titleSuffix} 路径`;
  }
  const ownBase = cfg.ownBaseUrl !== undefined ? cfg.ownBaseUrl : (cfg.baseUrl || '');
  const ownHasKey = cfg.ownHasApiKey !== undefined ? Boolean(cfg.ownHasApiKey) : Boolean(cfg.hasApiKey);
  const ownKeyPreview = cfg.ownApiKeyPreview || cfg.apiKeyPreview || '';
  const ownModels = Array.isArray(cfg.ownDiscoveredModels) ? cfg.ownDiscoveredModels : (cfg.discoveredModels || []);
  const ownProtocol = cfg.ownApiProtocol || cfg.apiProtocol || 'openai_chat';

  $('agentApiBaseUrl').value = ownBase;
  if ($('agentApiKey')) {
    $('agentApiKey').type = 'password';
    $('agentApiKey').value = '';
  }
  $('btnToggleAgentApiKey')?.classList.remove('is-visible');
  if ($('agentApiKeyHint')) {
    $('agentApiKeyHint').textContent = ownHasKey ? `已保存 ${ownKeyPreview}` : '未配置';
    $('agentApiKeyHint').classList.toggle('is-saved', ownHasKey);
  }
  const apiStatusEl = $('agentFetchStatus');
  if (apiStatusEl) {
    apiStatusEl.className = 'fetch-status-line small muted';
    apiStatusEl.textContent = ownModels.length ? `已获取 ${ownModels.length} 个模型` : '';
  }
  if ($('agentCodexCliPath')) {
    $('agentCodexCliPath').placeholder = `${cliMeta.cmd}（留空自动从 PATH 查找）`;
    $('agentCodexCliPath').value = savedCliPath;
  }
  if ($('agentCliExtraArgs')) {
    $('agentCliExtraArgs').value = cfg.cliArgs || '';
  }
  if ($('agentCliArgsFold')) {
    $('agentCliArgsFold').open = Boolean(cfg.cliArgs);
  }
  if ($('btnCheckCodexCli')) {
    $('btnCheckCodexCli').textContent = '检测';
  }

  state.authModalDraftSpecs = sanitizeClientModelSpecsMap(cfg.modelSpecs || {});
  state.authModalSpecModel = cfg.model || '';
  state.authModalDefaultEfforts = [...VALID_CLIENT_REASONING_EFFORTS];
  setAuthModalProtocol(ownProtocol);
  setAuthModalEffort(cfg.reasoningEffort || 'medium');
  renderAgentModalSpecsSection();
  setAgentAuthModalTab(isCliOnly ? 'cli' : 'api');
  closeAllPopovers();
  $('modalAgentAuth').classList.remove('hidden');
  if (!isAssistantCfg) checkCodexCliStatus(savedCliPath, pid);
}

$('agentAuthTabs')?.querySelectorAll('[data-auth-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setAgentAuthModalTab(btn.dataset.authTab));
});

$('btnOpenAgentAuthModal').onclick = () => {
  closeAllPopovers();
  openSettingsModal('models');
};
$('btnCheckCodexCli')?.addEventListener('click', () => {
  checkCodexCliStatus($('agentCodexCliPath')?.value?.trim() || '', state.authModalPluginId || getActivePluginId());
});
$('btnCheckAgentCliUpdate')?.addEventListener('click', () => {
  checkCodexCliStatus($('agentCodexCliPath')?.value?.trim() || '', state.authModalPluginId || getActivePluginId(), {
    forceRefresh: true
  });
});
$('btnInstallAgentCli')?.addEventListener('click', () => {
  installManagedAgentCli(state.authModalPluginId || getActivePluginId());
});
$('agentProtocolGroup')?.querySelectorAll('[data-api-proto]').forEach((btn) => {
  btn.onclick = () => setAuthModalProtocol(btn.dataset.apiProto);
});
$('btnToggleAgentApiKey')?.addEventListener('click', () => {
  const input = $('agentApiKey');
  const btn = $('btnToggleAgentApiKey');
  if (!input || !btn) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.classList.toggle('is-visible', show);
});
$('agentEffortModelSelect')?.addEventListener('change', (e) => {
  commitCurrentSpecEdits();
  if ($('agentSpecModelSelect')) $('agentSpecModelSelect').value = e.target.value;
  loadModelSpecIntoForm(e.target.value);
});
$('agentEffortGroup')?.querySelectorAll('[data-agent-effort]').forEach((btn) => {
  btn.onclick = () => toggleModalEffortLevel(btn.dataset.agentEffort);
});
$('agentSpecModelSelect')?.addEventListener('change', (e) => {
  commitCurrentSpecEdits();
  loadModelSpecIntoForm(e.target.value);
});
$('agentSpecInputGroup')?.querySelectorAll('[data-spec-input]').forEach((btn) => {
  btn.onclick = () => {
    if (btn.dataset.specInput === 'text') {
      toast('基础文本输入默认启用', '', 'warn');
      return;
    }
    btn.classList.toggle('active');
    commitCurrentSpecEdits();
  };
});
$('agentSpecEffortGroup')?.querySelectorAll('[data-spec-effort]').forEach((btn) => {
  btn.onclick = () => toggleModalEffortLevel(btn.dataset.specEffort);
});
$('agentModelSpecSection')?.querySelectorAll('[data-ctx-preset]').forEach((btn) => {
  btn.onclick = () => {
    if ($('agentSpecContextWindow')) {
      $('agentSpecContextWindow').value = formatTokenInputDisplay(Number(btn.dataset.ctxPreset));
      commitCurrentSpecEdits({ notifyClamp: true, formatInputs: true });
      syncSpecPresetHighlights();
    }
  };
});
$('agentModelSpecSection')?.querySelectorAll('[data-out-preset]').forEach((btn) => {
  btn.onclick = () => {
    if ($('agentSpecMaxOutput')) {
      $('agentSpecMaxOutput').value = formatTokenInputDisplay(Number(btn.dataset.outPreset));
      commitCurrentSpecEdits({ notifyClamp: true, formatInputs: true });
      syncSpecPresetHighlights();
    }
  };
});
$('agentSpecContextWindow')?.addEventListener('change', () => {
  commitCurrentSpecEdits({ notifyClamp: true, formatInputs: true });
  syncSpecPresetHighlights();
});
$('agentSpecContextWindow')?.addEventListener('input', () => {
  commitCurrentSpecEdits({ notifyClamp: false, formatInputs: false });
  syncSpecPresetHighlights();
});
$('agentSpecMaxOutput')?.addEventListener('change', () => {
  commitCurrentSpecEdits({ notifyClamp: true, formatInputs: true });
  syncSpecPresetHighlights();
});
$('agentSpecMaxOutput')?.addEventListener('input', () => {
  commitCurrentSpecEdits({ notifyClamp: false, formatInputs: false });
  syncSpecPresetHighlights();
});

function mergeFetchedSpecsIntoDraft(fetchedSpecs = {}) {
  for (const [mId, spec] of Object.entries(fetchedSpecs || {})) {
    if (!state.authModalDraftSpecs[mId]) {
      state.authModalDraftSpecs[mId] = sanitizeClientModelSpec(spec, {}, mId);
    } else {
      const prev = state.authModalDraftSpecs[mId];
      state.authModalDraftSpecs[mId] = sanitizeClientModelSpec(
        {
          contextWindow: prev.contextWindow ?? spec.contextWindow ?? null,
          maxOutputTokens: prev.maxOutputTokens ?? spec.maxOutputTokens ?? null,
          detectedContextWindow:
            spec.detectedContextWindow ?? spec.contextWindow ?? prev.detectedContextWindow ?? null,
          detectedMaxOutputTokens:
            spec.detectedMaxOutputTokens ?? spec.maxOutputTokens ?? prev.detectedMaxOutputTokens ?? null,
          inputTypes: prev.inputTypes?.length ? prev.inputTypes : spec.inputTypes || ['text'],
          reasoningEffort: prev.reasoningEffort || 'follow',
          supportedReasoningEfforts: prev.supportedReasoningEfforts,
          detectedFromApi: Boolean(prev.detectedFromApi || spec.detectedFromApi)
        },
        prev,
        mId
      );
    }
  }
}

function setFetchStatusLine(elId, text, statusKind = 'muted') {
  const el = $(elId);
  if (!el) return;
  const cls =
    statusKind === 'ok'
      ? 'is-ok'
      : statusKind === 'err'
      ? 'is-err'
      : statusKind === 'warn'
      ? 'is-warn'
      : 'muted';
  el.className = `fetch-status-line small ${cls}`;
  el.textContent = text || '';
}

$('btnModalFetchModels').onclick = async () => {
  const pid = state.authModalPluginId || getActivePluginId();
  const baseUrl = $('agentApiBaseUrl').value.trim();
  const apiKey = $('agentApiKey').value.trim();
  const apiProtocol = state.authModalProtocol;
  if (!baseUrl) {
    setFetchStatusLine('agentFetchStatus', '✕ 请先填写第三方 API Base URL', 'err');
    toast('请先填写第三方 API Base URL', '', 'warn');
    return;
  }
  const reqSeq = (state.authFetchSeq = (state.authFetchSeq || 0) + 1);
  setFetchStatusLine('agentFetchStatus', '正在连接接口拉取模型（自动适配代理与协议路径）...', 'muted');
  try {
    const res = await rpc(
      ACTIONS.AGENT_MODELS_FETCH,
      {
        pluginId: pid,
        authMode: 'third_party_api',
        apiProtocol,
        baseUrl,
        apiKey: apiKey || undefined,
        sessionId: state.activeSessionId || null
      },
      25000
    );
    state.agentModels = mergeAgentModelsWithDefaults(res.agentModels);
    saveLocalAgentModels(state.agentModels);
    if (reqSeq !== state.authFetchSeq || state.authModalPluginId !== pid) {
      syncActiveModelDisplay();
      return;
    }
    const updatedCfg = state.agentModels[pid];
    mergeFetchedSpecsIntoDraft(updatedCfg?.modelSpecs || {});
    if (res.normalizedBase) $('agentApiBaseUrl').value = res.normalizedBase;
    if ($('agentApiKeyHint') && updatedCfg?.hasApiKey) {
      $('agentApiKeyHint').textContent = `已保存 ${updatedCfg.apiKeyPreview}`;
      $('agentApiKeyHint').classList.add('is-saved');
    }
    const specNote = res.detectedSpecsCount ? ` · 自动识别 ${res.detectedSpecsCount} 个模型规格` : '';
    setFetchStatusLine('agentFetchStatus', `✓ 成功拉取 ${res.count} 个模型${specNote} (${res.sourceUrl || ''})`, 'ok');
    renderAgentModalSpecsSection();
    syncActiveModelDisplay();
    if (!$('modelPopover')?.classList.contains('hidden')) renderModelPopover($('modelFilterInput')?.value || '');
    toast('拉取模型成功', `${AGENT_META[pid]?.short || pid} 已获取 ${res.count} 个可用模型`);
  } catch (err) {
    const msg = /Unknown action/i.test(err.message)
      ? '请重启 PC IDE 后端进程以启用 /v1/models 拉取能力'
      : err.message;
    setFetchStatusLine('agentFetchStatus', `✕ 拉取失败：${msg}`, 'err');
    toast('拉取模型失败', msg, 'security');
  }
};

$('btnSaveAgentAuth').onclick = async () => {
  const pid = state.authModalPluginId || getActivePluginId();
  const cliPath = $('agentCodexCliPath')?.value?.trim() || '';
  const cliArgs = $('agentCliExtraArgs')?.value?.trim() || '';
  if (state.authModalCliOnly) {
    const cliPayload = {
      cliPath,
      cliArgs
    };
    if (pid === 'codex') {
      cliPayload.codexCliPath = cliPath;
    }
    const res = await updateAgentModelWithFallback(pid, cliPayload);
    $('modalAgentAuth').classList.add('hidden');
    if (res.synced) {
      const cliTitle = getAgentCliMeta(pid).titleSuffix || 'CLI';
      toast(`${getAgentMeta(pid).short} 本机 ${cliTitle} 路径已保存`, cliPath || '自动从 PATH 查找');
    }
    return;
  }

  commitCurrentSpecEdits();
  const baseUrl = $('agentApiBaseUrl').value.trim();
  const apiKey = $('agentApiKey').value.trim();
  if (!baseUrl && !cliPath) {
    toast('请输入第三方 API Base URL 或本机 CLI 路径', '', 'warn');
    return;
  }
  const currentCfg = getClientAgentConfig(pid);
  const activeModelId = currentCfg?.model || state.authModalSpecModel || '';
  const activeSpec = activeModelId ? state.authModalDraftSpecs?.[activeModelId] : null;
  const effectiveDefaultEffort = resolveClientSupportedEffort(
    state.authModalEffort,
    activeSpec?.supportedReasoningEfforts || state.authModalDefaultEfforts
  );
  const payload = {
    authMode: 'third_party_api',
    apiProtocol: state.authModalProtocol,
    reasoningEffort: effectiveDefaultEffort,
    baseUrl,
    cliPath,
    cliArgs,
    modelSpecs: state.authModalDraftSpecs
  };
  if (pid === 'codex') {
    payload.codexCliPath = cliPath;
  }
  if (apiKey) payload.apiKey = apiKey;

  const res = await updateAgentModelWithFallback(pid, payload);
  syncActiveModelDisplay();
  renderEffortUI();
  if (typeof renderSettingsModelsPane === 'function') renderSettingsModelsPane();
  if (!$('modelPopover')?.classList.contains('hidden')) renderModelPopover($('modelFilterInput')?.value || '');
  $('modalAgentAuth').classList.add('hidden');
  if (res.synced) {
    const cliTitle = getAgentCliMeta(pid).titleSuffix || 'CLI';
    toast(
      `第三方 API 与 ${cliTitle} 配置已保存`,
      `${getAgentMeta(pid).short} · ${API_PROTOCOL_META[state.authModalProtocol]?.label || state.authModalProtocol} · 档位 ${formatEffortRangeLabel(activeSpec?.supportedReasoningEfforts || state.authModalDefaultEfforts)}`
    );
  }
};
$('btnComposerHost').onclick = (e) => {
  e.stopPropagation();
  togglePopover('composerHostPopover');
};
$('btnComposerFolder').onclick = (e) => {
  e.stopPropagation();
  renderComposerFolderPopover();
  togglePopover('composerFolderPopover');
};

function getAvailableAgentChoices() {
  const choices = [];
  const seen = new Set();
  const catalogList = Array.isArray(state.catalog) ? state.catalog : [];
  const pluginList = Array.isArray(state.plugins) ? state.plugins : [];
  const catalogById = new Map(catalogList.filter((c) => c?.id).map((c) => [c.id, c]));
  const installedById = new Map(pluginList.filter((p) => p?.id).map((p) => [p.id, p]));

  const appendChoice = (id) => {
    const cleanId = String(id || '').trim();
    if (!cleanId || cleanId === 'assistant' || seen.has(cleanId)) return;
    seen.add(cleanId);
    const meta = AGENT_META[cleanId] ? { ...AGENT_META[cleanId] } : { ...getAgentMeta(cleanId) };
    const cat = catalogById.get(cleanId);
    const inst = installedById.get(cleanId);
    const cliCfg = inst?.manifest?.cliConfig || cat?.cliConfig || meta.cliConfig || null;
    const capabilities = Array.isArray(inst?.capabilities)
      ? inst.capabilities
      : Array.isArray(cat?.capabilities)
        ? cat.capabilities
        : [];
    const canWriteWorkspace = capabilities.length > 0
      ? capabilities.includes('workspace.write')
      : ['codex', 'dsh', 'zcode'].includes(cleanId);
    choices.push({
      id: cleanId,
      ...meta,
      status: inst?.status || (cat ? 'available' : 'configured'),
      isCustom: Boolean(inst?.isCustom || cat?.isCustom || meta.isCustom),
      cliCommand: cliCfg?.command || '',
      capabilities,
      canWriteWorkspace,
      description: inst?.description || cat?.description || meta.sub || ''
    });
  };

  for (const id of Object.keys(AGENT_META)) {
    appendChoice(id);
  }
  for (const item of pluginList) {
    appendChoice(item?.id);
  }
  for (const item of catalogList) {
    appendChoice(item?.id);
  }
  if (state.agentModels && typeof state.agentModels === 'object') {
    for (const id of Object.keys(state.agentModels)) {
      appendChoice(id);
    }
  }
  return choices;
}

function bindHorizontalWheelScroll(el) {
  if (!el || el.dataset.hwheelBound === '1') return;
  el.dataset.hwheelBound = '1';
  el.addEventListener(
    'wheel',
    (e) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!delta) return;
      e.preventDefault();
      e.stopPropagation();
      el.scrollLeft += delta;
    },
    { passive: false }
  );
}

function formatAgentShort(id) {
  if (id === 'auto') return '自动';
  return getAgentMeta(id).short;
}

function renderOrchRoleMiniHtml(id, { emptyLabel = '手动' } = {}) {
  if (id === 'auto') return '<span class="orch-mini-auto">✦ 自动</span>';
  if (!id) return `<span class="orch-mini-muted">${escapeHtml(emptyLabel)}</span>`;
  return `<span class="orch-mini-agent">${renderAgentIcon(id, 'xs')}<span>${escapeHtml(formatAgentShort(id))}</span></span>`;
}

function renderOrchWorkersMiniHtml(ids = []) {
  const list = Array.isArray(ids) && ids.length ? ids : ['dsh'];
  if (list.includes('auto')) return '<span class="orch-mini-auto">✦ 自动</span>';
  return list
    .map((id) => renderOrchRoleMiniHtml(id))
    .join('<span class="orch-mini-plus">+</span>');
}

function buildOrchChipTitle(ag, roleHint = '') {
  const probe = state.cliProbeCache?.[ag.id] || null;
  const statusLabel =
    ag.status === 'running'
      ? probe
        ? probe.available
          ? 'CLI 运行中'
          : ag.id === 'antigravity'
            ? 'CLI 不可用（无 API 回退）'
            : '未安装 CLI（API 回退）'
        : '已启用'
      : ag.status === 'stopped'
      ? '已安装(未启动)'
      : ag.status === 'available'
      ? '插件目录'
      : '已配置';
  const parts = [ag.label || ag.short || ag.id];
  if (ag.cliCommand) parts.push(`CLI: ${ag.cliCommand}`);
  if (ag.id === 'antigravity') parts.push('只读规划；提示词与工作区内容将发送给 Google');
  parts.push(statusLabel);
  if (roleHint) parts.push(roleHint);
  return parts.join(' · ');
}

function ensureOrchEnabledOnEdit(orch) {
  const wasOff = !orch.enabled;
  orch.v = 2;
  orch.enabled = true;
  orch.userExplicitlyDisabled = false;
  if (wasOff) {
    toast('已自动开启主/子协同', '后续任务将严格按当前顺序链执行');
  }
}

function renderOrchControls() {
  const orch = state.orchestration;
  const choices = getAvailableAgentChoices();
  const activeSinglePid =
    state.activeSession?.activePluginId ||
    (choices.some((c) => c.id === orch.singlePluginId) ? orch.singlePluginId : 'dsh');
  const singleLabel = formatAgentShort(activeSinglePid);
  const masterLabel = formatAgentShort(orch.masterPluginId);
  const workerLabel = (orch.workerPluginIds || []).map(formatAgentShort).join('+') || 'DSH';
  const reviewLabel = orch.reviewerPluginId ? formatAgentShort(orch.reviewerPluginId) : '手动';
  const isEnabled = Boolean(orch.enabled);

  $('btnOrchToggle')?.classList.toggle('is-on', isEnabled);
  $('btnOrchToggle')?.classList.toggle('is-off', !isEnabled);
  const toggleLabelEl = $('btnOrchToggle')?.querySelector('span:last-child');
  if (toggleLabelEl) {
    toggleLabelEl.textContent = isEnabled ? '主/子协同' : '单 Agent';
  }
  $('btnComposerOrch')?.classList.toggle('is-on', isEnabled);
  $('btnComposerOrch')?.classList.toggle('is-off', !isEnabled);
  if ($('btnComposerOrch')) {
    $('btnComposerOrch').title = isEnabled
      ? `协同链路（已启用）：主 ${masterLabel} → 子 ${workerLabel} → 验 ${reviewLabel}（点击自定义搭配或切换单 Agent）`
      : `当前单 Agent 模式：${singleLabel}（点击在右上角切换 Agent 或开启主/子协同）`;
  }
  if ($('composerOrchSummary')) {
    $('composerOrchSummary').innerHTML = isEnabled
      ? `${renderOrchRoleMiniHtml(orch.masterPluginId)}<span class="orch-summary-arrow">→</span>${renderOrchWorkersMiniHtml(orch.workerPluginIds)}<span class="orch-summary-arrow">→</span>${renderOrchRoleMiniHtml(orch.reviewerPluginId, { emptyLabel: '手动' })}`
      : `<span class="orch-single-tag">单支</span>${renderOrchRoleMiniHtml(activeSinglePid)}`;
  }
  if ($('chkOrchEnabled')) {
    $('chkOrchEnabled').checked = isEnabled;
    $('chkOrchEnabled').closest('.orch-switch')?.classList.toggle('is-on', isEnabled);
  }
  if ($('orchEnabledLabel')) $('orchEnabledLabel').textContent = isEnabled ? '协同已开' : '单 Agent';
  $('orchSingleCard')?.classList.toggle('is-active-mode', !isEnabled);
  $('orchRoleCard')?.classList.toggle('is-active-mode', isEnabled);
  $('orchRoleCard')?.classList.toggle('is-dimmed-mode', !isEnabled);

  const singleBox = $('orchSingleOptions');
  if (singleBox) {
    bindHorizontalWheelScroll(singleBox);
    const prevScrollLeft = singleBox.scrollLeft;
    singleBox.innerHTML = '';
    for (const ag of choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orch-chip ${activeSinglePid === ag.id ? 'active' : ''}`;
      btn.title = buildOrchChipTitle(ag, '设为当前会话 / 单 Agent 执行分支');
      btn.innerHTML = `${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)}</span>`;
      btn.onclick = async () => {
        orch.singlePluginId = ag.id;
        saveOrchConfig();
        if (state.activeSessionId && state.activeSession?.activePluginId !== ag.id) {
          if (state.activeTaskId) {
            toast('当前有任务正在执行', '请等待完成后再切换会话 Agent', 'warn');
            return;
          }
          await switchAgentCmd(ag.id);
        } else if (!state.activeSessionId) {
          syncActiveModelDisplay();
        }
        renderOrchControls();
      };
      singleBox.appendChild(btn);
    }
    singleBox.scrollLeft = prevScrollLeft;
  }

  const promptEl = $('promptInput');
  if (promptEl) {
    promptEl.placeholder = isEnabled
      ? `协同已开启：主 ${masterLabel} 仅规划拆解 → ${workerLabel} 编码实现${orch.reviewerPluginId ? ` → ${reviewLabel} 验收` : '，完成后可手动选择验收 Agent'}`
      : `当前单 Agent：${singleLabel} · 可在右上角切换或开启「主/子协同」，@ 提及文件，/ 快捷操作`;
  }

  const masterBox = $('orchMasterOptions');
  if (masterBox) {
    bindHorizontalWheelScroll(masterBox);
    const prevScrollLeft = masterBox.scrollLeft;
    masterBox.innerHTML = '';
    const autoMasterBtn = document.createElement('button');
    autoMasterBtn.type = 'button';
    autoMasterBtn.className = `orch-chip orch-chip-auto ${orch.masterPluginId === 'auto' ? 'active' : ''}`;
    autoMasterBtn.title = '由 IDE 已接入模型自动判断并选择主 Agent';
    autoMasterBtn.textContent = '✦ 自动';
    autoMasterBtn.onclick = () => {
      orch.masterPluginId = 'auto';
      ensureOrchEnabledOnEdit(orch);
      saveOrchConfig();
      renderOrchControls();
    };
    masterBox.appendChild(autoMasterBtn);

    for (const ag of choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orch-chip ${orch.masterPluginId === ag.id ? 'active' : ''}`;
      btn.title = buildOrchChipTitle(ag, '设为规划主 Agent');
      btn.innerHTML = `${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)}</span>`;
      btn.onclick = () => {
        orch.masterPluginId = ag.id;
        ensureOrchEnabledOnEdit(orch);
        saveOrchConfig();
        renderOrchControls();
      };
      masterBox.appendChild(btn);
    }
    masterBox.scrollLeft = prevScrollLeft;
  }

  const workerBox = $('orchWorkerOptions');
  if (workerBox) {
    bindHorizontalWheelScroll(workerBox);
    const prevScrollLeft = workerBox.scrollLeft;
    workerBox.innerHTML = '';
    const isAutoWorkers = (orch.workerPluginIds || []).includes('auto');
    const autoWorkerBtn = document.createElement('button');
    autoWorkerBtn.type = 'button';
    autoWorkerBtn.className = `orch-chip orch-chip-auto ${isAutoWorkers ? 'active' : ''}`;
    autoWorkerBtn.title = '由 IDE 已接入模型自动判断并选择 1~2 个子 Agent';
    autoWorkerBtn.textContent = '✦ 自动';
    autoWorkerBtn.onclick = () => {
      orch.workerPluginIds = ['auto'];
      ensureOrchEnabledOnEdit(orch);
      saveOrchConfig();
      renderOrchControls();
    };
    workerBox.appendChild(autoWorkerBtn);

    for (const ag of choices.filter((item) => item.canWriteWorkspace)) {
      const selected = !isAutoWorkers && orch.workerPluginIds.includes(ag.id);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orch-chip ${selected ? 'active' : ''}`;
      btn.title = buildOrchChipTitle(ag, '点击勾选/取消执行子 Agent');
      btn.innerHTML = `${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)}</span>${selected ? '<span class="orch-check">✓</span>' : ''}`;
      btn.onclick = () => {
        if ((orch.workerPluginIds || []).includes('auto')) {
          orch.workerPluginIds = [ag.id];
        } else if (selected) {
          if (orch.workerPluginIds.length <= 1) {
            toast('至少保留一个子 Agent（或选择「✦ 自动」）', '', 'warn');
            return;
          }
          orch.workerPluginIds = orch.workerPluginIds.filter((id) => id !== ag.id);
        } else {
          orch.workerPluginIds = [...orch.workerPluginIds, ag.id];
        }
        ensureOrchEnabledOnEdit(orch);
        saveOrchConfig();
        renderOrchControls();
      };
      workerBox.appendChild(btn);
    }
    workerBox.scrollLeft = prevScrollLeft;
  }

  const reviewBox = $('orchReviewerOptions');
  if (reviewBox) {
    bindHorizontalWheelScroll(reviewBox);
    const prevScrollLeft = reviewBox.scrollLeft;
    reviewBox.innerHTML = '';
    const autoReviewBtn = document.createElement('button');
    autoReviewBtn.type = 'button';
    autoReviewBtn.className = `orch-chip orch-chip-auto ${orch.reviewerPluginId === 'auto' ? 'active' : ''}`;
    autoReviewBtn.title = '由 IDE 已接入模型自动判断并指派验收 Agent';
    autoReviewBtn.textContent = '✦ 自动';
    autoReviewBtn.onclick = () => {
      orch.reviewerPluginId = 'auto';
      ensureOrchEnabledOnEdit(orch);
      saveOrchConfig();
      renderOrchControls();
    };
    reviewBox.appendChild(autoReviewBtn);

    const manualBtn = document.createElement('button');
    manualBtn.type = 'button';
    manualBtn.className = `orch-chip ${!orch.reviewerPluginId ? 'active' : ''}`;
    manualBtn.title = '任务完成后在对话底部手动选择验收 Agent';
    manualBtn.textContent = '手动';
    manualBtn.onclick = () => {
      orch.reviewerPluginId = null;
      ensureOrchEnabledOnEdit(orch);
      saveOrchConfig();
      renderOrchControls();
    };
    reviewBox.appendChild(manualBtn);

    for (const ag of choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `orch-chip ${orch.reviewerPluginId === ag.id ? 'active' : ''}`;
      btn.title = buildOrchChipTitle(ag, '设为验收 Agent');
      btn.innerHTML = `${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)}</span>`;
      btn.onclick = () => {
        orch.reviewerPluginId = ag.id;
        ensureOrchEnabledOnEdit(orch);
        saveOrchConfig();
        renderOrchControls();
      };
      reviewBox.appendChild(btn);
    }
    reviewBox.scrollLeft = prevScrollLeft;
  }

  const hasAutoRole =
    orch.masterPluginId === 'auto' ||
    (orch.workerPluginIds || []).includes('auto') ||
    orch.reviewerPluginId === 'auto';
  $('orchAutoHint')?.classList.toggle('hidden', !hasAutoRole);

  const preview = $('orchChainPreview');
  if (preview) {
    preview.innerHTML = `
      <span class="orch-pipe-node stage-master"><span class="orch-pipe-role">主</span>${renderOrchRoleMiniHtml(orch.masterPluginId)}</span>
      <span class="orch-pipe-arrow">→</span>
      <span class="orch-pipe-node stage-worker"><span class="orch-pipe-role">子</span>${renderOrchWorkersMiniHtml(orch.workerPluginIds)}</span>
      <span class="orch-pipe-arrow">→</span>
      <span class="orch-pipe-node stage-reviewer"><span class="orch-pipe-role">验</span>${renderOrchRoleMiniHtml(orch.reviewerPluginId, { emptyLabel: '手动' })}</span>
    `;
  }
  scheduleComposerResponsiveLayout();
}

renderOrchControls();

$('btnOrchToggle').onclick = (e) => {
  e.stopPropagation();
  state.orchestration.v = 2;
  state.orchestration.enabled = !state.orchestration.enabled;
  state.orchestration.userExplicitlyDisabled = !state.orchestration.enabled;
  saveOrchConfig();
  renderOrchControls();
  toast(
    state.orchestration.enabled ? '已开启主/子 Agent 协同模式' : '已切换回单 Agent 模式',
    state.orchestration.enabled ? $('composerOrchSummary')?.textContent || '' : ''
  );
};

$('btnComposerOrch').onclick = (e) => {
  e.stopPropagation();
  renderOrchControls();
  togglePopover('composerOrchPopover');
};

$('composerOrchPopover')?.addEventListener('click', (e) => e.stopPropagation());

$('chkOrchEnabled').onchange = () => {
  state.orchestration.v = 2;
  state.orchestration.enabled = Boolean($('chkOrchEnabled').checked);
  state.orchestration.userExplicitlyDisabled = !state.orchestration.enabled;
  saveOrchConfig();
  renderOrchControls();
};

document.addEventListener('click', () => closeAllPopovers());

$('btnCtxOpenPairing').onclick = () => { closeAllPopovers(); openPairingPage(); };
$('btnCtxOpenSettings').onclick = () => { closeAllPopovers(); openSettingsModal(); };
$('btnComposerPickFolder').onclick = () => { closeAllPopovers(); $('btnPickLocalFolder').click(); };
$('btnComposerCreateFolder').onclick = () => { closeAllPopovers(); openNewSessionModal('create'); };
$('btnComposerManageFolder').onclick = () => { closeAllPopovers(); openWorkspaceModal(); };
$('btnComposerAttach')?.addEventListener('click', () => {
  closeAllPopovers();
  $('composerFileInput')?.click();
});
$('composerFileInput')?.addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  if (files.length > 0) uploadComposerFiles(files);
});

const MAX_COMPOSER_ATTACHMENTS = 10;
const MAX_COMPOSER_FILE_BYTES = 20 * 1024 * 1024;
const MIME_EXT_CLIENT_MAP = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/plain': 'txt',
  'text/markdown': 'md'
};

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function getAttachmentExtBadge(name = '', mimeType = '') {
  const m = String(name || '').trim().match(/\.([a-zA-Z0-9]{1,8})$/);
  if (m) return m[1].toUpperCase();
  const baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return (MIME_EXT_CLIENT_MAP[baseMime] || baseMime.split('/').pop() || 'FILE').slice(0, 6).toUpperCase();
}

function openImageLightbox(url, caption = '图片预览') {
  const modal = $('modalImageLightbox');
  const img = $('lightboxImg');
  const cap = $('lightboxCaption');
  if (!modal || !img) return;
  img.src = url || '';
  if (cap) cap.textContent = caption || '图片预览';
  modal.classList.remove('hidden');
}

function closeImageLightbox() {
  const modal = $('modalImageLightbox');
  const img = $('lightboxImg');
  if (modal) modal.classList.add('hidden');
  if (img) img.src = '';
}

$('btnCloseImageLightbox')?.addEventListener('click', closeImageLightbox);
$('modalImageLightbox')?.addEventListener('click', (e) => {
  if (e.target === $('modalImageLightbox')) closeImageLightbox();
});

function clearPendingAttachments({ keepUrls = false } = {}) {
  if (!keepUrls && Array.isArray(state.pendingAttachments)) {
    for (const att of state.pendingAttachments) {
      if (att?.localPreviewUrl) {
        try {
          URL.revokeObjectURL(att.localPreviewUrl);
        } catch {}
      }
    }
  }
  state.pendingAttachments = [];
  renderComposerAttachments();
}

function removePendingAttachment(attId) {
  const idx = (state.pendingAttachments || []).findIndex((a) => a.id === attId);
  if (idx < 0) return;
  const [removed] = state.pendingAttachments.splice(idx, 1);
  if (removed?.localPreviewUrl) {
    try {
      URL.revokeObjectURL(removed.localPreviewUrl);
    } catch {}
  }
  renderComposerAttachments();
}

function renderComposerAttachments() {
  const strip = $('composerAttachmentStrip');
  if (!strip) return;
  const list = Array.isArray(state.pendingAttachments) ? state.pendingAttachments : [];
  const uploading = Number(state.uploadingAttachmentCount || 0);
  if (list.length === 0 && uploading <= 0) {
    strip.innerHTML = '';
    strip.classList.add('hidden');
    syncComposerSendButtons();
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = '';

  for (const att of list) {
    const isImg = att.kind === 'image' && (att.localPreviewUrl || att.previewUrl);
    const chip = document.createElement('div');
    chip.className = `composer-att-chip ${isImg ? 'composer-att-img-chip' : 'composer-att-file-chip'}`;
    chip.title = `${att.name} (${formatFileSize(att.size)})`;

    if (isImg) {
      const imgUrl = att.localPreviewUrl || att.previewUrl;
      const img = document.createElement('img');
      img.className = 'composer-att-thumb';
      img.src = imgUrl;
      img.alt = att.name || '图片预览';
      img.onclick = () => openImageLightbox(imgUrl, att.name || '图片预览');
      chip.appendChild(img);
    } else {
      const badge = getAttachmentExtBadge(att.name, att.mimeType);
      chip.innerHTML = `
        <span class="composer-att-ext">${escapeHtml(badge)}</span>
        <span class="composer-att-meta">
          <span class="composer-att-name">${escapeHtml(att.name || '未命名文件')}</span>
          <span class="composer-att-size">${escapeHtml(formatFileSize(att.size))}</span>
        </span>
      `;
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'composer-att-remove';
    rmBtn.title = '移除附件';
    rmBtn.textContent = '×';
    rmBtn.onclick = (e) => {
      e.stopPropagation();
      removePendingAttachment(att.id);
    };
    chip.appendChild(rmBtn);
    strip.appendChild(chip);
  }

  if (uploading > 0) {
    const prog = document.createElement('div');
    prog.className = 'composer-att-uploading';
    prog.textContent = `⏳ 正在上传 ${uploading} 个附件...`;
    strip.appendChild(prog);
  }
  syncComposerSendButtons();
}

function buildPastedFileName(file) {
  const rawName = String(file?.name || '').trim();
  if (rawName && rawName !== 'image.png' && rawName !== 'blob') {
    return rawName;
  }
  const mime = String(file?.type || '').toLowerCase();
  const now = new Date();
  const stamp = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');
  const ext = MIME_EXT_CLIENT_MAP[mime] || (mime.startsWith('image/') ? 'png' : 'bin');
  if (mime.startsWith('image/')) return `pasted-image-${stamp}.${ext}`;
  return rawName && rawName !== 'blob' ? rawName : `pasted-file-${stamp}.${ext}`;
}

async function uploadComposerFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (files.length === 0) return;

  const currentCount = Array.isArray(state.pendingAttachments) ? state.pendingAttachments.length : 0;
  const availableSlots = Math.max(0, MAX_COMPOSER_ATTACHMENTS - currentCount);
  if (availableSlots <= 0) {
    toast('附件数量已达上限', `单次最多附加 ${MAX_COMPOSER_ATTACHMENTS} 个图片或文件`, 'warn');
    return;
  }

  const batch = files.slice(0, availableSlots);
  if (files.length > availableSlots) {
    toast('部分文件未添加', `单次最多保留 ${MAX_COMPOSER_ATTACHMENTS} 个附件，已截取前 ${availableSlots} 个`, 'warn');
  }

  const sid = state.activeSessionId || 'global';
  for (const file of batch) {
    if (file.size <= 0) {
      toast('忽略空文件', `${file.name || '未命名文件'} 大小为 0 B`, 'warn');
      continue;
    }
    if (file.size > MAX_COMPOSER_FILE_BYTES) {
      toast('附件过大', `${file.name || '文件'} 超过 20 MB 上限`, 'warn');
      continue;
    }

    const fileName = buildPastedFileName(file);
    const mimeType = String(file.type || 'application/octet-stream');
    state.uploadingAttachmentCount += 1;
    renderComposerAttachments();
    try {
      const buf = await file.arrayBuffer();
      const url = `/api/attachments/upload?sessionId=${encodeURIComponent(sid)}&name=${encodeURIComponent(fileName)}&mime=${encodeURIComponent(mimeType)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.ok || !json?.attachment) {
        throw new Error(json?.error || `HTTP ${resp.status}`);
      }
      const savedAtt = {
        ...json.attachment,
        localPreviewUrl: json.attachment.kind === 'image' ? URL.createObjectURL(file) : ''
      };
      state.pendingAttachments.push(savedAtt);
    } catch (err) {
      toast('附件上传失败', `${fileName}: ${err?.message || '请稍后重试'}`, 'security');
    } finally {
      state.uploadingAttachmentCount = Math.max(0, state.uploadingAttachmentCount - 1);
      renderComposerAttachments();
    }
  }
}

function extractClipboardFiles(clipboardData) {
  if (!clipboardData) return [];
  const itemFiles = [];
  const items = Array.from(clipboardData.items || []);
  for (const item of items) {
    if (item && item.kind === 'file') {
      const f = item.getAsFile?.();
      if (f) itemFiles.push(f);
    }
  }
  if (itemFiles.length > 0) return itemFiles;
  return Array.from(clipboardData.files || []).filter(Boolean);
}

function handleComposerPaste(e) {
  const cd = e.clipboardData;
  if (!cd) return;
  const files = extractClipboardFiles(cd);
  if (files.length === 0) return;

  const plainText = cd.getData('text/plain') || '';
  const htmlText = cd.getData('text/html') || '';
  const allGenericSnapshotImages = files.every((f) => {
    const nm = String(f.name || '').trim().toLowerCase();
    return String(f.type || '').startsWith('image/') && (!nm || nm === 'image.png' || nm === 'blob');
  });
  if (plainText.trim() && htmlText.trim() && allGenericSnapshotImages) {
    // Rich-text copy (Word/WPS/Excel/Web selection) where clipboard carries an auxiliary image snapshot: preserve text paste.
    return;
  }

  e.preventDefault();
  uploadComposerFiles(files);
}

function isBlockingFormModalOpen() {
  const modalIds = [
    'modalSettings',
    'modalAgentAuth',
    'modalNewSession',
    'modalRenameItem',
    'modalConfirmDelete',
    'modalWorkspace',
    'modalCustomCliPlugin',
    'modalAppPlugin'
  ];
  return modalIds.some((id) => {
    const el = $(id);
    return el && !el.classList.contains('hidden');
  });
}

$('promptInput')?.addEventListener('paste', handleComposerPaste);

document.addEventListener('paste', (e) => {
  const target = e.target;
  if (target === $('promptInput') || target?.closest?.('#agentComposerBox')) return;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  if (isBlockingFormModalOpen()) return;
  const cd = e.clipboardData;
  if (!cd) return;
  const files = extractClipboardFiles(cd);
  if (files.length === 0) return;

  const plainText = cd.getData('text/plain') || '';
  const htmlText = cd.getData('text/html') || '';
  const allGenericSnapshotImages = files.every((f) => {
    const nm = String(f.name || '').trim().toLowerCase();
    return String(f.type || '').startsWith('image/') && (!nm || nm === 'image.png' || nm === 'blob');
  });
  if (plainText.trim() && htmlText.trim() && allGenericSnapshotImages) {
    return;
  }

  e.preventDefault();
  if (typeof openSpecialTab === 'function') openSpecialTab('agent');
  uploadComposerFiles(files);
  $('promptInput')?.focus();
});

let windowDragDepth = 0;
function hasFilesTransfer(dt) {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  return types.includes('Files') || (dt.files && dt.files.length > 0);
}

function setGlobalDragActive(active) {
  const on = Boolean(active);
  $('globalDropOverlay')?.classList.toggle('hidden', !on);
  $('agentComposerBox')?.classList.toggle('is-dragover', on);
  $('composerDropOverlay')?.classList.toggle('hidden', !on);
}

function extractDroppedRegularFiles(dataTransfer) {
  if (!dataTransfer) return { files: [], skippedDirs: 0 };
  const files = [];
  let skippedDirs = 0;
  const items = Array.from(dataTransfer.items || []);
  if (items.length > 0) {
    for (const item of items) {
      if (!item || item.kind !== 'file') continue;
      const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) {
        skippedDirs += 1;
        continue;
      }
      const f = item.getAsFile?.();
      if (f) files.push(f);
    }
    if (files.length > 0 || skippedDirs > 0) {
      return { files, skippedDirs };
    }
  }
  return {
    files: Array.from(dataTransfer.files || []).filter(Boolean),
    skippedDirs: 0
  };
}

document.addEventListener('dragstart', (e) => {
  const t = e.target;
  if (!(t instanceof Element)) return;
  if (
    (t.tagName === 'IMG' && t.getAttribute('draggable') !== 'true') ||
    t.closest('.agent-brand-icon, .orch-popover, .orch-chip, .orch-flow-pill, .composer-orch-bar, .wh-card, .of-filter-chip')
  ) {
    e.preventDefault();
  }
});

document.addEventListener(
  'drop',
  (e) => {
    if (hasFilesTransfer(e.dataTransfer)) return;
    const target = e.target;
    if (!(target instanceof Element) || !target.closest('textarea, input')) return;
    const uriText = String(e.dataTransfer?.getData('text/uri-list') || '');
    const plainText = String(e.dataTransfer?.getData('text/plain') || '');
    const htmlText = String(e.dataTransfer?.getData('text/html') || '');
    if (
      /\/assets\/icons\//i.test(uriText) ||
      /\/assets\/icons\//i.test(plainText) ||
      /agent-brand-icon|\/assets\/icons\//i.test(htmlText)
    ) {
      e.preventDefault();
    }
  },
  true
);

window.addEventListener('dragenter', (e) => {
  if (!hasFilesTransfer(e.dataTransfer)) return;
  e.preventDefault();
  windowDragDepth += 1;
  setGlobalDragActive(true);
});

window.addEventListener('dragover', (e) => {
  if (!hasFilesTransfer(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  setGlobalDragActive(true);
});

window.addEventListener('dragleave', (e) => {
  if (!hasFilesTransfer(e.dataTransfer) && windowDragDepth === 0) return;
  windowDragDepth = Math.max(0, windowDragDepth - 1);
  if (windowDragDepth === 0 || (e.relatedTarget === null && e.clientX === 0 && e.clientY === 0)) {
    windowDragDepth = 0;
    setGlobalDragActive(false);
  }
});

window.addEventListener('drop', (e) => {
  if (!hasFilesTransfer(e.dataTransfer)) return;
  e.preventDefault();
  windowDragDepth = 0;
  setGlobalDragActive(false);

  const { files, skippedDirs } = extractDroppedRegularFiles(e.dataTransfer);
  if (skippedDirs > 0) {
    toast('暂不支持直接拖入文件夹', '已忽略文件夹，请直接拖入具体图片或文件', 'warn');
  }
  if (files.length > 0) {
    if (typeof openSpecialTab === 'function') openSpecialTab('agent');
    uploadComposerFiles(files);
    $('promptInput')?.focus();
  }
});

window.addEventListener('dragend', () => {
  windowDragDepth = 0;
  setGlobalDragActive(false);
});

window.addEventListener('blur', () => {
  if (windowDragDepth > 0) {
    windowDragDepth = 0;
    setGlobalDragActive(false);
  }
});

const WD_SENS_LABELS = {
  strict: '严格 0.65x',
  balanced: '均衡·自动',
  relaxed: '宽松 1.6x'
};

function saveDefenseBreakerConfig() {
  try {
    localStorage.setItem('dsh_defense_breaker_v1', JSON.stringify(state.defenseBreaker));
  } catch {}
}

function getActiveDefenseCount(cfg = state.defenseBreaker) {
  if (!cfg?.enabled) return 0;
  return (
    (cfg.antiStall ? 1 : 0) +
    (cfg.antiGptDefensive ? 1 : 0) +
    (cfg.antiDsOverthink ? 1 : 0)
  );
}

function getDefensePayload(cfg = state.defenseBreaker) {
  const antiStall = Boolean(cfg?.antiStall);
  const antiGptDefensive = Boolean(cfg?.antiGptDefensive);
  const antiDsOverthink = Boolean(cfg?.antiDsOverthink);
  const enabled = Boolean(cfg?.enabled) && (antiStall || antiGptDefensive || antiDsOverthink);
  return {
    enabled,
    antiStall: enabled && antiStall,
    antiGptDefensive: enabled && antiGptDefensive,
    antiDsOverthink: enabled && antiDsOverthink,
    sensitivity: cfg?.sensitivity || 'balanced'
  };
}

function stopWatchdogRuntime() {
  if (state.watchdogRuntime?.timer) {
    clearInterval(state.watchdogRuntime.timer);
  }
  state.watchdogRuntime = { taskId: null, estimatedSec: 0, startedAt: 0, timer: null, state: 'stopped' };
  $('btnDefenseBreaker')?.classList.remove('is-alerting');
  renderDefenseBreakerUi();
}

function renderDefenseBreakerUi() {
  const cfg = state.defenseBreaker || {
    enabled: false,
    antiStall: true,
    antiGptDefensive: true,
    antiDsOverthink: true,
    sensitivity: 'balanced'
  };
  const activeCnt = getActiveDefenseCount(cfg);
  const isOn = activeCnt > 0;
  const btn = $('btnDefenseBreaker');
  const badge = $('wdPopStatusBadge');
  const checkNowBtn = $('btnWdCheckNow');
  const pill = $('streamWatchdogPill');
  const rt = state.watchdogRuntime || {};
  const isMonitoring = Boolean(rt.taskId && rt.state !== 'stopped' && state.activeTaskId === rt.taskId);
  const elapsedSec = isMonitoring && rt.startedAt ? Math.max(0, Math.round((Date.now() - rt.startedAt) / 1000)) : 0;
  const estSec = Number(rt.estimatedSec || 0);
  const overrun = isMonitoring && estSec > 0 && elapsedSec >= estSec;

  if (btn) {
    btn.classList.toggle('is-on', isOn);
    btn.classList.toggle('is-alerting', Boolean(state.activeWatchdogAlert) || overrun);
    btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
    if (isMonitoring && estSec > 0) {
      btn.title = `破解防御监护运行中 · 已开 ${activeCnt} 项 (${WD_SENS_LABELS[cfg.sensitivity] || cfg.sensitivity}) · ${elapsedSec}s/${estSec}s（点击展开设置）`;
    } else if (isOn) {
      btn.title = `破解防御：已启用 ${activeCnt} 项 (${WD_SENS_LABELS[cfg.sensitivity] || cfg.sensitivity})（点击配置开关）`;
    } else {
      btn.title = '破解防御：已关闭（点击展开选项开关）';
    }
  }

  if (badge) {
    badge.textContent = isOn
      ? isMonitoring
        ? `监控中 ${elapsedSec}s/${estSec}s`
        : `已开 ${activeCnt} 项`
      : '已关闭';
    badge.classList.toggle('ok', isOn && !overrun);
    badge.classList.toggle('warn', overrun);
  }

  if ($('chkWdMasterEnabled')) $('chkWdMasterEnabled').checked = Boolean(cfg.enabled);
  if ($('chkWdAntiStall')) $('chkWdAntiStall').checked = Boolean(cfg.antiStall);
  if ($('chkWdAntiGpt')) $('chkWdAntiGpt').checked = Boolean(cfg.antiGptDefensive);
  if ($('chkWdAntiDs')) $('chkWdAntiDs').checked = Boolean(cfg.antiDsOverthink);

  document.querySelectorAll('#wdSensitivityOptions [data-wd-sensitivity]').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.wdSensitivity === cfg.sensitivity);
  });

  if (checkNowBtn) {
    checkNowBtn.disabled = !state.activeTaskId;
  }

  if (pill) {
    if (isMonitoring && estSec > 0) {
      pill.textContent = overrun
        ? `🛡⚡ 超出预估 ${elapsedSec}s/${estSec}s · 巡检`
        : `🛡 监护 ${elapsedSec}s / ~${estSec}s`;
      pill.classList.toggle('is-overrun', overrun);
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
  }
  scheduleComposerResponsiveLayout();
}

function handleWatchdogStatusEvent(payload) {
  if (!payload || payload.state === 'stopped') {
    stopWatchdogRuntime();
    return;
  }
  const estSec = Math.max(1, Number(payload.estimatedSec || 40));
  const elapsedSec = Math.max(0, Number(payload.elapsedSec || 0));
  const startedAt = Date.now() - elapsedSec * 1000;
  if (state.watchdogRuntime?.timer) {
    clearInterval(state.watchdogRuntime.timer);
  }
  state.watchdogRuntime = {
    taskId: payload.taskId,
    estimatedSec: estSec,
    startedAt,
    state: payload.state,
    timer: setInterval(() => {
      if (!state.activeTaskId || state.activeTaskId !== state.watchdogRuntime?.taskId) {
        stopWatchdogRuntime();
        return;
      }
      renderDefenseBreakerUi();
    }, 1000)
  };
  renderDefenseBreakerUi();
  if (payload.note && payload.state === 'extended_ok') {
    toast('破解防御巡检：任务正常推进', payload.note);
  }
}

const WD_TYPE_LABELS = {
  defensive_coding: 'GPT 防御性编程',
  ds_overthink: 'DS 雷霆大思考',
  infinite_loop: '疑似死循环',
  stall: '响应停滞卡死',
  overrun: '超出预估耗时',
  normal: '手动巡检正常'
};

function openWatchdogAlertModal(alert) {
  if (!alert?.alertId) return;
  state.activeWatchdogAlert = alert;
  const scopeText = alert.scope === 'subtask' ? `子任务 · ${formatAgentShort(alert.pluginId)}` : `主任务 · ${formatAgentShort(alert.pluginId)}`;
  $('wdAlertScopeBadge').textContent = scopeText;
  $('wdAlertTypeBadge').textContent = WD_TYPE_LABELS[alert.diagnosisType] || alert.diagnosisType || '异常卡滞';
  $('wdAlertTimeBadge').textContent = `${alert.elapsedSec || 0}s / 预估 ${alert.estimatedSec || 0}s`;
  const matchedSession = state.sessions.find((s) => s.id === alert.sessionId);
  if ($('wdAlertSessionTitle')) {
    $('wdAlertSessionTitle').textContent = alert.sessionTitle || matchedSession?.title || alert.sessionId || '--';
  }
  const jumpBtn = $('btnWdJumpSession');
  if (jumpBtn) {
    const isOtherSession = Boolean(alert.sessionId && alert.sessionId !== state.activeSessionId);
    jumpBtn.classList.toggle('is-highlight', isOtherSession);
    jumpBtn.textContent = isOtherSession ? '跳转至异常会话 ↗' : '定位当前会话 ↗';
  }
  if ($('wdAlertSubtitle')) {
    $('wdAlertSubtitle').textContent =
      alert.diagnosisType === 'ds_overthink'
        ? '监测到思考流反复反刍/滞留未输出正文，请选择处理方式（未确认前不会中断）：'
        : alert.diagnosisType === 'defensive_coding'
        ? '监测到过度防御性改写/反复校验迹象，可直接在原会话纠偏或新建干净破局会话跳转：'
        : '任务触发防御巡检告警，请选择处理方式（未确认前不会擅自中断）：';
  }
  $('wdAlertReason').textContent = alert.reason || '任务触发防御检测告警';
  $('wdAlertEvidence').textContent = alert.evidence || '暂无额外日志线索';
  $('wdAlertPlan').textContent = alert.suggestedBreakPlan || '建议注入破局规则重跑、新建破局会话或由 IDE 模型直接接管收尾';

  ['btnWdWait', 'btnWdBreakRetry', 'btnWdBreakSession', 'btnWdTakeover', 'btnWdJumpSession'].forEach((id) => {
    if ($(id)) $(id).disabled = false;
  });
  $('modalWatchdogAlert')?.classList.remove('hidden');
  renderDefenseBreakerUi();
  toast('🛡⚡ 破解防御监测到异常', `${scopeText} · ${WD_TYPE_LABELS[alert.diagnosisType] || '防御告警'}`, 'warn');
}

async function submitWatchdogResponse(action) {
  const alert = state.activeWatchdogAlert;
  if (!alert?.alertId) return;
  const ids = ['btnWdWait', 'btnWdBreakRetry', 'btnWdBreakSession', 'btnWdTakeover', 'btnWdJumpSession'];
  ids.forEach((id) => { if ($(id)) $(id).disabled = true; });
  try {
    const res = await rpc(ACTIONS.WATCHDOG_RESPOND, { alertId: alert.alertId, action });
    state.activeWatchdogAlert = null;
    $('modalWatchdogAlert')?.classList.add('hidden');
    if (action === 'wait') {
      toast('已延长观察阈值', '将继续监控当前任务');
    } else if (action === 'break_retry') {
      toast('🛡⚡ 破解防御已介入', '已中止原卡滞任务并注入定向破局约束重跑');
    } else if (action === 'break_session') {
      if (res?.targetSessionId) {
        await loadSessions(res.targetSessionId);
        openSpecialTab('agent');
      }
      toast('🛡⚡ 已新建干净破局会话并跳转', res?.session?.title || '已隔离脏上下文接力继续推进');
    } else if (action === 'takeover') {
      toast('🛡⚡ IDE 模型已直接接管完成', '已解除原循环并输出最终结论');
    }
    renderDefenseBreakerUi();
  } catch (err) {
    toast('介入操作失败', err?.message || '请稍后重试', 'security');
    ids.forEach((id) => { if ($(id)) $(id).disabled = false; });
  }
}

$('btnWdWait').onclick = () => submitWatchdogResponse('wait');
$('btnWdBreakRetry').onclick = () => submitWatchdogResponse('break_retry');
$('btnWdBreakSession')?.addEventListener('click', () => submitWatchdogResponse('break_session'));
$('btnWdTakeover').onclick = () => submitWatchdogResponse('takeover');
$('btnWdJumpSession')?.addEventListener('click', async () => {
  const alert = state.activeWatchdogAlert;
  if (!alert?.sessionId) return;
  $('modalWatchdogAlert')?.classList.add('hidden');
  await selectSession(alert.sessionId, { userInitiated: true });
  openSpecialTab('agent');
  toast('已跳转至异常会话现场', '查看上下文后可点击底部 🛡⚡ 重新打开介入确认框');
});

function saveClientAssistantState() {
  try {
    localStorage.setItem('dsh_client_assistant_v1', JSON.stringify(state.clientAssistant));
  } catch {}
}

function resolveClientAssistantModelPreview() {
  const own = getClientAgentConfig('assistant');
  if (own?.model && own?.baseUrl) {
    return `专属模型：${own.model}`;
  }
  if (state.clientAssistant?.plannerPluginId === 'antigravity') {
    return 'Google Antigravity CLI · 使用本机 CLI 登录';
  }
  const activePid = getActivePluginId();
  for (const pid of [activePid, 'dsh', 'codex', 'zcode', ...Object.keys(state.agentModels || {})]) {
    if (!pid || pid === 'assistant' || pid === 'auto') continue;
    const cfg = getClientAgentConfig(pid);
    if (cfg?.model && cfg?.baseUrl) {
      return `复用 ${getAgentMeta(pid).short}：${cfg.model}`;
    }
  }
  return '未接入第三方 API（将使用本地需求模板）';
}

function renderClientAssistantUi() {
  const ca = state.clientAssistant || { enabled: true, plannerPluginId: 'codex' };
  const isOn = Boolean(ca.enabled);
  const btn = $('btnClientAssistantToggle');
  const lbl = $('activeAssistantLabel');
  const chk = $('chkClientAssistantEnabled');
  const badge = $('assistantPopStatusBadge');
  const sel = $('assistantPlannerSelect');
  const modelSum = $('assistantModelSummary');
  const promptEl = $('promptInput');

  if (btn) {
    btn.classList.toggle('is-on', isOn);
    btn.setAttribute('aria-pressed', isOn ? 'true' : 'false');
    btn.title = isOn
      ? '需求助手：已开启（仅梳理需求与生成开发提示词，绝不私自动手；确认后自动发布给规划 Agent）'
      : '需求助手：已关闭（消息直接发给当前 Agent 或协同链路）';
  }
  if (lbl) lbl.textContent = isOn ? '需求助手 · 开' : '需求助手 · 关';
  if (chk) chk.checked = isOn;
  if (badge) {
    badge.textContent = isOn ? '已开启' : '已关闭';
    badge.className = `badge-pill ${isOn ? 'ok' : ''}`;
  }
  if (sel) {
    const choices = getAvailableAgentChoices();
    if (choices.length > 0) {
      sel.innerHTML = choices
        .map((ag) => `<option value="${escapeHtml(ag.id)}">${escapeHtml(ag.label || ag.short || ag.id)}</option>`)
        .join('');
    }
    const target = choices.some((c) => c.id === ca.plannerPluginId)
      ? ca.plannerPluginId
      : choices[0]?.id || 'codex';
    sel.value = target;
    ca.plannerPluginId = target;
  }
  if (modelSum) {
    modelSum.textContent = resolveClientAssistantModelPreview();
  }
  if (promptEl) {
    promptEl.placeholder = isOn
      ? '输入需求想法（如：做一个象棋 App）——客户端助手将先追问并出开发提示词，说“你来发布任务”后自动派发...'
      : '向当前 Agent 或协同链路下达编码任务 (Enter 发送，Shift+Enter 换行，Ctrl/Cmd+Enter 快速插队)...';
  }
  if (typeof renderComposerBarMoreMenu === 'function') renderComposerBarMoreMenu();
}

async function publishDevPromptToPlanner(devPrompt, plannerPluginId = 'codex', triggerBtn = null) {
  if (!state.activeSessionId || !devPrompt) return;
  const targetId = plannerPluginId || state.clientAssistant?.plannerPluginId || 'codex';
  const origText = triggerBtn?.textContent || '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '发布中...';
  }
  try {
    const payload = {
      sessionId: state.activeSessionId,
      pluginId: targetId,
      prompt: devPrompt,
      executionPolicy: getCurrentPolicyMode(),
      watchdog: getDefensePayload(state.defenseBreaker),
      clientAssistant: { enabled: false }
    };
    if (state.orchestration?.enabled) {
      const chainMaster = state.orchestration.masterPluginId || targetId;
      payload.pluginId = chainMaster === 'auto' ? targetId : chainMaster;
      payload.orchestration = {
        enabled: true,
        masterPluginId: chainMaster,
        workerPluginIds: [...state.orchestration.workerPluginIds],
        reviewerPluginId: state.orchestration.reviewerPluginId ?? null,
        concurrency: state.taskConcurrency
      };
    }
    await rpc(ACTIONS.TASK_DISPATCH, payload);
    toast(
      state.orchestration?.enabled ? '已按协同链路发布任务' : '已发布给规划 Agent',
      state.orchestration?.enabled
        ? `链路：${$('composerOrchSummary')?.textContent || getAgentMeta(targetId).short}`
        : `《开发提示词》已交给 ${getAgentMeta(targetId).short} 开始执行`,
      'info'
    );
  } catch (err) {
    toast('发布任务失败', err?.message || '请检查目标 Agent 状态与 API 配置', 'security');
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

$('btnClientAssistantToggle')?.addEventListener('click', (e) => {
  e.stopPropagation();
  renderClientAssistantUi();
  togglePopover('clientAssistantPopover');
});

$('clientAssistantPopover')?.addEventListener('click', (e) => e.stopPropagation());

$('chkClientAssistantEnabled')?.addEventListener('change', (e) => {
  state.clientAssistant.enabled = Boolean(e.target.checked);
  saveClientAssistantState();
  renderClientAssistantUi();
  scheduleComposerResponsiveLayout();
  toast(
    state.clientAssistant.enabled ? '已开启客户端需求助手' : '已关闭客户端需求助手',
    state.clientAssistant.enabled ? '将先梳理需求并出开发提示词，确认后再发布执行' : '后续消息将直接下发给选定 Agent 执行'
  );
});

$('assistantPlannerSelect')?.addEventListener('change', (e) => {
  state.clientAssistant.plannerPluginId = e.target.value || 'codex';
  saveClientAssistantState();
  renderClientAssistantUi();
});

$('btnConfigAssistantModel')?.addEventListener('click', () => {
  closeAllPopovers();
  openModelCardForPluginOrSettings('assistant', { focusCurrentModel: true });
});

$('btnOpenAssistantMemoryPanel')?.addEventListener('click', () => {
  openFeatureModule('assistant-memory');
});

renderClientAssistantUi();

$('btnDefenseBreaker').onclick = (e) => {
  e.stopPropagation();
  if (state.activeWatchdogAlert && $('modalWatchdogAlert')?.classList.contains('hidden')) {
    $('modalWatchdogAlert').classList.remove('hidden');
    return;
  }
  renderDefenseBreakerUi();
  togglePopover('defenseBreakerPopover');
};

$('btnDefenseBreaker').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  renderDefenseBreakerUi();
  togglePopover('defenseBreakerPopover');
});

$('defenseBreakerPopover')?.addEventListener('click', (e) => e.stopPropagation());

function handleDefenseModuleToggle() {
  const anySubOn =
    Boolean($('chkWdAntiStall')?.checked) ||
    Boolean($('chkWdAntiGpt')?.checked) ||
    Boolean($('chkWdAntiDs')?.checked);
  state.defenseBreaker.antiStall = Boolean($('chkWdAntiStall')?.checked);
  state.defenseBreaker.antiGptDefensive = Boolean($('chkWdAntiGpt')?.checked);
  state.defenseBreaker.antiDsOverthink = Boolean($('chkWdAntiDs')?.checked);
  state.defenseBreaker.enabled = anySubOn;
  saveDefenseBreakerConfig();
  renderDefenseBreakerUi();
  if (!$('composerBarMorePopover')?.classList.contains('hidden')) {
    renderComposerBarMoreMenu();
  }
}

$('chkWdMasterEnabled')?.addEventListener('change', (e) => {
  const checked = Boolean(e.target.checked);
  state.defenseBreaker.enabled = checked;
  if (
    checked &&
    !state.defenseBreaker.antiStall &&
    !state.defenseBreaker.antiGptDefensive &&
    !state.defenseBreaker.antiDsOverthink
  ) {
    state.defenseBreaker.antiStall = true;
    state.defenseBreaker.antiGptDefensive = true;
    state.defenseBreaker.antiDsOverthink = true;
  }
  saveDefenseBreakerConfig();
  renderDefenseBreakerUi();
  if (!$('composerBarMorePopover')?.classList.contains('hidden')) {
    renderComposerBarMoreMenu();
  }
});

$('chkWdAntiStall')?.addEventListener('change', handleDefenseModuleToggle);
$('chkWdAntiGpt')?.addEventListener('change', handleDefenseModuleToggle);
$('chkWdAntiDs')?.addEventListener('change', handleDefenseModuleToggle);

document.querySelectorAll('#wdSensitivityOptions [data-wd-sensitivity]').forEach((chip) => {
  chip.onclick = () => {
    state.defenseBreaker.sensitivity = chip.dataset.wdSensitivity || 'balanced';
    state.defenseBreaker.enabled = true;
    if (
      !state.defenseBreaker.antiStall &&
      !state.defenseBreaker.antiGptDefensive &&
      !state.defenseBreaker.antiDsOverthink
    ) {
      state.defenseBreaker.antiStall = true;
      state.defenseBreaker.antiGptDefensive = true;
      state.defenseBreaker.antiDsOverthink = true;
    }
    saveDefenseBreakerConfig();
    renderDefenseBreakerUi();
    toast('已切换破解防御灵敏度', WD_SENS_LABELS[state.defenseBreaker.sensitivity] || state.defenseBreaker.sensitivity);
  };
});

async function triggerWatchdogCheckNow() {
  if (!state.activeTaskId) {
    toast('当前没有运行中的任务', '', 'warn');
    return;
  }
  closeAllPopovers();
  try {
    toast('正在由 IDE 接入模型巡检当前任务...', '分析是否陷入防御性编程或死循环');
    const res = await rpc(ACTIONS.WATCHDOG_CHECK_NOW, { taskId: state.activeTaskId });
    if (res?.extended) {
      toast('巡检完成：任务推进正常', res.note || '未发现卡死或死循环');
    }
  } catch (err) {
    toast('立即检测失败', err?.message || '请稍后重试', 'warn');
  }
}

$('btnWdCheckNow').onclick = triggerWatchdogCheckNow;
$('streamWatchdogPill').onclick = (e) => {
  e.stopPropagation();
  if (state.activeWatchdogAlert) {
    $('modalWatchdogAlert')?.classList.remove('hidden');
    return;
  }
  renderDefenseBreakerUi();
  togglePopover('defenseBreakerPopover');
};

renderDefenseBreakerUi();

function setTaskStepsCollapsed(collapsed) {
  const body = $('taskWidgetBody');
  if (!body) return;
  body.classList.toggle('hidden', Boolean(collapsed));
  if ($('twChevron')) $('twChevron').textContent = collapsed ? '▸' : '▾';
  document.documentElement.setAttribute('data-steps-collapsed', collapsed ? 'true' : 'false');
}

$('btnToggleTaskWidget').onclick = (e) => {
  if (e.target === $('btnExpandContextTab')) return;
  const body = $('taskWidgetBody');
  const nextCollapsed = !body.classList.contains('hidden');
  setTaskStepsCollapsed(nextCollapsed);
};
$('btnCollapseTaskWidget')?.addEventListener('click', (e) => {
  e.stopPropagation();
  setTaskStepsCollapsed(true);
});
$('btnExpandContextTab').onclick = () => openSpecialTab('context');
$('btnLeftContext').onclick = () => toggleSpecialTab('context');
document.querySelectorAll('[data-back-to-agent="1"]').forEach((btn) => {
  btn.addEventListener('click', () => openSpecialTab('agent'));
});

async function loadPairingInfo() {
  const info = await rpc(ACTIONS.CONNECTION_PAIRING_INFO);
  $('pairingNodeBadge').textContent = `${info.nodeName || 'PC IDE'} (${info.nodeId || '--'})`;
  const mobileWebUrl = info.mobileWebUrl || (info.wsUrl ? info.wsUrl.replace(/^wss:/, 'https:').replace(/\/ws$/, '/mobile/') : '');
  const loopbackWebUrl = info.mobileLoopbackUrl || (info.loopbackWsUrl ? info.loopbackWsUrl.replace(/^ws:/, 'http:').replace(/\/ws$/, '/mobile/') : '');
  const certTrustUrl = info.certTrustUrl || (mobileWebUrl ? mobileWebUrl.replace(/\/mobile\/?$/, '/api/health') : '');

  if ($('pairingQrBox')) {
    const qrTarget = mobileWebUrl || info.wsUrl || '';
    $('pairingQrBox').innerHTML = qrTarget ? renderQrSvg(qrTarget, { size: 156, margin: 2 }) : '';
  }
  if ($('pairingQrCaption')) {
    $('pairingQrCaption').textContent = mobileWebUrl ? '手机浏览器扫码直达 /mobile/' : '扫码填充节点地址';
  }
  if ($('pairingMobileGuide')) {
    $('pairingMobileGuide').innerHTML = `
      <div class="pairing-guide-title">手机浏览器直连 3 步指引（免安装 App）</div>
      <ol class="pairing-guide-list">
        <li>确保手机与本机在同一局域网，扫码或打开：<span class="mono">${escapeHtml(mobileWebUrl || '--')}</span></li>
        <li>若提示「连接不是私密连接」，先点击「高级 → 继续前往」信任本机自签名 TLS 证书（验证页：<span class="mono">${escapeHtml(certTrustUrl || '--')}</span>）。</li>
        <li>进入控制台后点击默认节点并填入上方访问 Token 即可；本机同窗联调可直接访问 <span class="mono">${escapeHtml(loopbackWebUrl || '--')}</span>。</li>
      </ol>
    `;
  }

  const rows = [
    ...(mobileWebUrl ? [{ label: '手机浏览器入口 (/mobile/)', value: mobileWebUrl, copyable: true }] : []),
    ...(loopbackWebUrl ? [{ label: '本机调试 Web 入口 (免证书)', value: loopbackWebUrl, copyable: true }] : []),
    { label: '局域网 WSS 地址', value: info.wsUrl, copyable: true },
    { label: 'TLS SHA-256 指纹', value: info.certFingerprint, copyable: true },
    { label: '节点访问 Token', value: info.accessToken, copyable: true },
    {
      label: '公网中继状态',
      value: info.relay?.enabled ? `${info.relay.url} (${info.relay.status})` : '未启用（局域网直连）',
      copyable: Boolean(info.relay?.enabled)
    }
  ];
  $('pairingDetails').innerHTML = rows
    .map(
      (r) => `
      <div class="pair-row">
        <div style="min-width:0;">
          <div class="small muted">${escapeHtml(r.label)}</div>
          <div class="pair-val">${escapeHtml(r.value)}</div>
        </div>
        ${r.copyable ? `<button class="tb-btn" data-copy-pair="${escapeHtml(r.value)}">复制</button>` : '<span class="small muted">未启用</span>'}
      </div>`
    )
    .join('');
  $('pairingDetails').querySelectorAll('[data-copy-pair]').forEach((b) => {
    b.onclick = async () => {
      await navigator.clipboard.writeText(b.dataset.copyPair).catch(() => {});
      b.textContent = '已复制';
      setTimeout(() => { b.textContent = '复制'; }, 1500);
    };
  });
}

function openPairingPage() {
  openSpecialTab('pairing');
}

$('btnSidebarPairing').onclick = openPairingPage;
$('btnRefreshPairing').onclick = loadPairingInfo;

function getSidebarWorkspaceFolders() {
  const activeSessions = (state.sessions || []).filter((s) => {
    const gKey = normalizeWsKey(s.workspacePath || state.workspaceRoot || '');
    return !isSessionCompletedStowed(s) && !isSessionArchived(s, gKey);
  });
  return buildSidebarGroups(activeSessions).filter((g) => Boolean(g.path));
}

function getAllKnownWorkspaceFolders() {
  const deduped = [];
  const seen = new Set();
  const sidebarPaths = getSidebarWorkspaceFolders().map((g) => g.path);
  for (const raw of [...sidebarPaths, state.workspaceRoot, state.defaultWorkspaceRoot, ...getRecentWorkspaces()]) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = normalizeWsKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(clean);
  }
  return deduped;
}

function renderNewSessionCompactFolderList({ showAll = false } = {}) {
  const listEl = $('nsWsCompactFolderList');
  if (!listEl) return;
  const folders = getSidebarWorkspaceFolders();
  if (!showAll || folders.length <= 1) {
    listEl.innerHTML = '';
    listEl.dataset.hasItems = '0';
    listEl.classList.add('hidden');
    return;
  }
  const currentKey = normalizeWsKey($('newSessExistingPath')?.value?.trim() || '');
  listEl.dataset.hasItems = '1';
  listEl.classList.remove('hidden');
  listEl.innerHTML = '';
  for (const g of folders) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `ns-recent-chip${currentKey && normalizeWsKey(g.path) === currentKey ? ' active' : ''}`;
    chip.title = g.path;
    chip.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg><span>${escapeHtml(g.name)}</span>`;
    chip.onclick = () => {
      $('newSessExistingPath').value = g.path;
      syncNewSessionWsSummary();
    };
    listEl.appendChild(chip);
  }
}

function syncNewSessionWsSummary() {
  const mode = state.newSessionWsMode === 'create' ? 'create' : 'existing';
  const existingPath = $('newSessExistingPath')?.value?.trim() || '';
  const parent = $('newSessParentDir')?.value?.trim() || '';
  const folder = $('newSessNewFolderName')?.value?.trim() || '';
  const targetPath = mode === 'create'
    ? (parent ? (folder ? joinDirPath(parent, folder) : parent) : '')
    : existingPath;
  const folderName = targetPath ? (targetPath.split(/[/\\]/).filter(Boolean).pop() || targetPath) : '未选择目录';
  if ($('nsWsCompactName')) $('nsWsCompactName').textContent = folderName;
  if ($('nsWsCompactPath')) $('nsWsCompactPath').textContent = targetPath || '点击右侧“更改目录”选择或新建文件夹';
  const infoEl = $('nsWsCompactRow')?.querySelector('.ns-ws-compact-info');
  if (infoEl) infoEl.title = targetPath || '';

  const normCurrent = normalizeWsKey(existingPath);
  $('newSessRecentChips')?.querySelectorAll('.ns-recent-chip').forEach((chip) => {
    chip.classList.toggle('active', Boolean(normCurrent) && normalizeWsKey(chip.title || '') === normCurrent);
  });
  $('nsWsCompactFolderList')?.querySelectorAll('.ns-recent-chip').forEach((chip) => {
    chip.classList.toggle('active', Boolean(normCurrent) && normalizeWsKey(chip.title || '') === normCurrent);
  });

  const canCollapse = mode === 'existing' && Boolean(existingPath);
  $('btnNewSessCollapseWs')?.classList.toggle('hidden', !canCollapse);
}

function setNewSessionWsExpanded(expanded) {
  const showExpanded = Boolean(expanded);
  $('nsWsExpandedBox')?.classList.toggle('hidden', !showExpanded);
  $('nsWsCompactRow')?.classList.toggle('hidden', showExpanded);
  const rail = $('nsWsCompactFolderList');
  if (rail) {
    const shouldShowRail = !showExpanded && state.newSessionWsMode !== 'create' && rail.dataset.hasItems === '1';
    rail.classList.toggle('hidden', !shouldShowRail);
  }
  syncNewSessionWsSummary();
}

function setNewSessionWsMode(mode) {
  state.newSessionWsMode = mode === 'create' ? 'create' : 'existing';
  $('btnNewSessWsExisting').classList.toggle('active', state.newSessionWsMode === 'existing');
  $('btnNewSessWsCreate').classList.toggle('active', state.newSessionWsMode === 'create');
  $('newSessWsExistingPane').classList.toggle('hidden', state.newSessionWsMode !== 'existing');
  $('newSessWsCreatePane').classList.toggle('hidden', state.newSessionWsMode !== 'create');
  if ($('nsModalTitle')) {
    $('nsModalTitle').textContent = state.newSessionWsMode === 'create' ? '新建工作区与会话' : '新建会话';
  }
  syncNewSessionWsSummary();
}

function updateNewFolderPreview() {
  const parent = $('newSessParentDir').value.trim();
  const folder = $('newSessNewFolderName').value.trim();
  if (!parent) {
    $('newSessCreatePreview').textContent = '将创建：请填写或选择目录位置';
    syncNewSessionWsSummary();
    return;
  }
  if (!folder) {
    $('newSessCreatePreview').textContent = `将创建 / 使用目录：${parent}`;
    syncNewSessionWsSummary();
    return;
  }
  if (!isValidFolderName(folder)) {
    $('newSessCreatePreview').textContent = '新文件夹名称不能包含 \\ / : * ? " < > | 等非法字符';
    syncNewSessionWsSummary();
    return;
  }
  $('newSessCreatePreview').textContent = `将创建：${joinDirPath(parent, folder)}`;
  syncNewSessionWsSummary();
}

function renderNewSessionRecentChips() {
  const box = $('newSessRecentChips');
  if (!box) return;
  const sidebarCount = getSidebarWorkspaceFolders().length;
  const deduped = getAllKnownWorkspaceFolders().slice(0, Math.max(6, sidebarCount));
  const currentKey = normalizeWsKey($('newSessExistingPath')?.value?.trim() || '');
  box.innerHTML = '';
  for (const p of deduped) {
    const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `ns-recent-chip${currentKey && normalizeWsKey(p) === currentKey ? ' active' : ''}`;
    chip.title = p;
    chip.textContent = name;
    chip.onclick = () => {
      $('newSessExistingPath').value = p;
      syncNewSessionWsSummary();
    };
    box.appendChild(chip);
  }
}

function resolveDefaultSessionPluginId() {
  const choices = getAvailableAgentChoices();
  const hasChoice = (id) => id && id !== 'auto' && choices.some((c) => c.id === id);
  const orch = state.orchestration || {};
  if (orch.enabled) {
    if (hasChoice(orch.masterPluginId)) return orch.masterPluginId;
    const firstWorker = (orch.workerPluginIds || []).find((w) => hasChoice(w));
    if (firstWorker) return firstWorker;
  }
  if (hasChoice(orch.singlePluginId)) return orch.singlePluginId;
  const activePid = state.activeSession?.activePluginId;
  if (hasChoice(activePid)) return activePid;
  return hasChoice('codex') ? 'codex' : hasChoice('dsh') ? 'dsh' : choices[0]?.id || 'dsh';
}

function openNewSessionModal(initialWsMode = 'existing', presetPath = null) {
  const mode = initialWsMode === 'create' ? 'create' : 'existing';
  const hasPresetPath = typeof presetPath === 'string' && Boolean(presetPath.trim());
  const basePath = hasPresetPath
    ? presetPath.trim()
    : state.windowFocus?.workspacePath || state.workspaceRoot || getSidebarWorkspaceFolders()[0]?.path || '';
  $('newSessTitle').value = '';
  $('newSessExistingPath').value = basePath;
  $('newSessParentDir').value = getParentDir(basePath) || basePath;
  $('newSessNewFolderName').value = '';
  setNewSessionWsMode(mode);
  updateNewFolderPreview();
  renderNewSessionRecentChips();
  renderNewSessionCompactFolderList({ showAll: mode === 'existing' && !hasPresetPath });
  setNewSessionWsExpanded(mode === 'create' || !basePath);
  $('modalNewSession').classList.remove('hidden');
  setTimeout(() => (mode === 'create' ? $('newSessNewFolderName') : $('newSessTitle'))?.focus(), 20);
}

function closeSidebarContextMenu() {
  const menu = $('sidebarContextMenu');
  if (menu) {
    menu.classList.add('hidden');
    menu.innerHTML = '';
  }
  if (state.ctxMenuAnchorRow) {
    state.ctxMenuAnchorRow.classList.remove('menu-open');
    state.ctxMenuAnchorRow = null;
  }
  state.ctxMenuAnchorBtn = null;
}

async function copyTextWithToast(text, label = '已复制') {
  const val = String(text ?? '');
  if (!val) {
    toast('无可复制内容', '', 'warn');
    return;
  }
  try {
    await navigator.clipboard.writeText(val);
    toast(label, val.length > 80 ? `${val.slice(0, 80)}...` : val);
  } catch {
    toast('复制失败', '当前浏览器环境限制剪贴板访问', 'warn');
  }
}

function showSidebarContextMenu(items, anchorEl, rowEl) {
  const menu = $('sidebarContextMenu');
  if (!menu || !anchorEl) return;

  if (state.ctxMenuAnchorBtn === anchorEl && !menu.classList.contains('hidden')) {
    closeSidebarContextMenu();
    return;
  }

  closeAllPopovers('sidebarContextMenu');
  closeSidebarContextMenu();

  state.ctxMenuAnchorBtn = anchorEl;
  state.ctxMenuAnchorRow = rowEl || null;
  if (rowEl) rowEl.classList.add('menu-open');

  const createActionRow = (item) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ag-ctx-item ${item.danger ? 'is-danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = `
      <span class="ag-ctx-icon">${item.icon || ''}</span>
      <span class="ag-ctx-label">${escapeHtml(item.label)}</span>
      ${item.shortcut ? `<span class="ag-ctx-shortcut">${escapeHtml(item.shortcut)}</span>` : ''}
      ${item.submenu ? '<span class="ag-ctx-chevron">›</span>' : ''}
    `;
    return btn;
  };

  for (const item of items) {
    if (item.type === 'divider') {
      const div = document.createElement('div');
      div.className = 'ag-ctx-divider';
      menu.appendChild(div);
      continue;
    }

    if (item.submenu?.length) {
      const wrap = document.createElement('div');
      wrap.className = 'ag-ctx-submenu-wrap';
      const triggerBtn = createActionRow(item);
      const subBox = document.createElement('div');
      subBox.className = 'ag-ctx-submenu';

      for (const sub of item.submenu) {
        if (sub.type === 'divider') {
          const sdiv = document.createElement('div');
          sdiv.className = 'ag-ctx-divider';
          subBox.appendChild(sdiv);
          continue;
        }
        const subBtn = createActionRow(sub);
        subBtn.onclick = async (e) => {
          e.stopPropagation();
          closeSidebarContextMenu();
          await sub.onClick?.();
        };
        subBox.appendChild(subBtn);
      }

      const alignSubmenu = () => {
        subBox.classList.remove('align-left');
        subBox.style.top = '';
        const menuRect = menu.getBoundingClientRect();
        if (menuRect.right + 210 > window.innerWidth) {
          subBox.classList.add('align-left');
        }
        const wrapRect = wrap.getBoundingClientRect();
        const subH = subBox.scrollHeight || 160;
        if (wrapRect.top + subH > window.innerHeight - 10) {
          const shift = Math.min(0, window.innerHeight - 10 - wrapRect.top - subH);
          subBox.style.top = `${Math.round(shift - 6)}px`;
        }
      };

      wrap.addEventListener('mouseenter', alignSubmenu);
      triggerBtn.onclick = (e) => {
        e.stopPropagation();
        alignSubmenu();
        wrap.classList.toggle('is-open');
      };

      wrap.appendChild(triggerBtn);
      wrap.appendChild(subBox);
      menu.appendChild(wrap);
      continue;
    }

    const btn = createActionRow(item);
    btn.onclick = async (e) => {
      e.stopPropagation();
      closeSidebarContextMenu();
      await item.onClick?.();
    };
    menu.appendChild(btn);
  }

  menu.onclick = (e) => e.stopPropagation();
  menu.style.visibility = 'hidden';
  menu.classList.remove('hidden');

  const anchorRect = anchorEl.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  let left = anchorRect.right + 6;
  if (left + menuRect.width > window.innerWidth - 10) {
    left = Math.max(8, anchorRect.left - menuRect.width - 6);
  }
  let top = anchorRect.top - 4;
  if (top + menuRect.height > window.innerHeight - 10) {
    top = Math.max(8, window.innerHeight - menuRect.height - 10);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.visibility = '';
}

function togglePinFolder(group) {
  const pinned = isFolderPinned(group.key);
  const next = state.sidebarMeta.pinnedFolders.filter((k) => k !== group.key);
  if (!pinned) next.unshift(group.key);
  state.sidebarMeta.pinnedFolders = next;
  saveSidebarMeta();
  renderSidebarSessions();
  toast(pinned ? '已取消文件夹置顶' : '已置顶文件夹', group.name);
}

function togglePinSession(session) {
  const pinned = isSessionPinned(session.id);
  const next = state.sidebarMeta.pinnedSessions.filter((id) => id !== session.id);
  if (!pinned) next.unshift(session.id);
  state.sidebarMeta.pinnedSessions = next;
  saveSidebarMeta();
  renderSidebarSessions();
  toast(pinned ? '已取消会话置顶' : '已置顶会话', getSessionDisplayTitle(session));
}

function isSessionIsolated(session) {
  return Boolean(session?.isolated || session?.sharedContext?.isolation?.enabled);
}

function renderSessionIsolationState(session) {
  const isolated = isSessionIsolated(session);
  const overlay = $('sessionIsolatedOverlay');
  const shell = overlay?.parentElement;
  const taskWidget = shell?.querySelector('.task-widget');
  const feed = $('chatScrollArea');
  const composerWrap = shell?.querySelector('.agent-composer-wrap');

  if (overlay) overlay.classList.toggle('hidden', !isolated);
  if (taskWidget) taskWidget.classList.toggle('hidden', isolated);
  if (feed) feed.classList.toggle('hidden', isolated);
  if (composerWrap) composerWrap.classList.toggle('hidden', isolated);

  if (isolated) {
    state.messages = [];
    state.selectedOutputFile = null;
    if ($('chatStream')) $('chatStream').innerHTML = '';
    const lockedCount = Number(session?.sharedContext?.isolation?.lockedFileCount || session?.sharedContext?.isolation?.lockedFiles?.length || 0);
    if ($('sessionIsolatedTitle')) {
      $('sessionIsolatedTitle').textContent = `「${getSessionDisplayTitle(session)}」已开启隔绝保护`;
    }
    if ($('sessionIsolatedDesc')) {
      $('sessionIsolatedDesc').textContent = lockedCount > 0
        ? `该会话及其子记录不得被读取或篡改，已锁定 ${lockedCount} 个产出文件，禁止读取与修改。`
        : '该会话不得被读取或篡改，其关联产出文件已锁定禁止读取与修改。';
    }
  }
}

let activeAppConfirmCloseFn = null;

function openAppConfirmDialog({
  title = '操作确认',
  message = '',
  detail = '',
  confirmText = '确定',
  cancelText = '取消',
  tone = 'default'
} = {}) {
  const modal = $('appConfirmModal');
  const titleEl = $('appConfirmTitle');
  const msgEl = $('appConfirmMessage');
  const detailEl = $('appConfirmDetail');
  const okBtn = $('btnOkAppConfirm');
  const cancelBtn = $('btnCancelAppConfirm');
  const closeBtn = $('btnCloseAppConfirmModal');
  if (!modal || !titleEl || !msgEl || !detailEl || !okBtn || !cancelBtn || !closeBtn) {
    const fallbackText = [title, message, detail].filter(Boolean).join('\n\n');
    return Promise.resolve(window.confirm(fallbackText));
  }

  if (typeof activeAppConfirmCloseFn === 'function') {
    activeAppConfirmCloseFn(false);
  }

  titleEl.textContent = String(title || '操作确认');
  msgEl.textContent = String(message || '');
  const cleanDetail = String(detail || '').trim();
  detailEl.textContent = cleanDetail;
  detailEl.classList.toggle('hidden', !cleanDetail);
  okBtn.textContent = String(confirmText || '确定');
  cancelBtn.textContent = String(cancelText || '取消');
  okBtn.classList.toggle('is-danger', tone === 'danger');

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdropClick);
      document.removeEventListener('keydown', onKeyDown, true);
      if (activeAppConfirmCloseFn === finish) {
        activeAppConfirmCloseFn = null;
      }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      modal.classList.add('hidden');
      resolve(Boolean(result));
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdropClick = (e) => {
      if (e.target === modal) finish(false);
    };
    const onKeyDown = (e) => {
      if (modal.classList.contains('hidden')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      } else if (e.key === 'Enter' && document.activeElement !== cancelBtn && document.activeElement !== closeBtn) {
        e.preventDefault();
        e.stopPropagation();
        finish(true);
      }
    };

    activeAppConfirmCloseFn = finish;
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdropClick);
    document.addEventListener('keydown', onKeyDown, true);

    modal.classList.remove('hidden');
    requestAnimationFrame(() => okBtn.focus());
  });
}

async function toggleSessionIsolation(session) {
  if (!session?.id) return;
  const nextIsolated = !isSessionIsolated(session);
  if (!nextIsolated) {
    const confirmed = await openAppConfirmDialog({
      title: '解除会话隔绝保护',
      message: `确认解除「${getSessionDisplayTitle(session)}」的隔绝保护吗？`,
      detail: '解除后将恢复该会话历史记录与关联产出文件的读写权限，并记入安全审计日志。',
      confirmText: '确认解除',
      cancelText: '取消'
    });
    if (!confirmed) return;
  }
  try {
    const res = await rpc(ACTIONS.SESSION_SET_ISOLATION || 'session.setIsolation', {
      sessionId: session.id,
      isolated: nextIsolated
    });
    const updatedSess = res?.session || session;
    const idx = state.sessions.findIndex((item) => item.id === updatedSess.id);
    if (idx >= 0) {
      state.sessions[idx] = updatedSess;
    }
    if (nextIsolated) {
      state.openTabs = (state.openTabs || []).filter((t) => t.kind !== 'file');
      state.fileContents?.clear?.();
      if (!state.openTabs.some((t) => t.id === state.activeTabId)) {
        activateTab(SPECIAL_TABS.agent.id);
      } else {
        renderTabs();
      }
      await loadFileTree().catch(() => {});
      if (state.activeSessionId === session.id) {
        state.activeSession = updatedSess;
        renderSessionIsolationState(updatedSess);
        renderOutputFilesPanel();
      }
      renderSidebarSessions();
      const lockedCount = Number(res?.lockedFileCount || 0);
      toast(
        '已开启会话隔绝',
        lockedCount > 0
          ? `已锁定当前会话及 ${lockedCount} 个产出文件，禁止读取与修改`
          : '已禁止读取或篡改该会话及其产出文件'
      );
    } else {
      await loadFileTree().catch(() => {});
      if (state.activeSessionId === session.id) {
        await selectSession(session.id);
      } else {
        renderSidebarSessions();
      }
      toast(
        '已解除会话隔绝',
        res?.restoredConflictDir
          ? `同名新文件已保留，原隔绝文件已恢复至 ${res.restoredConflictDir}`
          : getSessionDisplayTitle(updatedSess)
      );
    }
  } catch (err) {
    const msg = String(err?.message || '');
    if (/Unknown action|session\.setIsolation/i.test(msg)) {
      toast('请重启 PC IDE 服务', '后端尚未加载会话隔绝拦截接口，请重启后重试', 'warn');
    } else {
      toast('会话隔绝操作失败', msg || '请稍后重试', 'security');
    }
  }
}

function toggleUnreadSession(session) {
  const unread = isSessionUnread(session.id);
  setSessionUnread(session.id, !unread);
  renderSidebarSessions();
  toast(unread ? '已标为已读' : '已标为未读', getSessionDisplayTitle(session));
}

function collectDescendantSessionIdsClient(rootIds) {
  const idSet = new Set((Array.isArray(rootIds) ? rootIds : [rootIds]).filter(Boolean));
  let added = true;
  while (added) {
    added = false;
    for (const s of state.sessions || []) {
      if (idSet.has(s.id)) continue;
      if ((s.parentSessionId && idSet.has(s.parentSessionId)) || (s.rootSessionId && idSet.has(s.rootSessionId))) {
        idSet.add(s.id);
        added = true;
      }
    }
  }
  return [...idSet];
}

function resetEmptySessionState() {
  state.activeSessionId = null;
  state.activeSession = null;
  state.messages = [];
  state.activeTaskId = null;
  state.queuedTasks = [];
  state.liveTask = null;
  clearPendingAttachments();
  stopWatchdogRuntime();
  renderComposerQueueBar();
  if ($('agentSessionTitle')) $('agentSessionTitle').textContent = '暂无会话';
  if ($('activeSessionGoal')) $('activeSessionGoal').textContent = '点击左侧「创建会话」开始新的协同任务';
  if ($('chatStream')) $('chatStream').innerHTML = '';
  updateWelcomeHeroVisibility();
  renderTaskWidget?.();
  renderWorkTree?.();
  renderOutputFilesPanel?.();
  renderSharedContext?.();
  syncActiveModelDisplay();
  renderSidebarSessions();
}

async function toggleArchiveSession(session) {
  if (!session) return;
  const gKey = normalizeWsKey(session.workspacePath || state.workspaceRoot || '');
  if (isSessionCompletedStowed(session)) {
    const groupSessions = (state.sessions || []).filter(
      (x) =>
        normalizeWsKey(x.workspacePath || state.workspaceRoot || '') === gKey &&
        (isSessionCompletedStowed(x) || isSessionArchived(x, gKey))
    );
    await restoreCompletedFolderAction({
      key: gKey,
      path: session.workspacePath || '',
      name: getSessionDisplayTitle(session),
      sessions: groupSessions
    });
    return;
  }

  const currentlyArchived = isSessionArchived(session, gKey);
  const nextStatus = currentlyArchived ? 'active' : 'archived';
  const targetIds = collectDescendantSessionIdsClient([session.id]);

  for (const sid of targetIds) {
    const sObj = (state.sessions || []).find((x) => x.id === sid);
    if (!sObj) continue;
    try {
      const updated = await rpc(ACTIONS.SESSION_UPDATE, {
        sessionId: sid,
        status: nextStatus
      });
      const idx = state.sessions.findIndex((item) => item.id === sid);
      if (idx >= 0) state.sessions[idx] = updated;
      state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => id !== sid);
      if (currentlyArchived) {
        state.sidebarMeta.archivedFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== gKey);
      }
    } catch (err) {
      if (/Unknown action|未连接/i.test(err?.message || '')) {
        const list = state.sidebarMeta.archivedSessions.filter((id) => id !== sid);
        if (!currentlyArchived) list.push(sid);
        state.sidebarMeta.archivedSessions = list;
      } else {
        toast('操作失败', err.message, 'security');
        return;
      }
    }
  }

  saveSidebarMeta();
  if (!currentlyArchived && state.activeSessionId && targetIds.includes(state.activeSessionId)) {
    const isVisibleActive = (s) => !isSessionArchived(s) && !isSessionCompletedStowed(s);
    const nextActive =
      state.sessions.find((s) => isVisibleActive(s) && s.sessionRole !== 'subtask' && s.sessionRole !== 'review') ||
      state.sessions.find((s) => isVisibleActive(s));
    if (nextActive) {
      await selectSession(nextActive.id);
    } else {
      resetEmptySessionState();
    }
  } else {
    renderSidebarSessions();
  }
  if (!currentlyArchived) {
    state.expandedCompletedFolders.add(gKey);
    setCompletedDrawerOpen(true);
    renderSidebarSessions();
  }
  toast(currentlyArchived ? '已取消归档会话' : '已归档至已完成会话', getSessionDisplayTitle(session));
}

async function toggleArchiveFolder(group) {
  if (!group) return;
  const archived =
    state.sidebarMeta.archivedFolders.includes(group.key) ||
    (group.sessions.length > 0 &&
      group.sessions.every((s) => isSessionArchived(s, group.key) || isSessionCompletedStowed(s)));

  if (archived) {
    await restoreCompletedFolderAction(group);
    return;
  }

  let fallbackNote = '';
  if (group.path) {
    try {
      const res = await rpc(ACTIONS.WORKSPACE_STOW_COMPLETED_FOLDER, {
        workspacePath: group.path,
        archiveRoot: state.completedArchiveRoot || null,
        sessionId: state.activeSessionId || null
      });
      if (res?.archiveRoot) {
        state.completedArchiveRoot = res.archiveRoot;
        renderCompletedArchivePathUi();
      }
      const groupSessionIds = new Set((group.sessions || []).map((s) => s.id));
      state.sidebarMeta.archivedFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== group.key);
      state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => !groupSessionIds.has(id));
      saveSidebarMeta();
      await Promise.all([loadSessions(), loadFileTree()]);
      setCompletedDrawerOpen(true);
      const noteSuffix = res?.moveNote ? ` (${res.moveNote})` : '';
      toast('已归档至已完成会话', `${res?.stowedPath || group.name}${noteSuffix}`);
      return;
    } catch (err) {
      const msg = err?.message || '';
      if (/安全拦截|只读|禁止收纳|Unknown action|未连接/i.test(msg)) {
        fallbackNote = msg;
      } else {
        toast('归档文件夹失败', msg || '请稍后重试', 'security');
        return;
      }
    }
  }

  let usedFallback = false;
  const targetIds = collectDescendantSessionIdsClient(group.sessions.map((s) => s.id));

  for (const sid of targetIds) {
    try {
      const updated = await rpc(ACTIONS.SESSION_UPDATE, {
        sessionId: sid,
        status: 'archived'
      });
      const idx = state.sessions.findIndex((item) => item.id === sid);
      if (idx >= 0) state.sessions[idx] = updated;
      state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => id !== sid);
    } catch (err) {
      if (/Unknown action|未连接/i.test(err?.message || '')) {
        usedFallback = true;
        const list = state.sidebarMeta.archivedSessions.filter((id) => id !== sid);
        list.push(sid);
        state.sidebarMeta.archivedSessions = list;
      } else {
        toast('归档操作失败', err.message, 'security');
        return;
      }
    }
  }

  const nextFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== group.key);
  if (usedFallback) nextFolders.push(group.key);
  state.sidebarMeta.archivedFolders = nextFolders;
  saveSidebarMeta();

  if (state.activeSessionId && targetIds.includes(state.activeSessionId)) {
    const isVisibleActive = (s) => !isSessionArchived(s) && !isSessionCompletedStowed(s);
    const nextActive =
      state.sessions.find((s) => isVisibleActive(s) && s.sessionRole !== 'subtask' && s.sessionRole !== 'review') ||
      state.sessions.find((s) => isVisibleActive(s));
    if (nextActive) {
      await selectSession(nextActive.id);
    } else {
      resetEmptySessionState();
    }
  } else {
    renderSidebarSessions();
  }
  state.expandedCompletedFolders.add(group.key);
  setCompletedDrawerOpen(true);
  renderSidebarSessions();
  toast('已归档至已完成会话', fallbackNote ? `${group.name}（未移动磁盘目录）` : group.name);
}

function openRenameModal({ kind, session = null, group = null }) {
  if (kind === 'session' && session) {
    const curTitle = getSessionDisplayTitle(session);
    state.pendingRename = { kind: 'session', sessionId: session.id, oldTitle: curTitle };
    $('renameModalTitle').textContent = '重命名会话';
    $('renameModalHint').textContent = `修改会话「${curTitle}」的显示名称。`;
    $('renameModalLabel').textContent = '会话名称';
    $('renameModalInput').value = curTitle;
  } else if (kind === 'folder' && group) {
    state.pendingRename = { kind: 'folder', workspacePath: group.path, oldKey: group.key, oldName: group.name };
    $('renameModalTitle').textContent = '重命名会话文件夹';
    $('renameModalHint').textContent = group.path
      ? `将重命名本地目录（${group.path}）并同步更新内部会话绑定。`
      : '未绑定物理路径的默认分组暂不支持磁盘重命名。';
    $('renameModalLabel').textContent = '新文件夹名称';
    $('renameModalInput').value = group.name;
  } else {
    return;
  }
  $('modalRenameItem').classList.remove('hidden');
  setTimeout(() => {
    const input = $('renameModalInput');
    input?.focus();
    input?.select();
  }, 20);
}

$('btnConfirmRename').onclick = async () => {
  const req = state.pendingRename;
  if (!req) return;
  const nextName = $('renameModalInput').value.trim();
  if (!nextName) {
    toast('名称不能为空', '', 'warn');
    return;
  }

  try {
    if (req.kind === 'session') {
      try {
        const updated = await rpc(ACTIONS.SESSION_UPDATE, {
          sessionId: req.sessionId,
          title: nextName
        });
        const idx = state.sessions.findIndex((item) => item.id === req.sessionId);
        if (idx >= 0) state.sessions[idx] = updated;
        if (state.sidebarMeta.renamedSessions[req.sessionId]) {
          delete state.sidebarMeta.renamedSessions[req.sessionId];
          saveSidebarMeta();
        }
        if (state.activeSessionId === req.sessionId) {
          state.activeSession = updated;
          $('agentSessionTitle').textContent = updated.title;
        }
      } catch (err) {
        if (/Unknown action|未连接/i.test(err?.message || '')) {
          state.sidebarMeta.renamedSessions[req.sessionId] = nextName;
          saveSidebarMeta();
          if (state.activeSessionId === req.sessionId) {
            $('agentSessionTitle').textContent = nextName;
          }
          toast('仅本地暂存名称', '请重启 PC IDE 后端服务以持久化重命名到数据库', 'warn');
        } else {
          throw err;
        }
      }
      $('modalRenameItem').classList.add('hidden');
      state.pendingRename = null;
      renderSidebarSessions();
      toast('会话已重命名', nextName);
    } else if (req.kind === 'folder') {
      if (!req.workspacePath) {
        throw new Error('该分组未绑定物理磁盘文件夹，无法重命名');
      }
      if (!isValidFolderName(nextName)) {
        throw new Error('文件夹名称不合法，请勿包含 \\ / : * ? " < > | 等非法字符');
      }
      let res;
      try {
        res = await rpc(ACTIONS.WORKSPACE_RENAME_FOLDER, {
          workspacePath: req.workspacePath,
          newName: nextName,
          sessionId: state.activeSessionId || null
        });
      } catch (err) {
        if (/Unknown action/i.test(err?.message || '')) {
          throw new Error('请重启 PC IDE 后端服务以启用磁盘文件夹重命名功能');
        }
        throw err;
      }

      if (res?.newPath && res.newPath !== req.workspacePath) {
        const newKey = normalizeWsKey(res.newPath);
        const swapKey = (arr) => arr.map((k) => (k === req.oldKey ? newKey : k));
        state.sidebarMeta.pinnedFolders = swapKey(state.sidebarMeta.pinnedFolders);
        state.sidebarMeta.archivedFolders = swapKey(state.sidebarMeta.archivedFolders);
        saveSidebarMeta();
        if (state.collapsedWsGroups.has(req.oldKey)) {
          state.collapsedWsGroups.delete(req.oldKey);
          state.collapsedWsGroups.add(newKey);
        }
        removeRecentWorkspace(req.workspacePath);
        recordRecentWorkspace(res.newPath);
      }

      $('modalRenameItem').classList.add('hidden');
      state.pendingRename = null;
      await Promise.all([loadSessions(state.activeSessionId), loadFileTree()]);
      toast('文件夹已重命名', res?.newPath || nextName);
    }
  } catch (err) {
    toast('重命名失败', err.message, 'security');
  }
};

$('renameModalInput').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    $('btnConfirmRename').click();
  }
});

async function openWorkspaceFolderInExplorer(group) {
  const targetPath = String(group?.path || state.workspaceRoot || '').trim();
  if (!targetPath) {
    toast('无法打开文件夹', '该分组未绑定物理磁盘目录', 'warn');
    return;
  }
  try {
    await rpc(ACTIONS.WORKSPACE_OPEN_PATH_IN_EXPLORER, { path: targetPath });
  } catch (err) {
    toast('打开文件夹失败', err?.message || '目录不存在或不可访问', 'security');
  }
}

function openFolderContextMenu(group, anchorEl, headEl, isArchivedGroup = false) {
  const pinned = isFolderPinned(group.key);
  const archived =
    isArchivedGroup ||
    state.sidebarMeta.archivedFolders.includes(group.key) ||
    (group.sessions.length > 0 &&
      group.sessions.every((s) => isSessionArchived(s, group.key) || isSessionCompletedStowed(s)));

  showSidebarContextMenu(
    [
      {
        label: '新建会话',
        icon: SVG_PLUS,
        onClick: () => openNewSessionModal('existing', group.path)
      },
      {
        label: '在新窗口打开项目',
        icon: SVG_NEW_WINDOW,
        onClick: () => openFolderInNewWindow(group)
      },
      {
        label: '重命名文件夹',
        icon: SVG_RENAME,
        onClick: () => openRenameModal({ kind: 'folder', group })
      },
      {
        label: pinned ? '取消置顶' : '置顶',
        icon: SVG_PIN,
        onClick: () => togglePinFolder(group)
      },
      { type: 'divider' },
      {
        label: '打开文件夹',
        icon: SVG_FOLDER,
        onClick: () => openWorkspaceFolderInExplorer(group)
      },
      { type: 'divider' },
      {
        label: archived ? '取消归档' : '归档',
        icon: SVG_ARCHIVE,
        onClick: () => toggleArchiveFolder(group)
      },
      {
        label: '删除',
        icon: SVG_TRASH,
        danger: true,
        onClick: () => openDeleteFolderModal(group)
      }
    ],
    anchorEl,
    headEl
  );
}

function openSessionContextMenu(session, group, anchorEl, rowEl) {
  const pinned = isSessionPinned(session.id);
  const unread = isSessionUnread(session.id);
  const isolated = isSessionIsolated(session);
  const archived = isSessionArchived(session, group.key);
  const displayTitle = getSessionDisplayTitle(session);
  const retrySt = getSubtaskRetryStatus(session);

  if (isolated) {
    showSidebarContextMenu(
      [
        {
          label: '在新窗口打开此会话',
          icon: SVG_NEW_WINDOW,
          onClick: () => openSessionInNewWindow(session, group)
        },
        {
          label: '解除会话隔绝',
          icon: SVG_ISOLATE,
          onClick: () => toggleSessionIsolation(session)
        },
        { type: 'divider' },
        {
          label: pinned ? '取消置顶' : '置顶',
          icon: SVG_PIN,
          shortcut: 'Alt+Shift+P',
          onClick: () => togglePinSession(session)
        },
        {
          label: '复制会话 ID',
          icon: SVG_COPY,
          onClick: () => copyTextWithToast(session.id, '已复制会话 ID')
        }
      ],
      anchorEl,
      rowEl
    );
    return;
  }

  const retryItems = retrySt.retryable
    ? [
        {
          label: retrySt.kind === 'cancelled'
            ? (retrySt.role === 'review' ? '▶ 从当前进度继续验收' : '▶ 从当前进度继续执行')
            : (retrySt.role === 'review' ? '重试恢复验收' : '重试恢复子任务'),
          icon: SVG_RETRY,
          onClick: () => retrySubtaskSession(session.id)
        },
        { type: 'divider' }
      ]
    : [];

  showSidebarContextMenu(
    [
      ...retryItems,
      {
        label: '在新窗口打开此会话',
        icon: SVG_NEW_WINDOW,
        onClick: () => openSessionInNewWindow(session, group)
      },
      {
        label: '重命名',
        icon: SVG_RENAME,
        onClick: () => openRenameModal({ kind: 'session', session })
      },
      {
        label: '复制会话',
        icon: SVG_COPY,
        onClick: () => duplicateSessionAction(session)
      },
      {
        label: '创建分支',
        icon: SVG_BRANCH,
        onClick: () => forkSessionAction(session)
      },
      {
        label: pinned ? '取消置顶' : '置顶',
        icon: SVG_PIN,
        shortcut: 'Alt+Shift+P',
        onClick: () => togglePinSession(session)
      },
      {
        label: unread ? '标为已读' : '标为未读',
        icon: SVG_UNREAD,
        onClick: () => toggleUnreadSession(session)
      },
      {
        label: '开启会话隔绝',
        icon: SVG_ISOLATE,
        onClick: () => toggleSessionIsolation(session)
      },
      { type: 'divider' },
      {
        label: '复制信息',
        icon: SVG_COPY,
        submenu: [
          {
            label: '复制会话标题',
            icon: SVG_COPY,
            onClick: () => copyTextWithToast(displayTitle, '已复制会话标题')
          },
          {
            label: '复制会话 ID',
            icon: SVG_COPY,
            onClick: () => copyTextWithToast(session.id, '已复制会话 ID')
          },
          {
            label: '复制绑定路径',
            icon: SVG_FOLDER,
            onClick: () => copyTextWithToast(session.workspacePath || group.path || '', '已复制绑定路径')
          }
        ]
      },
      {
        label: '分屏',
        icon: SVG_SPLIT,
        submenu: [
          {
            label: '右侧打开变更文件',
            icon: SVG_SPLIT,
            onClick: async () => {
              if (state.activeSessionId !== session.id) await selectSession(session.id);
              setRightCollapsed(false);
              setRightTab('changes');
            }
          },
          {
            label: '右侧打开工作区文件',
            icon: SVG_FOLDER,
            onClick: async () => {
              if (state.activeSessionId !== session.id) await selectSession(session.id);
              setRightCollapsed(false);
              setRightTab('files');
            }
          },
          {
            label: '打开共享任务计划',
            icon: SVG_RENAME,
            onClick: async () => {
              if (state.activeSessionId !== session.id) await selectSession(session.id);
              openSpecialTab('context');
            }
          }
        ]
      },
      { type: 'divider' },
      {
        label: archived ? '取消归档' : '归档',
        icon: SVG_ARCHIVE,
        shortcut: 'Ctrl+Alt+A',
        onClick: () => toggleArchiveSession(session)
      },
      {
        label: '删除',
        icon: SVG_TRASH,
        danger: true,
        onClick: () => openDeleteSessionModal(session)
      }
    ],
    anchorEl,
    rowEl
  );
}

window.addEventListener('resize', () => closeSidebarContextMenu());
$('sessionList')?.addEventListener('scroll', () => closeSidebarContextMenu());

function renderDeleteRiskPanel() {
  const req = state.pendingDelete;
  const panel = $('confirmDeleteRiskPanel');
  const levelEl = $('confirmDeleteRiskLevel');
  const listEl = $('confirmDeleteRiskList');
  const execBtn = $('btnConfirmDeleteExec');
  const hintEl = $('confirmDeleteFooterHint');
  if (!req || !panel || !listEl) return;

  const isFolder = req.kind === 'folder';
  const deleteOnDisk = isFolder && Boolean($('chkDeleteDiskFolder')?.checked);
  const childCount = isFolder ? Math.max(0, (req.sessionIds?.length || 1) - 1) : Number(req.descendantCount || 0);
  const hasRunning = Boolean(req.hasRunningTask);
  const isCritical = deleteOnDisk || hasRunning;

  panel.classList.toggle('is-critical', isCritical);
  if (levelEl) {
    levelEl.textContent = deleteOnDisk
      ? '高危 · 永久抹除磁盘文件'
      : hasRunning
        ? '高风险 · 将强行中止运行中任务'
        : childCount > 0
          ? '中风险 · 含级联子会话'
          : '不可撤销';
  }

  const risks = [];
  if (isFolder) {
    const totalSess = req.sessionIds?.length || 0;
    risks.push({
      tone: 'danger',
      icon: '✕',
      text: `<strong>永久清除全部 ${totalSess} 个会话记录：</strong>包含所有历史对话、开发提示词任务单、共享决策（SharedContext）及跨窗蒸馏检查点，删除后无法恢复。`
    });
  } else {
    risks.push({
      tone: 'danger',
      icon: '✕',
      text: '<strong>永久清除会话上下文：</strong>该会话下的历史对话记录、开发提示词卡片、共享决策与里程碑将从本地数据库彻底删除，无法找回或撤回。'
    });
  }

  if (!isFolder && childCount > 0) {
    risks.push({
      tone: 'danger',
      icon: '!',
      text: `<strong>连带删除 ${childCount} 个关联子会话：</strong>该会话派生出的分支会话、子任务或验收会话将被一并级联删除。`
    });
  }

  if (hasRunning) {
    risks.push({
      tone: 'critical',
      icon: '!',
      text: '<strong>强制中止当前正在执行的任务：</strong>检测到存在运行中任务，确认后将立即发送中止信号，未落盘的流式输出会丢失。'
    });
  }

  if (deleteOnDisk) {
    risks.push({
      tone: 'critical',
      icon: '!',
      text: `<strong>物理删除磁盘目录（极高风险）：</strong>工作区目录 <code>${escapeHtml(req.workspacePath || req.name || '')}</code> 及其下全部源码、配置和未提交 Git 改动将被永久清空，<strong>不会进入系统回收站</strong>。`
    });
  } else {
    risks.push({
      tone: 'safe',
      icon: '✓',
      text: isFolder
        ? '<strong>保留工作区磁盘文件：</strong>勾选下方磁盘选项前，硬盘上的源码目录与文件保持原样，不会删除本地代码。'
        : '<strong>工作区源码文件安全保留：</strong>仅清理会话对话数据，硬盘上的项目文件、Git 提交及目录结构不会被删除。'
    });
  }

  listEl.innerHTML = risks
    .map(
      (r) => `
      <div class="delete-risk-item is-${r.tone}">
        <span class="delete-risk-dot" aria-hidden="true">${r.icon}</span>
        <span>${r.text}</span>
      </div>`
    )
    .join('');

  if (execBtn) {
    execBtn.textContent = deleteOnDisk
      ? '永久删除文件夹及代码'
      : isFolder
        ? `确认删除 ${req.sessionIds?.length || 0} 个会话`
        : childCount > 0
          ? `确认删除（含 ${childCount} 个子会话）`
          : '确认删除会话';
  }
  if (hintEl) {
    hintEl.textContent = deleteOnDisk
      ? '⚠ 将同时物理清除本地代码文件，请再次核对路径'
      : '此操作不可撤销，请确认目标无误';
  }
}

function openDeleteSessionModal(session) {
  const displayTitle = getSessionDisplayTitle(session);
  const allIds = collectDescendantSessionIdsClient([session.id]);
  const descendantCount = Math.max(0, allIds.length - 1);
  const hasRunningTask = Boolean(state.activeTaskId && allIds.includes(state.activeSessionId));
  const role = typeof getSessionRole === 'function' ? getSessionRole(session) : 'main';
  const roleMap = { branch: '分支会话', review: '验收会话', recovery: '破局会话', subtask: '子会话', main: '主会话' };
  const agentShort = getAgentMeta(session.activePluginId || 'dsh').short;

  state.pendingDelete = {
    kind: 'session',
    sessionId: session.id,
    title: displayTitle,
    descendantCount,
    hasRunningTask,
    allIds
  };

  $('confirmDeleteTitle').textContent = '删除会话';
  $('confirmDeleteDesc').textContent = '移除会话记录及上下文快照，不影响本地磁盘代码文件';
  $('confirmDeleteTarget').textContent = displayTitle;
  if ($('confirmDeleteKindBadge')) {
    $('confirmDeleteKindBadge').textContent = roleMap[role] || '会话';
  }
  if ($('confirmDeleteMetaRow')) {
    const chips = [
      `<span class="delete-meta-chip">Agent: ${escapeHtml(agentShort)}</span>`,
      session.workspacePath
        ? `<span class="delete-meta-chip mono" title="${escapeHtml(session.workspacePath)}">${escapeHtml(session.workspacePath)}</span>`
        : ''
    ];
    if (descendantCount > 0) {
      chips.push(`<span class="delete-meta-chip is-warn">含 ${descendantCount} 个关联子会话</span>`);
    }
    if (hasRunningTask) {
      chips.push('<span class="delete-meta-chip is-danger">含运行中任务</span>');
    }
    $('confirmDeleteMetaRow').innerHTML = chips.filter(Boolean).join('');
  }

  $('confirmDeleteDiskWrap').classList.add('hidden');
  $('chkDeleteDiskFolder').checked = false;
  renderDeleteRiskPanel();
  $('modalConfirmDelete').classList.remove('hidden');
}

function openDeleteFolderModal(group) {
  const allIds = collectDescendantSessionIdsClient(group.sessions.map((s) => s.id));
  const hasRunningTask = Boolean(state.activeTaskId && allIds.includes(state.activeSessionId));

  state.pendingDelete = {
    kind: 'folder',
    workspacePath: group.path,
    groupKey: group.key,
    name: group.name,
    sessionIds: allIds,
    hasRunningTask
  };

  $('confirmDeleteTitle').textContent = '删除文件夹会话分组';
  $('confirmDeleteDesc').textContent = `批量清理「${group.name}」关联的会话历史，可按需决定是否删除磁盘目录`;
  $('confirmDeleteTarget').textContent = group.name || group.path || '工作区';
  if ($('confirmDeleteKindBadge')) {
    $('confirmDeleteKindBadge').textContent = `文件夹分组 · ${allIds.length} 个会话`;
  }
  if ($('confirmDeleteMetaRow')) {
    const chips = [
      group.path
        ? `<span class="delete-meta-chip mono" title="${escapeHtml(group.path)}">${escapeHtml(group.path)}</span>`
        : '',
      `<span class="delete-meta-chip is-warn">共 ${allIds.length} 个会话（含子/分支会话）</span>`
    ];
    if (hasRunningTask) {
      chips.push('<span class="delete-meta-chip is-danger">含运行中任务</span>');
    }
    $('confirmDeleteMetaRow').innerHTML = chips.filter(Boolean).join('');
  }

  $('chkDeleteDiskFolder').checked = false;
  $('confirmDeleteDiskWrap').classList.toggle('hidden', !group.path);
  renderDeleteRiskPanel();
  $('modalConfirmDelete').classList.remove('hidden');
}

$('chkDeleteDiskFolder')?.addEventListener('change', renderDeleteRiskPanel);

$('btnConfirmDeleteExec').onclick = async () => {
  const req = state.pendingDelete;
  if (!req) return;
  const execBtn = $('btnConfirmDeleteExec');
  const origText = execBtn?.textContent || '确认删除';
  if (execBtn) {
    execBtn.disabled = true;
    execBtn.textContent = '删除中...';
  }
  try {
    if (req.kind === 'session') {
      await rpc(ACTIONS.SESSION_DELETE, { sessionId: req.sessionId });
      if (state.activeSessionId === req.sessionId) {
        state.activeSessionId = null;
        state.activeSession = null;
      }
      state.sidebarMeta.pinnedSessions = state.sidebarMeta.pinnedSessions.filter((id) => id !== req.sessionId);
      state.sidebarMeta.unreadSessions = state.sidebarMeta.unreadSessions.filter((id) => id !== req.sessionId);
      state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => id !== req.sessionId);
      delete state.sidebarMeta.renamedSessions[req.sessionId];
      saveSidebarMeta();
      $('modalConfirmDelete').classList.add('hidden');
      state.pendingDelete = null;
      await loadSessions();
      toast('已删除会话', req.title);
    } else if (req.kind === 'folder') {
      const deleteOnDisk = Boolean($('chkDeleteDiskFolder').checked);
      try {
        await rpc(ACTIONS.SESSION_DELETE_WORKSPACE_GROUP, {
          workspacePath: req.workspacePath,
          deleteOnDisk
        });
      } catch (err) {
        if (/Unknown action/i.test(err.message)) {
          if (deleteOnDisk) {
            throw new Error('请重启 PC IDE 后端服务以启用连带删除硬盘目录功能');
          }
          for (const sid of req.sessionIds) {
            await rpc(ACTIONS.SESSION_DELETE, { sessionId: sid });
          }
        } else {
          throw err;
        }
      }
      if (state.activeSessionId && req.sessionIds.includes(state.activeSessionId)) {
        state.activeSessionId = null;
        state.activeSession = null;
      }
      state.sidebarMeta.pinnedSessions = state.sidebarMeta.pinnedSessions.filter((id) => !req.sessionIds.includes(id));
      state.sidebarMeta.unreadSessions = state.sidebarMeta.unreadSessions.filter((id) => !req.sessionIds.includes(id));
      state.sidebarMeta.archivedSessions = state.sidebarMeta.archivedSessions.filter((id) => !req.sessionIds.includes(id));
      state.sidebarMeta.pinnedFolders = state.sidebarMeta.pinnedFolders.filter((k) => k !== req.groupKey);
      state.sidebarMeta.archivedFolders = state.sidebarMeta.archivedFolders.filter((k) => k !== req.groupKey);
      for (const sid of req.sessionIds) delete state.sidebarMeta.renamedSessions[sid];
      saveSidebarMeta();
      removeRecentWorkspace(req.workspacePath);
      $('modalConfirmDelete').classList.add('hidden');
      state.pendingDelete = null;
      await Promise.all([loadSessions(), loadFileTree()]);
      toast(
        deleteOnDisk ? '已删除文件夹及内含会话' : '已移除文件夹内全部会话',
        req.workspacePath || req.name
      );
    }
  } catch (err) {
    toast('删除失败', err.message, 'security');
  } finally {
    if (execBtn) {
      execBtn.disabled = false;
      execBtn.textContent = origText;
    }
  }
};
$('btnLeftNewSession').onclick = openNewSessionModal;
$('btnLeftPlugins').onclick = () => toggleSpecialTab('plugins');
$('newSessTitle')?.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    $('btnConfirmNewSession').click();
  }
});
$('newSessNewFolderName')?.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    $('btnConfirmNewSession').click();
  }
});
$('btnNewSessWsExisting').onclick = () => setNewSessionWsMode('existing');
$('btnNewSessWsCreate').onclick = () => {
  setNewSessionWsMode('create');
  setTimeout(() => $('newSessNewFolderName')?.focus(), 20);
};
$('btnNewSessChangeWs')?.addEventListener('click', () => {
  setNewSessionWsExpanded(true);
  setTimeout(() => $('newSessExistingPath')?.focus(), 20);
});
$('btnNewSessCollapseWs')?.addEventListener('click', () => setNewSessionWsExpanded(false));
$('newSessExistingPath')?.addEventListener('input', syncNewSessionWsSummary);
$('newSessParentDir').addEventListener('input', updateNewFolderPreview);
$('newSessNewFolderName').addEventListener('input', updateNewFolderPreview);

function closeFolderBrowserModal() {
  $('modalFolderBrowser')?.classList.add('hidden');
  $('fbNewFolderRow')?.classList.add('hidden');
  state.folderBrowser.onSelect = null;
}

function renderFolderBrowserState(data) {
  const cur = String(data?.currentDir || '').trim();
  state.folderBrowser.currentDir = cur;
  state.folderBrowser.parentDir = data?.parentDir || null;
  state.folderBrowser.selectedDir = cur;

  if ($('fbPathInput')) $('fbPathInput').value = cur;
  if ($('btnFbUp')) $('btnFbUp').disabled = !data?.parentDir;

  const drivesBox = $('fbDrivePills');
  if (drivesBox) {
    const curDrive = (cur.match(/^[a-zA-Z]:[\\/]?/)?.[0] || '').toUpperCase();
    drivesBox.innerHTML = '';
    for (const drv of data?.drives || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = curDrive && drv.toUpperCase().startsWith(curDrive.slice(0, 2));
      btn.className = `fb-drive-pill${active ? ' active' : ''}`;
      btn.textContent = drv.replace(/[\\]+$/, '\\');
      btn.onclick = () => loadFolderBrowserDir(drv);
      drivesBox.appendChild(btn);
    }
  }

  const crumbBox = $('fbBreadcrumbs');
  if (crumbBox) {
    crumbBox.innerHTML = '';
    const crumbs = Array.isArray(data?.breadcrumbs) ? data.breadcrumbs : [];
    crumbs.forEach((c, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'fb-crumb-sep';
        sep.textContent = '›';
        crumbBox.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fb-crumb-btn';
      btn.textContent = c.label;
      btn.onclick = () => loadFolderBrowserDir(c.path);
      crumbBox.appendChild(btn);
    });
  }

  const listBox = $('fbDirList');
  if (listBox) {
    listBox.innerHTML = '';
    const dirs = Array.isArray(data?.dirs) ? data.dirs : [];
    if (dirs.length === 0) {
      listBox.innerHTML = `<div class="small muted" style="padding:18px;text-align:center;">${
        data?.readError ? escapeHtml(data.readError) : '该目录下暂无子文件夹（可直接点击“选择此文件夹”或上方“新建文件夹”）'
      }</div>`;
    } else {
      for (const d of dirs) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'fb-dir-item';
        row.innerHTML = `<span class="fb-dir-left"><span class="fb-dir-icon">${SVG_FOLDER}</span><span class="fb-dir-name">${escapeHtml(d.name)}</span></span><span class="small muted">双击进入</span>`;
        row.onclick = () => {
          listBox.querySelectorAll('.fb-dir-item.active').forEach((el) => el.classList.remove('active'));
          row.classList.add('active');
          state.folderBrowser.selectedDir = d.path;
          if ($('fbStatusHint')) $('fbStatusHint').textContent = `已选中：${d.path}`;
        };
        row.ondblclick = () => loadFolderBrowserDir(d.path);
        listBox.appendChild(row);
      }
    }
  }
  if ($('fbStatusHint')) {
    $('fbStatusHint').textContent = cur ? `当前目录：${cur}` : '请选择目录';
  }
}

async function loadFolderBrowserDir(dir = null) {
  try {
    const data = await rpc(ACTIONS.WORKSPACE_BROWSE_DIRS, { dir: dir || null });
    renderFolderBrowserState(data);
  } catch (err) {
    toast('读取本地目录失败', err?.message || '请检查路径是否存在或权限是否足够', 'warn');
  }
}

function openFolderBrowserModal({ initialDir = null, title = '选择本地文件夹', onSelect = null } = {}) {
  state.folderBrowser = {
    currentDir: initialDir || state.workspaceRoot || '',
    parentDir: null,
    selectedDir: initialDir || state.workspaceRoot || '',
    onSelect: typeof onSelect === 'function' ? onSelect : null
  };
  if ($('fbModalTitle')) $('fbModalTitle').textContent = title || '选择本地文件夹';
  $('fbNewFolderRow')?.classList.add('hidden');
  if ($('fbNewFolderInput')) $('fbNewFolderInput').value = '';
  $('modalFolderBrowser')?.classList.remove('hidden');
  loadFolderBrowserDir(initialDir || state.workspaceRoot || null);
}

$('btnCloseFolderBrowser')?.addEventListener('click', closeFolderBrowserModal);
$('btnFbCancel')?.addEventListener('click', closeFolderBrowserModal);
$('modalFolderBrowser')?.addEventListener('click', (e) => {
  if (e.target === $('modalFolderBrowser')) closeFolderBrowserModal();
});
$('btnFbUp')?.addEventListener('click', () => {
  if (state.folderBrowser.parentDir) loadFolderBrowserDir(state.folderBrowser.parentDir);
});
$('btnFbGo')?.addEventListener('click', () => {
  const val = $('fbPathInput')?.value.trim();
  if (val) loadFolderBrowserDir(val);
});
$('fbPathInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const val = $('fbPathInput')?.value.trim();
    if (val) loadFolderBrowserDir(val);
  }
});
$('btnFbToggleNew')?.addEventListener('click', () => {
  $('fbNewFolderRow')?.classList.toggle('hidden');
  if (!$('fbNewFolderRow')?.classList.contains('hidden')) {
    setTimeout(() => $('fbNewFolderInput')?.focus(), 20);
  }
});
$('btnFbCancelNew')?.addEventListener('click', () => $('fbNewFolderRow')?.classList.add('hidden'));
$('btnFbCreateDir')?.addEventListener('click', async () => {
  const parentDir = state.folderBrowser.currentDir;
  const folderName = $('fbNewFolderInput')?.value.trim() || '';
  if (!folderName) {
    toast('请输入新文件夹名称', '', 'warn');
    return;
  }
  try {
    const created = await rpc(ACTIONS.WORKSPACE_CREATE_SUBDIR, { parentDir, folderName });
    if ($('fbNewFolderInput')) $('fbNewFolderInput').value = '';
    $('fbNewFolderRow')?.classList.add('hidden');
    await loadFolderBrowserDir(created.path);
    toast('已创建文件夹', created.path);
  } catch (err) {
    toast('创建文件夹失败', err?.message || '请检查目录权限', 'warn');
  }
});
$('fbNewFolderInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('btnFbCreateDir')?.click();
  }
});
$('btnFbConfirm')?.addEventListener('click', () => {
  const chosen = state.folderBrowser.selectedDir || state.folderBrowser.currentDir;
  const cb = state.folderBrowser.onSelect;
  closeFolderBrowserModal();
  if (chosen && cb) cb(chosen);
});
$('btnFbNativePicker')?.addEventListener('click', async () => {
  try {
    const res = await rpc(
      ACTIONS.WORKSPACE_PICK_FOLDER,
      { initialDir: state.folderBrowser.currentDir || state.workspaceRoot || null },
      120000
    );
    if (res?.unsupported) {
      toast('当前平台不支持系统选择框', '请直接在当前窗口浏览或输入路径', 'warn');
      return;
    }
    if (!res?.cancelled && res?.rootDir) {
      const cb = state.folderBrowser.onSelect;
      closeFolderBrowserModal();
      if (cb) cb(res.rootDir);
    }
  } catch (err) {
    toast('系统选择框调用失败，请继续使用内置目录浏览', err?.message || '', 'warn');
  }
});

$('btnNewSessPickExisting').onclick = () => {
  const initialDir = $('newSessExistingPath').value.trim() || state.workspaceRoot || null;
  openFolderBrowserModal({
    initialDir,
    title: '选择已有工作区文件夹',
    onSelect: (chosenDir) => {
      $('newSessExistingPath').value = chosenDir;
      syncNewSessionWsSummary();
    }
  });
};

$('btnNewSessPickParent').onclick = () => {
  const initialDir = $('newSessParentDir').value.trim() || getParentDir(state.workspaceRoot) || state.workspaceRoot || null;
  openFolderBrowserModal({
    initialDir,
    title: '选择新建项目的父目录位置',
    onSelect: (chosenDir) => {
      $('newSessParentDir').value = chosenDir;
      updateNewFolderPreview();
    }
  });
};

$('btnConfirmNewSession').onclick = async () => {
  let workspacePath = '';
  let createWorkspaceIfMissing = false;

  if (state.newSessionWsMode === 'create') {
    const parent = $('newSessParentDir').value.trim();
    const folder = $('newSessNewFolderName').value.trim();
    if (!parent) {
      toast('请填写或选择目录位置', '', 'warn');
      return;
    }
    if (folder) {
      if (!isValidFolderName(folder)) {
        toast('新文件夹名称不合法', '请勿包含 \\ / : * ? " < > | 等非法字符', 'warn');
        return;
      }
      workspacePath = joinDirPath(parent, folder);
    } else {
      workspacePath = parent;
    }
    createWorkspaceIfMissing = true;
  } else {
    workspacePath = $('newSessExistingPath').value.trim();
    if (!workspacePath) {
      toast('请选择或输入已有文件夹路径', '', 'warn');
      return;
    }
    createWorkspaceIfMissing = false;
  }

  const folderName = workspacePath.split(/[/\\]/).filter(Boolean).pop() || '新建协同会话';
  const title = $('newSessTitle').value.trim() || `${folderName} · 协同会话`;
  const goal = title;
  const initialPluginId = resolveDefaultSessionPluginId();

  try {
    const created = await rpc(ACTIONS.SESSION_CREATE, {
      title,
      goal,
      initialPluginId,
      workspacePath,
      createWorkspaceIfMissing
    });
    if (created?.workspacePath) {
      recordRecentWorkspace(created.workspacePath);
    }
    $('modalNewSession').classList.add('hidden');
    $('newSessTitle').value = '';
    $('newSessNewFolderName').value = '';
    await loadFileTree();
    openSpecialTab('agent');
  } catch (err) {
    toast('创建会话失败', err.message, 'security');
  }
};

const SETTINGS_TAB_TITLES = {
  account: '账号与余额',
  general: '通用设置',
  models: '模型',
  plugins: '内置插件',
  presets: 'Agent 预设',
  keybindings: '快捷键设置',
  config_preview: '配置文件预览'
};

function syncGeneralSettingsControls() {
  const p = state.generalPrefs || DEFAULT_GENERAL_PREFS;
  document.querySelectorAll('[data-theme-pref]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themePref === p.theme);
  });
  if ($('prefFontSize')) $('prefFontSize').value = String(p.fontSize || 14);
  if ($('prefStepDisplay')) $('prefStepDisplay').value = p.stepDisplay || 'detailed';
  if ($('prefStepCollapseTiming')) $('prefStepCollapseTiming').value = p.stepCollapseTiming || 'after_reply';
  if ($('prefCollapsedReplies')) $('prefCollapsedReplies').value = p.collapsedReplies || 'all';
  if ($('prefCodeWorkView')) $('prefCodeWorkView').checked = Boolean(p.codeWorkView);
  renderTerminalShellPicker();
  if ($('prefLinkOpenMode')) $('prefLinkOpenMode').value = p.linkOpenMode || 'in_app_sidebar';
  if ($('prefBusySendMode')) $('prefBusySendMode').value = p.busySendMode || 'queue';
  if ($('prefPerfDisplay')) $('prefPerfDisplay').value = p.perfDisplay || 'detailed';
}

function stopKeybindingCapture() {
  if (state.keybindingCaptureHandler) {
    window.removeEventListener('keydown', state.keybindingCaptureHandler, true);
    state.keybindingCaptureHandler = null;
  }
  state.recordingKeybinding = null;
}

function renderKeybindingsList() {
  const box = $('keybindingsList');
  if (!box) return;
  const kb = state.generalPrefs?.keybindings || DEFAULT_KEYBINDINGS;
  box.innerHTML = '';
  for (const [key, label] of Object.entries(KEYBINDING_LABELS)) {
    const row = document.createElement('div');
    row.className = 'settings-kb-row';
    const isRec = state.recordingKeybinding === key;
    row.innerHTML = `
      <span>${escapeHtml(label)}</span>
      <button type="button" class="settings-btn settings-kb-btn mono ${isRec ? 'is-recording' : ''}" data-kb-edit="${escapeHtml(key)}">
        ${isRec ? '请按下组合键...' : escapeHtml(kb[key] || DEFAULT_KEYBINDINGS[key])}
      </button>
    `;
    row.querySelector('[data-kb-edit]').onclick = () => {
      stopKeybindingCapture();
      state.recordingKeybinding = key;
      renderKeybindingsList();
      const onCapture = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.key === 'Escape') {
          stopKeybindingCapture();
          renderKeybindingsList();
          return;
        }
        const combo = formatKeyCombo(ev);
        if (!combo) return;
        state.generalPrefs.keybindings[key] = combo;
        saveGeneralPrefs();
        stopKeybindingCapture();
        renderKeybindingsList();
        toast('快捷键已更新', `${label} ➔ ${combo}`);
      };
      state.keybindingCaptureHandler = onCapture;
      window.addEventListener('keydown', onCapture, true);
    };
    box.appendChild(row);
  }
}

function renderSettingsPluginsSummary() {
  const box = $('settingsPluginsList');
  if (!box) return;
  const list = state.plugins || [];
  if (list.length === 0) {
    box.innerHTML = '<div class="small muted">正在加载插件信息...</div>';
    return;
  }
  box.innerHTML = list
    .map(
      (p) => `
      <div class="settings-kb-row">
        <span class="row-gap-xs">${renderAgentIcon(p.id, 'sm')}<strong>${escapeHtml(p.name || p.id)}</strong> <span class="small muted mono">v${escapeHtml(p.version || '1.0.0')}</span></span>
        <span class="badge-pill ${p.status === 'running' ? 'ok' : ''}">${escapeHtml(p.status || 'installed')}</span>
      </div>`
    )
    .join('');
}

function renderSettingsPresetsSummary() {
  const box = $('settingsPresetsList');
  if (!box) return;
  const orch = state.orchestration || {};
  const allPresets = [...DEFAULT_ORCH_PRESETS, ...(orch.customPresets || [])];
  if ($('settingsOrchEnableBtn')) {
    $('settingsOrchEnableBtn').textContent = orch.enabled ? '已开启（点击关闭）' : '已关闭（点击开启）';
  }
  box.innerHTML = allPresets
    .map(
      (pr) => `
      <div class="settings-kb-row">
        <span>${escapeHtml(pr.name)}</span>
        <button type="button" class="settings-btn" data-apply-preset="${escapeHtml(pr.id)}">设为默认</button>
      </div>`
    )
    .join('');
  box.querySelectorAll('[data-apply-preset]').forEach((btn) => {
    btn.onclick = () => {
      const target = allPresets.find((x) => x.id === btn.dataset.applyPreset);
      if (!target) return;
      state.orchestration.v = 2;
      state.orchestration.masterPluginId = target.masterPluginId;
      state.orchestration.workerPluginIds = [...target.workerPluginIds];
      state.orchestration.reviewerPluginId = target.reviewerPluginId ?? null;
      state.orchestration.enabled = true;
      state.orchestration.userExplicitlyDisabled = false;
      saveOrchConfig();
      renderOrchControls();
      renderSettingsPresetsSummary();
      toast('已切换 Agent 预设', target.name);
    };
  });
}

function setSettingsTab(tab) {
  stopKeybindingCapture();
  state.settingsTab = tab || 'general';
  const paneMap = {
    account: 'settingsPaneAccount',
    general: 'settingsPaneGeneral',
    models: 'settingsPaneModels',
    plugins: 'settingsPanePlugins',
    presets: 'settingsPanePresets',
    keybindings: 'settingsPaneKeybindings',
    config_preview: 'settingsPaneConfigPreview'
  };
  document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    const isSub = state.settingsTab === 'keybindings' && btn.dataset.settingsTab === 'general';
    btn.classList.toggle('active', btn.dataset.settingsTab === state.settingsTab || isSub);
  });
  for (const [k, paneId] of Object.entries(paneMap)) {
    $(paneId)?.classList.toggle('hidden', k !== state.settingsTab);
  }
  if ($('settingsSectionTitle')) {
    $('settingsSectionTitle').textContent = SETTINGS_TAB_TITLES[state.settingsTab] || '设置';
  }
  if (state.settingsTab === 'account') {
    if (state.billing) renderAccountBillingPane(state.billing);
    loadAccountBilling();
  }
  if (state.settingsTab === 'general') syncGeneralSettingsControls();
  if (state.settingsTab === 'models') {
    renderSettingsModelsPane();
    void loadModelProviders();
  }
  if (state.settingsTab === 'keybindings') renderKeybindingsList();
  if (state.settingsTab === 'plugins') renderSettingsPluginsSummary();
  if (state.settingsTab === 'presets') renderSettingsPresetsSummary();
}

function formatCny(val, { placeholder = '未定价' } = {}) {
  if (val == null || !Number.isFinite(Number(val))) return placeholder;
  const num = Number(val);
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs === 0) return '¥0.00';
  if (abs >= 100) return `${sign}¥${abs.toFixed(2)}`;
  if (abs >= 1) return `${sign}¥${abs.toFixed(2)}`;
  if (abs >= 0.01) return `${sign}¥${abs.toFixed(3)}`;
  return `${sign}¥${abs.toFixed(4)}`;
}

function formatCompactTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function renderBillingCatalogTable(billing) {
  const host = $('billingCatalogTable');
  if (!host) return;
  const catalog = Array.isArray(billing?.catalog) ? billing.catalog : [];
  const customPrices = billing?.config?.customPrices || {};
  const catalogIds = new Set(catalog.map((c) => c.id));
  const extraCustomRows = Object.entries(customPrices)
    .filter(([k]) => !catalogIds.has(k))
    .map(([k, c]) => ({
      id: k,
      vendor: 'custom',
      vendorLabel: '自定义模型',
      label: c.label || k,
      currency: 'CNY',
      inputCnyPer1M: c.inputPer1M,
      outputCnyPer1M: c.outputPer1M,
      cacheHitCnyPer1M: c.cacheHitPer1M,
      isOverridden: true,
      isCustomOnly: true
    }));
  const allRows = [...extraCustomRows, ...catalog];

  const filterVendor = state.billingVendorFilter || 'all';
  const query = String(state.billingSearch || '').trim().toLowerCase();
  const filtered = allRows.filter((row) => {
    if (filterVendor === 'custom') {
      if (!row.isOverridden) return false;
    } else if (filterVendor !== 'all' && row.vendor !== filterVendor) {
      return false;
    }
    if (!query) return true;
    const prefixes = Array.isArray(row.matchPrefixes) && row.matchPrefixes.length > 0 ? row.matchPrefixes : [row.id];
    const textHay = `${row.id} ${row.label} ${row.vendorLabel} ${prefixes.join(' ')}`.toLowerCase();
    if (textHay.includes(query)) return true;
    return prefixes.some((p) => {
      const lp = String(p || '').trim().toLowerCase();
      if (!lp) return false;
      return (
        query === lp ||
        query.startsWith(`${lp}-`) ||
        query.startsWith(`${lp}.`) ||
        query.startsWith(`${lp}_`) ||
        query.startsWith(`${lp}/`)
      );
    });
  });

  if ($('billingCatalogCount')) {
    const customCnt = Object.keys(customPrices).length;
    $('billingCatalogCount').textContent = customCnt > 0
      ? `内置 ${catalog.length} 个 · 已自定义 ${customCnt} 个`
      : `内置 ${catalog.length} 个主流模型`;
  }

  if (filtered.length === 0) {
    host.innerHTML = '<div class="billing-empty">没有符合条件的模型价目</div>';
    return;
  }

  host.innerHTML = `
    <table class="billing-table is-compact">
      <thead>
        <tr>
          <th>模型</th>
          <th>币种</th>
          <th>输入/1M</th>
          <th>输出/1M</th>
          <th>缓存/1M</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody>
        ${filtered
          .map((row) => {
            const cnyIn = formatCny(row.inputCnyPer1M, { placeholder: '-' });
            const cnyOut = formatCny(row.outputCnyPer1M, { placeholder: '-' });
            const cnyCache = formatCny(row.cacheHitCnyPer1M, { placeholder: '-' });
            const srcTag = row.isOverridden
              ? '<span class="billing-badge is-custom">自定义</span>'
              : row.currency === 'USD'
                ? '<span class="billing-badge is-usd">USD折算</span>'
                : '<span class="billing-badge is-builtin">国内CNY</span>';
            const resetBtn = row.isOverridden
              ? `<button type="button" class="billing-mini-btn" data-reset-model="${escapeHtml(row.id)}">还原</button>`
              : '';
            return `
              <tr>
                <td>
                  <div class="billing-model-name">${escapeHtml(row.label || row.id)} ${srcTag}</div>
                  <div class="billing-model-id mono">${escapeHtml(row.id)}</div>
                </td>
                <td>${row.isOverridden ? 'CNY' : escapeHtml(row.currency)}</td>
                <td class="mono">${escapeHtml(cnyIn)}</td>
                <td class="mono">${escapeHtml(cnyOut)}</td>
                <td class="mono">${escapeHtml(cnyCache)}</td>
                <td class="billing-op-cell">
                  <button type="button" class="billing-mini-btn" data-price-model="${escapeHtml(row.id)}" data-price-in="${row.inputCnyPer1M}" data-price-out="${row.outputCnyPer1M}" data-price-cache="${row.cacheHitCnyPer1M}">改价</button>
                  ${resetBtn}
                </td>
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

function renderAccountBillingPane(billing) {
  if (!billing) return;
  state.billing = billing;
  const cfg = billing.config || {};
  const budgetCny = Number(billing.monthlyBudgetCny || cfg.monthlyBudgetCny || 150);
  const monthSpent = Number(billing.monthSpentCny || 0);
  const remaining = Number(billing.remainingCny ?? (budgetCny - monthSpent));
  const usedPct = Number(billing.budgetUsedPct || 0);

  if ($('billingRemainingVal')) {
    $('billingRemainingVal').textContent = formatCny(remaining);
    $('billingRemainingVal').classList.toggle('is-over', remaining < 0);
  }
  if ($('billingStatusBadge')) {
    const badge = $('billingStatusBadge');
    badge.className = 'billing-status-pill';
    if (usedPct >= 100 || remaining < 0) {
      badge.classList.add('is-over');
      badge.textContent = '已超月度预算';
    } else if (usedPct >= 80) {
      badge.classList.add('is-warn');
      badge.textContent = '接近预算上限';
    } else {
      badge.textContent = '预算充足';
    }
  }
  if ($('billingProgressFill')) {
    const fill = $('billingProgressFill');
    fill.style.width = `${Math.max(0, Math.min(100, usedPct))}%`;
    fill.classList.toggle('is-warn', usedPct >= 80 && usedPct < 100);
    fill.classList.toggle('is-over', usedPct >= 100);
  }
  if ($('billingBudgetSub')) {
    $('billingBudgetSub').textContent = `月度上限 ${formatCny(budgetCny)} · 已用 ${usedPct.toFixed(1)}%`;
  }
  if ($('billingCallsMeta')) {
    $('billingCallsMeta').textContent = `${billing.observedCalls || 0} 次调用 · 已计价 ${billing.pricedCalls || 0}`;
  }
  if ($('billingMonthSpent')) $('billingMonthSpent').textContent = formatCny(monthSpent);
  if ($('billingTodaySpent')) $('billingTodaySpent').textContent = formatCny(billing.todaySpentCny || 0);
  if ($('billingTotalSpent')) $('billingTotalSpent').textContent = formatCny(billing.totalSpentCny || 0);
  if ($('billingTotalTokens')) {
    $('billingTotalTokens').textContent = `${formatCompactTokens(billing.totalTokens || 0)} tokens`;
  }
  if ($('billingCacheSaved')) $('billingCacheSaved').textContent = formatCny(billing.totalCacheSavedCny || 0);

  const unpricedModels = Array.isArray(billing.unpricedModels) ? billing.unpricedModels : [];
  if ($('billingUnpricedBanner')) {
    const showUnpriced = (billing.unpricedCalls || 0) > 0 && unpricedModels.length > 0;
    $('billingUnpricedBanner').classList.toggle('hidden', !showUnpriced);
    if (showUnpriced && $('billingUnpricedText')) {
      $('billingUnpricedText').textContent = `有 ${billing.unpricedCalls} 次调用尚未匹配单价（${unpricedModels.slice(0, 3).join('、')}）`;
      if ($('btnJumpUnpricedModel')) {
        $('btnJumpUnpricedModel').dataset.targetModel = unpricedModels[0];
      }
    }
  }

  if ($('billingBudgetInput') && document.activeElement !== $('billingBudgetInput')) {
    $('billingBudgetInput').value = String(cfg.monthlyBudgetCny ?? 150);
  }
  if ($('billingRateInput') && document.activeElement !== $('billingRateInput')) {
    $('billingRateInput').value = String(cfg.usdToCnyRate ?? 7.25);
  }
  if ($('billingMultInput') && document.activeElement !== $('billingMultInput')) {
    $('billingMultInput').value = String(cfg.relayMultiplier ?? 1.0);
  }

  const byModelEl = $('billingByModelList');
  if (byModelEl) {
    const rows = Array.isArray(billing.byModel) ? billing.byModel : [];
    if (rows.length === 0) {
      byModelEl.innerHTML = '<div class="billing-empty">暂无模型调用记录（发送对话后将自动累计消费）</div>';
    } else {
      byModelEl.innerHTML = `
        <table class="billing-table">
          <thead>
            <tr>
              <th>模型</th>
              <th>次数</th>
              <th>Token（入/出/缓存）</th>
              <th>累计花费</th>
              <th>来源 / 操作</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((r) => {
                const srcBadge =
                  r.source === 'custom'
                    ? '<span class="billing-badge is-custom">自定义</span>'
                    : r.source === 'builtin'
                      ? '<span class="billing-badge is-builtin">内置</span>'
                      : '<span class="billing-badge is-unpriced">未定价</span>';
                const inferredBadge = r.hasInferredModel
                  ? '<span class="billing-badge is-inferred" title="历史记录未保存调用模型字段，已按所属 Agent 当前配置推断">推断</span>'
                  : '';
                const tokenText = `${formatCompactTokens(r.promptTokens)} / ${formatCompactTokens(r.completionTokens)} / ${formatCompactTokens(r.cachedInputTokens)}`;
                const presetIn = r.unitPriceCny?.inputPer1M ?? '';
                const presetOut = r.unitPriceCny?.outputPer1M ?? '';
                const presetCache = r.unitPriceCny?.cacheHitPer1M ?? '';
                const actionLabel = r.source === 'unpriced' ? '定价' : '改价';
                return `
                  <tr>
                    <td>
                      <div class="billing-model-name">${escapeHtml(r.displayLabel || r.model)} ${inferredBadge}</div>
                      ${r.rawModel && r.rawModel !== r.displayLabel ? `<div class="billing-model-id mono">${escapeHtml(r.rawModel)}</div>` : ''}
                    </td>
                    <td class="mono">${r.requests}</td>
                    <td class="mono">${escapeHtml(tokenText)}</td>
                    <td class="mono billing-cost-cell">${escapeHtml(formatCny(r.costCny))}</td>
                    <td class="billing-op-cell">
                      ${srcBadge}
                      <button type="button" class="billing-mini-btn" data-price-model="${escapeHtml(r.rawModel || r.model)}" data-price-in="${presetIn}" data-price-out="${presetOut}" data-price-cache="${presetCache}">${actionLabel}</button>
                    </td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      `;
    }
  }

  renderBillingCatalogTable(billing);
}

async function loadAccountBilling() {
  try {
    const billing = await rpc(ACTIONS.BILLING_GET);
    renderAccountBillingPane(billing);
  } catch {}
}

function prefillCustomPriceEditor(modelId, inPrice = '', outPrice = '', cachePrice = '') {
  if ($('billingCatalogDetails')) $('billingCatalogDetails').open = true;
  if ($('billingCustomModel')) $('billingCustomModel').value = String(modelId || '').trim();
  if ($('billingCustomInput')) $('billingCustomInput').value = inPrice !== '' && inPrice != null ? String(inPrice) : '';
  if ($('billingCustomOutput')) $('billingCustomOutput').value = outPrice !== '' && outPrice != null ? String(outPrice) : '';
  if ($('billingCustomCache')) $('billingCustomCache').value = cachePrice !== '' && cachePrice != null ? String(cachePrice) : '';
  $('billingCustomModel')?.focus();
}

const DEFAULT_TERMINAL_SHELLS = [
  { id: 'powershell', label: 'PowerShell', desc: 'Windows PowerShell / PowerShell 7（自动启用 UTF-8 编码）', available: true },
  { id: 'cmd', label: 'Command Prompt', desc: 'Windows 命令提示符（chcp 65001 UTF-8）', available: true },
  { id: 'git_bash', label: 'Git Bash', desc: 'POSIX Bash 环境（原生 UTF-8）', available: true },
  { id: 'wsl', label: 'WSL', desc: 'Windows Subsystem for Linux（原生 Linux Bash + UTF-8）', available: true }
];

function renderTerminalShellPicker() {
  const shells = Array.isArray(state.terminalShells) && state.terminalShells.length > 0
    ? state.terminalShells
    : DEFAULT_TERMINAL_SHELLS;
  const activeId = state.generalPrefs?.terminalShell || 'powershell';
  const current = shells.find((item) => item.id === activeId) || shells[0];

  const labelEl = $('terminalShellLabel');
  if (labelEl && current) {
    labelEl.textContent = current.label;
  }

  const menuEl = $('terminalShellMenu');
  if (!menuEl) return;
  const checkSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  menuEl.innerHTML = shells
    .map((item) => {
      const selected = item.id === activeId;
      const available = item.available !== false;
      const metaHtml = !available ? '<span class="settings-shell-opt-meta">未安装</span>' : '';
      return `
        <button type="button" class="settings-shell-opt ${selected ? 'is-selected' : ''}" role="option" aria-selected="${selected ? 'true' : 'false'}" data-shell-id="${escapeHtml(item.id)}" title="${escapeHtml(item.desc || item.label)}" ${available ? '' : 'disabled'}>
          <span class="settings-shell-opt-text">
            <span>${escapeHtml(item.label)}</span>
            ${metaHtml}
          </span>
          ${selected ? `<span class="settings-shell-check" aria-hidden="true">${checkSvg}</span>` : ''}
        </button>
      `;
    })
    .join('');

  menuEl.querySelectorAll('.settings-shell-opt').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      void selectTerminalShell(btn.dataset.shellId || 'powershell');
    });
  });
}

function setTerminalShellMenuOpen(open) {
  const menuEl = $('terminalShellMenu');
  const triggerEl = $('btnTerminalShellSelect');
  if (!menuEl || !triggerEl) return;
  const next = Boolean(open);
  if (next) renderTerminalShellPicker();
  menuEl.classList.toggle('hidden', !next);
  triggerEl.setAttribute('aria-expanded', next ? 'true' : 'false');
}

async function loadTerminalShellSetting() {
  try {
    const res = await rpc(ACTIONS.TERMINAL_SHELL_GET || 'terminal.getShell');
    if (Array.isArray(res?.shells) && res.shells.length > 0) {
      state.terminalShells = res.shells;
    }
    if (res?.shell) {
      state.generalPrefs.terminalShell = res.shell;
      saveGeneralPrefs();
    }
  } catch {}
  renderTerminalShellPicker();
}

async function selectTerminalShell(shellId) {
  try {
    const res = await rpc(ACTIONS.TERMINAL_SHELL_SET || 'terminal.setShell', { shell: shellId });
    if (Array.isArray(res?.shells) && res.shells.length > 0) {
      state.terminalShells = res.shells;
    }
    const nextShell = res?.shell || shellId;
    state.generalPrefs.terminalShell = nextShell;
    saveGeneralPrefs();
    renderTerminalShellPicker();
    setTerminalShellMenuOpen(false);
    const chosen = (state.terminalShells || DEFAULT_TERMINAL_SHELLS).find((item) => item.id === nextShell);
    toast('终端 Shell 已切换', `当前默认终端：${chosen?.label || nextShell}`);
  } catch (err) {
    toast('切换终端 Shell 失败', err?.message || '请确认已连接本地服务', 'security');
  }
}

async function openSettingsModal(initialTab = 'general') {
  setSettingsTab(initialTab);
  setTerminalShellMenuOpen(false);
  void loadTerminalShellSetting();
  void loadTelemetryConfig();
  $('modalSettings').classList.remove('hidden');
  try {
    const llm = await rpc(ACTIONS.MONITOR_GET_LLM_STATS);
    if (llm?.billing) renderAccountBillingPane(llm.billing);
    renderSettingsModelsPane();
  } catch {}
}
$('btnSidebarSettings').onclick = () => openSettingsModal('general');
document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
  btn.onclick = () => setSettingsTab(btn.dataset.settingsTab);
});
document.querySelectorAll('[data-theme-pref]').forEach((btn) => {
  btn.onclick = () => {
    state.generalPrefs.theme = btn.dataset.themePref;
    saveGeneralPrefs();
    applyGeneralPrefs();
    syncGeneralSettingsControls();
  };
});

const bindGeneralSelect = (id, key, parse = (v) => v, onUpdate = null) => {
  const el = $(id);
  if (!el) return;
  el.onchange = () => {
    state.generalPrefs[key] = parse(el.value);
    saveGeneralPrefs();
    applyGeneralPrefs();
    onUpdate?.(state.generalPrefs[key]);
  };
};
bindGeneralSelect('prefFontSize', 'fontSize', (v) => Number(v) || 14);
bindGeneralSelect('prefStepDisplay', 'stepDisplay');
bindGeneralSelect('prefStepCollapseTiming', 'stepCollapseTiming');
bindGeneralSelect('prefCollapsedReplies', 'collapsedReplies');
bindGeneralSelect('prefLinkOpenMode', 'linkOpenMode');
bindGeneralSelect('prefBusySendMode', 'busySendMode');
bindGeneralSelect('prefPerfDisplay', 'perfDisplay');

if ($('prefCodeWorkView')) {
  $('prefCodeWorkView').onchange = () => {
    state.generalPrefs.codeWorkView = Boolean($('prefCodeWorkView').checked);
    saveGeneralPrefs();
    applyGeneralPrefs({ syncLayout: true });
  };
}

if ($('prefAutoReportErrors')) {
  $('prefAutoReportErrors').onchange = async () => {
    const nextVal = Boolean($('prefAutoReportErrors').checked);
    try {
      const cfg = await rpc(ACTIONS.TELEMETRY_SET_CONFIG, { autoReportErrors: nextVal });
      if (cfg) state.telemetryConfig = cfg;
      toast(
        nextVal ? '已开启内测报错自动上报' : '已关闭内测报错自动上报',
        nextVal ? '仅在出现软件异常时发送近 5 分钟脱敏日志' : '仍可随时通过输入框右侧按钮手动反馈问题'
      );
    } catch (err) {
      $('prefAutoReportErrors').checked = !nextVal;
      toast('更新上报设置失败', err?.message || '请稍后重试', 'warn');
    }
  };
}

$('btnTerminalShellSelect')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = $('btnTerminalShellSelect')?.getAttribute('aria-expanded') === 'true';
  setTerminalShellMenuOpen(!isOpen);
});
document.addEventListener('click', (e) => {
  const picker = $('terminalShellPicker');
  if (picker && !picker.contains(e.target)) {
    setTerminalShellMenuOpen(false);
  }
});

$('btnOpenKeybindings')?.addEventListener('click', () => setSettingsTab('keybindings'));
$('btnBackToGeneral')?.addEventListener('click', () => setSettingsTab('general'));
$('btnResetKeybindings')?.addEventListener('click', () => {
  state.generalPrefs.keybindings = { ...DEFAULT_KEYBINDINGS };
  saveGeneralPrefs();
  renderKeybindingsList();
  toast('已恢复默认快捷键');
});

$('btnOpenConfigFile')?.addEventListener('click', () => {
  const snapshot = {
    generalPrefs: state.generalPrefs,
    taskConcurrency: state.taskConcurrency,
    orchestration: state.orchestration,
    agentModels: state.agentModels
  };
  if ($('configJsonPreview')) {
    $('configJsonPreview').textContent = JSON.stringify(snapshot, null, 2);
  }
  setSettingsTab('config_preview');
});
$('btnCloseConfigPreview')?.addEventListener('click', () => setSettingsTab('general'));
$('btnCopyConfigJson')?.addEventListener('click', () => {
  copyTextWithToast($('configJsonPreview')?.textContent || '', '已复制配置 JSON');
});

$('btnRefreshBilling')?.addEventListener('click', () => loadAccountBilling());

$('btnJumpUnpricedModel')?.addEventListener('click', () => {
  const m = $('btnJumpUnpricedModel')?.dataset?.targetModel || '';
  prefillCustomPriceEditor(m);
});

$('btnSaveBillingParams')?.addEventListener('click', async () => {
  const monthlyBudgetCny = Number($('billingBudgetInput')?.value);
  const usdToCnyRate = Number($('billingRateInput')?.value);
  const relayMultiplier = Number($('billingMultInput')?.value);
  try {
    const billing = await rpc(ACTIONS.BILLING_UPDATE, {
      ...(Number.isFinite(monthlyBudgetCny) && monthlyBudgetCny > 0 ? { monthlyBudgetCny } : {}),
      ...(Number.isFinite(usdToCnyRate) && usdToCnyRate > 0 ? { usdToCnyRate } : {}),
      ...(Number.isFinite(relayMultiplier) && relayMultiplier > 0 ? { relayMultiplier } : {})
    });
    renderAccountBillingPane(billing);
    toast('计费参数已保存', `月度预算 ${formatCny(billing.monthlyBudgetCny)} · 汇率 ${billing.config.usdToCnyRate}`);
  } catch (err) {
    toast('保存计费参数失败', err?.message || '请稍后重试', 'warn');
  }
});

$('billingCustomForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const modelKey = String($('billingCustomModel')?.value || '').trim().toLowerCase();
  const inputPer1M = Number($('billingCustomInput')?.value);
  const outputPer1M = Number($('billingCustomOutput')?.value);
  const rawCache = $('billingCustomCache')?.value;
  const cacheHitPer1M = rawCache === '' ? Number((inputPer1M * 0.2).toFixed(4)) : Number(rawCache);
  if (!modelKey) {
    toast('请填写模型 ID 或前缀', '', 'warn');
    return;
  }
  if (!Number.isFinite(inputPer1M) || inputPer1M < 0 || !Number.isFinite(outputPer1M) || outputPer1M < 0) {
    toast('请填写有效的输入/输出单价（≥ 0）', '', 'warn');
    return;
  }
  try {
    const billing = await rpc(ACTIONS.BILLING_UPDATE, {
      customPrices: {
        [modelKey]: {
          label: modelKey,
          inputPer1M,
          outputPer1M,
          cacheHitPer1M: Number.isFinite(cacheHitPer1M) && cacheHitPer1M >= 0 ? cacheHitPer1M : 0
        }
      }
    });
    renderAccountBillingPane(billing);
    toast('模型单价已保存', `${modelKey}：¥${inputPer1M} / ¥${outputPer1M} 每 1M`);
  } catch (err) {
    toast('保存模型单价失败', err?.message || '请稍后重试', 'warn');
  }
});

$('btnResetAllPrices')?.addEventListener('click', async () => {
  try {
    const billing = await rpc(ACTIONS.BILLING_UPDATE, { resetCustomPrices: true });
    renderAccountBillingPane(billing);
    toast('已恢复全部默认参考计价');
  } catch (err) {
    toast('恢复默认计价失败', err?.message || '请稍后重试', 'warn');
  }
});

$('billingVendorFilters')?.querySelectorAll('[data-billing-vendor]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.billingVendorFilter = btn.dataset.billingVendor || 'all';
    $('billingVendorFilters')?.querySelectorAll('[data-billing-vendor]').forEach((el) => {
      el.classList.toggle('active', el === btn);
    });
    if (state.billing) renderBillingCatalogTable(state.billing);
  });
});

$('billingCatalogSearch')?.addEventListener('input', (e) => {
  state.billingSearch = e.target.value || '';
  if (state.billing) renderBillingCatalogTable(state.billing);
});

$('settingsPaneAccount')?.addEventListener('click', async (e) => {
  const editBtn = e.target.closest('[data-price-model]');
  if (editBtn) {
    prefillCustomPriceEditor(
      editBtn.dataset.priceModel,
      editBtn.dataset.priceIn,
      editBtn.dataset.priceOut,
      editBtn.dataset.priceCache
    );
    return;
  }
  const resetBtn = e.target.closest('[data-reset-model]');
  if (resetBtn) {
    const key = resetBtn.dataset.resetModel;
    if (!key) return;
    try {
      const billing = await rpc(ACTIONS.BILLING_UPDATE, { customPrices: { [key]: null } });
      renderAccountBillingPane(billing);
      toast('已还原默认单价', key);
    } catch (err) {
      toast('还原单价失败', err?.message || '请稍后重试', 'warn');
    }
  }
});
$('btnSettingsOpenPlugins')?.addEventListener('click', () => {
  $('modalSettings').classList.add('hidden');
  openSpecialTab('plugins');
});
$('settingsOrchEnableBtn')?.addEventListener('click', () => {
  state.orchestration.v = 2;
  state.orchestration.enabled = !state.orchestration.enabled;
  state.orchestration.userExplicitlyDisabled = !state.orchestration.enabled;
  saveOrchConfig();
  renderOrchControls();
  renderSettingsPresetsSummary();
});
$('btnSettingsCreateModelProvider')?.addEventListener('click', () => {
  openModelProviderCardModal(null, { reopenSettings: true });
});

$('btnSettingsAddCustomModel')?.addEventListener('click', () => {
  $('modalSettings')?.classList.add('hidden');
  openCustomCliModal(null);
});

document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => {
    const id = b.dataset.close;
    if (id === 'modalWebPreview') {
      closeWebPreviewModal();
      return;
    }
    if (id === 'modalSettings') {
      stopKeybindingCapture();
    }
    $(id)?.classList.add('hidden');
    if (id === 'modalModelProviderCard' && state.reopenSettingsAfterMpCard) {
      state.reopenSettingsAfterMpCard = false;
      $('modalSettings')?.classList.remove('hidden');
      setSettingsTab('models');
    }
  };
});

$('btnThemeToggle').onclick = () => {
  const cur = resolveEffectiveTheme(state.generalPrefs?.theme || 'dark');
  const next = cur === 'dark' ? 'light' : 'dark';
  state.generalPrefs.theme = next;
  saveGeneralPrefs();
  applyGeneralPrefs();
  if (!$('modalSettings')?.classList.contains('hidden')) syncGeneralSettingsControls();
};

const CLIENT_CLI_PRESETS = [
  {
    id: 'claude',
    name: 'Claude Code CLI',
    shortName: 'Claude',
    command: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    argsTemplate: '-p {{prompt}} --output-format stream-json --verbose',
    promptMode: 'template',
    promptFlag: '-p',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    baseUrlEnv: 'ANTHROPIC_BASE_URL',
    modelEnv: 'ANTHROPIC_MODEL',
    fallbackMode: 'coding',
    badge: 'Claude Code · CLI 编码',
    description: 'Anthropic Claude Code 本机终端代理：优先调用本机 claude CLI 执行读写编码，未安装时回退完整工具引擎。'
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    shortName: 'Gemini',
    command: 'gemini',
    npmPackage: '@google/gemini-cli',
    argsTemplate: '-p {{prompt}}',
    promptMode: 'template',
    promptFlag: '-p',
    apiKeyEnv: 'GEMINI_API_KEY',
    baseUrlEnv: 'GEMINI_API_BASE',
    modelEnv: 'GEMINI_MODEL',
    fallbackMode: 'readonly',
    badge: 'Gemini CLI · 全仓分析',
    description: 'Google Gemini CLI 本机代理：优先调用本机 gemini CLI 分析代码，未安装时回退只读全仓检索分析引擎。'
  },
  {
    id: 'qwen',
    name: 'Qwen Code CLI',
    shortName: 'Qwen',
    command: 'qwen',
    npmPackage: '@qwen-code/qwen-code',
    argsTemplate: '-p {{prompt}}',
    promptMode: 'template',
    promptFlag: '-p',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENAI_MODEL',
    fallbackMode: 'coding',
    badge: 'Qwen Code · CLI 编码',
    description: '通义千问 Qwen Code 本机 CLI 代理：优先调用本机 qwen CLI，未安装时回退通用全协议工具闭环。'
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    shortName: 'OpenCode',
    command: 'opencode',
    npmPackage: 'opencode-ai',
    argsTemplate: 'run {{prompt}}',
    promptMode: 'template',
    promptFlag: '',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENCODE_MODEL',
    fallbackMode: 'coding',
    badge: 'OpenCode · 终端代理',
    description: 'OpenCode 本机 CLI 代理：支持多模型终端编码协同，未安装时自动回退完整工具引擎。'
  },
  {
    id: 'kilo',
    name: 'Kilo Code CLI',
    shortName: 'Kilo',
    command: 'kilocode',
    npmPackage: '@kilocode/cli',
    argsTemplate: '-p {{prompt}}',
    promptMode: 'template',
    promptFlag: '-p',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENAI_MODEL',
    fallbackMode: 'coding',
    badge: 'Kilo Code · CLI',
    description: 'Kilo Code 本机 CLI 代理：支持自动代码编辑与命令执行，未安装时回退完整工具引擎。'
  },
  {
    id: 'amp',
    name: 'Sourcegraph Amp CLI',
    shortName: 'Amp',
    command: 'amp',
    npmPackage: '@sourcegraph/amp',
    argsTemplate: '-x {{prompt}}',
    promptMode: 'template',
    promptFlag: '-x',
    apiKeyEnv: 'AMP_API_KEY',
    baseUrlEnv: 'AMP_URL',
    modelEnv: 'AMP_MODEL',
    fallbackMode: 'coding',
    badge: 'Amp · CLI 代理',
    description: 'Sourcegraph Amp 终端代理：支持本机自动化编码改造，未安装时回退完整工具引擎。'
  },
  {
    id: 'cline',
    name: 'Cline CLI',
    shortName: 'Cline',
    command: 'cline',
    npmPackage: 'cline',
    argsTemplate: '-y {{prompt}}',
    promptMode: 'template',
    promptFlag: '',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    modelEnv: 'OPENAI_MODEL',
    fallbackMode: 'coding',
    badge: 'Cline · CLI',
    description: 'Cline 本机终端代理：支持自主规划与文件修改，未安装时自动回退完整工具引擎。'
  },
  {
    id: 'aider',
    name: 'Aider CLI',
    shortName: 'Aider',
    command: 'aider',
    npmPackage: '',
    argsTemplate: '--yes --message {{prompt}}',
    promptMode: 'template',
    promptFlag: '--message',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_API_BASE',
    modelEnv: 'AIDER_MODEL',
    fallbackMode: 'coding',
    badge: 'Aider · Git 补丁',
    description: 'Aider Git 结对编程 CLI：优先调用本机 aider 自动应用代码补丁，未安装时回退补丁与单测引擎。'
  }
];

const CLI_API_CHANNEL_PRESETS = {
  openai: {
    apiProtocol: 'openai_chat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    name: 'OpenAI API 代理',
    id: 'openai-agent',
    short: 'OpenAI'
  },
  anthropic: {
    apiProtocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-5',
    name: 'Claude API 代理',
    id: 'claude-api',
    short: 'ClaudeAPI'
  },
  gemini: {
    apiProtocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    name: 'Gemini API 代理',
    id: 'gemini-api',
    short: 'GeminiAPI'
  },
  ollama: {
    apiProtocol: 'openai_chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-coder:14b',
    name: 'Ollama 本地代理',
    id: 'ollama-local',
    short: 'Ollama'
  }
};

function getAllCliBindingOptions() {
  const baseChoices = getAvailableAgentChoices();
  return [
    ...baseChoices.map((ag) => ({
      id: ag.id,
      label: ag.short || ag.name || ag.id,
      isCustom: Boolean(ag.isCustom),
      isAssistant: false
    })),
    {
      id: 'assistant',
      label: '需求助手',
      isCustom: false,
      isAssistant: true
    }
  ];
}

const MODEL_PROVIDER_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiProtocol: 'openai_chat', sub: 'api.deepseek.com' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com', apiProtocol: 'openai_responses', sub: 'api.openai.com' },
  { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com', apiProtocol: 'anthropic', sub: 'api.anthropic.com' },
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiProtocol: 'gemini', sub: 'generativelanguage' },
  { id: 'zhipu-glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiProtocol: 'openai_chat', sub: 'open.bigmodel.cn' },
  { id: 'qwen-dashscope', name: '通义千问 Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiProtocol: 'openai_chat', sub: 'dashscope.aliyuncs' },
  { id: 'moonshot', name: 'Moonshot Kimi', baseUrl: 'https://api.moonshot.cn/v1', apiProtocol: 'openai_chat', sub: 'api.moonshot.cn' },
  { id: 'siliconflow', name: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', apiProtocol: 'openai_chat', sub: 'api.siliconflow.cn' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiProtocol: 'openai_chat', sub: 'openrouter.ai' },
  { id: 'ollama-local', name: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', apiProtocol: 'openai_chat', sub: '127.0.0.1:11434' }
];

function setMpCardProtocol(proto) {
  const clean = API_PROTOCOL_META[proto] ? proto : 'openai_chat';
  state.mpCardProtocol = clean;
  const meta = API_PROTOCOL_META[clean] || API_PROTOCOL_META.openai_chat;
  if ($('mpCardProtocolSelect')) {
    $('mpCardProtocolSelect').value = clean;
  }
  if ($('mpCardBaseUrl') && meta.basePlaceholder && state.mpCardMode === 'custom' && !state.mpCardEditId) {
    $('mpCardBaseUrl').placeholder = 'https://gateway.example/v1';
  }
}

function renderMpCardPresetGrid() {
  const grid = $('mpCardPresetGrid');
  if (!grid) return;
  grid.innerHTML = MODEL_PROVIDER_PRESETS.map((preset) => {
    const active = state.mpCardPresetId === preset.id;
    return `
      <button type="button" class="mp-card-preset-pill ${active ? 'active' : ''}" data-mp-preset="${escapeHtml(preset.id)}">
        <span class="mp-card-preset-name">${escapeHtml(preset.name)}</span>
        <span class="mp-card-preset-sub">${escapeHtml(preset.sub)}</span>
      </button>
    `;
  }).join('');

  grid.querySelectorAll('[data-mp-preset]').forEach((btn) => {
    btn.onclick = () => {
      const preset = MODEL_PROVIDER_PRESETS.find((p) => p.id === btn.dataset.mpPreset);
      if (!preset) return;
      state.mpCardPresetId = preset.id;
      renderMpCardPresetGrid();
      if (!state.mpCardEditId && $('mpCardProviderId')) {
        $('mpCardProviderId').value = preset.id;
      }
      if ($('mpCardName')) $('mpCardName').value = preset.name;
      if ($('mpCardBaseUrl')) $('mpCardBaseUrl').value = preset.baseUrl;
      setMpCardProtocol(preset.apiProtocol);
      $('mpCardApiKey')?.focus();
    };
  });
}

function setMpCardMode(mode = 'custom') {
  const clean = mode === 'preset' ? 'preset' : 'custom';
  state.mpCardMode = clean;
  $('mpCardModeTabs')?.querySelectorAll('[data-mp-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mpMode === clean);
  });
  $('mpCardPresetSection')?.classList.toggle('hidden', clean !== 'preset');
  const descEl = $('mpCardModeDesc');
  if (descEl) {
    descEl.textContent = clean === 'preset'
      ? '从常见第三方模型服务商中选择预设，填入 API 密钥并拉取模型即可绑定到多个 CLI 共用。'
      : '连接中转站、自部署服务或其他兼容 OpenAI / Anthropic / Gemini 协议的接口，需填写 API 地址、协议和模型。';
  }
  if (clean === 'preset') {
    renderMpCardPresetGrid();
  }
}

function getFilteredMpCardDraftModels() {
  const models = Array.isArray(state.mpCardDraftModels) ? state.mpCardDraftModels : [];
  const q = String(state.mpCardModelFilter || '').trim().toLowerCase();
  return q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
}

function getSelectedMpCardModels() {
  const models = Array.isArray(state.mpCardDraftModels) ? state.mpCardDraftModels : [];
  const selectedSet = new Set(Array.isArray(state.mpCardSelectedModels) ? state.mpCardSelectedModels : []);
  return models.filter((m) => selectedSet.has(m));
}

function openModelCardForPluginOrSettings(pluginId, { focusCurrentModel = false } = {}) {
  const pid = pluginId || getActivePluginId();
  const cfg = getClientAgentConfig(pid);
  const activeProviderId = cfg?.activeProviderId || '';
  if (activeProviderId) {
    const card = (state.modelProviders || []).find((p) => p.id === activeProviderId);
    if (card) {
      openModelProviderCardModal(card, {
        reopenSettings: false,
        focusModelSpec: focusCurrentModel ? (cfg?.model || '') : ''
      });
      return;
    }
  }
  openSettingsModal('models');
}

function formatMpCardSpecSummary(spec, modelCount = 0) {
  if (!spec || typeof spec !== 'object') {
    return modelCount > 0 ? `共 ${modelCount} 个已选 · 展开设置` : '展开设置';
  }
  const parts = [];
  const ctxLabel = formatTokenCount(spec.contextWindow);
  if (ctxLabel) parts.push(`上下文 ${ctxLabel}`);
  const supported = normalizeClientSupportedEfforts(spec.supportedReasoningEfforts);
  if (supported.length < VALID_CLIENT_REASONING_EFFORTS.length) {
    parts.push(`${supported.length} 档思考`);
  } else {
    parts.push('全思考档');
  }
  return parts.length > 0 ? parts.join(' · ') : '展开设置';
}

function setMpCardSpecsOpen(open) {
  const isOpen = Boolean(open);
  state.mpCardSpecsOpen = isOpen;
  $('mpCardSpecsBody')?.classList.toggle('hidden', !isOpen);
  $('btnMpCardToggleSpecs')?.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
}

function commitMpCardSpecEdits({ notifyClamp = false, formatInputs = false } = {}) {
  const modelId = state.mpCardSpecModel;
  if (!modelId) return;
  const activeInputs = [];
  $('mpCardSpecInputGroup')?.querySelectorAll('[data-mp-spec-input].active').forEach((btn) => {
    activeInputs.push(btn.dataset.mpSpecInput);
  });
  const activeEfforts = [];
  $('mpCardSpecEffortGroup')?.querySelectorAll('[data-mp-spec-effort].active').forEach((btn) => {
    activeEfforts.push(btn.dataset.mpSpecEffort);
  });
  const supportedReasoningEfforts = normalizeClientSupportedEfforts(activeEfforts, ['medium']);

  const ctxInput = $('mpCardSpecContextWindow');
  const outInput = $('mpCardSpecMaxOutput');
  const ctxRaw = ctxInput?.value?.trim() || '';
  const outRaw = outInput?.value?.trim() || '';
  const prev = state.mpCardDraftSpecs?.[modelId] || {};
  const reqCtx = ctxRaw ? parseClientTokenLimit(ctxRaw, 1024, 200000000) : null;
  const reqOut = outRaw ? parseClientTokenLimit(outRaw, 256, 2000000) : null;
  const ctxInvalid = Boolean(ctxRaw && reqCtx === null);
  const outInvalid = Boolean(outRaw && reqOut === null);
  ctxInput?.classList.toggle('is-invalid', ctxInvalid);
  outInput?.classList.toggle('is-invalid', outInvalid);

  const clamped = sanitizeClientModelSpec(
    {
      inputTypes: activeInputs.length > 0 ? activeInputs : ['text'],
      contextWindow: ctxInvalid ? prev.contextWindow ?? null : reqCtx,
      maxOutputTokens: outInvalid ? prev.maxOutputTokens ?? null : reqOut,
      reasoningEffort: 'follow',
      supportedReasoningEfforts,
      detectedFromApi: prev.detectedFromApi
    },
    prev,
    modelId
  );
  if (!state.mpCardDraftSpecs || typeof state.mpCardDraftSpecs !== 'object') {
    state.mpCardDraftSpecs = {};
  }
  state.mpCardDraftSpecs[modelId] = clamped;

  const ctxWasClamped = reqCtx && clamped.contextWindow && reqCtx > clamped.contextWindow;
  const outWasClamped = reqOut && clamped.maxOutputTokens && reqOut > clamped.maxOutputTokens;
  if (ctxInput && !ctxInvalid && (ctxWasClamped || (formatInputs && clamped.contextWindow))) {
    ctxInput.value = formatTokenInputDisplay(clamped.contextWindow);
  }
  if (outInput && !outInvalid && (outWasClamped || (formatInputs && clamped.maxOutputTokens))) {
    outInput.value = formatTokenInputDisplay(clamped.maxOutputTokens);
  }
  if (notifyClamp && (ctxWasClamped || outWasClamped)) {
    const msgs = [];
    if (ctxWasClamped) msgs.push(`上下文上限 ${formatTokenCount(clamped.contextWindow)}`);
    if (outWasClamped) msgs.push(`最大输出 ${formatTokenCount(clamped.maxOutputTokens)}`);
    toast('已按模型支持上限自动校准', `${modelId}: ${msgs.join(' · ')}`, 'warn');
  }
  if ($('mpCardSpecsSummary')) {
    $('mpCardSpecsSummary').textContent = formatMpCardSpecSummary(clamped, getSelectedMpCardModels().length);
  }
}

function loadMpCardSpecIntoForm(modelId) {
  state.mpCardSpecModel = modelId || '';
  if (!modelId) return;
  const spec = sanitizeClientModelSpec(state.mpCardDraftSpecs?.[modelId] || {}, {}, modelId);
  const supported = normalizeClientSupportedEfforts(spec.supportedReasoningEfforts);
  $('mpCardSpecEffortGroup')?.querySelectorAll('[data-mp-spec-effort]').forEach((btn) => {
    btn.classList.toggle('active', supported.includes(btn.dataset.mpSpecEffort));
  });
  if ($('mpCardSpecEffortRangeLabel')) {
    $('mpCardSpecEffortRangeLabel').textContent = formatEffortRangeLabel(supported);
  }
  $('mpCardSpecInputGroup')?.querySelectorAll('[data-mp-spec-input]').forEach((btn) => {
    const kind = btn.dataset.mpSpecInput;
    btn.classList.toggle('active', kind === 'text' || spec.inputTypes.includes(kind));
  });
  const ctxInput = $('mpCardSpecContextWindow');
  const outInput = $('mpCardSpecMaxOutput');
  if (ctxInput) {
    ctxInput.classList.remove('is-invalid');
    ctxInput.value = formatTokenInputDisplay(spec.contextWindow);
  }
  if (outInput) {
    outInput.classList.remove('is-invalid');
    outInput.value = formatTokenInputDisplay(spec.maxOutputTokens);
  }
  if ($('mpCardSpecsSummary')) {
    $('mpCardSpecsSummary').textContent = formatMpCardSpecSummary(spec, getSelectedMpCardModels().length);
  }
}

function renderMpCardSpecsSection({ focusModel = '' } = {}) {
  const sec = $('mpCardSpecsSection');
  const sel = $('mpCardSpecModelSelect');
  const selectedModels = getSelectedMpCardModels();
  if (!sec || !sel) return;

  if (selectedModels.length === 0) {
    sec.classList.add('hidden');
    state.mpCardSpecModel = '';
    return;
  }

  sec.classList.remove('hidden');
  sel.innerHTML = selectedModels
    .map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`)
    .join('');

  const target =
    focusModel && selectedModels.includes(focusModel)
      ? focusModel
      : state.mpCardSpecModel && selectedModels.includes(state.mpCardSpecModel)
        ? state.mpCardSpecModel
        : selectedModels[0];
  sel.value = target;
  loadMpCardSpecIntoForm(target);
}

function renderMpCardModelsList() {
  const box = $('mpCardModelsList');
  const countEl = $('mpCardModelsCount');
  const selectAllBtn = $('btnMpCardSelectAllModels');
  const unselectAllBtn = $('btnMpCardUnselectAllModels');
  const filterInput = $('mpCardModelFilter');
  const models = Array.isArray(state.mpCardDraftModels) ? state.mpCardDraftModels : [];
  const selectedSet = new Set(Array.isArray(state.mpCardSelectedModels) ? state.mpCardSelectedModels : []);
  const selectedCount = models.filter((m) => selectedSet.has(m)).length;

  if (countEl) {
    countEl.textContent = models.length === 0 ? '0' : `${selectedCount}/${models.length}`;
  }
  selectAllBtn?.classList.toggle('hidden', models.length === 0);
  unselectAllBtn?.classList.toggle('hidden', models.length === 0);
  filterInput?.classList.toggle('hidden', models.length < 6);
  if (!box) return;
  if (models.length === 0) {
    box.innerHTML = '<span class="mp-card-models-empty">模型选择器中将不显示任何模型；目录外 ID 仍可直接发送。</span>';
    renderMpCardSpecsSection();
    return;
  }

  const visibleModels = getFilteredMpCardDraftModels();
  if (visibleModels.length === 0) {
    box.innerHTML = '<span class="mp-card-models-empty">没有匹配的模型</span>';
    return;
  }

  box.innerHTML = visibleModels
    .map((m) => {
      const checked = selectedSet.has(m);
      const checkSvg = checked
        ? '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
        : '';
      const rawSpec = checked ? state.mpCardDraftSpecs?.[m] : null;
      const ctxTag = rawSpec?.contextWindow ? formatTokenCount(rawSpec.contextWindow) : '';
      const specTagHtml = ctxTag ? `<span class="mp-card-model-spec-tag">${escapeHtml(ctxTag)}</span>` : '';
      const gearHtml = checked
        ? `<button type="button" class="mp-card-model-gear" data-mp-spec-gear="${escapeHtml(m)}" title="配置 ${escapeHtml(m)} 的上下文与思考档位">⚙</button>`
        : '';
      return `<div class="mp-card-model-chip ${checked ? 'is-checked' : ''}" role="button" tabindex="0" data-mp-toggle-model="${escapeHtml(m)}" aria-pressed="${checked ? 'true' : 'false'}"><span class="mp-card-model-check" aria-hidden="true">${checkSvg}</span><span class="mp-card-model-label" title="${escapeHtml(m)}">${escapeHtml(m)}</span>${specTagHtml}${gearHtml}</div>`;
    })
    .join('');

  box.querySelectorAll('[data-mp-toggle-model]').forEach((el) => {
    const toggleFn = () => {
      const target = el.dataset.mpToggleModel;
      if (!target) return;
      commitMpCardSpecEdits();
      const curSet = new Set(state.mpCardSelectedModels || []);
      if (curSet.has(target)) curSet.delete(target);
      else curSet.add(target);
      state.mpCardSelectedModels = (state.mpCardDraftModels || []).filter((m) => curSet.has(m));
      renderMpCardModelsList();
      renderMpCardSpecsSection();
    };
    el.onclick = (e) => {
      if (e.target.closest?.('[data-mp-spec-gear]')) return;
      toggleFn();
    };
    el.onkeydown = (e) => {
      if (e.target !== el) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleFn();
      }
    };
  });

  box.querySelectorAll('[data-mp-spec-gear]').forEach((gearBtn) => {
    gearBtn.onclick = (e) => {
      e.stopPropagation();
      const target = gearBtn.dataset.mpSpecGear;
      if (!target) return;
      commitMpCardSpecEdits();
      renderMpCardSpecsSection({ focusModel: target });
      setMpCardSpecsOpen(true);
      $('mpCardSpecsSection')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };
  });

  renderMpCardSpecsSection();
}

function renderMpCardTargetCliPills() {
  const box = $('mpCardTargetCliList');
  if (!box) return;
  const clis = getAllCliBindingOptions();
  const selected = new Set(Array.isArray(state.mpCardTargetClis) ? state.mpCardTargetClis : []);
  box.innerHTML = clis
    .map((cli) => {
      const active = selected.has(cli.id);
      const iconHtml = typeof renderAgentIcon === 'function' ? renderAgentIcon(cli.id, 'xs') : '';
      return `
        <button type="button" class="mp-card-cli-pill ${active ? 'active' : ''}" data-mp-target-cli="${escapeHtml(cli.id)}">
          <span class="mp-card-cli-pill-left">
            ${iconHtml}
            <span class="mp-card-cli-pill-name">${escapeHtml(cli.label)}</span>
          </span>
          <span class="mp-card-cli-check" aria-hidden="true">${active ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ''}</span>
        </button>
      `;
    })
    .join('');
  box.querySelectorAll('[data-mp-target-cli]').forEach((btn) => {
    btn.onclick = () => {
      const pid = btn.dataset.mpTargetCli;
      if (!pid) return;
      const cur = new Set(state.mpCardTargetClis || []);
      if (cur.has(pid)) cur.delete(pid);
      else cur.add(pid);
      state.mpCardTargetClis = [...cur];
      renderMpCardTargetCliPills();
    };
  });
}

function openModelProviderCardModal(card = null, { reopenSettings = false, focusModelSpec = '' } = {}) {
  state.mpCardEditId = card?.id || null;
  state.mpCardPresetId = card?.providerType === 'preset' ? (card?.id || '') : '';
  state.mpCardDraftModels = Array.isArray(card?.discoveredModels) ? [...card.discoveredModels] : [];
  state.mpCardSelectedModels = [...state.mpCardDraftModels];
  state.mpCardModelFilter = '';
  state.mpCardDraftSpecs = card?.modelSpecs ? sanitizeClientModelSpecsMap(card.modelSpecs) : {};
  state.mpCardSpecModel = focusModelSpec || '';
  state.mpCardSpecsOpen = Boolean(focusModelSpec);
  state.mpCardTargetClis = Array.isArray(card?.targetClis) ? [...card.targetClis] : [];
  state.reopenSettingsAfterMpCard = Boolean(reopenSettings);

  if (reopenSettings) {
    $('modalSettings')?.classList.add('hidden');
  }

  if ($('mpCardProviderId')) {
    $('mpCardProviderId').value = card?.id || '';
    $('mpCardProviderId').disabled = Boolean(card);
  }
  if ($('mpCardName')) $('mpCardName').value = card?.name || '';
  if ($('mpCardBaseUrl')) $('mpCardBaseUrl').value = card?.baseUrl || '';
  if ($('mpCardApiKey')) {
    $('mpCardApiKey').type = 'password';
    $('mpCardApiKey').value = '';
  }
  $('btnToggleMpCardApiKey')?.classList.remove('is-visible');
  if ($('mpCardApiKeyHint')) {
    const hasKey = Boolean(card?.hasApiKey);
    $('mpCardApiKeyHint').textContent = hasKey ? `已保存 ${card.apiKeyPreview || '***'}` : '未配置';
    $('mpCardApiKeyHint').classList.toggle('is-saved', hasKey);
  }
  if ($('mpCardModelFilter')) $('mpCardModelFilter').value = '';
  if ($('mpCardManualModel')) $('mpCardManualModel').value = '';
  $('mpCardManualRow')?.classList.add('hidden');
  if ($('btnSaveModelProviderCard')) {
    $('btnSaveModelProviderCard').textContent = card ? '保存修改' : '创建提供商';
  }
  setFetchStatusLine(
    'mpCardFetchStatus',
    state.mpCardDraftModels.length > 0 ? `当前包含 ${state.mpCardDraftModels.length} 个可用模型` : '',
    'muted'
  );
  setMpCardMode(card?.providerType === 'preset' ? 'preset' : 'custom');
  setMpCardProtocol(card?.apiProtocol || 'openai_chat');
  renderMpCardModelsList();
  renderMpCardSpecsSection({ focusModel: focusModelSpec });
  setMpCardSpecsOpen(Boolean(focusModelSpec));
  renderMpCardTargetCliPills();
  closeAllPopovers();
  $('modalModelProviderCard')?.classList.remove('hidden');
  setTimeout(() => {
    if (focusModelSpec) {
      $('mpCardSpecsSection')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      $('mpCardSpecContextWindow')?.focus();
    } else if (card) {
      $('mpCardName')?.focus();
    } else {
      $('mpCardProviderId')?.focus();
    }
  }, 40);
}

$('btnMpCardToggleSpecs')?.addEventListener('click', () => {
  commitMpCardSpecEdits();
  setMpCardSpecsOpen(!state.mpCardSpecsOpen);
});

$('mpCardSpecModelSelect')?.addEventListener('change', (e) => {
  commitMpCardSpecEdits({ notifyClamp: true, formatInputs: true });
  loadMpCardSpecIntoForm(e.target.value);
});

['mpCardSpecContextWindow', 'mpCardSpecMaxOutput'].forEach((id) => {
  const input = $(id);
  if (!input) return;
  input.addEventListener('blur', () => {
    commitMpCardSpecEdits({ notifyClamp: true, formatInputs: true });
    renderMpCardModelsList();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitMpCardSpecEdits({ notifyClamp: true, formatInputs: true });
      renderMpCardModelsList();
    }
  });
});

$('mpCardSpecEffortGroup')?.querySelectorAll('[data-mp-spec-effort]').forEach((btn) => {
  btn.onclick = () => {
    const activeCount = $('mpCardSpecEffortGroup')?.querySelectorAll('[data-mp-spec-effort].active').length || 0;
    if (btn.classList.contains('active') && activeCount <= 1) {
      toast('至少保留 1 个支持的思考档位', '', 'warn');
      return;
    }
    btn.classList.toggle('active');
    commitMpCardSpecEdits();
    const curSpec = state.mpCardDraftSpecs?.[state.mpCardSpecModel];
    if ($('mpCardSpecEffortRangeLabel')) {
      $('mpCardSpecEffortRangeLabel').textContent = formatEffortRangeLabel(curSpec?.supportedReasoningEfforts);
    }
  };
});

$('mpCardSpecInputGroup')?.querySelectorAll('[data-mp-spec-input]').forEach((btn) => {
  btn.onclick = () => {
    if (btn.dataset.mpSpecInput === 'text') {
      btn.classList.add('active');
      return;
    }
    btn.classList.toggle('active');
    commitMpCardSpecEdits();
  };
});

$('btnMpCardApplySpecAll')?.addEventListener('click', () => {
  commitMpCardSpecEdits({ notifyClamp: true, formatInputs: true });
  const selected = getSelectedMpCardModels();
  if (selected.length === 0) return;
  const srcModel = state.mpCardSpecModel || selected[0];
  const srcSpec = sanitizeClientModelSpec(state.mpCardDraftSpecs?.[srcModel] || {}, {}, srcModel);
  if (!state.mpCardDraftSpecs || typeof state.mpCardDraftSpecs !== 'object') {
    state.mpCardDraftSpecs = {};
  }
  for (const m of selected) {
    state.mpCardDraftSpecs[m] = sanitizeClientModelSpec(
      {
        inputTypes: [...srcSpec.inputTypes],
        contextWindow: srcSpec.contextWindow,
        maxOutputTokens: srcSpec.maxOutputTokens,
        reasoningEffort: 'follow',
        supportedReasoningEfforts: [...srcSpec.supportedReasoningEfforts]
      },
      state.mpCardDraftSpecs[m] || {},
      m
    );
  }
  renderMpCardModelsList();
  toast('已应用到全部已选模型', `已将当前上下文、输出与思考档位应用到 ${selected.length} 个模型`);
});

$('mpCardModeTabs')?.querySelectorAll('[data-mp-mode]').forEach((btn) => {
  btn.onclick = () => setMpCardMode(btn.dataset.mpMode);
});

$('mpCardProtocolSelect')?.addEventListener('change', (e) => {
  setMpCardProtocol(e.target.value);
});

$('btnMpCardToggleManualAdd')?.addEventListener('click', () => {
  const row = $('mpCardManualRow');
  if (!row) return;
  const willShow = row.classList.contains('hidden');
  row.classList.toggle('hidden', !willShow);
  if (willShow) $('mpCardManualModel')?.focus();
});

$('btnToggleMpCardApiKey')?.addEventListener('click', () => {
  const input = $('mpCardApiKey');
  const btn = $('btnToggleMpCardApiKey');
  if (!input || !btn) return;
  const nextText = input.type === 'password';
  input.type = nextText ? 'text' : 'password';
  btn.classList.toggle('is-visible', nextText);
});

$('btnMpCardAddManualModel')?.addEventListener('click', () => {
  const input = $('mpCardManualModel');
  const raw = String(input?.value || '').trim();
  if (!raw) return;
  const items = raw.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return;
  const nextSet = new Set(state.mpCardDraftModels || []);
  const nextSelected = new Set(state.mpCardSelectedModels || []);
  for (const m of items) {
    nextSet.add(m);
    nextSelected.add(m);
  }
  state.mpCardDraftModels = [...nextSet].slice(0, 200);
  state.mpCardSelectedModels = state.mpCardDraftModels.filter((m) => nextSelected.has(m));
  if (input) input.value = '';
  renderMpCardModelsList();
});

$('mpCardManualModel')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('btnMpCardAddManualModel')?.click();
  }
});

$('mpCardModelFilter')?.addEventListener('input', (e) => {
  state.mpCardModelFilter = String(e.target?.value || '');
  renderMpCardModelsList();
});

$('btnMpCardSelectAllModels')?.addEventListener('click', () => {
  const visible = getFilteredMpCardDraftModels();
  const nextSelected = new Set(state.mpCardSelectedModels || []);
  for (const m of visible) nextSelected.add(m);
  state.mpCardSelectedModels = (state.mpCardDraftModels || []).filter((m) => nextSelected.has(m));
  renderMpCardModelsList();
});

$('btnMpCardUnselectAllModels')?.addEventListener('click', () => {
  const visibleSet = new Set(getFilteredMpCardDraftModels());
  state.mpCardSelectedModels = (state.mpCardSelectedModels || []).filter((m) => !visibleSet.has(m));
  renderMpCardModelsList();
});

$('btnMpCardSelectAllClis')?.addEventListener('click', () => {
  state.mpCardTargetClis = getAllCliBindingOptions().map((c) => c.id);
  renderMpCardTargetCliPills();
});

$('btnMpCardClearClis')?.addEventListener('click', () => {
  state.mpCardTargetClis = [];
  renderMpCardTargetCliPills();
});

$('btnMpCardFetchModels')?.addEventListener('click', async () => {
  const baseUrl = $('mpCardBaseUrl')?.value?.trim() || '';
  const apiKey = $('mpCardApiKey')?.value?.trim() || '';
  if (!baseUrl) {
    setFetchStatusLine('mpCardFetchStatus', '✕ 请先填写 API 地址', 'err');
    toast('请先填写 API 地址', '', 'warn');
    return;
  }
  setFetchStatusLine('mpCardFetchStatus', '正在连接接口拉取模型...', 'muted');
  try {
    const res = await rpc(
      ACTIONS.MODEL_PROVIDER_FETCH,
      {
        id: state.mpCardEditId || undefined,
        apiProtocol: state.mpCardProtocol,
        baseUrl,
        apiKey: apiKey || undefined,
        sessionId: state.activeSessionId || null
      },
      25000
    );
    const fetchedModels = Array.isArray(res.models) ? res.models : [];
    const prevSelectedCount = (state.mpCardSelectedModels || []).length;
    const merged = new Set([...(state.mpCardDraftModels || []), ...fetchedModels]);
    state.mpCardDraftModels = [...merged].slice(0, 200);
    const shouldAutoCheckAll = prevSelectedCount === 0 && fetchedModels.length <= 15;
    if (shouldAutoCheckAll) {
      state.mpCardSelectedModels = [...state.mpCardDraftModels];
    } else {
      const keepSet = new Set(state.mpCardSelectedModels || []);
      state.mpCardSelectedModels = state.mpCardDraftModels.filter((m) => keepSet.has(m));
    }
    if (res.modelSpecs && typeof res.modelSpecs === 'object') {
      state.mpCardDraftSpecs = sanitizeClientModelSpecsMap({
        ...(state.mpCardDraftSpecs || {}),
        ...res.modelSpecs
      });
    }
    if (res.normalizedBase && $('mpCardBaseUrl')) {
      $('mpCardBaseUrl').value = res.normalizedBase;
    }
    renderMpCardModelsList();
    if (prevSelectedCount === 0 && fetchedModels.length > 15) {
      setFetchStatusLine(
        'mpCardFetchStatus',
        `✓ 已获取 ${fetchedModels.length} 个模型，请勾选需要启用的模型（或点击全选）`,
        'ok'
      );
    } else {
      setFetchStatusLine(
        'mpCardFetchStatus',
        `✓ 成功拉取 ${res.count} 个模型（当前目录共 ${state.mpCardDraftModels.length} 个，已勾选 ${state.mpCardSelectedModels.length} 个）`,
        'ok'
      );
    }
    toast('拉取模型成功', `共发现 ${res.count} 个可用模型`);
  } catch (err) {
    setFetchStatusLine('mpCardFetchStatus', `✕ 拉取失败：${err?.message || '请检查地址与密钥'}`, 'err');
    toast('拉取模型失败', err?.message || '请检查地址与密钥', 'security');
  }
});

$('btnSaveModelProviderCard')?.addEventListener('click', async () => {
  commitMpCardSpecEdits({ notifyClamp: true, formatInputs: true });
  const providerIdInput = $('mpCardProviderId')?.value?.trim().toLowerCase() || '';
  if (!state.mpCardEditId && providerIdInput && !/^[a-z][a-z0-9_-]{1,40}$/.test(providerIdInput)) {
    toast('Provider ID 格式不正确', '须以小写字母开头，仅含小写字母、数字、- 或 _（2-41 位）', 'warn');
    $('mpCardProviderId')?.focus();
    return;
  }
  const name = $('mpCardName')?.value?.trim() || '';
  const baseUrl = $('mpCardBaseUrl')?.value?.trim() || '';
  const apiKey = $('mpCardApiKey')?.value?.trim() || '';
  if (!name) {
    toast('请填写显示名称', '', 'warn');
    $('mpCardName')?.focus();
    return;
  }
  if (!baseUrl) {
    toast('请填写 API 地址', '', 'warn');
    $('mpCardBaseUrl')?.focus();
    return;
  }
  const selectedSet = new Set(state.mpCardSelectedModels || []);
  const selectedModels = (state.mpCardDraftModels || []).filter((m) => selectedSet.has(m));
  const payload = {
    id: state.mpCardEditId || providerIdInput || undefined,
    mode: state.mpCardEditId ? 'edit' : 'create',
    providerType: state.mpCardMode === 'preset' ? 'preset' : 'custom',
    name,
    apiProtocol: state.mpCardProtocol,
    baseUrl,
    discoveredModels: selectedModels,
    modelSpecs: state.mpCardDraftSpecs || {},
    targetClis: state.mpCardTargetClis || []
  };
  if (apiKey) payload.apiKey = apiKey;

  try {
    const res = await rpc(ACTIONS.MODEL_PROVIDER_UPSERT, payload);
    state.modelProviders = Array.isArray(res?.providers) ? res.providers : [];
    if (res?.agentModels) {
      state.agentModels = mergeAgentModelsWithDefaults(res.agentModels);
      saveLocalAgentModels(state.agentModels);
    }
    syncActiveModelDisplay();
    renderQuickChatModelOptions();
    if (typeof renderOrchControls === 'function') renderOrchControls();
    renderSettingsModelsPane();
    $('modalModelProviderCard')?.classList.add('hidden');
    const shouldReopen = state.reopenSettingsAfterMpCard;
    state.reopenSettingsAfterMpCard = false;
    if (shouldReopen) {
      $('modalSettings')?.classList.remove('hidden');
      setSettingsTab('models');
    }
    const cliCount = (res?.provider?.targetClis || []).length;
    toast('模型提供商已保存', `${name}${cliCount > 0 ? ` · 已绑定 ${cliCount} 个 CLI` : ' · 暂未绑定 CLI'}`);
  } catch (err) {
    toast('保存提供商失败', err?.message || '请稍后重试', 'security');
  }
});

function renderSettingsModelsPane() {
  const cardsEl = $('settingsModelProvidersList');
  const cliList = getAllCliBindingOptions();
  const cliById = new Map(cliList.map((c) => [c.id, c]));

  if (cardsEl) {
    const providers = Array.isArray(state.modelProviders) ? state.modelProviders : [];
    if (providers.length === 0) {
      cardsEl.innerHTML = '<div class="settings-models-empty">暂无模型卡片。点击下方「+ 创建模型卡片」，即可添加 API 密钥并绑定到多个 CLI 共用。</div>';
    } else {
      cardsEl.innerHTML = providers
        .map((p) => {
          const looksLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(String(p?.baseUrl || '').trim());
          const isReady = Boolean(p?.baseUrl && (p?.hasApiKey || looksLocal));
          const modelCount = Array.isArray(p?.discoveredModels) ? p.discoveredModels.length : 0;
          const protoShort = API_PROTOCOL_META[p?.apiProtocol]?.short || 'Chat';
          const subText = modelCount > 0 ? `${modelCount} 个模型 · ${protoShort}` : `${protoShort} · 未添加模型`;
          const targetClis = Array.isArray(p?.targetClis) ? p.targetClis : [];
          const cliChipsHtml = targetClis.length > 0
            ? targetClis
                .map((cid) => {
                  const meta = cliById.get(cid);
                  const label = meta?.label || getAgentMeta(cid)?.short || cid;
                  const iconHtml = typeof renderAgentIcon === 'function' ? renderAgentIcon(cid, 'xs') : '';
                  return `<span class="settings-model-cli-chip">${iconHtml}<span>${escapeHtml(label)}</span></span>`;
                })
                .join('')
            : '<span class="settings-model-cli-chip is-empty">未绑定 CLI</span>';

          return `
            <div class="settings-model-row" data-mp-card-id="${escapeHtml(p.id)}">
              <div class="settings-model-card-body">
                <div class="settings-model-row-main">
                  <span class="settings-model-name">${escapeHtml(p.name || '自定义模型卡片')}</span>
                  <span class="settings-model-tag">${p.providerType === 'preset' ? '官方' : '自定义'}</span>
                  <span class="settings-model-dot ${isReady ? 'is-ready' : 'is-unconfigured'}" title="${isReady ? '已配置密钥' : '未配置密钥'}"></span>
                  <span class="settings-model-sub" title="${escapeHtml(p.baseUrl || subText)}">${escapeHtml(subText)}</span>
                </div>
                <div class="settings-model-cli-chips">${cliChipsHtml}</div>
              </div>
              <div class="settings-model-row-actions">
                <button type="button" class="settings-model-action-btn" data-mp-edit="${escapeHtml(p.id)}">编辑</button>
                <button type="button" class="settings-model-action-btn is-danger" data-mp-delete="${escapeHtml(p.id)}" data-mp-name="${escapeHtml(p.name || '')}">删除</button>
              </div>
            </div>
          `;
        })
        .join('');

      cardsEl.querySelectorAll('[data-mp-edit]').forEach((btn) => {
        btn.onclick = () => {
          const target = (state.modelProviders || []).find((p) => p.id === btn.dataset.mpEdit);
          if (target) openModelProviderCardModal(target, { reopenSettings: true });
        };
      });

      cardsEl.querySelectorAll('[data-mp-delete]').forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.mpDelete;
          const name = btn.dataset.mpName || id;
          if (!id) return;
          const confirmed = await openAppConfirmDialog({
            title: '删除模型卡片',
            message: `确认删除模型卡片「${name}」吗？\n删除后，已绑定此卡片的 CLI 将自动取消挂载并回退其他可用模型。`,
            confirmText: '确认删除',
            cancelText: '取消',
            tone: 'danger'
          });
          if (!confirmed) return;
          try {
            const res = await rpc(ACTIONS.MODEL_PROVIDER_DELETE, { id });
            state.modelProviders = Array.isArray(res?.providers) ? res.providers : [];
            if (res?.agentModels) {
              state.agentModels = mergeAgentModelsWithDefaults(res.agentModels);
              saveLocalAgentModels(state.agentModels);
            }
            syncActiveModelDisplay();
            renderQuickChatModelOptions();
            if (typeof renderOrchControls === 'function') renderOrchControls();
            renderSettingsModelsPane();
            toast('已删除模型卡片', name);
          } catch (err) {
            toast('删除模型卡片失败', err?.message || '请稍后重试', 'security');
          }
        };
      });
    }
  }
}

function syncDynamicAgentSelectors() {
  // 1. Top-right orchestration / single-agent selector
  if (typeof renderOrchControls === 'function') {
    renderOrchControls();
  }

  // 2. Settings model provider list (#settingsAgentCfgGroup)
  renderSettingsModelsPane();
}

function setCustomCliFallbackMode(mode = 'coding') {
  const clean = mode === 'readonly' || mode === 'review' ? mode : 'coding';
  if ($('customCliFallbackMode')) {
    $('customCliFallbackMode').value = clean;
  }
  $('customCliFallbackGroup')?.querySelectorAll('[data-cli-fallback]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cliFallback === clean);
  });
}

function setCustomCliAdvancedOpen(open) {
  const isOpen = Boolean(open);
  $('customCliAdvBody')?.classList.toggle('hidden', !isOpen);
  if ($('customCliAdvChevron')) $('customCliAdvChevron').textContent = isOpen ? '▾' : '▸';
  $('btnToggleCustomCliAdv')?.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
}

function updateCustomCliAdvSummary() {
  const el = $('customCliAdvSummary');
  if (!el) return;
  const tpl = ($('customCliArgsTemplate')?.value || '').trim();
  const mode = $('customCliPromptMode')?.value || 'stdin';
  const keyEnv = ($('customCliApiKeyEnv')?.value || '').trim();
  const parts = [];
  if (tpl) parts.push(tpl.length > 26 ? `${tpl.slice(0, 26)}…` : tpl);
  else parts.push(`prompt:${mode}`);
  if (keyEnv) parts.push(keyEnv);
  el.textContent = parts.join(' · ');
}

function getSelectedPresetNpmPackage() {
  const directPkg = ($('customCliNpmPackage')?.value || '').trim();
  if (directPkg) return directPkg;
  const pid = (state.customCliSelectedPreset || $('customCliId')?.value || '').trim().toLowerCase();
  const list = [...(Array.isArray(state.cliPresets) ? state.cliPresets : []), ...CLIENT_CLI_PRESETS];
  const match = list.find((p) => (p.id || p.presetId) === pid);
  return String(match?.npmPackage || '').trim();
}

function updateQuickNpmPresetButton(cliAvailable = null) {
  const btn = $('btnQuickNpmInstallPreset');
  if (!btn) return;
  const pkg = getSelectedPresetNpmPackage();
  const shouldShow =
    state.customCliChannel !== 'api' &&
    Boolean(pkg) &&
    cliAvailable !== true;
  btn.classList.toggle('hidden', !shouldShow);
  if (shouldShow) {
    btn.title = `一键安装 npm 包: ${pkg}`;
  }
}

function isApiPresetDefaultName(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return false;
  return Object.values(CLI_API_CHANNEL_PRESETS).some((p) => p.name === clean);
}

function setCustomCliChannel(channel = 'preset') {
  const prevChannel = state.customCliChannel || 'preset';
  const valid = new Set(['preset', 'npm', 'api', 'import']);
  const clean = valid.has(channel) ? channel : 'preset';
  state.customCliChannel = clean;
  if (!state.customCliEditId && prevChannel === 'api' && clean !== 'api') {
    const nameEl = $('customCliName');
    const idEl = $('customCliId');
    const shortEl = $('customCliShort');
    if (nameEl && (nameEl.dataset.autoFilled === '1' || isApiPresetDefaultName(nameEl.value))) {
      nameEl.value = '';
      nameEl.dataset.autoFilled = '';
    }
    if (idEl && idEl.dataset.autoFilled === '1') {
      idEl.value = '';
      idEl.dataset.autoFilled = '';
      state.customCliIdTouched = false;
    }
    if (shortEl && !shortEl.dataset.userEdited && shortEl.dataset.autoFilled === '1') {
      shortEl.value = '';
      shortEl.dataset.autoFilled = '';
    }
  }
  $('customCliChannelTabs')?.querySelectorAll('[data-cli-channel]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cliChannel === clean);
  });
  $('cliChannelPreset')?.classList.toggle('hidden', clean !== 'preset');
  $('cliChannelNpm')?.classList.toggle('hidden', clean !== 'npm');
  $('cliChannelApi')?.classList.toggle('hidden', clean !== 'api');
  $('cliChannelImport')?.classList.toggle('hidden', clean !== 'import');

  const isApi = clean === 'api';
  $('customCliCommandField')?.classList.toggle('hidden', isApi);
  $('customCliAdvSection')?.classList.toggle('hidden', isApi);

  const saveBtn = $('btnSaveCustomCliPlugin');
  if (saveBtn) {
    saveBtn.textContent = state.customCliEditId
      ? '保存并热重载'
      : clean === 'npm'
        ? '安装并接入'
        : clean === 'api'
          ? '创建 API 代理'
          : '创建并启动';
  }
  updateQuickNpmPresetButton();
}

function applyCliApiPreset(key = 'openai') {
  const preset = CLI_API_CHANNEL_PRESETS[key] || CLI_API_CHANNEL_PRESETS.openai;
  $('customCliApiChips')?.querySelectorAll('[data-api-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.apiPreset === key);
  });
  if ($('customCliApiProtocol')) $('customCliApiProtocol').value = preset.apiProtocol;
  if ($('customCliApiBaseUrl')) $('customCliApiBaseUrl').value = preset.baseUrl;
  if ($('customCliApiModel')) $('customCliApiModel').value = preset.model;
  if (!state.customCliEditId) {
    const nameEl = $('customCliName');
    const idEl = $('customCliId');
    const shortEl = $('customCliShort');
    if (nameEl && (!nameEl.value.trim() || nameEl.dataset.autoFilled === '1' || isApiPresetDefaultName(nameEl.value))) {
      nameEl.value = preset.name;
      nameEl.dataset.autoFilled = '1';
    }
    if (idEl && (!idEl.value.trim() || idEl.dataset.autoFilled === '1')) {
      idEl.value = preset.id;
      idEl.dataset.autoFilled = '1';
    }
    if (shortEl && !shortEl.dataset.userEdited && (!shortEl.value.trim() || shortEl.dataset.autoFilled === '1')) {
      shortEl.value = preset.short;
      shortEl.dataset.autoFilled = '1';
    }
  }
}

function parseCliImportSnippet(rawText = '') {
  const raw = String(rawText || '').trim();
  if (!raw) {
    setFetchStatusLine('customCliImportStatus', '⚠ 请先粘贴终端命令或 JSON 配置', 'warn');
    return false;
  }
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw);
      const cli = obj.cliConfig && typeof obj.cliConfig === 'object' ? obj.cliConfig : obj;
      const pid = String(obj.id || obj.pluginId || '').trim().toLowerCase();
      if (pid && !state.customCliEditId && $('customCliId')) {
        $('customCliId').value = pid;
        state.customCliIdTouched = true;
      }
      if ($('customCliName')) $('customCliName').value = obj.name || (pid ? `${pid.toUpperCase()} CLI` : '');
      if ($('customCliShort')) $('customCliShort').value = obj.shortName || '';
      if ($('customCliBadge')) $('customCliBadge').value = obj.badge || '';
      if ($('customCliDesc')) $('customCliDesc').value = obj.description || '';
      if ($('customCliCommand')) $('customCliCommand').value = cli.command || '';
      if ($('customCliArgsTemplate')) $('customCliArgsTemplate').value = cli.argsTemplate || '';
      if ($('customCliPromptMode') && cli.promptMode) $('customCliPromptMode').value = cli.promptMode;
      if ($('customCliPromptFlag')) $('customCliPromptFlag').value = cli.promptFlag || '';
      if ($('customCliApiKeyEnv')) $('customCliApiKeyEnv').value = cli.apiKeyEnv || 'OPENAI_API_KEY';
      if ($('customCliBaseUrlEnv')) $('customCliBaseUrlEnv').value = cli.baseUrlEnv || 'OPENAI_BASE_URL';
      if ($('customCliModelEnv')) $('customCliModelEnv').value = cli.modelEnv || 'OPENAI_MODEL';
      if ($('customCliNpmPackage')) $('customCliNpmPackage').value = cli.npmPackage || obj.npmPackage || '';
      setCustomCliFallbackMode(cli.fallbackMode || obj.fallbackMode || 'coding');
      updateCustomCliAdvSummary();
      if (cli.mode === 'api_only') {
        setCustomCliChannel('api');
        setFetchStatusLine('customCliImportStatus', '✓ 已解析 JSON（纯 API 代理模式）', 'ok');
      } else {
        setFetchStatusLine('customCliImportStatus', '✓ 已解析 JSON 配置并填充表单', 'ok');
        probeCustomCliCommand();
      }
      return true;
    } catch (err) {
      setFetchStatusLine('customCliImportStatus', `✕ JSON 解析失败：${err?.message || ''}`, 'err');
      return false;
    }
  }

  // Parse terminal command line (respect quoted tokens)
  const tokens = [];
  const re = /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  if (tokens.length === 0) {
    setFetchStatusLine('customCliImportStatus', '⚠ 未识别到有效的命令参数', 'warn');
    return false;
  }

  let cmdToken = tokens[0];
  let argTokens = tokens.slice(1);
  let detectedNpmPkg = '';
  if (/^npx(?:\.cmd)?$/i.test(cmdToken) && argTokens.length > 0) {
    const rest = argTokens.filter((t) => t !== '-y' && t !== '--yes');
    if (rest.length > 0) {
      detectedNpmPkg = rest[0];
      cmdToken = detectedNpmPkg.split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '') || detectedNpmPkg;
      argTokens = rest.slice(1);
    }
  }

  const baseName = cmdToken.split(/[/\\]/).pop().replace(/\.(?:cmd|exe|bat|ps1)$/i, '');
  const cleanSlug = baseName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  if (!state.customCliEditId && $('customCliId') && cleanSlug.length >= 2) {
    $('customCliId').value = cleanSlug;
    state.customCliIdTouched = false;
  }
  if ($('customCliName')) {
    const nameEl = $('customCliName');
    if (!nameEl.value.trim() || nameEl.dataset.autoFilled === '1' || isApiPresetDefaultName(nameEl.value)) {
      nameEl.value = `${baseName} CLI`;
      nameEl.dataset.autoFilled = '1';
    }
  }
  if ($('customCliShort') && !$('customCliShort').dataset.userEdited) {
    $('customCliShort').value = baseName.slice(0, 14);
    $('customCliShort').dataset.autoFilled = '1';
  }
  if ($('customCliCommand')) $('customCliCommand').value = cmdToken;
  if (detectedNpmPkg && $('customCliNpmPackage')) $('customCliNpmPackage').value = detectedNpmPkg;

  let promptFlag = '';
  for (let i = 0; i < argTokens.length; i += 1) {
    if (argTokens[i].includes('{{prompt}}') && i > 0 && argTokens[i - 1].startsWith('-')) {
      promptFlag = argTokens[i - 1];
      break;
    }
  }
  const argsTpl = argTokens
    .map((t) => (/[\s]/.test(t) && !(t.startsWith('"') && t.endsWith('"')) ? `"${t}"` : t))
    .join(' ');
  if ($('customCliArgsTemplate')) $('customCliArgsTemplate').value = argsTpl;
  if ($('customCliPromptFlag')) $('customCliPromptFlag').value = promptFlag;
  if ($('customCliPromptMode')) {
    $('customCliPromptMode').value = argsTpl.includes('{{prompt}}') ? 'template' : promptFlag ? 'flag' : 'stdin';
  }
  updateCustomCliAdvSummary();
  setFetchStatusLine(
    'customCliImportStatus',
    `✓ 已解析命令「${cmdToken}」${detectedNpmPkg ? `（同时识别 npm 包 ${detectedNpmPkg}）` : ''}`,
    'ok'
  );
  probeCustomCliCommand();
  return true;
}

async function probeCustomCliCommand() {
  const pid = ($('customCliId')?.value || '').trim().toLowerCase() || 'custom';
  const cmd = ($('customCliCommand')?.value || '').trim();
  if (!cmd) {
    setFetchStatusLine('customCliTestStatus', '⚠ 请先输入 CLI 命令名或可执行路径', 'warn');
    updateQuickNpmPresetButton(false);
    return;
  }
  const probeSeq = (state.customCliProbeSeq = (state.customCliProbeSeq || 0) + 1);
  setFetchStatusLine('customCliTestStatus', `正在探测 ${cmd} ...`, 'muted');
  try {
    const info = await rpc(ACTIONS.AGENT_CLI_CHECK, { pluginId: pid, cliPath: cmd, cliConfig: { command: cmd } }, 8000);
    if (probeSeq !== state.customCliProbeSeq) return;
    if (info?.available) {
      setFetchStatusLine('customCliTestStatus', `✓ 已检测到本机 CLI：${info.version} (${info.resolvedPath})`, 'ok');
      updateQuickNpmPresetButton(true);
    } else {
      setFetchStatusLine('customCliTestStatus', `⚠ 未检测到 ${cmd}（保存后将自动启用内置工具引擎兜底）`, 'warn');
      updateQuickNpmPresetButton(false);
    }
  } catch (err) {
    if (probeSeq !== state.customCliProbeSeq) return;
    setFetchStatusLine('customCliTestStatus', `✕ 探测失败：${err?.message || ''}`, 'err');
    updateQuickNpmPresetButton(false);
  }
}

function renderCustomCliPresetChips() {
  const bar = $('customCliPresetBar');
  if (!bar) return;
  const serverPresets = Array.isArray(state.cliPresets) && state.cliPresets.length ? state.cliPresets : CLIENT_CLI_PRESETS;
  bar.innerHTML = '';

  const makeCard = ({ id, badgeText, title, subCmd, detected, active, tooltip, onClick }) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `cli-preset-card ${active ? 'active' : ''}`;
    card.title = tooltip;
    card.innerHTML = `
      <span class="cli-preset-badge">${escapeHtml(badgeText)}</span>
      <span class="cli-preset-meta">
        <span class="cli-preset-title-row">
          <strong>${escapeHtml(title)}</strong>
          ${detected ? '<span class="cli-preset-ok">已安装</span>' : ''}
        </span>
        <span class="cli-preset-cmd mono">${escapeHtml(subCmd)}</span>
      </span>`;
    card.onclick = onClick;
    return card;
  };

  for (const preset of serverPresets) {
    const pid = preset.id || preset.presetId || '';
    const detected = Boolean(preset.probe?.available);
    const shortTitle = preset.shortName || preset.name || pid;
    const badgeText = String(shortTitle || pid).slice(0, 2).toUpperCase();
    bar.appendChild(
      makeCard({
        id: pid,
        badgeText,
        title: shortTitle,
        subCmd: preset.command || pid,
        detected,
        active: state.customCliSelectedPreset === pid,
        tooltip: detected ? `本机已检测到 ${preset.command} (${preset.probe?.version || ''})` : `一键填充 ${preset.name || shortTitle}`,
        onClick: () => applyCustomCliPresetToForm(preset)
      })
    );
  }

  bar.appendChild(
    makeCard({
      id: '__custom__',
      badgeText: '＋',
      title: '自定义',
      subCmd: '任意 CLI / 脚本',
      detected: false,
      active: state.customCliSelectedPreset === '__custom__',
      tooltip: '从空白模板接入任意 CLI 或本地脚本',
      onClick: () => applyBlankCustomCliToForm()
    })
  );
}

function applyBlankCustomCliToForm() {
  state.customCliSelectedPreset = '__custom__';
  if (!state.customCliEditId) {
    state.customCliIdTouched = false;
    if ($('customCliId')) $('customCliId').value = '';
  }
  if ($('customCliShort')) $('customCliShort').value = '';
  if ($('customCliName')) $('customCliName').value = '';
  if ($('customCliBadge')) $('customCliBadge').value = '';
  if ($('customCliCommand')) $('customCliCommand').value = '';
  if ($('customCliArgsTemplate')) $('customCliArgsTemplate').value = '';
  if ($('customCliPromptMode')) $('customCliPromptMode').value = 'stdin';
  if ($('customCliPromptFlag')) $('customCliPromptFlag').value = '';
  setCustomCliFallbackMode('coding');
  if ($('customCliApiKeyEnv')) $('customCliApiKeyEnv').value = 'OPENAI_API_KEY';
  if ($('customCliBaseUrlEnv')) $('customCliBaseUrlEnv').value = 'OPENAI_BASE_URL';
  if ($('customCliModelEnv')) $('customCliModelEnv').value = 'OPENAI_MODEL';
  if ($('customCliDesc')) $('customCliDesc').value = '';
  updateCustomCliAdvSummary();
  renderCustomCliPresetChips();
  setFetchStatusLine('customCliTestStatus', '请输入显示名称、插件 ID 与本机命令', 'muted');
  $('customCliName')?.focus();
}

function applyCustomCliPresetToForm(preset) {
  if (!preset) return;
  const pid = preset.id || preset.presetId || '';
  state.customCliSelectedPreset = pid;
  if (!state.customCliEditId && $('customCliId')) {
    $('customCliId').value = pid;
    state.customCliIdTouched = false;
  }
  if ($('customCliShort')) $('customCliShort').value = preset.shortName || '';
  if ($('customCliName')) $('customCliName').value = preset.name || '';
  if ($('customCliBadge')) $('customCliBadge').value = preset.badge || '';
  if ($('customCliCommand')) $('customCliCommand').value = preset.command || '';
  if ($('customCliNpmPackage')) $('customCliNpmPackage').value = preset.npmPackage || '';
  if ($('customCliNpmBin')) $('customCliNpmBin').value = preset.command || '';
  if ($('customCliArgsTemplate')) $('customCliArgsTemplate').value = preset.argsTemplate || '';
  if ($('customCliPromptMode')) $('customCliPromptMode').value = preset.promptMode || 'template';
  if ($('customCliPromptFlag')) $('customCliPromptFlag').value = preset.promptFlag || '';
  setCustomCliFallbackMode(preset.fallbackMode || 'coding');
  if ($('customCliApiKeyEnv')) $('customCliApiKeyEnv').value = preset.apiKeyEnv || 'OPENAI_API_KEY';
  if ($('customCliBaseUrlEnv')) $('customCliBaseUrlEnv').value = preset.baseUrlEnv || 'OPENAI_BASE_URL';
  if ($('customCliModelEnv')) $('customCliModelEnv').value = preset.modelEnv || 'OPENAI_MODEL';
  if ($('customCliDesc')) $('customCliDesc').value = preset.description || '';
  updateCustomCliAdvSummary();
  renderCustomCliPresetChips();
  probeCustomCliCommand();
}

function openCustomCliModal(editItem = null) {
  const isEdit = Boolean(editItem?.id);
  state.customCliEditId = isEdit ? editItem.id : null;
  state.customCliSelectedPreset = isEdit ? editItem.id : null;
  state.customCliIdTouched = isEdit;
  state.customCliModalInstallingPid = null;
  const cliCfg = editItem?.cliConfig || {};
  $('customCliModalTitle').textContent = isEdit
    ? `编辑 Agent / CLI · ${editItem.shortName || editItem.name || editItem.id}`
    : '添加 Agent / CLI 插件';
  if ($('customCliModalSub')) {
    $('customCliModalSub').textContent = isEdit
      ? `修改 ${editItem.id} 的执行方式、命令参数或 API 代理配置`
      : '支持预设模板、npm 包一键安装、纯 API 代理及命令行/JSON 导入';
  }
  $('customCliId').value = isEdit ? editItem.id : '';
  $('customCliId').disabled = isEdit;
  if ($('customCliId')) $('customCliId').dataset.autoFilled = '';
  $('customCliShort').value = editItem?.shortName || '';
  if ($('customCliShort')) {
    $('customCliShort').dataset.userEdited = isEdit && editItem?.shortName ? '1' : '';
    $('customCliShort').dataset.autoFilled = '';
  }
  $('customCliName').value = editItem?.name || '';
  if ($('customCliName')) $('customCliName').dataset.autoFilled = '';
  $('customCliBadge').value = editItem?.badge || '';
  $('customCliCommand').value = cliCfg.command === 'api-engine' ? '' : (cliCfg.command || '');
  if ($('customCliNpmPackage')) $('customCliNpmPackage').value = cliCfg.npmPackage || '';
  if ($('customCliNpmBin')) $('customCliNpmBin').value = cliCfg.command && cliCfg.command !== 'api-engine' ? cliCfg.command : '';
  $('customCliNpmProgress')?.classList.add('hidden');
  if ($('customCliImportInput')) $('customCliImportInput').value = '';
  setFetchStatusLine('customCliImportStatus', '', 'muted');
  $('customCliArgsTemplate').value = cliCfg.argsTemplate || '';
  $('customCliPromptMode').value = cliCfg.promptMode || 'template';
  $('customCliPromptFlag').value = cliCfg.promptFlag || '';
  setCustomCliFallbackMode(cliCfg.fallbackMode || 'coding');
  $('customCliApiKeyEnv').value = cliCfg.apiKeyEnv || 'OPENAI_API_KEY';
  $('customCliBaseUrlEnv').value = cliCfg.baseUrlEnv || 'OPENAI_BASE_URL';
  $('customCliModelEnv').value = cliCfg.modelEnv || 'OPENAI_MODEL';
  $('customCliDesc').value = editItem?.description || '';

  const editModelCfg = isEdit ? getClientAgentConfig(editItem.id) : null;
  if ($('customCliApiProtocol')) $('customCliApiProtocol').value = editModelCfg?.apiProtocol || 'openai_chat';
  if ($('customCliApiBaseUrl')) $('customCliApiBaseUrl').value = editModelCfg?.thirdPartyBaseUrl || editModelCfg?.baseUrl || '';
  if ($('customCliApiModel')) $('customCliApiModel').value = editModelCfg?.model || '';
  if ($('customCliApiKey')) $('customCliApiKey').value = '';

  const initialChannel = isEdit
    ? cliCfg.mode === 'api_only'
      ? 'api'
      : cliCfg.npmPackage
        ? 'npm'
        : 'preset'
    : 'preset';
  setCustomCliChannel(initialChannel);
  if (initialChannel === 'api' && !isEdit) {
    applyCliApiPreset('openai');
  }

  setCustomCliAdvancedOpen(false);
  updateCustomCliAdvSummary();
  setFetchStatusLine('customCliTestStatus', '', 'muted');
  renderCustomCliPresetChips();
  $('modalCustomCliPlugin').classList.remove('hidden');

  if (!isEdit && (!Array.isArray(state.cliPresets) || state.cliPresets.length === 0)) {
    rpc(ACTIONS.AGENT_CLI_SCAN_ALL, {}, 10000)
      .then((res) => {
        if (res?.plugins) state.cliProbeCache = res.plugins;
        if (Array.isArray(res?.presets)) {
          state.cliPresets = res.presets;
          if (!$('modalCustomCliPlugin')?.classList.contains('hidden')) {
            renderCustomCliPresetChips();
          }
        }
      })
      .catch(() => {});
  }

  setTimeout(() => (isEdit ? (initialChannel === 'api' ? $('customCliApiBaseUrl') : $('customCliCommand')) : $('customCliName'))?.focus(), 20);
}

$('btnRefreshTree').onclick = loadFileTree;
$('btnRefreshPlugins')?.addEventListener('click', loadPlugins);
$('btnRefreshAllPlugins')?.addEventListener('click', async () => {
  await Promise.allSettled([loadAppPlugins(), loadPlugins()]);
  toast('插件列表已刷新', '');
});
$('pluginsZoneTabs')?.querySelectorAll('[data-plugin-zone]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.pluginZoneFilter = btn.dataset.pluginZone || 'all';
    applyPluginZoneVisibility();
  });
});
$('pluginSearchInput')?.addEventListener('input', (e) => {
  state.pluginSearchQuery = e.target.value || '';
  renderAppPluginsSection();
  renderCliPluginsSection();
});
document.querySelectorAll('[data-toggle-plugin-section]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const sec = btn.dataset.togglePluginSection;
    if (!sec) return;
    if (!state.collapsedPluginSections) {
      state.collapsedPluginSections = { cli: false, app: null };
    }
    if (sec === 'app') {
      const appSec = $('appPluginsSection');
      const curCollapsed = appSec?.classList.contains('is-collapsed') ?? true;
      state.collapsedPluginSections.app = !curCollapsed;
    } else {
      state.collapsedPluginSections[sec] = state.collapsedPluginSections[sec] !== true;
    }
    syncPluginSectionCollapse();
  });
});
$('cview-plugins')?.addEventListener(
  'toggle',
  (e) => {
    const det = e.target;
    if (!det?.matches?.('details.plugin-more-menu') || !det.open) return;
    document.querySelectorAll('details.plugin-more-menu[open]').forEach((other) => {
      if (other !== det) other.open = false;
    });
  },
  true
);
document.addEventListener('click', (e) => {
  document.querySelectorAll('details.plugin-more-menu[open]').forEach((det) => {
    if (!det.contains(e.target)) det.open = false;
  });
});
applyPluginZoneVisibility();

$('btnAddCustomCliPlugin')?.addEventListener('click', () => openCustomCliModal(null));
$('btnToggleCustomCliAdv')?.addEventListener('click', () => {
  const isHidden = $('customCliAdvBody')?.classList.contains('hidden');
  setCustomCliAdvancedOpen(isHidden);
});
$('customCliFallbackGroup')?.querySelectorAll('[data-cli-fallback]').forEach((btn) => {
  btn.addEventListener('click', () => setCustomCliFallbackMode(btn.dataset.cliFallback));
});
$('customCliId')?.addEventListener('input', () => {
  $('customCliId').dataset.autoFilled = '';
  state.customCliIdTouched = Boolean($('customCliId').value.trim());
});
$('customCliName')?.addEventListener('input', () => {
  $('customCliName').dataset.autoFilled = '';
  if (state.customCliEditId) return;
  const nameVal = $('customCliName').value.trim();
  if (!state.customCliIdTouched && $('customCliId')) {
    const slug = nameVal
      .toLowerCase()
      .replace(/\bcli\b/g, '')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24);
    if (slug.length >= 2) $('customCliId').value = slug;
  }
  if ($('customCliShort') && !$('customCliShort').dataset.userEdited) {
    $('customCliShort').value = nameVal.replace(/\s+cli$/i, '').slice(0, 14);
  }
});
$('customCliShort')?.addEventListener('input', (e) => {
  e.target.dataset.userEdited = e.target.value.trim() ? '1' : '';
});
['customCliArgsTemplate', 'customCliPromptMode', 'customCliApiKeyEnv'].forEach((id) => {
  $(id)?.addEventListener('input', updateCustomCliAdvSummary);
  $(id)?.addEventListener('change', updateCustomCliAdvSummary);
});

$('btnScanAllClis')?.addEventListener('click', async () => {
  const btn = $('btnScanAllClis');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '检测中...';
  try {
    const res = await rpc(ACTIONS.AGENT_CLI_SCAN_ALL, { checkUpdates: true }, 18000);
    state.cliProbeCache = res?.plugins || {};
    if (Array.isArray(res?.presets)) state.cliPresets = res.presets;
    state.cliUpdateScanned = true;
    await loadPlugins();
    const entries = Object.values(state.cliProbeCache);
    const okCnt = entries.filter((x) => x?.available).length;
    const updCnt = entries.filter((x) => x?.updateAvailable).length;
    const presetOk = (state.cliPresets || []).filter((p) => p?.probe?.available).map((p) => p.shortName || p.id);
    const presetNote = presetOk.length ? ` · 预设可用: ${presetOk.join(', ')}` : '';
    const updNote = updCnt > 0 ? ` · ${updCnt} 个有新版本` : '';
    toast('本机 CLI 检测完成', `已注册插件可用 ${okCnt}/${entries.length}${updNote}${presetNote}`);
  } catch (err) {
    toast('检测本机 CLI 失败', err?.message || '请稍后重试', 'security');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

$('customCliChannelTabs')?.querySelectorAll('[data-cli-channel]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const ch = btn.dataset.cliChannel || 'preset';
    setCustomCliChannel(ch);
    if (ch === 'api' && !($('customCliApiBaseUrl')?.value || '').trim()) {
      applyCliApiPreset('openai');
    }
  });
});

$('customCliNpmChips')?.querySelectorAll('[data-npm-pkg]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const pkg = btn.dataset.npmPkg || '';
    const bin = btn.dataset.npmBin || '';
    const pid = btn.dataset.npmId || '';
    const name = btn.dataset.npmName || '';
    const shortName = btn.dataset.npmShort || '';
    if ($('customCliNpmPackage')) $('customCliNpmPackage').value = pkg;
    if ($('customCliNpmBin')) $('customCliNpmBin').value = bin;
    if ($('customCliCommand')) $('customCliCommand').value = bin;
    if (!state.customCliEditId && pid && $('customCliId')) {
      $('customCliId').value = pid;
      state.customCliIdTouched = false;
    }
    if (name && $('customCliName')) $('customCliName').value = name;
    if (shortName && $('customCliShort')) $('customCliShort').value = shortName;
    const preset = CLIENT_CLI_PRESETS.find((p) => p.id === pid);
    if (preset) {
      if ($('customCliArgsTemplate')) $('customCliArgsTemplate').value = preset.argsTemplate || '';
      if ($('customCliPromptMode')) $('customCliPromptMode').value = preset.promptMode || 'template';
      if ($('customCliPromptFlag')) $('customCliPromptFlag').value = preset.promptFlag || '';
      if ($('customCliApiKeyEnv')) $('customCliApiKeyEnv').value = preset.apiKeyEnv || 'OPENAI_API_KEY';
      if ($('customCliBaseUrlEnv')) $('customCliBaseUrlEnv').value = preset.baseUrlEnv || 'OPENAI_BASE_URL';
      if ($('customCliModelEnv')) $('customCliModelEnv').value = preset.modelEnv || 'OPENAI_MODEL';
      setCustomCliFallbackMode(preset.fallbackMode || 'coding');
      updateCustomCliAdvSummary();
    }
  });
});

$('customCliNpmPackage')?.addEventListener('input', (e) => {
  const pkg = (e.target.value || '').trim();
  const inferred = pkg.split('/').pop()?.replace(/[^a-zA-Z0-9._-]/g, '') || '';
  if (inferred && !state.customCliIdTouched && $('customCliId')) {
    const slug = inferred.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
    if (slug.length >= 2) $('customCliId').value = slug;
  }
  if (inferred && $('customCliName') && !$('customCliName').value.trim()) {
    $('customCliName').value = `${inferred} CLI`;
  }
  if (inferred && $('customCliNpmBin') && !$('customCliNpmBin').value.trim()) {
    $('customCliNpmBin').placeholder = `留空默认 ${inferred}`;
  }
});

$('customCliApiChips')?.querySelectorAll('[data-api-preset]').forEach((btn) => {
  btn.addEventListener('click', () => applyCliApiPreset(btn.dataset.apiPreset || 'openai'));
});

$('btnParseCliImport')?.addEventListener('click', () => {
  parseCliImportSnippet($('customCliImportInput')?.value || '');
});

$('btnBrowseCliDir')?.addEventListener('click', () => {
  openFolderBrowserModal({
    initialDir: state.workspaceRoot || null,
    title: '选择本地 CLI / 脚本所在目录',
    onSelect: (chosenDir) => {
      const cmdCur = ($('customCliCommand')?.value || '').trim();
      if ($('customCliCommand') && (!cmdCur || !/[\\/]/.test(cmdCur))) {
        $('customCliCommand').value = chosenDir;
      }
      setFetchStatusLine('customCliImportStatus', `✓ 已选择目录：${chosenDir}（请补全可执行文件名或直接探测）`, 'ok');
    }
  });
});

$('btnQuickNpmInstallPreset')?.addEventListener('click', async () => {
  const pid = (state.customCliEditId || $('customCliId')?.value || '').trim().toLowerCase();
  const npmPackage = getSelectedPresetNpmPackage();
  const binName = ($('customCliCommand')?.value || $('customCliNpmBin')?.value || '').trim();
  const displayName = ($('customCliName')?.value || pid).trim();
  if (!pid || !npmPackage) {
    toast('缺少插件 ID 或 npm 包名', '', 'warn');
    return;
  }
  const btn = $('btnQuickNpmInstallPreset');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '安装中...';
  state.customCliModalInstallingPid = pid;
  setFetchStatusLine('customCliTestStatus', `正在从 npm 安装 ${npmPackage} ...`, 'muted');
  try {
    const res = await rpc(
      ACTIONS.AGENT_CLI_INSTALL || 'agent.cli.install',
      { pluginId: pid, npmPackage, binName, displayName },
      240000
    );
    if (res?.resolvedPath && $('customCliCommand')) {
      $('customCliCommand').value = res.resolvedPath;
    }
    if (res?.probe) {
      state.cliProbeCache = { ...(state.cliProbeCache || {}), [pid]: res.probe };
    }
    setFetchStatusLine('customCliTestStatus', `✓ 已完成 npm 安装：v${res?.version || '-'} (${res?.resolvedPath || binName})`, 'ok');
    updateQuickNpmPresetButton(true);
    toast(`${displayName} 安装成功`, `v${res?.version || '-'}`);
  } catch (err) {
    setFetchStatusLine('customCliTestStatus', `✕ npm 安装失败：${err?.message || ''}`, 'err');
    toast('npm 安装失败', err?.message || '请检查包名或网络镜像源', 'security');
  } finally {
    state.customCliModalInstallingPid = null;
    btn.disabled = false;
    btn.textContent = orig;
  }
});

$('btnTestCustomCliCmd')?.addEventListener('click', probeCustomCliCommand);

$('btnSaveCustomCliPlugin')?.addEventListener('click', async () => {
  const isEdit = Boolean(state.customCliEditId);
  const channel = state.customCliChannel || 'preset';
  const id = (isEdit ? state.customCliEditId : $('customCliId').value).trim().toLowerCase();
  const fallbackMode = $('customCliFallbackMode').value;

  if (!id) {
    toast('请填写插件 ID', '', 'warn');
    return;
  }

  const saveBtn = $('btnSaveCustomCliPlugin');
  const origSaveText = saveBtn?.textContent || '';

  if (channel === 'api') {
    const baseUrl = ($('customCliApiBaseUrl')?.value || '').trim();
    const apiKey = ($('customCliApiKey')?.value || '').trim();
    const model = ($('customCliApiModel')?.value || '').trim();
    const apiProtocol = $('customCliApiProtocol')?.value || 'openai_chat';
    if (!baseUrl || !model) {
      toast('请填写 Base URL 和默认模型 ID', '', 'warn');
      return;
    }
    const spec = {
      id,
      pluginId: id,
      shortName: $('customCliShort').value.trim(),
      name: $('customCliName').value.trim(),
      badge: $('customCliBadge').value.trim(),
      description: $('customCliDesc').value.trim(),
      cliConfig: {
        mode: 'api_only',
        command: 'api-engine',
        fallbackMode
      },
      initialModelConfig: {
        authMode: 'third_party_api',
        apiProtocol,
        thirdPartyBaseUrl: baseUrl,
        ...(apiKey ? { thirdPartyApiKey: apiKey } : {}),
        model
      }
    };
    try {
      if (isEdit) {
        await rpc(ACTIONS.PLUGIN_UPDATE_CUSTOM, spec);
        toast('已更新 API 代理插件', `${spec.name || id}`);
      } else {
        await rpc(ACTIONS.PLUGIN_CREATE_CUSTOM, spec);
        toast('已添加并启动 API 代理插件', `${spec.name || id}`);
      }
      $('modalCustomCliPlugin').classList.add('hidden');
      await Promise.all([loadPlugins(), loadAgentModels()]);
    } catch (err) {
      toast(isEdit ? '更新 API 代理失败' : '创建 API 代理失败', err?.message || '请检查输入参数', 'security');
    }
    return;
  }

  let command = $('customCliCommand').value.trim();
  const npmPackage = getSelectedPresetNpmPackage();

  if (channel === 'npm') {
    const rawPkg = ($('customCliNpmPackage')?.value || '').trim();
    const npmBin = ($('customCliNpmBin')?.value || '').trim();
    if (!rawPkg) {
      toast('请填写要安装的 npm 包名', '', 'warn');
      return;
    }
    if (!command || !isEdit) {
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = '安装中...';
      }
      state.customCliModalInstallingPid = id;
      $('customCliNpmProgress')?.classList.remove('hidden');
      try {
        const res = await rpc(
          ACTIONS.AGENT_CLI_INSTALL || 'agent.cli.install',
          { pluginId: id, npmPackage: rawPkg, binName: npmBin, displayName: $('customCliName').value.trim() || id },
          240000
        );
        command = res?.resolvedPath || npmBin || rawPkg.split('/').pop();
        if ($('customCliCommand')) $('customCliCommand').value = command;
        if (res?.probe) {
          state.cliProbeCache = { ...(state.cliProbeCache || {}), [id]: res.probe };
        }
      } catch (err) {
        toast('npm CLI 安装失败', err?.message || '请检查 npm 包名或网络', 'security');
        return;
      } finally {
        state.customCliModalInstallingPid = null;
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = origSaveText;
        }
      }
    }
  }

  if (!command) {
    toast('请填写 CLI 命令名或可执行路径', '', 'warn');
    return;
  }

  const spec = {
    id,
    pluginId: id,
    shortName: $('customCliShort').value.trim(),
    name: $('customCliName').value.trim(),
    badge: $('customCliBadge').value.trim(),
    description: $('customCliDesc').value.trim(),
    cliConfig: {
      mode: 'cli',
      command,
      npmPackage,
      argsTemplate: $('customCliArgsTemplate').value.trim(),
      promptMode: $('customCliPromptMode').value,
      promptFlag: $('customCliPromptFlag').value.trim(),
      fallbackMode,
      apiKeyEnv: $('customCliApiKeyEnv').value.trim(),
      baseUrlEnv: $('customCliBaseUrlEnv').value.trim(),
      modelEnv: $('customCliModelEnv').value.trim()
    }
  };
  try {
    if (isEdit) {
      await rpc(ACTIONS.PLUGIN_UPDATE_CUSTOM, spec);
      toast('已更新自定义 CLI 插件', `${spec.name || id}`);
    } else {
      await rpc(ACTIONS.PLUGIN_CREATE_CUSTOM, spec);
      toast('已添加并启动 CLI 插件', `${spec.name || id}`);
    }
    $('modalCustomCliPlugin').classList.add('hidden');
    await Promise.all([loadPlugins(), loadAgentModels()]);
  } catch (err) {
    toast(isEdit ? '更新自定义插件失败' : '添加自定义插件失败', err?.message || '请检查输入参数', 'security');
  }
});

// Application Feature Plugin Modal & Runtime Pane Controls
function setAppPluginModalMode(mode) {
  const clean = mode === 'import' ? 'import' : mode === 'url' ? 'url' : 'template';
  state.appPluginModalMode = clean;
  $('appPluginModeTabs')?.querySelectorAll('[data-app-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.appMode === clean);
  });
  $('appPluginModeTemplate')?.classList.toggle('hidden', clean !== 'template');
  $('appPluginModeImport')?.classList.toggle('hidden', clean !== 'import');
  $('appPluginModeUrl')?.classList.toggle('hidden', clean !== 'url');
}

function setAppPluginModalTemplate(tplId) {
  const clean = ['starter', 'snippets', 'pomodoro', 'blank'].includes(tplId) ? tplId : 'starter';
  state.appPluginModalTemplate = clean;
  $('appPluginTplGrid')?.querySelectorAll('[data-app-tpl]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.appTpl === clean);
  });
}

function openAppPluginModal(editItem = null, preferredMode = 'template') {
  state.appPluginEditId = editItem?.id || null;
  if ($('appPluginModalStatus')) {
    $('appPluginModalStatus').textContent = '';
    $('appPluginModalStatus').className = 'fetch-status-line small muted';
  }

  if (editItem) {
    $('appPluginModalTitle').textContent = `编辑应用插件 · ${editItem.name}`;
    $('appPluginModalSub').textContent = '修改名称、简介、入口网页或快速注入自定义 HTML，保存后自动校验生效';
    $('btnSaveAppPlugin').textContent = '保存修改';
    $('appPluginName').value = editItem.name || '';
    $('appPluginDesc').value = editItem.description || '';
    $('appPluginCustomHtml').value = '';
    $('appPluginImportDir').value = editItem.sourceDir || editItem.pluginDir || '';
    $('appPluginUrlInput').value = editItem.url || '';
    setAppPluginModalMode(editItem.mode === 'url' ? 'url' : 'template');
  } else {
    $('appPluginModalTitle').textContent = '创建 / 接入应用功能插件';
    $('appPluginModalSub').textContent = '支持模板秒建、无配置本地目录导入及外部工具 URL 接入，自动启用并加入「功能展示」';
    $('btnSaveAppPlugin').textContent = '创建并立即启用';
    $('appPluginName').value = '';
    $('appPluginDesc').value = '';
    $('appPluginCustomHtml').value = '';
    $('appPluginImportDir').value = '';
    $('appPluginUrlInput').value = '';
    setAppPluginModalMode(preferredMode);
    setAppPluginModalTemplate('starter');
  }

  $('modalAppPlugin')?.classList.remove('hidden');
  setTimeout(() => $('appPluginName')?.focus(), 20);
}

function openQuickImportAppPluginDir() {
  openFolderBrowserModal({
    initialDir: state.workspaceRoot || null,
    title: '选择本地应用插件文件夹',
    onSelect: async (chosenDir) => {
      try {
        const out = await rpc(ACTIONS.APP_PLUGIN_IMPORT_DIR, { sourceDir: chosenDir });
        await loadAppPlugins();
        const warnNote = out?.warnings?.length ? `（${out.warnings[0]}）` : '';
        toast('本地应用插件已自动适配并启用', `${out?.plugin?.name || ''}${warnNote}`);
        if (out?.plugin?.id) {
          openFeatureModule(`app:${out.plugin.id}`);
        }
      } catch (err) {
        toast('导入本地插件失败', err?.message || '请检查目录权限', 'security');
      }
    }
  });
}

$('btnAddAppPlugin')?.addEventListener('click', () => openAppPluginModal(null, 'template'));
$('btnRefreshAppPlugins')?.addEventListener('click', loadAppPlugins);

$('btnRepairAllAppPlugins')?.addEventListener('click', async () => {
  try {
    const res = await rpc(ACTIONS.APP_PLUGIN_REPAIR, { forceEnable: true });
    await loadAppPlugins();
    toast('全部应用插件体检完成', `已校验并修复 ${res?.repairedCount || 0} 个插件，全部保持就绪启用`);
  } catch (err) {
    toast('体检修复失败', err?.message || '', 'security');
  }
});

$('appPluginModeTabs')?.querySelectorAll('[data-app-mode]').forEach((btn) => {
  btn.addEventListener('click', () => setAppPluginModalMode(btn.dataset.appMode));
});
$('appPluginTplGrid')?.querySelectorAll('[data-app-tpl]').forEach((btn) => {
  btn.addEventListener('click', () => setAppPluginModalTemplate(btn.dataset.appTpl));
});
$('btnPickAppPluginImportDir')?.addEventListener('click', () => {
  openFolderBrowserModal({
    initialDir: $('appPluginImportDir')?.value.trim() || state.workspaceRoot || null,
    title: '选择本地应用插件目录',
    onSelect: (chosenDir) => {
      if ($('appPluginImportDir')) {
        $('appPluginImportDir').value = chosenDir;
        if ($('appPluginName') && !$('appPluginName').value.trim()) {
          $('appPluginName').value = chosenDir.split(/[/\\]/).filter(Boolean).pop() || '';
        }
      }
    }
  });
});

$('btnSaveAppPlugin')?.addEventListener('click', async () => {
  const statusEl = $('appPluginModalStatus');
  const setErr = (msg) => {
    if (statusEl) {
      statusEl.textContent = `✕ ${msg}`;
      statusEl.className = 'fetch-status-line small is-err';
    }
    toast('应用插件配置提示', msg, 'warn');
  };

  const name = $('appPluginName')?.value?.trim() || '';
  const description = $('appPluginDesc')?.value?.trim() || '';
  const mode = state.appPluginModalMode;

  try {
    let resultPlugin = null;
    if (state.appPluginEditId) {
      const patch = { name: name || undefined, description };
      if (mode === 'url') {
        patch.url = $('appPluginUrlInput')?.value?.trim() || '';
      } else {
        const customHtml = $('appPluginCustomHtml')?.value || '';
        if (customHtml.trim()) patch.customHtml = customHtml;
      }
      resultPlugin = await rpc(ACTIONS.APP_PLUGIN_UPDATE, {
        pluginId: state.appPluginEditId,
        ...patch
      });
      toast('应用插件已更新', resultPlugin?.name || '');
    } else if (mode === 'import') {
      const sourceDir = $('appPluginImportDir')?.value?.trim() || '';
      if (!sourceDir) {
        setErr('请先选择或输入本地插件目录路径');
        return;
      }
      const res = await rpc(ACTIONS.APP_PLUGIN_IMPORT_DIR, {
        sourceDir,
        name: name || undefined,
        description
      });
      resultPlugin = res?.plugin || null;
      const warnNote = res?.warnings?.length ? `（${res.warnings[0]}）` : '';
      toast('应用插件已导入并启用', `${resultPlugin?.name || ''}${warnNote}`);
    } else if (mode === 'url') {
      const url = $('appPluginUrlInput')?.value?.trim() || '';
      if (!url) {
        setErr('请填写外部应用网页地址');
        return;
      }
      resultPlugin = await rpc(ACTIONS.APP_PLUGIN_CREATE, {
        mode: 'url',
        name: name || '外部工具应用',
        description,
        url
      });
      toast('外部应用插件已接入并启用', resultPlugin?.name || '');
    } else {
      resultPlugin = await rpc(ACTIONS.APP_PLUGIN_CREATE, {
        mode: 'local',
        template: state.appPluginModalTemplate || 'starter',
        name: name || '自定义效率插件',
        description,
        customHtml: $('appPluginCustomHtml')?.value || ''
      });
      toast('应用插件已创建并立即启用', resultPlugin?.name || '');
    }

    $('modalAppPlugin')?.classList.add('hidden');
    await loadAppPlugins();
    if (resultPlugin?.id) {
      openFeatureModule(`app:${resultPlugin.id}`);
    }
  } catch (err) {
    setErr(err?.message || '操作失败，请检查输入参数');
  }
});

$('btnPinAppPluginToRightSlot')?.addEventListener('click', () => {
  if (!state.rightTab?.startsWith('app:')) return;
  replaceRightSlotAndOpen(state.rightSidebarSlots.length - 1, state.rightTab);
});
$('btnReloadAppPluginFrame')?.addEventListener('click', () => {
  if (!state.rightTab?.startsWith('app:')) return;
  renderAppPluginRuntimePane(state.rightTab, { forceReload: true });
});
$('btnOpenActiveAppPluginDir')?.addEventListener('click', async () => {
  const pid = state.activeAppPluginId;
  if (!pid) return;
  try {
    await rpc(ACTIONS.APP_PLUGIN_OPEN_DIR, { pluginId: pid });
  } catch (err) {
    toast('打开目录失败', err?.message || '', 'warn');
  }
});
$('btnOpenActiveAppPluginUrl')?.addEventListener('click', () => {
  const plugin = state.appPlugins.find((p) => p.id === state.activeAppPluginId);
  if (plugin?.url) {
    window.open(plugin.url, '_blank', 'noopener,noreferrer');
  }
});
$('appPluginFrame')?.addEventListener('load', () => {
  pushThemeToAppPluginFrame();
});

$('btnModeCode').onclick = () => setEditorDiffMode(false);
$('btnModeDiff').onclick = async () => {
  setEditorDiffMode(true);
  const tab = state.openTabs.find((t) => t.id === state.activeTabId);
  if (tab?.kind === 'file') {
    try {
      await refreshDiffViewer(tab.path);
    } catch (err) {
      toast('加载 Diff 失败', err?.message || tab.path, 'warn');
    }
  }
};

$('btnSaveFile').onclick = async () => {
  const tab = state.openTabs.find((t) => t.id === state.activeTabId);
  if (tab?.kind !== 'file') return;
  const content = $('codeEditor').value;
  try {
    await rpc(ACTIONS.WORKSPACE_WRITE_FILE, {
      path: tab.path,
      content,
      actor: 'pc-ide-editor',
      sessionId: state.activeSessionId || null
    });
    state.fileContents.set(tab.path, content);
    state.dirtyFiles?.delete?.(tab.path);
    toast('文件已保存', tab.path);
  } catch (err) {
    toast('保存文件失败', err?.message || '当前模式可能禁止写入', 'security');
  }
};

$('btnSaveGoal').onclick = async () => {
  if (!state.activeSessionId) return;
  try {
    const updated = await rpc(ACTIONS.SESSION_UPDATE_CONTEXT, {
      sessionId: state.activeSessionId,
      patch: { goal: $('goalInput').value }
    });
    state.activeSession = updated;
    $('activeSessionGoal').textContent = updated.goal;
    renderTaskWidget();
    renderSharedContext();
    toast('共享任务目标已同步');
  } catch (err) {
    toast('同步共享目标失败', err?.message || '请稍后重试', 'security');
  }
};

// Quick Actions & Composer
document.querySelectorAll('[data-quick-agent]').forEach((btn) => {
  btn.onclick = async () => {
    if (!state.activeSessionId) return;
    openSpecialTab('agent');
    try {
      await rpc(ACTIONS.TASK_DISPATCH, {
        sessionId: state.activeSessionId,
        pluginId: btn.dataset.quickAgent,
        prompt: btn.dataset.quickPrompt
      });
    } catch (err) {
      toast('派发快捷任务失败', err?.message || '请检查工作区模式与 Agent 配置', 'security');
    }
  };
});

// Right Sidebar: Changes / Output Files Panel Handlers
document.querySelectorAll('.of-filter-chip').forEach((btn) => {
  btn.onclick = () => {
    state.outputFilter = btn.dataset.ofFilter || 'all';
    renderOutputFilesPanel();
  };
});

function renderRecentWorkspaces() {
  const box = $('recentWorkspacesList');
  if (!box) return;
  const paths = [...new Set([state.workspaceRoot, state.defaultWorkspaceRoot, ...getRecentWorkspaces()].filter(Boolean))];
  box.innerHTML = '';
  if (paths.length === 0) {
    box.innerHTML = '<div class="small muted">暂无历史工作区</div>';
    return;
  }
  for (const p of paths) {
    const name = p.split(/[/\\]/).filter(Boolean).pop() || p;
    const isActive = p === state.workspaceRoot;
    const btn = document.createElement('button');
    btn.className = `recent-ws-item ${isActive ? 'active' : ''}`;
    btn.innerHTML = `<span><strong>${escapeHtml(name)}</strong></span><span class="recent-ws-path" title="${escapeHtml(p)}">${escapeHtml(p)}</span>`;
    btn.onclick = () => switchWorkspaceRoot(p);
    box.appendChild(btn);
  }
}

function openWorkspaceModal() {
  $('currentWorkspacePath').textContent = state.workspaceRoot || '--';
  $('workspacePathInput').value = state.workspaceRoot || '';
  renderRecentWorkspaces();
  $('modalWorkspace').classList.remove('hidden');
  setTimeout(() => $('workspacePathInput')?.focus(), 20);
}

async function switchWorkspaceRoot(dirPath) {
  const target = String(dirPath || '').trim();
  if (!target) {
    toast('请输入文件夹路径', '', 'warn');
    return;
  }
  try {
    const res = await rpc(ACTIONS.WORKSPACE_SET_ROOT, {
      rootDir: target,
      createIfMissing: false,
      sessionId: state.activeSessionId
    });
    state.workspaceRoot = res.rootDir;
    state.fileContents.clear();
    state.openTabs = state.openTabs.filter((t) => t.kind !== 'file');
    if (!state.openTabs.some((t) => t.id === state.activeTabId)) {
      activateTab(SPECIAL_TABS.agent.id);
    } else {
      renderTabs();
    }
    recordRecentWorkspace(res.rootDir);
    await Promise.all([loadFileTree(), loadSessions(state.activeSessionId)]);
    $('modalWorkspace').classList.add('hidden');
    toast('已切换工作区文件夹', res.rootDir);
  } catch (err) {
    toast('切换工作区失败', err.message, 'security');
  }
}

$('btnSwitchFolderFromPane').onclick = openWorkspaceModal;
$('btnOpenWorkspaceFolder')?.addEventListener('click', () => revealFileInFolder(''));

$('wsOutFilters')?.querySelectorAll('[data-wsout-filter]').forEach((btn) => {
  btn.onclick = () => {
    state.wsOutFilter = btn.dataset.wsoutFilter || 'all';
    renderWorkspaceOutputFiles();
  };
});
$('wsOutSearchInput')?.addEventListener('input', (e) => {
  state.wsOutQuery = e.target.value || '';
  renderWorkspaceOutputFiles();
});
$('btnWsOutModeRender')?.addEventListener('click', () => {
  state.wsOutPreviewMode = 'render';
  loadWorkspaceOutputPreview(state.wsOutSelectedPath);
});
$('btnWsOutModeSource')?.addEventListener('click', () => {
  state.wsOutPreviewMode = 'source';
  loadWorkspaceOutputPreview(state.wsOutSelectedPath);
});
$('btnWsOutRevealFolder')?.addEventListener('click', () => {
  revealFileInFolder(state.wsOutSelectedPath || '');
});
$('btnWsOutPopout')?.addEventListener('click', () => {
  if (!state.wsOutSelectedPath) {
    toast('请先选择一个文件', '', 'warn');
    return;
  }
  openWorkspacePreviewStandalone(state.wsOutPreviewInfo);
});
$('wsOutPreviewBody')?.addEventListener('dblclick', () => {
  if (state.wsOutPreviewInfo) openWorkspacePreviewStandalone(state.wsOutPreviewInfo);
});
$('wsOutPreviewTitle')?.addEventListener('dblclick', () => {
  if (state.wsOutPreviewInfo) openWorkspacePreviewStandalone(state.wsOutPreviewInfo);
});
$('wsOutPreviewMeta')?.addEventListener('dblclick', () => {
  if (state.wsOutPreviewInfo) openWorkspacePreviewStandalone(state.wsOutPreviewInfo);
});
$('btnWsOutOpenExt')?.addEventListener('click', () => {
  if (!state.wsOutSelectedPath) {
    toast('请先选择一个文件', '', 'warn');
    return;
  }
  openFileExternally(state.wsOutSelectedPath);
});
$('btnWsOutOpenEditor')?.addEventListener('click', () => {
  if (!state.wsOutSelectedPath) return;
  openFileTab(state.wsOutSelectedPath, false);
});

$('btnPickLocalFolder').onclick = () => {
  openFolderBrowserModal({
    initialDir: $('workspacePathInput')?.value.trim() || state.workspaceRoot || null,
    title: '切换本地工作区文件夹',
    onSelect: async (chosenDir) => {
      await switchWorkspaceRoot(chosenDir);
    }
  });
};

$('btnConfirmWorkspace').onclick = () => switchWorkspaceRoot($('workspacePathInput').value);

$('btnRefreshOutputFiles').onclick = async () => {
  try {
    if (state.rightTab === 'files') {
      await loadFileTree();
      toast('已刷新文件输出');
      return;
    }
    if (!state.activeSessionId) return;
    const detail = await rpc(ACTIONS.SESSION_GET, { sessionId: state.activeSessionId });
    state.activeSession = detail.session;
    state.messages = detail.messages || state.messages;
    renderOutputFilesPanel();
    renderWorkTree();
    toast(state.rightTab === 'tree' ? '已刷新工作树' : '已刷新变更文件');
  } catch (err) {
    toast('刷新失败', err?.message || '请稍后重试', 'warn');
  }
};

$('btnOfPreviewCode').onclick = () => {
  state.outputPreviewMode = 'code';
  loadOutputFilePreview(state.selectedOutputFile);
};

$('btnOfPreviewDiff').onclick = () => {
  state.outputPreviewMode = 'diff';
  loadOutputFilePreview(state.selectedOutputFile);
};

$('btnOfCopyContent').onclick = async () => {
  if (!state.outputPreviewText) {
    toast('暂无可复制内容', '', 'warn');
    return;
  }
  await navigator.clipboard.writeText(state.outputPreviewText).catch(() => {});
  toast('已复制预览内容', state.selectedOutputFile || '');
};

$('btnOfRevealFolder')?.addEventListener('click', () => {
  if (!state.selectedOutputFile) {
    revealFileInFolder('');
    return;
  }
  revealFileInFolder(state.selectedOutputFile);
});

$('btnOfOpenInEditor').onclick = () => {
  if (!state.selectedOutputFile) return;
  openFileTab(state.selectedOutputFile, state.outputPreviewMode === 'diff');
};

const POLICY_META = {
  request_review: {
    label: 'Request Review',
    title: 'Request Review · 每次写入与命令都需要审批确认',
    iconSvg:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
  },
  default: {
    label: 'Default',
    title: 'Default · 敏感操作与终端命令前弹窗确认',
    iconSvg:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/><circle cx="12" cy="16.5" r="1"/></svg>'
  },
  auto: {
    label: 'Auto',
    title: 'Auto · 自动判断命令是否可直接执行',
    iconSvg:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>'
  },
  turbo: {
    label: 'Turbo',
    title: 'Turbo · 无限制自动运行所有命令与写入',
    iconSvg:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
  }
};

function getPolicySessionKey(sessionId = state.activeSessionId) {
  if (!sessionId) return null;
  let cur = String(sessionId).trim();
  const visited = new Set([cur]);
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  for (let hop = 0; hop < 6; hop += 1) {
    const sess =
      (state.activeSession?.id === cur ? state.activeSession : null) ||
      list.find((s) => s.id === cur);
    if (!sess) break;
    const hier = sess.sessionHierarchy || sess.sharedContext?.sessionHierarchy || sess.hierarchy || null;
    const next = hier?.rootSessionId || hier?.parentSessionId || '';
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
    if (hier?.rootSessionId && cur === hier.rootSessionId) break;
  }
  return cur;
}

function getCurrentPolicyMode() {
  const sid = getPolicySessionKey(state.activeSessionId);
  if (sid && state.policyStore?.bySession?.[sid]) {
    return normalizeClientPolicyMode(state.policyStore.bySession[sid]);
  }
  if (state.activeSessionId && state.policyStore?.bySession?.[state.activeSessionId]) {
    return normalizeClientPolicyMode(state.policyStore.bySession[state.activeSessionId]);
  }
  return normalizeClientPolicyMode(state.policyStore?.defaultMode);
}

function renderPolicyUI() {
  const mode = getCurrentPolicyMode();
  const defaultMode = normalizeClientPolicyMode(state.policyStore?.defaultMode);
  const meta = POLICY_META[mode] || POLICY_META.auto;
  if ($('activePolicyIcon')) $('activePolicyIcon').innerHTML = meta.iconSvg;
  if ($('activePolicyLabel')) $('activePolicyLabel').textContent = meta.label;
  const btn = $('btnPolicyPicker');
  if (btn) {
    btn.classList.remove('mode-request_review', 'mode-default', 'mode-auto', 'mode-turbo');
    btn.classList.add(`mode-${mode}`);
    btn.title = `${meta.title}（当前协同全链共享）`;
  }
  document.querySelectorAll('#policyPopover [data-policy]').forEach((el) => {
    el.classList.toggle('active', el.dataset.policy === mode);
  });
  document.querySelectorAll('#policyPopover [data-default-badge]').forEach((badge) => {
    badge.classList.toggle('hidden', badge.dataset.defaultBadge !== defaultMode);
  });
  $('btnPolicySetGlobal')?.classList.toggle('hidden', mode === defaultMode);
  scheduleComposerResponsiveLayout();
}

renderPolicyUI();

async function loadExecutionPolicy(sessionId = state.activeSessionId) {
  try {
    const res = await rpc(ACTIONS.POLICY_GET, { sessionId: sessionId || null });
    if (res?.mode) {
      const cleanMode = normalizeClientPolicyMode(res.mode);
      const cleanDefault = normalizeClientPolicyMode(res.defaultMode || res.mode);
      state.policyStore.defaultMode = cleanDefault;
      const keySid = getPolicySessionKey(res.rootSessionId || res.sessionId || sessionId);
      if (keySid) {
        if (res.isFromSettings || cleanMode === cleanDefault) {
          delete state.policyStore.bySession[keySid];
        } else {
          state.policyStore.bySession[keySid] = cleanMode;
        }
        if (sessionId && sessionId !== keySid) {
          delete state.policyStore.bySession[sessionId];
        }
      }
      saveLocalPolicyStore(state.policyStore);
    }
  } catch {}
  renderPolicyUI();
}

async function selectExecutionPolicy(mode, { applyGlobal = false } = {}) {
  const clean = normalizeClientPolicyMode(mode);
  const rawSid = state.activeSessionId || null;
  const keySid = applyGlobal ? null : getPolicySessionKey(rawSid);
  const applyLocal = (defaultModeVal = state.policyStore.defaultMode) => {
    state.policyStore.defaultMode = normalizeClientPolicyMode(defaultModeVal);
    if (applyGlobal || !keySid) {
      state.policyStore.defaultMode = clean;
      if (keySid) delete state.policyStore.bySession[keySid];
      if (rawSid) delete state.policyStore.bySession[rawSid];
    } else {
      if (clean === state.policyStore.defaultMode) {
        delete state.policyStore.bySession[keySid];
      } else {
        state.policyStore.bySession[keySid] = clean;
      }
      if (rawSid && rawSid !== keySid) {
        delete state.policyStore.bySession[rawSid];
      }
    }
    saveLocalPolicyStore(state.policyStore);
    renderPolicyUI();
  };

  try {
    const res = await rpc(ACTIONS.POLICY_SET, {
      mode: clean,
      sessionId: applyGlobal ? null : rawSid,
      applyGlobal: Boolean(applyGlobal)
    });
    applyLocal(res?.defaultMode || state.policyStore.defaultMode);
    closeAllPopovers();
    toast(
      applyGlobal ? '已设为全局默认权限策略' : '已更新当前会话权限策略（全 CLI 链共享）',
      POLICY_META[clean].title
    );
  } catch (err) {
    if (/Unknown action|未连接/i.test(err?.message || '')) {
      applyLocal();
      closeAllPopovers();
      toast('本地已更新会话策略', '请重启 PC IDE 后端服务以同步后端权限网关生效', 'warn');
    } else {
      toast('切换策略失败', err.message, 'security');
    }
  }
}

$('btnPolicyPicker').onclick = (e) => {
  e.stopPropagation();
  renderPolicyUI();
  togglePopover('policyPopover');
};

$('policyPopover')?.addEventListener('click', (e) => e.stopPropagation());

document.querySelectorAll('#policyPopover [data-policy]').forEach((item) => {
  item.onclick = () => selectExecutionPolicy(item.dataset.policy);
});

$('btnPolicySetGlobal')?.addEventListener('click', (e) => {
  e.stopPropagation();
  selectExecutionPolicy(getCurrentPolicyMode(), { applyGlobal: true });
});

const SPEED_LABELS = { 1: 'Steady', 2: 'Balanced', 4: 'Fast', 8: 'Max' };

function applySpeedStatsPayload(payload) {
  const runningCount = Math.max(0, Number(payload?.runningCount || 0));
  const workerSliceCount = Math.max(0, Number(payload?.workerSliceCount || 0));
  const activeConcurrency = Math.max(
    0,
    Number(payload?.activeConcurrency != null ? payload.activeConcurrency : runningCount)
  );
  const queuedCount = Math.max(0, Number(payload?.queuedCount || 0));
  state.speedStats = {
    runningCount,
    workerSliceCount,
    activeConcurrency,
    queuedCount
  };
}

function getLiveConcurrencySnapshot() {
  const limit = Math.max(1, Math.min(8, Math.round(Number(state.taskConcurrency) || 2)));
  const runningTasks = Math.max(0, Number(state.speedStats?.runningCount || 0));
  const workerSlices = Math.max(0, Number(state.speedStats?.workerSliceCount || 0));
  const backendActive = Math.max(0, Number(state.speedStats?.activeConcurrency ?? runningTasks));
  const activeConcurrency = backendActive > 0 ? backendActive : (state.liveTask ? 1 : 0);
  const queuedCount = Math.max(0, Number(state.speedStats?.queuedCount || 0));
  const isBusy = activeConcurrency > 0 || queuedCount > 0;
  return { limit, runningTasks, workerSlices, activeConcurrency, queuedCount, isBusy };
}

function getSpeedTier(concurrency) {
  const c = Math.max(1, Math.min(8, Math.round(Number(concurrency) || 2)));
  if (c <= 1) return 'steady';
  if (c === 2) return 'balanced';
  if (c <= 5) return 'fast';
  if (c <= 7) return 'turbo';
  return 'max';
}

function renderSpeedSliderStage(concurrency) {
  const clamped = Math.max(1, Math.min(8, Math.round(Number(concurrency) || 2)));
  const ratio = (clamped - 1) / 7;
  const pct = ratio * 100;
  const tier = getSpeedTier(clamped);
  const label = SPEED_LABELS[clamped] ? `${SPEED_LABELS[clamped]} · ${clamped}x` : `${clamped}x`;

  const panel = $('speedSliderPanel');
  if (panel) panel.dataset.speedTier = tier;

  const ctrl = $('speedSliderControl');
  if (ctrl) {
    ctrl.style.setProperty('--effort-ratio', ratio.toFixed(6));
    ctrl.style.setProperty('--effort-pct', `${pct.toFixed(4)}%`);
  }

  if ($('speedStageTitle')) {
    $('speedStageTitle').textContent = label;
  }

  const slider = $('speedSliderInput');
  if (slider) {
    slider.min = '1';
    slider.max = '8';
    slider.step = '1';
    slider.value = String(clamped);
    slider.setAttribute('aria-valuetext', label);
  }
}

function renderSpeedUI() {
  const { limit: c, runningTasks, workerSlices, activeConcurrency, queuedCount, isBusy } =
    getLiveConcurrencySnapshot();
  const presetName = SPEED_LABELS[c] || `${c}路并发`;
  const speedText = isBusy
    ? (queuedCount > 0 ? `并发 ${activeConcurrency}/${c} · 排${queuedCount}` : `并发 ${activeConcurrency}/${c}`)
    : `Speed · ${c}x`;
  if ($('activeSpeedLabel')) $('activeSpeedLabel').textContent = speedText;
  const liveStatEl = $('speedLiveStat');
  if (liveStatEl) {
    liveStatEl.textContent = isBusy
      ? (queuedCount > 0 ? `实时 ${activeConcurrency}/${c} · 排队 ${queuedCount}` : `实时 ${activeConcurrency}/${c}`)
      : `并发 ${c}`;
    liveStatEl.classList.toggle('is-live-running', isBusy);
  }
  const btn = $('btnSpeedPicker');
  if (btn) {
    btn.classList.toggle('is-fast', !isBusy && c >= 3 && c <= 6);
    btn.classList.toggle('is-max', !isBusy && c >= 7);
    btn.classList.toggle('is-live-running', isBusy);
    if (isBusy) {
      const queueDesc = queuedCount > 0 ? `，排队 ${queuedCount} 项` : '';
      const detailDesc =
        workerSlices > 0
          ? `（运行任务 ${runningTasks}，并行子分片 ${workerSlices}）`
          : `（运行任务 ${Math.max(runningTasks, activeConcurrency)}）`;
      btn.title = `当前 IDE 实时并发：${activeConcurrency} / 上限 ${c}${queueDesc}${detailDesc}；点击可调节并发上限`;
    } else {
      btn.title = `当前并发速度：${presetName}（最多 ${c} 路并发，同步作用于任务排队与主/子协同并行）`;
    }
  }
  renderSpeedSliderStage(c);
  scheduleComposerResponsiveLayout();
  if (!$('composerBarMorePopover')?.classList.contains('hidden')) {
    renderComposerBarMoreMenu();
  }
}

renderSpeedUI();

async function loadSpeedConfig() {
  try {
    const res = await rpc(ACTIONS.SPEED_GET);
    if (res && Number.isFinite(Number(res.concurrency))) {
      state.taskConcurrency = Math.max(1, Math.min(8, Math.round(Number(res.concurrency))));
      applySpeedStatsPayload(res);
      saveLocalConcurrency(state.taskConcurrency);
    }
  } catch {}
  renderSpeedUI();
}

async function selectTaskConcurrency(value, { closeMenu = true } = {}) {
  const clamped = Math.max(1, Math.min(8, Math.round(Number(value) || 2)));
  try {
    const res = await rpc(ACTIONS.SPEED_SET, { concurrency: clamped });
    state.taskConcurrency = res?.concurrency || clamped;
    applySpeedStatsPayload(res);
    saveLocalConcurrency(state.taskConcurrency);
    renderSpeedUI();
    if (closeMenu) closeAllPopovers();
    toast('已调节并发速度', `当前并发上限：${state.taskConcurrency}x（${SPEED_LABELS[state.taskConcurrency] || '自定义'}）`);
  } catch (err) {
    if (/Unknown action|未连接/i.test(err?.message || '')) {
      state.taskConcurrency = clamped;
      saveLocalConcurrency(clamped);
      renderSpeedUI();
      if (closeMenu) closeAllPopovers();
      toast('本地已记录并发数', '请重启 PC IDE 后端服务以同步启用后端并发队列与并行分片调度', 'warn');
    } else {
      toast('设置并发速度失败', err.message, 'security');
    }
  }
}

function getAdjustableEffortChoices() {
  return getAvailableAgentChoices().filter((ag) => ag.id !== 'antigravity');
}

function getInspectEffortPluginId() {
  const choices = getAdjustableEffortChoices();
  if (!choices.length) return getActivePluginId();
  const cand = state.effortInspectPluginId || getActivePluginId();
  if (choices.some((c) => c.id === cand)) return cand;
  return choices[0].id;
}

function renderEffortSliderStage(supported, activeEff) {
  const list = Array.isArray(supported) && supported.length > 0 ? supported : VALID_CLIENT_REASONING_EFFORTS;
  const eff = list.includes(activeEff) ? activeEff : list[0];
  const idx = Math.max(0, list.indexOf(eff));
  const ratio = list.length <= 1 ? 1 : idx / (list.length - 1);
  const pct = ratio * 100;
  const meta = EFFORT_SLIDER_META[eff] || EFFORT_SLIDER_META.medium;

  const panel = $('effortSliderPanel');
  if (panel) panel.dataset.effortLevel = eff;

  const ctrl = $('effortSliderControl');
  if (ctrl) {
    ctrl.style.setProperty('--effort-ratio', ratio.toFixed(6));
    ctrl.style.setProperty('--effort-pct', `${pct.toFixed(4)}%`);
  }

  if ($('effortStageTitle')) {
    $('effortStageTitle').textContent = meta.display || meta.title || eff;
  }

  const slider = $('effortSliderInput');
  if (slider) {
    slider.min = '0';
    slider.max = String(Math.max(0, list.length - 1));
    slider.step = '1';
    slider.value = String(idx);
    slider.disabled = list.length <= 1;
    slider.setAttribute('aria-valuetext', meta.display || meta.title || eff);
  }
}

function renderEffortUI() {
  const activePid = getActivePluginId();
  const activeCfg = getClientAgentConfig(activePid);
  const activeModelOfBtn = activeCfg?.model || '';
  const activeSpecOfBtn = activeCfg?.activeModelSpec || (activeModelOfBtn ? activeCfg?.modelSpecs?.[activeModelOfBtn] : null);
  const activeSupported = normalizeClientSupportedEfforts(activeSpecOfBtn?.supportedReasoningEfforts);
  const activeRawEff = normalizeClientReasoningEffort(activeCfg?.reasoningEffort, 'medium');
  const activeEffectiveEff = resolveClientSupportedEffort(
    activeCfg?.effectiveReasoningEffort || activeRawEff,
    activeSupported
  );
  const activeShortLabel = REASONING_EFFORT_META[activeEffectiveEff]?.short || activeEffectiveEff;
  const activeFullLabel = REASONING_EFFORT_META[activeEffectiveEff]?.label || activeEffectiveEff;
  const activeAgentShort = getAgentMeta(activePid).short;

  const isActiveAdjustable = activePid !== 'antigravity';
  if ($('activeEffortLabel')) {
    $('activeEffortLabel').textContent = isActiveAdjustable ? `思考 · ${activeShortLabel}` : '思考强度';
  }
  const btn = $('btnEffortPicker');
  if (btn) {
    btn.classList.toggle('is-high', isActiveAdjustable && activeEffectiveEff === 'high');
    btn.classList.toggle('is-xhigh', isActiveAdjustable && activeEffectiveEff === 'xhigh');
    btn.classList.toggle('is-max', isActiveAdjustable && activeEffectiveEff === 'max');
    btn.classList.toggle('is-ultra', isActiveAdjustable && activeEffectiveEff === 'ultra');
    btn.title = isActiveAdjustable
      ? `${activeAgentShort} 思考强度：${activeFullLabel}${activeSupported.length < VALID_CLIENT_REASONING_EFFORTS.length ? `（模型支持 ${activeSupported.length} 档）` : ''}`
      : '调节可配置 Agent 的默认思考强度 (Reasoning Effort)';
  }

  const pid = getInspectEffortPluginId();
  const cfg = getClientAgentConfig(pid);
  const activeModel = cfg?.model || '';
  const spec = cfg?.activeModelSpec || (activeModel ? cfg?.modelSpecs?.[activeModel] : null);
  const supported = normalizeClientSupportedEfforts(spec?.supportedReasoningEfforts);
  const agentEff = normalizeClientReasoningEffort(cfg?.reasoningEffort, 'medium');
  const effectiveEff = resolveClientSupportedEffort(cfg?.effectiveReasoningEffort || agentEff, supported);
  const agentShort = getAgentMeta(pid).short;

  const tabsBox = $('effortAgentTabs');
  if (tabsBox) {
    const choices = getAdjustableEffortChoices();
    tabsBox.classList.toggle('hidden', choices.length <= 1);
    tabsBox.innerHTML = choices
      .map(
        (ag) =>
          `<button type="button" class="effort-agent-tab ${ag.id === pid ? 'active' : ''}" data-effort-agent="${escapeHtml(ag.id)}" title="切换调整 ${escapeHtml(ag.short)} 的思考强度">${renderAgentIcon(ag.id, 'xs')}<span>${escapeHtml(ag.short)}</span></button>`
      )
      .join('');
    tabsBox.querySelectorAll('[data-effort-agent]').forEach((tabBtn) => {
      tabBtn.onclick = (e) => {
        e.stopPropagation();
        state.effortInspectPluginId = tabBtn.dataset.effortAgent;
        renderEffortUI();
      };
    });
  }

  if ($('effortPopoverModelName')) {
    $('effortPopoverModelName').textContent = activeModel || '配置模型档位';
  }
  if ($('btnEffortOpenModelCfg')) {
    $('btnEffortOpenModelCfg').title = `${activeModel ? `${activeModel} · ` : ''}配置模型支持档位`;
  }
  state.effortSliderSupported = supported;

  renderEffortSliderStage(supported, effectiveEff);
  scheduleComposerResponsiveLayout();
}

renderEffortUI();

async function selectReasoningEffort(effort) {
  const pid = getInspectEffortPluginId();
  const clean = normalizeClientReasoningEffort(effort, 'medium');
  const cfg = getClientAgentConfig(pid);
  const activeModel = cfg?.model || '';
  const spec = cfg?.activeModelSpec || (activeModel ? cfg?.modelSpecs?.[activeModel] : null);
  const supported = normalizeClientSupportedEfforts(spec?.supportedReasoningEfforts);
  if (!supported.includes(clean)) {
    toast('当前模型未启用该思考档位', `可在配置面板中为 ${activeModel || pid} 勾选该档位`, 'warn');
    return;
  }
  const patch = { reasoningEffort: clean };
  if (activeModel && cfg?.modelSpecs?.[activeModel]?.reasoningEffort && cfg.modelSpecs[activeModel].reasoningEffort !== 'follow') {
    patch.modelSpecs = {
      ...cfg.modelSpecs,
      [activeModel]: { ...cfg.modelSpecs[activeModel], reasoningEffort: 'follow' }
    };
  }
  const res = await updateAgentModelWithFallback(pid, patch, { silentToast: true });
  syncActiveModelDisplay();
  renderEffortUI();
  if (!$('modelPopover')?.classList.contains('hidden')) {
    renderModelPopover($('modelFilterInput')?.value || '');
  }
  if (res.synced) {
    toast(
      '思考强度已更新',
      `${AGENT_META[pid]?.short || pid} ➔ ${REASONING_EFFORT_META[clean]?.label || clean}`
    );
  } else {
    toast(
      '本地已切换思考强度',
      '请重启 PC IDE 后端服务以同步生效至模型调用',
      'warn'
    );
  }
}

$('btnEffortPicker').onclick = (e) => {
  e.stopPropagation();
  const active = getActivePluginId();
  const choices = getAdjustableEffortChoices();
  state.effortInspectPluginId = choices.some((c) => c.id === active) ? active : choices[0]?.id || active;
  renderEffortUI();
  togglePopover('effortPopover');
};

$('effortPopover')?.addEventListener('click', (e) => e.stopPropagation());

$('btnEffortOpenModelCfg')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const targetPid = getInspectEffortPluginId();
  closeAllPopovers();
  openModelCardForPluginOrSettings(targetPid, { focusCurrentModel: true });
});

const effortSliderEl = $('effortSliderInput');
if (effortSliderEl) {
  const endSliderDrag = () => $('effortSliderControl')?.classList.remove('is-dragging');
  effortSliderEl.addEventListener('pointerdown', () => $('effortSliderControl')?.classList.add('is-dragging'));
  effortSliderEl.addEventListener('pointerup', endSliderDrag);
  effortSliderEl.addEventListener('pointercancel', endSliderDrag);
  effortSliderEl.addEventListener('blur', endSliderDrag);
  effortSliderEl.addEventListener('input', () => {
    const list = state.effortSliderSupported || VALID_CLIENT_REASONING_EFFORTS;
    const eff = list[Number(effortSliderEl.value)] || list[0];
    renderEffortSliderStage(list, eff);
  });
  effortSliderEl.addEventListener('change', () => {
    endSliderDrag();
    const list = state.effortSliderSupported || VALID_CLIENT_REASONING_EFFORTS;
    const eff = list[Number(effortSliderEl.value)] || list[0];
    selectReasoningEffort(eff);
  });
}

$('btnSpeedPicker').onclick = (e) => {
  e.stopPropagation();
  togglePopover('speedPopover');
};

$('speedPopover')?.addEventListener('click', (e) => e.stopPropagation());

const speedSliderEl = $('speedSliderInput');
if (speedSliderEl) {
  const endSpeedDrag = () => $('speedSliderControl')?.classList.remove('is-dragging');
  speedSliderEl.addEventListener('pointerdown', () => $('speedSliderControl')?.classList.add('is-dragging'));
  speedSliderEl.addEventListener('pointerup', endSpeedDrag);
  speedSliderEl.addEventListener('pointercancel', endSpeedDrag);
  speedSliderEl.addEventListener('blur', endSpeedDrag);
  speedSliderEl.addEventListener('input', () => {
    renderSpeedSliderStage(Number(speedSliderEl.value));
  });
  speedSliderEl.addEventListener('change', () => {
    endSpeedDrag();
    selectTaskConcurrency(Number(speedSliderEl.value), { closeMenu: false });
  });
}

function showNextApprovalModal() {
  if (state.activeApproval || state.approvalQueue.length === 0) return;
  const next = state.approvalQueue.shift();
  state.activeApproval = next;
  const agentMeta = AGENT_META[next.pluginId] || { short: next.pluginId || 'Agent' };
  const modeLabel = POLICY_META[normalizeClientPolicyMode(next.policyMode)]?.label || 'Request Review';
  $('approvalAgentBadge').textContent = `${agentMeta.short} · ${next.capability}`;
  $('approvalOperationTitle').textContent = `在 ${modeLabel} 策略下，「${agentMeta.short}」请求执行以下操作，是否允许？`;
  $('approvalDetailTarget').textContent = next.detail || next.operation || '--';
  $('modalApprovalRequest').classList.remove('hidden');
}

function enqueueApprovalRequest(req) {
  if (!req?.approvalId) return;
  state.approvalQueue.push(req);
  showNextApprovalModal();
}

async function respondToActiveApproval(approved, scope = 'once') {
  const current = state.activeApproval;
  if (!current) return;
  state.activeApproval = null;
  $('modalApprovalRequest').classList.add('hidden');
  if (approved && scope === 'session_chain') {
    const targetRoot = getPolicySessionKey(current.rootSessionId || current.sessionId);
    state.approvalQueue = state.approvalQueue.filter((item) => {
      const itemRoot = getPolicySessionKey(item.rootSessionId || item.sessionId);
      return !(
        (targetRoot && itemRoot === targetRoot) ||
        (current.sessionId && item.sessionId === current.sessionId)
      );
    });
    if (targetRoot) {
      if (state.policyStore.defaultMode === 'turbo') {
        delete state.policyStore.bySession[targetRoot];
      } else {
        state.policyStore.bySession[targetRoot] = 'turbo';
      }
      saveLocalPolicyStore(state.policyStore);
      renderPolicyUI();
    }
  }
  try {
    const res = await rpc(ACTIONS.POLICY_APPROVAL_RESPOND, {
      approvalId: current.approvalId,
      approved: Boolean(approved),
      scope
    });
    if (res?.policyState?.mode) {
      toast('已放行并切换为全链 Turbo 授权', '当前会话及下游 CLI/子分支将自动放行');
    }
  } catch (err) {
    toast('提交授权决定失败', err.message, 'warn');
  }
  showNextApprovalModal();
}

$('btnApprovalApprove').onclick = () => respondToActiveApproval(true, 'once');
$('btnApprovalApproveSession')?.addEventListener('click', () => respondToActiveApproval(true, 'session_chain'));
$('btnApprovalReject').onclick = () => respondToActiveApproval(false, 'once');

async function triggerManualReview(reviewerPluginId, sourceTaskId = null) {
  if (!state.activeSessionId || !reviewerPluginId) return;
  if (state.activeTaskId) {
    toast('当前有任务正在执行，请完成后再发起验收', '', 'warn');
    return;
  }
  try {
    await rpc(ACTIONS.TASK_REVIEW, {
      sessionId: state.activeSessionId,
      reviewerPluginId,
      sourceTaskId
    });
  } catch (err) {
    if (/Unknown action/i.test(err?.message || '')) {
      await switchAgentCmd(reviewerPluginId);
      await rpc(ACTIONS.TASK_DISPATCH, {
        sessionId: state.activeSessionId,
        pluginId: reviewerPluginId,
        prompt: `请作为验收 Agent（${formatAgentShort(reviewerPluginId)}）审查当前会话的产出与变更文件，并给出质量验收结论。`
      });
      toast('已兼容发起验收', '建议重启 PC IDE 后端服务以启用完整协同与验收接口', 'warn');
    } else {
      toast('发起验收失败', err.message, 'security');
    }
  }
}

function autoResizeOptionCustomInput() {
  const el = $('composerOptionCustomInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(36, Math.min(96, el.scrollHeight))}px`;
}

function updateComposerOptionFooterState() {
  const op = state.optionPopup;
  const submitBtn = $('btnOptionSubmit');
  const clearBtn = $('btnOptionClear');
  const hintEl = $('composerOptionHint');
  const modeBtn = $('btnOptionModeToggle');
  const customItem = $('composerOptionCustomItem');
  const customWrap = $('composerOptionCustomWrap');
  const cleanCustom = String(op.customText || '').trim();
  const count = op.selectedKeys.length + (op.customSelected && cleanCustom ? 1 : 0);
  const anyTouched = op.selectedKeys.length > 0 || op.customSelected || cleanCustom.length > 0;
  if (submitBtn) submitBtn.disabled = count === 0;
  if (clearBtn) clearBtn.classList.toggle('hidden', !anyTouched);
  if (modeBtn) {
    modeBtn.textContent = op.multiSelect ? '多选' : '单选';
    modeBtn.classList.toggle('is-multi', Boolean(op.multiSelect));
  }
  if (customItem) {
    customItem.classList.toggle('is-selected', Boolean(op.customSelected));
  }
  if (customWrap) {
    customWrap.classList.toggle('hidden', !op.customSelected);
  }
  if (hintEl) {
    if (op.customSelected && !cleanCustom && op.selectedKeys.length === 0) {
      hintEl.textContent = 'Enter 发送 · Shift+Enter 换行';
    } else if (count > 0) {
      hintEl.textContent = `已选 ${count} 项`;
    } else {
      hintEl.textContent = '';
    }
  }
}

function renderComposerOptionPopup() {
  const popup = $('composerOptionPopup');
  const collapsedBar = $('composerOptionCollapsedBar');
  if (!popup || !collapsedBar) return;
  const op = state.optionPopup;
  if (!op.parsed || !op.msgId || state.activeTaskId) {
    popup.classList.add('hidden');
    collapsedBar.classList.add('hidden');
    return;
  }
  if (op.collapsed) {
    popup.classList.add('hidden');
    collapsedBar.classList.remove('hidden');
    const collapsedQ = $('composerOptionCollapsedQuestion');
    if (collapsedQ) collapsedQ.textContent = op.parsed.question || '';
    return;
  }

  collapsedBar.classList.add('hidden');
  popup.classList.remove('hidden');

  const qEl = $('composerOptionQuestion');
  if (qEl) qEl.textContent = op.parsed.question || '请选择你的偏好';

  const listEl = $('composerOptionList');
  if (listEl) {
    listEl.innerHTML = '';
    for (const opt of op.parsed.options || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const selected = op.selectedKeys.includes(opt.key);
      btn.className = `composer-option-item${selected ? ' is-selected' : ''}`;
      btn.innerHTML = `
        <span class="opt-key">${escapeHtml(opt.key)}</span>
        <span class="opt-body">
          <span class="opt-title">${escapeHtml(opt.title)}</span>
          ${opt.description ? `<span class="opt-desc">${escapeHtml(opt.description)}</span>` : ''}
        </span>
      `;
      btn.onclick = () => {
        if (op.multiSelect) {
          const idx = op.selectedKeys.indexOf(opt.key);
          if (idx >= 0) op.selectedKeys.splice(idx, 1);
          else op.selectedKeys.push(opt.key);
        } else {
          const alreadyOnly = op.selectedKeys.length === 1 && op.selectedKeys[0] === opt.key && !op.customSelected;
          op.selectedKeys = alreadyOnly ? [] : [opt.key];
          op.customSelected = false;
        }
        renderComposerOptionPopup();
      };
      listEl.appendChild(btn);
    }
  }

  const customInput = $('composerOptionCustomInput');
  if (customInput && customInput.value !== op.customText) {
    customInput.value = op.customText || '';
  }
  updateComposerOptionFooterState();
  if (op.customSelected) {
    autoResizeOptionCustomInput();
  }
}

function syncComposerOptionPopup() {
  const op = state.optionPopup;
  if (!state.activeSessionId || state.activeTaskId || !Array.isArray(state.messages) || state.messages.length === 0) {
    op.parsed = null;
    op.msgId = null;
    renderComposerOptionPopup();
    return;
  }

  let latestChoiceMsg = null;
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const m = state.messages[i];
    if (!m) continue;
    if (m.role === 'user') break;
    if (m.role === 'assistant') {
      latestChoiceMsg = m;
      break;
    }
  }

  if (!latestChoiceMsg || !latestChoiceMsg.id || op.dismissedMsgIds.has(latestChoiceMsg.id)) {
    op.parsed = null;
    op.msgId = null;
    renderComposerOptionPopup();
    return;
  }

  const parsed = parseChoicePromptFromMessage(latestChoiceMsg.content, latestChoiceMsg.metadata || {});
  if (!parsed) {
    op.parsed = null;
    op.msgId = null;
    renderComposerOptionPopup();
    return;
  }

  if (op.msgId !== latestChoiceMsg.id) {
    op.msgId = latestChoiceMsg.id;
    op.parsed = parsed;
    op.multiSelect = Boolean(parsed.multiSelect);
    op.selectedKeys = [];
    op.customSelected = false;
    op.customText = '';
    op.collapsed = false;
  } else {
    op.parsed = parsed;
  }
  renderComposerOptionPopup();
}

async function submitComposerOptionPopup() {
  const op = state.optionPopup;
  if (!op.parsed) return;
  const answerText = formatChoicePromptAnswer({
    options: op.parsed.options,
    selectedKeys: op.selectedKeys,
    customSelected: op.customSelected,
    customText: op.customText
  });
  if (!answerText) {
    toast('请选择选项或填写内容', '至少选择一个选项或填写「其他（自由填写）」说明', 'warn');
    return;
  }
  const submittedMsgId = op.msgId;
  if (submittedMsgId) op.dismissedMsgIds.add(submittedMsgId);
  const ok = await dispatchPrompt({ overridePrompt: answerText });
  if (!ok && submittedMsgId) {
    op.dismissedMsgIds.delete(submittedMsgId);
    syncComposerOptionPopup();
  }
}

async function dispatchPrompt({ altAction = false, overridePrompt = null } = {}) {
  if (!state.activeSessionId) return false;
  if (isSessionIsolated(state.activeSession)) {
    toast('会话已开启隔绝保护', '禁止读取或篡改已隔绝会话', 'security');
    return false;
  }
  if (state.uploadingAttachmentCount > 0) {
    toast('附件上传中', '请等待图片/文件上传完成后再发送', 'warn');
    return false;
  }
  const isOverride = overridePrompt !== null && overridePrompt !== undefined;
  const prompt = (isOverride ? String(overridePrompt) : $('promptInput').value).trim();
  const pendingSnapshot = isOverride
    ? []
    : (Array.isArray(state.pendingAttachments) ? [...state.pendingAttachments] : []);
  if (!prompt && pendingSnapshot.length === 0) return false;

  if (state.activeTaskId) {
    const baseMode = state.generalPrefs?.busySendMode || 'queue';
    let effective = baseMode;
    if (altAction) {
      effective = baseMode === 'queue' ? 'interrupt' : baseMode === 'interrupt' ? 'queue' : 'interrupt';
    }
    if (effective === 'block') {
      toast('当前智能体繁忙', '已设为「禁止发送」，请等待当前任务完成或按 Ctrl/Cmd+Enter 中断发送', 'warn');
      return false;
    }
    if (effective === 'interrupt') {
      await rpc(ACTIONS.TASK_CANCEL, { taskId: state.activeTaskId }).catch(() => {});
    }
  }

  if (state.optionPopup?.msgId) {
    state.optionPopup.dismissedMsgIds.add(state.optionPopup.msgId);
    syncComposerOptionPopup();
  }

  if (!isOverride) {
    $('promptInput').value = '';
    autoResizePrompt();
  }
  const readyAttachments = pendingSnapshot.map(
    ({ id, sessionId, name, storedName, mimeType, kind, size, previewUrl, textExcerpt, truncated }) => ({
      id,
      sessionId,
      name,
      storedName,
      mimeType,
      kind,
      size,
      previewUrl,
      textExcerpt,
      truncated
    })
  );
  if (!isOverride) {
    clearPendingAttachments({ keepUrls: true });
  }

  const effectivePrompt = (!isOverride && prompt)
    ? composePromptWithActiveTemplates(prompt, state.promptTemplates)
    : prompt;

  const payload = {
    sessionId: state.activeSessionId,
    prompt: effectivePrompt,
    executionPolicy: getCurrentPolicyMode(),
    ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
    watchdog: getDefensePayload(state.defenseBreaker),
    ...(state.clientAssistant?.enabled
      ? {
          clientAssistant: {
            enabled: true,
            plannerPluginId: state.clientAssistant.plannerPluginId || 'codex'
          }
        }
      : {})
  };
  let showedAutoStatus = false;
  if (state.orchestration?.enabled) {
    const usesAuto =
      state.orchestration.masterPluginId === 'auto' ||
      (state.orchestration.workerPluginIds || []).includes('auto') ||
      state.orchestration.reviewerPluginId === 'auto';
    if (usesAuto && !state.activeTaskId && $('streamLiveBox')) {
      showedAutoStatus = true;
      resetLiveStreamPanels({ preserveExpanded: false });
      startStreamElapsedTimer(Date.now());
      setStreamActivitySummary('正在由已接入模型判断主/子 Agent 分工...');
      $('streamPctLabel').textContent = '路由中';
      $('streamLiveBox').classList.remove('hidden');
      upsertLiveStep({ kind: 'stage', label: '智能路由', detail: '正在分析任务并指派主/子/验收 Agent', status: 'running' });
    }
    payload.orchestration = {
      enabled: true,
      masterPluginId: state.orchestration.masterPluginId,
      workerPluginIds: [...state.orchestration.workerPluginIds],
      reviewerPluginId: state.orchestration.reviewerPluginId ?? null,
      concurrency: state.taskConcurrency
    };
  }
  let res;
  try {
    res = await rpc(ACTIONS.TASK_DISPATCH, payload);
    for (const att of pendingSnapshot) {
      if (att?.localPreviewUrl) {
        try {
          URL.revokeObjectURL(att.localPreviewUrl);
        } catch {}
      }
    }
  } catch (err) {
    if (showedAutoStatus && !state.activeTaskId) {
      stopStreamElapsedTimer();
      $('streamLiveBox')?.classList.add('hidden');
    }
    if (!isOverride && $('promptInput') && !$('promptInput').value.trim()) {
      $('promptInput').value = prompt;
      autoResizePrompt();
    }
    if (!isOverride && pendingSnapshot.length > 0 && state.pendingAttachments.length === 0) {
      state.pendingAttachments = pendingSnapshot;
      renderComposerAttachments();
    }
    toast('发送任务失败', err?.message || '请检查网络连接与 Agent 配置', 'security');
    return false;
  }
  // The client-assistant flow intentionally receives the orchestration settings so
  // it can publish a later development task, but its conversational response is
  // not an orchestrated task yet. Only warn when the backend actually returned a
  // non-assistant dispatch response without the orchestration contract.
  const deferredToClientAssistant = Boolean(res?.clientAssistant && !res?.autoPublished);
  const resumedExisting = Boolean(res?.resumedFromInterrupted);
  if (state.orchestration?.enabled && !res?.orchestration?.enabled && !deferredToClientAssistant && !resumedExisting) {
    toast('提示：当前后端尚未更新', '请重启 PC IDE 后端服务以启用主/子/验收协同编排调度', 'warn');
  }
  return true;
}

$('btnOptionCustomToggle')?.addEventListener('click', () => {
  const op = state.optionPopup;
  if (op.multiSelect) {
    op.customSelected = !op.customSelected;
  } else {
    const nextState = !op.customSelected;
    op.selectedKeys = [];
    op.customSelected = nextState;
  }
  renderComposerOptionPopup();
  if (op.customSelected) {
    requestAnimationFrame(() => $('composerOptionCustomInput')?.focus());
  }
});
$('btnOptionSubmit')?.addEventListener('click', submitComposerOptionPopup);
$('btnOptionClear')?.addEventListener('click', () => {
  state.optionPopup.selectedKeys = [];
  state.optionPopup.customSelected = false;
  state.optionPopup.customText = '';
  const el = $('composerOptionCustomInput');
  if (el) el.style.height = 'auto';
  renderComposerOptionPopup();
});
$('btnOptionModeToggle')?.addEventListener('click', () => {
  state.optionPopup.multiSelect = !state.optionPopup.multiSelect;
  if (!state.optionPopup.multiSelect && state.optionPopup.selectedKeys.length > 1) {
    state.optionPopup.selectedKeys = [state.optionPopup.selectedKeys[0]];
    state.optionPopup.customSelected = false;
  } else if (!state.optionPopup.multiSelect && state.optionPopup.selectedKeys.length >= 1 && state.optionPopup.customSelected) {
    state.optionPopup.customSelected = false;
  }
  renderComposerOptionPopup();
});
$('btnOptionCollapse')?.addEventListener('click', () => {
  state.optionPopup.collapsed = true;
  renderComposerOptionPopup();
});
$('btnOptionExpand')?.addEventListener('click', () => {
  state.optionPopup.collapsed = false;
  renderComposerOptionPopup();
});
const dismissComposerOptions = () => {
  if (state.optionPopup.msgId) {
    state.optionPopup.dismissedMsgIds.add(state.optionPopup.msgId);
  }
  syncComposerOptionPopup();
};
$('btnOptionClose')?.addEventListener('click', dismissComposerOptions);
$('btnOptionCollapsedClose')?.addEventListener('click', dismissComposerOptions);
$('composerOptionCustomInput')?.addEventListener('input', (e) => {
  state.optionPopup.customText = e.target.value;
  autoResizeOptionCustomInput();
  updateComposerOptionFooterState();
});
$('composerOptionCustomInput')?.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitComposerOptionPopup();
  }
});

$('btnDispatchTask').onclick = (e) => {
  const hasInput = Boolean(
    $('promptInput')?.value?.trim() ||
    (Array.isArray(state.pendingAttachments) && state.pendingAttachments.length > 0)
  );
  if (!hasInput) {
    $('promptInput')?.focus();
    return;
  }
  dispatchPrompt({ altAction: Boolean(e.ctrlKey || e.metaKey) });
};
$('promptInput').addEventListener('input', autoResizePrompt);
$('promptInput').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    dispatchPrompt({ altAction: Boolean(e.ctrlKey || e.metaKey) });
  }
});
syncComposerSendButtons();

$('btnCancelTask').onclick = async () => {
  const targetTaskId = state.activeTaskId;
  if (!targetTaskId) return;
  try {
    const res = await rpc(ACTIONS.TASK_CANCEL, { taskId: targetTaskId });
    if (
      (res?.cancelled || ['cancelled', 'completed', 'failed'].includes(res?.status)) &&
      state.activeTaskId === targetTaskId
    ) {
      stopWatchdogRuntime();
      state.activeTaskId = null;
      $('streamLiveBox')?.classList.add('hidden');
      syncComposerSendButtons();
      if (res?.orphaned) {
        toast('已清理卡住的历史任务', '原执行进程已退出，可重新发送任务');
      }
    }
  } catch (err) {
    toast('中止任务失败', err?.message || '请稍后重试', 'warn');
  }
};

function renderComposerBarMoreMenu() {
  const box = $('composerBarMorePopover');
  if (!box) return;
  const keys = Array.isArray(state.foldedComposerBottom) ? state.foldedComposerBottom : [];
  if (keys.length === 0) {
    box.innerHTML = '';
    box.classList.add('hidden');
    return;
  }

  const effText = ($('activeEffortLabel')?.textContent || '思考').replace(/^思考\s*·\s*/, '');
  const speedSnap = getLiveConcurrencySnapshot();
  const spdText = speedSnap.isBusy
    ? (speedSnap.queuedCount > 0
        ? `${speedSnap.activeConcurrency}/${speedSnap.limit} · 排${speedSnap.queuedCount}`
        : `${speedSnap.activeConcurrency}/${speedSnap.limit}`)
    : `${speedSnap.limit}x`;
  const polText = $('activePolicyLabel')?.textContent || 'Auto';
  const defActiveCount = getActiveDefenseCount(state.defenseBreaker);
  const defEnabled = defActiveCount > 0;

  const itemDefs = {
    effort: {
      icon: '💡',
      label: '思考强度',
      val: effText,
      valCls: '',
      onClick: () => {
        renderEffortUI();
        togglePopover('effortPopover');
      }
    },
    speed: {
      icon: '⚡',
      label: speedSnap.isBusy ? '实时并发' : '并发速度',
      val: spdText,
      valCls: speedSnap.isBusy || state.taskConcurrency >= 4 ? 'is-on' : '',
      onClick: () => {
        renderSpeedUI();
        togglePopover('speedPopover');
      }
    },
    policy: {
      icon: '🛡',
      label: '执行策略',
      val: polText,
      valCls: '',
      onClick: () => {
        renderPolicyUI();
        togglePopover('policyPopover');
      }
    },
    defense: {
      icon: '🛡⚡',
      label: '破解防御',
      val: defEnabled ? `已开 ${defActiveCount} 项` : '已关闭',
      valCls: defEnabled ? 'is-on' : '',
      onToggleVal: () => {
        state.defenseBreaker.enabled = !state.defenseBreaker.enabled;
        if (
          state.defenseBreaker.enabled &&
          !state.defenseBreaker.antiStall &&
          !state.defenseBreaker.antiGptDefensive &&
          !state.defenseBreaker.antiDsOverthink
        ) {
          state.defenseBreaker.antiStall = true;
          state.defenseBreaker.antiGptDefensive = true;
          state.defenseBreaker.antiDsOverthink = true;
        }
        saveDefenseBreakerConfig();
        renderDefenseBreakerUi();
        renderComposerBarMoreMenu();
      },
      onClick: () => {
        renderDefenseBreakerUi();
        togglePopover('defenseBreakerPopover');
      }
    }
  };

  box.innerHTML = '<div class="ctx-pop-head">已收纳功能</div>';
  for (const k of keys) {
    const def = itemDefs[k];
    if (!def) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'composer-more-item';
    btn.innerHTML = `
      <span class="composer-more-item-left"><span>${def.icon}</span><span>${escapeHtml(def.label)}</span></span>
      <span class="composer-more-item-right"><span class="composer-more-val ${def.valCls}" ${def.onToggleVal ? 'data-more-toggle="1" title="点击快速切换开关"' : ''}>${escapeHtml(def.val)}</span><span>›</span></span>
    `;
    btn.onclick = (e) => {
      e.stopPropagation();
      if (def.onToggleVal && e.target.closest('[data-more-toggle]')) {
        def.onToggleVal();
        return;
      }
      def.onClick();
    };
    box.appendChild(btn);
  }
}

function renderComposerCtxMoreMenu() {
  const box = $('composerCtxMorePopover');
  if (!box) return;
  const keys = Array.isArray(state.foldedComposerCtx) ? state.foldedComposerCtx : [];
  if (keys.length === 0) {
    box.innerHTML = '';
    box.classList.add('hidden');
    return;
  }

  const orch = state.orchestration || {};
  const orchOn = Boolean(orch.enabled);
  const hostLabel = $('composerHostLabel')?.textContent || '本机电脑';

  const itemDefs = {
    host: {
      icon: '🖥',
      label: '执行节点',
      val: hostLabel,
      valCls: state.connected ? 'is-on' : 'is-warn',
      onClick: () => togglePopover('composerHostPopover')
    },
    orch: {
      icon: '🔀',
      label: 'Agent / 主/子协同',
      val: orchOn
        ? `${formatAgentShort(orch.masterPluginId)}→${(orch.workerPluginIds || []).map(formatAgentShort).join('+')}`
        : `单:${formatAgentShort(state.activeSession?.activePluginId || orch.singlePluginId || 'dsh')}`,
      valCls: orchOn ? 'is-on' : '',
      onToggleVal: () => {
        state.orchestration.v = 2;
        state.orchestration.enabled = !state.orchestration.enabled;
        state.orchestration.userExplicitlyDisabled = !state.orchestration.enabled;
        saveOrchConfig();
        renderOrchControls();
        renderComposerCtxMoreMenu();
      },
      onClick: () => {
        renderOrchControls();
        togglePopover('composerOrchPopover');
      }
    }
  };

  box.innerHTML = '<div class="ctx-pop-head">已收纳上下文与协同</div>';
  for (const k of keys) {
    const def = itemDefs[k];
    if (!def) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'composer-more-item';
    btn.innerHTML = `
      <span class="composer-more-item-left"><span>${def.icon}</span><span>${escapeHtml(def.label)}</span></span>
      <span class="composer-more-item-right"><span class="composer-more-val ${def.valCls}" ${def.onToggleVal ? 'data-more-toggle="1" title="点击快速切换开关"' : ''}>${escapeHtml(def.val)}</span><span>›</span></span>
    `;
    btn.onclick = (e) => {
      e.stopPropagation();
      if (def.onToggleVal && e.target.closest('[data-more-toggle]')) {
        def.onToggleVal();
        return;
      }
      def.onClick();
    };
    box.appendChild(btn);
  }
}

function syncComposerResponsiveLayout() {
  const outer = $('composerOuter');
  if (!outer || outer.clientWidth <= 0) return;

  const w = outer.clientWidth;
  outer.classList.toggle('is-compact', w < 680);
  outer.classList.toggle('is-narrow', w < 500);
  outer.classList.toggle('is-xs', w < 380);

  // 1. Bottom bar adaptive folding
  const bottomOrder = [
    { key: 'effort', wrapId: 'barWrapEffort' },
    { key: 'speed', wrapId: 'barWrapSpeed' },
    { key: 'policy', wrapId: 'barWrapPolicy' },
    { key: 'defense', wrapId: 'barWrapDefense' }
  ];
  for (const item of bottomOrder) {
    $(item.wrapId)?.classList.remove('is-folded-control');
  }
  const barMoreWrap = $('composerBarMoreWrap');
  barMoreWrap?.classList.add('hidden');

  const bar = $('composerBar');
  const barLeft = $('composerBarLeft');
  const barRight = $('composerBarRight');
  const foldedBottom = [];

  const hasBottomOverflow = () => {
    if (!bar || !barLeft || !barRight) return false;
    const barRect = bar.getBoundingClientRect();
    const padRight = parseFloat(getComputedStyle(bar).paddingRight) || 0;
    const maxRight = barRect.right - padRight + 1;
    const lRect = barLeft.getBoundingClientRect();
    const rRect = barRight.getBoundingClientRect();
    if (rRect.right > maxRight) return true;
    if (lRect.right + 4 > rRect.left) return true;
    for (const child of barLeft.children) {
      if (child.classList.contains('hidden')) continue;
      const cRect = child.getBoundingClientRect();
      if (cRect.width > 0 && cRect.right + 4 > rRect.left) return true;
    }
    const modelNameEl = $('activeModelName');
    if (
      w > 300 &&
      modelNameEl &&
      modelNameEl.scrollWidth > modelNameEl.clientWidth + 1 &&
      modelNameEl.getBoundingClientRect().width < 46
    ) {
      return true;
    }
    return false;
  };

  for (const item of bottomOrder) {
    if (!hasBottomOverflow()) break;
    const wrap = $(item.wrapId);
    if (!wrap) continue;
    wrap.classList.add('is-folded-control');
    foldedBottom.push(item.key);
    barMoreWrap?.classList.remove('hidden');
  }

  state.foldedComposerBottom = foldedBottom;
  if ($('composerBarMoreCount')) {
    $('composerBarMoreCount').textContent = foldedBottom.length ? String(foldedBottom.length) : '';
  }
  $('btnComposerBarMore')?.classList.toggle(
    'has-active-feature',
    foldedBottom.includes('defense') && Boolean(state.defenseBreaker?.enabled)
  );
  renderComposerBarMoreMenu();

  // 2. Top context bar: never fold into ···, allow clean CSS wrapping when narrow
  for (const wrapId of ['ctxWrapHost', 'ctxWrapOrch']) {
    $(wrapId)?.classList.remove('is-folded-control');
  }
  $('composerCtxMoreWrap')?.classList.add('hidden');
  $('ctxBarSep')?.classList.remove('is-sep-hidden');
  state.foldedComposerCtx = [];
  if ($('ctxBarMoreCount')) {
    $('ctxBarMoreCount').textContent = '';
  }
  $('btnCtxBarMore')?.classList.remove('has-active-feature');
  renderComposerCtxMoreMenu();
}

function scheduleComposerResponsiveLayout() {
  if (state.composerLayoutRaf) return;
  state.composerLayoutRaf = requestAnimationFrame(() => {
    state.composerLayoutRaf = null;
    syncComposerResponsiveLayout();
  });
}

$('btnComposerBarMore')?.addEventListener('click', (e) => {
  e.stopPropagation();
  renderComposerBarMoreMenu();
  togglePopover('composerBarMorePopover');
});
$('composerBarMorePopover')?.addEventListener('click', (e) => e.stopPropagation());

$('btnCtxBarMore')?.addEventListener('click', (e) => {
  e.stopPropagation();
  renderComposerCtxMoreMenu();
  togglePopover('composerCtxMorePopover');
});
$('composerCtxMorePopover')?.addEventListener('click', (e) => e.stopPropagation());

if (typeof ResizeObserver !== 'undefined') {
  if ($('composerOuter')) {
    const composerRo = new ResizeObserver(() => scheduleComposerResponsiveLayout());
    composerRo.observe($('composerOuter'));
  }
  const centerArea = document.querySelector('.center-area');
  if (centerArea) {
    const centerRo = new ResizeObserver(() => syncCenterResponsiveClasses());
    centerRo.observe(centerArea);
  }
}
window.addEventListener('resize', () => {
  scheduleResponsiveLayout();
  scheduleComposerResponsiveLayout();
});
syncCenterResponsiveClasses();
scheduleComposerResponsiveLayout();

// --- Standalone Quick Chat (Pure Q&A Floating Window) ---
const QUICK_CHAT_STORAGE_KEY = 'dsh_quick_chat_history_v1';

function loadQuickChatHistory() {
  try {
    const raw = localStorage.getItem(QUICK_CHAT_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((m) => m && (m.role === 'user' || m.role === 'assistant')).slice(-40)
      : [];
  } catch {
    return [];
  }
}

function saveQuickChatHistory(list) {
  try {
    localStorage.setItem(QUICK_CHAT_STORAGE_KEY, JSON.stringify((list || []).slice(-40)));
  } catch {}
}

state.quickChat = {
  open: false,
  streamingChatId: null,
  preferredAgentId: '',
  messages: loadQuickChatHistory()
};

function renderQuickChatModelOptions() {
  const sel = $('quickChatModelSelect');
  if (!sel) return;
  const prev = state.quickChat.preferredAgentId || sel.value || '';
  const entries = [];
  const seen = new Set();
  const order = ['assistant', 'dsh', 'codex', 'zcode', ...Object.keys(state.agentModels || {})];
  for (const pid of order) {
    if (!pid || pid === 'auto' || seen.has(pid)) continue;
    seen.add(pid);
    const cfg = getClientAgentConfig(pid);
    if (!cfg?.model || !cfg?.baseUrl) continue;
    const label = pid === 'assistant' ? `助手 · ${cfg.model}` : `${getAgentMeta(pid).short} · ${cfg.model}`;
    entries.push({ pid, label });
  }
  sel.innerHTML = [
    '<option value="">自动复用可用模型</option>',
    ...entries.map((e) => `<option value="${escapeHtml(e.pid)}">${escapeHtml(e.label)}</option>`)
  ].join('');
  if (prev && entries.some((e) => e.pid === prev)) {
    sel.value = prev;
    state.quickChat.preferredAgentId = prev;
  } else {
    sel.value = '';
    state.quickChat.preferredAgentId = '';
  }
}

function renderQuickChatSourcesHtml(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const valid = sources.filter((s) => s?.url && /^https?:\/\//i.test(String(s.url))).slice(0, 6);
  if (valid.length === 0) return '';
  const chips = valid
    .map(
      (s, i) =>
        `<a class="quick-chat-source-chip" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(s.title || s.url)}">[${i + 1}] ${escapeHtml(s.title || s.url)}</a>`
    )
    .join('');
  return `<div class="quick-chat-sources">${chips}</div>`;
}

function renderQuickChatMessages() {
  const box = $('quickChatMessages');
  const empty = $('quickChatEmpty');
  if (!box) return;
  const msgs = state.quickChat.messages || [];
  box.querySelectorAll('.quick-chat-msg').forEach((el) => el.remove());
  if (empty) empty.classList.toggle('hidden', msgs.length > 0);
  for (const m of msgs) {
    const div = document.createElement('div');
    div.className = `quick-chat-msg ${m.role === 'user' ? 'is-user' : 'is-ai'}`;
    if (m.id) div.dataset.qchatId = m.id;
    if (m.role === 'user') {
      div.textContent = String(m.content || '');
    } else {
      const modelTag = m.model && m.model !== 'offline-notice' ? `<div class="quick-chat-meta">${escapeHtml(m.model)}</div>` : '';
      const statusText = m.statusText || '正在思考...';
      const bodyText = m.content
        ? renderMarkdownLite(m.content)
        : `<span class="quick-chat-status-line">${renderStreamStepIcon('running')}<span>${escapeHtml(statusText)}</span></span>`;
      const sourcesHtml = m.content ? renderQuickChatSourcesHtml(m.sources) : '';
      div.innerHTML = `${modelTag}<div class="md-body">${bodyText}</div>${sourcesHtml}`;
    }
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

function updateQuickChatStatus(chatId, statusText) {
  if (!chatId || !statusText) return;
  const target = (state.quickChat.messages || []).find((m) => m.id === chatId && m.role === 'assistant');
  if (!target || target.content) return;
  target.statusText = String(statusText);
  const el = $('quickChatMessages')?.querySelector(`.quick-chat-msg[data-qchat-id="${CSS.escape(chatId)}"] .md-body`);
  if (el) {
    el.innerHTML = `<span class="quick-chat-status-line">${renderStreamStepIcon('running')}<span>${escapeHtml(target.statusText)}</span></span>`;
  }
}

function appendQuickChatDelta(chatId, delta) {
  if (!chatId || !delta) return;
  const target = (state.quickChat.messages || []).find((m) => m.id === chatId && m.role === 'assistant');
  if (!target) return;
  target.content = `${target.content || ''}${delta}`;
  const el = $('quickChatMessages')?.querySelector(`.quick-chat-msg[data-qchat-id="${CSS.escape(chatId)}"] .md-body`);
  if (el) {
    el.innerHTML = renderMarkdownLite(target.content);
    $('quickChatMessages').scrollTop = $('quickChatMessages').scrollHeight;
  } else {
    renderQuickChatMessages();
  }
}

function syncQuickChatControls() {
  const isBusy = Boolean(state.quickChat.streamingChatId);
  if ($('btnQuickChatSend')) $('btnQuickChatSend').disabled = isBusy;
  $('btnQuickChatStop')?.classList.toggle('hidden', !isBusy);
}

function setQuickChatOpen(open) {
  const next = Boolean(open);
  state.quickChat.open = next;
  $('quickChatWindow')?.classList.toggle('hidden', !next);
  $('btnOpenQuickChat')?.classList.toggle('active', next);
  $('btnOpenQuickChat')?.setAttribute('aria-expanded', next ? 'true' : 'false');
  if (next) {
    renderQuickChatModelOptions();
    renderQuickChatMessages();
    syncQuickChatControls();
    setTimeout(() => $('quickChatInput')?.focus(), 20);
  }
}

function resizeQuickChatInput() {
  const el = $('quickChatInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(110, Math.max(32, el.scrollHeight))}px`;
}

async function sendQuickChatMessage() {
  if (state.quickChat.streamingChatId) return;
  const input = $('quickChatInput');
  const prompt = String(input?.value || '').trim();
  if (!prompt) return;

  const historySnapshot = (state.quickChat.messages || [])
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content }));

  const chatId = `qchat-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
  state.quickChat.messages.push({ id: `${chatId}-u`, role: 'user', content: prompt });
  state.quickChat.messages.push({ id: chatId, role: 'assistant', content: '', model: '' });
  state.quickChat.streamingChatId = chatId;
  input.value = '';
  resizeQuickChatInput();
  saveQuickChatHistory(state.quickChat.messages);
  renderQuickChatMessages();
  syncQuickChatControls();

  try {
    const res = await rpc(
      ACTIONS.QUICK_CHAT_ASK || 'quickChat.ask',
      {
        chatId,
        prompt,
        history: historySnapshot,
        preferredAgentId: state.quickChat.preferredAgentId || null,
        webSearch: true
      },
      120000
    );
    const aiMsg = state.quickChat.messages.find((m) => m.id === chatId && m.role === 'assistant');
    if (aiMsg) {
      aiMsg.content = res?.content || aiMsg.content || '（未返回文本内容）';
      aiMsg.model = res?.model || '';
      aiMsg.sources = Array.isArray(res?.sources) ? res.sources : [];
    }
  } catch (err) {
    const aiMsg = state.quickChat.messages.find((m) => m.id === chatId && m.role === 'assistant');
    if (aiMsg && !aiMsg.content) {
      aiMsg.content = `请求失败：${err?.message || '请稍后重试'}`;
    } else if (aiMsg) {
      aiMsg.content += `\n\n> 已中断：${err?.message || '用户取消'}`;
    }
  } finally {
    state.quickChat.streamingChatId = null;
    saveQuickChatHistory(state.quickChat.messages);
    renderQuickChatMessages();
    syncQuickChatControls();
    $('quickChatInput')?.focus();
  }
}

$('btnOpenQuickChat')?.addEventListener('click', () => {
  setQuickChatOpen(!state.quickChat.open);
});
$('btnQuickChatClose')?.addEventListener('click', () => setQuickChatOpen(false));
$('btnQuickChatClear')?.addEventListener('click', () => {
  if (state.quickChat.streamingChatId) {
    rpc(ACTIONS.QUICK_CHAT_CANCEL || 'quickChat.cancel', { chatId: state.quickChat.streamingChatId }).catch(() => {});
    state.quickChat.streamingChatId = null;
  }
  state.quickChat.messages = [];
  saveQuickChatHistory([]);
  renderQuickChatMessages();
  syncQuickChatControls();
});
$('quickChatModelSelect')?.addEventListener('change', (e) => {
  state.quickChat.preferredAgentId = String(e.target?.value || '');
});
$('btnQuickChatSend')?.addEventListener('click', sendQuickChatMessage);
$('btnQuickChatStop')?.addEventListener('click', () => {
  const cid = state.quickChat.streamingChatId;
  if (!cid) return;
  rpc(ACTIONS.QUICK_CHAT_CANCEL || 'quickChat.cancel', { chatId: cid }).catch(() => {});
});
$('quickChatInput')?.addEventListener('input', resizeQuickChatInput);
$('quickChatInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendQuickChatMessage();
  } else if (e.key === 'Escape') {
    setQuickChatOpen(false);
  }
});

// Lightweight header drag for floating Chat window
(() => {
  const win = $('quickChatWindow');
  const head = $('quickChatHeader');
  if (!win || !head) return;
  let dragging = null;
  head.addEventListener('mousedown', (e) => {
    if (e.target.closest('button, select, option')) return;
    const rect = win.getBoundingClientRect();
    dragging = { offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top };
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const maxLeft = Math.max(8, window.innerWidth - win.offsetWidth - 8);
    const maxTop = Math.max(8, window.innerHeight - win.offsetHeight - 8);
    const nextLeft = Math.max(8, Math.min(maxLeft, e.clientX - dragging.offsetX));
    const nextTop = Math.max(46, Math.min(maxTop, e.clientY - dragging.offsetY));
    win.style.left = `${nextLeft}px`;
    win.style.top = `${nextTop}px`;
    win.style.right = 'auto';
  });
  window.addEventListener('mouseup', () => {
    dragging = null;
  });
})();

// --- Latest-Turn Rollback to Input Box ---
let pendingRollbackPreview = null;

function closeRollbackConfirmModal() {
  $('rollbackConfirmModal')?.classList.add('hidden');
  pendingRollbackPreview = null;
}

function openRollbackConfirmModal(preview) {
  pendingRollbackPreview = preview;
  const modal = $('rollbackConfirmModal');
  const summaryEl = $('rollbackSummaryText');
  const noteEl = $('rollbackRunningNote');
  const filesEl = $('rollbackFilesList');
  const checkWrap = $('rollbackRestoreFilesWrap');
  const chkRestore = $('chkRollbackRestoreFiles');
  if (!modal || !summaryEl || !filesEl || !checkWrap || !chkRestore) return;

  const fileCount = Number(preview.changedFileCount || 0);
  const childCount = Number(preview.spawnedChildCount || 0);
  const parts = [];
  if (fileCount > 0) parts.push(`同步涉及 ${fileCount} 个工作区文件改动`);
  if (childCount > 0) parts.push(`包含 ${childCount} 个已派发子分支会话`);
  summaryEl.textContent =
    parts.length > 0
      ? `本轮任务${parts.join('，并')}。确认回退后将撤回本轮对话与上下文，并将原内容填回输入框以便修改。`
      : '确认回退本轮任务到输入框修改后重新发送？';

  if (noteEl) {
    if (preview.isRunning || (preview.unrecoverablePaths || []).length > 0) {
      const notes = [];
      if (preview.isRunning) {
        notes.push(`检测到 ${preview.runningTaskCount || 1} 个关联任务仍在运行，回退时将先自动中止。`);
      }
      if ((preview.unrecoverablePaths || []).length > 0) {
        notes.push(`另有 ${preview.unrecoverablePaths.length} 个超大文件未缓存快照内容，将跳过覆盖。`);
      }
      noteEl.textContent = notes.join(' ');
      noteEl.classList.remove('hidden');
    } else {
      noteEl.classList.add('hidden');
      noteEl.textContent = '';
    }
  }

  const changedFiles = Array.isArray(preview.changedFiles) ? preview.changedFiles : [];
  if (changedFiles.length > 0) {
    const actionLabelMap = { created: '删除新增', modified: '还原修改', deleted: '恢复删除' };
    filesEl.innerHTML = changedFiles
      .map((item) => {
        const cls =
          item.action === 'created' ? 'is-created' : item.action === 'deleted' ? 'is-deleted' : 'is-modified';
        const tag = item.restorable === false ? '跳过(过大)' : actionLabelMap[item.action] || item.action;
        return `<div class="rollback-file-row"><span class="rollback-file-path" title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</span><span class="rollback-file-tag ${cls}">${escapeHtml(tag)}</span></div>`;
      })
      .join('');
    filesEl.classList.remove('hidden');
    checkWrap.classList.remove('hidden');
    chkRestore.checked = true;
  } else {
    filesEl.innerHTML = '';
    filesEl.classList.add('hidden');
    checkWrap.classList.add('hidden');
    chkRestore.checked = true;
  }

  modal.classList.remove('hidden');
}

async function executeRollbackLastTurn(messageId, restoreFiles = true) {
  if (!state.activeSessionId || state._rollbackInFlight) return;
  state._rollbackInFlight = true;
  try {
    const res = await rpc(ACTIONS.SESSION_ROLLBACK_LAST_TURN, {
      sessionId: state.activeSessionId,
      messageId,
      restoreFiles
    });

    stopTaskStaleMonitor();
    stopStreamElapsedTimer();
    stopWatchdogRuntime();
    state.activeTaskId = null;
    state.queuedTasks = [];
    state.liveTask = null;
    state.streamDetailsExpanded = false;
    $('streamLiveBox')?.classList.add('hidden');
    renderComposerQueueBar();

    await selectSession(state.activeSessionId, { userInitiated: false });

    const restoredCount = Array.isArray(res?.restoredFiles) ? res.restoredFiles.length : 0;
    const skippedCount = Array.isArray(res?.skippedFiles) ? res.skippedFiles.length : 0;
    if (restoredCount > 0) {
      loadFileTree();
      renderOutputFilesPanel();
    }

    const inputEl = $('promptInput');
    if (inputEl) {
      inputEl.value = String(res?.promptText || '');
      autoResizePrompt();
      inputEl.focus();
      const len = inputEl.value.length;
      try {
        inputEl.setSelectionRange(len, len);
      } catch {}
    }

    state.pendingAttachments = Array.isArray(res?.attachments) ? res.attachments : [];
    renderComposerAttachments();

    const detailParts = [];
    if (restoredCount > 0) detailParts.push(`已还原 ${restoredCount} 个工作区文件`);
    if (skippedCount > 0) detailParts.push(`跳过 ${skippedCount} 个无法还原的大文件`);
    toast(
      '已回退到输入框',
      detailParts.length > 0 ? detailParts.join('，') : '请修改内容后按 Enter 重新发送'
    );
  } catch (err) {
    toast('回退失败', err?.message || '请稍后重试', 'security');
  } finally {
    state._rollbackInFlight = false;
  }
}

async function handleRollbackLastTurnClick(msg, btnEl = null) {
  if (!state.activeSessionId || !msg?.id || state._rollbackInFlight) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const preview = await rpc(ACTIONS.SESSION_ROLLBACK_PREVIEW, {
      sessionId: state.activeSessionId,
      messageId: msg.id
    });
    if (!preview?.needsConfirm) {
      await executeRollbackLastTurn(preview?.messageId || msg.id, true);
      return;
    }
    openRollbackConfirmModal(preview);
  } catch (err) {
    toast('无法回退', err?.message || '仅支持回退最近一条用户消息', 'warn');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

$('btnCloseRollbackModal')?.addEventListener('click', closeRollbackConfirmModal);
$('btnCancelRollbackConfirm')?.addEventListener('click', closeRollbackConfirmModal);
$('rollbackConfirmModal')?.addEventListener('click', (e) => {
  if (e.target === $('rollbackConfirmModal')) closeRollbackConfirmModal();
});
$('btnConfirmRollbackExec')?.addEventListener('click', async () => {
  const preview = pendingRollbackPreview;
  if (!preview) {
    closeRollbackConfirmModal();
    return;
  }
  const restoreFiles = $('chkRollbackRestoreFiles')?.checked !== false;
  closeRollbackConfirmModal();
  await executeRollbackLastTurn(preview.messageId, restoreFiles);
});

const CLIENT_DIAG_WINDOW_MS = 5 * 60 * 1000;
const CLIENT_ERROR_DEDUPE_MS = 5 * 60 * 1000;
const CLIENT_BENIGN_RPC_CODES = new Set([
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'TASK_CANCELLED',
  'ABORT_ERR',
  'FORBIDDEN'
]);
const clientErrorDedupeMap = new Map();

function sanitizeClientDiagText(raw) {
  return String(raw || '')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s:"']+/gi, '<HOME>')
    .replace(/(\/(?:Users|home)\/)[^/\s:"']+/g, '<HOME>')
    .replace(/\b(?:sk|pk|rk|ak|ghp|gho|xoxb)-[A-Za-z0-9_-]{6,}\b/g, '<REDACTED_KEY>')
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <REDACTED>')
    .slice(0, 600);
}

function getShortUserAgent() {
  const ua = String(navigator.userAgent || '');
  const match = ua.match(/(Edg|Chrome|Firefox|Electron)\/[\d.]+/i);
  return match ? match[0] : (navigator.platform || 'browser');
}

function pruneRecentClientErrors(now = Date.now()) {
  const cutoff = now - CLIENT_DIAG_WINDOW_MS;
  state.recentClientErrors = (state.recentClientErrors || []).filter((e) => e.ts >= cutoff).slice(-50);
  return state.recentClientErrors;
}

function syncFeedbackButtonIndicator() {
  const dot = $('composerFeedbackDot');
  const btn = $('btnComposerFeedback');
  const clientCount = pruneRecentClientErrors().length;
  const backendCount = Number(state.telemetryConfig?.recentErrorCount || 0);
  const hasRecent = clientCount > 0 || backendCount > 0;
  dot?.classList.toggle('hidden', !hasRecent);
  if (btn) {
    btn.title = hasRecent
      ? '反馈软件问题（检测到近 5 分钟有异常日志，点击可预览后提交）'
      : '反馈软件问题（仅收集近 5 分钟脱敏运行报错，不采集代码、对话与密钥）';
  }
}

function recordClientDiagnosticError({ category = 'ui_runtime', code = 'FRONTEND_ERROR', module = 'pc-web', message = '', stack = '', meta = {} } = {}) {
  const now = Date.now();
  const cleanMsg = sanitizeClientDiagText(message || 'Unknown frontend error');
  const cleanStack = sanitizeClientDiagText(stack || '');
  const cleanCode = sanitizeClientDiagText(code || 'FRONTEND_ERROR').slice(0, 64);
  const evt = {
    id: `fe-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
    ts: now,
    source: 'frontend',
    level: 'error',
    category: String(category || 'ui_runtime').slice(0, 32),
    code: cleanCode,
    module: sanitizeClientDiagText(module || 'pc-web').slice(0, 80),
    message: cleanMsg,
    stack: cleanStack,
    meta: meta && typeof meta === 'object' ? { ...meta } : {}
  };
  pruneRecentClientErrors(now);
  state.recentClientErrors.push(evt);
  syncFeedbackButtonIndicator();

  if (state.ws?.readyState === 1 && !CLIENT_BENIGN_RPC_CODES.has(cleanCode)) {
    const fp = `${evt.category}|${evt.code}|${evt.module}|${evt.message.slice(0, 100)}`;
    const prevTs = clientErrorDedupeMap.get(fp) || 0;
    if (now - prevTs >= CLIENT_ERROR_DEDUPE_MS) {
      clientErrorDedupeMap.set(fp, now);
      rpc(ACTIONS.TELEMETRY_REPORT_FRONTEND_ERROR, {
        ts: evt.ts,
        category: evt.category,
        code: evt.code,
        module: evt.module,
        message: evt.message,
        stack: evt.stack,
        meta: evt.meta
      })
        .then((res) => {
          if (res?.config) {
            state.telemetryConfig = res.config;
            syncFeedbackButtonIndicator();
          }
        })
        .catch(() => {});
    }
  }
}

async function loadTelemetryConfig() {
  try {
    const cfg = await rpc(ACTIONS.TELEMETRY_GET_CONFIG);
    if (cfg && typeof cfg === 'object') {
      state.telemetryConfig = cfg;
      if ($('prefAutoReportErrors')) {
        $('prefAutoReportErrors').checked = cfg.autoReportErrors !== false;
      }
      syncFeedbackButtonIndicator();
    }
  } catch {}
}

function getFeedbackCategoryFromUi() {
  const active = document.querySelector('#feedbackCategoryList .beta-cat-chip.active');
  return active?.dataset?.feedbackCat || state.betaFeedback?.category || 'crash';
}

async function refreshBetaFeedbackPreview() {
  const modal = $('modalBetaFeedback');
  if (!modal || modal.classList.contains('hidden')) return;
  const summaryEl = $('feedbackDiagSummary');
  const preEl = $('feedbackPreviewJson');
  const category = getFeedbackCategoryFromUi();
  const description = $('feedbackDescInput')?.value?.trim() || '';
  const clientEvents = pruneRecentClientErrors();
  const hostLabel = state.telemetryConfig?.endpointHost || 'agent.qianxiang.site';

  if (state.ws?.readyState !== 1) {
    const offlinePreview = {
      type: 'feedback',
      category,
      description,
      env: { windowMinutes: 5, userAgentShort: getShortUserAgent() },
      events: clientEvents,
      reportedAt: Date.now()
    };
    if (summaryEl) {
      summaryEl.textContent = `当前与本地后端断开，将附带前端近 5 分钟 ${clientEvents.length} 条脱敏事件（接收端：${hostLabel}）。`;
    }
    if (preEl) preEl.textContent = JSON.stringify(offlinePreview, null, 2);
    return;
  }

  try {
    const preview = await rpc(ACTIONS.TELEMETRY_PREVIEW_FEEDBACK, {
      category,
      description,
      clientEvents,
      clientEnv: { userAgentShort: getShortUserAgent() }
    });
    const evCount = Array.isArray(preview?.events) ? preview.events.length : 0;
    if (summaryEl) {
      summaryEl.textContent =
        evCount > 0
          ? `已打包近 5 分钟内 ${evCount} 条脱敏软件运行记录（无对话、无代码、无密钥），发送至 ${hostLabel}。`
          : `近 5 分钟内暂无报错记录，将仅发送环境信息与你的问题描述至 ${hostLabel}。`;
    }
    if (preEl) {
      preEl.textContent = JSON.stringify(preview, null, 2);
    }
  } catch {
    if (summaryEl) summaryEl.textContent = '无法生成诊断预览，请稍后重试。';
  }
}

function closeBetaFeedbackModal() {
  if (state.betaFeedback?.previewTimer) {
    clearTimeout(state.betaFeedback.previewTimer);
    state.betaFeedback.previewTimer = null;
  }
  $('modalBetaFeedback')?.classList.add('hidden');
}

function openBetaFeedbackModal() {
  const modal = $('modalBetaFeedback');
  if (!modal) return;
  modal.classList.remove('hidden');
  const cat = state.betaFeedback?.category || 'crash';
  document.querySelectorAll('#feedbackCategoryList .beta-cat-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.feedbackCat === cat);
  });
  void refreshBetaFeedbackPreview();
  setTimeout(() => $('feedbackDescInput')?.focus(), 20);
}

async function submitBetaFeedback() {
  if (state.betaFeedback?.submitting) return;
  const submitBtn = $('btnSubmitBetaFeedback');
  const category = getFeedbackCategoryFromUi();
  const description = $('feedbackDescInput')?.value?.trim() || '';
  const clientEvents = pruneRecentClientErrors();

  if (!description && clientEvents.length === 0 && (state.telemetryConfig?.recentErrorCount || 0) === 0) {
    toast('请简单填写遇到的问题', '当前近 5 分钟内无软件报错记录，请简述你的问题或建议后再提交', 'warn');
    $('feedbackDescInput')?.focus();
    return;
  }

  state.betaFeedback.submitting = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '提交中...';
  }
  try {
    const res = await rpc(ACTIONS.TELEMETRY_SUBMIT_FEEDBACK, {
      category,
      description,
      clientEvents,
      clientEnv: { userAgentShort: getShortUserAgent() }
    });
    if ($('feedbackDescInput')) $('feedbackDescInput').value = '';
    if ($('feedbackPreviewDetails')) $('feedbackPreviewDetails').open = false;
    closeBetaFeedbackModal();
    if (res?.delivered) {
      toast('问题反馈已提交', `感谢内测反馈（编号 ${res.reportId || '已接收'} · 附带 ${res.eventCount ?? 0} 条日志）`);
    } else if (res?.savedLocally) {
      toast(
        '服务端暂不可达，已脱敏暂存本地',
        `网络恢复后或导出反馈包可查（编号 ${res.reportId || 'local'}）`,
        'warn'
      );
    } else {
      toast('反馈提交未送达', res?.error || '请检查网络连接', 'warn');
    }
  } catch (err) {
    toast('提交反馈失败', err?.message || '请确认本地服务已连接', 'security');
  } finally {
    state.betaFeedback.submitting = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交反馈';
    }
  }
}

window.addEventListener('error', (event) => {
  const err = event?.error;
  recordClientDiagnosticError({
    category: 'window_error',
    code: err?.name || 'WINDOW_ERROR',
    module: event?.filename ? String(event.filename).split('/').pop() : 'pc-web',
    message: event?.message || err?.message || 'Uncaught script error',
    stack: err?.stack || ''
  });
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason;
  const err = reason instanceof Error ? reason : null;
  const code = err?.code || err?.name || 'UNHANDLED_REJECTION';
  if (CLIENT_BENIGN_RPC_CODES.has(code)) return;
  recordClientDiagnosticError({
    category: 'unhandled_rejection',
    code,
    module: 'pc-web',
    message: err?.message || String(reason || 'Unhandled promise rejection'),
    stack: err?.stack || ''
  });
});

$('btnComposerFeedback')?.addEventListener('click', openBetaFeedbackModal);
$('btnSubmitBetaFeedback')?.addEventListener('click', submitBetaFeedback);
$('modalBetaFeedback')?.addEventListener('click', (e) => {
  if (e.target === $('modalBetaFeedback')) closeBetaFeedbackModal();
});
document.querySelectorAll('#feedbackCategoryList .beta-cat-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextCat = btn.dataset.feedbackCat || 'crash';
    state.betaFeedback.category = nextCat;
    document.querySelectorAll('#feedbackCategoryList .beta-cat-chip').forEach((el) => {
      el.classList.toggle('active', el.dataset.feedbackCat === nextCat);
    });
    void refreshBetaFeedbackPreview();
  });
});
$('feedbackDescInput')?.addEventListener('input', () => {
  if (state.betaFeedback.previewTimer) clearTimeout(state.betaFeedback.previewTimer);
  state.betaFeedback.previewTimer = setTimeout(() => {
    void refreshBetaFeedbackPreview();
  }, 240);
});
$('feedbackPreviewDetails')?.addEventListener('toggle', () => {
  if ($('feedbackPreviewDetails')?.open) {
    void refreshBetaFeedbackPreview();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('modalBetaFeedback') && !$('modalBetaFeedback').classList.contains('hidden')) {
    closeBetaFeedbackModal();
  }
});
setInterval(syncFeedbackButtonIndicator, 30_000);
syncFeedbackButtonIndicator();

function initDesktopUpdaterUi() {
  if (window.dshDesktopWindow) {
    if (window.dshDesktopWindow.isFramelessDesktop) {
      document.documentElement.classList.add('is-desktop-electron');
    }
    if (typeof window.dshDesktopWindow.setTheme === 'function') {
      const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
      window.dshDesktopWindow.setTheme(currentTheme);
    }
  }
  const api = window.dshDesktopUpdater;
  if (!api) return;

  const row = $('settingsDesktopUpdateRow');
  const verLabel = $('desktopVersionLabel');
  const checkBtn = $('btnCheckDesktopUpdate');
  const bar = $('desktopUpdateBar');
  const titleEl = $('desktopUpdateTitle');
  const descEl = $('desktopUpdateDesc');
  const actionBtn = $('btnDesktopUpdateAction');
  const dismissBtn = $('btnDesktopUpdateDismiss');

  let dismissedVersion = '';
  let lastStatus = null;

  const renderUpdaterStatus = (st, { fromUserCheck = false } = {}) => {
    if (!st || typeof st !== 'object') return;
    lastStatus = st;
    if (row) row.classList.remove('hidden');
    if (verLabel && st.version) {
      verLabel.textContent = `当前版本 v${st.version} · 更新源 agent.qianxiang.site`;
    }
    if (checkBtn) {
      checkBtn.disabled = st.status === 'checking' || st.status === 'downloading';
      checkBtn.textContent =
        st.status === 'checking'
          ? '检查中...'
          : st.status === 'downloading'
            ? `下载中 ${st.progress || 0}%`
            : '检查更新';
    }

    if (fromUserCheck) {
      if (st.status === 'up-to-date') {
        toast('当前已是最新版本', `CDZ antihuman v${st.version}`);
      } else if (st.status === 'dev-disabled') {
        toast('当前为本地开发模式', '请打包生成桌面安装包后再测试自动更新');
      } else if (st.status === 'error' && st.error) {
        toast('检查更新失败', st.error, 'warn');
      }
    }

    if (!bar) return;
    const ver = st.latestVersion ? `v${st.latestVersion}` : '新版本';
    const showBar =
      (st.status === 'available' || st.status === 'downloading' || st.status === 'downloaded') &&
      (!dismissedVersion || dismissedVersion !== st.latestVersion || st.status !== 'available');
    bar.classList.toggle('hidden', !showBar);
    if (!showBar) return;

    if (st.status === 'available') {
      if (titleEl) titleEl.textContent = `发现新版本 ${ver}`;
      if (descEl) descEl.textContent = st.releaseNotes || '修复已知问题，建议升级到最新版';
      if (actionBtn) {
        actionBtn.classList.remove('hidden');
        actionBtn.disabled = false;
        actionBtn.textContent = '立即下载';
      }
    } else if (st.status === 'downloading') {
      if (titleEl) titleEl.textContent = `正在下载 ${ver}`;
      if (descEl) descEl.textContent = `已完成 ${st.progress || 0}%`;
      if (actionBtn) {
        actionBtn.classList.remove('hidden');
        actionBtn.disabled = true;
        actionBtn.textContent = `${st.progress || 0}%`;
      }
    } else if (st.status === 'downloaded') {
      if (titleEl) titleEl.textContent = `${ver} 已下载就绪`;
      if (descEl) descEl.textContent = '重启桌面客户端即可完成无感升级（保留全部配置）';
      if (actionBtn) {
        actionBtn.classList.remove('hidden');
        actionBtn.disabled = false;
        actionBtn.textContent = '重启并更新';
      }
    }
  };

  api.onStatus((st) => renderUpdaterStatus(st));
  api.getInfo().then((st) => renderUpdaterStatus(st)).catch(() => {});

  checkBtn?.addEventListener('click', async () => {
    dismissedVersion = '';
    try {
      const res = await api.checkForUpdates();
      if (res?.state) renderUpdaterStatus(res.state, { fromUserCheck: true });
    } catch (err) {
      toast('检查更新失败', err?.message || '请稍后重试', 'warn');
    }
  });

  actionBtn?.addEventListener('click', async () => {
    if (!lastStatus) return;
    if (lastStatus.status === 'available') {
      await api.downloadUpdate().catch(() => {});
    } else if (lastStatus.status === 'downloaded') {
      await api.quitAndInstall().catch(() => {});
    }
  });

  dismissBtn?.addEventListener('click', () => {
    if (lastStatus?.latestVersion) dismissedVersion = lastStatus.latestVersion;
    bar?.classList.add('hidden');
  });
}

initDesktopUpdaterUi();
connectWs();
