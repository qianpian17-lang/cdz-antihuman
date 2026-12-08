export const DEFAULT_RIGHT_SIDEBAR_SLOTS = Object.freeze(['changes', 'files', 'tree']);
export const MAX_RIGHT_SIDEBAR_SLOTS = 3;

export const FEATURE_CATALOG = Object.freeze([
  Object.freeze({
    id: 'changes',
    name: '变更文件',
    desc: '追踪本会话各 Agent 修改的源码与 Diff 预览',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPaneChanges',
    tabBtnId: 'btnRightTabChanges',
    quickBtnId: 'btnQuickTabChanges',
    badge: '默认槽位'
  }),
  Object.freeze({
    id: 'files',
    name: '文件输出',
    desc: '浏览工作区 Word/MD/HTML/PDF/TXT 输出并跳转目录',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPaneFiles',
    tabBtnId: 'btnRightTabFiles',
    quickBtnId: 'btnQuickTabFiles',
    badge: '默认槽位'
  }),
  Object.freeze({
    id: 'tree',
    name: '工作树',
    desc: '可视化查看多 Agent 规划、并行执行与验收流程图',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPaneTree',
    tabBtnId: 'btnRightTabTree',
    quickBtnId: 'btnQuickTabTree',
    badge: '默认槽位'
  }),
  Object.freeze({
    id: 'memo',
    name: '备忘录',
    desc: '随时记录待办、灵感与排错要点，支持置顶、筛选与一键发入输入框',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPaneMemo',
    tabBtnId: 'btnRightTabMemo',
    quickBtnId: 'btnQuickTabMemo',
    badge: '可用功能'
  }),
  Object.freeze({
    id: 'snippets',
    name: '代码片段库',
    desc: '收藏常用代码模板并按语言快速插入（后期补全）',
    status: 'coming_soon',
    assignableToRightSidebar: false,
    badge: '后期补全'
  }),
  Object.freeze({
    id: 'commands',
    name: '常用命令簿',
    desc: '沉淀高频构建、测试与部署命令一键复用（后期补全）',
    status: 'coming_soon',
    assignableToRightSidebar: false,
    badge: '后期补全'
  }),
  Object.freeze({
    id: 'prompts',
    name: '提示词模板',
    desc: '管理多场景系统提示词与评审规范，支持一键填入输入框与启用为前置约束',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPanePrompts',
    tabBtnId: 'btnRightTabPrompts',
    quickBtnId: 'btnQuickTabPrompts',
    badge: '可用功能'
  }),
  Object.freeze({
    id: 'assistant-memory',
    name: '需求记忆',
    desc: '管理需求助手的全局对话习惯（跨会话生效）与本会话需求清单，支持增删改查与废除旧需求',
    status: 'ready',
    assignableToRightSidebar: true,
    paneId: 'rpPaneAssistantMemory',
    tabBtnId: 'btnRightTabAssistantMemory',
    quickBtnId: 'btnQuickTabAssistantMemory',
    badge: '可用功能'
  })
]);

let dynamicAppFeatures = [];

export function setDynamicAppFeatures(appPlugins = []) {
  const list = Array.isArray(appPlugins) ? appPlugins : [];
  dynamicAppFeatures = list
    .filter((p) => p && p.id && p.enabled !== false)
    .map((p) =>
      Object.freeze({
        id: `app:${p.id}`,
        pluginId: p.id,
        name: p.shortName || p.name || p.id,
        fullName: p.name || p.shortName || p.id,
        desc: p.description || (p.mode === 'url' ? `外部工具：${p.url}` : '自定义本地应用插件'),
        status: 'ready',
        assignableToRightSidebar: true,
        isAppPlugin: true,
        mode: p.mode === 'url' ? 'url' : 'local',
        entryUrl: p.entryUrl || '',
        url: p.url || '',
        pluginDir: p.pluginDir || '',
        warnings: Array.isArray(p.warnings) ? p.warnings : [],
        paneId: 'rpPaneAppPlugin',
        badge: p.mode === 'url' ? '外部应用' : '应用插件'
      })
    );
  return dynamicAppFeatures;
}

export function getAllFeatures() {
  const readyBuiltin = FEATURE_CATALOG.filter((item) => item.status === 'ready');
  const soonBuiltin = FEATURE_CATALOG.filter((item) => item.status !== 'ready');
  return [...readyBuiltin, ...dynamicAppFeatures, ...soonBuiltin];
}

