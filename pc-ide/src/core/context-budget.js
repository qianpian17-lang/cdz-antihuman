export const DEFAULT_SAFE_CONTEXT_WINDOW = 32768;
export const DEFAULT_SAFE_MAX_OUTPUT = 4096;

const CJK_CHAR_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

const MODEL_FAMILY_LIMITS = [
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

export function parseTokenLimitValue(val, min = 1, max = 200000000) {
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

function parsePositiveInt(val, min = 1, max = 200000000) {
  return parseTokenLimitValue(val, min, max);
}

export function inferModelContextSpec(modelId = '') {
  const id = String(modelId || '').trim();
  if (!id) return null;
  for (const rule of MODEL_FAMILY_LIMITS) {
    if (rule.pattern.test(id)) {
      return {
        contextWindow: rule.contextWindow,
        maxOutputTokens: rule.maxOutputTokens
      };
    }
  }
  return null;
}

export function clampModelSpecLimits(spec = {}, modelId = '') {
  const src = spec && typeof spec === 'object' ? spec : {};
  const inferred = inferModelContextSpec(modelId);
  const detectedContextWindow = parsePositiveInt(src.detectedContextWindow, 1024, 200000000);
  const detectedMaxOutputTokens = parsePositiveInt(src.detectedMaxOutputTokens, 256, 2000000);

  const supportedContextWindow =
    detectedContextWindow || inferred?.contextWindow || parsePositiveInt(src.supportedContextWindow, 1024, 200000000) || null;
  const supportedMaxOutputTokens =
    detectedMaxOutputTokens || inferred?.maxOutputTokens || parsePositiveInt(src.supportedMaxOutputTokens, 256, 2000000) || null;

  let contextWindow = parsePositiveInt(src.contextWindow, 1024, 200000000);
  if (contextWindow && supportedContextWindow && contextWindow > supportedContextWindow) {
    contextWindow = supportedContextWindow;
  }

  const effectiveContextWindow = contextWindow || supportedContextWindow || DEFAULT_SAFE_CONTEXT_WINDOW;
  const maxAllowedOutByContext = Math.max(256, Math.floor(effectiveContextWindow * 0.5));

  let maxOutputTokens = parsePositiveInt(src.maxOutputTokens, 256, 2000000);
  if (maxOutputTokens) {
    if (supportedMaxOutputTokens && maxOutputTokens > supportedMaxOutputTokens) {
      maxOutputTokens = supportedMaxOutputTokens;
    }
    if (maxOutputTokens > maxAllowedOutByContext) {
      maxOutputTokens = maxAllowedOutByContext;
    }
  }

  return {
    ...src,
    contextWindow: contextWindow || null,
    maxOutputTokens: maxOutputTokens || null,
    detectedContextWindow: detectedContextWindow || null,
    detectedMaxOutputTokens: detectedMaxOutputTokens || null,
    supportedContextWindow,
    supportedMaxOutputTokens,
    effectiveContextWindow
  };
}

export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const text =
    typeof value === 'string'
      ? value
      : JSON.stringify(value, (k, v) => {
          if (typeof v === 'string' && v.length > 512) {
            if (v.startsWith('data:image/') || (k === 'data' && /^[A-Za-z0-9+/=]+$/.test(v.slice(0, 128)))) {
              return 'I'.repeat(2400);
            }
          }
          return v;
        });
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil((cjkCount * 1.5 + otherCount * 0.34) * 1.12);
}

export function truncateTextToTokenBudget(text, maxTokens, { mode = 'head_tail', label = '内容' } = {}) {
  const s = String(text ?? '');
  const limit = Math.max(32, Math.floor(Number(maxTokens) || 0));
  if (!s || estimateTokens(s) <= limit) return s;

  const marker = `\n...[已按模型上下文预算截断 ${label}，保留关键首尾]...\n`;
  const markerHead = `\n...[已按模型上下文预算截断 ${label}]`;
  const targetMarker = mode === 'head' ? markerHead : marker;
  const markerTokens = estimateTokens(targetMarker);
  const contentBudget = Math.max(16, limit - markerTokens);

  const est = estimateTokens(s);
  let charLimit = Math.max(24, Math.floor(s.length * (contentBudget / Math.max(1, est)) * 0.92));

  const sliceByChars = (n) => {
    if (n >= s.length) return s;
    if (mode === 'head') {
      return `${s.slice(0, Math.max(16, n))}${markerHead}`;
    }
    const headLen = Math.max(12, Math.floor(n * 0.65));
    const tailLen = Math.max(8, n - headLen);
    return `${s.slice(0, headLen)}${marker}${s.slice(s.length - tailLen)}`;
  };

  let out = sliceByChars(charLimit);
  let guard = 0;
  while (estimateTokens(out) > limit && charLimit > 16 && guard < 10) {
    charLimit = Math.max(16, Math.floor(charLimit * 0.78));
    out = sliceByChars(charLimit);
    guard += 1;
  }
  return out;
}

export function computeContextWatermarks(budget = {}) {
  const maxInputTokens = Math.max(1024, Number(budget?.maxInputTokens) || DEFAULT_SAFE_CONTEXT_WINDOW);
  return {
    maxInputTokens,
    soft65: Math.floor(maxInputTokens * 0.65),
    fold70: Math.floor(maxInputTokens * 0.7),
    roll80: Math.floor(maxInputTokens * 0.8),
    compact82: Math.floor(maxInputTokens * 0.82),
    hard92: Math.floor(maxInputTokens * 0.92),
    emergency92: Math.floor(maxInputTokens * 0.92)
  };
}

export function parseContextOverflowError(errText = '') {
  const text = String(errText || '');
  if (!text) return null;
  const hit =
    /context[_\s-]*length[_\s-]*exceeded|maximum context length|max[_\s-]*context|too many tokens|prompt is too long|input tokens.*exceed|context window.*exceed|tokens? exceed|request too large|entity too large|payload too large/i.test(
      text
    );
  if (!hit) return null;
  let reportedLimit = null;
  const limitMatch =
    text.match(/maximum context length is\s*(\d[\d,]*)/i) ||
    text.match(/context(?:\s+window|\s+length)?(?:\s+limit)?\s*(?:is|of|:|=)\s*(\d[\d,]*)/i) ||
    text.match(/max(?:imum)?\s*(?:allowed\s*)?(?:tokens?|length)\s*(?:is|of|:|=)\s*(\d[\d,]*)/i);
  if (limitMatch) {
    const parsed = Number(String(limitMatch[1]).replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed >= 1024) reportedLimit = parsed;
  }
  return { isOverflow: true, reportedLimit };
}

export function resolveContextBudget({
  model = '',
  contextWindow = null,
  maxOutputTokens = null,
  reasoningEffort = 'medium',
  tools = []
} = {}) {
  const clamped = clampModelSpecLimits({ contextWindow, maxOutputTokens }, model);
  const effectiveContextWindow = clamped.effectiveContextWindow;
  const effort = String(reasoningEffort || 'medium').trim().toLowerCase();

  const effortOutMap = { off: 8192, low: 8192, medium: 12288, high: 16384, xhigh: 32768, max: 49152, ultra: 65536 };
  const effortCap = effortOutMap[effort] || DEFAULT_SAFE_MAX_OUTPUT;
  const desiredOut =
    clamped.maxOutputTokens ||
    (clamped.supportedMaxOutputTokens ? Math.min(clamped.supportedMaxOutputTokens, effortCap) : effortCap);
  const outputReserve = Math.max(256, Math.min(desiredOut, Math.floor(effectiveContextWindow * 0.45)));

  const thinkingMap = { low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 24576, ultra: 32768 };
  const rawThinking = thinkingMap[effort] || 0;
  const thinkingBudget =
    effort === 'off' || rawThinking === 0 || outputReserve <= 1024
      ? 0
      : Math.min(rawThinking, Math.max(0, outputReserve - 1024));

  const rawToolTokens = Array.isArray(tools) && tools.length > 0 ? estimateTokens(tools) : 0;
  const toolSchemaTokens = Math.min(Math.floor(effectiveContextWindow * 0.25), rawToolTokens);
  const safetyMargin = Math.max(256, Math.floor(effectiveContextWindow * 0.06));
  const maxInputTokens = Math.max(512, effectiveContextWindow - outputReserve - toolSchemaTokens - safetyMargin);
  const maxSingleToolResultTokens = Math.max(256, Math.min(12000, Math.floor(maxInputTokens * 0.35)));

  return {
    contextWindow: effectiveContextWindow,
    supportedContextWindow: clamped.supportedContextWindow,
    supportedMaxOutputTokens: clamped.supportedMaxOutputTokens,
    outputReserve,
    thinkingBudget,
    toolSchemaTokens,
    safetyMargin,
    maxInputTokens,
    maxSingleToolResultTokens
  };
}

export function fitSingleRequestPrompt({ systemPrompt = '', prompt = '', budget }) {
  const maxIn = Math.max(512, budget?.maxInputTokens || DEFAULT_SAFE_CONTEXT_WINDOW);
  let nextSys = String(systemPrompt || '');
  let nextPrompt = String(prompt || '');

  const sysCap = Math.max(128, Math.floor(maxIn * 0.3));
  if (nextSys && estimateTokens(nextSys) > sysCap) {
    nextSys = truncateTextToTokenBudget(nextSys, sysCap, { mode: 'head', label: '系统提示词' });
  }
  const sysTokens = estimateTokens(nextSys);
  const promptBudget = Math.max(128, maxIn - sysTokens);
  if (estimateTokens(nextPrompt) > promptBudget) {
    nextPrompt = truncateTextToTokenBudget(nextPrompt, promptBudget, { mode: 'head_tail', label: '任务上下文' });
  }
  return {
    systemPrompt: nextSys,
    prompt: nextPrompt,
    estimatedInputTokens: estimateTokens(nextSys) + estimateTokens(nextPrompt)
  };
}

function getItemTextSetter(protocol, item, compactMaxTokens) {
  if (!item || typeof item !== 'object') return item;
  if (protocol === 'openai_chat' && item.role === 'tool' && typeof item.content === 'string') {
    if (estimateTokens(item.content) <= compactMaxTokens) return item;
    return { ...item, content: truncateTextToTokenBudget(item.content, compactMaxTokens, { label: '工具输出' }) };
  }
  if (protocol === 'openai_responses' && item.type === 'function_call_output' && typeof item.output === 'string') {
    if (estimateTokens(item.output) <= compactMaxTokens) return item;
    return { ...item, output: truncateTextToTokenBudget(item.output, compactMaxTokens, { label: '工具输出' }) };
  }
  if (protocol === 'anthropic' && item.role === 'user' && Array.isArray(item.content)) {
    let changed = false;
    const nextContent = item.content.map((b) => {
      if (b?.type === 'tool_result' && typeof b.content === 'string' && estimateTokens(b.content) > compactMaxTokens) {
        changed = true;
        return { ...b, content: truncateTextToTokenBudget(b.content, compactMaxTokens, { label: '工具输出' }) };
      }
      return b;
    });
    return changed ? { ...item, content: nextContent } : item;
  }
  if (protocol === 'gemini' && item.role === 'user' && Array.isArray(item.parts)) {
    let changed = false;
    const nextParts = item.parts.map((p) => {
      const resStr = p?.functionResponse?.response?.result;
      if (typeof resStr === 'string' && estimateTokens(resStr) > compactMaxTokens) {
        changed = true;
        return {
          ...p,
          functionResponse: {
            ...p.functionResponse,
            response: {
              ...p.functionResponse.response,
              result: truncateTextToTokenBudget(resStr, compactMaxTokens, { label: '工具输出' })
            }
          }
        };
      }
      return p;
    });
    return changed ? { ...item, parts: nextParts } : item;
  }
  return item;
}

function groupTurnItems(protocol, tailItems) {
  const groups = [];
  if (protocol === 'openai_chat') {
    let i = 0;
    while (i < tailItems.length) {
      const cur = tailItems[i];
      if (cur?.role === 'assistant') {
        const grp = [cur];
        i += 1;
        while (i < tailItems.length && tailItems[i]?.role === 'tool') {
          grp.push(tailItems[i]);
          i += 1;
        }
        groups.push(grp);
      } else {
        groups.push([cur]);
        i += 1;
      }
    }
    return groups;
  }

  if (protocol === 'openai_responses') {
    let i = 0;
    while (i < tailItems.length) {
      const cur = tailItems[i];
      if (cur?.type !== 'function_call_output') {
        const grp = [cur];
        i += 1;
        while (i < tailItems.length && (tailItems[i]?.type === 'function_call_output' || tailItems[i]?.type === 'function_call')) {
          if (tailItems[i]?.type === 'function_call' && grp.some((g) => g?.type === 'function_call_output')) break;
          grp.push(tailItems[i]);
          i += 1;
        }
        groups.push(grp);
      } else {
        groups.push([cur]);
        i += 1;
      }
    }
    return groups;
  }

  // anthropic & gemini: assistant/model followed by user tool_result/functionResponse
  let i = 0;
  while (i < tailItems.length) {
    const cur = tailItems[i];
    if (cur?.role === 'assistant' || cur?.role === 'model') {
      const grp = [cur];
      i += 1;
      while (i < tailItems.length && tailItems[i]?.role === 'user') {
        grp.push(tailItems[i]);
        i += 1;
      }
      groups.push(grp);
    } else {
      groups.push([cur]);
      i += 1;
    }
  }
  return groups;
}

const MEMORY_BLOCK_START = '【工作记忆检查点（自动压缩保留）】';
const MEMORY_BLOCK_END = '【/工作记忆检查点】';
const PATH_TOKEN_RE = /(?:^|[\s"'`(])((?:[A-Za-z]:[\\/]|[./])?[a-zA-Z0-9_\u4e00-\u9fff.-]+(?:\/[a-zA-Z0-9_\u4e00-\u9fff.-]+)+(?:\.[a-zA-Z0-9]{1,8})?)/g;

export function stripWorkingMemoryBlock(systemPrompt = '') {
  const s = String(systemPrompt || '');
  const escapedStart = MEMORY_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = MEMORY_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return s.replace(new RegExp(`\\n*${escapedStart}[\\s\\S]*?${escapedEnd}\\n*`, 'g'), '\n').trim();
}

export function mergeWorkingMemoryIntoSystemPrompt(systemPrompt = '', summaryText = '') {
  const base = stripWorkingMemoryBlock(systemPrompt);
  const cleanSummary = String(summaryText || '').trim();
  if (!cleanSummary) return base;
  const wrapped = `${MEMORY_BLOCK_START}\n${cleanSummary}\n${MEMORY_BLOCK_END}`;
  return base ? `${base}\n\n${wrapped}` : wrapped;
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function collectPathsFromText(text, targetSet) {
  const s = String(text || '');
  if (!s) return;
  let match;
  PATH_TOKEN_RE.lastIndex = 0;
  while ((match = PATH_TOKEN_RE.exec(s)) !== null) {
    const candidate = String(match[1] || '').trim().replace(/[),.;:]+$/, '');
    if (!candidate || candidate.length < 3 || candidate.length > 140) continue;
    if (/^https?:\/\//i.test(candidate)) continue;
    targetSet.add(candidate);
    if (targetSet.size >= 24) break;
  }
}

function collectToolEventRecord(name, rawArgs, resultStr, fileSet, actionLines) {
  const toolName = String(name || 'tool').trim();
  const parsedArgs = typeof rawArgs === 'string' ? parseJsonSafe(rawArgs) : rawArgs;
  const argPath =
    parsedArgs?.path ||
    parsedArgs?.filePath ||
    parsedArgs?.relPath ||
    parsedArgs?.target ||
    parsedArgs?.targetPath ||
    parsedArgs?.command ||
    '';
  if (parsedArgs?.path || parsedArgs?.filePath || parsedArgs?.relPath || parsedArgs?.targetPath) {
    fileSet.add(String(parsedArgs.path || parsedArgs.filePath || parsedArgs.relPath || parsedArgs.targetPath).trim());
  }
  collectPathsFromText(resultStr, fileSet);
  const cleanRes = String(resultStr || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const cleanArg = String(argPath || '').replace(/\s+/g, ' ').trim().slice(0, 64);
  actionLines.push(`- ${toolName}${cleanArg ? `(${cleanArg})` : ''}: ${cleanRes || 'done'}`);
}

export function extractStructuredTurnSummary(
  protocol,
  turnGroups = [],
  { existingSummary = '', maxTokens = 1600 } = {}
) {
  const fileSet = new Set();
  const actionLines = [];
  const decisionNotes = [];

  for (const grp of Array.isArray(turnGroups) ? turnGroups : []) {
    const items = Array.isArray(grp) ? grp : [grp];
    const callById = new Map();

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (protocol === 'openai_chat') {
        if (item.role === 'assistant') {
          if (typeof item.content === 'string' && item.content.trim()) {
            decisionNotes.push(item.content.replace(/\s+/g, ' ').trim().slice(0, 200));
            collectPathsFromText(item.content, fileSet);
          }
          for (const tc of item.tool_calls || []) {
            const name = tc?.function?.name || tc?.name || 'tool';
            callById.set(tc?.id, { name, args: tc?.function?.arguments || '' });
          }
        } else if (item.role === 'tool') {
          const meta = callById.get(item.tool_call_id) || { name: 'tool', args: '' };
          collectToolEventRecord(meta.name, meta.args, item.content, fileSet, actionLines);
        } else if (item.role === 'user' && typeof item.content === 'string' && item.content.trim()) {
          collectPathsFromText(item.content, fileSet);
        }
      } else if (protocol === 'openai_responses') {
        if (item.type === 'function_call') {
          callById.set(item.call_id || item.id, { name: item.name || 'tool', args: item.arguments || '' });
        } else if (item.type === 'function_call_output') {
          const meta = callById.get(item.call_id) || { name: 'tool', args: '' };
          collectToolEventRecord(meta.name, meta.args, item.output, fileSet, actionLines);
        } else if (item.type === 'message' || item.role === 'assistant') {
          const txt = Array.isArray(item.content)
            ? item.content.map((c) => c?.text || '').filter(Boolean).join(' ')
            : String(item.content || '');
          if (txt.trim()) {
            decisionNotes.push(txt.replace(/\s+/g, ' ').trim().slice(0, 200));
            collectPathsFromText(txt, fileSet);
          }
        }
      } else if (protocol === 'anthropic') {
        if (item.role === 'assistant' && Array.isArray(item.content)) {
          for (const blk of item.content) {
            if (blk?.type === 'text' && blk.text) {
              decisionNotes.push(String(blk.text).replace(/\s+/g, ' ').trim().slice(0, 200));
              collectPathsFromText(blk.text, fileSet);
            } else if (blk?.type === 'tool_use') {
              callById.set(blk.id, { name: blk.name || 'tool', args: blk.input || {} });
            }
          }
        } else if (item.role === 'user' && Array.isArray(item.content)) {
          for (const blk of item.content) {
            if (blk?.type === 'tool_result') {
              const meta = callById.get(blk.tool_use_id) || { name: 'tool', args: '' };
              collectToolEventRecord(meta.name, meta.args, blk.content, fileSet, actionLines);
            }
          }
        }
      } else if (protocol === 'gemini') {
        if (item.role === 'model' && Array.isArray(item.parts)) {
          for (const p of item.parts) {
            if (p?.text) {
              decisionNotes.push(String(p.text).replace(/\s+/g, ' ').trim().slice(0, 200));
              collectPathsFromText(p.text, fileSet);
            }
          }
        } else if (item.role === 'user' && Array.isArray(item.parts)) {
          for (const p of item.parts) {
            if (p?.functionResponse?.name) {
              collectToolEventRecord(
                p.functionResponse.name,
                {},
                p.functionResponse.response?.result || '',
                fileSet,
                actionLines
              );
            }
          }
        }
      }
    }
  }

  const sections = [];
  const cleanPrev = String(existingSummary || '').trim();
  if (cleanPrev) {
    sections.push(`【此前工作记忆】\n${truncateTextToTokenBudget(cleanPrev, Math.max(120, Math.floor(maxTokens * 0.42)), { mode: 'head_tail', label: '此前摘要' })}`);
  }
  const filesArr = [...fileSet].slice(0, 20);
  if (filesArr.length > 0) {
    sections.push(`已涉及文件: ${filesArr.join(', ')}`);
  }
  if (actionLines.length > 0) {
    sections.push(`已执行工具记录:\n${actionLines.slice(-12).join('\n')}`);
  }
  if (decisionNotes.length > 0) {
    sections.push(`关键中间结论:\n${decisionNotes.slice(-6).map((n) => `- ${n}`).join('\n')}`);
  }
  if (sections.length === 0) return cleanPrev;
  return truncateTextToTokenBudget(sections.join('\n\n'), maxTokens, { mode: 'head_tail', label: '工作记忆检查点' });
}

function buildCompactTurnTranscript(protocol, turnGroups = [], maxTokens = 4000) {
  const lines = [];
  for (let gIdx = 0; gIdx < turnGroups.length; gIdx += 1) {
    const grp = Array.isArray(turnGroups[gIdx]) ? turnGroups[gIdx] : [turnGroups[gIdx]];
    for (const item of grp) {
      if (!item || typeof item !== 'object') continue;
      const shrunk = getItemTextSetter(protocol, item, 400);
      lines.push(`[#${gIdx + 1}] ${JSON.stringify(shrunk).slice(0, 900)}`);
    }
  }
  return truncateTextToTokenBudget(lines.join('\n'), maxTokens, { mode: 'head_tail', label: '历史执行流水' });
}

export function trimConversationToBudget(
  protocol,
  { systemPrompt = '', items = [], budget, existingSummary = '', forceAggressive = false, skipTurnRoll = false }
) {
  const maxIn = Math.max(512, budget?.maxInputTokens || DEFAULT_SAFE_CONTEXT_WINDOW);
  const watermarks = computeContextWatermarks({ maxInputTokens: maxIn });
  let nextSys = mergeWorkingMemoryIntoSystemPrompt(systemPrompt, existingSummary);
  const sysCap = Math.max(128, Math.floor(maxIn * 0.34));
  if (nextSys && estimateTokens(nextSys) > sysCap) {
    nextSys = truncateTextToTokenBudget(nextSys, sysCap, { mode: 'head', label: '系统提示词' });
  }

  const list = Array.isArray(items) ? [...items] : [];
  if (list.length === 0) {
    const est0 = estimateTokens(nextSys);
    return {
      systemPrompt: nextSys,
      items: [],
      compacted: false,
      droppedTurns: 0,
      compactionLevel: null,
      workingMemorySummary: String(existingSummary || '').trim(),
      estimatedInputTokens: est0,
      maxInputTokens: maxIn,
      contextWindow: budget?.contextWindow || DEFAULT_SAFE_CONTEXT_WINDOW,
      ratio: Number((est0 / maxIn).toFixed(4))
    };
  }

  // Separate pinned system + initial user prompt from subsequent turns
  const pinnedPrefix = [];
  let idx = 0;
  if (protocol === 'openai_chat' && list[0]?.role === 'system') {
    pinnedPrefix.push({ ...list[0], content: nextSys || list[0].content });
    idx = 1;
  }
  if (idx < list.length) {
    pinnedPrefix.push(list[idx]);
    idx += 1;
  }

  const syncSysIntoPrefix = () => {
    if (protocol === 'openai_chat' && pinnedPrefix[0]?.role === 'system') {
      pinnedPrefix[0] = { ...pinnedPrefix[0], content: nextSys };
    }
  };

  let turnGroups = groupTurnItems(protocol, list.slice(idx));
  let compacted = false;
  let droppedTurns = 0;
  let compactionLevel = null;
  let workingMemorySummary = String(existingSummary || '').trim();
  const droppedGroups = [];

  const totalTokens = (pref, grps) => {
    const sysTok = protocol === 'openai_chat' && pref[0]?.role === 'system' ? 0 : estimateTokens(nextSys);
    return sysTok + estimateTokens([...pref, ...grps.flat()]);
  };

  // Tier L1 (>= 70% fold70 or forced): fold older tool results while preserving latest 2 turns intact
  const keepRecentCount = turnGroups.length > 2 ? 2 : 1;
  if ((forceAggressive || totalTokens(pinnedPrefix, turnGroups) >= watermarks.fold70) && turnGroups.length > 1) {
    const olderToolCap = Math.min(1800, Math.max(140, Math.floor(maxIn * 0.04)));
    turnGroups = turnGroups.map((grp, gIdx) => {
      if (gIdx >= turnGroups.length - keepRecentCount) return grp;
      return grp.map((item) => {
        const shrunk = getItemTextSetter(protocol, item, olderToolCap);
        if (shrunk !== item) {
          compacted = true;
          if (!compactionLevel) compactionLevel = 'L1';
        }
        return shrunk;
      });
    });
  }

  // Tier L2/L3 (>= 82% compact82 when forceAggressive or > maxIn): condense oldest turns into structured working memory
  if (!skipTurnRoll) {
    const rollTarget = forceAggressive ? watermarks.compact82 : maxIn;
    while (totalTokens(pinnedPrefix, turnGroups) > rollTarget && turnGroups.length > 1) {
      const removed = turnGroups.shift();
      droppedGroups.push(removed);
      droppedTurns += 1;
      compacted = true;
    }

    if (droppedGroups.length > 0) {
      const summaryCap = Math.min(2400, Math.max(240, Math.floor(maxIn * 0.14)));
      workingMemorySummary = extractStructuredTurnSummary(protocol, droppedGroups, {
        existingSummary: workingMemorySummary,
        maxTokens: summaryCap
      });
      nextSys = mergeWorkingMemoryIntoSystemPrompt(nextSys, workingMemorySummary);
      if (estimateTokens(nextSys) > sysCap) {
        nextSys = truncateTextToTokenBudget(nextSys, sysCap, { mode: 'head_tail', label: '系统提示词与工作记忆' });
      }
      syncSysIntoPrefix();
      compactionLevel = totalTokens(pinnedPrefix, turnGroups) >= watermarks.emergency92 ? 'L3' : 'L2';
    }

    // Emergency L3 fallback: shrink initial user message and/or remaining latest tool outputs so total <= maxIn
    if (totalTokens(pinnedPrefix, turnGroups) > maxIn) {
      compactionLevel = 'L3';
      const sysTok = protocol === 'openai_chat' && pinnedPrefix[0]?.role === 'system' ? 0 : estimateTokens(nextSys);
      const userItemIdx = protocol === 'openai_chat' && pinnedPrefix[0]?.role === 'system' ? 1 : 0;
      if (pinnedPrefix[userItemIdx]) {
        const userAllowance = Math.max(128, Math.floor((maxIn - sysTok) * 0.45));
        const uItem = pinnedPrefix[userItemIdx];
        if (typeof uItem.content === 'string' && estimateTokens(uItem.content) > userAllowance) {
          pinnedPrefix[userItemIdx] = {
            ...uItem,
            content: truncateTextToTokenBudget(uItem.content, userAllowance, { label: '用户任务' })
          };
          compacted = true;
        } else if (Array.isArray(uItem.parts) && typeof uItem.parts[0]?.text === 'string' && estimateTokens(uItem.parts[0].text) > userAllowance) {
          const nextParts = [...uItem.parts];
          nextParts[0] = {
            ...nextParts[0],
            text: truncateTextToTokenBudget(nextParts[0].text, userAllowance, { label: '用户任务' })
          };
          pinnedPrefix[userItemIdx] = { ...uItem, parts: nextParts };
          compacted = true;
        }
      }
      if (totalTokens(pinnedPrefix, turnGroups) > maxIn && turnGroups.length > 0) {
        const remainingForTail = Math.max(128, maxIn - sysTok - estimateTokens(pinnedPrefix) - 48);
        turnGroups = turnGroups.map((grp) =>
          grp.map((item) => {
            const shrunk = getItemTextSetter(protocol, item, remainingForTail);
            if (shrunk !== item) compacted = true;
            return shrunk;
          })
        );
      }
    }
  }

  const finalItems = [...pinnedPrefix, ...turnGroups.flat()];
  const est = totalTokens(pinnedPrefix, turnGroups);
  return {
    systemPrompt: nextSys,
    items: finalItems,
    compacted,
    droppedTurns,
    compactionLevel,
    workingMemorySummary,
    estimatedInputTokens: est,
    maxInputTokens: maxIn,
    contextWindow: budget?.contextWindow || DEFAULT_SAFE_CONTEXT_WINDOW,
    ratio: Number((est / maxIn).toFixed(4))
  };
}

/**
 * Hybrid L1 -> L2 LLM Working Memory -> L3 emergency context compaction.
 */
export async function compactConversationHybrid(
  protocol,
  {
    systemPrompt = '',
    items = [],
    budget,
    existingSummary = '',
    summarizeImpl = null,
    signal = null
  }
) {
  const maxIn = Math.max(512, budget?.maxInputTokens || DEFAULT_SAFE_CONTEXT_WINDOW);
  const watermarks = computeContextWatermarks({ maxInputTokens: maxIn });
  const list = Array.isArray(items) ? [...items] : [];

  const l1Trim = trimConversationToBudget(protocol, {
    systemPrompt,
    items: list,
    budget,
    existingSummary,
    skipTurnRoll: true
  });

  if (
    typeof summarizeImpl !== 'function' ||
    l1Trim.estimatedInputTokens < watermarks.compact82
  ) {
    if (l1Trim.estimatedInputTokens <= maxIn) {
      return {
        ...l1Trim,
        summarySource: l1Trim.compacted ? 'local' : 'none',
        mutatedItems: null
      };
    }
    const localTrim = trimConversationToBudget(protocol, {
      systemPrompt,
      items: list,
      budget,
      existingSummary
    });
    return {
      ...localTrim,
      summarySource: localTrim.compacted ? 'local' : 'none',
      mutatedItems: localTrim.droppedTurns > 0 ? localTrim.items : null
    };
  }

  // Separate prefix and folded turn groups from L1-compacted items
  const pinnedPrefix = [];
  let idx = 0;
  const workingItems = [...l1Trim.items];
  if (protocol === 'openai_chat' && workingItems[0]?.role === 'system') {
    pinnedPrefix.push(workingItems[0]);
    idx = 1;
  }
  if (idx < workingItems.length) {
    pinnedPrefix.push(workingItems[idx]);
    idx += 1;
  }

  const turnGroups = groupTurnItems(protocol, workingItems.slice(idx));
  if (turnGroups.length <= 2) {
    if (l1Trim.estimatedInputTokens <= maxIn) {
      return {
        ...l1Trim,
        summarySource: l1Trim.compacted ? 'local' : 'none',
        mutatedItems: null
      };
    }
    const localTrim = trimConversationToBudget(protocol, {
      systemPrompt,
      items: list,
      budget,
      existingSummary
    });
    return {
      ...localTrim,
      summarySource: localTrim.compacted ? 'local' : 'none',
      mutatedItems: localTrim.droppedTurns > 0 ? localTrim.items : null
    };
  }

  const olderGroups = turnGroups.slice(0, -2);
  const keptGroups = turnGroups.slice(-2);
  const summaryCap = Math.min(2000, Math.max(320, Math.floor(maxIn * 0.12)));
  const transcript = buildCompactTurnTranscript(protocol, olderGroups, Math.min(8000, Math.floor(maxIn * 0.35)));

  let workingMemorySummary = '';
  let summarySource = 'local-fallback';
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), 12000);
  const onParentAbort = () => timeoutCtrl.abort();
  signal?.addEventListener?.('abort', onParentAbort, { once: true });
  try {
    const llmSummary = await summarizeImpl({
      transcript,
      existingSummary: l1Trim.workingMemorySummary || existingSummary,
      maxTokens: summaryCap,
      signal: timeoutCtrl.signal
    });
    if (llmSummary && String(llmSummary).trim()) {
      workingMemorySummary = truncateTextToTokenBudget(String(llmSummary).trim(), summaryCap, {
        mode: 'head_tail',
        label: '模型工作记忆摘要'
      });
      summarySource = 'llm';
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    workingMemorySummary = '';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onParentAbort);
  }

  if (!workingMemorySummary) {
    workingMemorySummary = extractStructuredTurnSummary(protocol, olderGroups, {
      existingSummary: l1Trim.workingMemorySummary || existingSummary,
      maxTokens: summaryCap
    });
    summarySource = 'local-fallback';
  }

  const compactedItems = [...pinnedPrefix, ...keptGroups.flat()];
  const finalTrim = trimConversationToBudget(protocol, {
    systemPrompt: l1Trim.systemPrompt,
    items: compactedItems,
    budget,
    existingSummary: workingMemorySummary
  });

  return {
    ...finalTrim,
    compacted: true,
    droppedTurns: l1Trim.droppedTurns + olderGroups.length,
    compactionLevel: finalTrim.compactionLevel === 'L3' ? 'L3' : 'L2',
    workingMemorySummary,
    summarySource,
    mutatedItems: finalTrim.items
  };
}
