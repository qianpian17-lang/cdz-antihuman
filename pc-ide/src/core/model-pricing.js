export const DEFAULT_BILLING_CONFIG = Object.freeze({
  monthlyBudgetCny: 150,
  usdToCnyRate: 7.25,
  relayMultiplier: 1.0,
  customPrices: {}
});

export const BILLING_VENDOR_LABELS = Object.freeze({
  openai: 'OpenAI / GPT',
  deepseek: 'DeepSeek',
  zhipu: '智谱 GLM',
  qwen: '通义千问 Qwen',
  anthropic: 'Anthropic / Claude',
  google: 'Google / Gemini',
  other: '其他主流'
});

/**
 * 内置主流模型参考计价表（单位：每 1M tokens；currency 为 USD 时按汇率 × 中转倍率折算为人民币）。
 */
export const MODEL_PRICING_CATALOG = Object.freeze([
  // OpenAI / GPT (USD)
  Object.freeze({ id: 'gpt-6.1', vendor: 'openai', label: 'GPT-6.1', currency: 'USD', inputPer1M: 2.5, outputPer1M: 15.0, cacheHitPer1M: 0.25, matchPrefixes: ['gpt-6.1'] }),
  Object.freeze({ id: 'gpt-6-pro', vendor: 'openai', label: 'GPT-6 Pro', currency: 'USD', inputPer1M: 15.0, outputPer1M: 120.0, cacheHitPer1M: 1.5, matchPrefixes: ['gpt-6-pro'] }),
  Object.freeze({ id: 'gpt-6-mini', vendor: 'openai', label: 'GPT-6 Mini', currency: 'USD', inputPer1M: 0.3, outputPer1M: 2.4, cacheHitPer1M: 0.03, matchPrefixes: ['gpt-6-mini'] }),
  Object.freeze({ id: 'gpt-6', vendor: 'openai', label: 'GPT-6', currency: 'USD', inputPer1M: 2.5, outputPer1M: 15.0, cacheHitPer1M: 0.25, matchPrefixes: ['gpt-6'] }),
  Object.freeze({ id: 'gpt-5.4', vendor: 'openai', label: 'GPT-5.4', currency: 'USD', inputPer1M: 2.5, outputPer1M: 15.0, cacheHitPer1M: 0.25, matchPrefixes: ['gpt-5.4'] }),
  Object.freeze({ id: 'gpt-5.3-codex', vendor: 'openai', label: 'GPT-5.3 Codex', currency: 'USD', inputPer1M: 1.75, outputPer1M: 14.0, cacheHitPer1M: 0.175, matchPrefixes: ['gpt-5.3-codex', 'gpt-5.3'] }),
  Object.freeze({ id: 'gpt-5-mini', vendor: 'openai', label: 'GPT-5 Mini', currency: 'USD', inputPer1M: 0.25, outputPer1M: 2.0, cacheHitPer1M: 0.025, matchPrefixes: ['gpt-5-mini'] }),
  Object.freeze({ id: 'gpt-5', vendor: 'openai', label: 'GPT-5', currency: 'USD', inputPer1M: 1.25, outputPer1M: 10.0, cacheHitPer1M: 0.125, matchPrefixes: ['gpt-5'] }),
  Object.freeze({ id: 'gpt-4.1-mini', vendor: 'openai', label: 'GPT-4.1 Mini', currency: 'USD', inputPer1M: 0.4, outputPer1M: 1.6, cacheHitPer1M: 0.1, matchPrefixes: ['gpt-4.1-mini'] }),
  Object.freeze({ id: 'gpt-4.1', vendor: 'openai', label: 'GPT-4.1', currency: 'USD', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.5, matchPrefixes: ['gpt-4.1'] }),
  Object.freeze({ id: 'gpt-4o-mini', vendor: 'openai', label: 'GPT-4o Mini', currency: 'USD', inputPer1M: 0.15, outputPer1M: 0.6, cacheHitPer1M: 0.075, matchPrefixes: ['gpt-4o-mini'] }),
  Object.freeze({ id: 'gpt-4o', vendor: 'openai', label: 'GPT-4o', currency: 'USD', inputPer1M: 2.5, outputPer1M: 10.0, cacheHitPer1M: 1.25, matchPrefixes: ['gpt-4o'] }),
  Object.freeze({ id: 'o3', vendor: 'openai', label: 'OpenAI o3', currency: 'USD', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.5, matchPrefixes: ['o3'] }),
  Object.freeze({ id: 'o4-mini', vendor: 'openai', label: 'OpenAI o4-mini', currency: 'USD', inputPer1M: 1.1, outputPer1M: 4.4, cacheHitPer1M: 0.275, matchPrefixes: ['o4-mini'] }),

  // DeepSeek 国内官方参考计价 (CNY)
  Object.freeze({ id: 'deepseek-v4.1-flash', vendor: 'deepseek', label: 'DeepSeek V4.1 Flash', currency: 'CNY', inputPer1M: 1.0, outputPer1M: 4.0, cacheHitPer1M: 0.1, matchPrefixes: ['deepseek-v4.1-flash', 'deepseek-v4-flash'] }),
  Object.freeze({ id: 'deepseek-v4', vendor: 'deepseek', label: 'DeepSeek V4', currency: 'CNY', inputPer1M: 3.0, outputPer1M: 12.0, cacheHitPer1M: 0.3, matchPrefixes: ['deepseek-v4'] }),
  Object.freeze({ id: 'deepseek-v3.2', vendor: 'deepseek', label: 'DeepSeek V3.2', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.2, matchPrefixes: ['deepseek-v3.2'] }),
  Object.freeze({ id: 'deepseek-v3', vendor: 'deepseek', label: 'DeepSeek V3', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.5, matchPrefixes: ['deepseek-v3'] }),
  Object.freeze({ id: 'deepseek-chat', vendor: 'deepseek', label: 'DeepSeek Chat', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.2, matchPrefixes: ['deepseek-chat'] }),
  Object.freeze({ id: 'deepseek-reasoner', vendor: 'deepseek', label: 'DeepSeek Reasoner', currency: 'CNY', inputPer1M: 4.0, outputPer1M: 16.0, cacheHitPer1M: 1.0, matchPrefixes: ['deepseek-reasoner'] }),
  Object.freeze({ id: 'deepseek-r1', vendor: 'deepseek', label: 'DeepSeek R1', currency: 'CNY', inputPer1M: 4.0, outputPer1M: 16.0, cacheHitPer1M: 1.0, matchPrefixes: ['deepseek-r1'] }),

  // 智谱 GLM 国内官方参考计价 (CNY)
  Object.freeze({ id: 'glm-5.3-flash', vendor: 'zhipu', label: 'GLM-5.3 Flash', currency: 'CNY', inputPer1M: 0.5, outputPer1M: 2.0, cacheHitPer1M: 0.1, matchPrefixes: ['glm-5.3-flash'] }),
  Object.freeze({ id: 'glm-5.3', vendor: 'zhipu', label: 'GLM-5.3', currency: 'CNY', inputPer1M: 4.0, outputPer1M: 16.0, cacheHitPer1M: 0.8, matchPrefixes: ['glm-5.3'] }),
  Object.freeze({ id: 'glm-5', vendor: 'zhipu', label: 'GLM-5', currency: 'CNY', inputPer1M: 4.0, outputPer1M: 16.0, cacheHitPer1M: 0.8, matchPrefixes: ['glm-5'] }),
  Object.freeze({ id: 'glm-4.7', vendor: 'zhipu', label: 'GLM-4.7', currency: 'CNY', inputPer1M: 3.0, outputPer1M: 12.0, cacheHitPer1M: 0.6, matchPrefixes: ['glm-4.7'] }),
  Object.freeze({ id: 'glm-4.5-air', vendor: 'zhipu', label: 'GLM-4.5 Air', currency: 'CNY', inputPer1M: 0.8, outputPer1M: 2.0, cacheHitPer1M: 0.16, matchPrefixes: ['glm-4.5-air'] }),
  Object.freeze({ id: 'glm-4.5', vendor: 'zhipu', label: 'GLM-4.5', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.4, matchPrefixes: ['glm-4.5'] }),
  Object.freeze({ id: 'glm-4-plus', vendor: 'zhipu', label: 'GLM-4 Plus', currency: 'CNY', inputPer1M: 5.0, outputPer1M: 5.0, cacheHitPer1M: 1.0, matchPrefixes: ['glm-4-plus'] }),
  Object.freeze({ id: 'glm-4-flash', vendor: 'zhipu', label: 'GLM-4 Flash', currency: 'CNY', inputPer1M: 0.1, outputPer1M: 0.1, cacheHitPer1M: 0.02, matchPrefixes: ['glm-4-flash'] }),

  // 通义千问 Qwen 国内官方参考计价 (CNY)
  Object.freeze({ id: 'qwen3.8-max', vendor: 'qwen', label: 'Qwen 3.8 Max', currency: 'CNY', inputPer1M: 12.0, outputPer1M: 48.0, cacheHitPer1M: 2.4, matchPrefixes: ['qwen3.8-max', 'qwen-3.8-max'] }),
  Object.freeze({ id: 'qwen3.8-plus', vendor: 'qwen', label: 'Qwen 3.8 Plus', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 6.0, cacheHitPer1M: 0.4, matchPrefixes: ['qwen3.8-plus', 'qwen-3.8-plus'] }),
  Object.freeze({ id: 'qwen3.8-flash', vendor: 'qwen', label: 'Qwen 3.8 Flash', currency: 'CNY', inputPer1M: 0.3, outputPer1M: 1.2, cacheHitPer1M: 0.06, matchPrefixes: ['qwen3.8-flash', 'qwen-3.8-flash'] }),
  Object.freeze({ id: 'qwen3.8', vendor: 'qwen', label: 'Qwen 3.8', currency: 'CNY', inputPer1M: 1.5, outputPer1M: 6.0, cacheHitPer1M: 0.3, matchPrefixes: ['qwen3.8', 'qwen-3.8'] }),
  Object.freeze({ id: 'qwen3-coder', vendor: 'qwen', label: 'Qwen 3 Coder', currency: 'CNY', inputPer1M: 3.5, outputPer1M: 14.0, cacheHitPer1M: 0.7, matchPrefixes: ['qwen3-coder'] }),
  Object.freeze({ id: 'qwen3-max', vendor: 'qwen', label: 'Qwen 3 Max', currency: 'CNY', inputPer1M: 12.0, outputPer1M: 48.0, cacheHitPer1M: 2.4, matchPrefixes: ['qwen3-max'] }),
  Object.freeze({ id: 'qwen3', vendor: 'qwen', label: 'Qwen 3', currency: 'CNY', inputPer1M: 1.5, outputPer1M: 6.0, cacheHitPer1M: 0.3, matchPrefixes: ['qwen3'] }),
  Object.freeze({ id: 'qwen-max', vendor: 'qwen', label: 'Qwen Max', currency: 'CNY', inputPer1M: 20.0, outputPer1M: 60.0, cacheHitPer1M: 4.0, matchPrefixes: ['qwen-max'] }),
  Object.freeze({ id: 'qwen-plus', vendor: 'qwen', label: 'Qwen Plus', currency: 'CNY', inputPer1M: 0.8, outputPer1M: 2.0, cacheHitPer1M: 0.16, matchPrefixes: ['qwen-plus'] }),
  Object.freeze({ id: 'qwen-turbo', vendor: 'qwen', label: 'Qwen Turbo', currency: 'CNY', inputPer1M: 0.3, outputPer1M: 0.6, cacheHitPer1M: 0.06, matchPrefixes: ['qwen-turbo'] }),

  // Anthropic / Claude (USD -> 汇率 × 中转倍率折算)
  Object.freeze({ id: 'claude-5.6-opus', vendor: 'anthropic', label: 'Claude 5.6 Opus', currency: 'USD', inputPer1M: 15.0, outputPer1M: 75.0, cacheHitPer1M: 1.5, matchPrefixes: ['claude-5.6-opus', 'claude-opus-5.6', 'claude-5-6-opus'] }),
  Object.freeze({ id: 'claude-5.6-sonnet', vendor: 'anthropic', label: 'Claude 5.6 Sonnet', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, matchPrefixes: ['claude-5.6-sonnet', 'claude-sonnet-5.6', 'claude-5-6-sonnet', 'claude-5.6'] }),
  Object.freeze({ id: 'claude-5.6-haiku', vendor: 'anthropic', label: 'Claude 5.6 Haiku', currency: 'USD', inputPer1M: 0.8, outputPer1M: 4.0, cacheHitPer1M: 0.08, matchPrefixes: ['claude-5.6-haiku', 'claude-haiku-5.6', 'claude-5-6-haiku'] }),
  Object.freeze({ id: 'claude-5-opus', vendor: 'anthropic', label: 'Claude 5 Opus', currency: 'USD', inputPer1M: 15.0, outputPer1M: 75.0, cacheHitPer1M: 1.5, matchPrefixes: ['claude-5-opus', 'claude-opus-5'] }),
  Object.freeze({ id: 'claude-5-sonnet', vendor: 'anthropic', label: 'Claude 5 Sonnet', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, matchPrefixes: ['claude-5-sonnet', 'claude-sonnet-5', 'claude-5'] }),
  Object.freeze({ id: 'claude-4.5-sonnet', vendor: 'anthropic', label: 'Claude 4.5 Sonnet', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, matchPrefixes: ['claude-4.5-sonnet', 'claude-sonnet-4.5', 'claude-sonnet-4-5'] }),
  Object.freeze({ id: 'claude-4-opus', vendor: 'anthropic', label: 'Claude 4 Opus', currency: 'USD', inputPer1M: 15.0, outputPer1M: 75.0, cacheHitPer1M: 1.5, matchPrefixes: ['claude-4-opus', 'claude-opus-4'] }),
  Object.freeze({ id: 'claude-4-sonnet', vendor: 'anthropic', label: 'Claude 4 Sonnet', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, matchPrefixes: ['claude-4-sonnet', 'claude-sonnet-4'] }),
  Object.freeze({ id: 'claude-3.7-sonnet', vendor: 'anthropic', label: 'Claude 3.7 Sonnet', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.3, matchPrefixes: ['claude-3.7-sonnet', 'claude-3-7-sonnet'] }),

  // Google / Gemini (USD)
  Object.freeze({ id: 'gemini-3-pro', vendor: 'google', label: 'Gemini 3 Pro', currency: 'USD', inputPer1M: 1.25, outputPer1M: 10.0, cacheHitPer1M: 0.31, matchPrefixes: ['gemini-3-pro', 'gemini-3.0-pro'] }),
  Object.freeze({ id: 'gemini-3-flash', vendor: 'google', label: 'Gemini 3 Flash', currency: 'USD', inputPer1M: 0.15, outputPer1M: 0.6, cacheHitPer1M: 0.0375, matchPrefixes: ['gemini-3-flash', 'gemini-3.0-flash'] }),
  Object.freeze({ id: 'gemini-2.5-pro', vendor: 'google', label: 'Gemini 2.5 Pro', currency: 'USD', inputPer1M: 1.25, outputPer1M: 10.0, cacheHitPer1M: 0.3125, matchPrefixes: ['gemini-2.5-pro'] }),
  Object.freeze({ id: 'gemini-2.5-flash', vendor: 'google', label: 'Gemini 2.5 Flash', currency: 'USD', inputPer1M: 0.3, outputPer1M: 2.5, cacheHitPer1M: 0.075, matchPrefixes: ['gemini-2.5-flash'] }),

  // 其他主流模型
  Object.freeze({ id: 'kimi-k2', vendor: 'other', label: 'Kimi K2', currency: 'CNY', inputPer1M: 4.0, outputPer1M: 16.0, cacheHitPer1M: 1.0, matchPrefixes: ['kimi-k2'] }),
  Object.freeze({ id: 'moonshot-v1', vendor: 'other', label: 'Moonshot V1', currency: 'CNY', inputPer1M: 12.0, outputPer1M: 12.0, cacheHitPer1M: 2.4, matchPrefixes: ['moonshot-v1'] }),
  Object.freeze({ id: 'minimax-m1', vendor: 'other', label: 'MiniMax M1', currency: 'CNY', inputPer1M: 2.0, outputPer1M: 8.0, cacheHitPer1M: 0.4, matchPrefixes: ['minimax-m1'] }),
  Object.freeze({ id: 'abab6.5', vendor: 'other', label: 'MiniMax abab6.5', currency: 'CNY', inputPer1M: 1.0, outputPer1M: 1.0, cacheHitPer1M: 0.2, matchPrefixes: ['abab6.5'] }),
  Object.freeze({ id: 'doubao-seed', vendor: 'other', label: '豆包 Seed', currency: 'CNY', inputPer1M: 0.8, outputPer1M: 2.0, cacheHitPer1M: 0.16, matchPrefixes: ['doubao-seed'] }),
  Object.freeze({ id: 'doubao-1.5-pro', vendor: 'other', label: '豆包 1.5 Pro', currency: 'CNY', inputPer1M: 0.8, outputPer1M: 2.0, cacheHitPer1M: 0.16, matchPrefixes: ['doubao-1.5-pro'] }),
  Object.freeze({ id: 'grok-4', vendor: 'other', label: 'Grok 4', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.75, matchPrefixes: ['grok-4'] }),
  Object.freeze({ id: 'grok-3', vendor: 'other', label: 'Grok 3', currency: 'USD', inputPer1M: 3.0, outputPer1M: 15.0, cacheHitPer1M: 0.75, matchPrefixes: ['grok-3'] })
]);