export function getFeatureById(id) {
  const key = String(id || '').trim();
  return (
    FEATURE_CATALOG.find((item) => item.id === key) ||
    dynamicAppFeatures.find((item) => item.id === key) ||
    null
  );
}

export function getAssignableRightFeatures() {
  return [...FEATURE_CATALOG, ...dynamicAppFeatures].filter(
    (item) => item.status === 'ready' && item.assignableToRightSidebar
  );
}

export function sanitizeRightSidebarSlots(rawSlots) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(rawSlots) ? rawSlots : [];
  for (const raw of list) {
    const feat = getFeatureById(raw);
    if (!feat || !feat.assignableToRightSidebar || seen.has(feat.id)) continue;
    seen.add(feat.id);
    out.push(feat.id);
    if (out.length >= MAX_RIGHT_SIDEBAR_SLOTS) break;
  }
  for (const defId of DEFAULT_RIGHT_SIDEBAR_SLOTS) {
    if (out.length >= MAX_RIGHT_SIDEBAR_SLOTS) break;
    if (!seen.has(defId)) {
      seen.add(defId);
      out.push(defId);
    }
  }
  if (out.length < MAX_RIGHT_SIDEBAR_SLOTS) {
    for (const feat of getAssignableRightFeatures()) {
      if (out.length >= MAX_RIGHT_SIDEBAR_SLOTS) break;
      if (!seen.has(feat.id)) {
        seen.add(feat.id);
        out.push(feat.id);
      }
    }
  }
  return out;
}

export function replaceRightSidebarSlot(currentSlots, slotIndex, nextFeatureId) {
  const slots = sanitizeRightSidebarSlots(currentSlots);
  const idx = Number(slotIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_RIGHT_SIDEBAR_SLOTS) {
    return slots;
  }
  const feat = getFeatureById(nextFeatureId);
  if (!feat || !feat.assignableToRightSidebar) {
    return slots;
  }
  const existingIdx = slots.indexOf(feat.id);
  if (existingIdx === idx) {
    return slots;
  }
  const next = [...slots];
  if (existingIdx >= 0) {
    const prevAtTarget = next[idx];
    next[idx] = feat.id;
    next[existingIdx] = prevAtTarget;
  } else {
    next[idx] = feat.id;
  }
  return next;
}

export function resolveActiveRightTab(currentTab, slots, { allowTransient = false } = {}) {
  const normalizedSlots = sanitizeRightSidebarSlots(slots);
  const key = String(currentTab || '').trim();
  const feat = getFeatureById(key);
  if (allowTransient && feat?.status === 'ready' && feat?.assignableToRightSidebar) {
    return feat.id;
  }
  if (normalizedSlots.includes(key)) {
    return key;
  }
  return normalizedSlots[0] || DEFAULT_RIGHT_SIDEBAR_SLOTS[0];
}

export const MEMO_CATEGORIES = Object.freeze(['todo', 'idea', 'issue', 'note']);
export const MEMO_CATEGORY_LABELS = Object.freeze({
  todo: '待办',
  idea: '灵感',
  issue: '问题',
  note: '记录'
});

function genMemoId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `memo-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  return `memo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeMemoList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content || '').trim();
    if (!content) continue;
    const id = String(item.id || '').trim() || genMemoId();
    if (seen.has(id)) continue;
    seen.add(id);
    const cat = MEMO_CATEGORIES.includes(item.category) ? item.category : 'todo';
    const createdAt = Number(item.createdAt) || Date.now();
    const updatedAt = Number(item.updatedAt) || createdAt;
    out.push({
      id,
      content,
      category: cat,
      done: Boolean(item.done),
      pinned: Boolean(item.pinned),
      sessionTitle: String(item.sessionTitle || '').trim(),
      createdAt,
      updatedAt
    });
  }
  return out;
}

export function createMemoItem({ content, category = 'todo', sessionTitle = '' } = {}) {
  const cleanContent = String(content || '').trim();
  if (!cleanContent) return null;
  const cat = MEMO_CATEGORIES.includes(category) ? category : 'todo';
  const now = Date.now();
  return {
    id: genMemoId(),
    content: cleanContent,
    category: cat,
    done: false,
    pinned: false,
    sessionTitle: String(sessionTitle || '').trim(),
    createdAt: now,
    updatedAt: now
  };
}

export function toggleMemoDone(list = [], id) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((m) =>
    m.id === id ? { ...m, done: !m.done, updatedAt: now } : m
  );
}

export function toggleMemoPin(list = [], id) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((m) =>
    m.id === id ? { ...m, pinned: !m.pinned, updatedAt: now } : m
  );
}

