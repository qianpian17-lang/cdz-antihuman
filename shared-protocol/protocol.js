export const PROTOCOL_VERSION = '1.0.0';
export const HOST_VERSION = '1.0.0';

export const ENVELOPE_TYPES = Object.freeze({
  REQ: 'req',
  RES: 'res',
  EVENT: 'event',
  PING: 'ping',
  PONG: 'pong',
  AUTH: 'auth',
  AUTH_OK: 'auth_ok',
  AUTH_ERR: 'auth_err'
});

export const CAPABILITIES = Object.freeze([
  'session.read',
  'task.exec',
  'workspace.read',
  'workspace.write',
  'shell.run',
  'metrics.read',
  'desktop.view',
  'network.llm'
]);

export const CAPABILITY_LABELS = Object.freeze({
  'session.read': '读取会话与共享上下文',
  'task.exec': '执行子分支编码任务',
  'workspace.read': '读取工作区文件',
  'workspace.write': '修改/写入工作区代码',
  'shell.run': '运行受控终端命令',
  'metrics.read': '读取监控与额度指标',
  'desktop.view': '访问桌面画面采集',
  'network.llm': '访问外部大模型/中转站'
});

export const ACTIONS = Object.freeze({
  CONNECTION_HANDSHAKE: 'connection.handshake',
  CONNECTION_PING: 'connection.ping',
  CONNECTION_SYNC_SINCE: 'connection.syncSince',
  CONNECTION_PAIRING_INFO: 'connection.getPairingInfo',

  WORKSPACE_GET_TREE: 'workspace.getTree',
  WORKSPACE_READ_FILE: 'workspace.readFile',
  WORKSPACE_PREVIEW_FILE: 'workspace.previewFile',
  WORKSPACE_WRITE_FILE: 'workspace.writeFile',
  WORKSPACE_GET_DIFF: 'workspace.getDiff',
  WORKSPACE_REVEAL_IN_FOLDER: 'workspace.revealInFolder',
  WORKSPACE_OPEN_EXTERNAL: 'workspace.openExternal',
  WORKSPACE_SET_ROOT: 'workspace.setRoot',
  WORKSPACE_PICK_FOLDER: 'workspace.pickFolder',
  WORKSPACE_BROWSE_DIRS: 'workspace.browseDirs',
  WORKSPACE_CREATE_SUBDIR: 'workspace.createSubdir',
  WORKSPACE_RENAME_FOLDER: 'workspace.renameFolder',
  WORKSPACE_COMPLETED_ARCHIVE_GET: 'workspace.getCompletedArchive',
  WORKSPACE_COMPLETED_ARCHIVE_SET: 'workspace.setCompletedArchive',
  WORKSPACE_STOW_COMPLETED_FOLDER: 'workspace.stowCompletedFolder',
  WORKSPACE_RESTORE_COMPLETED_FOLDER: 'workspace.restoreCompletedFolder',
  WORKSPACE_OPEN_PATH_IN_EXPLORER: 'workspace.openPathInExplorer',
  WORKSPACE_MODE_GET: 'workspace.getMode',
  WORKSPACE_MODE_SET: 'workspace.setMode',

  SESSION_LIST: 'session.list',
  SESSION_CREATE: 'session.create',
  SESSION_GET: 'session.get',
  SESSION_UPDATE: 'session.update',
  SESSION_UPDATE_CONTEXT: 'session.updateContext',
  SESSION_SWITCH_AGENT: 'session.switchAgent',
  SESSION_HANDOFF_HISTORY: 'session.getHandoffHistory',
  SESSION_DELETE: 'session.delete',
  SESSION_DELETE_WORKSPACE_GROUP: 'session.deleteWorkspaceGroup',
  SESSION_DUPLICATE: 'session.duplicate',
  SESSION_FORK: 'session.fork',
  SESSION_SYNC_HIERARCHY_VIEW: 'session.syncHierarchyView',
  SESSION_SET_ISOLATION: 'session.setIsolation',

  TASK_DISPATCH: 'task.dispatch',
  TASK_CANCEL: 'task.cancel',
  TASK_LIST: 'task.list',
  TASK_GET: 'task.get',
  TASK_RECOMMEND_AGENT: 'task.recommendAgent',
  TASK_REVIEW: 'task.review',
  TASK_RETRY_SUBTASK: 'task.retrySubtask',

  MESSAGE_LIST: 'message.list',
  MESSAGE_SEARCH: 'message.search',

  PLUGIN_CATALOG: 'plugin.catalog',
  PLUGIN_LIST: 'plugin.list',
  PLUGIN_INSTALL: 'plugin.install',
  PLUGIN_START: 'plugin.start',
  PLUGIN_STOP: 'plugin.stop',
  PLUGIN_UNINSTALL: 'plugin.uninstall',
  PLUGIN_CHECK_VERSION: 'plugin.checkVersion',
  PLUGIN_UPDATE_PERMISSIONS: 'plugin.updatePermissions',
  PLUGIN_TEST_ISOLATION: 'plugin.testIsolation',
  PLUGIN_CREATE_CUSTOM: 'plugin.createCustom',
  PLUGIN_UPDATE_CUSTOM: 'plugin.updateCustom',

  APP_PLUGIN_LIST: 'appPlugin.list',
  APP_PLUGIN_CREATE: 'appPlugin.create',
  APP_PLUGIN_IMPORT_DIR: 'appPlugin.importDir',
  APP_PLUGIN_UPDATE: 'appPlugin.update',
  APP_PLUGIN_TOGGLE: 'appPlugin.toggle',
  APP_PLUGIN_DELETE: 'appPlugin.delete',
  APP_PLUGIN_REPAIR: 'appPlugin.repair',
  APP_PLUGIN_OPEN_DIR: 'appPlugin.openDir',

  AGENT_MODELS_LIST: 'agent.listModels',
  AGENT_MODEL_UPDATE: 'agent.updateModel',
  AGENT_MODELS_FETCH: 'agent.fetchModels',
  MODEL_PROVIDERS_LIST: 'modelProvider.list',
  MODEL_PROVIDER_UPSERT: 'modelProvider.upsert',
  MODEL_PROVIDER_DELETE: 'modelProvider.delete',
  MODEL_PROVIDER_FETCH: 'modelProvider.fetch',
  CODEX_CLI_CHECK: 'codex.cli.check',
  AGENT_CLI_CHECK: 'agent.cli.check',
  AGENT_CLI_SCAN_ALL: 'agent.cli.scanAll',
  AGENT_CLI_CHECK_UPDATES: 'agent.cli.checkUpdates',
  AGENT_CLI_INSTALL: 'agent.cli.install',

  DESKTOP_SUBSCRIBE: 'desktop.subscribe',
  DESKTOP_UNSUBSCRIBE: 'desktop.unsubscribe',
  DESKTOP_CAPTURE_ONCE: 'desktop.captureOnce',
  DESKTOP_SET_CONFIG: 'desktop.setConfig',

  MONITOR_GET_SNAPSHOT: 'monitor.getSnapshot',
  MONITOR_GET_LLM_STATS: 'monitor.getLlmStats',
  MONITOR_PROBE_RELAY: 'monitor.probeRelay',
  MONITOR_UPDATE_CONFIG: 'monitor.updateConfig',

  BILLING_GET: 'billing.get',
  BILLING_UPDATE: 'billing.update',

  AUDIT_LIST: 'audit.list',
  NODE_GET_INFO: 'node.getInfo',

  POLICY_GET: 'policy.get',
  POLICY_SET: 'policy.set',
  POLICY_APPROVAL_RESPOND: 'policy.approvalRespond',

  SPEED_GET: 'speed.get',
  SPEED_SET: 'speed.set',

  TERMINAL_SHELL_GET: 'terminal.getShell',
  TERMINAL_SHELL_SET: 'terminal.setShell',

  WATCHDOG_CHECK_NOW: 'watchdog.checkNow',
  WATCHDOG_RESPOND: 'watchdog.respond',

  ASSISTANT_MEMORY_GET: 'assistant.memory.get',
  ASSISTANT_HABIT_UPSERT: 'assistant.habit.upsert',
  ASSISTANT_HABIT_DELETE: 'assistant.habit.delete',
  ASSISTANT_REQ_UPSERT: 'assistant.req.upsert',
  ASSISTANT_REQ_SET_STATUS: 'assistant.req.setStatus',
  ASSISTANT_REQ_DELETE: 'assistant.req.delete',
  ASSISTANT_MEMORY_CONSOLIDATE: 'assistant.memory.consolidate',

  QUICK_CHAT_ASK: 'quickChat.ask',
  QUICK_CHAT_CANCEL: 'quickChat.cancel',

  SESSION_ROLLBACK_PREVIEW: 'session.rollbackPreview',
  SESSION_ROLLBACK_LAST_TURN: 'session.rollbackLastTurn',

  TELEMETRY_GET_CONFIG: 'telemetry.getConfig',
  TELEMETRY_SET_CONFIG: 'telemetry.setConfig',
  TELEMETRY_REPORT_FRONTEND_ERROR: 'telemetry.reportFrontendError',
  TELEMETRY_PREVIEW_FEEDBACK: 'telemetry.previewFeedback',
  TELEMETRY_SUBMIT_FEEDBACK: 'telemetry.submitFeedback'
});

