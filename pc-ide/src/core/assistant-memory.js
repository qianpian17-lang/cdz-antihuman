import crypto from 'node:crypto';

export const MEMORY_OPS_START = '<<<MEMORY_OPS>>>';
export const MEMORY_OPS_END = '<<<END_MEMORY_OPS>>>';

export const HABIT_CATEGORIES = Object.freeze(['language', 'style', 'workflow', 'other']);
export const HABIT_CATEGORY_LABELS = Object.freeze({
  language: '语言',
  style: '风格',
  workflow: '流程',
  other: '其他'
});

const ENGLISH_HABIT_RE =
  /(?:(?:持续|全程|一直|以后都|始终|全部|请用|保持|长期).{0,8}(?:英语|英文)|(?:英语|英文)(?:对话|交流|回复|沟通)|always\s+(?:reply|respond|speak|chat|communicate)\s+in\s+english|english\s+only|speak\s+english\s+only|keep\s+(?:our\s+)?(?:conversation|chat)\s+in\s+english|respond\s+in\s+english)/i;
const CHINESE_REVERT_RE =
  /(?:(?:改回|切换回?|恢复|以后都用|全程用|改用).{0,6}(?:中文|汉语|简体中文)|(?:中文|汉语)(?:对话|交流|回复|沟通)|reply\s+in\s+chinese|chinese\s+only|switch\s+back\s+to\s+chinese|respond\s+in\s+chinese)/i;
const BILINGUAL_HABIT_RE = /(?:中英双语|双语回复|双语对话|bilingual)/i;
const ONE_QUESTION_RE = /(?:一次一问|每次只问一个问题|one\s+question\s+at\s+a\s+time)/i;
const CONCISE_STYLE_RE =
  /(?:简洁回答|精简回复|简明扼要|be\s+concise|keep\s+replies?\s+(?:short|concise)|concise\s+(?:replies?|responses?|answers?))/i;
const CONFIRM_FIRST_RE = /(?:确认后再动手|先确认再(?:改|写|做|执行)|confirm\s+before\s+(?:acting|coding|editing))/i;
const DEPRECATE_DIRECTIVE_RE =
  /(?:废除|取消|不要(?:再)?|删掉|删除|移除|去掉|放弃|弃用|撤销|drop|remove|cancel|deprecate)\s*[「“"'`]?([^\n，。,.！!？?；;]{2,60})[」”"'`]?/gi;
const REPLACEMENT_CLAUSE_RE =
  /(?:改为|换成|改成|instead\s+use|replace\s+with)\s*([^\n。！？.!?；;]{2,80})/i;
const SUMMARY_QUERY_RE =
  /^(?:please\s+)?(?:summarize|summarise|recap|overview|list\s+(?:our|the|current)|总结|梳理|回顾|概览|汇总|列出)(?:[\s，,。：:]*(?:our|the|current|all|一下|当前|目前|已有|核心)|\b)/i;

const GENERIC_DEPRECATE_FILLER_TOKENS = new Set([
  '支持',
  '使用',
  '采用',
  '增加',
  '新增',
  '功能',
  '模块',
  '页面',
  '特性',
  '原本',
  '之前',
  '以前',
  '现在',
  '改为',
  '换成',
  '导出',
  '显示',
  'support',
  'add',
  'use',
  'with',
  'for',
  'the',
  'only',
  'feature',
  'export',
  'mode'
]);

function extractMatchTokens(rawPhrase = '') {
  const s = String(rawPhrase || '').toLowerCase();
  const ascii = s.match(/[a-z0-9]{2,}/g) || [];
  const cjkRaw = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const cjk = [];
  for (const chunk of cjkRaw) {
    let trimmed = chunk.replace(/^(?:导出|支持|使用|采用|增加|新增|取消|不要|改为|换成|只用|只有|仅)/, '');
    if (trimmed.length >= 2) cjk.push(trimmed);
    else cjk.push(chunk);
  }
  const combined = [...ascii, ...cjk]
    .map((t) => normalizeCompareKey(t))
    .filter((t) => t.length >= 2 && !GENERIC_DEPRECATE_FILLER_TOKENS.has(t));
  return [...new Set(combined)];
}

const TRIVIAL_PROMPT_RE =
  /^(?:好的?|好啊|嗯+|行|可以|ok|okay|yes|no|sure|thanks|thank you|谢谢|继续|按推荐来|按你推荐|就这样|发布任务|你来发布任务|开始吧|got it)[!！.。?？\s]*$/i;
const EXPLICIT_REQ_CUE_RE =
  /(?:需求是|我需要|需要支持|新增|增加|实现|做一个|打造|要求|必须支持|核心功能|i need|we need|build a|create a|feature:|requirement:)/i;

function makeId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeCompareKey(text = '') {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[\s，。,.！!？?；;:：'"`()（）[\]{}<>《》「」【】—_-]+/g, '');
}

function normalizeHabitCategory(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return HABIT_CATEGORIES.includes(clean) ? clean : 'other';
}

function normalizeSource(raw) {
  return String(raw || '').trim().toLowerCase() === 'manual' ? 'manual' : 'auto';
}

function isEnglishTextHint(text = '') {
  const s = String(text || '');
  return /(?:english|英语|英文)/i.test(s) && !/(?:中文|汉语|chinese|双语|bilingual)/i.test(s);
}

function isChineseTextHint(text = '') {
  const s = String(text || '');
  return /(?:中文|汉语|chinese)/i.test(s) && !/(?:english|英语|英文|双语|bilingual)/i.test(s);
}

export function sanitizeAssistantHabits(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  const now = Date.now();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content || '').trim().slice(0, 300);
    if (!content) continue;
    const id = String(item.id || '').trim() || makeId('hab');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      category: normalizeHabitCategory(item.category),
      content,
      enabled: item.enabled !== false,
      source: normalizeSource(item.source),
      createdAt: Number(item.createdAt) || now,
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || now
    });
    if (out.length >= 60) break;
  }
  return out;
}