export function updateMemoItem(list = [], id, patch = {}) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((m) => {
    if (m.id !== id) return m;
    const nextContent =
      patch.content !== undefined ? String(patch.content || '').trim() || m.content : m.content;
    const nextCat =
      patch.category !== undefined && MEMO_CATEGORIES.includes(patch.category)
        ? patch.category
        : m.category;
    return {
      ...m,
      content: nextContent,
      category: nextCat,
      done: patch.done !== undefined ? Boolean(patch.done) : m.done,
      pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : m.pinned,
      updatedAt: now
    };
  });
}

export function deleteMemoItem(list = [], id) {
  return (Array.isArray(list) ? list : []).filter((m) => m.id !== id);
}

export function filterAndSortMemos(list = [], { filter = 'all', query = '' } = {}) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const filtered = (Array.isArray(list) ? list : []).filter((m) => {
    if (filter === 'open' && m.done) return false;
    if (filter === 'done' && !m.done) return false;
    if (filter === 'pinned' && !m.pinned) return false;
    if (!cleanQuery) return true;
    const catLabel = MEMO_CATEGORY_LABELS[m.category] || m.category || '';
    return (
      String(m.content || '').toLowerCase().includes(cleanQuery) ||
      catLabel.toLowerCase().includes(cleanQuery) ||
      String(m.sessionTitle || '').toLowerCase().includes(cleanQuery)
    );
  });

  return [...filtered].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    const doneDiff = (a.done ? 1 : 0) - (b.done ? 1 : 0);
    if (doneDiff !== 0) return doneDiff;
    return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
  });
}

export const PROMPT_CATEGORIES = Object.freeze(['system', 'review', 'dev', 'debug', 'docs']);
export const PROMPT_CATEGORY_LABELS = Object.freeze({
  system: '系统提示',
  review: '评审规范',
  dev: '开发实现',
  debug: '排错诊断',
  docs: '文档规划'
});

export const DEFAULT_PROMPT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'tpl-review-strict',
    title: '严格代码评审规范',
    category: 'review',
    content: '请以资深架构师视角审查变更：1) 排查边界条件、空值与并发隐患；2) 检查是否存在重复逻辑或未清理的临时代码；3) 核对接口契约与错误处理是否完整；4) 所有问题需给出具体文件与行号位置及可落地的修复建议，严禁虚构未检查的测试结论。',
    pinned: true,
    active: false,
    builtin: true,
    createdAt: 1700000001000,
    updatedAt: 1700000001000
  }),
  Object.freeze({
    id: 'tpl-system-concise-cn',
    title: '中文简洁工程协作约束',
    category: 'system',
    content: '全程使用简体中文回复；优先给出可执行结论与关键文件路径，避免冗余客套；修改代码前先定位相关模块，改动后运行对应测试或语法检查，并如实报告通过与失败项。',
    pinned: true,
    active: false,
    builtin: true,
    createdAt: 1700000002000,
    updatedAt: 1700000002000
  }),
  Object.freeze({
    id: 'tpl-dev-feature',
    title: '新功能实现与自测标准',
    category: 'dev',
    content: '实现新功能时：1) 复用现有样式变量与工具函数，保持浅色/深色主题一致；2) 对用户输入、空状态和异常分支做防御处理；3) 补齐针对新逻辑的单元测试并跑通现有回归测试。',
    pinned: false,
    active: false,
    builtin: true,
    createdAt: 1700000003000,
    updatedAt: 1700000003000
  }),
  Object.freeze({
    id: 'tpl-debug-rootcause',
    title: '根因定位与最小修复规范',
    category: 'debug',
    content: '排错时严禁盲猜修补：先通过日志、复现步骤或测试定位根因链路，说明触发原因后再做最小作用域修复，并在修复后验证原复现路径不再触发。',
    pinned: false,
    active: false,
    builtin: true,
    createdAt: 1700000004000,
    updatedAt: 1700000004000
  }),
  Object.freeze({
    id: 'tpl-docs-arch',
    title: '架构设计说明文档模板',
    category: 'docs',
    content: '按「背景目标 → 核心数据流 → 模块职责边界 → 接口/状态变更 → 风险与回滚」结构输出清晰的技术设计文档，涉及路径和符号需与当前代码库严格一致。',
    pinned: false,
    active: false,
    builtin: true,
    createdAt: 1700000005000,
    updatedAt: 1700000005000
  })
]);