export const EVENTS = Object.freeze({
  SESSION_CREATED: 'session.created',
  SESSION_UPDATED: 'session.updated',
  SESSION_DELETED: 'session.deleted',
  SESSION_AGENT_SWITCHED: 'session.agentSwitched',
  TASK_STARTED: 'task.started',
  TASK_DELTA: 'task.delta',
  TASK_REASONING: 'task.reasoning',
  TASK_TOOL: 'task.tool',
  TASK_PROGRESS: 'task.progress',
  TASK_COMPLETED: 'task.completed',
  TASK_STAGE_COMPLETED: 'task.stageCompleted',
  TASK_FAILED: 'task.failed',
  TASK_CANCELLED: 'task.cancelled',
  WORKSPACE_CHANGED: 'workspace.changed',
  WORKSPACE_MODE_UPDATED: 'workspace.modeUpdated',
  PLUGIN_UPDATED: 'plugin.updated',
  CLI_INSTALL_PROGRESS: 'cli.installProgress',
  DESKTOP_FRAME: 'desktop.frame',
  MONITOR_SNAPSHOT: 'monitor.snapshot',
  BILLING_UPDATED: 'billing.updated',
  ALERT_SECURITY: 'alert.security',
  ALERT_EXCEPTION: 'alert.exception',
  POLICY_UPDATED: 'policy.updated',
  APPROVAL_REQUIRED: 'policy.approvalRequired',
  SPEED_UPDATED: 'speed.updated',
  WATCHDOG_STATUS: 'watchdog.status',
  WATCHDOG_ALERT: 'watchdog.alert',
  ASSISTANT_MEMORY_UPDATED: 'assistant.memory.updated',
  QUICK_CHAT_DELTA: 'quickChat.delta'
});