export function sanitizeSessionAssistantMemory(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(src.requirements) ? src.requirements : [];
  const out = [];
  const seen = new Set();
  const now = Date.now();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || item.detail || '').trim().slice(0, 80);
    const detail = String(item.detail || item.title || '').trim().slice(0, 500);
    if (!title && !detail) continue;
    const id = String(item.id || '').trim() || makeId('req');
    if (seen.has(id)) continue;
    seen.add(id);
    const status = String(item.status || '').trim().toLowerCase() === 'deprecated' ? 'deprecated' : 'active';
    const createdAt = Number(item.createdAt) || now;
    const updatedAt = Number(item.updatedAt) || createdAt;
    out.push({
      id,
      title: title || detail.slice(0, 48),
      detail: detail || title,
      status,
      source: normalizeSource(item.source),
      createdAt,
      updatedAt,
      deprecatedAt: status === 'deprecated' ? Number(item.deprecatedAt) || updatedAt : null
    });
    if (out.length >= 120) break;
  }
  return {
    requirements: out,
    updatedAt: Number(src.updatedAt) || (out.length > 0 ? Math.max(...out.map((r) => r.updatedAt)) : now)
  };
}

export function hasEnglishLanguageHabit(habits = []) {
  return sanitizeAssistantHabits(habits).some(
    (h) => h.enabled !== false && (h.category === 'language' || /(?:english|英语|英文)/i.test(h.content)) && isEnglishTextHint(h.content)
  );
}