function genPromptTemplateId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `tpl-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  return `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizePromptTemplates(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim();
    const content = String(item.content || '').trim();
    if (!title || !content) continue;
    const id = String(item.id || '').trim() || genPromptTemplateId();
    if (seen.has(id)) continue;
    seen.add(id);
    const cat = PROMPT_CATEGORIES.includes(item.category) ? item.category : 'system';
    const createdAt = Number(item.createdAt) || Date.now();
    const updatedAt = Number(item.updatedAt) || createdAt;
    out.push({
      id,
      title,
      content,
      category: cat,
      pinned: Boolean(item.pinned),
      active: Boolean(item.active),
      builtin: Boolean(item.builtin),
      createdAt,
      updatedAt
    });
  }
  return out;
}

export function createPromptTemplate({ title, content, category = 'system', active = false } = {}) {
  const cleanTitle = String(title || '').trim();
  const cleanContent = String(content || '').trim();
  if (!cleanTitle || !cleanContent) return null;
  const cat = PROMPT_CATEGORIES.includes(category) ? category : 'system';
  const now = Date.now();
  return {
    id: genPromptTemplateId(),
    title: cleanTitle,
    content: cleanContent,
    category: cat,
    pinned: false,
    active: Boolean(active),
    builtin: false,
    createdAt: now,
    updatedAt: now
  };
}

export function updatePromptTemplate(list = [], id, patch = {}) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((t) => {
    if (t.id !== id) return t;
    const nextTitle =
      patch.title !== undefined ? String(patch.title || '').trim() || t.title : t.title;
    const nextContent =
      patch.content !== undefined ? String(patch.content || '').trim() || t.content : t.content;
    const nextCat =
      patch.category !== undefined && PROMPT_CATEGORIES.includes(patch.category)
        ? patch.category
        : t.category;
    return {
      ...t,
      title: nextTitle,
      content: nextContent,
      category: nextCat,
      pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : t.pinned,
      active: patch.active !== undefined ? Boolean(patch.active) : t.active,
      updatedAt: now
    };
  });
}

export function togglePromptTemplatePin(list = [], id) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((t) =>
    t.id === id ? { ...t, pinned: !t.pinned, updatedAt: now } : t
  );
}

export function togglePromptTemplateActive(list = [], id) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).map((t) =>
    t.id === id ? { ...t, active: !t.active, updatedAt: now } : t
  );
}

export function deletePromptTemplate(list = [], id) {
  return (Array.isArray(list) ? list : []).filter((t) => t.id !== id);
}

export function restoreDefaultPromptTemplates(list = []) {
  const existing = sanitizePromptTemplates(list);
  const existingIds = new Set(existing.map((t) => t.id));
  const missing = DEFAULT_PROMPT_TEMPLATES.filter((d) => !existingIds.has(d.id)).map((d) => ({ ...d }));
  return [...existing, ...missing];
}

export function filterAndSortPromptTemplates(list = [], { filter = 'all', query = '' } = {}) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const filtered = (Array.isArray(list) ? list : []).filter((t) => {
    if (filter === 'active' && !t.active) return false;
    if (filter === 'pinned' && !t.pinned) return false;
    if (PROMPT_CATEGORIES.includes(filter) && t.category !== filter) return false;
    if (!cleanQuery) return true;
    const catLabel = PROMPT_CATEGORY_LABELS[t.category] || t.category || '';
    return (
      String(t.title || '').toLowerCase().includes(cleanQuery) ||
      String(t.content || '').toLowerCase().includes(cleanQuery) ||
      catLabel.toLowerCase().includes(cleanQuery)
    );
  });

  return [...filtered].sort((a, b) => {
    const activeDiff = (b.active ? 1 : 0) - (a.active ? 1 : 0);
    if (activeDiff !== 0) return activeDiff;
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
  });
}

export function composePromptWithActiveTemplates(userPrompt, templates = []) {
  const cleanPrompt = String(userPrompt || '').trim();
  if (!cleanPrompt) return cleanPrompt;
  if (cleanPrompt.startsWith('[生效的提示词模板与规范]')) return cleanPrompt;
  const activeItems = (Array.isArray(templates) ? templates : []).filter(
    (t) => t && t.active && String(t.content || '').trim()
  );
  if (activeItems.length === 0) return cleanPrompt;
  const blocks = activeItems.map((t) => {
    const catLabel = PROMPT_CATEGORY_LABELS[t.category] || '提示词';
    return `【${String(t.title || '未命名模板').trim()}】（${catLabel}）\n${String(t.content || '').trim()}`;
  });
  return `[生效的提示词模板与规范]\n${blocks.join('\n\n')}\n\n[当前任务]\n${cleanPrompt}`;
}