export function createRequest(id, action, payload = {}) {
  return {
    type: ENVELOPE_TYPES.REQ,
    id,
    action,
    payload,
    ts: Date.now()
  };
}

export function createResponse(id, ok, data = null, error = null) {
  return {
    type: ENVELOPE_TYPES.RES,
    id,
    ok,
    data,
    error,
    ts: Date.now()
  };
}

export function createEvent(seq, event, payload = {}) {
  return {
    type: ENVELOPE_TYPES.EVENT,
    seq,
    event,
    payload,
    ts: Date.now()
  };
}

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

/**
 * Compile a standardized HandoffContextPack when the PC IDE Master transfers
 * a session from one subordinate Agent branch to another.
 */
export function buildHandoffContextPack(session, recentMessages = [], targetAgentId, reason = 'user-switch') {
  const ctx = session?.sharedContext || {};
  const recentSummary = recentMessages
    .slice(-8)
    .map((m) => {
      const tag = m.pluginId ? `${m.role}:${m.pluginId}` : m.role;
      const snippet = String(m.content || '').replace(/\s+/g, ' ').slice(0, 220);
      return `[${tag}] ${snippet}`;
    })
    .join('\n');

  return {
    sessionId: session.id,
    sessionTitle: session.title,
    fromAgent: session.activePluginId || null,
    toAgent: targetAgentId,
    reason,
    goal: ctx.goal || session.goal || '',
    milestones: Array.isArray(ctx.milestones) ? ctx.milestones : [],
    decisions: Array.isArray(ctx.decisions) ? ctx.decisions : [],
    touchedFiles: Array.isArray(ctx.touchedFiles) ? ctx.touchedFiles : [],
    openIssues: Array.isArray(ctx.openIssues) ? ctx.openIssues : [],
    recentSummary,
    createdAt: new Date().toISOString()
  };
}