const VENDOR_NAMESPACE_PREFIXES = [
  'openai/',
  'anthropic/',
  'google/',
  'deepseek/',
  'zhipu/',
  'z-ai/',
  'qwen/',
  'dashscope/',
  'moonshot/',
  'x-ai/',
  'xai/',
  'bytedance/',
  'minimax/'
];

export function normalizeModelKey(rawModel) {
  let key = String(rawModel || '').trim().toLowerCase();
  if (!key) return '';
  for (const ns of VENDOR_NAMESPACE_PREFIXES) {
    if (key.startsWith(ns)) {
      key = key.slice(ns.length);
      break;
    }
  }
  key = key.replace(/[:@][^:@]+$/, '').trim();
  key = key.replace(/-(?:202\d{5}|202\d-\d{2}-\d{2})$/, '').trim();
  return key;
}

function roundMoney(n, decimals = 6) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

function sanitizeNonNegNumber(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function sanitizePositiveNumber(val, fallback, min = 0.01, max = 1000000) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeCustomPricesMap(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
  const out = {};
  for (const [rawKey, entry] of Object.entries(rawMap)) {
    const cleanKey = String(rawKey || '').trim().toLowerCase();
    if (!cleanKey || !entry || typeof entry !== 'object') continue;
    const inputPer1M = sanitizeNonNegNumber(entry.inputPer1M, NaN);
    const outputPer1M = sanitizeNonNegNumber(entry.outputPer1M, NaN);
    if (!Number.isFinite(inputPer1M) || !Number.isFinite(outputPer1M)) continue;
    const cacheHitPer1M = sanitizeNonNegNumber(entry.cacheHitPer1M, roundMoney(inputPer1M * 0.2, 4));
    out[cleanKey] = {
      label: String(entry.label || cleanKey).trim().slice(0, 60) || cleanKey,
      inputPer1M: roundMoney(inputPer1M, 4),
      outputPer1M: roundMoney(outputPer1M, 4),
      cacheHitPer1M: roundMoney(cacheHitPer1M, 4)
    };
  }
  return out;
}

export function normalizeBillingConfig(raw = {}, legacyMonthlyBudgetUsd = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const usdToCnyRate = sanitizePositiveNumber(src.usdToCnyRate, DEFAULT_BILLING_CONFIG.usdToCnyRate, 1, 50);
  const relayMultiplier = sanitizePositiveNumber(src.relayMultiplier, DEFAULT_BILLING_CONFIG.relayMultiplier, 0.05, 50);
  const fallbackBudget =
    Number.isFinite(Number(legacyMonthlyBudgetUsd)) && Number(legacyMonthlyBudgetUsd) > 0
      ? roundMoney(Number(legacyMonthlyBudgetUsd) * usdToCnyRate, 2)
      : DEFAULT_BILLING_CONFIG.monthlyBudgetCny;
  const monthlyBudgetCny = sanitizePositiveNumber(src.monthlyBudgetCny, fallbackBudget, 1, 10000000);
  return {
    monthlyBudgetCny: roundMoney(monthlyBudgetCny, 2),
    usdToCnyRate: roundMoney(usdToCnyRate, 4),
    relayMultiplier: roundMoney(relayMultiplier, 4),
    customPrices: sanitizeCustomPricesMap(src.customPrices)
  };
}

function isPrefixMatch(candidateKey, prefix) {
  if (!candidateKey || !prefix) return false;
  if (candidateKey === prefix) return true;
  if (!candidateKey.startsWith(prefix)) return false;
  const nextChar = candidateKey[prefix.length];
  return nextChar === '-' || nextChar === '_' || nextChar === '.' || nextChar === '/';
}

function convertToCnyUnitPrice(entry, billingCfg) {
  const isUsd = String(entry.currency || '').toUpperCase() === 'USD';
  const mult = isUsd ? billingCfg.usdToCnyRate * billingCfg.relayMultiplier : 1;
  return {
    inputCnyPer1M: roundMoney(entry.inputPer1M * mult, 4),
    outputCnyPer1M: roundMoney(entry.outputPer1M * mult, 4),
    cacheHitCnyPer1M: roundMoney(entry.cacheHitPer1M * mult, 4)
  };
}

export function resolveModelPricing(modelId, billingCfgRaw = {}) {
  const billingCfg = normalizeBillingConfig(billingCfgRaw);
  const rawKey = String(modelId || '').trim().toLowerCase();
  const normKey = normalizeModelKey(modelId);
  if (!rawKey && !normKey) return null;

  const customPrices = billingCfg.customPrices || {};
  const customKeys = [rawKey, normKey].filter(Boolean);
  for (const k of customKeys) {
    if (customPrices[k]) {
      const c = customPrices[k];
      return {
        id: k,
        vendor: 'custom',
        label: c.label || k,
        source: 'custom',
        currency: 'CNY',
        rawInputPer1M: c.inputPer1M,
        rawOutputPer1M: c.outputPer1M,
        rawCacheHitPer1M: c.cacheHitPer1M,
        inputCnyPer1M: c.inputPer1M,
        outputCnyPer1M: c.outputPer1M,
        cacheHitCnyPer1M: c.cacheHitPer1M
      };
    }
  }

  let bestCustom = null;
  let bestCustomLen = -1;
  for (const [k, c] of Object.entries(customPrices)) {
    if ((isPrefixMatch(rawKey, k) || isPrefixMatch(normKey, k)) && k.length > bestCustomLen) {
      bestCustomLen = k.length;
      bestCustom = { k, c };
    }
  }
  if (bestCustom) {
    return {
      id: bestCustom.k,
      vendor: 'custom',
      label: bestCustom.c.label || bestCustom.k,
      source: 'custom',
      currency: 'CNY',
      rawInputPer1M: bestCustom.c.inputPer1M,
      rawOutputPer1M: bestCustom.c.outputPer1M,
      rawCacheHitPer1M: bestCustom.c.cacheHitPer1M,
      inputCnyPer1M: bestCustom.c.inputPer1M,
      outputCnyPer1M: bestCustom.c.outputPer1M,
      cacheHitCnyPer1M: bestCustom.c.cacheHitPer1M
    };
  }

  let bestEntry = null;
  let bestPrefixLen = -1;
  for (const entry of MODEL_PRICING_CATALOG) {
    const prefixes = Array.isArray(entry.matchPrefixes) && entry.matchPrefixes.length > 0 ? entry.matchPrefixes : [entry.id];
    for (const p of prefixes) {
      const cleanP = String(p || '').trim().toLowerCase();
      if (!cleanP) continue;
      if ((isPrefixMatch(normKey, cleanP) || isPrefixMatch(rawKey, cleanP)) && cleanP.length > bestPrefixLen) {
        bestPrefixLen = cleanP.length;
        bestEntry = entry;
      }
    }
  }

  if (!bestEntry) return null;

  const converted = convertToCnyUnitPrice(bestEntry, billingCfg);
  return {
    id: bestEntry.id,
    vendor: bestEntry.vendor,
    label: bestEntry.label,
    source: 'builtin',
    currency: bestEntry.currency,
    rawInputPer1M: bestEntry.inputPer1M,
    rawOutputPer1M: bestEntry.outputPer1M,
    rawCacheHitPer1M: bestEntry.cacheHitPer1M,
    ...converted
  };
}

export function calculateCallCostCny(call = {}, billingCfgRaw = {}) {
  const usage = call?.usage || null;
  const hasPrompt = usage && usage.promptTokens != null && Number.isFinite(Number(usage.promptTokens));
  const hasCompletion = usage && usage.completionTokens != null && Number.isFinite(Number(usage.completionTokens));
  if (!hasPrompt && !hasCompletion) {
    return {
      priced: false,
      hasUsage: false,
      costCny: null,
      cacheSavedCny: 0,
      source: 'no_usage',
      matchedModelId: null,
      pricing: null,
      promptTokens: 0,
      completionTokens: 0,
      cachedInputTokens: 0,
      billableInputTokens: 0
    };
  }

  const promptTokens = Math.max(0, Number(usage?.promptTokens) || 0);
  const completionTokens = Math.max(0, Number(usage?.completionTokens) || 0);
  const cachedInputTokens = Math.min(promptTokens, Math.max(0, Number(usage?.cachedInputTokens) || 0));
  const billableInputTokens = Math.max(0, promptTokens - cachedInputTokens);

  const pricing = resolveModelPricing(call?.model, billingCfgRaw);
  if (!pricing) {
    return {
      priced: false,
      hasUsage: true,
      costCny: null,
      cacheSavedCny: 0,
      source: 'unpriced',
      matchedModelId: null,
      pricing: null,
      promptTokens,
      completionTokens,
      cachedInputTokens,
      billableInputTokens
    };
  }

  const rawCost =
    (billableInputTokens * pricing.inputCnyPer1M +
      cachedInputTokens * pricing.cacheHitCnyPer1M +
      completionTokens * pricing.outputCnyPer1M) /
    1_000_000;
  const rawSaved =
    (cachedInputTokens * Math.max(0, pricing.inputCnyPer1M - pricing.cacheHitCnyPer1M)) / 1_000_000;

  return {
    priced: true,
    hasUsage: true,
    costCny: roundMoney(rawCost, 6),
    cacheSavedCny: roundMoney(rawSaved, 6),
    source: pricing.source,
    matchedModelId: pricing.id,
    pricing,
    promptTokens,
    completionTokens,
    cachedInputTokens,
    billableInputTokens
  };
}

export function summarizeBillingUsage(calls = [], billingCfgRaw = {}, nowMs = Date.now()) {
  const billingCfg = normalizeBillingConfig(billingCfgRaw);
  const list = Array.isArray(calls) ? calls : [];

  const nowDate = new Date(nowMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const monthStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();

  let totalSpentCny = 0;
  let monthSpentCny = 0;
  let todaySpentCny = 0;
  let totalCacheSavedCny = 0;
  let monthCacheSavedCny = 0;

  let totalTokens = 0;
  let monthTokens = 0;
  let todayTokens = 0;
  let totalCachedTokens = 0;

  let pricedCalls = 0;
  let unpricedCalls = 0;
  let unknownUsageCalls = 0;
  const unpricedModelsSet = new Set();
  const byModelMap = new Map();

  for (const call of list) {
    const rawModel = String(call?.model || '').trim();
    const modelKey = rawModel || `${String(call?.pluginId || 'unknown').trim()}:unidentified`;
    const calc = calculateCallCostCny({ ...call, model: rawModel }, billingCfg);
    const ts = Number(call?.startedAt || call?.finishedAt || call?.ts || 0);
    const inMonth = ts >= monthStart;
    const inToday = ts >= todayStart;
    const callTokens = calc.promptTokens + calc.completionTokens;

    totalTokens += callTokens;
    totalCachedTokens += calc.cachedInputTokens;
    if (inMonth) monthTokens += callTokens;
    if (inToday) todayTokens += callTokens;

    let bucket = byModelMap.get(modelKey);
    if (!bucket) {
      const resolved = rawModel ? resolveModelPricing(rawModel, billingCfg) : null;
      bucket = {
        model: rawModel || `${call?.pluginId || 'unknown'}（未识别模型）`,
        rawModel: rawModel || '',
        displayLabel: resolved?.label || rawModel || `${call?.pluginId || 'unknown'}（未识别模型）`,
        vendor: resolved?.vendor || 'other',
        source: resolved ? resolved.source : 'unpriced',
        matchedModelId: resolved?.id || null,
        requests: 0,
        pricedCalls: 0,
        unpricedCalls: 0,
        unknownUsageCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
        costCny: null,
        monthCostCny: 0,
        cacheSavedCny: 0,
        unitPriceCny: resolved
          ? {
              inputPer1M: resolved.inputCnyPer1M,
              outputPer1M: resolved.outputCnyPer1M,
              cacheHitPer1M: resolved.cacheHitCnyPer1M
            }
          : null,
        hasInferredModel: Boolean(call?.modelInferred)
      };
      byModelMap.set(modelKey, bucket);
    }

    bucket.requests += 1;
    if (call?.modelInferred) bucket.hasInferredModel = true;
    bucket.promptTokens += calc.promptTokens;
    bucket.completionTokens += calc.completionTokens;
    bucket.cachedInputTokens += calc.cachedInputTokens;
    bucket.totalTokens += callTokens;

    if (!calc.hasUsage) {
      unknownUsageCalls += 1;
      bucket.unknownUsageCalls += 1;
    } else if (!calc.priced) {
      unpricedCalls += 1;
      bucket.unpricedCalls += 1;
      if (rawModel) unpricedModelsSet.add(rawModel);
    } else {
      pricedCalls += 1;
      bucket.pricedCalls += 1;
      totalSpentCny += calc.costCny;
      totalCacheSavedCny += calc.cacheSavedCny;
      bucket.costCny = (bucket.costCny || 0) + calc.costCny;
      bucket.cacheSavedCny += calc.cacheSavedCny;
      if (inMonth) {
        monthSpentCny += calc.costCny;
        monthCacheSavedCny += calc.cacheSavedCny;
        bucket.monthCostCny += calc.costCny;
      }
      if (inToday) {
        todaySpentCny += calc.costCny;
      }
    }
  }

  const byModel = [...byModelMap.values()]
    .map((item) => ({
      ...item,
      source: item.pricedCalls > 0 ? item.source : item.unpricedCalls > 0 ? 'unpriced' : item.unitPriceCny ? item.source : 'no_usage',
      costCny: item.costCny != null ? roundMoney(item.costCny, 4) : null,
      monthCostCny: roundMoney(item.monthCostCny, 4),
      cacheSavedCny: roundMoney(item.cacheSavedCny, 4)
    }))
    .sort((a, b) => (b.costCny ?? -1) - (a.costCny ?? -1) || b.totalTokens - a.totalTokens || b.requests - a.requests);

  const monthRounded = roundMoney(monthSpentCny, 4);
  const budgetCny = billingCfg.monthlyBudgetCny;
  const remainingCny = roundMoney(budgetCny - monthRounded, 4);
  const budgetUsedPct = budgetCny > 0 ? Number(((monthRounded / budgetCny) * 100).toFixed(1)) : 0;

  const catalog = MODEL_PRICING_CATALOG.map((entry) => {
    const custom = billingCfg.customPrices?.[entry.id] || null;
    const effective = custom
      ? {
          inputCnyPer1M: custom.inputPer1M,
          outputCnyPer1M: custom.outputPer1M,
          cacheHitCnyPer1M: custom.cacheHitPer1M
        }
      : convertToCnyUnitPrice(entry, billingCfg);
    return {
      ...entry,
      matchPrefixes:
        Array.isArray(entry.matchPrefixes) && entry.matchPrefixes.length > 0 ? [...entry.matchPrefixes] : [entry.id],
      vendorLabel: BILLING_VENDOR_LABELS[entry.vendor] || entry.vendor,
      isOverridden: Boolean(custom),
      ...effective
    };
  });

  return {
    currency: 'CNY',
    currencySymbol: '¥',
    monthlyBudgetCny: budgetCny,
    monthSpentCny: monthRounded,
    todaySpentCny: roundMoney(todaySpentCny, 4),
    totalSpentCny: roundMoney(totalSpentCny, 4),
    remainingCny,
    budgetUsedPct,
    monthCacheSavedCny: roundMoney(monthCacheSavedCny, 4),
    totalCacheSavedCny: roundMoney(totalCacheSavedCny, 4),
    totalTokens,
    monthTokens,
    todayTokens,
    totalCachedTokens,
    observedCalls: list.length,
    pricedCalls,
    unpricedCalls,
    unknownUsageCalls,
    unpricedModels: [...unpricedModelsSet],
    byModel,
    config: billingCfg,
    catalog
  };
}