export function buildAssistantMemoryPromptBlock({ habits = [], requirements = [] } = {}) {
  const cleanHabits = sanitizeAssistantHabits(habits).filter((h) => h.enabled !== false);
  const cleanReqs = sanitizeSessionAssistantMemory({ requirements }).requirements;
  const activeReqs = cleanReqs.filter((r) => r.status === 'active');
  const deprecatedReqs = cleanReqs.filter((r) => r.status === 'deprecated');

  if (cleanHabits.length === 0 && activeReqs.length === 0 && deprecatedReqs.length === 0) {
    return '';
  }

  const sections = [];
  if (cleanHabits.length > 0) {
    const langHabits = cleanHabits.filter((h) => h.category === 'language' || /(?:english|英语|英文|中文|bilingual|双语)/i.test(h.content));
    const lines = [
      '【最高优先级·全局助手习惯与对话约束（跨会话持续生效，强制覆盖下文默认语言与风格设定）】'
    ];
    if (hasEnglishLanguageHabit(cleanHabits)) {
      lines.push(
        '[HIGHEST PRIORITY OVERRIDE] User language habit is ACTIVE: Respond strictly in English for all conversational replies, questions, summaries, and explanations (even though base system instructions below are written in Chinese), unless explicitly switched back by the user.'
      );
    } else if (langHabits.length > 0) {
      lines.push(
        '[HIGHEST PRIORITY OVERRIDE] Follow the active language preference below strictly over any conflicting default prompt phrasing.'
      );
    }
    cleanHabits.forEach((h, idx) => {
      const catLabel = HABIT_CATEGORY_LABELS[h.category] || '其他';
      lines.push(`${idx + 1}. [${catLabel}] ${h.content}`);
    });
    sections.push(lines.join('\n'));
  }

  if (activeReqs.length > 0) {
    const lines = ['【当前会话已确认的有效需求清单（Active Requirements，对话与生成 DEV_PROMPT 必须持续覆盖）】'];
    activeReqs.forEach((r, idx) => {
      const body = r.detail && r.detail !== r.title ? `${r.title}：${r.detail}` : r.title;
      lines.push(`${idx + 1}. ${body}`);
    });
    sections.push(lines.join('\n'));
  }

  if (deprecatedReqs.length > 0) {
    const lines = [
      '【已废除/禁止恢复的需求红线（Deprecated Requirements — 严禁在回复、方案或 <<<DEV_PROMPT>>> 中重新引入）】'
    ];
    deprecatedReqs.forEach((r, idx) => {
      const body = r.detail && r.detail !== r.title ? `${r.title}：${r.detail}` : r.title;
      lines.push(`${idx + 1}. [已废除] ${body}`);
    });
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}

export function buildMemoryOpsInstructionBlock() {
  return [
    '【持续记忆同步协议（系统后台自动解析，用户不可见）】',
    `当且仅当本轮用户明确提出了新的沟通习惯/偏好（例如语言、提问方式、回复风格）或明确新增、修改、废除了具体项目需求时，请在整段回复的最后一行附加结构化 JSON（必须置于 <<<END_DEV_PROMPT>>> 之后，且不要用 markdown 代码块包裹）：`,
    `${MEMORY_OPS_START}{"addHabits":[{"category":"language|style|workflow|other","content":"简明习惯描述"}],"disableHabits":["不再适用的旧习惯关键词"],"addRequirements":[{"title":"需求简标题","detail":"需求具体内容"}],"updateRequirements":[{"match":"已有需求标题关键词","title":"更新后标题","detail":"更新后内容"}],"deprecateRequirements":["被废除的旧需求关键词"]}${MEMORY_OPS_END}`,
    '若本轮未发生任何习惯或需求变更，请完全省略该标签。'
  ].join('\n');
}

function emptyMemoryOps() {
  return {
    addHabits: [],
    disableHabits: [],
    addRequirements: [],
    updateRequirements: [],
    deprecateRequirements: []
  };
}

function mergeParsedOps(target, parsed) {
  if (!parsed || typeof parsed !== 'object') return;
  if (Array.isArray(parsed.addHabits)) target.addHabits.push(...parsed.addHabits);
  if (Array.isArray(parsed.disableHabits)) target.disableHabits.push(...parsed.disableHabits);
  if (Array.isArray(parsed.addRequirements)) target.addRequirements.push(...parsed.addRequirements);
  if (Array.isArray(parsed.updateRequirements)) target.updateRequirements.push(...parsed.updateRequirements);
  if (Array.isArray(parsed.deprecateRequirements)) target.deprecateRequirements.push(...parsed.deprecateRequirements);
}

export function extractMemoryOpsFromReply(rawText = '') {
  const raw = String(rawText || '');
  const ops = emptyMemoryOps();
  let hadBlock = false;

  const blockRe = /<<<MEMORY_OPS>>>([\s\S]*?)<<<END_MEMORY_OPS>>>/g;
  let cleaned = raw.replace(blockRe, (_, inner) => {
    hadBlock = true;
    const jsonText = String(inner || '').trim();
    if (jsonText) {
      try {
        mergeParsedOps(ops, JSON.parse(jsonText));
      } catch {
        const matchObj = jsonText.match(/\{[\s\S]*\}/);
        if (matchObj) {
          try {
            mergeParsedOps(ops, JSON.parse(matchObj[0]));
          } catch {}
        }
      }
    }
    return '';
  });

  const startIdx = cleaned.indexOf(MEMORY_OPS_START);
  if (startIdx !== -1) {
    hadBlock = true;
    const trailing = cleaned.slice(startIdx + MEMORY_OPS_START.length).trim();
    const matchObj = trailing.match(/\{[\s\S]*\}/);
    if (matchObj) {
      try {
        mergeParsedOps(ops, JSON.parse(matchObj[0]));
      } catch {}
    }
    cleaned = cleaned.slice(0, startIdx);
  }

  if (hadBlock) {
    cleaned = cleaned
      .replace(/```(?:json)?\s*```\s*$/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  return {
    displayText: hadBlock ? cleaned : raw,
    ops,
    hadBlock
  };
}

function trailingStartPrefixLength(text) {
  const maxCheck = Math.min(text.length, MEMORY_OPS_START.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (MEMORY_OPS_START.startsWith(text.slice(text.length - len))) {
      return len;
    }
  }
  return 0;
}

function trailingEndPrefixLength(text) {
  const maxCheck = Math.min(text.length, MEMORY_OPS_END.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (MEMORY_OPS_END.startsWith(text.slice(text.length - len))) {
      return len;
    }
  }
  return 0;
}

/**
 * 流式增量过滤器：支持任意分片边界剥离 <<<MEMORY_OPS>>>...<<<END_MEMORY_OPS>>>，
 * 防止半截标签泄露到前端对话气泡。
 */
export function createMemoryOpsStreamFilter(onDelta) {
  let pending = '';
  let insideBlock = false;
  let flushed = false;

  const emit = (text) => {
    if (text && typeof onDelta === 'function') {
      onDelta(text);
    }
  };

  return {
    push(chunk) {
      if (chunk == null || flushed) return;
      pending += String(chunk);

      while (pending.length > 0) {
        if (!insideBlock) {
          const startIdx = pending.indexOf(MEMORY_OPS_START);
          if (startIdx >= 0) {
            emit(pending.slice(0, startIdx));
            pending = pending.slice(startIdx + MEMORY_OPS_START.length);
            insideBlock = true;
            continue;
          }
          const hold = trailingStartPrefixLength(pending);
          if (hold > 0) {
            emit(pending.slice(0, pending.length - hold));
            pending = pending.slice(pending.length - hold);
            break;
          }
          emit(pending);
          pending = '';
          break;
        } else {
          const endIdx = pending.indexOf(MEMORY_OPS_END);
          if (endIdx >= 0) {
            pending = pending.slice(endIdx + MEMORY_OPS_END.length);
            insideBlock = false;
            continue;
          }
          const hold = trailingEndPrefixLength(pending);
          pending = hold > 0 ? pending.slice(pending.length - hold) : '';
          break;
        }
      }
    },
    flush() {
      if (flushed) return;
      flushed = true;
      if (!insideBlock && pending) {
        emit(pending);
      }
      pending = '';
    }
  };
}

export function inferFallbackMemoryOps(
  userPrompt = '',
  { habits = [], requirements = [], isLocalFallback = false, existingOps = null } = {}
) {
  const prompt = String(userPrompt || '').trim();
  const out = emptyMemoryOps();
  if (!prompt) return out;

  const existingHabits = sanitizeAssistantHabits(habits);
  const activeReqs = sanitizeSessionAssistantMemory({ requirements }).requirements.filter((r) => r.status === 'active');

  let matchedLanguageDirective = false;
  if (CHINESE_REVERT_RE.test(prompt)) {
    matchedLanguageDirective = true;
    for (const h of existingHabits) {
      if (h.enabled !== false && isEnglishTextHint(h.content)) {
        out.disableHabits.push(h.id);
      }
    }
    out.addHabits.push({
      category: 'language',
      content: '使用简体中文进行对话与回复',
      source: 'auto'
    });
  } else if (BILINGUAL_HABIT_RE.test(prompt)) {
    matchedLanguageDirective = true;
    out.addHabits.push({
      category: 'language',
      content: '使用中英双语进行对话与回复',
      source: 'auto'
    });
  } else if (ENGLISH_HABIT_RE.test(prompt)) {
    matchedLanguageDirective = true;
    for (const h of existingHabits) {
      if (h.enabled !== false && isChineseTextHint(h.content)) {
        out.disableHabits.push(h.id);
      }
    }
    out.addHabits.push({
      category: 'language',
      content: '持续使用英语（English）进行对话与回复',
      source: 'auto'
    });
  }

  let matchedStyleOrWorkflowDirective = false;
  if (ONE_QUESTION_RE.test(prompt)) {
    matchedStyleOrWorkflowDirective = true;
    out.addHabits.push({
      category: 'workflow',
      content: '澄清需求时每次只问一个最关键问题（一次一问）',
      source: 'auto'
    });
  }
  if (CONCISE_STYLE_RE.test(prompt)) {
    matchedStyleOrWorkflowDirective = true;
    out.addHabits.push({
      category: 'style',
      content: '保持回复简洁明了、突出重点',
      source: 'auto'
    });
  }
  if (CONFIRM_FIRST_RE.test(prompt)) {
    matchedStyleOrWorkflowDirective = true;
    out.addHabits.push({
      category: 'workflow',
      content: '涉及方案变更或动作前先请用户确认再继续',
      source: 'auto'
    });
  }

  // Deterministic deprecate match against active requirements (supports cross-language & keyword fallback)
  DEPRECATE_DIRECTIVE_RE.lastIndex = 0;
  let depMatch;
  const matchedDepIds = new Set();
  while ((depMatch = DEPRECATE_DIRECTIVE_RE.exec(prompt)) !== null) {
    const rawClause = String(depMatch[1] || '').trim();
    const targetPhrase = normalizeCompareKey(rawClause);
    if (targetPhrase.length < 2) continue;
    const tokens = extractMatchTokens(rawClause);
    for (const req of activeReqs) {
      const titleKey = normalizeCompareKey(req.title);
      const detailKey = normalizeCompareKey(req.detail);
      const rawCombined = `${req.title || ''} ${req.detail || ''}`.toLowerCase();
      const exactHit =
        (titleKey && (titleKey.includes(targetPhrase) || targetPhrase.includes(titleKey))) ||
        (detailKey && detailKey.includes(targetPhrase));
      const tokenHit =
        !exactHit &&
        tokens.some((tok) => {
          if (/^[a-z0-9]+$/.test(tok)) {
            const wordRe = new RegExp(`(?:^|[^a-z0-9])${tok}(?:[^a-z0-9]|$)`, 'i');
            return wordRe.test(rawCombined) || (tok.length >= 3 && (titleKey.includes(tok) || detailKey.includes(tok)));
          }
          return (titleKey && titleKey.includes(tok)) || (detailKey && detailKey.includes(tok));
        });
      if ((exactHit || tokenHit) && !matchedDepIds.has(req.id)) {
        matchedDepIds.add(req.id);
        out.deprecateRequirements.push(req.id);
      }
    }
  }

  // If user replaced a deprecated clause inline (e.g. "不要导出 PDF，改为只导出 Markdown"), capture replacement cleanly
  if (out.deprecateRequirements.length > 0) {
    const repMatch = REPLACEMENT_CLAUSE_RE.exec(prompt);
    if (repMatch && repMatch[1]) {
      const cleanRep = repMatch[1].replace(/\s+/g, ' ').trim();
      if (cleanRep.length >= 2) {
        out.addRequirements.push({
          title: cleanRep.slice(0, 40),
          detail: cleanRep.slice(0, 220),
          source: 'auto'
        });
      }
    }
  }

  const hasLlmReqOps =
    existingOps &&
    ((Array.isArray(existingOps.addRequirements) && existingOps.addRequirements.length > 0) ||
      (Array.isArray(existingOps.updateRequirements) && existingOps.updateRequirements.length > 0) ||
      (Array.isArray(existingOps.deprecateRequirements) && existingOps.deprecateRequirements.length > 0));

  const pureMetaDirective =
    (matchedLanguageDirective || matchedStyleOrWorkflowDirective) &&
    prompt.length < 90 &&
    !EXPLICIT_REQ_CUE_RE.test(prompt);
  const pureSummaryQuery = SUMMARY_QUERY_RE.test(prompt) && !EXPLICIT_REQ_CUE_RE.test(prompt);

  if (
    !hasLlmReqOps &&
    out.deprecateRequirements.length === 0 &&
    !TRIVIAL_PROMPT_RE.test(prompt) &&
    !pureMetaDirective &&
    !pureSummaryQuery &&
    (isLocalFallback || EXPLICIT_REQ_CUE_RE.test(prompt)) &&
    prompt.length >= 6
  ) {
    const cleanBody = prompt.replace(/\s+/g, ' ').trim();
    const firstSentence = cleanBody.split(/[。！？.!?\n]/).find((s) => s.trim().length > 0) || cleanBody;
    out.addRequirements.push({
      title: firstSentence.trim().slice(0, 40),
      detail: cleanBody.slice(0, 220),
      source: 'auto'
    });
  }

  return out;
}

export function mergeMemoryOps(primary = {}, secondary = {}) {
  const merged = emptyMemoryOps();
  mergeParsedOps(merged, primary);
  mergeParsedOps(merged, secondary);
  return merged;
}

export function applyMemoryOps({ habits = [], requirements = [], ops = {}, now = Date.now() } = {}) {
  const nextHabits = sanitizeAssistantHabits(habits).map((h) => ({ ...h }));
  const nextReqs = sanitizeSessionAssistantMemory({ requirements }).requirements.map((r) => ({ ...r }));
  let changed = false;
  const summary = {
    habitsAdded: 0,
    habitsDisabled: 0,
    reqsAdded: 0,
    reqsUpdated: 0,
    reqsDeprecated: 0
  };

  for (const rawTarget of Array.isArray(ops?.disableHabits) ? ops.disableHabits : []) {
    const cleanTarget = String(rawTarget || '').trim();
    if (!cleanTarget) continue;
    const normTarget = normalizeCompareKey(cleanTarget);
    for (const h of nextHabits) {
      const normContent = normalizeCompareKey(h.content);
      const matched =
        h.id === cleanTarget ||
        (normTarget && normContent && (normContent.includes(normTarget) || normTarget.includes(normContent)));
      if (matched && h.enabled !== false) {
        h.enabled = false;
        h.updatedAt = now;
        changed = true;
        summary.habitsDisabled += 1;
      }
    }
  }

  for (const rawItem of Array.isArray(ops?.addHabits) ? ops.addHabits : []) {
    const content = String(typeof rawItem === 'string' ? rawItem : rawItem?.content || '').trim().slice(0, 300);
    if (!content) continue;
    const category = normalizeHabitCategory(typeof rawItem === 'object' ? rawItem?.category : 'other');
    const source = normalizeSource(typeof rawItem === 'object' ? rawItem?.source : 'auto');
    const normContent = normalizeCompareKey(content);

    const existing = nextHabits.find((h) => normalizeCompareKey(h.content) === normContent);
    if (existing) {
      if (existing.enabled === false) {
        existing.enabled = true;
        existing.updatedAt = now;
        changed = true;
      }
      continue;
    }

    nextHabits.push({
      id: makeId('hab'),
      category,
      content,
      enabled: true,
      source,
      createdAt: now,
      updatedAt: now
    });
    changed = true;
    summary.habitsAdded += 1;
  }

  for (const rawItem of Array.isArray(ops?.addRequirements) ? ops.addRequirements : []) {
    const title = String(typeof rawItem === 'string' ? rawItem : rawItem?.title || rawItem?.detail || '')
      .trim()
      .slice(0, 80);
    const detail = String(typeof rawItem === 'string' ? rawItem : rawItem?.detail || rawItem?.title || '')
      .trim()
      .slice(0, 500);
    if (!title && !detail) continue;
    const normTitle = normalizeCompareKey(title);
    const normDetail = normalizeCompareKey(detail);
    const dup = nextReqs.find(
      (r) =>
        r.status === 'active' &&
        ((normTitle && normalizeCompareKey(r.title) === normTitle) ||
          (normDetail && normalizeCompareKey(r.detail) === normDetail))
    );
    if (dup) {
      if (detail && detail.length > dup.detail.length) {
        dup.detail = detail;
        dup.updatedAt = now;
        changed = true;
        summary.reqsUpdated += 1;
      }
      continue;
    }
    nextReqs.push({
      id: makeId('req'),
      title: title || detail.slice(0, 48),
      detail: detail || title,
      status: 'active',
      source: normalizeSource(typeof rawItem === 'object' ? rawItem?.source : 'auto'),
      createdAt: now,
      updatedAt: now,
      deprecatedAt: null
    });
    changed = true;
    summary.reqsAdded += 1;
  }

  for (const rawUpd of Array.isArray(ops?.updateRequirements) ? ops.updateRequirements : []) {
    if (!rawUpd || typeof rawUpd !== 'object') continue;
    const matchKey = String(rawUpd.id || rawUpd.match || rawUpd.title || '').trim();
    const normMatch = normalizeCompareKey(matchKey);
    const target = nextReqs.find((r) => {
      if (r.id === matchKey) return true;
      const t = normalizeCompareKey(r.title);
      return Boolean(normMatch && t && (t.includes(normMatch) || normMatch.includes(t)));
    });
    if (!target) continue;
    const nextTitle = String(rawUpd.title || '').trim().slice(0, 80);
    const nextDetail = String(rawUpd.detail || '').trim().slice(0, 500);
    if (nextTitle) target.title = nextTitle;
    if (nextDetail) target.detail = nextDetail;
    target.updatedAt = now;
    changed = true;
    summary.reqsUpdated += 1;
  }

  for (const rawDep of Array.isArray(ops?.deprecateRequirements) ? ops.deprecateRequirements : []) {
    const cleanDep = String(typeof rawDep === 'string' ? rawDep : rawDep?.id || rawDep?.match || rawDep?.title || '').trim();
    if (!cleanDep) continue;
    const normDep = normalizeCompareKey(cleanDep);
    for (const r of nextReqs) {
      const t = normalizeCompareKey(r.title);
      const d = normalizeCompareKey(r.detail);
      const matched =
        r.id === cleanDep ||
        (normDep &&
          ((t && (t.includes(normDep) || normDep.includes(t))) || (d && d.includes(normDep))));
      if (matched && r.status !== 'deprecated') {
        r.status = 'deprecated';
        r.deprecatedAt = now;
        r.updatedAt = now;
        changed = true;
        summary.reqsDeprecated += 1;
      }
    }
  }

  return {
    habits: sanitizeAssistantHabits(nextHabits),
    requirements: sanitizeSessionAssistantMemory({ requirements: nextReqs, updatedAt: now }).requirements,
    changed,
    summary
  };
}

export function consolidateAssistantMemory({ habits = [], requirements = [], now = Date.now() } = {}) {
  const srcHabits = sanitizeAssistantHabits(habits);
  const habitByKey = new Map();
  for (const h of srcHabits) {
    const key = normalizeCompareKey(h.content);
    const prev = habitByKey.get(key);
    if (!prev) {
      habitByKey.set(key, { ...h });
    } else {
      const preferNew =
        (h.source === 'manual' && prev.source !== 'manual') ||
        (h.enabled && !prev.enabled) ||
        h.updatedAt > prev.updatedAt;
      if (preferNew) {
        habitByKey.set(key, { ...h, createdAt: Math.min(prev.createdAt, h.createdAt) });
      }
    }
  }
  const dedupedHabits = [...habitByKey.values()];

  const srcReqs = sanitizeSessionAssistantMemory({ requirements }).requirements;
  const reqByKey = new Map();
  for (const r of srcReqs) {
    const key = `${r.status}:${normalizeCompareKey(r.title)}`;
    const prev = reqByKey.get(key);
    if (!prev) {
      reqByKey.set(key, { ...r });
    } else {
      const preferNew =
        (r.source === 'manual' && prev.source !== 'manual') ||
        r.detail.length > prev.detail.length ||
        r.updatedAt > prev.updatedAt;
      if (preferNew) {
        reqByKey.set(key, { ...r, createdAt: Math.min(prev.createdAt, r.createdAt) });
      }
    }
  }
  const dedupedReqs = [...reqByKey.values()].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return {
    habits: dedupedHabits,
    requirements: dedupedReqs,
    updatedAt: now,
    removedHabits: Math.max(0, srcHabits.length - dedupedHabits.length),
    removedReqs: Math.max(0, srcReqs.length - dedupedReqs.length)
  };
}