const CHOICE_SUPPRESSED_STAGES = new Set([
  'master_plan',
  'worker_exec',
  'reviewer_verify',
  'orchestration_summary',
  'read_only_analysis'
]);
const CHOICE_CUE_RE = /(?:哪一种|哪种|哪项|哪类|哪些|哪几|请选择|请选|选一[项个种]|选择|多选|单选|偏好|倾向|方式|方案|回复|想先|侧重|支持哪些|需要哪些)/i;
const MULTI_SELECT_RE = /(?:多选|可多选|选择多项|任选多项|勾选多项|可以选多个|选几个|可同时选|复选|multiple\s+choice|select\s+all)/i;
const SINGLE_SELECT_EXPLICIT_RE = /(?:仅单选|单选|仅选一项|只选一项|选一项|二选一|三选一|四选一)/i;
const REPORT_HEADING_RE = /(?:^|\n)#{1,3}\s*(?:架构方案|文件清单|目录结构|修改文件|验收结果)/;
const FILE_PATH_ITEM_RE = /^[\w./\\-]+\.(?:js|mjs|cjs|ts|tsx|jsx|html|css|json|md|py|java|go|rs|vue|yml|yaml)\b/i;

function cleanChoiceInlineMarkdown(text = '') {
  return String(text || '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*•]\s*/, '')
    .trim();
}

function splitChoiceOptionText(key, rawBody = '') {
  const cleaned = cleanChoiceInlineMarkdown(rawBody);
  let title = cleaned;
  let description = '';
  const colonMatch = cleaned.match(/^([^：:\n]{1,40})[：:]\s*(.+)$/);
  if (colonMatch) {
    title = colonMatch[1].trim();
    description = colonMatch[2].trim();
  } else {
    const dashMatch = cleaned.match(/^([^\n—-]{1,40})\s+[—-]\s+(.+)$/);
    if (dashMatch) {
      title = dashMatch[1].trim();
      description = dashMatch[2].trim();
    }
  }
  return {
    key,
    title: title || cleaned,
    description,
    raw: cleaned
  };
}

function findSequentialOptionBlocks(lines, itemRe, isSequentialKey) {
  const blocks = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const match = trimmed.match(itemRe);
    if (match) {
      const key = String(match[1]).toUpperCase();
      const body = String(match[2] || '').trim();
      if (!body || body.length > 220 || FILE_PATH_ITEM_RE.test(cleanChoiceInlineMarkdown(body))) {
        if (current && current.items.length >= 2) blocks.push(current);
        current = null;
        continue;
      }
      if (!current && isSequentialKey(null, key)) {
        current = { startLine: i, endLine: i, items: [splitChoiceOptionText(key, body)] };
        continue;
      }
      if (current && isSequentialKey(current.items[current.items.length - 1].key, key)) {
        current.endLine = i;
        current.items.push(splitChoiceOptionText(key, body));
        continue;
      }
      if (current && current.items.length >= 2) blocks.push(current);
      current = isSequentialKey(null, key)
        ? { startLine: i, endLine: i, items: [splitChoiceOptionText(key, body)] }
        : null;
    } else if (current) {
      if (current.items.length >= 2) blocks.push(current);
      current = null;
    }
  }
  if (current && current.items.length >= 2) blocks.push(current);
  return blocks.filter((b) => b.items.length >= 2 && b.items.length <= 6);
}

/**
 * Extract structured selectable choices from an AI reply when it presents
 * sequential A/B/C... or 1/2/3... options, so PC and Mobile clients can pop
 * an interactive option box above the composer.
 */
export function parseChoicePromptFromMessage(content = '', metadata = {}) {
  if (typeof content !== 'string' || !content.trim()) return null;
  const stage = metadata?.orchestrationStage || '';
  if (CHOICE_SUPPRESSED_STAGES.has(stage)) return null;

  const isClarify = stage === 'clarify_interview';
  const scrubbed = content.replace(/```[\s\S]*?```/g, '\n');
  if (!isClarify && REPORT_HEADING_RE.test(scrubbed)) return null;

  const lines = scrubbed.split(/\r?\n/);
  const letterRe = /^(?:[-*•]\s*)?(?:\*\*)?(?:[(（\[])?([A-F])(?:[)）\]])?(?:\*\*)?\s*[.、:：)）]\s*(.+)$/i;
  const numberRe = /^(?:[-*•]\s*)?(?:\*\*)?([1-6])(?:\*\*)?\s*[.、)）]\s*(.+)$/;

  const letterBlocks = findSequentialOptionBlocks(
    lines,
    letterRe,
    (prev, next) => (prev === null ? next === 'A' : next.charCodeAt(0) === prev.charCodeAt(0) + 1)
  );
  const numberBlocks = findSequentialOptionBlocks(
    lines,
    numberRe,
    (prev, next) => (prev === null ? next === '1' : Number(next) === Number(prev) + 1)
  );

  const hasQuestionMark = /[?？]/.test(scrubbed);
  const hasChoiceCue = CHOICE_CUE_RE.test(scrubbed);

  let chosenBlock = null;
  if (letterBlocks.length > 0 && (isClarify || hasQuestionMark || hasChoiceCue)) {
    chosenBlock = letterBlocks[letterBlocks.length - 1];
  } else if (numberBlocks.length > 0 && (isClarify || (hasQuestionMark && hasChoiceCue))) {
    chosenBlock = numberBlocks[numberBlocks.length - 1];
  }
  if (!chosenBlock) return null;

  const contextLines = [];
  for (let i = chosenBlock.startLine - 1; i >= 0 && contextLines.length < 4; i -= 1) {
    const cleaned = cleanChoiceInlineMarkdown(lines[i]).replace(/^#{1,4}\s*/, '');
    if (cleaned) contextLines.unshift(cleaned);
  }
  const preferredQuestionLine =
    [...contextLines].reverse().find((line) => /[?？：:]$/.test(line)) ||
    contextLines[contextLines.length - 1] ||
    '';
  const question =
    preferredQuestionLine.replace(/^(?:第\s*\d+\s*轮\s*[：:]\s*|问题\s*\d+\s*[：:]\s*)/, '').trim() ||
    '请选择你的偏好或补充说明';

  const nonOptionLines = lines
    .filter((_, idx) => idx < chosenBlock.startLine || idx > chosenBlock.endLine)
    .join('\n');
  const multiSelect = MULTI_SELECT_RE.test(nonOptionLines) && !SINGLE_SELECT_EXPLICIT_RE.test(nonOptionLines);

  return {
    question,
    options: chosenBlock.items,
    multiSelect,
    source: isClarify ? 'clarify_interview' : 'assistant_choice'
  };
}

/**
 * Format user-selected option keys and optional free-form text into the prompt
 * string dispatched back to the active session.
 */
export function formatChoicePromptAnswer({
  options = [],
  selectedKeys = [],
  customSelected = false,
  customText = ''
} = {}) {
  const keySet = new Set(Array.isArray(selectedKeys) ? selectedKeys.map((k) => String(k)) : []);
  const selectedOpts = (Array.isArray(options) ? options : []).filter((opt) => keySet.has(String(opt?.key)));
  const cleanCustom = String(customText || '').trim();
  const hasCustom = Boolean(customSelected && cleanCustom);

  if (selectedOpts.length === 0 && !hasCustom) return '';
  if (selectedOpts.length === 0 && hasCustom) return cleanCustom;
  if (selectedOpts.length === 1 && !hasCustom) {
    const opt = selectedOpts[0];
    return `${opt.key}. ${opt.title}${opt.description ? `：${opt.description}` : ''}`;
  }
  const lines = ['我的选择：'];
  for (const opt of selectedOpts) {
    lines.push(`- ${opt.key}. ${opt.title}${opt.description ? `：${opt.description}` : ''}`);
  }
  if (hasCustom) {
    lines.push(`- 其他补充：${cleanCustom}`);
  }
  return lines.join('\n');
}
