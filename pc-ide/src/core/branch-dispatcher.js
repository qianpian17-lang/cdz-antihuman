import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EVENTS } from '../../../shared-protocol/protocol.js';
import { PC_IDE_ROOT } from '../config.js';
import {
  formatAttachmentsPromptBlock,
  loadVisionImagesFromAttachments,
  normalizeAttachmentsForDispatch
} from './attachment-store.js';
import { createInitialSharedContext } from './shared-context.js';
import {
  captureWorkspaceCheckpoint,
  diffWorkspaceCheckpoint,
  restoreWorkspaceCheckpoint
} from './turn-checkpoint.js';
import { invokeThirdPartyLlm } from './llm-client.js';
import { isLocalBaseUrl } from './model-fetcher.js';
import { searchWebForChat, shouldAutoWebSearch } from './web-search.js';
import { buildTerminalShellPromptHint } from './terminal-shell.js';
import {
  computeContextWatermarks,
  estimateTokens,
  resolveContextBudget,
  truncateTextToTokenBudget
} from './context-budget.js';
import {
  extractResumeNote,
  isClarificationFirstRequest,
  isOneQuestionAtATimeRequest,
  isProceedAfterClarificationRequest,
  isReadOnlyAnalysisRequest,
  isResumeInterruptedTaskRequest
} from './task-intent.js';
import {
  applyMemoryOps,
  buildAssistantMemoryPromptBlock,
  buildMemoryOpsInstructionBlock,
  consolidateAssistantMemory,
  createMemoryOpsStreamFilter,
  extractMemoryOpsFromReply,
  hasEnglishLanguageHabit,
  inferFallbackMemoryOps,
  mergeMemoryOps,
  sanitizeAssistantHabits,
  sanitizeSessionAssistantMemory
} from './assistant-memory.js';
import {
  buildCompactTaskResultSummary,
  buildProjectEndSummary,
  splitProcessNarrationAndFinalReply
} from './reply-summary.js';

function normalizeFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  const resolved = path.resolve(p.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function clipWithTail(text, headLen = 3600, tailLen = 1000) {
  const s = String(text || '');
  if (s.length <= headLen + tailLen + 40) return s;
  return `${s.slice(0, headLen)}\n\n...（中间内容已省略 ${s.length - headLen - tailLen} 字）...\n\n${s.slice(-tailLen)}`;
}

export const SLICE_FOCUS_HINTS = [
  '模块接口与数据结构搭建',
  '核心业务逻辑与功能落地',
  '边界校验与异常处理强化',
  '辅助工具与交互细节完善',
  '集成联动与状态同步实现',
  '性能优化与冗余清理',
  '边界用例补充与自测校验',
  '综合联调与文档说明补充'
];

export function computeTargetSliceCount(effectiveConcurrency, workerPluginIds) {
  const conc = Math.max(1, Math.min(8, Math.round(Number(effectiveConcurrency) || 1)));
  const workerCount = Math.max(1, Array.isArray(workerPluginIds) ? workerPluginIds.length : 1);
  return Math.min(8, Math.max(conc, workerCount));
}

function normalizePlanRelativeFile(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return '';
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((seg) => seg === '..' || seg === '.')) return '';
  return parts.join('/');
}

function extractFencedCodeBlocks(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let lang = '';
  let buf = [];
  let startLine = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})([^\r\n]*)$/);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        lang = String(openMatch[2] || '').trim().toLowerCase();
        buf = [];
        startLine = i;
      }
      continue;
    }
    const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
      blocks.push({
        lang,
        content: buf.join('\n'),
        startLine,
        endLine: i
      });
      inFence = false;
      fenceChar = '';
      fenceLen = 0;
      lang = '';
      buf = [];
      startLine = -1;
      continue;
    }
    buf.push(line);
  }
  return blocks;
}

function extractLastSlicesJsonObject(text = '') {
  const raw = String(text || '');
  let searchEnd = raw.length;
  while (searchEnd > 0) {
    const keyIdx = raw.lastIndexOf('"slices"', searchEnd);
    if (keyIdx < 0) return null;
    // Walk backwards to find enclosing '{' before keyIdx (limit scan to 120 chars of whitespace/comment)
    let startBrace = -1;
    for (let i = keyIdx - 1; i >= Math.max(0, keyIdx - 120); i -= 1) {
      const ch = raw[i];
      if (ch === '{') {
        startBrace = i;
        break;
      }
      if (!/\s/.test(ch)) break;
    }
    if (startBrace >= 0) {
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let i = startBrace; i < raw.length; i += 1) {
        const ch = raw[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            const sliceCandidate = raw.slice(startBrace, i + 1);
            try {
              const parsed = JSON.parse(sliceCandidate);
              if (parsed && Array.isArray(parsed.slices) && parsed.slices.length > 0) {
                return parsed.slices;
              }
            } catch {
              // keep trying earlier occurrences if malformed
            }
            break;
          }
        }
      }
    }
    searchEnd = keyIdx - 1;
  }
  return null;
}

export function stripMasterThinkingPrefix(rawContent = '') {
  const text = String(rawContent || '');
  if (!text) return '';
  const trimmedStart = text.trimStart();
  const looksLikeLeakedEnglishThinking =
    /^(?:Let me\b|I'll\b|I will\b|Hmm\b|Wait\b|Okay\b|Now\b|First\b|Actually\b|Looking at\b|The user\b)/i.test(
      trimmedStart
    );
  if (!looksLikeLeakedEnglishThinking) return text;

  const anchorMatch =
    text.match(/\n(?:勘察结果[：:]|总体架构方案[：:]|#\s*一[、.]|##\s*一[、.])/) ||
    text.match(/\n(?:#+\s*(?:一|1)[、.]\s*[^\n]*[\u4e00-\u9fff])/);
  if (!anchorMatch || typeof anchorMatch.index !== 'number') return text;

  const prefix = text.slice(0, anchorMatch.index);
  if (prefix.length < 250) return text;

  // Avoid slicing an earlier draft heading inside thinking itself if another top-level "# 一、" follows shortly
  const rest = text.slice(anchorMatch.index + 1).trimStart();
  if (!rest) return text;
  // Walk to the last clean "勘察结果：" / "# 一、" boundary preceded by English self-talk if multiple exist
  const candidateRe = /\n(?:勘察结果[：:]|#\s*一[、.](?:[^\n]*[\u4e00-\u9fff])|##\s*一[、.](?:[^\n]*[\u4e00-\u9fff]))/g;
  let lastGoodIdx = anchorMatch.index;
  let m;
  while ((m = candidateRe.exec(text)) !== null) {
    const beforeSlice = text.slice(Math.max(0, m.index - 400), m.index);
    const linesBefore = beforeSlice.split(/\r?\n/).slice(-4).join('\n');
    const cjkInBefore = (linesBefore.match(/[\u4e00-\u9fff]/g) || []).length;
    const latinInBefore = (linesBefore.match(/[A-Za-z]/g) || []).length;
    if (
      latinInBefore > cjkInBefore * 2 ||
      /(?:Let me|Now write|\{"command"|Workspace is |Starting with |composing)/i.test(linesBefore)
    ) {
      lastGoodIdx = m.index;
    }
  }
  return text.slice(lastGoodIdx + 1).trimStart();
}

export function buildCleanSharedPlanForWorkers(masterContent = '', maxHead = 14000, maxTail = 2000) {
  let clean = stripMasterThinkingPrefix(masterContent);
  // Strip redundant raw {"slices": ...} fenced JSON block since each worker receives its dedicated file list
  const lines = clean.split(/\r?\n/);
  const blocks = extractFencedCodeBlocks(clean);
  const rangesToDrop = [];
  for (const blk of blocks) {
    const tag = blk.lang.split(/\s+/)[0] || '';
    if (tag && tag !== 'json' && tag !== 'shard-plan') continue;
    const candidate = blk.content.trim();
    if (!candidate.startsWith('{') || !candidate.includes('"slices"')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && Array.isArray(parsed.slices) && parsed.slices.length > 0) {
        rangesToDrop.push([blk.startLine, blk.endLine]);
      }
    } catch {}
  }
  if (rangesToDrop.length > 0) {
    const keptLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (rangesToDrop.some(([s, e]) => i >= s && i <= e)) continue;
      keptLines.push(lines[i]);
    }
    clean = keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  return clipWithTail(clean, maxHead, maxTail);
}

export function parseMasterShardPlan(masterContent, { maxSlices = 8, workerPluginIds = ['dsh'] } = {}) {
  const text = String(masterContent || '');
  if (!text) return null;
  const cap = Math.max(1, Math.min(8, Math.round(Number(maxSlices) || 8)));
  const workers = Array.isArray(workerPluginIds) && workerPluginIds.length > 0 ? workerPluginIds : ['dsh'];

  let rawSlices = null;
  const blocks = extractFencedCodeBlocks(text);
  for (const blk of blocks) {
    const tag = blk.lang.split(/\s+/)[0] || '';
    if (tag && tag !== 'json' && tag !== 'shard-plan') continue;
    const candidate = blk.content.trim();
    if (!candidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && Array.isArray(parsed.slices) && parsed.slices.length > 0) {
        rawSlices = parsed.slices;
      }
    } catch {
      // Ignore malformed fenced JSON blocks
    }
  }
  if (!rawSlices || rawSlices.length === 0) {
    rawSlices = extractLastSlicesJsonObject(text);
  }
  if (!rawSlices || rawSlices.length === 0) return null;

  const claimed = new Set();
  const surviving = [];
  for (const item of rawSlices) {
    if (!item || typeof item !== 'object') continue;
    const rawFiles = Array.isArray(item.files) ? item.files : [];
    const hadExplicitFiles = rawFiles.some((f) => typeof f === 'string' && f.trim().length > 0);
    const dedupedFiles = [];
    for (const f of rawFiles) {
      const rel = normalizePlanRelativeFile(f);
      if (!rel) continue;
      const key = rel.toLowerCase();
      if (claimed.has(key)) continue;
      claimed.add(key);
      dedupedFiles.push(rel);
    }
    if (hadExplicitFiles && dedupedFiles.length === 0) continue;
    surviving.push({
      title: String(item.title || '').trim(),
      files: dedupedFiles,
      summary: String(item.summary || '').trim()
    });
    if (surviving.length >= cap) break;
  }

  if (surviving.length === 0) return null;
  return surviving.map((sl, i) => ({
    index: i,
    total: surviving.length,
    workerId: workers[i % workers.length],
    focus: sl.title || SLICE_FOCUS_HINTS[i % SLICE_FOCUS_HINTS.length],
    files: sl.files,
    summary: sl.summary,
    fromMasterPlan: true
  }));
}

export function buildOrchestrationWorkerSlices({ masterContent = '', effectiveConcurrency = 1, workerPluginIds = ['dsh'] } = {}) {
  const targetSliceCount = computeTargetSliceCount(effectiveConcurrency, workerPluginIds);
  const workers = Array.isArray(workerPluginIds) && workerPluginIds.length > 0 ? workerPluginIds : ['dsh'];
  if (targetSliceCount <= 1) {
    return [
      {
        index: 0,
        total: 1,
        workerId: workers[0],
        focus: '完整落实主 Agent 规划与最终可启动交付',
        files: [],
        summary: '',
        fromMasterPlan: false
      }
    ];
  }
  const parsed = parseMasterShardPlan(masterContent, {
    maxSlices: targetSliceCount,
    workerPluginIds: workers
  });
  if (parsed && parsed.length > 0) {
    return parsed;
  }
  return Array.from({ length: targetSliceCount }, (_, i) => ({
    index: i,
    total: targetSliceCount,
    workerId: workers[i % workers.length],
    focus: SLICE_FOCUS_HINTS[i % SLICE_FOCUS_HINTS.length],
    files: [],
    summary: '',
    fromMasterPlan: false
  }));
}

export class BranchDispatcher {
  constructor({
    db,
    workspace,
    sharedContextStore,
    pluginRuntime,
    monitorService,
    configManager = null,
    permissionGuard = null,
    emitEvent,
    nodeId = 'local-pc-ide',
    llmInvoker = null,
    watchdogIntervalMs = 4000,
    taskIdleTimeoutMs = 10 * 60_000,
    taskIdleCheckMs = 15_000
  }) {
    this.db = db;
    this.defaultWorkspace = workspace;
    this.executionContext = new AsyncLocalStorage();
    Object.defineProperty(this, 'workspace', {
      get: () => this.executionContext.getStore()?.workspace || this.defaultWorkspace
    });
    this.activeWorkspaceRoots = new Set();
    this.sharedContextStore = sharedContextStore;
    this.pluginRuntime = pluginRuntime;
    this.monitorService = monitorService;
    this.configManager = configManager;
    this.attachmentsDir = path.join(configManager?.dataDir || path.join(PC_IDE_ROOT, 'data'), 'attachments');
    this.isolatedVaultRoot = path.join(configManager?.dataDir || path.join(PC_IDE_ROOT, 'data'), 'isolated-vault');
    this.permissionGuard = permissionGuard;
    this.emitEvent = emitEvent;
    this.nodeId = nodeId;
    this.llmInvoker = llmInvoker || invokeThirdPartyLlm;
    this.watchdogIntervalMs = Math.max(40, Number(watchdogIntervalMs) || 4000);
    this.taskIdleTimeoutMs = Math.max(1000, Number(taskIdleTimeoutMs) || 10 * 60_000);
    this.taskIdleCheckMs = Math.max(250, Number(taskIdleCheckMs) || 15_000);
    this.activeControllers = new Map();
    this.activeQuickChats = new Map();
    this.turnCheckpoints = new Map();
    this.taskWatchdogs = new Map();
    this.taskIdleMonitors = new Map();
    this.taskActivityTouches = new Map();
    this.pendingWatchdogAlerts = new Map();
    this.suppressedCancelEvents = new Set();
    this.maxConcurrency = configManager?.getTaskConcurrency?.() || 2;
    this.runningTaskCount = 0;
    this.activeParallelTasks = 0;
    this.activeWorkerSlices = 0;
    this.taskQueue = [];
  }

  getConcurrencyState() {
    const c = Math.max(1, Math.min(8, Math.round(Number(this.maxConcurrency) || 2)));
    const preset = c <= 1 ? 'steady' : c <= 2 ? 'balanced' : c <= 4 ? 'fast' : 'max';
    const runningTasks = Math.max(0, Number(this.runningTaskCount) || 0);
    const parallelParents = Math.max(0, Number(this.activeParallelTasks) || 0);
    const workerSlices = Math.max(0, Number(this.activeWorkerSlices) || 0);
    const activeConcurrency =
      runningTasks === 0 && workerSlices === 0
        ? 0
        : Math.max(runningTasks, Math.max(0, runningTasks - parallelParents) + workerSlices);
    return {
      concurrency: c,
      preset,
      runningCount: runningTasks,
      workerSliceCount: workerSlices,
      activeConcurrency,
      queuedCount: this.taskQueue.length
    };
  }

  setConcurrency(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid concurrency value: ${value}`);
    }
    const clamped = Math.max(1, Math.min(8, Math.round(num)));
    this.maxConcurrency = clamped;
    this.configManager?.setTaskConcurrency?.(clamped);
    this.db.addAuditLog({
      nodeId: this.nodeId,
      action: 'speed.set',
      severity: 'info',
      detail: { concurrency: clamped }
    });
    this.#drainTaskQueue();
    const nextState = this.getConcurrencyState();
    this.emitEvent?.(EVENTS.SPEED_UPDATED, nextState);
    return nextState;
  }

  #scheduleTaskExecution({ task, session, controller, runFn, watchdog = null, watchdogMeta = null, startedPayload = null }) {
    const workspaceKey = normalizeFsPath(session.workspacePath || this.defaultWorkspace.getRoot());
    const workspaceBusy = this.activeWorkspaceRoots.has(workspaceKey);
    const concurrencyFull = this.runningTaskCount >= this.maxConcurrency;
    const canStartNow = !concurrencyFull && !workspaceBusy;

    const startEntry = (fromQueue = false) => {
      if (controller.signal.aborted || !this.db.getSession(session.id)) {
        const suppressed = this.suppressedCancelEvents.delete(task.id);
        this.activeControllers.delete(task.id);
        if (this.db.getSession(session.id)) {
          const cancelled = this.db.updateTask(task.id, {
            status: 'cancelled',
            progressPct: 100,
            resultSummary: suppressed ? '任务已由破解防御介入中止' : '任务已被用户取消'
          });
          if (!suppressed) {
            this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: session.id, task: cancelled });
          }
        }
        this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
        return;
      }
      const normWatchdog = this.#normalizeWatchdogConfig(watchdog);
      if (normWatchdog.enabled && watchdogMeta) {
        this.#startTaskWatchdog({
          task,
          session,
          prompt: watchdogMeta.prompt,
          pluginId: watchdogMeta.pluginId,
          orchestration: watchdogMeta.orchestration || null,
          watchdog: normWatchdog
        });
      }
      this.runningTaskCount += 1;
      this.activeWorkspaceRoots.add(workspaceKey);
      const runningTask =
        this.db.updateTask(task.id, {
          status: 'running',
          ...(fromQueue ? { progressPct: Math.max(5, Number(task.progressPct || 0)) } : {})
        }) || { ...task, status: 'running' };
      if (startedPayload) {
        this.emitEvent?.(EVENTS.TASK_STARTED, {
          ...startedPayload,
          task: runningTask,
          queued: false,
          dequeued: Boolean(fromQueue)
        });
      }
      this.#startTaskIdleMonitor({ task, session, controller });
      this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
      setImmediate(() => {
        Promise.resolve()
          .then(() => this.executionContext.run({
            workspace: this.permissionGuard?.getSessionWorkspace?.(session.id) || this.defaultWorkspace
          }, runFn))
          .catch((err) => {
            console.error('[branch-dispatcher] unexpected scheduled failure:', err);
            const currentTask = this.db.getTask(task.id);
            if (currentTask && ['running', 'queued'].includes(currentTask.status)) {
              this.#handleTaskFailure(task, session, err, controller, Number(task.createdAt || Date.now()));
              void this.cancelTask(task.id).catch((cancelErr) => {
                console.error('[branch-dispatcher] scheduled failure cleanup failed:', cancelErr);
              });
            }
          })
          .finally(() => {
            this.#stopTaskIdleMonitor(task.id);
            this.taskActivityTouches.delete(task.id);
            this.runningTaskCount = Math.max(0, this.runningTaskCount - 1);
            this.activeWorkspaceRoots.delete(workspaceKey);
            this.#drainTaskQueue();
            this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
          });
      });
    };

    if (canStartNow) {
      startEntry(false);
      return { queued: false, task };
    }

    const queuedTask = this.db.updateTask(task.id, { status: 'queued', progressPct: 0 }) || {
      ...task,
      status: 'queued',
      progressPct: 0
    };
    this.taskQueue.push({ task: queuedTask, session, controller, startEntry, workspaceKey, startedPayload });
    const queuePosition = this.taskQueue.length;
    const queueReason = workspaceBusy
      ? `当前工作区有前序任务执行中，排队等待 (第 ${queuePosition} 项)...`
      : `并发上限 ${this.maxConcurrency}，排队等待 (第 ${queuePosition} 项)...`;
    if (startedPayload) {
      this.emitEvent?.(EVENTS.TASK_STARTED, {
        ...startedPayload,
        task: queuedTask,
        queued: true,
        queuePosition,
        queueReason
      });
    }
    this.emitEvent?.(EVENTS.TASK_PROGRESS, {
      sessionId: session.id,
      taskId: task.id,
      pluginId: task.pluginId,
      progressPct: 0,
      stageLabel: queueReason,
      queued: true,
      queuePosition
    });
    this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
    return { queued: true, task: queuedTask, queuePosition, queueReason };
  }

  #drainTaskQueue() {
    while (this.runningTaskCount < this.maxConcurrency && this.taskQueue.length > 0) {
      const nextIndex = this.taskQueue.findIndex((item) => !this.activeWorkspaceRoots.has(item.workspaceKey));
      if (nextIndex < 0) break;
      const [next] = this.taskQueue.splice(nextIndex, 1);
      if (!next) break;
      next.startEntry(true);
    }
  }

  async #runWithConcurrency(items, limit, workerFn) {
    const results = new Array(items.length);
    if (!Array.isArray(items) || items.length === 0) return results;
    let nextIdx = 0;
    const poolSize = Math.max(1, Math.min(limit, items.length));
    this.activeParallelTasks += 1;
    try {
      await Promise.all(
        Array.from({ length: poolSize }, async () => {
          while (true) {
            const idx = nextIdx;
            nextIdx += 1;
            if (idx >= items.length) return;
            this.activeWorkerSlices += 1;
            this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
            try {
              results[idx] = await workerFn(items[idx], idx);
            } finally {
              this.activeWorkerSlices = Math.max(0, this.activeWorkerSlices - 1);
              this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
            }
          }
        })
      );
    } finally {
      this.activeParallelTasks = Math.max(0, this.activeParallelTasks - 1);
      this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
    }
    return results;
  }

  isSessionIsolated(sessionOrId) {
    if (this.permissionGuard?.isSessionIsolated) {
      return this.permissionGuard.isSessionIsolated(sessionOrId);
    }
    const sess = typeof sessionOrId === 'string' ? this.db.getSession(sessionOrId) : sessionOrId;
    return Boolean(sess?.sharedContext?.isolation?.enabled === true);
  }

  redactIsolatedSession(session) {
    if (!session || !this.isSessionIsolated(session)) return session;
    const iso = session.sharedContext?.isolation || {};
    const lockedFileCount =
      Array.isArray(iso.vaultFiles) && iso.vaultFiles.length > 0
        ? iso.vaultFiles.length
        : Array.isArray(iso.lockedFiles)
        ? iso.lockedFiles.length
        : 0;
    const nextCtx = {
      isolation: {
        enabled: true,
        vaulted: Boolean(iso.vaulted),
        isolatedAt: iso.isolatedAt || null,
        rootSessionId: iso.rootSessionId || session.id,
        lockedFileCount
      }
    };
    if (session.sharedContext?.sessionHierarchy) {
      nextCtx.sessionHierarchy = session.sharedContext.sessionHierarchy;
    }
    if (session.sharedContext?.branch) {
      nextCtx.branch = session.sharedContext.branch;
    }
    return {
      ...session,
      goal: '',
      isolated: true,
      sharedContext: nextCtx
    };
  }

  #assertSessionMutableOrReadable(sessionId, operation) {
    if (!sessionId) return;
    if (this.permissionGuard?.assertSessionNotIsolated) {
      this.permissionGuard.assertSessionNotIsolated('pc-ide', sessionId, operation);
      return;
    }
    if (this.isSessionIsolated(sessionId)) {
      throw new Error('该会话已开启隔绝保护，禁止读取或篡改会话内容');
    }
  }

  #moveFileSafe(srcPath, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      if (!err || !['EXDEV', 'EPERM', 'EBUSY'].includes(err.code)) {
        throw err;
      }
    }
    fs.copyFileSync(srcPath, destPath);
    fs.rmSync(srcPath, { force: true });
  }

  #pruneEmptyParents(startDir, stopRoot) {
    if (!startDir || !stopRoot) return;
    const normStop = normalizeFsPath(stopRoot);
    let cur = path.resolve(startDir);
    while (cur) {
      const normCur = normalizeFsPath(cur);
      if (!normCur || normCur === normStop) break;
      const stopPrefix = normStop.endsWith(path.sep) ? normStop : `${normStop}${path.sep}`;
      if (!normCur.startsWith(stopPrefix)) break;
      try {
        const entries = fs.readdirSync(cur);
        if (entries.length > 0) break;
        fs.rmdirSync(cur);
      } catch {
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  #collectSessionProducedFiles(sessionIds = []) {
    const lockedFiles = [];
    const lockedRelPaths = [];
    const entries = [];
    const seenAbs = new Set();
    const seenRel = new Set();
    const fallbackRoot = this.workspace.getRoot();

    const addEntry = (rawPath, wsRoot) => {
      const p = String(rawPath || '').trim();
      if (!p || /^https?:\/\//i.test(p)) return;
      const baseRoot = wsRoot || fallbackRoot;
      const absPath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(baseRoot, p);
      const normAbs = normalizeFsPath(absPath);
      const rel = path.isAbsolute(p)
        ? path.relative(baseRoot, absPath).replace(/\\/g, '/')
        : p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (normAbs && !seenAbs.has(normAbs)) {
        seenAbs.add(normAbs);
        lockedFiles.push(absPath);
        entries.push({
          relPath: rel && !rel.startsWith('..') ? rel : path.basename(absPath),
          absPath,
          workspacePath: baseRoot
        });
      }
      if (rel && !rel.startsWith('..') && !seenRel.has(rel)) {
        seenRel.add(rel);
        lockedRelPaths.push(rel);
      }
    };

    for (const sid of sessionIds) {
      const sess = this.db.getSession(sid);
      if (!sess) continue;
      const wsRoot = sess.workspacePath || fallbackRoot;
      if (Array.isArray(sess.sharedContext?.touchedFiles)) {
        for (const tf of sess.sharedContext.touchedFiles) {
          addEntry(typeof tf === 'string' ? tf : tf?.path, wsRoot);
        }
      }
      if (sess.sharedContext?.isolation?.vaulted !== true && Array.isArray(sess.sharedContext?.isolation?.lockedRelPaths)) {
        for (const rp of sess.sharedContext.isolation.lockedRelPaths) {
          addEntry(rp, wsRoot);
        }
      }
      const msgs =
        typeof this.db.listAllMessages === 'function'
          ? this.db.listAllMessages(sid)
          : this.db.listMessages(sid, 500);
      for (const m of msgs || []) {
        const meta = m?.metadata;
        if (!meta || typeof meta !== 'object') continue;
        if (Array.isArray(meta.touchedFiles)) {
          for (const tf of meta.touchedFiles) {
            addEntry(typeof tf === 'string' ? tf : tf?.path, wsRoot);
          }
        }
        if (Array.isArray(meta.launchTargets)) {
          for (const lt of meta.launchTargets) {
            addEntry(lt?.path || lt?.relPath || '', wsRoot);
          }
        }
      }
    }
    return { lockedFiles, lockedRelPaths, entries };
  }

  #clearWorkspaceTrackedFile(relPath, workspacePath) {
    const cleanRel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanRel) return;
    const candidates = [this.workspace, this.defaultWorkspace];
    if (this.permissionGuard?.sessionWorkspaces instanceof Map && workspacePath) {
      const scoped = this.permissionGuard.sessionWorkspaces.get(path.resolve(workspacePath));
      if (scoped) candidates.push(scoped);
    }
    for (const ws of candidates) {
      if (!ws) continue;
      ws.modifiedMeta?.delete?.(cleanRel);
      ws.baselines?.delete?.(cleanRel);
    }
  }

  setSessionIsolation(sessionId, isolated = true) {
    if (!sessionId) throw new Error('sessionId is required');
    const target = this.db.getSession(sessionId);
    if (!target) throw new Error(`Session not found: ${sessionId}`);

    const enable = Boolean(isolated);
    if (enable) {
      const allIds = this.#collectDescendantSessionIds([sessionId]);
      this.#abortSessionTasks(allIds);
      const { lockedRelPaths, entries } = this.#collectSessionProducedFiles(allIds);
      const vaultDir = path.join(this.isolatedVaultRoot, sessionId);
      const vaultFiles = [];
      const lockedFiles = [];
      const existingVaultMap = new Map();
      for (const vf of target.sharedContext?.isolation?.vaultFiles || []) {
        if (vf?.vaultAbsPath) {
          existingVaultMap.set(normalizeFsPath(vf.originalAbsPath || vf.vaultAbsPath), vf);
        }
      }

      for (const entry of entries) {
        const safeRel =
          entry.relPath && !entry.relPath.startsWith('..') && !path.isAbsolute(entry.relPath)
            ? entry.relPath
            : path.basename(entry.absPath);
        const vaultAbsPath = path.join(vaultDir, safeRel);
        if (fs.existsSync(entry.absPath) && fs.statSync(entry.absPath).isFile()) {
          this.#moveFileSafe(entry.absPath, vaultAbsPath);
          this.#pruneEmptyParents(path.dirname(entry.absPath), entry.workspacePath);
          this.#clearWorkspaceTrackedFile(safeRel, entry.workspacePath);
          vaultFiles.push({
            relPath: safeRel,
            originalAbsPath: entry.absPath,
            vaultAbsPath,
            workspacePath: entry.workspacePath
          });
          lockedFiles.push(vaultAbsPath);
        } else if (fs.existsSync(vaultAbsPath) && fs.statSync(vaultAbsPath).isFile()) {
          vaultFiles.push({
            relPath: safeRel,
            originalAbsPath: entry.absPath,
            vaultAbsPath,
            workspacePath: entry.workspacePath
          });
          lockedFiles.push(vaultAbsPath);
        } else if (fs.existsSync(entry.absPath)) {
          lockedFiles.push(entry.absPath);
        }
      }

      for (const vf of existingVaultMap.values()) {
        const normVaultAbs = normalizeFsPath(vf.vaultAbsPath);
        if (
          fs.existsSync(vf.vaultAbsPath) &&
          !vaultFiles.some((item) => normalizeFsPath(item.vaultAbsPath) === normVaultAbs)
        ) {
          vaultFiles.push(vf);
          lockedFiles.push(vf.vaultAbsPath);
        }
      }

      const isolatedAt = target.sharedContext?.isolation?.isolatedAt || Date.now();
      let updatedRoot = null;
      for (const sid of allIds) {
        const sess = this.db.getSession(sid);
        if (!sess) continue;
        const nextCtx = this.#cloneJson(sess.sharedContext, {});
        nextCtx.isolation = {
          enabled: true,
          vaulted: true,
          isolatedAt,
          rootSessionId: sessionId,
          vaultDir,
          vaultFiles,
          lockedFiles,
          lockedRelPaths,
          workspacePath: sess.workspacePath || this.workspace.getRoot()
        };
        const updated = this.db.updateSession(sid, { sharedContext: nextCtx });
        const redacted = this.redactIsolatedSession(updated);
        if (sid === sessionId) updatedRoot = redacted;
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: redacted });
      }
      if (vaultFiles.length > 0) {
        this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
          rootDir: this.workspace.getRoot(),
          action: 'isolation_vaulted'
        });
      }
      const lockedFileCount = vaultFiles.length > 0 ? vaultFiles.length : lockedFiles.length;
      this.db.addAuditLog({
        nodeId: this.nodeId,
        sessionId,
        action: 'session.isolation.enabled',
        severity: 'security',
        detail: {
          rootSessionId: sessionId,
          affectedSessionIds: allIds,
          lockedFileCount,
          vaultDir
        }
      });
      return {
        session: updatedRoot || this.redactIsolatedSession(this.db.getSession(sessionId)),
        isolated: true,
        lockedFileCount,
        affectedSessionIds: allIds
      };
    }

    const unlockRootId = target.sharedContext?.isolation?.rootSessionId || sessionId;
    const rootSess = this.db.getSession(unlockRootId);
    const iso = rootSess?.sharedContext?.isolation || target.sharedContext?.isolation || {};
    const vaultFiles = Array.isArray(iso.vaultFiles) ? iso.vaultFiles : [];
    let restoredConflictDir = null;

    for (const vf of vaultFiles) {
      if (!vf?.vaultAbsPath || !fs.existsSync(vf.vaultAbsPath)) continue;
      const origPath = vf.originalAbsPath || path.join(vf.workspacePath || this.workspace.getRoot(), vf.relPath);
      if (!fs.existsSync(origPath)) {
        this.#moveFileSafe(vf.vaultAbsPath, origPath);
      } else {
        const conflictBase = path.join(
          vf.workspacePath || path.dirname(origPath),
          `_restored_${String(unlockRootId).slice(-6)}`
        );
        restoredConflictDir = conflictBase;
        const safeDest = path.join(conflictBase, vf.relPath || path.basename(origPath));
        this.#moveFileSafe(vf.vaultAbsPath, safeDest);
      }
    }

    if (iso.vaultDir && fs.existsSync(iso.vaultDir)) {
      try {
        const normRoot = normalizeFsPath(this.isolatedVaultRoot);
        const normVault = normalizeFsPath(iso.vaultDir);
        if (normVault.startsWith(`${normRoot}${path.sep}`)) {
          fs.rmSync(iso.vaultDir, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup errors
      }
    }

    const descendantIds = this.#collectDescendantSessionIds([unlockRootId]);
    const allIds = descendantIds.includes(sessionId) ? descendantIds : [...descendantIds, sessionId];
    let restoredTarget = null;
    for (const sid of allIds) {
      const sess = this.db.getSession(sid);
      if (!sess) continue;
      const nextCtx = this.#cloneJson(sess.sharedContext, {});
      delete nextCtx.isolation;
      const updated = this.db.updateSession(sid, { sharedContext: nextCtx });
      if (sid === sessionId) restoredTarget = updated;
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    }
    if (vaultFiles.length > 0) {
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
        rootDir: this.workspace.getRoot(),
        action: 'isolation_restored'
      });
    }
    this.db.addAuditLog({
      nodeId: this.nodeId,
      sessionId,
      action: 'session.isolation.disabled',
      severity: 'security',
      detail: { rootSessionId: unlockRootId, affectedSessionIds: allIds, restoredConflictDir }
    });
    return {
      session: restoredTarget || this.db.getSession(sessionId),
      isolated: false,
      lockedFileCount: 0,
      affectedSessionIds: allIds,
      ...(restoredConflictDir ? { restoredConflictDir } : {})
    };
  }

  syncIsolatedVaults() {
    const sessions = this.db.listSessions();
    let migrated = 0;
    for (const s of sessions) {
      const iso = s?.sharedContext?.isolation;
      if (iso?.enabled === true && iso?.vaulted !== true) {
        const rootId = iso.rootSessionId || s.id;
        if (rootId === s.id) {
          this.setSessionIsolation(s.id, true);
          migrated += 1;
        }
      }
    }
    return migrated;
  }

  listSessions() {
    return this.db.listSessions().map((s) => this.redactIsolatedSession(s));
  }

  getSessionDetail(sessionId) {
    this.#assertSessionMutableOrReadable(sessionId, 'session.get');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const messages = this.db.listMessages(sessionId, 200);
    const tasks = this.db.listTasks(sessionId, 50);
    return { session, messages, tasks };
  }

  createSession({ title, goal, initialPluginId = 'dsh', workspacePath = null, createWorkspaceIfMissing = false }) {
    const plugin = this.db.getPlugin(initialPluginId);
    if (!plugin) {
      throw new Error(`Initial sub-branch plugin not installed: ${initialPluginId}`);
    }
    if (workspacePath && String(workspacePath).trim()) {
      const boundRoot = this.workspace.setRoot(workspacePath, {
        createIfMissing: Boolean(createWorkspaceIfMissing)
      });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: boundRoot, action: 'root_changed' });
    }

    const activeRoot = this.workspace.getRoot();
    const id = `sess-${crypto.randomUUID().slice(0, 8)}`;
    const cleanTitle = (title || '新建协同编码会话').trim();
    const cleanGoal = (goal || cleanTitle).trim();
    const sharedContext = createInitialSharedContext(cleanGoal, initialPluginId);

    const session = this.db.createSession({
      id,
      nodeId: this.nodeId,
      title: cleanTitle,
      goal: cleanGoal,
      activePluginId: initialPluginId,
      workspacePath: activeRoot,
      sharedContext
    });

    this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: id,
      taskId: null,
      pluginId: initialPluginId,
      role: 'system',
      content: `IDE 总控端已创建会话「${cleanTitle}」，初始挂载子分支 Agent：${plugin.name}，绑定工作目录：${activeRoot}。任务目标：${cleanGoal}`,
      metadata: { kind: 'session_init', activePluginId: initialPluginId, workspacePath: activeRoot }
    });

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: initialPluginId,
      sessionId: id,
      action: 'session.create',
      severity: 'info',
      detail: { title: cleanTitle, goal: cleanGoal, workspacePath: activeRoot }
    });

    this.emitEvent?.(EVENTS.SESSION_CREATED, { session });
    return session;
  }

  #cloneJson(value, fallback = {}) {
    try {
      return JSON.parse(JSON.stringify(value ?? fallback));
    } catch {
      return fallback;
    }
  }

  #buildUniqueDuplicateTitle(sourceSession, customTitle = null) {
    if (customTitle && String(customTitle).trim()) {
      return String(customTitle).trim();
    }
    const targetFolder = normalizeFsPath(sourceSession.workspacePath);
    const existingTitles = new Set(
      this.db
        .listSessions()
        .filter((s) => normalizeFsPath(s.workspacePath) === targetFolder)
        .map((s) => s.title)
    );
    const base = String(sourceSession.title || '新建协同编码会话')
      .replace(/\s*\(副本(?:\s+\d+)?\)$/, '')
      .trim() || '新建协同编码会话';
    let candidate = `${base} (副本)`;
    let idx = 2;
    while (existingTitles.has(candidate)) {
      candidate = `${base} (副本 ${idx})`;
      idx += 1;
    }
    return candidate;
  }

  #buildUniqueBranchTitle(sourceSession, branchName = null, customTitle = null) {
    const targetFolder = normalizeFsPath(sourceSession.workspacePath);
    const folderSessions = this.db
      .listSessions()
      .filter((s) => normalizeFsPath(s.workspacePath) === targetFolder);
    const existingTitles = new Set(folderSessions.map((s) => s.title));
    const base = String(sourceSession.title || '新建协同编码会话')
      .replace(/\s*·\s*分支.*$/, '')
      .trim() || '新建协同编码会话';

    if (customTitle && String(customTitle).trim()) {
      const title = String(customTitle).trim();
      const label = (branchName && String(branchName).trim()) || title;
      return { title, branchLabel: label };
    }

    if (branchName && String(branchName).trim()) {
      const rawLabel = String(branchName).trim();
      let label = rawLabel;
      let title = `${base} · ${label}`;
      let idx = 2;
      while (existingTitles.has(title)) {
        label = `${rawLabel} ${idx}`;
        title = `${base} · ${label}`;
        idx += 1;
      }
      return { title, branchLabel: label };
    }

    const siblingCount = folderSessions.filter((s) => s.parentSessionId === sourceSession.id).length;
    let idx = siblingCount + 1;
    let branchLabel = `分支 ${idx}`;
    let title = `${base} · ${branchLabel}`;
    while (existingTitles.has(title)) {
      idx += 1;
      branchLabel = `分支 ${idx}`;
      title = `${base} · ${branchLabel}`;
    }
    return { title, branchLabel };
  }

  duplicateSession({ sessionId, title = null }) {
    if (!sessionId) throw new Error('sessionId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'session.duplicate');
    const source = this.db.getSession(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);

    const id = `sess-${crypto.randomUUID().slice(0, 8)}`;
    const nextTitle = this.#buildUniqueDuplicateTitle(source, title);
    const now = Date.now();

    const clonedContext = this.#cloneJson(source.sharedContext, {});
    delete clonedContext.branch;
    delete clonedContext.sessionHierarchy;
    clonedContext.usedAgents = Array.isArray(source.usedAgents) && source.usedAgents.length > 0
      ? [...source.usedAgents]
      : source.activePluginId
      ? [source.activePluginId]
      : [];
    clonedContext.lineage = {
      kind: 'duplicate',
      sourceSessionId: source.id,
      sourceTitle: source.title,
      createdAt: now
    };

    const session = this.db.createSession({
      id,
      nodeId: this.nodeId,
      title: nextTitle,
      goal: source.goal || nextTitle,
      activePluginId: source.activePluginId,
      workspacePath: source.workspacePath,
      sharedContext: clonedContext
    });

    const sourceMessages = this.db.listAllMessages(source.id);
    for (const m of sourceMessages) {
      const clonedMeta = this.#cloneJson(m.metadata, {});
      clonedMeta.clonedFromMessageId = m.id;
      this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: id,
        taskId: null,
        pluginId: m.pluginId,
        role: m.role,
        content: m.content,
        metadata: clonedMeta,
        createdAt: m.createdAt
      });
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: source.activePluginId,
      sessionId: id,
      action: 'session.duplicate',
      severity: 'info',
      detail: {
        sourceSessionId: source.id,
        sourceTitle: source.title,
        title: nextTitle,
        workspacePath: source.workspacePath,
        copiedMessageCount: sourceMessages.length
      }
    });

    this.emitEvent?.(EVENTS.SESSION_CREATED, {
      session,
      kind: 'duplicate',
      sourceSessionId: source.id
    });
    return session;
  }

  #hasActiveTaskForSession(sessionId) {
    if (!sessionId) return false;
    for (const active of this.activeControllers.values()) {
      if (active?.sessionId === sessionId) return true;
    }
    return this.taskQueue.some((item) => item?.session?.id === sessionId);
  }

  #isForkableAssistantMessage(msg, tasksById = null) {
    if (!msg || msg.role !== 'assistant' || !msg.id) return false;
    if (!String(msg.content || '').trim()) return false;
    if (msg.metadata?.failed === true || msg.metadata?.streaming === true) return false;
    const stageLabel = String(msg.metadata?.orchestrationStageLabel || '');
    if (stageLabel.includes('异常')) return false;
    if (msg.taskId) {
      if (this.activeControllers.has(msg.taskId)) return false;
      const taskStatus = tasksById?.get(msg.taskId)?.status;
      if (taskStatus === 'running' || taskStatus === 'queued') return false;
    }
    return true;
  }

  #buildContextualTaskPrompt({ session, rawPrompt, currentTaskId = null, maxInputTokens = 8000 }) {
    const allMessages = this.db.listAllMessages(session.id);
    const tasksById = new Map(this.db.listTasks(session.id, 200).map((t) => [t.id, t]));
    const priorDialogue = allMessages.filter((m) => {
      if (!m || !String(m.content || '').trim()) return false;
      if (currentTaskId && m.taskId === currentTaskId) return false;
      if (m.role === 'user') return true;
      if (m.role === 'assistant') return this.#isForkableAssistantMessage(m, tasksById);
      return false;
    });
    const recentSlice = priorDialogue.slice(-12);
    const conversationHistory = recentSlice.map((m) => ({
      role: m.role,
      content: String(m.content || ''),
      pluginId: m.pluginId || null,
      seq: m.seq
    }));
    const priorMessages = recentSlice;

    if (conversationHistory.length === 0) {
      return { prompt: rawPrompt, conversationHistory, priorMessages };
    }

    const branchInfo = session.sharedContext?.branch || null;
    const branchHeader = branchInfo
      ? `【分支上下文】当前会话是从「${branchInfo.parentTitle || '原会话'}」消息 #${branchInfo.branchPointSeq || '-'} 模型输出结束后创建的独立分支「${branchInfo.branchLabel || '分支'}」。请基于以下历史对话继续推演，不要泄露或编造未在历史中的其他分支内容。`
      : '【历史对话上下文】以下是当前会话到此为止已确认的问答记录，请衔接上下文继续执行：';

    const historyLines = conversationHistory.map((turn) => {
      const speaker = turn.role === 'user' ? '用户' : `助手 (${turn.pluginId || 'AI'})`;
      return `[#${turn.seq ?? '-'} ${speaker}]:\n${turn.content}`;
    });

    const historyBudget = Math.max(400, Math.floor(maxInputTokens * 0.4));
    const fittedHistory = truncateTextToTokenBudget(
      historyLines.join('\n\n---\n\n'),
      historyBudget,
      { mode: 'tail', label: '前置对话历史' }
    );

    const prompt = `${branchHeader}\n\n${fittedHistory}\n\n【当前用户新指令】\n${rawPrompt}`;
    return { prompt, conversationHistory, priorMessages };
  }

  #spillOversizedMessageToDisk(msg, session, { maxMessageTokens = 18000 } = {}) {
    const rawText = String(msg?.content || '');
    const tokCount = estimateTokens(rawText);
    if (tokCount <= maxMessageTokens) {
      return { text: rawText, spilledPath: null };
    }
    const wsRoot = session?.workspacePath || this.workspace?.getRoot?.() || process.cwd();
    const handoffDir = path.join(wsRoot, '.dsh', 'handoff');
    try {
      fs.mkdirSync(handoffDir, { recursive: true });
      const safeId = String(msg?.id || crypto.randomUUID().slice(0, 8)).replace(/[^a-zA-Z0-9_-]/g, '');
      const seqPart = msg?.seq != null ? String(msg.seq) : 'x';
      const filePath = path.join(handoffDir, `msg_${seqPart}_${safeId}.md`);
      fs.writeFileSync(filePath, rawText, 'utf8');
      const relPath = path.relative(wsRoot, filePath).replace(/\\/g, '/');
      const headSnippet = truncateTextToTokenBudget(rawText, 120, { mode: 'head', label: '头段预览' });
      const tailSnippet = truncateTextToTokenBudget(rawText, 120, { mode: 'tail', label: '尾段预览' });
      const stub = [
        `[大体积上下文已溢出保存至磁盘（约 ${tokCount} tokens）]`,
        `文件路径: ${relPath} （如需完整原始内容请调用 read_file 读取）`,
        `头段摘要:\n${headSnippet}`,
        `尾段摘要:\n${tailSnippet}`
      ].join('\n');
      return { text: stub, spilledPath: filePath };
    } catch {
      return {
        text: truncateTextToTokenBudget(rawText, Math.max(260, maxMessageTokens), {
          mode: 'head_tail',
          label: `消息 #${msg?.seq ?? '-'}`
        }),
        spilledPath: null
      };
    }
  }

  #buildLocalDistilledDigest(olderTurns = [], session = null, maxDigestTokens = 2400) {
    const sc = session?.sharedContext || {};
    const goalText = sc.goal || session?.goal || '未单独指定';
    const decisions = Array.isArray(sc.decisions) && sc.decisions.length > 0 ? sc.decisions.slice(-8) : [];
    const touchedFiles = Array.isArray(sc.touchedFiles) && sc.touchedFiles.length > 0
      ? sc.touchedFiles.slice(-12).map((f) => `- ${f.path}${f.summary ? `: ${f.summary}` : ''}`)
      : [];
    const openIssues = Array.isArray(sc.openIssues) && sc.openIssues.length > 0 ? sc.openIssues.slice(-8) : [];

    const extractedPaths = new Set();
    const turnBullets = olderTurns.map((t) => {
      const content = String(t.content || '');
      const matches = content.match(/`([^`\n]{3,80})`/g) || [];
      for (const m of matches.slice(0, 4)) {
        const cleaned = m.slice(1, -1).trim();
        if (cleaned && (cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('.'))) {
          extractedPaths.add(cleaned);
        }
      }
      const speaker = t.role === 'user' ? '用户' : `助手(${t.pluginId || 'AI'})`;
      const oneLine = content.replace(/\s+/g, ' ').trim().slice(0, 180);
      return `- [#${t.seq ?? '-'} ${speaker}]: ${oneLine}${content.length > 180 ? '...' : ''}`;
    });

    const combinedFiles = [...touchedFiles];
    for (const p of [...extractedPaths].slice(0, 10)) {
      if (!combinedFiles.some((line) => line.includes(p))) combinedFiles.push(`- ${p}`);
    }

    const rawDigest = [
      `### 1. 目标与约束\n${goalText}`,
      `### 2. 已确立的结论/决策\n${decisions.length > 0 ? decisions.map((d) => `- ${d}`).join('\n') : '（详见早期轮次要点）'}`,
      `### 3. 涉及的文件/符号\n${combinedFiles.length > 0 ? combinedFiles.join('\n') : '（暂无显式记录）'}`,
      `### 4. 未解决的问题/待办\n${openIssues.length > 0 ? openIssues.map((i) => `- ${i}`).join('\n') : '（无阻塞项）'}`,
      `### 5. 早期轮次要点回放\n${turnBullets.join('\n')}`
    ].join('\n\n');

    return truncateTextToTokenBudget(rawDigest, Math.max(600, maxDigestTokens), {
      mode: 'head_tail',
      label: '本地历史蒸馏摘要'
    });
  }

  #pickLargerWindowDistiller(session, targetContextWindow = 0, targetPluginId = null) {
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    if (!cfgMgr?.getAgentModelConfig) return null;
    const wsMode = this.permissionGuard?.getWorkspaceMode?.(session?.id || null) || 'open';
    const restrictLocal = wsMode === 'sandbox' || wsMode === 'local';
    const snapshotIds = Object.keys(cfgMgr?.get?.()?.agentModels || {});
    const candidates = [
      targetPluginId,
      session?.activePluginId,
      ...snapshotIds,
      'dsh',
      'codex',
      'zcode',
      ...this.#listRunningAgentProfiles().map((p) => p.id)
    ];
    const seen = new Set();
    let bestLarger = null;
    let bestPeer = null;
    for (const pid of candidates) {
      if (!pid || pid === 'auto' || seen.has(pid)) continue;
      seen.add(pid);
      const cfg = cfgMgr.getAgentModelConfig(pid);
      if (!cfg?.thirdPartyBaseUrl || !cfg?.model) continue;
      if (!cfg.thirdPartyApiKey && !isLocalBaseUrl(cfg.thirdPartyBaseUrl)) continue;
      if (restrictLocal && !isLocalBaseUrl(cfg.thirdPartyBaseUrl)) continue;
      const spec = cfg.activeModelSpec || {};
      const win = Number(spec.effectiveContextWindow || spec.contextWindow || 0);
      if (win > Number(targetContextWindow || 0)) {
        if (!bestLarger || win > bestLarger.contextWindow) {
          bestLarger = { pluginId: pid, cfg, contextWindow: win };
        }
      } else if (win >= Math.max(65536, Math.floor(Number(targetContextWindow || 0) * 0.8))) {
        if (!bestPeer || pid === targetPluginId || win > bestPeer.contextWindow) {
          bestPeer = { pluginId: pid, cfg, contextWindow: win };
        }
      }
    }
    return bestLarger || bestPeer;
  }

  async #prepareModelContext({
    session,
    rawPrompt,
    currentTaskId = null,
    targetBudget,
    targetPluginId = null,
    taskId = null,
    controller = null
  }) {
    const allMessages = this.db.listAllMessages(session.id);
    const tasksById = new Map(this.db.listTasks(session.id, 200).map((t) => [t.id, t]));
    const priorDialogue = allMessages.filter((m) => {
      if (!m || !String(m.content || '').trim()) return false;
      if (currentTaskId && m.taskId === currentTaskId) return false;
      if (m.role === 'user') return true;
      if (m.role === 'assistant') return this.#isForkableAssistantMessage(m, tasksById);
      return false;
    });

    if (priorDialogue.length === 0) {
      return {
        prompt: rawPrompt,
        conversationHistory: [],
        priorMessages: [],
        mode: 'direct',
        distilled: false,
        spilledPaths: []
      };
    }

    const watermarks = computeContextWatermarks(targetBudget);
    const totalDialogueTokens = priorDialogue.reduce((acc, m) => acc + estimateTokens(m.content || ''), 0);

    // 低于目标模型 65% 安全水位：直接无损拼接最近历史
    if (totalDialogueTokens <= watermarks.soft65) {
      const recentSlice = priorDialogue.slice(-24);
      const conversationHistory = recentSlice.map((m) => ({
        role: m.role,
        content: String(m.content || ''),
        pluginId: m.pluginId || null,
        seq: m.seq
      }));
      const branchInfo = session.sharedContext?.branch || null;
      const branchHeader = branchInfo
        ? `【分支上下文】当前会话是从「${branchInfo.parentTitle || '原会话'}」消息 #${branchInfo.branchPointSeq || '-'} 模型输出结束后创建的独立分支「${branchInfo.branchLabel || '分支'}」。请基于以下历史对话继续推演，不要泄露或编造未在历史中的其他分支内容。`
        : '【历史对话上下文】以下是当前会话到此为止已确认的问答记录，请衔接上下文继续执行：';
      const historyLines = conversationHistory.map((turn) => {
        const speaker = turn.role === 'user' ? '用户' : `助手 (${turn.pluginId || 'AI'})`;
        return `[#${turn.seq ?? '-'} ${speaker}]:\n${turn.content}`;
      });
      const historyBudget = Math.max(400, Math.floor(watermarks.maxInputTokens * 0.55));
      const fittedHistory = truncateTextToTokenBudget(historyLines.join('\n\n---\n\n'), historyBudget, {
        mode: 'tail',
        label: '前置对话历史'
      });
      return {
        prompt: `${branchHeader}\n\n${fittedHistory}\n\n【当前用户新指令】\n${rawPrompt}`,
        conversationHistory,
        priorMessages: recentSlice,
        mode: 'direct',
        distilled: false,
        spilledPaths: []
      };
    }

    // 超过 65% 水位：开启跨窗无损治理（单条超限消息落盘外溢 + 早期轮次跨窗蒸馏 + 最近轮次原文保留，数据库原始记录不删不改）
    const spillThreshold = Math.min(18000, Math.max(1200, Math.floor(watermarks.maxInputTokens * 0.18)));
    const spilledPaths = [];
    const preparedDialogue = priorDialogue.map((m) => {
      const spilled = this.#spillOversizedMessageToDisk(m, session, { maxMessageTokens: spillThreshold });
      if (spilled.spilledPath) spilledPaths.push(spilled.spilledPath);
      return { ...m, content: spilled.text };
    });

    const recentCap = Math.max(1024, Math.floor(watermarks.maxInputTokens * 0.42));
    const recentTurns = [];
    let recentTokens = 0;
    for (let i = preparedDialogue.length - 1; i >= 0; i -= 1) {
      const item = preparedDialogue[i];
      const itemTok = estimateTokens(item.content) + 24;
      if (recentTurns.length >= 2 && recentTokens + itemTok > recentCap) break;
      recentTurns.unshift(item);
      recentTokens += itemTok;
    }
    const olderTurns = preparedDialogue.slice(0, Math.max(0, preparedDialogue.length - recentTurns.length));

    let distilledDigest = '';
    let upToSeq = null;
    if (olderTurns.length > 0) {
      upToSeq = olderTurns[olderTurns.length - 1]?.seq ?? olderTurns.length;
      const cachedCp = Array.isArray(session.sharedContext?.contextCheckpoints)
        ? session.sharedContext.contextCheckpoints.find((cp) => Number(cp?.upToSeq) === Number(upToSeq) && cp?.digest)
        : null;
      const digestBudget = Math.max(800, Math.min(8000, Math.floor(watermarks.maxInputTokens * 0.18)));

      if (cachedCp?.digest) {
        distilledDigest = truncateTextToTokenBudget(cachedCp.digest, digestBudget, {
          mode: 'head_tail',
          label: '缓存历史蒸馏摘要'
        });
      } else {
        let distillerModel = null;
        let distillerPluginId = null;
        const distiller = this.#pickLargerWindowDistiller(session, targetBudget?.contextWindow || 0, targetPluginId);
        if (distiller) {
          const timeoutCtrl = new AbortController();
          const timer = setTimeout(() => timeoutCtrl.abort(), 10000);
          const onParentAbort = () => timeoutCtrl.abort();
          controller?.signal?.addEventListener?.('abort', onParentAbort, { once: true });
          try {
            const distillerSpec = distiller.cfg?.activeModelSpec || {};
            const distillerBudget = resolveContextBudget({
              model: distiller.cfg.model,
              contextWindow: distillerSpec.effectiveContextWindow || distillerSpec.contextWindow || null,
              maxOutputTokens: Math.min(4096, Number(distillerSpec.maxOutputTokens || 4096)),
              reasoningEffort: 'low'
            });
            const distillerInputCap = Math.max(2000, Math.floor(distillerBudget.maxInputTokens * 0.65));
            const rawOlderTranscript = olderTurns
              .map((t) => `[#${t.seq ?? '-'} ${t.role === 'user' ? '用户' : `助手(${t.pluginId || 'AI'})`}]:\n${t.content}`)
              .join('\n\n---\n\n');
            const fittedOlder = truncateTextToTokenBudget(rawOlderTranscript, distillerInputCap, {
              mode: 'head_tail',
              label: '待蒸馏历史对话'
            });
            const res = await this.llmInvoker({
              baseUrl: distiller.cfg.thirdPartyBaseUrl,
              apiKey: distiller.cfg.thirdPartyApiKey || '',
              apiProtocol: distiller.cfg.apiProtocol || 'auto',
              model: distiller.cfg.model,
              contextWindow: distillerBudget.contextWindow,
              maxOutputTokens: Math.min(2400, digestBudget),
              reasoningEffort: 'low',
              systemPrompt:
                '你是高精度跨窗口上下文蒸馏器。请把较早对话浓缩为 5 个结构化小节（1. 目标与约束 2. 已确立的结论/决策 3. 涉及的文件/符号 4. 未解决的问题/待办 5. 后续执行锚点），严禁编造未出现的路径或事实。',
              prompt: `目标交接模型: ${targetPluginId || 'assistant'}（目标上下文上限 ${targetBudget?.contextWindow || '-'} tokens）。\n\n以下是早期历史记录 (#1..#${upToSeq}):\n${fittedOlder}`,
              proxyUrl: distiller.cfg.proxyUrl || '',
              signal: timeoutCtrl.signal
            });
            if (res?.content && String(res.content).trim()) {
              distilledDigest = truncateTextToTokenBudget(String(res.content).trim(), digestBudget, {
                mode: 'head_tail',
                label: '跨窗模型蒸馏摘要'
              });
              distillerModel = distiller.cfg.model;
              distillerPluginId = distiller.pluginId;
            }
          } catch {
            // Fall back deterministically to local digest
          } finally {
            clearTimeout(timer);
            controller?.signal?.removeEventListener?.('abort', onParentAbort);
          }
        }

        if (!distilledDigest) {
          distilledDigest = this.#buildLocalDistilledDigest(olderTurns, session, digestBudget);
        }
        try {
          this.sharedContextStore?.updateContext?.(session.id, {
            upsertContextCheckpoint: {
              upToSeq,
              digest: distilledDigest,
              distillerModel,
              distillerPluginId,
              createdAt: Date.now()
            }
          });
        } catch {
          // Non-fatal checkpoint persistence error
        }
      }
    }

    if (taskId && (olderTurns.length > 0 || spilledPaths.length > 0)) {
      this.emitEvent?.(EVENTS.TASK_PROGRESS, {
        sessionId: session.id,
        taskId,
        pluginId: targetPluginId || session.activePluginId,
        progress: 12,
        message:
          olderTurns.length > 0
            ? `跨窗上下文治理：已将 #1..#${upToSeq} 早期历史无损蒸馏交接（库内原始记录完整保留）`
            : `跨窗上下文治理：已将 ${spilledPaths.length} 条超长消息外溢落盘，当前窗口安全适配`
      });
    }

    const sc = session.sharedContext || {};
    const anchorParts = [];
    if (sc.goal || session.goal) anchorParts.push(`- 会话目标: ${sc.goal || session.goal}`);
    if (Array.isArray(sc.decisions) && sc.decisions.length > 0) {
      anchorParts.push(`- 关键决策: ${sc.decisions.slice(-6).join('；')}`);
    }
    if (Array.isArray(sc.openIssues) && sc.openIssues.length > 0) {
      anchorParts.push(`- 待解决问题: ${sc.openIssues.slice(-6).join('；')}`);
    }

    const conversationHistory = recentTurns.map((m) => ({
      role: m.role,
      content: String(m.content || ''),
      pluginId: m.pluginId || null,
      seq: m.seq
    }));
    const recentLines = conversationHistory
      .map((turn) => `[#${turn.seq ?? '-'} ${turn.role === 'user' ? '用户' : `助手 (${turn.pluginId || 'AI'})`}]:\n${turn.content}`)
      .join('\n\n---\n\n');
    const fittedRecent = truncateTextToTokenBudget(recentLines, recentCap, {
      mode: 'tail',
      label: '近期完整对话'
    });

    const sections = [];
    if (anchorParts.length > 0) {
      sections.push(`【L1 核心任务锚点】\n${anchorParts.join('\n')}`);
    }
    if (distilledDigest) {
      sections.push(`【L2 早期历史跨窗蒸馏摘要 (#1..#${upToSeq})】\n${distilledDigest}`);
    }
    if (fittedRecent) {
      sections.push(`【L3 近期完整对话原文】\n${fittedRecent}`);
    }
    sections.push(`【当前用户新指令】\n${rawPrompt}`);

    return {
      prompt: sections.join('\n\n'),
      conversationHistory,
      priorMessages: recentTurns,
      mode: 'distilled',
      distilled: olderTurns.length > 0 || spilledPaths.length > 0,
      upToSeq,
      spilledPaths
    };
  }

  forkSession({ sessionId, upToMessageId = null, branchName = null, title = null }) {
    if (!sessionId) throw new Error('sessionId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'session.fork');
    const source = this.db.getSession(sessionId);
    if (!source) throw new Error(`Session not found: ${sessionId}`);

    if (this.#hasActiveTaskForSession(source.id)) {
      throw new Error('当前会话仍有模型正在输出中，请等待输出结束后再创建分支');
    }

    const allMessages = this.db.listAllMessages(source.id);
    const tasksById = new Map(this.db.listTasks(source.id, 200).map((t) => [t.id, t]));

    let forkIdx = -1;
    if (upToMessageId) {
      forkIdx = allMessages.findIndex((m) => m.id === upToMessageId);
      if (forkIdx < 0) {
        throw new Error(`Source message not found: ${upToMessageId}`);
      }
      if (!this.#isForkableAssistantMessage(allMessages[forkIdx], tasksById)) {
        throw new Error('仅允许在模型输出结束的回复内容后创建分支');
      }
    } else {
      for (let i = allMessages.length - 1; i >= 0; i -= 1) {
        if (this.#isForkableAssistantMessage(allMessages[i], tasksById)) {
          forkIdx = i;
          break;
        }
      }
      if (forkIdx < 0) {
        throw new Error('当前会话尚无已完成的模型输出内容，暂不可创建分支');
      }
    }

    const slicedMessages = allMessages.slice(0, forkIdx + 1);
    const trailingMessages = allMessages.slice(forkIdx + 1);
    const forkPointMsg = allMessages[forkIdx];

    const id = `sess-${crypto.randomUUID().slice(0, 8)}`;
    const { title: nextTitle, branchLabel } = this.#buildUniqueBranchTitle(source, branchName, title);
    const now = Date.now();
    const cutoffTs = forkPointMsg?.createdAt || now;

    const branchActivePluginId =
      forkPointMsg?.pluginId && this.db.getPlugin(forkPointMsg.pluginId)
        ? forkPointMsg.pluginId
        : source.activePluginId;

    const clonedContext = this.#cloneJson(source.sharedContext, {});
    const keptPaths = new Set();
    for (const m of slicedMessages) {
      const touched = m.metadata?.touchedFiles;
      if (Array.isArray(touched)) {
        for (const tf of touched) {
          if (tf?.path) keptPaths.add(tf.path);
        }
      }
    }
    const excludedTrailingPaths = new Set();
    for (const m of trailingMessages) {
      const touched = m.metadata?.touchedFiles;
      if (Array.isArray(touched)) {
        for (const tf of touched) {
          if (tf?.path && !keptPaths.has(tf.path)) {
            excludedTrailingPaths.add(tf.path);
          }
        }
      }
    }
    if (Array.isArray(clonedContext.touchedFiles)) {
      clonedContext.touchedFiles = clonedContext.touchedFiles.filter(
        (tf) =>
          (tf?.path && keptPaths.has(tf.path)) ||
          (!excludedTrailingPaths.has(tf?.path) && (tf?.updatedAt || 0) <= cutoffTs)
      );
    }
    if (Array.isArray(clonedContext.handoffLogs)) {
      clonedContext.handoffLogs = clonedContext.handoffLogs.filter((h) => (h?.createdAt || 0) <= cutoffTs);
    }
    if (Array.isArray(clonedContext.milestones)) {
      const filteredMilestones = clonedContext.milestones.filter((m) => (m?.updatedAt || 0) <= cutoffTs);
      clonedContext.milestones =
        filteredMilestones.length > 0
          ? filteredMilestones
          : clonedContext.milestones.slice(0, 1);
    }

    const usedAgentsSet = new Set();
    for (const m of slicedMessages) {
      if (typeof m.pluginId === 'string' && m.pluginId.trim()) {
        usedAgentsSet.add(m.pluginId.trim());
      }
    }
    if (branchActivePluginId) usedAgentsSet.add(branchActivePluginId);
    clonedContext.usedAgents = [...usedAgentsSet];

    const rootSessionId =
      source.sharedContext?.branch?.rootSessionId ||
      source.sharedContext?.sessionHierarchy?.rootSessionId ||
      source.id;

    clonedContext.branch = {
      parentSessionId: source.id,
      rootSessionId,
      parentTitle: source.title,
      branchLabel,
      branchPointMessageId: forkPointMsg.id,
      branchPointSeq: forkPointMsg.seq,
      branchPointPluginId: forkPointMsg.pluginId || branchActivePluginId,
      branchPointSnippet: String(forkPointMsg.content || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      copiedMessageCount: slicedMessages.length,
      createdAt: now
    };
    clonedContext.lineage = {
      kind: 'branch',
      sourceSessionId: source.id,
      sourceTitle: source.title,
      branchPointMessageId: forkPointMsg.id,
      createdAt: now
    };
    delete clonedContext.sessionHierarchy;

    let session;
    try {
      session = this.db.createSession({
        id,
        nodeId: this.nodeId,
        title: nextTitle,
        goal: source.goal || nextTitle,
        activePluginId: branchActivePluginId,
        workspacePath: source.workspacePath,
        sharedContext: clonedContext
      });

      for (const m of slicedMessages) {
        const clonedMeta = this.#cloneJson(m.metadata, {});
        clonedMeta.branchedFromMessageId = m.id;
        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: id,
          taskId: null,
          pluginId: m.pluginId,
          role: m.role,
          content: m.content,
          metadata: clonedMeta,
          createdAt: m.createdAt
        });
      }

      const branchContent = `⑂ 已从「${source.title}」消息 #${forkPointMsg.seq} 模型输出结束后创建分支「${branchLabel}」，后续对话将在此分支独立演进。`;

      this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: id,
        taskId: null,
        pluginId: branchActivePluginId,
        role: 'handoff',
        content: branchContent,
        metadata: {
          kind: 'session_branch',
          parentSessionId: source.id,
          parentTitle: source.title,
          branchLabel,
          branchPointMessageId: forkPointMsg.id,
          branchPointSeq: forkPointMsg.seq
        }
      });
    } catch (err) {
      try {
        this.db.deleteSession(id);
      } catch {}
      throw err;
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: branchActivePluginId,
      sessionId: id,
      action: 'session.fork',
      severity: 'info',
      detail: {
        parentSessionId: source.id,
        parentTitle: source.title,
        title: nextTitle,
        branchLabel,
        branchPointMessageId: forkPointMsg.id,
        copiedMessageCount: slicedMessages.length
      }
    });

    this.emitEvent?.(EVENTS.SESSION_CREATED, {
      session,
      kind: 'branch',
      parentSessionId: source.id
    });
    return session;
  }

  #collectDescendantSessionIds(rootIds) {
    const roots = Array.isArray(rootIds) ? rootIds.filter(Boolean) : [rootIds].filter(Boolean);
    const idSet = new Set(roots);
    const sessions = this.db.listSessions();
    let added = true;
    while (added) {
      added = false;
      for (const s of sessions) {
        if (idSet.has(s.id)) continue;
        if ((s.parentSessionId && idSet.has(s.parentSessionId)) || (s.rootSessionId && idSet.has(s.rootSessionId))) {
          idSet.add(s.id);
          added = true;
        }
      }
    }
    return [...idSet];
  }

  #abortSessionTasks(sessionIds) {
    const targetSet = new Set(Array.isArray(sessionIds) ? sessionIds : [sessionIds]);
    if (targetSet.size === 0) return;

    this.taskQueue = this.taskQueue.filter((item) => {
      if (!targetSet.has(item.session?.id)) return true;
      item.controller.abort();
      this.activeControllers.delete(item.task.id);
      this.suppressedCancelEvents.delete(item.task.id);
      return false;
    });

    for (const [taskId, entry] of [...this.activeControllers.entries()]) {
      if (targetSet.has(entry.sessionId)) {
        this.#stopTaskWatchdog(taskId);
        this.suppressedCancelEvents.delete(taskId);
        entry.controller.abort();
        this.activeControllers.delete(taskId);
        const ids = entry.pluginIds ? [...entry.pluginIds] : [entry.pluginId].filter(Boolean);
        for (const pid of ids) {
          const instance = this.pluginRuntime.getActiveInstance(pid);
          Promise.resolve(instance?.cancelTask?.(taskId)).catch(() => {});
        }
      }
    }

    for (const sid of targetSet) {
      this.permissionGuard?.cleanupSession?.(sid);
    }
  }

  #assertMutableWorkspaceDir(resolved, protectedRoots = [], actionLabel = '删除') {
    const normTarget = normalizeFsPath(resolved);
    const parsedRoot = path.parse(resolved).root;
    if (normTarget === normalizeFsPath(parsedRoot) || normTarget === normalizeFsPath(os.homedir())) {
      throw new Error(`安全拦截：禁止${actionLabel}系统或用户根目录 (${resolved})`);
    }
    const protectedSubdirs = ['src', 'web', 'plugins', 'shared-protocol', 'mobile-web', 'android-client', 'relay-server', 'node_modules'];
    for (const prot of protectedRoots) {
      if (!prot) continue;
      const normProt = normalizeFsPath(prot);
      const sep = path.sep;
      if (normTarget === normProt || normProt.startsWith(`${normTarget}${sep}`)) {
        throw new Error(`安全拦截：禁止${actionLabel}受保护的项目目录 (${resolved})`);
      }
      for (const sub of protectedSubdirs) {
        const normSub = normalizeFsPath(path.join(prot, sub));
        if (normTarget === normSub || normTarget.startsWith(`${normSub}${sep}`)) {
          throw new Error(`安全拦截：禁止${actionLabel}受保护的代码/系统目录 (${resolved})`);
        }
      }
    }
  }

  deleteSession(sessionId) {
    if (!sessionId) throw new Error('sessionId is required');
    const allIds = this.#collectDescendantSessionIds([sessionId]);
    for (const sid of allIds) {
      this.#assertSessionMutableOrReadable(sid, 'session.delete');
    }
    this.#abortSessionTasks(allIds);
    // Delete children before parent (or rely on DB cascade/direct delete)
    for (const sid of [...allIds].reverse()) {
      this.turnCheckpoints.delete(sid);
      this.db.deleteSession(sid);
    }
    this.db.addAuditLog({
      nodeId: this.nodeId,
      sessionId,
      action: 'session.delete',
      severity: 'warn',
      detail: { deletedSessionIds: allIds }
    });
    this.emitEvent?.(EVENTS.SESSION_DELETED, { deletedSessionIds: allIds });
    return { deleted: true, sessionId, deletedSessionIds: allIds };
  }

  deleteWorkspaceGroup({ workspacePath, deleteOnDisk = false, fallbackRootDir = null, protectedRoots = [] }) {
    if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
      throw new Error('workspacePath is required');
    }
    const resolved = path.resolve(workspacePath.trim());
    const normTarget = normalizeFsPath(resolved);
    this.permissionGuard?.assertWorkspaceGroupNotIsolated?.('pc-ide', resolved, 'session.deleteWorkspaceGroup');

    if (deleteOnDisk) {
      this.#assertMutableWorkspaceDir(resolved, protectedRoots, '删除');
    }

    const sessions = this.db.listSessions();
    const matched = sessions.filter((s) => normalizeFsPath(s.workspacePath) === normTarget);
    const deletedSessionIds = this.#collectDescendantSessionIds(matched.map((s) => s.id));
    this.#abortSessionTasks(deletedSessionIds);
    for (const sid of [...deletedSessionIds].reverse()) {
      this.db.deleteSession(sid);
    }

    if (deleteOnDisk) {
      if (fs.existsSync(resolved)) {
        fs.rmSync(resolved, { recursive: true, force: true });
      }
      const curRoot = normalizeFsPath(this.workspace.getRoot());
      if (curRoot === normTarget || curRoot.startsWith(`${normTarget}${path.sep}`)) {
        if (fallbackRootDir) {
          const nextRoot = this.workspace.setRoot(fallbackRootDir, { createIfMissing: true });
          this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: nextRoot, action: 'root_changed' });
        }
      }
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      action: 'session.deleteWorkspaceGroup',
      severity: 'warn',
      detail: { workspacePath: resolved, deleteOnDisk: Boolean(deleteOnDisk), deletedSessionIds }
    });

    this.emitEvent?.(EVENTS.SESSION_DELETED, {
      deletedSessionIds,
      workspacePath: resolved,
      deletedOnDisk: Boolean(deleteOnDisk)
    });

    return {
      deleted: true,
      deletedSessionIds,
      workspacePath: resolved,
      deletedOnDisk: Boolean(deleteOnDisk),
      activeRootDir: this.workspace.getRoot()
    };
  }

  updateSessionMeta(sessionId, { title, status } = {}) {
    if (!sessionId) throw new Error('sessionId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'session.update');
    const existing = this.db.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);

    const patch = {};
    if (title !== undefined) {
      const cleanTitle = String(title).trim();
      if (!cleanTitle) throw new Error('会话名称不能为空');
      patch.title = cleanTitle;
    }
    if (status !== undefined) {
      if (status !== 'active' && status !== 'archived') {
        throw new Error(`Invalid session status: ${status}`);
      }
      patch.status = status;
    }

    const updated = this.db.updateSession(sessionId, patch);
    this.db.addAuditLog({
      nodeId: this.nodeId,
      sessionId,
      action: 'session.update',
      severity: 'info',
      detail: patch
    });
    this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    return updated;
  }

  renameWorkspaceGroup({ workspacePath, newName, protectedRoots = [] }) {
    if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
      throw new Error('workspacePath is required');
    }
    const cleanName = String(newName || '').trim();
    if (!cleanName || cleanName === '.' || cleanName === '..' || /[<>:"/\\|?*]/.test(cleanName)) {
      throw new Error('文件夹名称不合法，请勿包含 \\ / : * ? " < > | 等非法字符');
    }

    const resolved = path.resolve(workspacePath.trim());
    const normTarget = normalizeFsPath(resolved);
    this.permissionGuard?.assertWorkspaceGroupNotIsolated?.('pc-ide', resolved, 'workspace.renameFolder');
    this.#assertMutableWorkspaceDir(resolved, protectedRoots, '重命名');

    const nextPath = path.join(path.dirname(resolved), cleanName);
    const normNext = normalizeFsPath(nextPath);
    if (normNext === normTarget) {
      return {
        renamed: false,
        oldPath: resolved,
        newPath: resolved,
        updatedSessionIds: [],
        activeRootDir: this.workspace.getRoot()
      };
    }

    if (!fs.existsSync(resolved)) {
      throw new Error(`原文件夹不存在：${resolved}`);
    }
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`目标路径不是文件夹：${resolved}`);
    }
    if (fs.existsSync(nextPath)) {
      throw new Error(`同名文件夹已存在：${nextPath}`);
    }

    fs.renameSync(resolved, nextPath);

    const remapPath = (targetPath) => {
      const norm = normalizeFsPath(targetPath);
      if (norm === normTarget) return nextPath;
      if (norm.startsWith(`${normTarget}${path.sep}`)) {
        const rel = path.relative(resolved, path.resolve(targetPath));
        return path.join(nextPath, rel);
      }
      return null;
    };

    const curMapped = remapPath(this.workspace.getRoot());
    if (curMapped) {
      this.workspace.setRoot(curMapped, { createIfMissing: false });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: this.workspace.getRoot(), action: 'root_changed' });
    }

    const updatedSessionIds = [];
    for (const s of this.db.listSessions()) {
      const nextSessionWs = remapPath(s.workspacePath);
      if (nextSessionWs) {
        const updated = this.db.updateSession(s.id, { workspacePath: nextSessionWs });
        updatedSessionIds.push(s.id);
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
      }
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      action: 'workspace.renameFolder',
      severity: 'info',
      detail: { oldPath: resolved, newPath: nextPath, updatedSessionIds }
    });

    return {
      renamed: true,
      oldPath: resolved,
      newPath: nextPath,
      updatedSessionIds,
      activeRootDir: this.workspace.getRoot()
    };
  }

  #moveDirectoryCrossDrive(srcDir, destDir) {
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    try {
      fs.renameSync(srcDir, destDir);
      return { movedOnDisk: true, copiedFallback: false, moveNote: '' };
    } catch (err) {
      if (!err || !['EXDEV', 'EPERM', 'EBUSY'].includes(err.code)) {
        throw err;
      }
      fs.cpSync(srcDir, destDir, { recursive: true, force: false, errorOnExist: true });
      if (!fs.existsSync(destDir)) {
        throw new Error(`跨盘复制到目标目录失败: ${destDir}`);
      }
      try {
        fs.rmSync(srcDir, { recursive: true, force: true });
        return { movedOnDisk: true, copiedFallback: false, moveNote: '' };
      } catch {
        return {
          movedOnDisk: true,
          copiedFallback: true,
          moveNote: '已跨盘复制到收纳目录，原目录因文件占用保留'
        };
      }
    }
  }

  stowCompletedWorkspaceGroup({
    workspacePath,
    archiveRoot,
    fallbackRootDir = null,
    protectedRoots = []
  }) {
    if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
      throw new Error('workspacePath is required');
    }
    if (!archiveRoot || typeof archiveRoot !== 'string' || !archiveRoot.trim()) {
      throw new Error('archiveRoot is required');
    }

    const resolvedSrc = path.resolve(workspacePath.trim());
    const resolvedArchive = path.resolve(archiveRoot.trim());
    const normSrc = normalizeFsPath(resolvedSrc);
    const normArchive = normalizeFsPath(resolvedArchive);
    this.permissionGuard?.assertWorkspaceGroupNotIsolated?.('pc-ide', resolvedSrc, 'workspace.stowCompletedFolder');

    this.#assertMutableWorkspaceDir(resolvedSrc, protectedRoots, '收纳');

    if (normSrc === normArchive || normArchive.startsWith(`${normSrc}${path.sep}`)) {
      throw new Error('不能将当前工作目录收纳到其自身或子目录中，请先更改已完成收纳目录');
    }

    fs.mkdirSync(resolvedArchive, { recursive: true });

    const allSessions = this.db.listSessions();
    const matched = allSessions.filter((s) => normalizeFsPath(s.workspacePath) === normSrc);
    const targetIds = this.#collectDescendantSessionIds(matched.map((s) => s.id));
    const targetSessions = allSessions.filter((s) => targetIds.includes(s.id));

    const baseName = path.basename(resolvedSrc) || 'completed-workspace';
    let destPath = path.join(resolvedArchive, baseName);
    if (normalizeFsPath(destPath) !== normSrc && fs.existsSync(destPath)) {
      let suffix = 2;
      while (fs.existsSync(path.join(resolvedArchive, `${baseName}-${suffix}`))) {
        suffix += 1;
      }
      destPath = path.join(resolvedArchive, `${baseName}-${suffix}`);
    }

    let movedOnDisk = false;
    let moveNote = '';

    if (normalizeFsPath(resolvedSrc) === normalizeFsPath(destPath)) {
      movedOnDisk = false;
      moveNote = '目录已在收纳路径内';
    } else if (fs.existsSync(resolvedSrc) && fs.statSync(resolvedSrc).isDirectory()) {
      const moveRes = this.#moveDirectoryCrossDrive(resolvedSrc, destPath);
      movedOnDisk = moveRes.movedOnDisk;
      moveNote = moveRes.moveNote;
    } else {
      fs.mkdirSync(destPath, { recursive: true });
      const manifestPath = path.join(destPath, '.dsh-session-archive.json');
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            archivedAt: Date.now(),
            originalWorkspacePath: resolvedSrc,
            sessions: targetSessions.map((s) => ({
              id: s.id,
              title: s.title,
              goal: s.goal,
              activePluginId: s.activePluginId,
              createdAt: s.createdAt
            }))
          },
          null,
          2
        ),
        'utf8'
      );
      movedOnDisk = false;
      moveNote = '原磁盘目录已不存在，已在收纳路径生成归档记录';
    }

    const now = Date.now();
    const folderName = path.basename(destPath) || baseName;
    const updatedSessionIds = [];
    for (const s of targetSessions) {
      const prevCtx = this.#cloneJson(s.sharedContext, {});
      prevCtx.completedArchive = {
        stowed: true,
        stowedAt: now,
        archiveRoot: resolvedArchive,
        originalWorkspacePath: resolvedSrc,
        stowedPath: destPath,
        folderName,
        movedOnDisk,
        moveNote
      };
      const updated = this.db.updateSession(s.id, {
        workspacePath: destPath,
        status: 'completed_stowed',
        sharedContext: prevCtx
      });
      updatedSessionIds.push(s.id);
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    }

    const curRoot = normalizeFsPath(this.workspace.getRoot());
    if (curRoot === normSrc || curRoot.startsWith(`${normSrc}${path.sep}`)) {
      const remainingSession = allSessions.find(
        (s) =>
          !targetIds.includes(s.id) &&
          s.status !== 'completed_stowed' &&
          !s.sharedContext?.completedArchive?.stowed &&
          s.workspacePath &&
          fs.existsSync(s.workspacePath)
      );
      const nextFallback = remainingSession?.workspacePath || fallbackRootDir || resolvedArchive;
      if (nextFallback) {
        const nextRoot = this.workspace.setRoot(nextFallback, { createIfMissing: true });
        this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: nextRoot, action: 'root_changed' });
      }
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      action: 'workspace.stowCompletedFolder',
      severity: 'info',
      detail: {
        originalWorkspacePath: resolvedSrc,
        stowedPath: destPath,
        archiveRoot: resolvedArchive,
        movedOnDisk,
        moveNote,
        updatedSessionIds
      }
    });

    return {
      stowed: true,
      folderName,
      originalWorkspacePath: resolvedSrc,
      stowedPath: destPath,
      archiveRoot: resolvedArchive,
      movedOnDisk,
      moveNote,
      updatedSessionIds,
      activeRootDir: this.workspace.getRoot()
    };
  }

  restoreCompletedWorkspaceGroup({ workspacePath, moveBack = true, protectedRoots = [] }) {
    if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
      throw new Error('workspacePath is required');
    }
    const resolvedSrc = path.resolve(workspacePath.trim());
    const normSrc = normalizeFsPath(resolvedSrc);
    this.permissionGuard?.assertWorkspaceGroupNotIsolated?.('pc-ide', resolvedSrc, 'workspace.restoreCompletedFolder');

    const allSessions = this.db.listSessions();
    const matched = allSessions.filter(
      (s) =>
        normalizeFsPath(s.workspacePath) === normSrc &&
        (s.status === 'completed_stowed' || Boolean(s.sharedContext?.completedArchive?.stowed))
    );
    const targetIds = this.#collectDescendantSessionIds(matched.map((s) => s.id));
    const targetSessions = allSessions.filter((s) => targetIds.includes(s.id));

    const origPathRaw = matched.find((s) => s.sharedContext?.completedArchive?.originalWorkspacePath)
      ?.sharedContext?.completedArchive?.originalWorkspacePath;
    const origPath = origPathRaw ? path.resolve(origPathRaw) : '';

    let restoredPath = resolvedSrc;
    let movedBack = false;
    let moveNote = '';

    if (
      moveBack &&
      origPath &&
      normalizeFsPath(origPath) !== normSrc &&
      fs.existsSync(resolvedSrc) &&
      fs.statSync(resolvedSrc).isDirectory() &&
      !fs.existsSync(origPath)
    ) {
      this.#assertMutableWorkspaceDir(origPath, protectedRoots, '恢复');
      const moveRes = this.#moveDirectoryCrossDrive(resolvedSrc, origPath);
      restoredPath = origPath;
      movedBack = moveRes.movedOnDisk;
      moveNote = moveRes.moveNote;
    }

    const now = Date.now();
    const updatedSessionIds = [];
    for (const s of targetSessions) {
      const prevCtx = this.#cloneJson(s.sharedContext, {});
      prevCtx.completedArchive = {
        ...(prevCtx.completedArchive || {}),
        stowed: false,
        restoredAt: now
      };
      const updated = this.db.updateSession(s.id, {
        workspacePath: restoredPath,
        status: 'active',
        sharedContext: prevCtx
      });
      updatedSessionIds.push(s.id);
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      action: 'workspace.restoreCompletedFolder',
      severity: 'info',
      detail: {
        stowedPath: resolvedSrc,
        restoredPath,
        movedBack,
        moveNote,
        updatedSessionIds
      }
    });

    return {
      restored: true,
      restoredPath,
      movedBack,
      moveNote,
      updatedSessionIds
    };
  }

  async switchAgent(sessionId, targetPluginId, reason = 'cost-performance-routing') {
    this.#assertSessionMutableOrReadable(sessionId, 'session.switchAgent');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const targetPlugin = this.db.getPlugin(targetPluginId);
    if (!targetPlugin) {
      throw new Error(`Target sub-branch plugin not installed: ${targetPluginId}`);
    }
    if (targetPlugin.status !== 'running') {
      throw new Error(`Target sub-branch plugin ${targetPluginId} is not running (status=${targetPlugin.status})`);
    }

    const fromPlugin = session.activePluginId;
    const { session: updatedSession, pack, logEntry } = this.sharedContextStore.prepareHandoff(
      sessionId,
      targetPluginId,
      reason
    );

    const instance = this.pluginRuntime.getActiveInstance(targetPluginId);
    if (instance?.onHandoffReceive) {
      await instance.onHandoffReceive(pack);
    }

    const handoffMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId,
      taskId: null,
      pluginId: targetPluginId,
      role: 'handoff',
      content: `主控端已切换子分支：${fromPlugin || '无'} ➔ ${targetPlugin.name}（原因：${reason}）。已同步任务目标「${pack.goal}」、${pack.milestones.length} 项进度里程碑与 ${pack.touchedFiles.length} 个变更文件上下文。`,
      metadata: { handoffId: logEntry.id, pack }
    });

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: targetPluginId,
      sessionId,
      action: 'session.switchAgent',
      severity: 'info',
      detail: { fromPlugin, toPlugin: targetPluginId, reason, handoffId: logEntry.id }
    });

    this.emitEvent?.(EVENTS.SESSION_AGENT_SWITCHED, {
      session: updatedSession,
      fromPlugin,
      toPlugin: targetPluginId,
      pack,
      message: handoffMsg
    });

    return { session: updatedSession, pack, message: handoffMsg };
  }

  recommendAgent(prompt = '') {
    const text = String(prompt).toLowerCase();
    if (/(架构|重构|设计|拆解|规划|architect|design|refactor|plan)/.test(text)) {
      return {
        recommendedPluginId: 'codex',
        label: 'Codex 子分支（深度推理架构）',
        reason: '检测到架构拆解/重构类任务，建议先由 Codex 生成方案与里程碑，再切换 DSH 批量实现以优化性价比。'
      };
    }
    if (/(测试|审查|review|test|检查|解释|bug|修复)/.test(text)) {
      return {
        recommendedPluginId: 'zcode',
        label: 'ZCode 子分支（快速审查与测试）',
        reason: '检测到代码审查/单测验证类任务，建议由 ZCode 协同核验并补充用例。'
      };
    }
    return {
      recommendedPluginId: 'dsh',
      label: 'DeepSeek Harness (DSH) 子分支（高性价比主力编码）',
      reason: '检测到实现/编码落地类任务，DSH 具备高性价比与完整工具闭环，适合作为主力执行分支。'
    };
  }

  #resolveRunningPlugin(pluginId) {
    const pluginRecord = this.db.getPlugin(pluginId);
    if (!pluginRecord || pluginRecord.status !== 'running') {
      throw new Error(`Sub-branch plugin ${pluginId} is not running`);
    }
    const instance = this.pluginRuntime.getActiveInstance(pluginId);
    if (!instance) {
      throw new Error(`Sub-branch runtime instance missing for ${pluginId}`);
    }
    return { pluginRecord, instance };
  }

  async #handoffToPlugin(sessionId, targetPluginId, reason = 'orchestration-handoff') {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const { pluginRecord, instance } = this.#resolveRunningPlugin(targetPluginId);
    const fromPlugin = session.activePluginId;

    const { session: updatedSession, pack, logEntry } = this.sharedContextStore.prepareHandoff(
      sessionId,
      targetPluginId,
      reason
    );

    if (instance?.onHandoffReceive) {
      await instance.onHandoffReceive(pack);
    }

    const handoffMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId,
      taskId: null,
      pluginId: targetPluginId,
      role: 'handoff',
      content: `协同交接：${fromPlugin || '无'} ➔ ${pluginRecord.name}（原因：${reason}）。已同步任务目标「${pack.goal}」、${pack.milestones.length} 项进度里程碑与 ${pack.touchedFiles.length} 个变更文件上下文。`,
      metadata: { handoffId: logEntry.id, pack }
    });

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: targetPluginId,
      sessionId,
      action: 'session.switchAgent',
      severity: 'info',
      detail: { fromPlugin, toPlugin: targetPluginId, reason, handoffId: logEntry.id }
    });

    return { session: updatedSession, pack, handoffMsg };
  }

  async dispatchTask(
    sessionId,
    {
      prompt = '',
      attachments = [],
      pluginId = null,
      orchestration = null,
      watchdog = null,
      clientAssistant = null,
      preHandoffMessage = null,
      triggerUserMessage = null,
      compiledAssistantMessage = null,
      preVerifiedAttachments = null,
      preLoadedImages = null,
      executionPolicy = null
    }
  ) {
    this.#assertSessionMutableOrReadable(sessionId, 'task.dispatch');
    if (executionPolicy && this.permissionGuard?.setPolicy) {
      try {
        this.permissionGuard.setPolicy(executionPolicy, sessionId);
      } catch {
        // ignore invalid policy override here; validation happens on explicit policy.set
      }
    }
    const verifiedAttachments = Array.isArray(preVerifiedAttachments)
      ? preVerifiedAttachments
      : normalizeAttachmentsForDispatch(attachments, { attachmentsDir: this.attachmentsDir });
    const visionImages = Array.isArray(preLoadedImages)
      ? preLoadedImages
      : loadVisionImagesFromAttachments(verifiedAttachments);
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt && verifiedAttachments.length === 0) {
      throw new Error('Task prompt cannot be empty');
    }
    const displayPrompt = cleanPrompt || `（发送了 ${verifiedAttachments.length} 个附件）`;
    const modelBasePrompt = cleanPrompt || '请查看并分析附带的图片/文件内容。';
    const attachmentBlock = formatAttachmentsPromptBlock(verifiedAttachments);
    const effectivePrompt = attachmentBlock ? `${modelBasePrompt}\n\n${attachmentBlock}` : modelBasePrompt;
    const lightAttachments = verifiedAttachments.map(
      ({ id, sessionId: sid, name, storedName, mimeType, kind, size, previewUrl, absPath }) => ({
        id,
        sessionId: sid,
        name,
        storedName,
        mimeType,
        kind,
        size,
        previewUrl,
        absPath
      })
    );

    let session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    if (session.workspacePath && session.workspacePath !== this.workspace.getRoot()) {
      const switchedRoot = this.workspace.setRoot(session.workspacePath, { createIfMissing: false });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: switchedRoot, action: 'root_changed' });
    }

    const isInternalTriggerPublish = Boolean(triggerUserMessage);
    let preTurnCheckpoint = null;
    let prevLastUserMsgId = null;
    if (!isInternalTriggerPublish) {
      const priorMsgs = this.db.listAllMessages(session.id);
      const prevLastUser = [...priorMsgs].reverse().find((m) => m.role === 'user') || null;
      prevLastUserMsgId = prevLastUser?.id || null;
      const checkpointRoot = session.workspacePath || this.workspace.getRoot();
      const childIdsBefore = new Set(
        this.#collectDescendantSessionIds([session.id]).filter((id) => id !== session.id)
      );
      preTurnCheckpoint = {
        workspaceRoot: checkpointRoot,
        workspaceCheckpoint: captureWorkspaceCheckpoint(checkpointRoot),
        sharedContextSnapshot: this.#cloneJson(session.sharedContext, {}),
        sessionGoalSnapshot: session.goal,
        activePluginIdSnapshot: session.activePluginId,
        childSessionIdsBefore: childIdsBefore,
        promptText: cleanPrompt,
        displayPrompt,
        attachments: this.#cloneJson(lightAttachments, [])
      };
    }

    const bindTurnCheckpoint = (result) => {
      if (!preTurnCheckpoint || !result) return result;
      const allAfter = this.db.listAllMessages(sessionId);
      const latestAfter = [...allAfter].reverse().find((m) => m.role === 'user') || null;
      const finalUserMsg =
        result.triggerUserMessage ||
        result.userMessage ||
        (latestAfter && latestAfter.id !== prevLastUserMsgId ? latestAfter : null);
      if (finalUserMsg?.id) {
        this.turnCheckpoints.set(sessionId, {
          ...preTurnCheckpoint,
          userMsgId: finalUserMsg.id,
          userMsgSeq: finalUserMsg.seq,
          taskId: result.task?.id || finalUserMsg.taskId || null,
          createdAt: Date.now()
        });
      }
      return result;
    };

    if (!session.sharedContext?.pendingClarification?.active && isResumeInterruptedTaskRequest(cleanPrompt)) {
      const resumable = this.#findResumableInterruptedTargets(session);
      if (resumable?.mode === 'batch_subtasks' && resumable.targets.length > 1) {
        const resumeNote = extractResumeNote(cleanPrompt);
        const resumed = await this.retrySubtaskBatch(
          session.id,
          resumable.targets.map((t) => t.id),
          {
            customNote: resumeNote,
            executionPolicy,
            triggerDisplayPrompt: displayPrompt,
            concurrency: orchestration?.concurrency,
            reviewerPluginId: orchestration?.enabled ? (orchestration.reviewerPluginId ?? undefined) : undefined
          }
        );
        return bindTurnCheckpoint({
          ...resumed,
          resumedFromInterrupted: true,
          orchestration: orchestration?.enabled ? { enabled: true } : undefined
        });
      }
      if (resumable?.target) {
        const resumeNote = extractResumeNote(cleanPrompt);
        const resumed = await this.retrySubtask(resumable.target.id, {
          customNote: resumeNote,
          executionPolicy,
          triggeredFromMainSession: session.id !== resumable.target.id ? session.id : null,
          triggerDisplayPrompt: displayPrompt,
          reviewerPluginId: orchestration?.enabled ? (orchestration.reviewerPluginId ?? undefined) : undefined
        });
        return bindTurnCheckpoint({
          ...resumed,
          resumedFromInterrupted: true,
          orchestration: orchestration?.enabled ? { enabled: true } : undefined
        });
      }
    }

    if (clientAssistant?.enabled) {
      const assistantRes = await this.#dispatchClientAssistantTask(session, effectivePrompt, {
        orchestration,
        watchdog,
        clientAssistant,
        displayPrompt,
        lightAttachments,
        verifiedAttachments,
        visionImages
      });
      return bindTurnCheckpoint(assistantRes);
    }

    if (orchestration?.enabled) {
      const orchRes = await this.#dispatchOrchestratedTask(session, effectivePrompt, orchestration, watchdog, {
        preHandoffMessage,
        triggerUserMessage,
        compiledAssistantMessage,
        displayPrompt,
        lightAttachments,
        verifiedAttachments,
        visionImages
      });
      return bindTurnCheckpoint(orchRes);
    }

    const targetPluginId = pluginId || session.activePluginId || 'dsh';
    const previousPluginId = session.activePluginId;

    if (targetPluginId !== session.activePluginId) {
      const switched = await this.switchAgent(sessionId, targetPluginId, 'auto-switch-on-dispatch');
      session = switched.session;
    }

    const { instance } = this.#resolveRunningPlugin(targetPluginId);
    this.#assertPluginEndpointAllowed(targetPluginId, sessionId);
    session = this.#recordSessionUsedAgent(sessionId, targetPluginId) || session;

    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    const userMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId,
      taskId,
      pluginId: targetPluginId,
      role: 'user',
      content: displayPrompt,
      metadata: lightAttachments.length > 0 ? { attachments: lightAttachments } : {}
    });

    const task = this.db.createTask({
      id: taskId,
      sessionId,
      pluginId: targetPluginId,
      prompt: effectivePrompt,
      status: 'running',
      handoffFromPlugin: previousPluginId !== targetPluginId ? previousPluginId : null,
      progressPct: 5
    });

    const controller = new AbortController();
    this.activeControllers.set(taskId, {
      controller,
      pluginId: targetPluginId,
      pluginIds: new Set([targetPluginId]),
      sessionId
    });

    const startedPayload = {
      sessionId,
      task,
      userMessage: userMsg,
      ...(preHandoffMessage ? { handoffMessage: preHandoffMessage } : {}),
      ...(triggerUserMessage ? { triggerUserMessage } : {}),
      ...(compiledAssistantMessage ? { compiledAssistantMessage } : {})
    };

    const sched = this.#scheduleTaskExecution({
      task,
      session,
      controller,
      watchdog,
      watchdogMeta: {
        prompt: effectivePrompt,
        pluginId: targetPluginId,
        orchestration: null
      },
      startedPayload,
      runFn: () =>
        this.#executeTaskLoop({
          task,
          session,
          instance,
          controller,
          watchdog,
          attachments: verifiedAttachments,
          images: visionImages
        })
    });

    return bindTurnCheckpoint({
      task: sched?.task || task,
      queued: Boolean(sched?.queued),
      userMessage: userMsg,
      session,
      ...(preHandoffMessage ? { handoffMessage: preHandoffMessage } : {}),
      ...(triggerUserMessage ? { triggerUserMessage } : {}),
      ...(compiledAssistantMessage ? { compiledAssistantMessage } : {})
    });
  }

  #resolveLastTurnRollbackTarget(sessionId, messageId = null) {
    if (!sessionId) throw new Error('sessionId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'session.rollback');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const allMessages = this.db.listAllMessages(sessionId);
    let latestIdx = -1;
    for (let i = allMessages.length - 1; i >= 0; i -= 1) {
      if (allMessages[i]?.role === 'user') {
        latestIdx = i;
        break;
      }
    }
    if (latestIdx < 0) {
      throw new Error('当前会话尚无可回退的用户消息');
    }
    const latestUserMsg = allMessages[latestIdx];
    const cleanMsgId = String(messageId || '').trim();
    if (cleanMsgId && cleanMsgId !== latestUserMsg.id) {
      throw new Error('仅支持回退最近一条用户消息');
    }

    const trailingMessages = allMessages.slice(latestIdx);
    const rawCp = this.turnCheckpoints.get(sessionId) || null;
    const cp = rawCp && rawCp.userMsgId === latestUserMsg.id ? rawCp : null;

    const rolledBackTaskIds = new Set();
    if (cp?.taskId) rolledBackTaskIds.add(cp.taskId);
    if (latestUserMsg.taskId) rolledBackTaskIds.add(latestUserMsg.taskId);
    for (const msg of trailingMessages) {
      if (msg?.taskId) rolledBackTaskIds.add(msg.taskId);
      const jumpTid = msg?.metadata?.taskId;
      if (jumpTid) rolledBackTaskIds.add(jumpTid);
    }

    const allDescendantIds = this.#collectDescendantSessionIds([sessionId]).filter((id) => id !== sessionId);
    const spawnedChildIds = allDescendantIds.filter((cid) => {
      if (cp?.childSessionIdsBefore) {
        return !cp.childSessionIdsBefore.has(cid);
      }
      const child = this.db.getSession(cid);
      const hierTaskId = child?.sessionHierarchy?.taskId || child?.sharedContext?.sessionHierarchy?.taskId;
      return Boolean(hierTaskId && rolledBackTaskIds.has(hierTaskId));
    });

    const affectedSessionIds = new Set([sessionId, ...spawnedChildIds]);
    const activeTaskIds = new Set();
    for (const tid of rolledBackTaskIds) {
      const taskRow = this.db.getTask(tid);
      if (taskRow && (taskRow.status === 'running' || taskRow.status === 'queued')) {
        activeTaskIds.add(tid);
      }
    }
    for (const [tid, active] of this.activeControllers.entries()) {
      if (affectedSessionIds.has(active?.sessionId)) {
        activeTaskIds.add(tid);
      }
    }
    for (const item of this.taskQueue) {
      if (affectedSessionIds.has(item?.session?.id)) {
        activeTaskIds.add(item.task.id);
      }
    }

    return {
      session,
      latestUserMsg,
      trailingMessages,
      cp,
      rolledBackTaskIds: [...rolledBackTaskIds],
      spawnedChildIds,
      activeTaskIds: [...activeTaskIds]
    };
  }

  previewRollbackLastTurn(sessionId, messageId = null) {
    const target = this.#resolveLastTurnRollbackTarget(sessionId, messageId);
    const { latestUserMsg, cp, spawnedChildIds, activeTaskIds } = target;
    const fileDiff = cp?.workspaceCheckpoint
      ? diffWorkspaceCheckpoint(cp.workspaceCheckpoint, cp.workspaceRoot)
      : { changes: [], totalCount: 0, restorableCount: 0, unrecoverablePaths: [] };

    const promptText = cp ? String(cp.promptText || '') : String(latestUserMsg.content || '');
    const attachments = cp
      ? (Array.isArray(cp.attachments) ? cp.attachments : [])
      : (Array.isArray(latestUserMsg.metadata?.attachments) ? latestUserMsg.metadata.attachments : []);

    return {
      sessionId,
      messageId: latestUserMsg.id,
      promptText,
      attachments,
      isRunning: activeTaskIds.length > 0,
      runningTaskCount: activeTaskIds.length,
      spawnedChildCount: spawnedChildIds.length,
      hasFileCheckpoint: Boolean(cp?.workspaceCheckpoint),
      changedFiles: fileDiff.changes,
      changedFileCount: fileDiff.totalCount,
      unrecoverablePaths: fileDiff.unrecoverablePaths,
      needsConfirm: fileDiff.totalCount > 0 || spawnedChildIds.length > 0
    };
  }

  async rollbackLastTurn(sessionId, { messageId = null, restoreFiles = true } = {}) {
    const target = this.#resolveLastTurnRollbackTarget(sessionId, messageId);
    const { session, latestUserMsg, cp, rolledBackTaskIds, spawnedChildIds, activeTaskIds } = target;

    const promptText = cp ? String(cp.promptText || '') : String(latestUserMsg.content || '');
    const attachments = cp
      ? this.#cloneJson(cp.attachments, [])
      : this.#cloneJson(latestUserMsg.metadata?.attachments, []);

    for (const tid of activeTaskIds) {
      this.suppressedCancelEvents.add(tid);
      try {
        await this.cancelTask(tid);
      } catch {
        // Ignore already-settled tasks during rollback cleanup
      }
    }

    if (spawnedChildIds.length > 0) {
      for (const cid of [...spawnedChildIds].reverse()) {
        this.turnCheckpoints.delete(cid);
        this.db.deleteSession(cid);
      }
      this.emitEvent?.(EVENTS.SESSION_DELETED, { deletedSessionIds: spawnedChildIds });
    }

    const msgDel = this.db.deleteMessagesFromSeq(sessionId, latestUserMsg.seq);
    this.db.deleteTasksByIds(sessionId, rolledBackTaskIds);

    let updatedSession = session;
    if (cp) {
      updatedSession = this.db.updateSession(sessionId, {
        sharedContext: this.#cloneJson(cp.sharedContextSnapshot, {}),
        goal: cp.sessionGoalSnapshot,
        activePluginId: cp.activePluginIdSnapshot
      });
    } else if (session.sharedContext?.pendingClarification?.active) {
      const nextCtx = this.#cloneJson(session.sharedContext, {});
      delete nextCtx.pendingClarification;
      updatedSession = this.db.updateSession(sessionId, { sharedContext: nextCtx });
    }

    let restoredFiles = [];
    let skippedFiles = [];
    if (restoreFiles !== false && cp?.workspaceCheckpoint) {
      const restored = restoreWorkspaceCheckpoint(cp.workspaceCheckpoint, cp.workspaceRoot);
      restoredFiles = restored.restoredFiles;
      skippedFiles = restored.skippedFiles;
      if (cp.workspaceRoot === this.workspace.getRoot() && this.workspace.modifiedMeta) {
        for (const item of restoredFiles) {
          this.workspace.modifiedMeta.delete(item.path);
        }
      }
      if (restoredFiles.length > 0) {
        this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
          rootDir: cp.workspaceRoot,
          action: 'rollback',
          files: restoredFiles
        });
      }
    }

    this.turnCheckpoints.delete(sessionId);
    updatedSession = this.db.getSession(sessionId) || updatedSession;

    this.emitEvent?.(EVENTS.SESSION_UPDATED, {
      session: updatedSession,
      rollback: true,
      rolledBackMessageId: latestUserMsg.id
    });
    if (cp?.sharedContextSnapshot?.assistantMemory) {
      const { habits, requirements, updatedAt } = this.getAssistantMemory(sessionId);
      this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
        scope: 'session',
        sessionId,
        habits,
        requirements,
        updatedAt
      });
    }

    this.db.addAuditLog({
      nodeId: this.nodeId,
      sessionId,
      action: 'session.rollback_last_turn',
      severity: 'info',
      detail: {
        messageId: latestUserMsg.id,
        deletedMessages: msgDel.deletedCount,
        deletedChildSessions: spawnedChildIds.length,
        cancelledTasks: activeTaskIds.length,
        restoreFiles: restoreFiles !== false,
        restoredFileCount: restoredFiles.length,
        skippedFileCount: skippedFiles.length
      }
    });

    return {
      rolledBack: true,
      sessionId,
      messageId: latestUserMsg.id,
      promptText,
      attachments,
      restoredFiles,
      skippedFiles,
      deletedMessages: msgDel.deletedCount,
      deletedChildSessions: spawnedChildIds
    };
  }

  #resolveQuickChatModelConfig(preferredAgentId = null) {
    const cleanPreferred = String(preferredAgentId || '').trim();
    if (cleanPreferred && cleanPreferred !== 'auto') {
      const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
      const cfg = cfgMgr?.getAgentModelConfig?.(cleanPreferred);
      if (cfg?.thirdPartyBaseUrl && cfg?.model && (cfg.thirdPartyApiKey || isLocalBaseUrl(cfg.thirdPartyBaseUrl))) {
        return { cfg, source: cleanPreferred };
      }
    }
    return this.#resolveClientAssistantModelConfig(null);
  }

  cancelQuickChat(chatId) {
    const key = String(chatId || '').trim();
    if (!key) return { cancelled: false };
    const controller = this.activeQuickChats.get(key);
    if (!controller) return { cancelled: false };
    this.activeQuickChats.delete(key);
    try {
      controller.abort();
    } catch {}
    return { cancelled: true };
  }

  async runQuickChat({
    chatId,
    prompt,
    history = [],
    preferredAgentId = null,
    webSearch = true,
    onDelta = null,
    onStatus = null,
    webSearchImpl = null
  } = {}) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw new Error('请输入聊天内容');
    }
    const id = String(chatId || `qchat-${crypto.randomUUID().slice(0, 8)}`).trim();
    const resolved = this.#resolveQuickChatModelConfig(preferredAgentId);
    if (!resolved) {
      const offlineText =
        '当前尚未配置可用的模型 API，暂无法在线回答。\n\n你可以在右上角「需求助手 → 配置助手专属模型」或左下角「设置 → 模型」中配置任意兼容接口后，再来直接使用 Chat 问答。';
      onDelta?.(offlineText);
      return {
        chatId: id,
        content: offlineText,
        model: 'offline-notice',
        modelSource: 'unconfigured',
        usage: { promptTokens: 0, completionTokens: 0 },
        sources: [],
        webSearched: false
      };
    }

    const { cfg, source } = resolved;
    const spec = cfg.activeModelSpec || null;
    const effort = cfg.effectiveReasoningEffort || cfg.reasoningEffort || 'medium';
    const budget = resolveContextBudget({
      model: cfg.model || '',
      contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
      maxOutputTokens: spec?.maxOutputTokens || null,
      reasoningEffort: effort
    });

    const recentTurns = (Array.isArray(history) ? history : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
      .slice(-12);
    const composedLines = [];
    for (const m of recentTurns) {
      composedLines.push(`${m.role === 'user' ? '用户' : '助手'}：${String(m.content || '').trim()}`);
    }
    composedLines.push(`用户：${cleanPrompt}`);
    const safePrompt = truncateTextToTokenBudget(
      composedLines.join('\n\n'),
      Math.max(512, Math.floor(budget.maxInputTokens * 0.72)),
      { mode: 'head_tail', label: '纯聊天上下文' }
    );

    const controller = new AbortController();
    this.activeQuickChats.set(id, controller);
    try {
      let searchRes = null;
      if (shouldAutoWebSearch(cleanPrompt)) {
        onStatus?.('正在联网检索实时信息...');
        try {
          searchRes = await (webSearchImpl || searchWebForChat)(cleanPrompt, {
            signal: controller.signal
          });
          if (searchRes?.sources?.length > 0) {
            onStatus?.(`已获取 ${searchRes.sources.length} 条实时网页结果，正在整理回答...`);
          }
        } catch (err) {
          if (controller.signal.aborted || err?.name === 'AbortError') throw err;
          searchRes = null;
        }
      }

      const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });
      const baseInstruction =
        `你是一个轻量级纯聊天问答助手（当前本地时间：${nowStr}）。请直接、准确、清晰地回答用户的提问或进行日常交流。严禁尝试调用本地工具、修改工作区文件、派发子 Agent 或生成开发任务单。`;
      const systemPrompt = searchRes?.contextBlock
        ? `${baseInstruction}\n\n${searchRes.contextBlock}\n\n你已开启实时联网检索能力，以上为刚刚实时抓取到的最新网页与榜单数据。请直接基于这些真实数据准确回答，必要时用 Markdown 链接标注来源；切勿声称自己无法联网或仅截至旧知识时间线。`
        : baseInstruction;

      const llmRes = await this.llmInvoker({
        baseUrl: cfg.thirdPartyBaseUrl,
        apiKey: cfg.thirdPartyApiKey || '',
        apiProtocol: cfg.apiProtocol || 'auto',
        model: cfg.model,
        contextWindow: budget.contextWindow,
        maxOutputTokens: budget.outputReserve,
        reasoningEffort: effort,
        systemPrompt,
        prompt: safePrompt,
        proxyUrl: cfg.proxyUrl || '',
        signal: controller.signal,
        onDelta: typeof onDelta === 'function' ? (delta) => onDelta(delta) : null
      });
      this.#recordAssistantUsageCall({
        sessionId: null,
        rootTaskId: null,
        model: cfg.model,
        modelSource: `quick-chat:${source}`,
        usage: llmRes?.usage || null
      });
      const sources = (searchRes?.sources || []).map((s) => ({
        title: s.title,
        url: s.url,
        source: s.source
      }));
      return {
        chatId: id,
        content: llmRes?.content || '',
        model: cfg.model,
        modelSource: source,
        usage: llmRes?.usage || { promptTokens: 0, completionTokens: 0 },
        sources,
        webSearched: sources.length > 0
      };
    } finally {
      this.activeQuickChats.delete(id);
    }
  }

  #resolveClientAssistantModelConfig(session) {
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    if (!cfgMgr?.getAgentModelConfig) return null;
    const wsMode = this.permissionGuard?.getWorkspaceMode?.(session?.id || null) || 'open';
    const restrictLocal = wsMode === 'sandbox' || wsMode === 'local';
    const snapshotIds = Object.keys(cfgMgr?.get?.()?.agentModels || {});
    const candidates = ['assistant', session?.activePluginId, 'dsh', 'codex', 'zcode', ...snapshotIds];
    const seen = new Set();
    for (const pid of candidates) {
      if (!pid || pid === 'auto' || seen.has(pid)) continue;
      seen.add(pid);
      const cfg = cfgMgr.getAgentModelConfig(pid);
      if (!cfg?.thirdPartyBaseUrl || !cfg?.model) continue;
      if (restrictLocal && !isLocalBaseUrl(cfg.thirdPartyBaseUrl)) continue;
      if (!cfg.thirdPartyApiKey && !isLocalBaseUrl(cfg.thirdPartyBaseUrl)) continue;
      return {
        cfg,
        source: pid === 'assistant' ? 'assistant' : `fallback:${pid}`
      };
    }
    return null;
  }

  #detectAssistantPublishIntent(prompt = '') {
    const raw = String(prompt || '').trim();
    if (!raw) return { isPublish: false, targetPluginId: null };
    const lower = raw.toLowerCase();

    if (/(不要发布|先别发|别发布|先不发|不用发布|只生成提示词|只出提示词|先改提示词)/.test(raw)) {
      return { isPublish: false, targetPluginId: null };
    }

    const explicitPublish =
      /(你来发布任务|帮我发布任务|请发布任务|直接发布任务|发布任务|下发任务|派发任务|开始派发|直接派发|帮我发给|请你发给|直接发给|交给.{0,12}(规划|执行|做|开发|处理)|发给.{0,12}(codex|dsh|zcode|规划|agent)|按这个提示词(开始|执行|发布|开发)|按上面提示词(开始|执行|发布|开发)|确认发布|就发这个任务)/i.test(
        raw
      );
    if (!explicitPublish) {
      return { isPublish: false, targetPluginId: null };
    }

    let targetPluginId = null;
    const runningProfiles = this.#listRunningAgentProfiles();
    for (const p of runningProfiles) {
      const pid = String(p.id || '').toLowerCase();
      if (!pid) continue;
      const re = new RegExp(
        `(?:发给|交给|给|由|用|指派给?)\\s*${pid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`,
        'i'
      );
      if (re.test(raw) || lower.includes(`@${pid}`)) {
        targetPluginId = p.id;
        break;
      }
    }
    if (!targetPluginId) {
      if (/codex/i.test(raw)) targetPluginId = 'codex';
      else if (/\bdsh\b|deepseek/i.test(raw)) targetPluginId = 'dsh';
      else if (/zcode|zcodex/i.test(raw)) targetPluginId = 'zcode';
    }
    return { isPublish: true, targetPluginId };
  }

  #extractDevPromptBlock(text = '') {
    const raw = String(text || '');
    let devPrompt = '';
    let displayText = raw;

    const tagMatch = raw.match(/<<<DEV_PROMPT>>>\s*([\s\S]*?)\s*<<<END_DEV_PROMPT>>>/i);
    if (tagMatch?.[1]) {
      devPrompt = tagMatch[1].trim();
      displayText = raw.replace(tagMatch[0], '').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      const fenceMatch = raw.match(/```(?:dev-prompt|dev_prompt|task-prompt)\s*\n([\s\S]*?)```/i);
      if (fenceMatch?.[1]) {
        devPrompt = fenceMatch[1].trim();
        displayText = raw.replace(fenceMatch[0], '').replace(/\n{3,}/g, '\n\n').trim();
      }
    }

    if (devPrompt && !displayText) {
      displayText =
        '已为你整理好结构化《开发提示词任务单》（我不会直接改动工作区代码）。确认无误后可直接回复「你来发布任务」，或点击下方按钮交给规划 Agent 执行。';
    }
    return { devPrompt: devPrompt || null, displayText: displayText || raw };
  }

  #getConfigManager() {
    return this.pluginRuntime?.configManager || this.configManager || null;
  }

  getAssistantMemory(sessionId = null) {
    const cfgMgr = this.#getConfigManager();
    const habits = sanitizeAssistantHabits(cfgMgr?.getAssistantHabits?.() || cfgMgr?.get?.()?.assistantHabits || []);
    if (!sessionId) {
      return { sessionId: null, habits, requirements: [], updatedAt: Date.now() };
    }
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const mem = sanitizeSessionAssistantMemory(session.sharedContext?.assistantMemory || {});
    return {
      sessionId: session.id,
      habits,
      requirements: mem.requirements,
      updatedAt: mem.updatedAt
    };
  }

  upsertAssistantHabit(input = {}) {
    const cfgMgr = this.#getConfigManager();
    const content = String(input?.content || '').trim().slice(0, 300);
    if (!content) {
      throw new Error('习惯内容不能为空');
    }
    const now = Date.now();
    const current = sanitizeAssistantHabits(cfgMgr?.getAssistantHabits?.() || cfgMgr?.get?.()?.assistantHabits || []);
    const targetId = String(input?.id || '').trim();
    let updatedHabit = null;
    if (targetId) {
      const idx = current.findIndex((h) => h.id === targetId);
      if (idx >= 0) {
        current[idx] = {
          ...current[idx],
          ...(input.category !== undefined ? { category: input.category } : {}),
          content,
          ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
          source: 'manual',
          updatedAt: now
        };
        updatedHabit = current[idx];
      }
    }
    if (!updatedHabit) {
      updatedHabit = {
        id: targetId || `hab-${crypto.randomUUID().slice(0, 8)}`,
        category: input?.category || 'other',
        content,
        enabled: input?.enabled !== false,
        source: input?.source === 'auto' ? 'auto' : 'manual',
        createdAt: now,
        updatedAt: now
      };
      current.push(updatedHabit);
    }
    const saved = cfgMgr?.setAssistantHabits ? cfgMgr.setAssistantHabits(current) : sanitizeAssistantHabits(current);
    this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
      scope: 'global',
      habits: saved,
      updatedAt: now
    });
    return {
      habit: saved.find((h) => h.id === updatedHabit.id) || updatedHabit,
      habits: saved
    };
  }

  deleteAssistantHabit(habitId) {
    const cleanId = String(habitId || '').trim();
    if (!cleanId) throw new Error('habitId is required');
    const cfgMgr = this.#getConfigManager();
    const current = sanitizeAssistantHabits(cfgMgr?.getAssistantHabits?.() || cfgMgr?.get?.()?.assistantHabits || []);
    const next = current.filter((h) => h.id !== cleanId);
    const deleted = next.length !== current.length;
    const saved = cfgMgr?.setAssistantHabits ? cfgMgr.setAssistantHabits(next) : next;
    const now = Date.now();
    if (deleted) {
      this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
        scope: 'global',
        habits: saved,
        updatedAt: now
      });
    }
    return { deleted, habits: saved };
  }

  #saveSessionRequirements(sessionId, requirements, updatedAt = Date.now()) {
    const cleanMem = sanitizeSessionAssistantMemory({ requirements, updatedAt });
    this.sharedContextStore.updateContext(sessionId, {
      assistantMemory: cleanMem
    });
    return cleanMem;
  }

  upsertAssistantRequirement(sessionId, input = {}) {
    if (!sessionId) throw new Error('sessionId is required');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const title = String(input?.title || input?.detail || '').trim().slice(0, 80);
    const detail = String(input?.detail || input?.title || '').trim().slice(0, 500);
    if (!title && !detail) {
      throw new Error('需求标题或详情不能为空');
    }
    const now = Date.now();
    const currentMem = sanitizeSessionAssistantMemory(session.sharedContext?.assistantMemory || {});
    const list = [...currentMem.requirements];
    const targetId = String(input?.id || '').trim();
    let updatedReq = null;
    if (targetId) {
      const idx = list.findIndex((r) => r.id === targetId);
      if (idx >= 0) {
        const nextStatus = input?.status === 'deprecated' ? 'deprecated' : input?.status === 'active' ? 'active' : list[idx].status;
        list[idx] = {
          ...list[idx],
          title: title || list[idx].title,
          detail: detail || list[idx].detail,
          status: nextStatus,
          deprecatedAt: nextStatus === 'deprecated' ? list[idx].deprecatedAt || now : null,
          source: 'manual',
          updatedAt: now
        };
        updatedReq = list[idx];
      }
    }
    if (!updatedReq) {
      updatedReq = {
        id: targetId || `req-${crypto.randomUUID().slice(0, 8)}`,
        title: title || detail.slice(0, 48),
        detail: detail || title,
        status: input?.status === 'deprecated' ? 'deprecated' : 'active',
        source: input?.source === 'auto' ? 'auto' : 'manual',
        createdAt: now,
        updatedAt: now,
        deprecatedAt: input?.status === 'deprecated' ? now : null
      };
      list.unshift(updatedReq);
    }
    const savedMem = this.#saveSessionRequirements(sessionId, list, now);
    const { habits } = this.getAssistantMemory(null);
    this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
      scope: 'session',
      sessionId,
      habits,
      requirements: savedMem.requirements,
      updatedAt: savedMem.updatedAt
    });
    return {
      sessionId,
      requirement: savedMem.requirements.find((r) => r.id === updatedReq.id) || updatedReq,
      requirements: savedMem.requirements,
      habits,
      updatedAt: savedMem.updatedAt
    };
  }

  setAssistantRequirementStatus(sessionId, reqId, status = 'deprecated') {
    if (!sessionId) throw new Error('sessionId is required');
    const cleanReqId = String(reqId || '').trim();
    if (!cleanReqId) throw new Error('reqId is required');
    const cleanStatus = String(status || '').trim().toLowerCase() === 'active' ? 'active' : 'deprecated';
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const now = Date.now();
    const currentMem = sanitizeSessionAssistantMemory(session.sharedContext?.assistantMemory || {});
    let found = null;
    const next = currentMem.requirements.map((r) => {
      if (r.id !== cleanReqId) return r;
      found = {
        ...r,
        status: cleanStatus,
        updatedAt: now,
        deprecatedAt: cleanStatus === 'deprecated' ? now : null
      };
      return found;
    });
    if (!found) {
      throw new Error(`Requirement not found: ${cleanReqId}`);
    }
    const savedMem = this.#saveSessionRequirements(sessionId, next, now);
    const { habits } = this.getAssistantMemory(null);
    this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
      scope: 'session',
      sessionId,
      habits,
      requirements: savedMem.requirements,
      updatedAt: savedMem.updatedAt
    });
    return {
      sessionId,
      requirement: found,
      requirements: savedMem.requirements,
      habits,
      updatedAt: savedMem.updatedAt
    };
  }

  deleteAssistantRequirement(sessionId, reqId) {
    if (!sessionId) throw new Error('sessionId is required');
    const cleanReqId = String(reqId || '').trim();
    if (!cleanReqId) throw new Error('reqId is required');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const now = Date.now();
    const currentMem = sanitizeSessionAssistantMemory(session.sharedContext?.assistantMemory || {});
    const next = currentMem.requirements.filter((r) => r.id !== cleanReqId);
    const deleted = next.length !== currentMem.requirements.length;
    const savedMem = deleted ? this.#saveSessionRequirements(sessionId, next, now) : currentMem;
    const { habits } = this.getAssistantMemory(null);
    if (deleted) {
      this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
        scope: 'session',
        sessionId,
        habits,
        requirements: savedMem.requirements,
        updatedAt: savedMem.updatedAt
      });
    }
    return {
      sessionId,
      deleted,
      requirements: savedMem.requirements,
      habits,
      updatedAt: savedMem.updatedAt
    };
  }

  consolidateAssistantMemory(sessionId = null) {
    const cfgMgr = this.#getConfigManager();
    const curHabits = sanitizeAssistantHabits(cfgMgr?.getAssistantHabits?.() || cfgMgr?.get?.()?.assistantHabits || []);
    let curReqs = [];
    if (sessionId) {
      const session = this.db.getSession(sessionId);
      if (!session) throw new Error(`Session not found: ${sessionId}`);
      curReqs = sanitizeSessionAssistantMemory(session.sharedContext?.assistantMemory || {}).requirements;
    }
    const now = Date.now();
    const consolidated = consolidateAssistantMemory({ habits: curHabits, requirements: curReqs, now });
    const savedHabits = cfgMgr?.setAssistantHabits
      ? cfgMgr.setAssistantHabits(consolidated.habits)
      : consolidated.habits;
    let savedReqs = consolidated.requirements;
    if (sessionId) {
      savedReqs = this.#saveSessionRequirements(sessionId, consolidated.requirements, now).requirements;
    }
    this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
      scope: sessionId ? 'session' : 'global',
      sessionId: sessionId || null,
      habits: savedHabits,
      requirements: savedReqs,
      updatedAt: now
    });
    return {
      sessionId: sessionId || null,
      habits: savedHabits,
      requirements: savedReqs,
      removedHabits: consolidated.removedHabits,
      removedReqs: consolidated.removedReqs,
      updatedAt: now
    };
  }

  #applyAssistantTurnMemory(sessionId, userPrompt, rawContent, { isLocalFallback = false } = {}) {
    const { displayText, ops } = extractMemoryOpsFromReply(rawContent);
    try {
      const cfgMgr = this.#getConfigManager();
      const memState = this.getAssistantMemory(sessionId);
      const fallbackOps = inferFallbackMemoryOps(userPrompt, {
        habits: memState.habits,
        requirements: memState.requirements,
        isLocalFallback,
        existingOps: ops
      });
      const mergedOps = mergeMemoryOps(ops, fallbackOps);
      const now = Date.now();
      const applied = applyMemoryOps({
        habits: memState.habits,
        requirements: memState.requirements,
        ops: mergedOps,
        now
      });
      if (applied.changed) {
        const savedHabits = cfgMgr?.setAssistantHabits
          ? cfgMgr.setAssistantHabits(applied.habits)
          : applied.habits;
        const savedMem = sessionId
          ? this.#saveSessionRequirements(sessionId, applied.requirements, now)
          : { requirements: applied.requirements, updatedAt: now };
        this.emitEvent?.(EVENTS.ASSISTANT_MEMORY_UPDATED, {
          scope: 'turn',
          sessionId: sessionId || null,
          habits: savedHabits,
          requirements: savedMem.requirements,
          updatedAt: savedMem.updatedAt
        });
      }
    } catch {
      // keep assistant reply resilient even if memory persistence fails
    }
    return displayText;
  }

  #recordAssistantUsageCall({ sessionId = null, rootTaskId = null, model = '', modelSource = '', usage = null } = {}) {
    if (!this.db?.startUsageCall || !this.db?.finishUsageCall) return;
    if (!model || modelSource === 'local-fallback') return;
    const hasTokens = usage && (Number.isFinite(usage.promptTokens) || Number.isFinite(usage.completionTokens));
    if (!hasTokens) return;
    const callId = `asst-${crypto.randomUUID()}`;
    try {
      this.db.startUsageCall({
        id: callId,
        rootTaskId,
        sessionId,
        pluginId: 'assistant',
        transport: 'assistant.api',
        model
      });
      this.db.finishUsageCall(callId, {
        status: 'completed',
        terminationReason: 'completed',
        usage,
        model
      });
    } catch {
      // ignore telemetry write errors cleanly
    }
  }

  #buildClientAssistantSystemPrompt({ defaultPlanner = 'codex', compileNow = false, habits = [], requirements = [] } = {}) {
    const memoryBlock = buildAssistantMemoryPromptBlock({ habits, requirements });
    const parts = [];
    if (memoryBlock) {
      parts.push(memoryBlock);
    }
    parts.push(
      '你是本多 Agent 编程 IDE 平台的【客户端需求助手】（专业产品经理 & 开发提示词架构师）。',
      '【核心铁律】你只负责与用户对话梳理需求、澄清边界并编写高质量《开发提示词》；你绝不能动手修改代码、创建文件或执行终端命令，也不得声称自己已经修改了代码或完成了开发。',
      compileNow
        ? '用户已明确要求立即发布任务：请基于完整历史对话（并严格遵守上方【全局助手习惯】、【有效需求清单】及【已废除需求红线】），立即整理并输出最终可直接执行的完整开发提示词，必须严格使用 <<<DEV_PROMPT>>> 和 <<<END_DEV_PROMPT>>> 包裹。'
        : [
            '【工作节奏】',
            '1. 当用户提出宽泛/初步想法（例如“我需要做一个象棋 App”）时，不要一次性抛出一堆问题，而是精炼提出 2～4 个最关键的澄清项（如 UI 视觉风格、目标平台与最低安卓/系统版本、核心玩法/人机AI/联机模式、技术栈偏好），每项附上简洁的推荐默认值；明确告知用户可直接回复选择或说“按推荐来”。此阶段先不要输出 <<<DEV_PROMPT>>>。',
            '2. 当用户回复了关键偏好、说明“按推荐来”、或首轮需求已非常完整时，立刻输出结构化、可直接交给编码/规划 Agent 执行的完整开发提示词，并严格使用 <<<DEV_PROMPT>>> 与 <<<END_DEV_PROMPT>>> 标签包裹（包含：1. 项目目标与平台约束 2. 核心功能清单 3. UI/UX 与交互规范 4. 技术栈与架构建议 5. 验收标准，以及明确的一键直接打开/静默启动交付要求：网页或演示类产物优先交付可直接打开的 `index.html`、`.pptx`、`.pdf`、`.docx` 等成品文件，或者提供标准可启动工程如含 `dev`/`start` 脚本的 `package.json` 或可直接运行的 Python/Node 入口脚本，由平台后台静默启动并直接打开网页或产物，无需用户交互式控制台输入）。',
            `3. 在 <<<END_DEV_PROMPT>>> 之后用一句话提醒用户：我不会直接动手改代码；如需调整请告诉我，确认无误可直接回复「你来发布任务」或点击下方「发布任务」按钮自动交给 ${defaultPlanner} 等规划 Agent 执行。`
          ].join('\n'),
      buildMemoryOpsInstructionBlock()
    );
    return parts.join('\n\n');
  }

  #buildLocalClientAssistantReply(
    prompt,
    priorDialogue = [],
    { defaultPlanner = 'codex', compileNow = false, habits = [], requirements = [] } = {}
  ) {
    const cleanPrompt = String(prompt || '').trim();
    const wantsCompile =
      compileNow ||
      priorDialogue.length >= 2 ||
      /(按推荐|按你推荐|直接生成|生成提示词|出提示词|可以了|就这样|就按这个|generate\s+prompt|sounds\s+good|go\s+with\s+recommended)/i.test(
        cleanPrompt
      );
    const activeReqs = sanitizeSessionAssistantMemory({ requirements }).requirements.filter((r) => r.status === 'active');
    const deprecatedReqs = sanitizeSessionAssistantMemory({ requirements }).requirements.filter(
      (r) => r.status === 'deprecated'
    );
    const useEnglish = hasEnglishLanguageHabit(habits);

    if (useEnglish) {
      if (!wantsCompile) {
        return [
          `Got your idea: "${cleanPrompt.slice(0, 80)}".`,
          'I am your **Client Requirements Assistant** (I only clarify requirements and prepare structured development prompts—I **never modify code directly**). Please confirm the 4 key choices below (recommended defaults attached; reply with numbers or say "use recommended"):',
          '',
          '1. **UI / Visual Style**: `Modern clean layout + high-contrast hierarchy` (Recommended) / Minimal Dark / Classic?',
          '2. **Target Platform & Version**: `Web / Desktop-ready standard` (Recommended) / Mobile Android 10+ / Cross-platform?',
          '3. **Core Feature Scope**: `Full core loop + persistent state + clear error feedback` (Recommended) — any extra modules needed?',
          '4. **Tech Stack Preference**: `Lightweight vanilla / zero-bloat modular structure` (Recommended) / React / Python?',
          '',
          'Feel free to add or adjust any requirement; once confirmed I will generate the full development prompt immediately.'
        ].join('\n');
      }

      const userNotes = [
        ...priorDialogue.filter((m) => m.role === 'user').map((m) => String(m.content || '').trim()),
        cleanPrompt
      ]
        .filter(Boolean)
        .slice(-6);
      const primaryGoal = userNotes[0] || cleanPrompt;
      const reqBullets =
        activeReqs.length > 0
          ? activeReqs.map((r) => `- **${r.title}**: ${r.detail}`).join('\n')
          : '- Implement core business state, persistent storage, and responsive interactive UI flows.';
      const redlineNotes =
        deprecatedReqs.length > 0
          ? `\n- **Excluded / Deprecated (DO NOT implement)**: ${deprecatedReqs.map((r) => r.title).join('; ')}`
          : '';

      return [
        'Prepared the structured development prompt ready for handoff (note: running in local fallback mode without an external LLM key configured).',
        '',
        '<<<DEV_PROMPT>>>',
        `# Development Specification: ${primaryGoal.slice(0, 60)}`,
        '',
        '## 1. Project Goal & Constraints',
        `- Primary Goal: ${primaryGoal}`,
        `- User Preferences & Dialogue Notes: ${userNotes.slice(1).join(' | ') || 'Use recommended clean defaults'}${redlineNotes}`,
        '- Reliability Baseline: Clean modular code, no runtime crashes, verifiable end-to-end.',
        '',
        '## 2. Active Requirements Checklist',
        reqBullets,
        '',
        '## 3. UI/UX & Delivery Standards',
        '- Clear visual hierarchy, responsive layout, immediate feedback on actions.',
        '- One-click runnable delivery (`index.html`, standard `package.json` `dev`/`start`, or non-interactive entry script).',
        '',
        '## 4. Acceptance Criteria',
        '- All active requirements work end-to-end and pass automated checks.',
        '- Provide touched file list, run instructions, and verification output.',
        '<<<END_DEV_PROMPT>>>',
        '',
        `The development prompt is ready (I will not touch code directly). Reply with adjustments or click **Publish Task** to hand off to **${defaultPlanner}**.`
      ].join('\n');
    }

    if (!wantsCompile) {
      return [
        `收到你的想法：「${cleanPrompt.slice(0, 80)}」。`,
        '我是本平台的**客户端需求助手**（只负责帮你梳理需求和编写开发提示词，**不会直接动手改代码**）。为了给后续规划/开发 Agent 生成高质量提示词，请确认以下 4 个关键点（每项已附默认推荐，你可以直接回复序号或说“按推荐来”）：',
        '',
        '1. **UI 视觉风格**：`现代简洁界面 + 清晰信息层级`（推荐） / 极简暗黑 / 传统拟物？',
        '2. **目标平台与系统版本**：`桌面 / Web 跨端通用`（推荐） / Android 10+ / 跨平台 Flutter？',
        '3. **核心功能范围**：`核心业务闭环 + 持久化存储 + 直观状态反馈`（推荐），是否需要额外模块？',
        '4. **技术栈偏好**：`轻量模块化实现（低依赖）`（推荐） / React / Kotlin / Flutter？',
        '',
        '你可以补充或修改上述任意细节；确认后我会立刻为你生成完整的《开发提示词任务单》。'
      ].join('\n');
    }

    const userNotes = [
      ...priorDialogue.filter((m) => m.role === 'user').map((m) => String(m.content || '').trim()),
      cleanPrompt
    ]
      .filter(Boolean)
      .slice(-6);
    const primaryGoal = userNotes[0] || cleanPrompt;
    const extraDetails =
      userNotes.slice(1).join('；') || '采用默认推荐配置（现代简洁 UI、核心功能闭环）';
    const activeReqLines =
      activeReqs.length > 0
        ? activeReqs.map((r) => `- **${r.title}**：${r.detail}`).join('\n')
        : '- 完成核心业务规则与状态机建模，保证逻辑准确、边界条件完整。\n- 提供直观的主界面、核心交互流程、状态反馈与常用辅助操作。';
    const deprecatedLine =
      deprecatedReqs.length > 0
        ? `\n- **已废除需求红线（严禁实现）**：${deprecatedReqs.map((r) => r.title).join('、')}`
        : '';

    return [
      '已根据你的需求整理好可直接交付执行的开发提示词（注：当前未配置外部 LLM API，已由本地模板整理；你可在「需求助手 → 配置助手专属模型」中接入专属大模型获得更深度追问）。',
      '',
      '<<<DEV_PROMPT>>>',
      `# 开发任务书：${primaryGoal.slice(0, 60)}`,
      '',
      '## 1. 项目目标与平台约束',
      `- 核心需求：${primaryGoal}`,
      `- 补充约束与偏好：${extraDetails}${deprecatedLine}`,
      '- 兼容性与质量底线：代码结构清晰、无明显运行时崩溃、核心流程可直接编译/运行验证。',
      '',
      '## 2. 核心功能清单',
      activeReqLines,
      '- 做好本地持久化与必要异常处理，确保重启后关键状态不丢失。',
      '',
      '## 3. UI/UX 与交互规范',
      '- 界面层次清晰、配色协调、操作响应流畅，适配常见屏幕尺寸与分辨率。',
      '- 交互按钮与状态提示一目了然，关键操作具备即时视觉反馈。',
      '',
      '## 4. 技术栈与实现要求',
      '- 遵循模块化目录结构，将界面层、核心逻辑层与数据层解耦。',
      '- 严守最小必要改动原则，不引入无关重型依赖。',
      '',
      '## 5. 验收标准',
      '- 核心功能可端到端跑通并通过自动化测试或自检脚本验证。',
      '- **一键直达交付**：纯前端网页或文档/演示产物优先直接生成可打开的 `index.html`、`.pptx`、`.pdf`、`.docx`；若为全栈/框架/服务项目，需确保 `package.json` 的 `dev`/`start` 脚本或 Python/Node 入口可非交互后台直接启动（无需人工控制台输入），由平台点击后直接打开网页。',
      '- 输出清晰的改动文件清单、运行说明与验证结果。',
      '<<<END_DEV_PROMPT>>>',
      '',
      `以上开发提示词已整理完毕（我不会直接改动代码）。如需微调请直接告诉我；确认无误后回复「你来发布任务」或点击下方按钮，我将自动发给 **${defaultPlanner}** 规划执行。`
    ].join('\n');
  }

  async #runClientAssistantCompletion({
    session,
    prompt,
    images = [],
    currentTaskId = null,
    defaultPlanner = 'codex',
    compileNow = false,
    controller = null,
    onDelta = null,
    onReasoning = null
  }) {
    const resolved = this.#resolveClientAssistantModelConfig(session);
    const allMessages = this.db.listAllMessages(session.id);
    const priorDialogue = allMessages.filter((m) => {
      if (!m || !String(m.content || '').trim()) return false;
      if (currentTaskId && m.taskId === currentTaskId) return false;
      return m.role === 'user' || m.role === 'assistant';
    });

    const memSnapshot = this.getAssistantMemory(session.id);
    const preOps = inferFallbackMemoryOps(prompt, {
      habits: memSnapshot.habits,
      requirements: memSnapshot.requirements,
      isLocalFallback: !resolved
    });
    const effectiveMem = applyMemoryOps({
      habits: memSnapshot.habits,
      requirements: memSnapshot.requirements,
      ops: preOps
    });

    if (!resolved) {
      const localReply = this.#buildLocalClientAssistantReply(prompt, priorDialogue, {
        defaultPlanner,
        compileNow,
        habits: effectiveMem.habits,
        requirements: effectiveMem.requirements
      });
      onDelta?.(localReply);
      return {
        content: localReply,
        model: 'local-assistant-template',
        modelSource: 'local-fallback',
        usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 }
      };
    }

    const { cfg, source } = resolved;
    const spec = cfg.activeModelSpec || null;
    const effort = cfg.effectiveReasoningEffort || cfg.reasoningEffort || 'medium';
    const budget = resolveContextBudget({
      model: cfg.model || '',
      contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
      maxOutputTokens: spec?.maxOutputTokens || null,
      reasoningEffort: effort
    });
    const ctxPrepared = await this.#prepareModelContext({
      session,
      rawPrompt: prompt,
      currentTaskId,
      targetBudget: budget,
      targetPluginId: 'assistant',
      taskId: currentTaskId,
      controller
    });
    const safePrompt = truncateTextToTokenBudget(
      ctxPrepared.prompt,
      Math.max(512, Math.floor(budget.maxInputTokens * 0.72)),
      { mode: 'head_tail', label: '客户端助手对话上下文' }
    );
    const systemPrompt = this.#buildClientAssistantSystemPrompt({
      defaultPlanner,
      compileNow,
      habits: effectiveMem.habits,
      requirements: effectiveMem.requirements
    });

    const memStreamFilter = onDelta ? createMemoryOpsStreamFilter(onDelta) : null;
    const llmRes = await this.llmInvoker({
      baseUrl: cfg.thirdPartyBaseUrl,
      apiKey: cfg.thirdPartyApiKey || '',
      apiProtocol: cfg.apiProtocol || 'auto',
      model: cfg.model,
      contextWindow: budget.contextWindow,
      maxOutputTokens: budget.outputReserve,
      reasoningEffort: effort,
      systemPrompt,
      prompt: safePrompt,
      images,
      proxyUrl: cfg.proxyUrl || '',
      signal: controller?.signal || null,
      onDelta: memStreamFilter ? (delta) => memStreamFilter.push(delta) : null,
      onReasoning
    });
    memStreamFilter?.flush();

    return {
      content: llmRes?.content || '',
      model: cfg.model,
      modelSource: source,
      usage: llmRes?.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
    };
  }

  /**
   * Builds a deterministic Chinese failure report when external LLM summary is unavailable or fails.
   */
  #buildLocalReviewFailureReport({
    reviewerPluginId = '',
    workerPluginId = '',
    subjectTitle = '',
    failureKind = 'failed',
    errorMessage = '',
    reviewContent = '',
    touchedFiles = []
  } = {}) {
    const isNeedsFix = failureKind === 'needs_fix';
    const title = isNeedsFix
      ? `### 验收未通过问题报告（${subjectTitle || '当前验收任务'}）`
      : `### 验收失败问题报告（${subjectTitle || '当前验收任务'}）`;

    const cleanErr = String(errorMessage || '').trim();
    const cleanReview = String(reviewContent || '').trim();
    const fileList = Array.isArray(touchedFiles) ? touchedFiles.filter(Boolean) : [];

    let diagnosis = '';
    if (!isNeedsFix && cleanErr) {
      if (/工具调用达到\s*\d+\s*轮上限|tool.*limit|max.*round/i.test(cleanErr)) {
        diagnosis = '诊断分析：验收 Agent 在输出最终结论前耗尽了单次工具调用轮次上限，通常是因为检索或比对文件过多、或工具调用陷入循环。';
      } else if (/timeout|超时|ETIMEDOUT|ECONN|network|fetch failed|502|503|504/i.test(cleanErr)) {
        diagnosis = '诊断分析：模型服务响应超时或网络连接异常，导致验收流程被中断。';
      } else if (/401|403|429|quota|rate limit|api key|未配置/i.test(cleanErr)) {
        diagnosis = '诊断分析：模型 API 鉴权、配额或并发限流受限，未能完成验收请求。';
      } else {
        diagnosis = `诊断分析：验收流程因运行异常中止，未能得出最终通过结论。`;
      }
    } else if (isNeedsFix) {
      diagnosis = '诊断分析：验收 Agent 已完成检查，判定存在需修复的问题，未通过本次交付验收。';
    }

    const part1Lines = [
      '#### 1. 失败现象与核心原因',
      `- 验收 Agent：\`${reviewerPluginId || 'unknown'}\`${workerPluginId ? ` ｜ 执行 Agent：\`${workerPluginId}\`` : ''} ｜ 状态：${isNeedsFix ? '需修复 (needs_fix)' : '执行异常 (failed)'}`,
      cleanErr ? `- 失败信息：\`${cleanErr}\`` : '',
      diagnosis ? `- ${diagnosis}` : '',
      cleanReview
        ? `- 验收输出摘录：\n\n> ${cleanReview.slice(0, 650).replace(/\r?\n+/g, '\n> ')}${cleanReview.length > 650 ? '\n> ...' : ''}`
        : ''
    ].filter(Boolean);

    const part2Lines = [
      '#### 2. 影响范围',
      fileList.length > 0
        ? fileList
            .slice(0, 10)
            .map((p) => `- \`${p}\``)
            .join('\n')
        : '- 未记录到明确变更文件列表，建议查看右侧文件变更面板核对工作区产物。'
    ];

    const part3Lines = ['#### 3. 建议下一步处理'];
    if (isNeedsFix) {
      part3Lines.push(
        '- 根据上述验收指出项排查并修复对应文件或边界条件。',
        '- 修复完成后点击 `↻ 重试恢复此子任务` 或重新发起验收。'
      );
    } else if (/工具调用达到\s*\d+\s*轮上限|tool.*limit|max.*round/i.test(cleanErr)) {
      part3Lines.push(
        '- 点击 `↻ 重试恢复此子任务` 重新执行验收，或在发起验收时缩小检查范围与指定重点文件。',
        '- 也可切换其他支持更深度思考或不同策略的验收 Agent 进行复验。'
      );
    } else {
      part3Lines.push(
        '- 检查验收 Agent 的模型连接、API 密钥/配额及本地网络状态。',
        '- 确认无误后点击 `↻ 重试恢复此子任务`，或切换其他可用验收 Agent 完成复验。'
      );
    }

    return [title, part1Lines.join('\n'), part2Lines.join('\n'), part3Lines.join('\n')].join('\n\n');
  }

  /**
   * Generates and posts a Client Requirement Assistant diagnostic report into review/main sessions.
   * Never throws so failure cleanup and controller teardown remain unaffected.
   */
  async #emitAssistantReviewFailureReport({
    targetSessions = [],
    taskId = null,
    reviewerPluginId = '',
    workerPluginId = '',
    subjectTitle = '',
    failureKind = 'failed',
    errorMessage = '',
    reviewContent = '',
    touchedFiles = [],
    jumpSession = null
  } = {}) {
    try {
      const seenIds = new Set();
      const validSessions = [];
      for (const s of targetSessions || []) {
        if (!s?.id || seenIds.has(s.id)) continue;
        const fresh = this.db.getSession(s.id);
        if (!fresh) continue;
        seenIds.add(fresh.id);
        validSessions.push(fresh);
      }
      if (validSessions.length === 0) return [];

      const seenPaths = new Set();
      const normFiles = [];
      for (const item of touchedFiles || []) {
        const p = typeof item === 'string' ? item : item?.path;
        const clean = String(p || '').trim();
        if (!clean || seenPaths.has(clean)) continue;
        seenPaths.add(clean);
        normFiles.push(clean);
        if (normFiles.length >= 12) break;
      }

      const primarySession = validSessions[0];
      let reportContent = '';
      let reportModel = 'local-assistant-diagnostic';
      let reportUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };

      const resolved = this.#resolveClientAssistantModelConfig(primarySession);
      if (resolved && typeof this.llmInvoker === 'function') {
        const { cfg } = resolved;
        const reportCtrl = new AbortController();
        const timeoutHandle = setTimeout(() => reportCtrl.abort(), 20_000);
        try {
          const spec = cfg.activeModelSpec || null;
          const effort = 'off';
          const budget = resolveContextBudget({
            model: cfg.model || '',
            contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
            maxOutputTokens: spec?.maxOutputTokens || null,
            reasoningEffort: effort
          });
          const sysPrompt = [
            '你是本多 Agent 编程 IDE 平台的【客户端需求助手】。',
            '当前独立验收/复验阶段未能通过，请向用户客观、清晰地报告本次验收失败问题。',
            '严格使用以下三段式中文 Markdown 输出：',
            '### 1. 失败现象与核心原因',
            '### 2. 影响范围与待确认问题',
            '### 3. 建议下一步处理',
            '约束：严格依据给定事实与错误信息分析，禁止编造未提及的文件路径、代码内容或测试结果。'
          ].join('\n');
          const clippedReview = String(reviewContent || '').trim().slice(0, 1800);
          const userPrompt = [
            `验收对象：${subjectTitle || primarySession.title || '当前任务'}`,
            `验收 Agent：${reviewerPluginId || '未知'}`,
            workerPluginId ? `执行 Agent：${workerPluginId}` : '',
            `失败类型：${failureKind === 'needs_fix' ? '验收需修复 (needs_fix)' : '验收执行异常 (failed)'}`,
            errorMessage ? `错误信息：${errorMessage}` : '',
            clippedReview ? `验收输出内容：\n${clippedReview}` : '',
            normFiles.length > 0 ? `涉及变更文件：\n${normFiles.map((p) => `- ${p}`).join('\n')}` : '涉及变更文件：（无记录）'
          ]
            .filter(Boolean)
            .join('\n\n');

          const llmRes = await this.llmInvoker({
            baseUrl: cfg.thirdPartyBaseUrl,
            apiKey: cfg.thirdPartyApiKey || '',
            apiProtocol: cfg.apiProtocol || 'auto',
            model: cfg.model,
            contextWindow: budget.contextWindow,
            maxOutputTokens: Math.min(budget.outputReserve || 2400, 2400),
            reasoningEffort: effort,
            systemPrompt: sysPrompt,
            prompt: userPrompt,
            images: [],
            proxyUrl: cfg.proxyUrl || '',
            signal: reportCtrl.signal
          });
          const llmText = String(llmRes?.content || '').trim();
          const meaningfulChars = llmText.replace(/[#\s*\-`>]/g, '').length;
          if (llmText.length >= 60 && !/^#{1,6}\s*$/.test(llmText) && meaningfulChars >= 30) {
            reportContent = llmText;
            reportModel = cfg.model || reportModel;
            reportUsage = llmRes?.usage || reportUsage;
          }
        } catch {
          // Fall back to structured deterministic report below
        } finally {
          clearTimeout(timeoutHandle);
        }
      }

      if (!reportContent) {
        reportContent = this.#buildLocalReviewFailureReport({
          reviewerPluginId,
          workerPluginId,
          subjectTitle: subjectTitle || primarySession.title || '',
          failureKind,
          errorMessage,
          reviewContent,
          touchedFiles: normFiles
        });
      }

      const stageLabel =
        failureKind === 'needs_fix'
          ? '✨ 需求助手 · 验收未通过报告'
          : '✨ 需求助手 · 验收失败报告';
      const inserted = [];
      for (const sess of validSessions) {
        try {
          const msg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: sess.id,
            taskId,
            pluginId: 'assistant',
            role: 'assistant',
            content: reportContent,
            metadata: {
              clientAssistant: true,
              clientAssistantReport: 'review_failure',
              orchestrationStage: 'assistant_review_report',
              orchestrationStageLabel: stageLabel,
              reviewVerdict: failureKind,
              reviewerPluginId: reviewerPluginId || null,
              failed: true,
              model: reportModel,
              usage: reportUsage,
              ...(jumpSession && jumpSession.id !== sess.id
                ? {
                    jumpSessionId: jumpSession.id,
                    jumpSessionRole: jumpSession.sessionRole || 'review',
                    jumpSessionTitle: jumpSession.title
                  }
                : {})
            }
          });
          const latestSess = this.db.getSession(sess.id) || sess;
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: sess.id,
            taskId,
            stageRole: 'assistant_review_report',
            pluginId: 'assistant',
            message: msg,
            session: latestSess
          });
          inserted.push(msg);
        } catch {
          // Keep emitting to remaining target sessions
        }
      }
      return inserted;
    } catch {
      return [];
    }
  }

  async #dispatchClientAssistantTask(
    session,
    prompt,
    {
      orchestration = null,
      watchdog = null,
      clientAssistant = {},
      displayPrompt = null,
      lightAttachments = [],
      verifiedAttachments = [],
      visionImages = []
    } = {}
  ) {
    const shownPrompt = displayPrompt || prompt;
    const defaultPlanner =
      (clientAssistant?.plannerPluginId && clientAssistant.plannerPluginId !== 'auto'
        ? String(clientAssistant.plannerPluginId).trim()
        : null) ||
      (orchestration?.enabled && orchestration.masterPluginId && orchestration.masterPluginId !== 'auto'
        ? String(orchestration.masterPluginId).trim()
        : null) ||
      'codex';

    const publishIntent = this.#detectAssistantPublishIntent(shownPrompt);
    if (publishIntent.isPublish) {
      const targetPlanner = publishIntent.targetPluginId || defaultPlanner;
      const allMsgs = this.db.listAllMessages(session.id);
      const latestWithPrompt = [...allMsgs].reverse().find((m) => m.role === 'assistant' && m.metadata?.devPrompt);
      let devPromptToSend = latestWithPrompt?.metadata?.devPrompt || '';
      let compiledAiMsg = null;

      const triggerUserMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        taskId: null,
        pluginId: 'assistant',
        role: 'user',
        content: shownPrompt,
        metadata: {
          clientAssistant: true,
          publishTrigger: true,
          ...(lightAttachments.length > 0 ? { attachments: lightAttachments } : {})
        }
      });

      if (!devPromptToSend) {
        const compiled = await this.#runClientAssistantCompletion({
          session,
          prompt,
          images: visionImages,
          defaultPlanner: targetPlanner,
          compileNow: true
        });
        const cleanCompiled = this.#applyAssistantTurnMemory(session.id, prompt, compiled.content, {
          isLocalFallback: compiled.modelSource === 'local-fallback'
        });
        const parsed = this.#extractDevPromptBlock(cleanCompiled);
        this.#recordAssistantUsageCall({
          sessionId: session.id,
          rootTaskId: null,
          model: compiled.model,
          modelSource: compiled.modelSource,
          usage: compiled.usage
        });
        devPromptToSend = parsed.devPrompt || String(cleanCompiled || prompt).trim();
        compiledAiMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: session.id,
          taskId: null,
          pluginId: 'assistant',
          role: 'assistant',
          content: parsed.displayText || '已自动汇总对话需求并生成开发提示词，正在派发给规划 Agent。',
          metadata: {
            clientAssistant: true,
            model: compiled.model,
            modelSource: compiled.modelSource,
            devPrompt: devPromptToSend,
            suggestedPlannerId: targetPlanner,
            autoCompiledForPublish: true
          }
        });
      }

      const publishHandoffMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        taskId: null,
        pluginId: targetPlanner,
        role: 'handoff',
        content: `客户端需求助手已将《开发提示词》自动发布给 ${targetPlanner} 规划执行`,
        metadata: { fromAssistant: true, targetPluginId: targetPlanner }
      });

      const effectiveOrch = orchestration?.enabled
        ? {
            ...orchestration,
            masterPluginId: publishIntent.targetPluginId || orchestration.masterPluginId || targetPlanner
          }
        : null;

      const dispatched = await this.dispatchTask(session.id, {
        prompt: devPromptToSend,
        pluginId: targetPlanner,
        orchestration: effectiveOrch,
        watchdog,
        clientAssistant: { enabled: false },
        preHandoffMessage: publishHandoffMsg,
        triggerUserMessage: triggerUserMsg,
        compiledAssistantMessage: compiledAiMsg,
        preVerifiedAttachments: verifiedAttachments.length > 0 ? verifiedAttachments : null,
        preLoadedImages: visionImages.length > 0 ? visionImages : null
      });
      return {
        ...dispatched,
        autoPublished: true,
        targetPluginId: targetPlanner,
        triggerUserMessage: triggerUserMsg,
        handoffMessage: dispatched.handoffMessage || publishHandoffMsg,
        compiledAssistantMessage: compiledAiMsg
      };
    }

    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    const userMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: session.id,
      taskId,
      pluginId: 'assistant',
      role: 'user',
      content: shownPrompt,
      metadata: {
        clientAssistant: true,
        ...(lightAttachments.length > 0 ? { attachments: lightAttachments } : {})
      }
    });

    const task = this.db.createTask({
      id: taskId,
      sessionId: session.id,
      pluginId: 'assistant',
      prompt,
      status: 'running',
      handoffFromPlugin: null,
      progressPct: 10
    });

    const controller = new AbortController();
    this.activeControllers.set(taskId, {
      controller,
      pluginId: 'assistant',
      pluginIds: new Set(['assistant']),
      sessionId: session.id
    });

    const sched = this.#scheduleTaskExecution({
      task,
      session,
      controller,
      watchdog: null,
      watchdogMeta: null,
      startedPayload: {
        sessionId: session.id,
        task,
        userMessage: userMsg,
        clientAssistant: true
      },
      runFn: () =>
        this.#executeClientAssistantLoop({
          task,
          session,
          prompt,
          images: visionImages,
          defaultPlanner,
          controller
        })
    });

    return { task: sched?.task || task, queued: Boolean(sched?.queued), userMessage: userMsg, session, clientAssistant: true };
  }

  async #executeClientAssistantLoop({ task, session, prompt, images = [], defaultPlanner, controller }) {
    const startMs = Date.now();
    let streamedText = '';
    let reasoningBuffer = '';
    try {
      this.emitEvent?.(EVENTS.TASK_PROGRESS, {
        sessionId: session.id,
        taskId: task.id,
        pluginId: 'assistant',
        progressPct: 25,
        stageLabel: '客户端需求助手正在梳理需求（仅对话，不动手改代码）...'
      });

      const res = await this.#runClientAssistantCompletion({
        session,
        prompt,
        images,
        currentTaskId: task.id,
        defaultPlanner,
        compileNow: false,
        controller,
        onReasoning: (reasoningText) => {
          if (!reasoningText) return;
          if (reasoningBuffer.length < 12000) {
            reasoningBuffer += String(reasoningText).slice(0, 12000 - reasoningBuffer.length);
          }
          this.emitEvent?.(EVENTS.TASK_REASONING, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: 'assistant',
            delta: String(reasoningText)
          });
        },
        onDelta: (deltaText) => {
          streamedText += deltaText;
          this.emitEvent?.(EVENTS.TASK_DELTA, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: 'assistant',
            delta: deltaText
          });
        }
      });

      if (controller.signal.aborted || !this.db.getSession(session.id)) {
        if (this.db.getSession(session.id)) {
          const cancelled = this.db.updateTask(task.id, {
            status: 'cancelled',
            progressPct: 100,
            latencyMs: Date.now() - startMs,
            resultSummary: '需求助手对话已取消'
          });
          this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: session.id, task: cancelled });
        }
        return;
      }

      const rawContent = res?.content || streamedText || '请补充你的具体需求，我来为你整理开发提示词。';
      const cleanedContent = this.#applyAssistantTurnMemory(session.id, prompt, rawContent, {
        isLocalFallback: res?.modelSource === 'local-fallback'
      });
      const { devPrompt, displayText } = this.#extractDevPromptBlock(cleanedContent);
      const usage = res?.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 };
      const latencyMs = Date.now() - startMs;

      const assistantMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        taskId: task.id,
        pluginId: 'assistant',
        role: 'assistant',
        content: displayText,
        metadata: {
          clientAssistant: true,
          adapterProtocol: 'client-assistant-chat',
          model: res?.model || '',
          modelSource: res?.modelSource || '',
          devPrompt,
          suggestedPlannerId: defaultPlanner,
          usage,
          latencyMs,
          allowManualReview: false,
          ...(reasoningBuffer.trim() ? { reasoningSummary: reasoningBuffer.trim().slice(0, 8000) } : {})
        }
      });

      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: displayText.slice(0, 240),
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        costUsd: usage.costUsd || 0,
        latencyMs
      });

      this.monitorService?.recordLlmCall?.({
        pluginId: 'assistant',
        ok: true,
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        costUsd: usage.costUsd || 0,
        latencyMs
      });
      this.#recordAssistantUsageCall({
        sessionId: session.id,
        rootTaskId: task.id,
        model: res?.model || '',
        modelSource: res?.modelSource || '',
        usage
      });

      const freshSession = this.db.getSession(session.id) || session;
      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: session.id,
        task: completedTask,
        message: assistantMsg,
        session: freshSession,
        clientAssistant: true
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: freshSession });
    } catch (err) {
      this.#handleTaskFailure(task, session, err, controller, startMs);
    } finally {
      this.activeControllers.delete(task.id);
    }
  }

  #assertPluginEndpointAllowed(pluginId, sessionId = null) {
    if (!pluginId || !this.permissionGuard?.assertNetworkEndpointAllowed) return;
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    const agentConfig = cfgMgr?.getAgentModelConfig?.(pluginId) || null;
    if (agentConfig?.thirdPartyBaseUrl) {
      this.permissionGuard.assertNetworkEndpointAllowed(
        pluginId,
        agentConfig.thirdPartyBaseUrl,
        'task.llm',
        sessionId
      );
    }
  }

  #listRunningAgentProfiles() {
    const specialtyById = {
      codex: '架构规划、复杂任务拆解、模块边界设计与高难度推理',
      antigravity: 'Google Antigravity CLI 只读规划（仅作主 Agent，不承担编码执行）',
      dsh: '主力编码落地、批量文件改动、后端/脚本实现与工具闭环',
      zcode: '代码审查、边界单测编写、缺陷排查与质量终验'
    };
    const plugins = this.db.listPlugins();
    const out = [];
    for (const p of plugins) {
      if (p.status !== 'running') continue;
      if (!this.pluginRuntime.getActiveInstance(p.id)) continue;
      const capabilities = Array.isArray(p.capabilities)
        ? p.capabilities
        : Array.isArray(p.manifest?.capabilities)
          ? p.manifest.capabilities
          : [];
      out.push({
        id: p.id,
        name: p.name || p.id,
        specialty: specialtyById[p.id] || p.manifest?.description || '通用编码与协同执行',
        capabilities,
        canWriteWorkspace: capabilities.includes('workspace.write')
      });
    }
    return out;
  }

  #pickRouterModelConfig(session, preferredPluginIds = []) {
    if (!this.configManager?.getAgentModelConfig) return null;
    const wsMode = this.permissionGuard?.getWorkspaceMode?.(session?.id || null) || 'open';
    const restrictLocal = wsMode === 'sandbox' || wsMode === 'local';
    const candidates = [
      session?.activePluginId,
      ...preferredPluginIds,
      'codex',
      'dsh',
      'zcode',
      ...this.#listRunningAgentProfiles().map((p) => p.id)
    ];
    const seen = new Set();
    for (const pid of candidates) {
      if (!pid || pid === 'auto' || seen.has(pid)) continue;
      seen.add(pid);
      if (pid === 'antigravity') continue;
      const cfg = this.configManager.getAgentModelConfig(pid);
      if (cfg?.thirdPartyBaseUrl && cfg?.model) {
        if (restrictLocal && !isLocalBaseUrl(cfg.thirdPartyBaseUrl)) {
          continue;
        }
        return { pluginId: pid, cfg };
      }
    }
    return null;
  }

  #parseAutoRouteJson(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  #heuristicOrchestrationChoice({ prompt, availableIds, workerIds = availableIds, fixedMaster = null, fixedWorkers = null, fixedReviewer = undefined }) {
    const has = (id) => availableIds.includes(id);
    const hasWorker = (id) => workerIds.includes(id);
    const first = availableIds[0];
    const firstWorker = workerIds[0];
    const text = String(prompt || '').toLowerCase();
    const wantsArch = /(架构|重构|设计|拆解|规划|方案|architect|design|refactor|plan)/.test(text);
    const wantsReviewOrTest = /(测试|单测|审查|验收|review|test|audit|bug|排查|修复)/.test(text);
    const wantsImpl = /(实现|开发|新增|编写|创建|页面|接口|脚本|implement|build|create|add|feature)/.test(text);

    let master = fixedMaster && has(fixedMaster) ? fixedMaster : null;
    if (!master) {
      if (wantsArch || wantsImpl) {
        master = has('codex') ? 'codex' : has('dsh') ? 'dsh' : first;
      } else if (wantsReviewOrTest) {
        master = has('codex') ? 'codex' : has('zcode') ? 'zcode' : first;
      } else {
        master = has('codex') ? 'codex' : first;
      }
    }

    let workers =
      Array.isArray(fixedWorkers) && fixedWorkers.some((w) => hasWorker(w))
        ? fixedWorkers.filter((w) => hasWorker(w))
        : null;
    if (!workers || workers.length === 0) {
      if (wantsImpl && wantsReviewOrTest && hasWorker('dsh') && hasWorker('zcode')) {
        workers = ['dsh', 'zcode'];
      } else if (wantsReviewOrTest && !wantsImpl && hasWorker('zcode')) {
        workers = ['zcode'];
      } else if (hasWorker('dsh')) {
        workers = ['dsh'];
      } else if (hasWorker('codex')) {
        workers = ['codex'];
      } else {
        workers = firstWorker ? [firstWorker] : [];
      }
    }

    let reviewer;
    if (fixedReviewer === null) {
      reviewer = null;
    } else if (typeof fixedReviewer === 'string' && fixedReviewer !== 'auto' && has(fixedReviewer)) {
      reviewer = fixedReviewer;
    } else if (wantsReviewOrTest && !workers.includes('zcode') && has('zcode')) {
      reviewer = 'zcode';
    } else if (has('zcode')) {
      reviewer = 'zcode';
    } else {
      reviewer = availableIds.find((id) => !workers.includes(id)) || first;
    }

    const reason =
      workers.length > 1
        ? '任务同时涉及功能实现与质量验证，按编码主力 + 测试审查双子并行搭配，并由架构/验收角色闭环。'
        : wantsReviewOrTest && !wantsImpl
        ? '检测到排查/审查/测试类需求，优先指派专长测试与审查的 Agent 执行。'
        : wantsArch
        ? '检测到规划/重构类需求，采用规划主控 + 高性价比主力实现 + 独立验收协作。'
        : '按通用研发任务匹配规划主控、编码子 Agent 与验收闭环组合。';

    return { masterPluginId: master, workerPluginIds: workers, reviewerPluginId: reviewer, reason };
  }

  async #resolveAutoOrchestration({ session, prompt, masterPluginId, workerPluginIds, reviewerPluginId }) {
    const autoMaster = !masterPluginId || masterPluginId === 'auto';
    const rawWorkers = Array.isArray(workerPluginIds) ? workerPluginIds.map((w) => String(w || '').trim()).filter(Boolean) : [];
    const autoWorkers = rawWorkers.length === 0 || rawWorkers.includes('auto');
    const fixedWorkers = autoWorkers ? null : [...new Set(rawWorkers.filter((w) => w !== 'auto'))];
    if (fixedWorkers) {
      for (const workerId of fixedWorkers) {
        const record = this.db.getPlugin(workerId);
        const capabilities = new Set([
          ...(Array.isArray(record?.capabilities) ? record.capabilities : []),
          ...(Array.isArray(record?.manifest?.capabilities) ? record.manifest.capabilities : [])
        ]);
        if (!capabilities.has('workspace.write')) {
          throw new Error(`Agent ${workerId} lacks workspace.write capability and cannot be used as an execution worker`);
        }
      }
    }
    const autoReviewer = reviewerPluginId === 'auto';
    const fixedReviewer = autoReviewer ? undefined : reviewerPluginId ? String(reviewerPluginId).trim() : null;

    if (!autoMaster && !autoWorkers && !autoReviewer) {
      return {
        masterPluginId,
        workerPluginIds: fixedWorkers && fixedWorkers.length > 0 ? fixedWorkers : ['dsh'],
        reviewerPluginId: fixedReviewer,
        autoRouting: null
      };
    }

    let profiles = this.#listRunningAgentProfiles();
    const readiness = await Promise.all(
      profiles.map(async (profile) => {
        const instance = this.pluginRuntime.getActiveInstance(profile.id);
        if (typeof instance?.isAvailable !== 'function') return true;
        try {
          return Boolean(await instance.isAvailable());
        } catch {
          return false;
        }
      })
    );
    profiles = profiles.filter((_, idx) => readiness[idx]);
    if (profiles.length === 0) {
      throw new Error('No running sub-branch plugins available for auto orchestration');
    }
    const availableIds = profiles.map((p) => p.id);
    const workerIds = profiles.filter((p) => p.canWriteWorkspace).map((p) => p.id);
    if (workerIds.length === 0) {
      throw new Error('No running workspace-write Agent available for orchestration execution');
    }
    const availableSet = new Set(availableIds);
    const workerSet = new Set(workerIds);

    const fixedMaster = autoMaster ? null : masterPluginId;
    if (fixedMaster && !availableSet.has(fixedMaster)) {
      throw new Error(`Planner ${fixedMaster} is not available; verify its CLI installation and running status`);
    }
    if (fixedWorkers && fixedWorkers.some((id) => !workerSet.has(id))) {
      throw new Error('One or more selected execution Agents are not running or cannot write to the workspace');
    }
    if (typeof fixedReviewer === 'string' && !availableSet.has(fixedReviewer)) {
      throw new Error(`Reviewer ${fixedReviewer} is not available; verify its running status`);
    }
    const fallback = this.#heuristicOrchestrationChoice({
      prompt,
      availableIds,
      workerIds,
      fixedMaster,
      fixedWorkers,
      fixedReviewer
    });

    const preferredIds = [fixedMaster, ...(fixedWorkers || []), typeof fixedReviewer === 'string' ? fixedReviewer : null].filter(Boolean);
    const routerModel = this.#pickRouterModelConfig(session, preferredIds);

    if (!routerModel) {
      return {
        masterPluginId: fallback.masterPluginId,
        workerPluginIds: fallback.workerPluginIds,
        reviewerPluginId: fallback.reviewerPluginId,
        autoRouting: {
          used: true,
          source: 'heuristic',
          autoMaster,
          autoWorkers,
          autoReviewer,
          model: null,
          routerPluginId: null,
          reason: `IDE 尚未接入可用大模型，已按本地启发式规则自动匹配：${fallback.reason}`
        }
      };
    }

    const routerPrompt = [
      '你是多 Agent 协同 IDE 的智能路由决策器。请根据用户需求与可用 Agent 擅长领域，从可用 ID 中选出最合适的主/子/验收 Agent 分工。',
      `可用运行中 Agent 列表：\n${profiles.map((p) => `- ${p.id} (${p.name}): ${p.specialty}`).join('\n')}`,
      '角色约束：',
      `- masterPluginId（主 Agent，单选）：${autoMaster ? `请从 [${availableIds.join(', ')}] 选择 1 个` : `用户已固定为 "${fixedMaster}"，必须原样保留`}`,
      `- workerPluginIds（子 Agent，数组，1~2 个）：${autoWorkers ? `请从可写工作区的执行 Agent [${workerIds.join(', ')}] 选择 1~2 个最合适的执行者` : `用户已固定为 ${JSON.stringify(fixedWorkers)}，必须原样保留`}`,
      `- reviewerPluginId（验收 Agent，字符串或 null）：${
        autoReviewer
          ? `请从 [${availableIds.join(', ')}] 选择 1 个最适合验收的 Agent`
          : fixedReviewer === null
          ? '用户已固定为 null（完成后手动选择），必须原样返回 null'
          : `用户已固定为 "${fixedReviewer}"，必须原样保留`
      }`,
      `当前会话目标：${session.goal || '无'}`,
      `用户输入需求：\n${String(prompt).slice(0, 1500)}`,
      '请严格只输出一个 JSON 对象（不要包含多余解释或 Markdown 代码块）：',
      '{"masterPluginId":"...","workerPluginIds":["..."],"reviewerPluginId":"...","reason":"30字以内中文理由"}'
    ].join('\n\n');

    const routeAbort = new AbortController();
    const timeoutHandle = setTimeout(() => routeAbort.abort(), 15_000);
    try {
      const llmRes = await this.llmInvoker({
        baseUrl: routerModel.cfg.thirdPartyBaseUrl,
        apiKey: routerModel.cfg.thirdPartyApiKey || '',
        model: routerModel.cfg.model,
        apiProtocol: routerModel.cfg.apiProtocol || 'openai_chat',
        reasoningEffort: 'low',
        contextWindow: routerModel.cfg.activeModelSpec?.effectiveContextWindow || null,
        maxOutputTokens: 320,
        systemPrompt: '你是精准的 JSON 路由决策助手，只输出合法 JSON 对象。',
        prompt: routerPrompt,
        signal: routeAbort.signal
      });
      const parsed = this.#parseAutoRouteJson(llmRes?.content || '');
      if (!parsed) {
        throw new Error('模型未返回有效 JSON 路由结构');
      }

      const chosenMaster = !autoMaster
        ? fixedMaster
        : availableSet.has(parsed.masterPluginId)
        ? parsed.masterPluginId
        : fallback.masterPluginId;

      let chosenWorkers = !autoWorkers
        ? fallback.workerPluginIds
        : Array.isArray(parsed.workerPluginIds)
        ? [...new Set(parsed.workerPluginIds.map((w) => String(w || '').trim()).filter((w) => workerSet.has(w)))].slice(0, 3)
        : [];
      if (chosenWorkers.length === 0) chosenWorkers = fallback.workerPluginIds;

      let chosenReviewer;
      if (!autoReviewer) {
        chosenReviewer = fixedReviewer;
      } else if (typeof parsed.reviewerPluginId === 'string' && availableSet.has(parsed.reviewerPluginId.trim())) {
        chosenReviewer = parsed.reviewerPluginId.trim();
      } else {
        chosenReviewer = fallback.reviewerPluginId;
      }

      const reasonText = String(parsed.reason || '').trim() || fallback.reason;
      return {
        masterPluginId: chosenMaster,
        workerPluginIds: chosenWorkers,
        reviewerPluginId: chosenReviewer,
        autoRouting: {
          used: true,
          source: 'llm',
          autoMaster,
          autoWorkers,
          autoReviewer,
          model: routerModel.cfg.model,
          routerPluginId: routerModel.pluginId,
          reason: reasonText
        }
      };
    } catch (err) {
      return {
        masterPluginId: fallback.masterPluginId,
        workerPluginIds: fallback.workerPluginIds,
        reviewerPluginId: fallback.reviewerPluginId,
        autoRouting: {
          used: true,
          source: 'heuristic',
          autoMaster,
          autoWorkers,
          autoReviewer,
          model: routerModel.cfg.model,
          routerPluginId: routerModel.pluginId,
          reason: `模型自动判断调用失败（${err?.message || '未知错误'}），已自动回退本地规则：${fallback.reason}`
        }
      };
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  async #dispatchOrchestratedTask(
    session,
    prompt,
    orchestration,
    watchdog = null,
    {
      preHandoffMessage = null,
      triggerUserMessage = null,
      compiledAssistantMessage = null,
      displayPrompt = null,
      lightAttachments = [],
      verifiedAttachments = [],
      visionImages = []
    } = {}
  ) {
    const rawMaster = orchestration.masterPluginId ? String(orchestration.masterPluginId).trim() : 'auto';
    const rawWorkers = Array.isArray(orchestration.workerPluginIds) ? orchestration.workerPluginIds : [];
    const rawReviewer = orchestration.reviewerPluginId === null || orchestration.reviewerPluginId === ''
      ? null
      : orchestration.reviewerPluginId
      ? String(orchestration.reviewerPluginId).trim()
      : null;

    const resolvedOrch = await this.#resolveAutoOrchestration({
      session,
      prompt,
      masterPluginId: rawMaster,
      workerPluginIds: rawWorkers,
      reviewerPluginId: rawReviewer
    });

    const masterPluginId = resolvedOrch.masterPluginId;
    const workerPluginIds = resolvedOrch.workerPluginIds;
    const reviewerPluginId = resolvedOrch.reviewerPluginId;
    const autoRouting = resolvedOrch.autoRouting;

    const requestedConc = Number(orchestration.concurrency);
    const effectiveConcurrency = Number.isFinite(requestedConc)
      ? Math.max(1, Math.min(8, Math.round(requestedConc)))
      : this.maxConcurrency;

    const normalizedOrch = {
      enabled: true,
      masterPluginId,
      workerPluginIds,
      reviewerPluginId,
      concurrency: effectiveConcurrency,
      ...(autoRouting ? { autoRouting } : {})
    };

    // Validate all participating agents before starting
    const { instance: masterInstance } = this.#resolveRunningPlugin(masterPluginId);
    if (typeof masterInstance.isAvailable === 'function' && !(await masterInstance.isAvailable())) {
      throw new Error(`Planner ${masterPluginId} is not available; verify its CLI installation`);
    }
    this.#assertPluginEndpointAllowed(masterPluginId, session.id);
    for (const wid of workerPluginIds) {
      const { pluginRecord } = this.#resolveRunningPlugin(wid);
      const workerCapabilities = new Set([
        ...(Array.isArray(pluginRecord.capabilities) ? pluginRecord.capabilities : []),
        ...(Array.isArray(pluginRecord.manifest?.capabilities) ? pluginRecord.manifest.capabilities : [])
      ]);
      if (!workerCapabilities.has('workspace.write')) {
        throw new Error(`Agent ${wid} lacks workspace.write capability and cannot be used as an execution worker`);
      }
      this.#assertPluginEndpointAllowed(wid, session.id);
    }
    if (reviewerPluginId) {
      const { instance: reviewerInstance } = this.#resolveRunningPlugin(reviewerPluginId);
      if (typeof reviewerInstance.isAvailable === 'function' && !(await reviewerInstance.isAvailable())) {
        throw new Error(`Reviewer ${reviewerPluginId} is not available; verify its CLI installation`);
      }
      this.#assertPluginEndpointAllowed(reviewerPluginId, session.id);
    }

    const previousPluginId = session.activePluginId;
    let handoffMsg = null;
    if (masterPluginId !== session.activePluginId) {
      const switched = await this.#handoffToPlugin(session.id, masterPluginId, 'orchestration-master-start');
      session = switched.session;
      handoffMsg = switched.handoffMsg;
    }

    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    const userMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: session.id,
      taskId,
      pluginId: masterPluginId,
      role: 'user',
      content: displayPrompt || prompt,
      metadata: {
        orchestration: normalizedOrch,
        ...(lightAttachments.length > 0 ? { attachments: lightAttachments } : {})
      }
    });

    let routingMsg = null;
    if (autoRouting?.used) {
      const reviewLabel = reviewerPluginId || '手动验收';
      const workerLabel = workerPluginIds.join('+');
      const prefix =
        autoRouting.source === 'llm'
          ? `✦ IDE 模型自动判断（${autoRouting.model}）：主 ${masterPluginId} → 子 ${workerLabel} → 验 ${reviewLabel}`
          : `✦ 自动选择（本地规则兜底）：主 ${masterPluginId} → 子 ${workerLabel} → 验 ${reviewLabel}`;
      routingMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        taskId,
        pluginId: masterPluginId,
        role: 'handoff',
        content: `${prefix}｜${autoRouting.reason}`,
        metadata: { kind: 'auto_orchestration_route', autoRouting }
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: autoRouting.routerPluginId || masterPluginId,
        sessionId: session.id,
        action: 'orchestration.auto_route',
        severity: 'info',
        detail: {
          source: autoRouting.source,
          model: autoRouting.model,
          masterPluginId,
          workerPluginIds,
          reviewerPluginId,
          reason: autoRouting.reason
        }
      });
    }

    const task = this.db.createTask({
      id: taskId,
      sessionId: session.id,
      pluginId: masterPluginId,
      prompt,
      status: 'running',
      handoffFromPlugin: previousPluginId !== masterPluginId ? previousPluginId : null,
      progressPct: 5
    });

    const controller = new AbortController();
    const orchPlugins = new Set([masterPluginId, ...workerPluginIds]);
    if (reviewerPluginId) orchPlugins.add(reviewerPluginId);
    this.activeControllers.set(taskId, {
      controller,
      pluginId: masterPluginId,
      pluginIds: orchPlugins,
      sessionId: session.id
    });

    const sched = this.#scheduleTaskExecution({
      task,
      session,
      controller,
      watchdog,
      watchdogMeta: {
        prompt,
        pluginId: masterPluginId,
        orchestration: normalizedOrch
      },
      startedPayload: {
        sessionId: session.id,
        task,
        userMessage: userMsg,
        handoffMessage: handoffMsg || preHandoffMessage,
        routingMessage: routingMsg,
        orchestration: normalizedOrch,
        ...(triggerUserMessage ? { triggerUserMessage } : {}),
        ...(compiledAssistantMessage ? { compiledAssistantMessage } : {})
      },
      runFn: () =>
        this.#executeOrchestratedLoop({
          task,
          session,
          orchestration: normalizedOrch,
          attachments: verifiedAttachments,
          images: visionImages,
          controller,
          watchdog
        })
    });

    return {
      task: sched?.task || task,
      queued: Boolean(sched?.queued),
      userMessage: userMsg,
      handoffMessage: handoffMsg,
      routingMessage: routingMsg,
      session,
      orchestration: normalizedOrch
    };
  }

  #recordSessionUsedAgent(sessionId, pluginId) {
    if (!sessionId || !pluginId) return null;
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    const existing = Array.isArray(session.usedAgents) ? session.usedAgents : [];
    if (existing.includes(pluginId)) return session;
    const ctx = {
      ...createInitialSharedContext(session.goal, session.activePluginId),
      ...(session.sharedContext || {}),
      usedAgents: [...existing, pluginId]
    };
    const updated = this.db.updateSession(sessionId, { sharedContext: ctx });
    if (updated) {
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    }
    return updated;
  }

  #updateSessionHierarchy(sessionId, patch = {}) {
    if (!sessionId) return null;
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    const curHier =
      session.sharedContext?.sessionHierarchy && typeof session.sharedContext.sessionHierarchy === 'object'
        ? session.sharedContext.sessionHierarchy
        : {};
    const nextHier = { ...curHier, ...patch };
    const ctx = {
      ...createInitialSharedContext(session.goal, session.activePluginId),
      ...(session.sharedContext || {}),
      sessionHierarchy: nextHier
    };
    const updated = this.db.updateSession(sessionId, { sharedContext: ctx });
    if (updated) {
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updated });
    }
    return updated;
  }

  #reconcileTaskHierarchy(taskId, terminalStatus, completedAt = Date.now()) {
    if (!taskId || !['cancelled', 'failed'].includes(terminalStatus)) return [];
    const updatedSessions = [];
    for (const candidate of this.db.listSessions()) {
      const hierarchy = candidate?.sessionHierarchy || candidate?.sharedContext?.sessionHierarchy;
      if (!hierarchy || hierarchy.taskId !== taskId) continue;

      const next = {};
      const activeExecution = ['running', 'pending'].includes(hierarchy.executionStatus);
      const activeReview = ['running', 'pending'].includes(hierarchy.reviewStatus);
      if (activeExecution) next.executionStatus = terminalStatus;
      if (activeReview) next.reviewStatus = terminalStatus;
      if (!activeExecution && !activeReview) continue;
      next.completedAt = hierarchy.completedAt || completedAt;
      next.collapsedToDrawer = false;

      const updated = this.#updateSessionHierarchy(candidate.id, next);
      if (updated) updatedSessions.push(updated);
    }
    return updatedSessions;
  }

  #evaluateReviewVerdict(content = '') {
    const text = String(content || '');
    const explicitReject =
      /(?:验收(?:结果|结论)?|综合评价|最终结论)\s*[:：]?\s*(?:不通过|未通过|失败|打回|需修复|需要修复|需整改)|\[(FAIL|REJECT|NEEDS_FIX)\]/i.test(
        text
      );
    if (explicitReject) return 'needs_fix';
    const explicitPass =
      /(?:验收(?:结果|结论)?|综合评价|最终结论)\s*[:：]?\s*(?:全部)?通过|\[(PASS|APPROVED)\]/i.test(text);
    if (/存在(?:严重|阻塞|关键).{0,8}(?:缺陷|漏洞|错误|问题)/.test(text)) {
      return 'needs_fix';
    }
    // A reviewer must make an explicit, machine-detectable pass decision.
    // Ambiguous, empty, or descriptive-only output is never a product pass.
    return explicitPass ? 'passed' : 'needs_fix';
  }

  #createChildHierarchySession({
    parentSession,
    rootSession = null,
    role,
    title,
    goal,
    pluginId,
    taskId = null,
    sliceIndex = null,
    sliceTotal = null,
    focus = null,
    isConcurrent = false,
    reviewStatus = 'none'
  }) {
    const id = `sess-${crypto.randomUUID().slice(0, 8)}`;
    const root = rootSession || parentSession;
    const now = Date.now();
    const cleanTitle = String(title || '子会话').trim();
    const cleanGoal = String(goal || cleanTitle).trim();
    const sharedContext = createInitialSharedContext(cleanGoal, pluginId);
    sharedContext.usedAgents = pluginId ? [pluginId] : [];
    sharedContext.sessionHierarchy = {
      role,
      parentSessionId: parentSession.id,
      rootSessionId: root.id,
      parentTitle: parentSession.title,
      taskId,
      sliceIndex,
      sliceTotal,
      focus,
      isConcurrent: Boolean(isConcurrent),
      executionStatus: 'running',
      reviewStatus,
      seenAfterReview: false,
      collapsedToDrawer: false,
      completedAt: null,
      collapsedAt: null,
      createdAt: now
    };

    const childSession = this.db.createSession({
      id,
      nodeId: this.nodeId,
      title: cleanTitle,
      goal: cleanGoal,
      activePluginId: pluginId,
      workspacePath: root.workspacePath,
      sharedContext
    });

    const plugin = this.db.getPlugin(pluginId);
    const roleName = role === 'review' ? '验收会话' : '子会话';
    this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: id,
      taskId,
      pluginId,
      role: 'system',
      content: `已创建${roleName}「${cleanTitle}」，指派 Agent：${plugin?.name || pluginId}，上级会话：${parentSession.title}。`,
      metadata: {
        kind: `session_hierarchy_${role}`,
        parentSessionId: parentSession.id,
        rootSessionId: root.id
      }
    });

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId,
      sessionId: id,
      action: 'session.createChild',
      severity: 'info',
      detail: { role, parentSessionId: parentSession.id, rootSessionId: root.id, taskId, isConcurrent }
    });

    this.emitEvent?.(EVENTS.SESSION_CREATED, {
      session: childSession,
      kind: role,
      parentSessionId: parentSession.id,
      rootSessionId: root.id,
      silentSelect: true
    });
    return childSession;
  }

  syncHierarchyView(sessionId, { previousSessionId = null, collapseNow = false } = {}) {
    if (!sessionId) return { updatedSessions: [], collapsedCount: 0, collapsedSubtaskId: null, mainSessionId: null };
    if (!collapseNow) {
      return { updatedSessions: [], collapsedCount: 0, collapsedSubtaskId: null, mainSessionId: null };
    }

    const updatedSessions = [];
    const s = this.db.getSession(sessionId);
    let target = null;
    if (s?.sessionRole === 'subtask') {
      target = s;
    } else if (s?.sessionRole === 'review' && s.parentSessionId) {
      const parent = this.db.getSession(s.parentSessionId);
      if (parent?.sessionRole === 'subtask') target = parent;
    }

    let collapsedCount = 0;
    const hier = target?.sessionHierarchy || target?.sharedContext?.sessionHierarchy || null;
    const mainSessionId = target?.parentSessionId || hier?.rootSessionId || null;

    if (target && hier && hier.executionStatus === 'completed' && hier.reviewStatus === 'passed') {
      if (!hier.collapsedToDrawer) {
        const now = Date.now();
        const upd = this.#updateSessionHierarchy(target.id, {
          seenAfterReview: true,
          lastViewedAt: now,
          collapsedToDrawer: true,
          collapsedAt: now
        });
        if (upd) {
          updatedSessions.push(upd);
          collapsedCount = 1;
        }
      }
    }

    return {
      updatedSessions,
      collapsedCount,
      collapsedSubtaskId: target?.id || null,
      mainSessionId
    };
  }

  async reviewTask(sessionId, { reviewerPluginId, sourceTaskId = null, customNote = '' } = {}) {
    if (!reviewerPluginId) throw new Error('reviewerPluginId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'task.review');
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    if (session.workspacePath && session.workspacePath !== this.workspace.getRoot()) {
      const switchedRoot = this.workspace.setRoot(session.workspacePath, { createIfMissing: false });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: switchedRoot, action: 'root_changed' });
    }

    const { pluginRecord } = this.#resolveRunningPlugin(reviewerPluginId);
    this.#assertPluginEndpointAllowed(reviewerPluginId, session.id);

    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    const rootSession =
      session.sessionHierarchy?.rootSessionId
        ? this.db.getSession(session.sessionHierarchy.rootSessionId) || session
        : session;
    const reviewSession = this.#createChildHierarchySession({
      parentSession: session,
      rootSession,
      role: 'review',
      title: `人工验收 · ${pluginRecord.name}（${session.title.slice(0, 20)}）`,
      goal: `由 ${pluginRecord.name} 对「${session.title}」执行第三方质量验收`,
      pluginId: reviewerPluginId,
      taskId,
      sliceIndex: session.sessionHierarchy?.sliceIndex ?? null,
      sliceTotal: session.sessionHierarchy?.sliceTotal ?? null,
      focus: session.sessionHierarchy?.focus || '人工发起验收',
      isConcurrent: Boolean(session.sessionHierarchy?.isConcurrent),
      reviewStatus: 'running'
    });

    if (session.sessionRole === 'subtask') {
      this.#updateSessionHierarchy(session.id, {
        reviewStatus: 'running',
        seenAfterReview: false,
        collapsedToDrawer: false
      });
    }

    const noteLine = customNote && String(customNote).trim() ? `\n补充验收要求：${String(customNote).trim()}` : '';
    const userDisplayPrompt = `发起人工选择验收：请由 ${pluginRecord.name}（${reviewerPluginId}）对近期产出执行质量验收。${noteLine}`;

    const userMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: session.id,
      taskId,
      pluginId: reviewerPluginId,
      role: 'user',
      content: userDisplayPrompt,
      metadata: {
        manualReview: true,
        sourceTaskId,
        jumpSessionId: reviewSession.id,
        jumpSessionRole: 'review',
        jumpSessionTitle: reviewSession.title
      }
    });

    this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: reviewSession.id,
      taskId,
      pluginId: reviewerPluginId,
      role: 'user',
      content: userDisplayPrompt,
      metadata: { manualReview: true, sourceTaskId, parentSessionId: session.id }
    });

    const task = this.db.createTask({
      id: taskId,
      sessionId: session.id,
      pluginId: reviewerPluginId,
      prompt: userDisplayPrompt,
      status: 'running',
      handoffFromPlugin: session.activePluginId !== reviewerPluginId ? session.activePluginId : null,
      progressPct: 10
    });

    const controller = new AbortController();
    this.activeControllers.set(taskId, {
      controller,
      pluginId: reviewerPluginId,
      pluginIds: new Set([reviewerPluginId]),
      sessionId: session.id
    });

    this.#scheduleTaskExecution({
      task,
      session,
      controller,
      startedPayload: {
        sessionId: session.id,
        task,
        userMessage: userMsg
      },
      runFn: () =>
        this.#executeManualReviewLoop({
          task,
          session,
          reviewSession,
          reviewerPluginId,
          customNote,
          controller
        })
    });

    return { task, userMessage: userMsg, session, reviewSession };
  }

  #isPluginRunnable(pluginId) {
    if (!pluginId) return false;
    try {
      this.#resolveRunningPlugin(pluginId);
      return true;
    } catch {
      return false;
    }
  }

  #collectWorkspaceFilePaths(maxFiles = 80) {
    const paths = [];
    const seen = new Set();
    const addPath = (p) => {
      const clean = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean || seen.has(clean) || paths.length >= maxFiles) return;
      seen.add(clean);
      paths.push(clean);
    };
    try {
      if (typeof this.workspace?.getTree === 'function') {
        const walk = (nodes) => {
          if (!Array.isArray(nodes) || paths.length >= maxFiles) return;
          for (const node of nodes) {
            if (!node) continue;
            if (node.type === 'dir') {
              walk(node.children);
            } else if (node.path) {
              addPath(node.path);
            }
          }
        };
        const rawTree = this.workspace.getTree(4);
        const wsRoot = this.workspace.getRoot?.() || '';
        const filteredTree = this.permissionGuard?.filterTreeForIsolation
          ? this.permissionGuard.filterTreeForIsolation(rawTree, wsRoot)
          : rawTree;
        walk(Array.isArray(filteredTree) ? filteredTree : filteredTree?.tree || []);
      }
    } catch {
      // ignore tree walk failure
    }
    try {
      if (typeof this.workspace?.listChangedFiles === 'function') {
        const wsRoot = this.workspace.getRoot?.() || '';
        for (const ch of this.workspace.listChangedFiles() || []) {
          if (ch?.path && this.permissionGuard?.findIsolatedFileOwner?.(ch.path, { workspaceRoot: wsRoot })) {
            continue;
          }
          addPath(ch?.path);
        }
      }
    } catch {
      // ignore changed file listing failure
    }
    return paths;
  }

  #isTransientRetryError(err) {
    const text = String(err?.message || err || '');
    return /(socket hang up|econnreset|etimedout|fetch failed|other side closed|und_err_socket|epipe|http 50[234])/i.test(
      text
    );
  }

  async #runStageWithTransientRetry(stageParams, controller) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.#runPluginStage(stageParams);
      } catch (err) {
        if (attempt === 0 && !controller.signal.aborted && err?.name !== 'AbortError' && this.#isTransientRetryError(err)) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          continue;
        }
        throw err;
      }
    }
  }

  async retrySubtask(
    sessionId,
    {
      customNote = '',
      reviewerPluginId = undefined,
      executionPolicy = null,
      triggeredFromMainSession = null,
      triggerDisplayPrompt = ''
    } = {}
  ) {
    if (!sessionId) throw new Error('sessionId is required');
    this.#assertSessionMutableOrReadable(sessionId, 'task.retrySubtask');
    let targetSession = this.db.getSession(sessionId);
    if (!targetSession) throw new Error(`Session not found: ${sessionId}`);

    const role = targetSession.sessionRole || targetSession.sessionHierarchy?.role || 'main';
    if (role !== 'subtask' && role !== 'review') {
      throw new Error('仅支持对子任务会话或验收会话执行原地重试恢复');
    }

    for (const entry of this.activeControllers.values()) {
      if (entry.sessionId === targetSession.id) {
        throw new Error('该子任务正在执行中，请勿重复重试');
      }
    }
    if (this.taskQueue.some((q) => q.session?.id === targetSession.id)) {
      throw new Error('该子任务正在排队执行中，请勿重复重试');
    }

    if (targetSession.workspacePath && targetSession.workspacePath !== this.workspace.getRoot()) {
      const switchedRoot = this.workspace.setRoot(targetSession.workspacePath, { createIfMissing: false });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: switchedRoot, action: 'root_changed' });
    }

    const hier = targetSession.sessionHierarchy || targetSession.sharedContext?.sessionHierarchy || {};
    const rootId = hier.rootSessionId || targetSession.parentSessionId || targetSession.id;
    let mainSession = this.db.getSession(rootId) || this.db.getSession(targetSession.parentSessionId) || targetSession;

    if (executionPolicy) {
      this.permissionGuard?.setSessionExecutionPolicy?.(mainSession.id, executionPolicy);
    }

    const now = Date.now();
    const nextRetryCount = Number(hier.retryCount || 0) + 1;
    const wasCancelled = hier.executionStatus === 'cancelled' || hier.reviewStatus === 'cancelled';
    const checkpoint = targetSession.sharedContext?.interruptedCheckpoint || null;
    const checkpointBlock = this.#formatCheckpointPromptBlock(checkpoint);
    const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;

    if (role === 'review') {
      let parentSubtask =
        targetSession.parentSessionId ? this.db.getSession(targetSession.parentSessionId) : null;
      if (parentSubtask && parentSubtask.sessionRole !== 'subtask') {
        parentSubtask = null;
      }
      const revPluginId = reviewerPluginId || targetSession.activePluginId || 'zcode';
      const { pluginRecord } = this.#resolveRunningPlugin(revPluginId);
      this.#assertPluginEndpointAllowed(revPluginId, targetSession.id);

      targetSession =
        this.#updateSessionHierarchy(targetSession.id, {
          executionStatus: 'running',
          reviewStatus: 'running',
          retryCount: nextRetryCount,
          lastRetryAt: now,
          collapsedToDrawer: false
        }) || targetSession;

      if (parentSubtask) {
        parentSubtask =
          this.#updateSessionHierarchy(parentSubtask.id, {
            reviewStatus: 'running',
            seenAfterReview: false,
            collapsedToDrawer: false
          }) || parentSubtask;
      }

      const noteText = String(customNote || '').trim();
      const userPrompt = [
        wasCancelled
          ? `接续被打断的第 ${nextRetryCount} 次重试验收：请由 ${pluginRecord.name}（${revPluginId}）基于已有进度完成质量验收并给出结论（通过 / 需修复）。`
          : `第 ${nextRetryCount} 次重试验收：请由 ${pluginRecord.name}（${revPluginId}）重新对近期产出执行独立质量验收并给出结论（通过 / 需修复）。`,
        checkpointBlock,
        noteText ? `补充说明：${noteText}` : ''
      ]
        .filter(Boolean)
        .join('\n\n');

      let mainUserMsg = null;
      let mainSysMsg = null;
      if (triggeredFromMainSession && mainSession.id !== targetSession.id) {
        mainUserMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId,
          pluginId: revPluginId,
          role: 'user',
          content: triggerDisplayPrompt || userPrompt,
          metadata: { retryPrompt: true, resumeFromMain: true }
        });
        mainSysMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId,
          pluginId: revPluginId,
          role: 'handoff',
          content: `▶ 已接续${wasCancelled ? '被打断的' : '待复验的'}验收会话「${targetSession.title}」，跳过重复规划，直接从当前进度继续执行。`,
          metadata: {
            kind: 'subtask_resume_started',
            jumpSessionId: targetSession.id,
            jumpSessionRole: 'review',
            jumpSessionTitle: targetSession.title
          }
        });
      }

      const userMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: targetSession.id,
        taskId,
        pluginId: revPluginId,
        role: 'user',
        content: userPrompt,
        metadata: { retryPrompt: true, retryAttempt: nextRetryCount }
      });

      const task = this.db.createTask({
        id: taskId,
        sessionId: targetSession.id,
        pluginId: revPluginId,
        prompt: userPrompt,
        status: 'running',
        progressPct: 10
      });

      const controller = new AbortController();
      this.activeControllers.set(taskId, {
        controller,
        pluginId: revPluginId,
        pluginIds: new Set([revPluginId]),
        sessionId: targetSession.id
      });

      this.emitEvent?.(EVENTS.TASK_STARTED, {
        sessionId: targetSession.id,
        task,
        userMessage: userMsg
      });
      if (triggeredFromMainSession && mainSession.id !== targetSession.id) {
        this.emitEvent?.(EVENTS.TASK_STARTED, {
          sessionId: mainSession.id,
          task: { ...task, sessionId: mainSession.id },
          userMessage: mainUserMsg,
          handoffMessage: mainSysMsg
        });
      }

      this.#scheduleTaskExecution({
        task,
        session: targetSession,
        controller,
        runFn: () =>
          this.#executeRetryReviewLoop({
            task,
            reviewSession: targetSession,
            parentSubtask,
            mainSession,
            reviewerPluginId: revPluginId,
            customNote: noteText,
            retryAttempt: nextRetryCount,
            mirrorMainTaskLifecycle: Boolean(triggeredFromMainSession),
            controller
          })
      });

      return {
        started: true,
        role: 'review',
        task,
        session: targetSession,
        parentSubtask,
        mainSession,
        userMessage: userMsg
      };
    }

    // role === 'subtask'
    const workerPluginId = targetSession.activePluginId || 'dsh';
    const { pluginRecord: workerRecord } = this.#resolveRunningPlugin(workerPluginId);
    this.#assertPluginEndpointAllowed(workerPluginId, targetSession.id);

    const allSessions = this.db.listSessions();
    const existingReviewSession =
      allSessions.find(
        (s) =>
          s.sessionRole === 'review' &&
          (s.parentSessionId === targetSession.id || s.sessionHierarchy?.parentSessionId === targetSession.id)
      ) || null;

    const mainMessages = this.db.listMessages(mainSession.id, 60);
    let inferredReviewer = null;
    if (reviewerPluginId !== undefined) {
      inferredReviewer = reviewerPluginId ? String(reviewerPluginId).trim() : null;
    } else {
      const orchMsg = [...mainMessages].reverse().find((m) => m.metadata?.orchestration?.reviewerPluginId);
      const candReviewer =
        orchMsg?.metadata?.orchestration?.reviewerPluginId || existingReviewSession?.activePluginId || null;
      if (candReviewer && this.#isPluginRunnable(candReviewer)) {
        inferredReviewer = candReviewer;
      }
    }
    const targetReviewer = inferredReviewer && this.#isPluginRunnable(inferredReviewer) ? inferredReviewer : null;

    targetSession =
      this.#updateSessionHierarchy(targetSession.id, {
        executionStatus: 'running',
        reviewStatus: targetReviewer ? 'pending' : 'none',
        seenAfterReview: false,
        collapsedToDrawer: false,
        retryCount: nextRetryCount,
        lastRetryAt: now,
        originBatchTaskId: hier.originBatchTaskId || hier.taskId || taskId,
        taskId
      }) || targetSession;

    const subMessages = this.db.listMessages(targetSession.id, 40);
    const originalUserMsg = subMessages.find((m) => m.role === 'user' && !m.metadata?.retryPrompt);
    const originalTaskText = String(
      originalUserMsg?.content || targetSession.sharedContext?.goal || targetSession.goal || targetSession.title || ''
    ).trim();

    const previousFailureAlerts = subMessages
      .filter((m) => m.role === 'alert')
      .slice(-2)
      .map((m) => String(m.content || '').trim())
      .filter(Boolean);
    if (existingReviewSession) {
      const revMsgs = this.db.listMessages(existingReviewSession.id, 20);
      const lastRevFeedback = [...revMsgs]
        .reverse()
        .find((m) => m.role === 'assistant' || m.role === 'alert');
      if (lastRevFeedback?.content && hier.reviewStatus === 'needs_fix') {
        previousFailureAlerts.push(`上次验收整改意见：${clipWithTail(lastRevFeedback.content, 600, 240)}`);
      }
    }

    const mainUserOrig =
      mainMessages.find((m) => m.role === 'user' && !m.metadata?.retryPrompt)?.content ||
      mainSession.sharedContext?.goal ||
      mainSession.goal ||
      '';

    const existingWorkspaceFiles = this.#collectWorkspaceFilePaths(60);
    const mainTouchedPaths = (mainSession.sharedContext?.touchedFiles || []).map((f) => f?.path).filter(Boolean);
    const mergedKnownFiles = [...new Set([...existingWorkspaceFiles, ...mainTouchedPaths])];
    const hasRunnableEntry = mergedKnownFiles.some((p) =>
      /(^|\/)(index\.html|package\.json|app\.py|main\.py|server\.js|.*\.(pptx?|pdf|docx?))$/i.test(p)
    );

    const noteText = String(customNote || '').trim();
    const retryPrompt = [
      wasCancelled
        ? `【被打断子任务 · 断点续跑恢复（第 ${nextRetryCount} 次）】你当前担任子 Agent（${workerRecord.name} / ${workerPluginId}），请直接承接上次被打断时的已有进度继续完成剩余工作。`
        : `【失败子任务原地重试恢复 · 第 ${nextRetryCount} 次】你当前担任子 Agent（${workerRecord.name} / ${workerPluginId}），请接力完成此前中断或待修复的子任务。`,
      mainUserOrig ? `主会话用户原始需求：\n${clipWithTail(mainUserOrig, 1200, 400)}` : '',
      originalTaskText ? `本子任务原定目标与分工：\n${clipWithTail(originalTaskText, 2200, 700)}` : '',
      checkpointBlock,
      previousFailureAlerts.length > 0 ? `此前异常/待修复记录：\n${previousFailureAlerts.join('\n')}` : '',
      `当前工作区已有文件（请先检查现有进度，保留并兼容其他子任务已完成的有效实现，严禁破坏或推倒重写已有文件）：\n${mergedKnownFiles.map((p) => `- ${p}`).join('\n') || '- 暂无文件'}`,
      hasRunnableEntry
        ? '请聚焦补齐并验证当前子任务职责范围内缺失或未生效的代码，确保与现有文件正确联动。\n\n【高效接力规则】工作区已有可运行代码，请先运行检查/测试命令（如 npm run check / npm test / 浏览器测试）定位实际失败或缺失项，再仅按需读取并定点修改相关文件；严禁反复全量通读未出错的已有大文件，测试全部通过后立即简洁收尾。'
        : wasCancelled
        ? '【断点续跑要求】严禁从零推倒重来：请先核查工作区已生成文件与上述打断前进度，仅补齐尚未完成的部分并运行检查/测试，同时确保具备可直接打开或运行的交付入口。'
        : '注意：当前工作区尚无直接可运行入口，请在完成本子任务模块的同时补齐可直接打开/运行的入口文件（如 `index.html`、`package.json` 或对应交付产物）并确保无语法错误。',
      noteText ? `用户补充要求：${noteText}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    const retryUserMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: targetSession.id,
      taskId,
      pluginId: workerPluginId,
      role: 'user',
      content: `${wasCancelled ? '▶ 继续恢复执行' : `第 ${nextRetryCount} 次重试恢复`}子任务「${targetSession.title}」${noteText ? `\n补充说明：${noteText}` : ''}`,
      metadata: {
        retryPrompt: true,
        retryAttempt: nextRetryCount,
        resumedFromCancelled: wasCancelled,
        originalGoal: targetSession.goal
      }
    });

    let mainUserMsg = null;
    let mainSysMsg = null;
    if (mainSession.id !== targetSession.id) {
      if (triggeredFromMainSession) {
        mainUserMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId,
          pluginId: workerPluginId,
          role: 'user',
          content: triggerDisplayPrompt || noteText || '继续',
          metadata: { retryPrompt: true, resumeFromMain: true }
        });
      }
      mainSysMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: mainSession.id,
        taskId,
        pluginId: workerPluginId,
        role: triggeredFromMainSession ? 'handoff' : 'system',
        content: wasCancelled
          ? `▶ 已接续被打断的子会话「${targetSession.title}」（执行 Agent：${workerRecord.name}${targetReviewer ? `，完成后由 ${targetReviewer} 自动验收` : ''}），跳过重复规划，直接从当前进度继续执行。`
          : `已对子会话「${targetSession.title}」发起第 ${nextRetryCount} 次重试恢复（执行 Agent：${workerRecord.name}${targetReviewer ? `，完成后由 ${targetReviewer} 自动复验` : ''}）。`,
        metadata: {
          kind: wasCancelled ? 'subtask_resume_started' : 'subtask_retry_started',
          jumpSessionId: targetSession.id,
          jumpSessionRole: 'subtask',
          jumpSessionTitle: targetSession.title
        }
      });
      if (!triggeredFromMainSession) {
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId,
          stageRole: 'worker_exec',
          pluginId: workerPluginId,
          message: mainSysMsg,
          session: this.db.getSession(mainSession.id) || mainSession
        });
      }
    }

    const task = this.db.createTask({
      id: taskId,
      sessionId: targetSession.id,
      pluginId: workerPluginId,
      prompt: retryPrompt,
      status: 'running',
      progressPct: 10
    });

    const controller = new AbortController();
    this.activeControllers.set(taskId, {
      controller,
      pluginId: workerPluginId,
      pluginIds: new Set([workerPluginId, targetReviewer].filter(Boolean)),
      sessionId: targetSession.id
    });

    this.emitEvent?.(EVENTS.TASK_STARTED, {
      sessionId: targetSession.id,
      task,
      userMessage: retryUserMsg
    });
    if (triggeredFromMainSession && mainSession.id !== targetSession.id) {
      this.emitEvent?.(EVENTS.TASK_STARTED, {
        sessionId: mainSession.id,
        task: { ...task, sessionId: mainSession.id },
        userMessage: mainUserMsg,
        handoffMessage: mainSysMsg
      });
    }

    this.#scheduleTaskExecution({
      task,
      session: targetSession,
      controller,
      runFn: () =>
        this.#executeRetrySubtaskLoop({
          task,
          subSession: targetSession,
          mainSession,
          workerPluginId,
          reviewerPluginId: targetReviewer,
          existingReviewSession,
          retryPrompt,
          mainUserOrig,
          retryAttempt: nextRetryCount,
          mirrorMainTaskLifecycle: Boolean(triggeredFromMainSession),
          controller
        })
    });

    return {
      started: true,
      role: 'subtask',
      task,
      session: targetSession,
      mainSession,
      reviewerPluginId: targetReviewer,
      userMessage: retryUserMsg
    };
  }

  async retrySubtaskBatch(
    mainSessionId,
    subtaskSessionIds = [],
    {
      customNote = '',
      reviewerPluginId = undefined,
      executionPolicy = null,
      concurrency = undefined,
      triggerDisplayPrompt = ''
    } = {}
  ) {
    if (!mainSessionId) throw new Error('mainSessionId is required');
    this.#assertSessionMutableOrReadable(mainSessionId, 'task.retrySubtaskBatch');
    let mainSession = this.db.getSession(mainSessionId);
    if (!mainSession) throw new Error(`Session not found: ${mainSessionId}`);

    const requestedIds = [...new Set((Array.isArray(subtaskSessionIds) ? subtaskSessionIds : []).filter(Boolean))];
    if (requestedIds.length === 0) throw new Error('subtaskSessionIds is required');

    const activeSessIds = new Set();
    for (const entry of this.activeControllers.values()) {
      if (entry?.sessionId) activeSessIds.add(entry.sessionId);
    }
    for (const q of this.taskQueue) {
      if (q?.session?.id) activeSessIds.add(q.session.id);
    }

    const targets = [];
    for (const sid of requestedIds) {
      this.#assertSessionMutableOrReadable(sid, 'task.retrySubtaskBatch');
      const s = this.db.getSession(sid);
      if (!s) continue;
      const role = s.sessionRole || s.sessionHierarchy?.role || 'main';
      if (role !== 'subtask') continue;
      if (activeSessIds.has(s.id)) continue;
      const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
      if (h.executionStatus === 'running' || h.reviewStatus === 'running') continue;
      targets.push(s);
    }

    if (targets.length === 0) {
      throw new Error('相关子任务均已在执行或排队中，请勿重复继续');
    }
    if (targets.length === 1) {
      return this.retrySubtask(targets[0].id, {
        customNote,
        reviewerPluginId,
        executionPolicy,
        triggeredFromMainSession: mainSession.id !== targets[0].id ? mainSession.id : null,
        triggerDisplayPrompt
      });
    }

    if (mainSession.workspacePath && mainSession.workspacePath !== this.workspace.getRoot()) {
      const switchedRoot = this.workspace.setRoot(mainSession.workspacePath, { createIfMissing: false });
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { rootDir: switchedRoot, action: 'root_changed' });
    }

    if (executionPolicy) {
      this.permissionGuard?.setSessionExecutionPolicy?.(mainSession.id, executionPolicy);
    }

    const reqConc = Number(concurrency);
    const effectiveConcurrency =
      Number.isFinite(reqConc) && reqConc >= 1
        ? Math.max(1, Math.min(8, Math.round(reqConc)))
        : Math.max(1, Math.min(8, Math.round(Number(this.maxConcurrency) || 2)));

    const mainMessages = this.db.listMessages(mainSession.id, 60);
    const allSessions = this.db.listSessions();
    const targetIdSet = new Set(targets.map((t) => t.id));
    const existingReviewSession =
      allSessions.find(
        (s) =>
          (s.sessionRole || s.sessionHierarchy?.role) === 'review' &&
          (s.parentSessionId === mainSession.id || targetIdSet.has(s.parentSessionId || s.sessionHierarchy?.parentSessionId))
      ) || null;

    let inferredReviewer = null;
    if (reviewerPluginId !== undefined) {
      inferredReviewer = reviewerPluginId ? String(reviewerPluginId).trim() : null;
    } else {
      const orchMsg = [...mainMessages].reverse().find((m) => m.metadata?.orchestration?.reviewerPluginId);
      const candReviewer =
        orchMsg?.metadata?.orchestration?.reviewerPluginId || existingReviewSession?.activePluginId || null;
      if (candReviewer && this.#isPluginRunnable(candReviewer)) {
        inferredReviewer = candReviewer;
      }
    }
    const targetReviewer = inferredReviewer && this.#isPluginRunnable(inferredReviewer) ? inferredReviewer : null;

    const distinctWorkerIds = [...new Set(targets.map((t) => t.activePluginId || 'dsh'))];
    const workerNames = new Map();
    for (const wid of distinctWorkerIds) {
      const { pluginRecord } = this.#resolveRunningPlugin(wid);
      this.#assertPluginEndpointAllowed(wid, mainSession.id);
      workerNames.set(wid, pluginRecord?.name || wid);
    }
    if (targetReviewer) {
      this.#resolveRunningPlugin(targetReviewer);
      this.#assertPluginEndpointAllowed(targetReviewer, mainSession.id);
    }

    const primaryWorkerPluginId = distinctWorkerIds[0] || 'dsh';
    const batchTaskId = `task-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const noteText = String(customNote || '').trim();

    const mainUserMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: mainSession.id,
      taskId: batchTaskId,
      pluginId: primaryWorkerPluginId,
      role: 'user',
      content: triggerDisplayPrompt || noteText || '继续',
      metadata: { retryPrompt: true, resumeFromMain: true, batchResume: true }
    });
    const mainSysMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: mainSession.id,
      taskId: batchTaskId,
      pluginId: primaryWorkerPluginId,
      role: 'handoff',
      content: [
        `▶ 已并行接续 ${targets.length} 个被打断的子会话（并发上限 ${effectiveConcurrency}x${targetReviewer ? `，全部完成后由 ${targetReviewer} 统一集成验收` : ''}），跳过重复规划，直接从当前进度继续执行：`,
        ...targets.map((s) => `- ${s.title}`)
      ].join('\n'),
      metadata: {
        kind: 'subtask_batch_resume_started',
        resumedSessionIds: targets.map((s) => s.id),
        resumedCount: targets.length,
        concurrency: effectiveConcurrency
      }
    });

    const resumedItems = [];
    for (const sub of targets) {
      const h = sub.sessionHierarchy || sub.sharedContext?.sessionHierarchy || {};
      const nextRetryCount = Number(h.retryCount || 0) + 1;
      const wasCancelled = h.executionStatus === 'cancelled' || h.reviewStatus === 'cancelled';
      const workerPluginId = sub.activePluginId || 'dsh';
      const originBatchTaskId = h.originBatchTaskId || h.taskId || batchTaskId;
      const updatedSub =
        this.#updateSessionHierarchy(sub.id, {
          executionStatus: 'running',
          reviewStatus: targetReviewer ? 'pending' : 'none',
          seenAfterReview: false,
          collapsedToDrawer: false,
          retryCount: nextRetryCount,
          lastRetryAt: now,
          originBatchTaskId,
          taskId: batchTaskId
        }) || sub;

      this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: updatedSub.id,
        taskId: batchTaskId,
        pluginId: workerPluginId,
        role: 'user',
        content: `${wasCancelled ? '▶ 继续恢复执行' : `第 ${nextRetryCount} 次重试恢复`}子任务「${updatedSub.title}」${noteText ? `\n补充说明：${noteText}` : ''}`,
        metadata: {
          retryPrompt: true,
          retryAttempt: nextRetryCount,
          resumedFromCancelled: wasCancelled,
          batchResume: true,
          originalGoal: updatedSub.goal
        }
      });

      resumedItems.push({
        subSession: updatedSub,
        workerPluginId,
        workerName: workerNames.get(workerPluginId) || workerPluginId,
        nextRetryCount,
        wasCancelled,
        wasNeedsFix: h.reviewStatus === 'needs_fix',
        checkpoint: sub.sharedContext?.interruptedCheckpoint || null,
        originBatchTaskId
      });
    }

    const task = this.db.createTask({
      id: batchTaskId,
      sessionId: mainSession.id,
      pluginId: primaryWorkerPluginId,
      prompt: triggerDisplayPrompt || noteText || '继续',
      status: 'running',
      progressPct: 10
    });

    const controller = new AbortController();
    this.activeControllers.set(batchTaskId, {
      controller,
      pluginId: primaryWorkerPluginId,
      pluginIds: new Set([...distinctWorkerIds, targetReviewer].filter(Boolean)),
      sessionId: mainSession.id
    });

    this.#scheduleTaskExecution({
      task,
      session: mainSession,
      controller,
      startedPayload: {
        sessionId: mainSession.id,
        task,
        userMessage: mainUserMsg,
        handoffMessage: mainSysMsg
      },
      runFn: () =>
        this.#executeRetrySubtaskBatchLoop({
          task,
          mainSession,
          resumedItems,
          reviewerPluginId: targetReviewer,
          effectiveConcurrency,
          customNote: noteText,
          controller
        })
    });

    return {
      started: true,
      role: 'batch_subtasks',
      task,
      session: mainSession,
      mainSession,
      reviewerPluginId: targetReviewer,
      resumedSessions: resumedItems.map((it) => it.subSession),
      userMessage: mainUserMsg,
      handoffMessage: mainSysMsg
    };
  }

  async #executeRetryReviewLoop({
    task,
    reviewSession,
    parentSubtask = null,
    mainSession,
    reviewerPluginId,
    customNote = '',
    retryAttempt = 1,
    mirrorMainTaskLifecycle = false,
    controller
  }) {
    const startMs = Date.now();
    try {
      const sourceSession = parentSubtask || mainSession;
      const recent = this.db.listMessages(sourceSession.id, 12).filter((m) => m.role === 'assistant');
      const latestOutputs =
        recent
          .slice(-3)
          .map(
            (m) =>
              `[${m.pluginId}]: ${truncateTextToTokenBudget(String(m.content || ''), 1600, { mode: 'head_tail', label: `${m.pluginId} 输出` })}`
          )
          .join('\n\n') || '（暂无前序输出）';
      const touchedList =
        (sourceSession.sharedContext?.touchedFiles || mainSession.sharedContext?.touchedFiles || [])
          .map((f) => `- ${f.path} (${f.action || 'modified'} by ${f.pluginId || 'worker'})`)
          .join('\n') ||
        this.#collectWorkspaceFilePaths(40).map((p) => `- ${p}`).join('\n') ||
        '- 暂无变更文件';

      const reviewPrompt = [
        `你当前担任【第三方验收 Agent（${reviewerPluginId}）】。这是对验收会话「${reviewSession.title}」的第 ${retryAttempt} 次重试复验，请基于最新工作区代码给出明确验收结论（通过 / 需修复）。`,
        `任务目标：${sourceSession.sharedContext?.goal || sourceSession.goal || ''}`,
        customNote ? `用户补充要求：${customNote}` : '',
        `前序执行产出：\n${latestOutputs}`,
        `工作区文件清单：\n${touchedList}`,
        '请在最终回复末尾简明概括本项目已落地的粗略实现方案与验收结论，勿将读取文件/截断重试等过程独白混入最终结论。'
      ]
        .filter(Boolean)
        .join('\n\n');

      const reviewRes = await this.#runStageWithTransientRetry(
        {
          task,
          session: reviewSession,
          pluginId: reviewerPluginId,
          stageRole: 'reviewer_verify',
          stageLabel: `重试验收 (${reviewerPluginId})`,
          stagePrompt: reviewPrompt,
          progressStart: 15,
          progressEnd: 95,
          orchestration: null,
          allowManualReview: false,
          mirrorProgressSessionId: mainSession.id,
          controller
        },
        controller
      );

      const verdict = this.#evaluateReviewVerdict(reviewRes.finalContent);
      const reviewedAt = Date.now();
      const updatedReviewSession =
        this.#updateSessionHierarchy(reviewSession.id, {
          executionStatus: 'completed',
          reviewStatus: verdict,
          completedAt: reviewedAt
        }) || reviewRes.updatedSession;

      if (parentSubtask) {
        parentSubtask =
          this.#updateSessionHierarchy(parentSubtask.id, {
            reviewStatus: verdict,
            completedAt: reviewedAt,
            seenAfterReview: false,
            collapsedToDrawer: false
          }) || parentSubtask;
      }

      let finalLaunchTargets = [];
      const sameWorkspace =
        !mainSession.workspacePath ||
        normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (verdict === 'passed' && sameWorkspace && typeof this.workspace.ensureDeliverableLaunchers === 'function') {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: reviewerPluginId,
          touchedFiles: mainSession.sharedContext?.touchedFiles || [],
          allowAutoGenerate: false
        });
        finalLaunchTargets = ensured.launchTargets || [];
      }

      if (mainSession.id !== reviewSession.id) {
        const retrySummaryContent = buildProjectEndSummary({
          title: `验收会话重试完成（${updatedReviewSession.title}）：${verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}`,
          goal: sourceSession.sharedContext?.goal || sourceSession.goal || sourceSession.title,
          processText: `由 ${reviewerPluginId} 完成第 ${retryAttempt} 次重试复验`,
          implementationSources: [
            ...recent.slice(-2).map((m) => m.content),
            reviewRes.cleanFinalContent || reviewRes.finalContent
          ],
          reviewText: reviewRes.cleanFinalContent || reviewRes.finalContent,
          touchedFiles: sourceSession.sharedContext?.touchedFiles || mainSession.sharedContext?.touchedFiles || [],
          verdict,
          preferIssues: verdict !== 'passed',
          footerHint: `完整复验过程已保存至子级验收会话「${updatedReviewSession.title}」。`
        });
        const mainMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: reviewerPluginId,
          role: 'assistant',
          content: retrySummaryContent,
          metadata: {
            orchestrationStage: verdict === 'passed' && finalLaunchTargets.length > 0 ? 'orchestration_summary' : 'reviewer_verify',
            orchestrationStageLabel: `重试验收 (${reviewerPluginId})`,
            structuredSummary: true,
            reviewVerdict: verdict,
            retryRecovered: true,
            recoveredSessionId: updatedReviewSession.id,
            launchTargets: finalLaunchTargets,
            usage: reviewRes.usage,
            latencyMs: reviewRes.latencyMs,
            jumpSessionId: updatedReviewSession.id,
            jumpSessionRole: 'review',
            jumpSessionTitle: updatedReviewSession.title
          }
        });
        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'reviewer_verify',
          pluginId: reviewerPluginId,
          message: mainMsg,
          session: mainSession
        });
      }

      const latencyMs = Date.now() - startMs;
      if (verdict !== 'passed') {
        this.db.updateTask(task.id, { promptTokens: reviewRes.usage?.promptTokens || 0, completionTokens: reviewRes.usage?.completionTokens || 0, costUsd: reviewRes.usage?.costUsd || 0 });
        throw Object.assign(new Error('独立验收未通过，请修复后复验'), {
          code: 'REVIEW_REJECTED',
          _failureKind: 'needs_fix',
          _reviewContent: reviewRes.finalContent || ''
        });
      }
      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: buildCompactTaskResultSummary(reviewRes.cleanFinalContent || reviewRes.finalContent),
        promptTokens: reviewRes.usage?.promptTokens || 0,
        completionTokens: reviewRes.usage?.completionTokens || 0,
        costUsd: reviewRes.usage?.costUsd || 0,
        latencyMs
      });

      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: updatedReviewSession.id,
        task: completedTask,
        message: reviewRes.assistantMsg,
        session: updatedReviewSession
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updatedReviewSession });
      if (parentSubtask) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: parentSubtask });
      if (mainSession.id !== updatedReviewSession.id) {
        if (mirrorMainTaskLifecycle) {
          this.emitEvent?.(EVENTS.TASK_COMPLETED, {
            sessionId: mainSession.id,
            task: { ...completedTask, sessionId: mainSession.id },
            message: null,
            session: mainSession
          });
        }
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
      }
    } catch (err) {
      const isCancelled = controller.signal.aborted || err?.name === 'AbortError';
      const nextStatus = isCancelled ? 'cancelled' : 'failed';
      const updRev = this.#updateSessionHierarchy(reviewSession.id, {
        executionStatus: nextStatus,
        reviewStatus: nextStatus,
        completedAt: Date.now()
      });
      if (parentSubtask) {
        const updParent = this.#updateSessionHierarchy(parentSubtask.id, {
          reviewStatus: nextStatus,
          collapsedToDrawer: false
        });
        if (updParent) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updParent });
      }
      if (updRev) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updRev });
      this.#handleTaskFailure(task, reviewSession, err, controller, startMs);
      if (mirrorMainTaskLifecycle && mainSession.id !== reviewSession.id) {
        this.emitEvent?.(isCancelled ? EVENTS.TASK_CANCELLED : EVENTS.TASK_FAILED, {
          sessionId: mainSession.id,
          task: { id: task.id, sessionId: mainSession.id, status: nextStatus },
          error: err?.message || ''
        });
      }
      if (!isCancelled) {
        await this.#emitAssistantReviewFailureReport({
          targetSessions: [reviewSession, mainSession],
          taskId: task.id,
          reviewerPluginId,
          subjectTitle: reviewSession.title,
          failureKind: err?._failureKind || 'failed',
          errorMessage: err?.message || '',
          reviewContent: err?._reviewContent || '',
          touchedFiles: mainSession.sharedContext?.touchedFiles || [],
          jumpSession: reviewSession
        });
      }
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  async #executeRetrySubtaskLoop({
    task,
    subSession,
    mainSession,
    workerPluginId,
    reviewerPluginId = null,
    existingReviewSession = null,
    retryPrompt,
    mainUserOrig = '',
    retryAttempt = 1,
    mirrorMainTaskLifecycle = false,
    controller
  }) {
    const startMs = Date.now();
    const aggUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
    const addUsage = (u) => {
      if (!u) return;
      aggUsage.promptTokens += u.promptTokens || 0;
      aggUsage.completionTokens += u.completionTokens || 0;
      aggUsage.costUsd += u.costUsd || 0;
    };

    try {
      const workerRes = await this.#runStageWithTransientRetry(
        {
          task,
          session: subSession,
          pluginId: workerPluginId,
          stageRole: 'worker_exec',
          stageLabel: `子任务重试恢复 (${workerPluginId})`,
          stagePrompt: retryPrompt,
          progressStart: 12,
          progressEnd: reviewerPluginId ? 68 : 94,
          orchestration: null,
          allowManualReview: !reviewerPluginId,
          mirrorProgressSessionId: mainSession.id,
          controller
        },
        controller
      );
      addUsage(workerRes.usage);
      subSession = workerRes.updatedSession || subSession;

      let touchedFiles = Array.isArray(workerRes.touchedFiles) ? workerRes.touchedFiles : [];
      if (touchedFiles.length > 0 && mainSession.id !== subSession.id) {
        mainSession = this.sharedContextStore.updateContext(mainSession.id, {
          addTouchedFiles: touchedFiles
        });
        const sameWs =
          !mainSession.workspacePath ||
          normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
        if (sameWs) {
          for (const tf of touchedFiles) {
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              sessionId: mainSession.id,
              pluginId: tf.pluginId || workerPluginId,
              path: tf.path,
              action: tf.action || 'modified'
            });
          }
        }
      }

      const workerDoneAt = Date.now();
      subSession =
        this.#updateSessionHierarchy(subSession.id, {
          executionStatus: 'completed',
          completedAt: workerDoneAt,
          reviewStatus: reviewerPluginId ? 'running' : 'none',
          seenAfterReview: false,
          collapsedToDrawer: false
        }) || subSession;

      let reviewSession = existingReviewSession;
      let finalReviewStatus = reviewerPluginId ? 'running' : 'none';
      let reviewErrorMessage = '';

      if (reviewerPluginId) {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const subHier = subSession.sessionHierarchy || {};
        if (!reviewSession) {
          reviewSession = this.#createChildHierarchySession({
            parentSession: subSession,
            rootSession: mainSession,
            role: 'review',
            title: `验收 · ${subSession.title.slice(0, 24)}`,
            goal: `第三方模型（${reviewerPluginId}）对重试恢复的子会话「${subSession.title}」执行质量验收`,
            pluginId: reviewerPluginId,
            taskId: task.id,
            sliceIndex: subHier.sliceIndex ?? null,
            sliceTotal: subHier.sliceTotal ?? null,
            focus: subHier.focus || '重试恢复验收',
            isConcurrent: Boolean(subHier.isConcurrent),
            reviewStatus: 'running'
          });
        } else {
          reviewSession =
            this.#updateSessionHierarchy(reviewSession.id, {
              executionStatus: 'running',
              reviewStatus: 'running',
              collapsedToDrawer: false
            }) || reviewSession;
        }

        const touchedList =
          touchedFiles.map((f) => `- ${f.path} (${f.action || 'modified'} by ${f.pluginId || workerPluginId})`).join('\n') ||
          this.#collectWorkspaceFilePaths(40).map((p) => `- ${p}`).join('\n') ||
          '- 暂无显式文件变更记录';

        const reviewPrompt = [
          `你当前担任【第三方验收 Agent（${reviewerPluginId}）】，请对重试恢复的子任务「${subSession.title}」执行独立质量验收，并明确给出结论（通过 / 需修复）。`,
          mainUserOrig ? `用户原始需求：${clipWithTail(mainUserOrig, 1200, 400)}` : '',
          `子任务目标：${subSession.sharedContext?.goal || subSession.goal || subSession.title}`,
          `重试恢复产出（第 ${retryAttempt} 次）：\n${clipWithTail(workerRes.finalContent, 2400, 900)}`,
          `工作区文件清单：\n${touchedList}`
        ]
          .filter(Boolean)
          .join('\n\n');

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: reviewSession.id,
          taskId: task.id,
          pluginId: reviewerPluginId,
          role: 'user',
          content: reviewPrompt,
          metadata: { parentSessionId: subSession.id, rootSessionId: mainSession.id, retryReview: true }
        });

        try {
          const revRes = await this.#runStageWithTransientRetry(
            {
              task,
              session: reviewSession,
              pluginId: reviewerPluginId,
              stageRole: 'reviewer_verify',
              stageLabel: `验收 Agent 复验 (${reviewerPluginId})`,
              stagePrompt: reviewPrompt,
              progressStart: 70,
              progressEnd: 96,
              orchestration: null,
              allowManualReview: false,
              mirrorProgressSessionId: mainSession.id,
              controller
            },
            controller
          );
          addUsage(revRes.usage);
          const verdict = this.#evaluateReviewVerdict(revRes.finalContent);
          finalReviewStatus = verdict;
          const revDoneAt = Date.now();
          reviewSession =
            this.#updateSessionHierarchy(reviewSession.id, {
              executionStatus: 'completed',
              reviewStatus: verdict,
              completedAt: revDoneAt
            }) || reviewSession;
          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              reviewStatus: verdict,
              completedAt: revDoneAt,
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;

          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: subSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'handoff',
            content: `第三方模型（${reviewerPluginId}）已完成重试后复验，结论：【${verdict === 'passed' ? '通过' : '需修复'}】。详情见验收会话「${reviewSession.title}」。`,
            metadata: {
              kind: 'review_completed',
              reviewVerdict: verdict,
              jumpSessionId: reviewSession.id,
              jumpSessionRole: 'review',
              jumpSessionTitle: reviewSession.title
            }
          });
          if (verdict === 'needs_fix') {
            await this.#emitAssistantReviewFailureReport({
              targetSessions: [reviewSession, mainSession],
              taskId: task.id,
              reviewerPluginId,
              workerPluginId,
              subjectTitle: subSession.title,
              failureKind: 'needs_fix',
              errorMessage: '复验结论为需修复',
              reviewContent: revRes.finalContent || '',
              touchedFiles,
              jumpSession: reviewSession
            });
          }
        } catch (revErr) {
          if (controller.signal.aborted || revErr?.name === 'AbortError') {
            if (reviewSession && this.db.getSession(reviewSession.id)) {
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'cancelled',
                reviewStatus: 'cancelled',
                completedAt: Date.now()
              });
            }
            this.#updateSessionHierarchy(subSession.id, {
              reviewStatus: 'cancelled',
              collapsedToDrawer: false
            });
            throw revErr;
          }
          // Preserve completed worker code even if reviewer network call fails
          finalReviewStatus = 'failed';
          reviewErrorMessage = String(revErr?.message || '').trim();
          const revFailAt = Date.now();
          if (reviewSession && this.db.getSession(reviewSession.id)) {
            reviewSession =
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'failed',
                reviewStatus: 'failed',
                completedAt: revFailAt
              }) || reviewSession;
            this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: reviewSession.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'alert',
              content: `复验 Agent [${reviewerPluginId}] 执行失败：${revErr.message}`,
              metadata: { code: revErr.code || 'REVIEW_ERROR' }
            });
          }
          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              reviewStatus: 'failed',
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;
          await this.#emitAssistantReviewFailureReport({
            targetSessions: [reviewSession, mainSession],
            taskId: task.id,
            reviewerPluginId,
            workerPluginId,
            subjectTitle: subSession.title,
            failureKind: 'failed',
            errorMessage: revErr?.message || '',
            touchedFiles,
            jumpSession: reviewSession
          });
        }
      }

      // Refresh main deliverables & build updated launchTargets
      let finalLaunchTargets = [];
      let mergedMainTouched = mainSession.sharedContext?.touchedFiles || touchedFiles;
      const sameMainWorkspace =
        !mainSession.workspacePath ||
        normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (sameMainWorkspace && typeof this.workspace.ensureDeliverableLaunchers === 'function') {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: workerPluginId,
          touchedFiles: mergedMainTouched,
          allowAutoGenerate: true
        });
        finalLaunchTargets = ensured.launchTargets || [];
        if (Array.isArray(ensured.generatedFiles) && ensured.generatedFiles.length > 0) {
          mergedMainTouched = this.#mergeTouchedFileLists(mergedMainTouched, ensured.generatedFiles);
          if (mainSession.id !== subSession.id) {
            mainSession = this.sharedContextStore.updateContext(mainSession.id, {
              addTouchedFiles: ensured.generatedFiles
            });
          }
          for (const gf of ensured.generatedFiles) {
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              sessionId: mainSession.id,
              pluginId: gf.pluginId || workerPluginId,
              path: gf.path,
              action: gf.action
            });
          }
        }
      }

      if (mainSession.id !== subSession.id) {
        const siblings = this.db
          .listSessions()
          .filter(
            (s) =>
              s.sessionRole === 'subtask' &&
              (s.parentSessionId === mainSession.id || s.sessionHierarchy?.rootSessionId === mainSession.id)
          );
        const totalSubtasks = siblings.length;
        const completedCount = siblings.filter((s) => s.sessionHierarchy?.executionStatus === 'completed').length;
        const passedCount = siblings.filter((s) => s.sessionHierarchy?.reviewStatus === 'passed').length;
        const needsFixCount = siblings.filter((s) => s.sessionHierarchy?.reviewStatus === 'needs_fix').length;
        const stillFailedCount = siblings.filter((s) => {
          const h = s.sessionHierarchy || {};
          return h.executionStatus === 'failed' || h.reviewStatus === 'failed';
        }).length;

        const progressHint =
          totalSubtasks > 0
            ? `；主会话全部子任务已完成 ${completedCount}/${totalSubtasks}${passedCount > 0 ? `（通过 ${passedCount}` : ''}${needsFixCount > 0 ? `，需修复 ${needsFixCount}` : ''}${stillFailedCount > 0 ? `，仍失败 ${stillFailedCount}` : ''}${passedCount > 0 ? '）' : ''}`
            : '';
        const recoverySummaryContent = buildProjectEndSummary({
          title: `子任务重试恢复完成（${subSession.title} · 第 ${retryAttempt} 次重试）`,
          goal: subSession.sharedContext?.goal || subSession.goal || subSession.title,
          processText: `${workerPluginId} 编码完成${reviewerPluginId ? ` → ${reviewerPluginId} 复验${finalReviewStatus === 'passed' ? '通过' : finalReviewStatus === 'needs_fix' ? '需修复' : '异常'}` : ''}${progressHint}`,
          implementationSources: [
            workerRes.cleanFinalContent || workerRes.finalContent,
            reviewRes?.cleanFinalContent || reviewRes?.finalContent || ''
          ],
          reviewText: reviewRes?.cleanFinalContent || reviewRes?.finalContent || '',
          touchedFiles: touchedFiles.length > 0 ? touchedFiles : mergedMainTouched,
          verdict: reviewerPluginId ? finalReviewStatus : null,
          statusText: !reviewerPluginId ? '重试恢复已完成' : '',
          preferIssues: finalReviewStatus === 'needs_fix'
        });

        const targetJumpSess = reviewSession || subSession;
        const mainRecoveryMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: reviewerPluginId && finalReviewStatus !== 'failed' ? reviewerPluginId : workerPluginId,
          role: 'assistant',
          content: recoverySummaryContent,
          metadata: {
            orchestrationStage: 'orchestration_summary',
            orchestrationStageLabel: '子任务重试恢复 · 完成',
            structuredSummary: true,
            retryRecovered: true,
            recoveredSessionId: subSession.id,
            touchedFiles: touchedFiles.length > 0 ? touchedFiles : mergedMainTouched,
            launchTargets: finalLaunchTargets,
            usage: aggUsage,
            latencyMs: Date.now() - startMs,
            reviewVerdict: finalReviewStatus === 'none' ? undefined : finalReviewStatus,
            failed: finalReviewStatus === 'failed' || finalReviewStatus === 'needs_fix',
            jumpSessionId: targetJumpSess.id,
            jumpSessionRole: reviewSession ? 'review' : 'subtask',
            jumpSessionTitle: targetJumpSess.title
          }
        });
        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'orchestration_summary',
          pluginId: workerPluginId,
          message: mainRecoveryMsg,
          session: mainSession
        });
      }

      const latencyMs = Date.now() - startMs;
      if (reviewerPluginId && finalReviewStatus !== 'passed') {
        this.db.updateTask(task.id, { promptTokens: aggUsage.promptTokens, completionTokens: aggUsage.completionTokens, costUsd: aggUsage.costUsd });
        const errText =
          finalReviewStatus === 'failed'
            ? `编码 Agent [${workerPluginId}] 已完成，但复验 Agent [${reviewerPluginId}] 异常：${reviewErrorMessage || '验收未能完成'}（无需重跑编码，请直接重试左侧「验收」子会话）`
            : `编码 Agent [${workerPluginId}] 已完成，但复验 Agent [${reviewerPluginId}] 判定需修复，请查看验收会话与需求助手报告`;
        throw Object.assign(new Error(errText), { code: 'REVIEW_REJECTED' });
      }
      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: `子任务重试恢复完成：${subSession.title}`,
        promptTokens: aggUsage.promptTokens,
        completionTokens: aggUsage.completionTokens,
        costUsd: aggUsage.costUsd,
        latencyMs
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: workerPluginId,
        sessionId: subSession.id,
        action: 'task.retrySubtaskCompleted',
        severity: 'info',
        detail: {
          taskId: task.id,
          mainSessionId: mainSession.id,
          retryAttempt,
          reviewStatus: finalReviewStatus,
          launchTargetCount: finalLaunchTargets.length,
          latencyMs
        }
      });

      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: subSession.id,
        task: completedTask,
        message: workerRes.assistantMsg,
        session: subSession
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: subSession });
      if (reviewSession) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: reviewSession });
      if (mainSession.id !== subSession.id) {
        if (mirrorMainTaskLifecycle) {
          this.emitEvent?.(EVENTS.TASK_COMPLETED, {
            sessionId: mainSession.id,
            task: { ...completedTask, sessionId: mainSession.id },
            message: null,
            session: mainSession
          });
        }
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
      }
    } catch (err) {
      const isCancelled = controller.signal.aborted || err?.name === 'AbortError';
      const failStatus = isCancelled ? 'cancelled' : 'failed';
      const updatedSub =
        this.#updateSessionHierarchy(subSession.id, {
          executionStatus: failStatus,
          reviewStatus: failStatus,
          completedAt: Date.now(),
          seenAfterReview: false,
          collapsedToDrawer: false
        }) || subSession;

      if (mainSession.id !== subSession.id) {
        const failCard = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: workerPluginId,
          role: 'assistant',
          content: isCancelled
            ? `### 子会话「${updatedSub.title}」已在当前进度暂停\n- 已自动保留截至打断时的工作区文件与进度，可点击下方「▶ 从当前进度继续」或直接输入“继续”接续执行。`
            : `### 子会话「${updatedSub.title}」第 ${retryAttempt} 次重试失败\n- 失败原因：${err.message}\n- 可直接点击下方「↻ 重试恢复」再次尝试，或进入子会话排查。`,
          metadata: {
            orchestrationStage: 'worker_exec',
            orchestrationStageLabel: isCancelled ? `续跑 (${workerPluginId}) · 已停止` : `重试恢复 (${workerPluginId}) · 异常`,
            failed: !isCancelled,
            interrupted: isCancelled,
            jumpSessionId: updatedSub.id,
            jumpSessionRole: 'subtask',
            jumpSessionTitle: updatedSub.title
          }
        });
        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'worker_exec',
          pluginId: workerPluginId,
          message: failCard,
          session: mainSession
        });
      }

      if (updatedSub) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updatedSub });
      this.#handleTaskFailure(task, updatedSub, err, controller, startMs);
      if (mirrorMainTaskLifecycle && mainSession.id !== subSession.id) {
        this.emitEvent?.(isCancelled ? EVENTS.TASK_CANCELLED : EVENTS.TASK_FAILED, {
          sessionId: mainSession.id,
          task: { id: task.id, sessionId: mainSession.id, status: failStatus },
          error: err?.message || ''
        });
      }
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  async #executeRetrySubtaskBatchLoop({
    task,
    mainSession,
    resumedItems = [],
    reviewerPluginId = null,
    effectiveConcurrency = 2,
    customNote = '',
    controller
  }) {
    const startMs = Date.now();
    const aggUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
    const addUsage = (u) => {
      if (!u) return;
      aggUsage.promptTokens += u.promptTokens || 0;
      aggUsage.completionTokens += u.completionTokens || 0;
      aggUsage.costUsd += u.costUsd || 0;
    };

    try {
      const mainMessages = this.db.listMessages(mainSession.id, 60);
      const mainUserOrig =
        mainMessages.find((m) => m.role === 'user' && !m.metadata?.retryPrompt)?.content ||
        mainSession.sharedContext?.goal ||
        mainSession.goal ||
        '';

      const initialWorkspaceFiles = this.#collectWorkspaceFilePaths(60);
      const mainTouchedPaths = (mainSession.sharedContext?.touchedFiles || []).map((f) => f?.path).filter(Boolean);
      const mergedKnownFiles = [...new Set([...initialWorkspaceFiles, ...mainTouchedPaths])];
      const hasRunnableEntry = mergedKnownFiles.some((p) =>
        /(^|\/)(index\.html|package\.json|app\.py|main\.py|server\.js|.*\.(pptx?|pdf|docx?))$/i.test(p)
      );

      let allWorkerTouchedFiles = Array.isArray(mainSession.sharedContext?.touchedFiles)
        ? [...mainSession.sharedContext.touchedFiles]
        : [];
      const outcomes = new Array(resumedItems.length);
      const noteText = String(customNote || '').trim();
      const batchTotal = resumedItems.length;

      await this.#runWithConcurrency(resumedItems, effectiveConcurrency, async (item, idx) => {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        let subSession = item.subSession;
        const { workerPluginId, workerName, nextRetryCount, wasCancelled, wasNeedsFix, checkpoint } = item;

        const subMessages = this.db.listMessages(subSession.id, 40);
        const originalUserMsg = subMessages.find((m) => m.role === 'user' && !m.metadata?.retryPrompt);
        const originalTaskText = String(
          originalUserMsg?.content || subSession.sharedContext?.goal || subSession.goal || subSession.title || ''
        ).trim();
        const previousFailureAlerts = subMessages
          .filter((m) => m.role === 'alert')
          .slice(-2)
          .map((m) => String(m.content || '').trim())
          .filter(Boolean);
        if (wasNeedsFix) {
          previousFailureAlerts.push('上次验收存在待修复项，请核查工作区实现并补齐修复。');
        }
        const checkpointBlock = this.#formatCheckpointPromptBlock(checkpoint);

        const retryPrompt = [
          wasCancelled
            ? `【被打断子任务 · 并行断点续跑（共 ${batchTotal} 路并行，第 ${nextRetryCount} 次）】你当前担任子 Agent（${workerName} / ${workerPluginId}），请直接承接上次被打断时的已有进度继续完成剩余工作。`
            : `【失败子任务并行恢复（共 ${batchTotal} 路并行，第 ${nextRetryCount} 次）】你当前担任子 Agent（${workerName} / ${workerPluginId}），请接力完成此前中断或待修复的子任务。`,
          mainUserOrig ? `主会话用户原始需求：\n${clipWithTail(mainUserOrig, 1200, 400)}` : '',
          originalTaskText ? `本子任务原定目标与分工：\n${clipWithTail(originalTaskText, 2200, 700)}` : '',
          checkpointBlock,
          previousFailureAlerts.length > 0 ? `此前异常/待修复记录：\n${previousFailureAlerts.join('\n')}` : '',
          `当前工作区已有文件（请先检查现有进度，保留并兼容其他并行分片已完成的有效实现，严禁破坏或覆盖其他分片负责的文件）：\n${mergedKnownFiles.map((p) => `- ${p}`).join('\n') || '- 暂无文件'}`,
          hasRunnableEntry
            ? '【并发续跑隔离要求】请仅修改本分片职责范围内的缺失或未生效代码，严禁改写其他并行分片的文件；严禁读取或探测 IDE 内部数据库（*.sqlite）、日志目录或其他分片会话记录；若本分片未分配 `package.json`，请勿重复执行全局 `npm install`。'
            : wasCancelled
            ? '【并发断点续跑要求】严禁从零推倒重来：请先核查工作区已生成文件与上述打断前进度，仅补齐本分片尚未完成的部分，严禁改写其他分片文件或探测 IDE 内部数据库（*.sqlite）/日志目录。'
            : '注意：请在完成本分片模块的同时协同确保工作区具备可直接打开或运行的交付入口，严禁改写其他并行分片负责的文件。',
          noteText ? `用户补充要求：${noteText}` : ''
        ]
          .filter(Boolean)
          .join('\n\n');

        const stageLabel = `并行续跑 #${idx + 1}/${batchTotal} (${workerPluginId})`;
        let workerRes;
        try {
          workerRes = await this.#runStageWithTransientRetry(
            {
              task,
              session: subSession,
              pluginId: workerPluginId,
              stageRole: 'worker_exec',
              stageLabel,
              stagePrompt: retryPrompt,
              progressStart: 12,
              progressEnd: reviewerPluginId ? 74 : 95,
              orchestration: null,
              allowManualReview: !reviewerPluginId,
              mirrorProgressSessionId: mainSession.id,
              controller
            },
            controller
          );
        } catch (err) {
          if (controller.signal.aborted || err?.name === 'AbortError') {
            if (subSession && this.db.getSession(subSession.id)) {
              this.#updateSessionHierarchy(subSession.id, {
                executionStatus: 'cancelled',
                reviewStatus: reviewerPluginId ? 'cancelled' : 'none',
                completedAt: Date.now(),
                collapsedToDrawer: false
              });
            }
            throw err;
          }
          const failedAt = Date.now();
          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              executionStatus: 'failed',
              reviewStatus: 'failed',
              completedAt: failedAt,
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;
          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: subSession.id,
            taskId: task.id,
            pluginId: workerPluginId,
            role: 'alert',
            content: `并行续跑子任务 [${workerPluginId}] 执行失败：${err.message}`,
            metadata: { code: err.code || 'TASK_ERROR' }
          });
          const failMsg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: workerPluginId,
            role: 'assistant',
            content: `### 子会话「${subSession.title}」续跑异常\n- 失败原因：${err.message}\n- 该并发子任务已保持展开标红提醒，可点击下方按钮进入子会话排查。`,
            metadata: {
              orchestrationStage: 'worker_exec',
              orchestrationStageLabel: `${stageLabel} · 异常`,
              failed: true,
              jumpSessionId: subSession.id,
              jumpSessionRole: 'subtask',
              jumpSessionTitle: subSession.title
            }
          });
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'worker_exec',
            pluginId: workerPluginId,
            message: failMsg,
            session: this.db.getSession(mainSession.id) || mainSession
          });
          outcomes[idx] = { status: 'failed', subSession, error: err.message, workerPluginId };
          return;
        }

        addUsage(workerRes.usage);
        subSession = workerRes.updatedSession || subSession;
        const touchedFiles = Array.isArray(workerRes.touchedFiles) ? workerRes.touchedFiles : [];
        if (touchedFiles.length > 0) {
          allWorkerTouchedFiles = this.#mergeTouchedFileLists(allWorkerTouchedFiles, touchedFiles);
          mainSession = this.sharedContextStore.updateContext(mainSession.id, {
            addTouchedFiles: touchedFiles
          });
          const sameWs =
            !mainSession.workspacePath ||
            normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
          if (sameWs) {
            for (const tf of touchedFiles) {
              this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
                rootDir: this.workspace.getRoot(),
                sessionId: mainSession.id,
                pluginId: tf.pluginId || workerPluginId,
                path: tf.path,
                action: tf.action || 'modified'
              });
            }
          }
        }

        subSession =
          this.#updateSessionHierarchy(subSession.id, {
            executionStatus: 'completed',
            completedAt: Date.now(),
            reviewStatus: reviewerPluginId ? 'pending' : 'none',
            seenAfterReview: false,
            collapsedToDrawer: false
          }) || subSession;

        const workerCardContent = buildProjectEndSummary({
          title: `子任务续跑完成（${subSession.title}）`,
          goal: subSession.sharedContext?.goal || subSession.title,
          processText: `${workerPluginId} 完成断点续跑编码落地`,
          implementationSources: [workerRes.cleanFinalContent || workerRes.finalContent],
          touchedFiles,
          statusText: reviewerPluginId ? '编码已完成，等待统一集成验收' : '编码已完成',
          footerHint: '完整对话与执行过程已沉淀至独立子会话。'
        });
        const mainWorkerSummaryMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: workerPluginId,
          role: 'assistant',
          content: workerCardContent,
          metadata: {
            adapterProtocol: workerRes.assistantMsg?.metadata?.adapterProtocol || workerPluginId,
            model: workerRes.assistantMsg?.metadata?.model || null,
            structuredSummary: true,
            touchedFiles,
            usage: workerRes.usage,
            latencyMs: workerRes.latencyMs,
            orchestrationStage: 'worker_exec',
            orchestrationStageLabel: stageLabel,
            jumpSessionId: subSession.id,
            jumpSessionRole: 'subtask',
            jumpSessionTitle: subSession.title,
            allowManualReview: !reviewerPluginId
          }
        });
        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'worker_exec',
          pluginId: workerPluginId,
          message: mainWorkerSummaryMsg,
          session: mainSession
        });

        outcomes[idx] = { status: 'completed', subSession, workerRes, workerPluginId };
      });

      if (controller.signal.aborted || !this.db.getSession(mainSession.id)) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const completedOutcomes = outcomes.filter((o) => o?.status === 'completed' && o.subSession?.id);
      const completedMap = new Map();
      for (const out of completedOutcomes) {
        completedMap.set(out.subSession.id, out.subSession);
      }
      const batchKeys = new Set(resumedItems.map((it) => it.originBatchTaskId).filter(Boolean));
      for (const sibling of this.db.listSessions()) {
        if ((sibling.sessionRole || sibling.sessionHierarchy?.role) !== 'subtask') continue;
        if (sibling.parentSessionId !== mainSession.id && sibling.sessionHierarchy?.rootSessionId !== mainSession.id) continue;
        const sh = sibling.sessionHierarchy || sibling.sharedContext?.sessionHierarchy || {};
        const key = sh.originBatchTaskId || sh.taskId || '';
        if (!key || !batchKeys.has(key)) continue;
        if (sh.executionStatus === 'completed' && !completedMap.has(sibling.id)) {
          completedMap.set(sibling.id, sibling);
        }
      }

      let reviewSession = null;
      let reviewRes = null;
      let finalReviewStatus = reviewerPluginId ? 'pending' : 'none';
      let reviewErrorMessage = '';

      if (reviewerPluginId && completedMap.size > 0 && !controller.signal.aborted) {
        finalReviewStatus = 'running';
        for (const subSess of completedMap.values()) {
          const upd = this.#updateSessionHierarchy(subSess.id, { reviewStatus: 'running' });
          if (upd) completedMap.set(subSess.id, upd);
        }

        reviewSession = this.#createChildHierarchySession({
          parentSession: mainSession,
          rootSession: mainSession,
          role: 'review',
          title: `验收 · 协同集成终验 (${completedMap.size}路 · 续跑)`,
          goal: `第三方模型（${reviewerPluginId}）对 ${completedMap.size} 路并行续跑子任务执行统一集成终验`,
          pluginId: reviewerPluginId,
          taskId: task.id,
          sliceIndex: 0,
          sliceTotal: completedMap.size,
          focus: '全分片集成联调与可启动交付终验',
          isConcurrent: true,
          reviewStatus: 'running'
        });

        const summaryBlocks = [...completedMap.values()]
          .map((subSess, i) => {
            const matched = completedOutcomes.find((o) => o.subSession?.id === subSess.id);
            const rawText = matched?.workerRes?.finalContent || '';
            const excerpt = rawText ? clipWithTail(rawText, 1200, 400) : '（此前批次或本轮已完成）';
            return `#### 子任务 #${i + 1} [${subSess.activePluginId || 'dsh'}] · ${subSess.title}\n- 执行摘要：\n${excerpt}`;
          })
          .join('\n\n');
        const touchedAllList =
          allWorkerTouchedFiles
            .map((f) => `- ${f.path} (${f.action || 'modified'} by ${f.pluginId || 'worker'})`)
            .join('\n') ||
          this.#collectWorkspaceFilePaths(60).map((p) => `- ${p}`).join('\n') ||
          '- 暂无显式文件变更记录';

        const consolidatedReviewPrompt = [
          `你当前担任【第三方协同集成验收 Agent（${reviewerPluginId}）】。${completedMap.size} 路并行子 Agent 已完成断点续跑编码落地，请基于完整工作区统一执行集成验收，核查跨分片接口契约、冲突与缺失模块以及最终交付可运行性，并明确给出总结论（通过 / 需修复）。`,
          mainUserOrig ? `用户原始需求：${clipWithTail(mainUserOrig, 1200, 400)}` : '',
          `各子任务产出汇总：\n${summaryBlocks}`,
          `工作区变更文件清单：\n${touchedAllList}`
        ]
          .filter(Boolean)
          .join('\n\n');

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: reviewSession.id,
          taskId: task.id,
          pluginId: reviewerPluginId,
          role: 'user',
          content: consolidatedReviewPrompt,
          metadata: {
            parentSessionId: mainSession.id,
            rootSessionId: mainSession.id,
            consolidatedReview: true,
            batchResumeReview: true
          }
        });

        try {
          reviewRes = await this.#runStageWithTransientRetry(
            {
              task,
              session: reviewSession,
              pluginId: reviewerPluginId,
              stageRole: 'reviewer_verify',
              stageLabel: `验收 Agent 集成终验 (${reviewerPluginId})`,
              stagePrompt: consolidatedReviewPrompt,
              progressStart: 76,
              progressEnd: 96,
              orchestration: null,
              allowManualReview: false,
              mirrorProgressSessionId: mainSession.id,
              controller
            },
            controller
          );
          addUsage(reviewRes.usage);

          const verdict = this.#evaluateReviewVerdict(reviewRes.finalContent);
          finalReviewStatus = verdict;
          const reviewedAt = Date.now();
          reviewSession =
            this.#updateSessionHierarchy(reviewSession.id, {
              executionStatus: 'completed',
              reviewStatus: verdict,
              completedAt: reviewedAt
            }) || reviewSession;

          const verdictLabel = verdict === 'passed' ? '通过' : '需修复';
          for (const subSess of completedMap.values()) {
            const upd = this.#updateSessionHierarchy(subSess.id, {
              reviewStatus: verdict,
              completedAt: reviewedAt,
              seenAfterReview: false,
              collapsedToDrawer: false
            });
            if (upd) completedMap.set(subSess.id, upd);
            this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: subSess.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'handoff',
              content: `第三方模型（${reviewerPluginId}）已完成全分片集成终验，结论：【${verdictLabel}】。详情已记录在验收会话「${reviewSession.title}」。`,
              metadata: {
                kind: 'review_completed',
                reviewVerdict: verdict,
                jumpSessionId: reviewSession.id,
                jumpSessionRole: 'review',
                jumpSessionTitle: reviewSession.title
              }
            });
          }

          const consolidatedReviewContent = buildProjectEndSummary({
            title: `协同集成验收结论（${completedMap.size} 路续跑汇总）：${verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}`,
            goal: mainUserOrig || mainSession.sharedContext?.goal || mainSession.goal || '',
            processText: `${completedMap.size} 路子任务并行续跑完成 → ${reviewerPluginId} 统一集成终验`,
            implementationSources: [
              ...completedOutcomes.map((o) => o.workerRes?.cleanFinalContent || o.workerRes?.finalContent || ''),
              reviewRes.cleanFinalContent || reviewRes.finalContent
            ],
            reviewText: reviewRes.cleanFinalContent || reviewRes.finalContent,
            touchedFiles: allWorkerTouchedFiles,
            verdict,
            preferIssues: verdict !== 'passed',
            footerHint:
              verdict === 'passed'
                ? '查看对应子会话或验收会话并切回主会话后，已通过的子任务将按时间顺序自动收纳至主会话底部 `···`。'
                : '集成验收未通过，相关子任务将保持展开标红提醒，请点击进入验收会话处理。'
          });
          const mainReviewSummaryMsg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'assistant',
            content: consolidatedReviewContent,
            metadata: {
              model: reviewRes.assistantMsg?.metadata?.model || null,
              structuredSummary: true,
              usage: reviewRes.usage,
              latencyMs: reviewRes.latencyMs,
              orchestrationStage: 'reviewer_verify',
              orchestrationStageLabel: `验收 Agent 集成终验 (${reviewerPluginId})`,
              reviewVerdict: verdict,
              jumpSessionId: reviewSession.id,
              jumpSessionRole: 'review',
              jumpSessionTitle: reviewSession.title
            }
          });
          mainSession = this.db.getSession(mainSession.id) || mainSession;
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'reviewer_verify',
            pluginId: reviewerPluginId,
            message: mainReviewSummaryMsg,
            session: mainSession
          });

          if (verdict === 'needs_fix') {
            await this.#emitAssistantReviewFailureReport({
              targetSessions: [reviewSession, mainSession],
              taskId: task.id,
              reviewerPluginId,
              workerPluginId: resumedItems[0]?.workerPluginId || 'dsh',
              subjectTitle: reviewSession.title,
              failureKind: 'needs_fix',
              errorMessage: '并行续跑集成验收结论为需修复',
              reviewContent: reviewRes.finalContent || '',
              touchedFiles: allWorkerTouchedFiles,
              jumpSession: reviewSession
            });
          }
        } catch (revErr) {
          if (controller.signal.aborted || revErr?.name === 'AbortError') {
            if (reviewSession && this.db.getSession(reviewSession.id)) {
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'cancelled',
                reviewStatus: 'cancelled',
                completedAt: Date.now()
              });
            }
            for (const subSess of completedMap.values()) {
              if (this.db.getSession(subSess.id)) {
                this.#updateSessionHierarchy(subSess.id, {
                  reviewStatus: 'cancelled',
                  completedAt: Date.now(),
                  collapsedToDrawer: false
                });
              }
            }
            throw revErr;
          }
          finalReviewStatus = 'failed';
          reviewErrorMessage = String(revErr?.message || '').trim();
          const failTs = Date.now();
          if (reviewSession && this.db.getSession(reviewSession.id)) {
            reviewSession =
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'failed',
                reviewStatus: 'failed',
                completedAt: failTs
              }) || reviewSession;
            this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: reviewSession.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'alert',
              content: `集成验收 Agent [${reviewerPluginId}] 执行失败：${revErr.message}`,
              metadata: { code: revErr.code || 'REVIEW_ERROR' }
            });
          }
          for (const subSess of completedMap.values()) {
            const upd = this.#updateSessionHierarchy(subSess.id, {
              reviewStatus: 'failed',
              completedAt: failTs,
              seenAfterReview: false,
              collapsedToDrawer: false
            });
            if (upd) completedMap.set(subSess.id, upd);
          }
          await this.#emitAssistantReviewFailureReport({
            targetSessions: [reviewSession, mainSession].filter(Boolean),
            taskId: task.id,
            reviewerPluginId,
            workerPluginId: resumedItems[0]?.workerPluginId || 'dsh',
            subjectTitle: reviewSession?.title || mainSession.title,
            failureKind: 'failed',
            errorMessage: revErr?.message || '',
            touchedFiles: allWorkerTouchedFiles,
            jumpSession: reviewSession
          });
        }
      }

      let finalLaunchTargets = [];
      const sameMainWorkspace =
        !mainSession.workspacePath ||
        normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (sameMainWorkspace && typeof this.workspace.ensureDeliverableLaunchers === 'function') {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: resumedItems[0]?.workerPluginId || 'dsh',
          touchedFiles: allWorkerTouchedFiles,
          allowAutoGenerate: true
        });
        finalLaunchTargets = ensured.launchTargets || [];
        if (Array.isArray(ensured.generatedFiles) && ensured.generatedFiles.length > 0) {
          allWorkerTouchedFiles = this.#mergeTouchedFileLists(allWorkerTouchedFiles, ensured.generatedFiles);
          mainSession = this.sharedContextStore.updateContext(mainSession.id, {
            addTouchedFiles: ensured.generatedFiles
          });
          for (const gf of ensured.generatedFiles) {
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              sessionId: mainSession.id,
              pluginId: gf.pluginId || resumedItems[0]?.workerPluginId || 'dsh',
              path: gf.path,
              action: gf.action
            });
          }
        }
      }

      let finalSummaryMsg = null;
      if (!reviewerPluginId && completedOutcomes.length > 0) {
        const summaryContent = buildProjectEndSummary({
          title: `并行续跑完成（已完成 ${completedOutcomes.length}/${batchTotal} 个子任务）`,
          goal: mainUserOrig || mainSession.sharedContext?.goal || mainSession.goal || '',
          processText: `${completedOutcomes.length}/${batchTotal} 路并行子任务已完成断点续跑`,
          implementationSources: completedOutcomes.map(
            (o) => o.workerRes?.cleanFinalContent || o.workerRes?.finalContent || ''
          ),
          touchedFiles: allWorkerTouchedFiles,
          statusText: '并行续跑已完成',
          footerHint: '可在左侧子会话列表查看各分片详情或触发独立验收。'
        });
        finalSummaryMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: resumedItems[0]?.workerPluginId || 'dsh',
          role: 'assistant',
          content: summaryContent,
          metadata: {
            orchestrationStage: 'orchestration_summary',
            orchestrationStageLabel: '并行续跑 · 汇总完成',
            structuredSummary: true,
            batchResume: true,
            touchedFiles: allWorkerTouchedFiles,
            launchTargets: finalLaunchTargets,
            usage: aggUsage,
            latencyMs: Date.now() - startMs
          }
        });
        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'orchestration_summary',
          pluginId: resumedItems[0]?.workerPluginId || 'dsh',
          message: finalSummaryMsg,
          session: mainSession
        });
      }

      const latencyMs = Date.now() - startMs;
      if (completedOutcomes.length === 0) {
        throw new Error('所有并行续跑子任务均执行失败，请进入对应子会话排查');
      }
      if (reviewerPluginId && finalReviewStatus !== 'passed') {
        this.db.updateTask(task.id, {
          promptTokens: aggUsage.promptTokens,
          completionTokens: aggUsage.completionTokens,
          costUsd: aggUsage.costUsd
        });
        const errText =
          finalReviewStatus === 'failed'
            ? `并行续跑编码已完成，但集成验收 Agent [${reviewerPluginId}] 异常：${reviewErrorMessage || '验收未能完成'}（无需重跑编码，请直接重试左侧「验收」子会话）`
            : `并行续跑编码已完成，但集成验收 Agent [${reviewerPluginId}] 判定需修复，请查看验收会话与需求助手报告`;
        throw Object.assign(new Error(errText), { code: 'REVIEW_REJECTED' });
      }

      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: `并行续跑完成：${completedOutcomes.length}/${batchTotal} 个子任务`,
        promptTokens: aggUsage.promptTokens,
        completionTokens: aggUsage.completionTokens,
        costUsd: aggUsage.costUsd,
        latencyMs
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: resumedItems[0]?.workerPluginId || 'dsh',
        sessionId: mainSession.id,
        action: 'task.retrySubtaskBatchCompleted',
        severity: 'info',
        detail: {
          taskId: task.id,
          resumedCount: batchTotal,
          completedCount: completedOutcomes.length,
          reviewStatus: finalReviewStatus,
          launchTargetCount: finalLaunchTargets.length,
          latencyMs
        }
      });

      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: mainSession.id,
        task: completedTask,
        message: finalSummaryMsg,
        session: mainSession
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
      if (reviewSession) this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: reviewSession });
      for (const subSess of completedMap.values()) {
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: this.db.getSession(subSess.id) || subSess });
      }
    } catch (err) {
      const isCancelled = controller.signal.aborted || err?.name === 'AbortError';
      this.#reconcileTaskHierarchy(task.id, isCancelled ? 'cancelled' : 'failed', Date.now());
      this.#handleTaskFailure(task, mainSession, err, controller, startMs);
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  #mergeTouchedFileLists(...lists) {
    const map = new Map();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item?.path) continue;
        const key = String(item.path).replace(/\\/g, '/').replace(/^\.\//, '');
        if (!key) continue;
        const prev = map.get(key) || {};
        map.set(key, {
          ...prev,
          ...item,
          path: key
        });
      }
    }
    return [...map.values()];
  }

  #syncCliWorkspaceChanges({ session, pluginId, toolInfo = null, snapshotRef = null, extraTouched = null, mirrorSessionId = null }) {
    if (!this.workspace || !session?.id) return [];
    const sessionWs = session.workspacePath ? normalizeFsPath(session.workspacePath) : '';
    const activeWs = normalizeFsPath(this.workspace.getRoot?.() || '');
    if (sessionWs && activeWs && sessionWs !== activeWs) {
      return [];
    }

    const rawCandidates = [];
    if (Array.isArray(toolInfo?.files)) {
      rawCandidates.push(...toolInfo.files);
    }
    if (Array.isArray(extraTouched)) {
      rawCandidates.push(...extraTouched);
    }

    const syncedByPath = new Map();
    const recordAndCollect = (rawItem) => {
      if (!rawItem?.path) return;
      const rec = this.workspace.recordExternalChange?.(rawItem.path, {
        pluginId: rawItem.pluginId || pluginId,
        action: rawItem.action || 'modified'
      });
      if (!rec) return;
      syncedByPath.set(rec.path, {
        path: rec.path,
        action: rec.action,
        pluginId: rec.pluginId,
        summary: rawItem.summary || `${pluginId} 写入`
      });
    };

    for (const cand of rawCandidates) {
      recordAndCollect(cand);
    }

    const shouldDiffSnapshot =
      snapshotRef?.current &&
      (extraTouched !== null ||
        toolInfo?.tool === 'codex.file_change' ||
        (toolInfo?.status === 'done' && /command|file_change|cli/i.test(String(toolInfo?.tool || ''))));

    if (shouldDiffSnapshot && typeof this.workspace.detectExternalChanges === 'function') {
      const detected = this.workspace.detectExternalChanges(snapshotRef.current, { pluginId });
      snapshotRef.current = detected.snapshot;
      for (const ch of detected.changes || []) {
        if (!syncedByPath.has(ch.path)) {
          syncedByPath.set(ch.path, {
            path: ch.path,
            action: ch.action,
            pluginId: ch.pluginId,
            summary: `${pluginId} 写入`
          });
        }
      }
    }

    const changed = [...syncedByPath.values()];
    for (const f of changed) {
      const evtPayload = {
        rootDir: this.workspace.getRoot(),
        sessionId: session.id,
        pluginId: f.pluginId || pluginId,
        path: f.path,
        action: f.action
      };
      this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, evtPayload);
      if (mirrorSessionId && mirrorSessionId !== session.id) {
        this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { ...evtPayload, sessionId: mirrorSessionId });
      }
    }
    return changed;
  }

  #buildClarifyInterviewPrompt({
    round = 1,
    oneByOne = false,
    initialRequirement = '',
    qaHistory = [],
    latestAnswer = ''
  }) {
    const historyLines = Array.isArray(qaHistory) && qaHistory.length > 0
      ? qaHistory
          .map((item, idx) => {
            const q = String(item?.question || '').trim();
            const a = String(item?.answer || '').trim();
            return `第 ${idx + 1} 轮：\n- 提问：${q || '（首轮提问）'}\n- 用户回复：${a}`;
          })
          .join('\n\n')
      : '（暂无历史问答）';

    return [
      `你当前处于【只读需求澄清阶段（第 ${round} 轮）】，用户明确要求在动手规划与开发前先通过提问确认需求。`,
      `**严格红线 — 必读**：`,
      `1. **严禁**输出架构方案、文件清单、代码实现、任务分工单，或执行任何创建/修改/删除文件及运行构建/安装命令。`,
      `2. **严禁**委派、启动或等待任何子 Agent。`,
      `3. 如当前工作区已有文件，可仅做只读浏览以避开无意义问题；若目录为空，直接聚焦需求本身提问。`,
      oneByOne
        ? `4. **严格遵守“一次一问”**：本次回复只提出 **1 个**最关键、最能消除核心歧义的问题（可附 2～4 个简短备选项，使用 A. / B. / C. 逐行格式列出，方便界面自动弹出快捷选项框供用户点选），**禁止一次性列出多个问题清单**。`
        : `4. 每次仅提出 2～4 个最关键的澄清问题，简洁明了，等待用户回复。`,
      round === 1
        ? `5. 当前为第 1 轮澄清，**必须**向用户提出澄清问题并等待用户回复，不得提前跳过提问或宣布已理解完成。`
        : `5. 请结合用户最新回答评估：如果你已对整体需求具备 95% 以上把握且无需再追问，请简短确认核心需求要点，并在回复末尾单独附加标记 \`[CLARIFICATION_READY]\`（系统将自动进入架构规划与开发）；若仍有关键歧义，请继续提出下一个问题，不要附加 \`[CLARIFICATION_READY]\`。`,
      `用户初始需求：\n${initialRequirement}`,
      `已澄清问答记录：\n${historyLines}`,
      latestAnswer ? `用户本轮最新回复：\n${latestAnswer}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  #formatClarifiedRequirement(initialRequirement = '', qaHistory = [], summary = '') {
    const lines = [String(initialRequirement || '').trim()];
    const cleanQa = Array.isArray(qaHistory)
      ? qaHistory.filter((item) => item && (item.question || item.answer))
      : [];
    if (cleanQa.length > 0) {
      lines.push(
        `【需求澄清问答记录】\n${cleanQa
          .map((item, idx) => `Q${idx + 1}: ${String(item.question || '').trim()}\nA${idx + 1}: ${String(item.answer || '').trim()}`)
          .join('\n\n')}`
      );
    }
    if (String(summary || '').trim()) {
      lines.push(`【澄清确认结论】\n${String(summary).trim()}`);
    }
    return lines.filter(Boolean).join('\n\n');
  }

  #setPendingClarification(sessionId, pendingClarification) {
    const current = this.db.getSession(sessionId);
    if (!current) return null;
    const nextSharedContext = { ...(current.sharedContext || {}) };
    if (pendingClarification) {
      nextSharedContext.pendingClarification = pendingClarification;
    } else {
      delete nextSharedContext.pendingClarification;
    }
    return this.db.updateSession(sessionId, { sharedContext: nextSharedContext });
  }

  #clearInterruptedCheckpoint(sessionId) {
    const current = this.db.getSession(sessionId);
    if (!current?.sharedContext?.interruptedCheckpoint) return current;
    const nextSharedContext = { ...(current.sharedContext || {}) };
    delete nextSharedContext.interruptedCheckpoint;
    return this.db.updateSession(sessionId, { sharedContext: nextSharedContext });
  }

  #saveInterruptedCheckpoint({
    session,
    pluginId = '',
    stageRole = 'worker_exec',
    partialText = '',
    touchedFiles = [],
    executionSteps = [],
    mirrorSessionId = null
  }) {
    if (!session?.id) return null;
    const normPaths = [];
    const seen = new Set();
    for (const tf of touchedFiles || []) {
      const p = typeof tf === 'string' ? tf : tf?.path;
      const clean = String(p || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      normPaths.push(clean);
      if (normPaths.length >= 40) break;
    }

    const cleanPartial = String(partialText || '').trim();
    const compactSteps = (executionSteps || [])
      .filter((s) => s && (s.detail || s.label))
      .slice(-14)
      .map((s) => `${s.label || s.kind || 'step'}${s.detail ? `: ${String(s.detail).slice(0, 120)}` : ''}`);

    if (!cleanPartial && normPaths.length === 0 && compactSteps.length === 0) {
      return null;
    }

    if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
      this.sharedContextStore.updateContext(session.id, { addTouchedFiles: touchedFiles });
      if (mirrorSessionId && mirrorSessionId !== session.id && this.db.getSession(mirrorSessionId)) {
        this.sharedContextStore.updateContext(mirrorSessionId, { addTouchedFiles: touchedFiles });
      }
    }

    const latest = this.db.getSession(session.id) || session;
    const prevTouched = (latest.sharedContext?.touchedFiles || []).map((f) => f?.path).filter(Boolean);
    const allPaths = [...new Set([...prevTouched, ...normPaths])].slice(0, 40);

    const checkpoint = {
      stageRole,
      pluginId,
      partialOutput: cleanPartial.slice(-2400),
      touchedFiles: allPaths,
      completedSteps: compactSteps,
      interruptedAt: Date.now()
    };

    const nextShared = { ...(latest.sharedContext || {}), interruptedCheckpoint: checkpoint };
    const updated = this.db.updateSession(session.id, { sharedContext: nextShared }) || latest;

    const previewLines = [];
    if (allPaths.length > 0) {
      previewLines.push(`已保留 ${allPaths.length} 个工作区变更文件：${allPaths.slice(0, 8).map((p) => `\`${p}\``).join('、')}${allPaths.length > 8 ? ' 等' : ''}`);
    }
    if (cleanPartial) {
      previewLines.push(`打断前已输出：\n> ${cleanPartial.slice(-600).replace(/\n+/g, '\n> ')}`);
    }
    if (previewLines.length > 0) {
      this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        pluginId,
        role: 'assistant',
        content: `### 已保存断点进度（等待继续）\n${previewLines.join('\n\n')}`,
        metadata: {
          interrupted: true,
          orchestrationStage: stageRole,
          touchedFiles: Array.isArray(touchedFiles) ? touchedFiles : [],
          executionSteps,
          allowManualReview: false
        }
      });
    }
    return updated;
  }

  #formatCheckpointPromptBlock(checkpoint) {
    if (!checkpoint || typeof checkpoint !== 'object') return '';
    const lines = ['【上次打断前保留的真实进度（严禁丢弃或重写已完成部分）】'];
    if (Array.isArray(checkpoint.touchedFiles) && checkpoint.touchedFiles.length > 0) {
      lines.push(`已落盘/修改文件：\n${checkpoint.touchedFiles.map((p) => `- ${p}`).join('\n')}`);
    }
    if (Array.isArray(checkpoint.completedSteps) && checkpoint.completedSteps.length > 0) {
      lines.push(`打断前已完成关键步骤：\n${checkpoint.completedSteps.map((s) => `- ${s}`).join('\n')}`);
    }
    if (checkpoint.partialOutput) {
      lines.push(`打断前部分输出摘要：\n${checkpoint.partialOutput}`);
    }
    return lines.join('\n\n');
  }

  #findResumableInterruptedTargets(session) {
    if (!session?.id) return null;
    const role = session.sessionRole || session.sessionHierarchy?.role || 'main';
    const isRunningSess = (s) => {
      const h = s?.sessionHierarchy || s?.sharedContext?.sessionHierarchy || {};
      return h.executionStatus === 'running' || h.reviewStatus === 'running';
    };
    const isResumableSubtask = (s) => {
      if (isRunningSess(s)) return false;
      const h = s?.sessionHierarchy || s?.sharedContext?.sessionHierarchy || {};
      return (
        h.executionStatus === 'cancelled' ||
        h.executionStatus === 'failed' ||
        h.reviewStatus === 'needs_fix'
      );
    };

    if (role === 'subtask' || role === 'review') {
      if (isRunningSess(session)) return null;
      const h = session.sessionHierarchy || session.sharedContext?.sessionHierarchy || {};
      const ex = h.executionStatus || '';
      const rv = h.reviewStatus || '';
      if (ex === 'cancelled' || ex === 'failed' || rv === 'cancelled' || rv === 'failed' || rv === 'needs_fix') {
        return { mode: 'single', target: session, targets: [session] };
      }
      return null;
    }

    const children = this.db
      .listSessions()
      .filter((s) => s.parentSessionId === session.id || s.sessionHierarchy?.rootSessionId === session.id)
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

    const subtasks = children.filter((s) => (s.sessionRole || s.sessionHierarchy?.role) === 'subtask');
    const anchor = subtasks.find(isResumableSubtask);
    if (anchor) {
      const getBatchKey = (s) => {
        const h = s?.sessionHierarchy || s?.sharedContext?.sessionHierarchy || {};
        return h.originBatchTaskId || h.taskId || '';
      };
      const anchorHier = anchor.sessionHierarchy || anchor.sharedContext?.sessionHierarchy || {};
      const anchorBatchKey = getBatchKey(anchor);
      const sameBatchSubtasks = anchorBatchKey
        ? subtasks.filter((s) => getBatchKey(s) === anchorBatchKey)
        : [anchor];
      const maxBatchCreatedAt = Math.max(...sameBatchSubtasks.map((s) => Number(s.createdAt || 0)));
      const newerDone = subtasks.find((s) => {
        if (anchorBatchKey && getBatchKey(s) === anchorBatchKey) return false;
        if (!anchorBatchKey && s.id === anchor.id) return false;
        if (Number(s.createdAt || 0) <= maxBatchCreatedAt) return false;
        const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
        return h.executionStatus === 'completed' && h.reviewStatus === 'passed';
      });
      if (!newerDone) {
        const isBatch =
          sameBatchSubtasks.length > 1 ||
          Boolean(anchorHier.isConcurrent) ||
          Number(anchorHier.sliceTotal || 0) > 1;
        const resumableTargets = (isBatch ? sameBatchSubtasks : [anchor])
          .filter(isResumableSubtask)
          .sort((a, b) => {
            const ha = a.sessionHierarchy || a.sharedContext?.sessionHierarchy || {};
            const hb = b.sessionHierarchy || b.sharedContext?.sessionHierarchy || {};
            const sa = Number.isFinite(Number(ha.sliceIndex)) ? Number(ha.sliceIndex) : 9999;
            const sb = Number.isFinite(Number(hb.sliceIndex)) ? Number(hb.sliceIndex) : 9999;
            if (sa !== sb) return sa - sb;
            return Number(a.createdAt || 0) - Number(b.createdAt || 0);
          });
        if (resumableTargets.length > 1) {
          return {
            mode: 'batch_subtasks',
            targets: resumableTargets,
            allBatchSubtasks: sameBatchSubtasks,
            batchKey: anchorBatchKey
          };
        }
        if (resumableTargets.length === 1) {
          return {
            mode: 'single',
            target: resumableTargets[0],
            targets: resumableTargets
          };
        }
      }
    }

    const reviews = children.filter((s) => (s.sessionRole || s.sessionHierarchy?.role) === 'review');
    const resumableReview = reviews.find((s) => {
      if (isRunningSess(s)) return false;
      const h = s.sessionHierarchy || s.sharedContext?.sessionHierarchy || {};
      return h.executionStatus === 'cancelled' || h.executionStatus === 'failed' || h.reviewStatus === 'cancelled' || h.reviewStatus === 'failed';
    });
    if (resumableReview) {
      return { mode: 'single', target: resumableReview, targets: [resumableReview] };
    }
    return null;
  }

  #findResumableInterruptedSession(session) {
    const res = this.#findResumableInterruptedTargets(session);
    return res?.target || res?.targets?.[0] || null;
  }

  async #runPluginStage({
    task,
    session,
    pluginId,
    stageRole,
    stageLabel,
    stagePrompt,
    attachments = [],
    images = [],
    progressStart = 5,
    progressEnd = 95,
    orchestration = null,
    allowManualReview = false,
    mirrorProgressSessionId = null,
    watchdog = null,
    controller
  }) {
    const startMs = Date.now();
    const activeEntry = this.activeControllers.get(task.id);
    if (activeEntry) {
      activeEntry.pluginId = pluginId;
      activeEntry.pluginIds?.add(pluginId);
    }

    const { instance } = this.#resolveRunningPlugin(pluginId);
    const freshSession = this.#recordSessionUsedAgent(session.id, pluginId) || this.db.getSession(session.id) || session;
    const latestHandoff = freshSession.sharedContext?.handoffLogs?.slice(-1)[0]?.pack || null;
    const recentMessages = this.db.listMessages(freshSession.id, 16);
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    const baseAgentConfig = cfgMgr?.getAgentModelConfig?.(pluginId) || null;
    this.#assertPluginEndpointAllowed(pluginId, freshSession.id);
    const activeModel = baseAgentConfig?.model || null;
    const preflight = this.#applyDefensePreFlight({
      prompt: stagePrompt,
      pluginId,
      model: activeModel,
      agentConfig: baseAgentConfig,
      watchdog
    });
    const agentConfig = preflight.effectiveAgentConfig;
    const activeAuthMode = agentConfig?.authMode || 'official';
    const stageSpec = agentConfig?.activeModelSpec || null;
    const stageBudget = resolveContextBudget({
      model: activeModel || '',
      contextWindow: stageSpec?.effectiveContextWindow || stageSpec?.contextWindow || null,
      maxOutputTokens: stageSpec?.maxOutputTokens || null,
      reasoningEffort: agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium'
    });
    const rawStageWithContext =
      stageRole === 'master_plan' || stageRole === 'clarify_interview'
        ? (
            await this.#prepareModelContext({
              session: freshSession,
              rawPrompt: preflight.prompt,
              currentTaskId: task.id,
              targetBudget: stageBudget,
              targetPluginId: pluginId,
              taskId: task.id,
              controller
            })
          ).prompt
        : preflight.prompt;
    const shellHint =
      stageRole !== 'clarify_interview'
        ? buildTerminalShellPromptHint(cfgMgr?.getTerminalShell?.() || 'powershell', {
            workspaceRoot: this.workspace?.getRoot?.() || ''
          })
        : '';
    const effectiveStagePrompt = shellHint
      ? `${rawStageWithContext}\n\n${shellHint}`
      : rawStageWithContext;
    const safeStagePrompt = truncateTextToTokenBudget(
      effectiveStagePrompt,
      Math.max(512, Math.floor(stageBudget.maxInputTokens * 0.72)),
      { mode: 'head_tail', label: `${pluginId} 阶段上下文` }
    );

    let streamedText = '';
    this.db.updateTask(task.id, { progressPct: progressStart });
    this.emitEvent?.(EVENTS.TASK_PROGRESS, {
      sessionId: freshSession.id,
      taskId: task.id,
      pluginId,
      progressPct: progressStart,
      stageLabel
    });
    if (mirrorProgressSessionId && mirrorProgressSessionId !== freshSession.id) {
      this.emitEvent?.(EVENTS.TASK_PROGRESS, {
        sessionId: mirrorProgressSessionId,
        taskId: task.id,
        pluginId,
        progressPct: progressStart,
        stageLabel
      });
    }

    const wsSnapshotRef = {
      current:
        pluginId === 'antigravity' ||
        normalizeFsPath(freshSession.workspacePath || '') === normalizeFsPath(this.workspace.getRoot?.() || '')
          ? this.workspace.captureFileSnapshot?.() || null
          : null
    };
    const liveCliTouched = [];
    let reasoningBuffer = '';
    const executionSteps = [];
    if (stageLabel) {
      this.#recordTraceStep(executionSteps, { kind: 'stage', label: '阶段开始', detail: stageLabel, status: 'running' });
    }

    try {
      this.#recordWatchdogActivity(task.id, {
        pluginId,
        stageRole,
        stageLabel
      });
      const result = await instance.runTask({
        taskId: task.id,
        sessionId: freshSession.id,
        prompt: safeStagePrompt,
        stageRole,
        attachments,
        images,
        imagePaths: Array.isArray(images) ? images.map((i) => i.absPath).filter(Boolean) : [],
        model: activeModel,
        authMode: activeAuthMode,
        agentConfig,
        sharedContext: freshSession.sharedContext,
        handoffPack: latestHandoff,
        recentMessages,
        signal: controller.signal,
        onReasoning: (reasoningText) => {
          if (!reasoningText) return;
          const chunk = String(reasoningText);
          if (reasoningBuffer.length < 12000) {
            reasoningBuffer += chunk.slice(0, 12000 - reasoningBuffer.length);
          }
          this.#recordWatchdogActivity(task.id, {
            pluginId,
            stageRole,
            stageLabel,
            reasoning: chunk
          });
          this.emitEvent?.(EVENTS.TASK_REASONING, {
            sessionId: freshSession.id,
            taskId: task.id,
            pluginId,
            stageLabel,
            delta: chunk
          });
          if (mirrorProgressSessionId && mirrorProgressSessionId !== freshSession.id) {
            this.emitEvent?.(EVENTS.TASK_REASONING, {
              sessionId: mirrorProgressSessionId,
              taskId: task.id,
              pluginId,
              stageLabel,
              delta: chunk
            });
          }
        },
        onDelta: (deltaText) => {
          streamedText += deltaText;
          this.#recordWatchdogActivity(task.id, {
            pluginId,
            stageRole,
            stageLabel,
            delta: deltaText
          });
          this.emitEvent?.(EVENTS.TASK_DELTA, {
            sessionId: freshSession.id,
            taskId: task.id,
            pluginId,
            stageLabel,
            delta: deltaText
          });
        },
        onTool: (toolInfo) => {
          const stepMeta = this.#formatToolStepMeta(toolInfo);
          this.#recordTraceStep(executionSteps, stepMeta);
          this.#recordWatchdogActivity(task.id, {
            pluginId,
            stageRole,
            stageLabel,
            tool: toolInfo
          });
          this.emitEvent?.(EVENTS.TASK_TOOL, {
            sessionId: freshSession.id,
            taskId: task.id,
            pluginId,
            ...toolInfo
          });
          if (mirrorProgressSessionId && mirrorProgressSessionId !== freshSession.id) {
            this.emitEvent?.(EVENTS.TASK_TOOL, {
              sessionId: mirrorProgressSessionId,
              taskId: task.id,
              pluginId,
              ...toolInfo
            });
          }
          if (
            toolInfo?.files?.length > 0 ||
            (toolInfo?.status === 'done' && /command|file_change|cli/i.test(String(toolInfo?.tool || '')))
          ) {
            const synced = this.#syncCliWorkspaceChanges({
              session: freshSession,
              pluginId,
              toolInfo,
              snapshotRef: wsSnapshotRef,
              mirrorSessionId: mirrorProgressSessionId
            });
            if (synced.length > 0) liveCliTouched.push(...synced);
          }
        },
        onProgress: (rawPct, innerLabel, progressMeta = null) => {
          const clamped = Math.max(0, Math.min(100, Number(rawPct) || 0));
          const mapped = Math.round(progressStart + ((progressEnd - progressStart) * clamped) / 100);
          const fullLabel = stageLabel ? `${stageLabel}${innerLabel ? ` · ${innerLabel}` : ''}` : innerLabel;
          const ctxNote = String(progressMeta?.contextUsage?.note || '').trim();
          if (ctxNote) {
            this.#recordTraceStep(executionSteps, {
              kind: 'stage',
              label: '上下文压缩',
              detail: ctxNote,
              status: 'done'
            });
          } else if (innerLabel) {
            this.#recordTraceStep(executionSteps, {
              kind: 'stage',
              label: '阶段进度',
              detail: String(innerLabel),
              status: clamped >= 95 ? 'done' : 'running'
            });
          }
          this.#recordWatchdogActivity(task.id, {
            pluginId,
            stageRole,
            stageLabel: fullLabel
          });
          this.db.updateTask(task.id, { progressPct: mapped });
          const ctxExtra = progressMeta?.contextUsage ? { contextUsage: progressMeta.contextUsage } : {};
          this.emitEvent?.(EVENTS.TASK_PROGRESS, {
            sessionId: freshSession.id,
            taskId: task.id,
            pluginId,
            progressPct: mapped,
            stageLabel: fullLabel,
            ...ctxExtra
          });
          if (mirrorProgressSessionId && mirrorProgressSessionId !== freshSession.id) {
            this.emitEvent?.(EVENTS.TASK_PROGRESS, {
              sessionId: mirrorProgressSessionId,
              taskId: task.id,
              pluginId,
              progressPct: mapped,
              stageLabel: fullLabel,
              ...ctxExtra
            });
          }
        },
        onActivity: () => this.#recordWatchdogActivity(task.id, { pluginId, stageRole, stageLabel })
      });

      if (controller.signal.aborted || !this.db.getSession(freshSession.id)) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const rawFinalContent = result?.content || streamedText || '(已完成执行)';
      const clarificationReady = stageRole === 'clarify_interview' && /\[CLARIFICATION_READY\]/i.test(rawFinalContent);
      let finalContent = stageRole === 'clarify_interview'
        ? (rawFinalContent.replace(/\s*\[CLARIFICATION_READY\]\s*/gi, '').trim() || rawFinalContent)
        : rawFinalContent;
      if (stageRole === 'master_plan') {
        finalContent = stripMasterThinkingPrefix(finalContent);
      }
      const stageReplySplit =
        stageRole === 'clarify_interview'
          ? { finalBody: finalContent, processNarration: '', hadNarration: false }
          : splitProcessNarrationAndFinalReply(finalContent, {
              finalTurnContent: result?.finalTurnContent || '',
              intermediateNarration: result?.intermediateNarration || ''
            });
      const cleanFinalContent = stageReplySplit.finalBody || finalContent;
      const usage = result?.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 };
      const latencyMs = Date.now() - startMs;
      const finalSynced = this.#syncCliWorkspaceChanges({
        session: freshSession,
        pluginId,
        snapshotRef: wsSnapshotRef,
        extraTouched: result?.touchedFiles || [],
        mirrorSessionId: mirrorProgressSessionId
      });
      if (pluginId === 'antigravity' && stageRole === 'master_plan' && finalSynced.length > 0) {
        const mutationError = new Error('Antigravity 规划阶段检测到工作区文件被修改；已停止协同，不会将规划交给 DSH 执行');
        mutationError.antigravityChangedFiles = finalSynced;
        throw mutationError;
      }
      let mergedTouchedFiles = this.#mergeTouchedFileLists(result?.touchedFiles || [], liveCliTouched, finalSynced);
      let launchTargets = [];
      const sameWorkspace =
        !freshSession.workspacePath ||
        normalizeFsPath(freshSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (
        stageRole !== 'reviewer_verify' &&
        stageRole !== 'master_plan' &&
        stageRole !== 'read_only_analysis' &&
        stageRole !== 'clarify_interview' &&
        sameWorkspace &&
        typeof this.workspace.ensureDeliverableLaunchers === 'function'
      ) {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId,
          touchedFiles: mergedTouchedFiles,
          allowAutoGenerate: true
        });
        launchTargets = ensured.launchTargets || [];
        if (Array.isArray(ensured.generatedFiles) && ensured.generatedFiles.length > 0) {
          mergedTouchedFiles = this.#mergeTouchedFileLists(mergedTouchedFiles, ensured.generatedFiles);
          for (const gf of ensured.generatedFiles) {
            const evtPayload = {
              rootDir: this.workspace.getRoot(),
              sessionId: freshSession.id,
              pluginId: gf.pluginId || pluginId,
              path: gf.path,
              action: gf.action
            };
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, evtPayload);
            if (mirrorProgressSessionId && mirrorProgressSessionId !== freshSession.id) {
              this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, { ...evtPayload, sessionId: mirrorProgressSessionId });
            }
          }
        }
      }

      const updatedSession = this.sharedContextStore.updateContext(freshSession.id, {
        addUsedAgents: [pluginId],
        upsertMilestones: result?.milestonesUpdate || [
          {
            title: `[${stageLabel || pluginId}] ${task.prompt.slice(0, 36)}`,
            status: 'completed',
            ownerPlugin: pluginId
          }
        ],
        addDecisions: result?.decisions || [],
        addTouchedFiles: mergedTouchedFiles,
        addOpenIssues: result?.openIssues || []
      });

      this.monitorService?.recordLlmCall?.({
        pluginId,
        ok: true,
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        costUsd: usage.costUsd || 0,
        latencyMs
      });

      this.#finalizeTraceSteps(executionSteps);
      this.#clearInterruptedCheckpoint(session.id);

      const assistantMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: freshSession.id,
        taskId: task.id,
        pluginId,
        role: 'assistant',
        content: cleanFinalContent,
        metadata: {
          adapterProtocol: result?.adapterProtocol || pluginId,
          model: activeModel,
          authMode: activeAuthMode,
          touchedFiles: mergedTouchedFiles,
          launchTargets,
          usage,
          latencyMs,
          orchestrationStage: stageRole,
          orchestrationStageLabel: stageLabel,
          orchestration,
          allowManualReview,
          ...(stageReplySplit.hadNarration
            ? { processNarration: stageReplySplit.processNarration.slice(0, 12000) }
            : {}),
          ...(reasoningBuffer.trim() ? { reasoningSummary: reasoningBuffer.trim().slice(0, 8000) } : {}),
          ...(executionSteps.length > 0 ? { executionSteps } : {})
        }
      });

      this.#clearInterruptedCheckpoint(freshSession.id);

      return {
        updatedSession,
        assistantMsg,
        finalContent,
        cleanFinalContent,
        processNarration: stageReplySplit.processNarration || '',
        clarificationReady,
        usage,
        latencyMs,
        touchedFiles: mergedTouchedFiles
      };
    } catch (err) {
      const latencyMs = Date.now() - startMs;
      if (controller.signal.aborted || err?.name === 'AbortError') {
        const syncedOnAbort = this.#syncCliWorkspaceChanges({
          session: freshSession,
          pluginId,
          snapshotRef: wsSnapshotRef,
          extraTouched: err?.touchedFiles || [],
          mirrorSessionId: mirrorProgressSessionId
        });
        const abortTouched = this.#mergeTouchedFileLists(err?.touchedFiles || [], liveCliTouched, syncedOnAbort);
        this.#finalizeTraceSteps(executionSteps);
        this.#saveInterruptedCheckpoint({
          session: freshSession,
          pluginId,
          stageRole,
          partialText: err?.partialContent || streamedText,
          touchedFiles: abortTouched,
          executionSteps,
          mirrorSessionId: mirrorProgressSessionId
        });
      }
      if (pluginId === 'antigravity' && stageRole === 'master_plan') {
        let unexpectedChanges = Array.isArray(err?.antigravityChangedFiles) ? err.antigravityChangedFiles : [];
        if (unexpectedChanges.length === 0 && wsSnapshotRef.current) {
          unexpectedChanges = this.#syncCliWorkspaceChanges({
            session: freshSession,
            pluginId,
            snapshotRef: wsSnapshotRef,
            extraTouched: [],
            mirrorSessionId: mirrorProgressSessionId
          });
        }
        if (unexpectedChanges.length > 0) {
          const paths = unexpectedChanges.map((item) => item.path).filter(Boolean);
          const warning = `Antigravity 只读规划期间检测到工作区变更 (${paths.join(', ') || '未知文件'})；未交给 DSH 执行。请检查这些文件。`;
          this.db.addAuditLog({
            pluginId,
            sessionId: freshSession.id,
            action: 'antigravity.planning_mutation_detected',
            severity: 'security',
            detail: { taskId: task.id, paths }
          });
          this.emitEvent?.(EVENTS.ALERT_SECURITY, {
            title: 'Antigravity 规划阶段更改了工作区',
            message: warning,
            pluginId,
            sessionId: freshSession.id,
            taskId: task.id
          });
          if (!controller.signal.aborted && err?.name !== 'AbortError') {
            err.message = `${err?.message || '规划失败'}；${warning}`;
          }
        }
      }
      if (!controller.signal.aborted && err?.name !== 'AbortError') {
        this.monitorService?.recordLlmCall?.({
          pluginId,
          ok: false,
          promptTokens: 0,
          completionTokens: 0,
          costUsd: 0,
          latencyMs
        });
      }
      err._stagePluginId = pluginId;
      throw err;
    }
  }

  #handleTaskFailure(task, session, err, controller, startMs) {
    this.#stopTaskWatchdog(task.id);
    const currentTask = this.db.getTask(task.id);
    if (currentTask && ['completed', 'failed', 'cancelled'].includes(currentTask.status)) {
      if (currentTask.status === 'failed' || currentTask.status === 'cancelled') {
        this.#reconcileTaskHierarchy(task.id, currentTask.status, currentTask.updatedAt || Date.now());
      }
      return;
    }
    const latencyMs = Date.now() - startMs;
    const isCancelled = controller.signal.aborted || err?.name === 'AbortError';
    const failPluginId = err?._stagePluginId || task.pluginId;
    if (!this.db.getSession(session.id)) {
      this.suppressedCancelEvents.delete(task.id);
      return;
    }

    if (isCancelled) {
      const suppressed = this.suppressedCancelEvents.delete(task.id);
      const existing = this.db.getTask(task.id);
      const alreadyCancelled = existing?.status === 'cancelled';
      const cancelled = alreadyCancelled
        ? existing
        : this.db.updateTask(task.id, {
            status: 'cancelled',
            progressPct: 100,
            latencyMs,
            resultSummary: suppressed ? '任务已由破解防御介入中止' : '任务已被用户取消'
          });
      this.#reconcileTaskHierarchy(task.id, 'cancelled', Date.now());
      if (!suppressed && !alreadyCancelled) {
        this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: session.id, task: cancelled });
      }
      return;
    }

    const failedTask = this.db.updateTask(task.id, {
      status: 'failed',
      progressPct: 100,
      latencyMs,
      errorMessage: err.message
    });

    this.#reconcileTaskHierarchy(task.id, 'failed', Date.now());

    const isDeliveryIncomplete = err.code === 'DELIVERY_INCOMPLETE';
    const deliveryStageLabel = err._deliveryStageRole === 'reviewer_verify' ? '独立验收' : '子 Agent 执行';
    const alertContent = isDeliveryIncomplete
      ? `协同交付未完成（${deliveryStageLabel} · ${failPluginId}）：${err.message}`
      : `子分支 [${failPluginId}] 执行失败：${err.message}`;
    const alertMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: session.id,
      taskId: task.id,
      pluginId: failPluginId,
      role: 'alert',
      content: alertContent,
      metadata: {
        code: err.code || 'TASK_ERROR',
        ...(isDeliveryIncomplete ? { failedPluginId: failPluginId, failedStageRole: err._deliveryStageRole || null } : {})
      }
    });

    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: failPluginId,
      sessionId: session.id,
      action: 'task.failed',
      severity: err.code === 'PERMISSION_DENIED' ? 'security' : 'error',
      detail: { taskId: task.id, error: err.message, code: err.code }
    });

    this.emitEvent?.(EVENTS.TASK_FAILED, {
      sessionId: session.id,
      task: failedTask,
      message: alertMsg,
      error: err.message
    });
    this.emitEvent?.(EVENTS.ALERT_EXCEPTION, {
      title: isDeliveryIncomplete ? `协同交付未完成 (${failPluginId})` : `任务执行异常 (${failPluginId})`,
      message: alertContent,
      sessionId: session.id,
      taskId: task.id,
      pluginId: failPluginId
    });
  }

  async #executeOrchestratedLoop({
    task,
    session,
    orchestration,
    attachments = [],
    images = [],
    watchdog = null,
    controller
  }) {
    const startMs = Date.now();
    const { masterPluginId, workerPluginIds, reviewerPluginId } = orchestration;
    const effectiveConcurrency = Math.max(
      1,
      Math.min(8, Math.round(Number(orchestration.concurrency || this.maxConcurrency || 1)))
    );
    const targetSliceCount = computeTargetSliceCount(effectiveConcurrency, workerPluginIds);
    const previewSlots = Array.from({ length: targetSliceCount }, (_, i) => ({
      index: i,
      workerId: workerPluginIds[i % workerPluginIds.length],
      focus: SLICE_FOCUS_HINTS[i % SLICE_FOCUS_HINTS.length]
    }));

    let mainSession = session;
    const aggUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
    const addUsage = (u = {}) => {
      aggUsage.promptTokens += u.promptTokens || 0;
      aggUsage.completionTokens += u.completionTokens || 0;
      aggUsage.costUsd += u.costUsd || 0;
    };

    try {
      if (isReadOnlyAnalysisRequest(task.prompt)) {
        const analysisRes = await this.#runPluginStage({
          task,
          session: mainSession,
          pluginId: masterPluginId,
          stageRole: 'read_only_analysis',
          stageLabel: `只读项目分析 (${masterPluginId})`,
          stagePrompt: [
            '本任务仅需只读检查与项目理解。请直接交付有文件依据的项目分析报告，不要拆分编码任务，不要修改文件、运行命令或调用其他 Agent。',
            task.prompt
          ].join('\n\n'),
          attachments,
          images,
          progressStart: 8,
          progressEnd: 92,
          orchestration,
          allowManualReview: false,
          watchdog,
          controller
        });
        mainSession = analysisRes.updatedSession;
        const usage = analysisRes.usage || {};
        const latencyMs = Date.now() - startMs;
        const completedTask = this.db.updateTask(task.id, {
          status: 'completed',
          progressPct: 100,
          resultSummary: String(analysisRes.finalContent || '').slice(0, 240),
          promptTokens: usage.promptTokens || 0,
          completionTokens: usage.completionTokens || 0,
          costUsd: usage.costUsd || 0,
          latencyMs
        });
        this.db.addAuditLog({
          nodeId: this.nodeId,
          pluginId: masterPluginId,
          sessionId: mainSession.id,
          action: 'task.readOnlyAnalysisCompleted',
          severity: 'info',
          detail: { taskId: task.id, latencyMs, usage }
        });
        this.activeControllers.delete(task.id);
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'read_only_analysis',
          pluginId: masterPluginId,
          message: analysisRes.assistantMsg,
          session: mainSession
        });
        this.emitEvent?.(EVENTS.TASK_COMPLETED, {
          sessionId: mainSession.id,
          task: completedTask,
          message: analysisRes.assistantMsg,
          session: mainSession,
          orchestration
        });
        this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
        return;
      }

      const pendingClarify = mainSession.sharedContext?.pendingClarification?.active
        ? mainSession.sharedContext.pendingClarification
        : null;
      const shouldStartClarify = !pendingClarify && isClarificationFirstRequest(task.prompt);
      const isProceedingAfterClarify = Boolean(pendingClarify && isProceedAfterClarificationRequest(task.prompt));
      let effectiveRequirement = task.prompt;

      if (shouldStartClarify || (pendingClarify && !isProceedingAfterClarify)) {
        const round = (pendingClarify?.rounds || 0) + 1;
        const oneByOne = pendingClarify ? Boolean(pendingClarify.oneByOne) : isOneQuestionAtATimeRequest(task.prompt);
        const initialRequirement = pendingClarify?.initialRequirement || task.prompt;
        const qaHistory = Array.isArray(pendingClarify?.qaHistory) ? [...pendingClarify.qaHistory] : [];
        if (pendingClarify) {
          qaHistory.push({
            question: pendingClarify.lastQuestion || '',
            answer: task.prompt
          });
        }

        const clarifyPrompt = this.#buildClarifyInterviewPrompt({
          round,
          oneByOne,
          initialRequirement,
          qaHistory,
          latestAnswer: pendingClarify ? task.prompt : ''
        });
        const clarifyOrchestration = {
          ...orchestration,
          stage: 'clarify_interview',
          round,
          oneByOne
        };
        const clarifyRes = await this.#runPluginStage({
          task,
          session: mainSession,
          pluginId: masterPluginId,
          stageRole: 'clarify_interview',
          stageLabel: `需求澄清 第 ${round} 轮 (${masterPluginId})`,
          stagePrompt: clarifyPrompt,
          attachments,
          images,
          progressStart: 5,
          progressEnd: round >= 2 ? 22 : 95,
          orchestration: clarifyOrchestration,
          allowManualReview: false,
          watchdog,
          controller
        });
        mainSession = clarifyRes.updatedSession;
        addUsage(clarifyRes.usage);

        const canProceedToPlan = round >= 2 && clarifyRes.clarificationReady;
        if (!canProceedToPlan) {
          mainSession =
            this.#setPendingClarification(mainSession.id, {
              active: true,
              initialRequirement,
              oneByOne,
              rounds: round,
              lastQuestion: String(clarifyRes.finalContent || '').slice(0, 1200),
              qaHistory,
              startedAt: pendingClarify?.startedAt || Date.now(),
              updatedAt: Date.now()
            }) || mainSession;

          const latencyMs = Date.now() - startMs;
          const completedTask = this.db.updateTask(task.id, {
            status: 'completed',
            progressPct: 100,
            resultSummary: String(clarifyRes.finalContent || '').slice(0, 240),
            promptTokens: aggUsage.promptTokens || 0,
            completionTokens: aggUsage.completionTokens || 0,
            costUsd: aggUsage.costUsd || 0,
            latencyMs
          });
          this.db.addAuditLog({
            nodeId: this.nodeId,
            pluginId: masterPluginId,
            sessionId: mainSession.id,
            action: 'task.clarifyInterviewRoundCompleted',
            severity: 'info',
            detail: { taskId: task.id, round, oneByOne, latencyMs, usage: aggUsage }
          });
          this.activeControllers.delete(task.id);
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'clarify_interview',
            pluginId: masterPluginId,
            message: clarifyRes.assistantMsg,
            session: mainSession
          });
          this.emitEvent?.(EVENTS.TASK_COMPLETED, {
            sessionId: mainSession.id,
            task: completedTask,
            message: clarifyRes.assistantMsg,
            session: mainSession,
            orchestration: clarifyOrchestration
          });
          this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
          return;
        }

        mainSession = this.#setPendingClarification(mainSession.id, null) || mainSession;
        effectiveRequirement = this.#formatClarifiedRequirement(initialRequirement, qaHistory, clarifyRes.finalContent);
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'clarify_interview',
          pluginId: masterPluginId,
          message: clarifyRes.assistantMsg,
          session: mainSession
        });
      } else if (isProceedingAfterClarify) {
        const finalQaHistory = Array.isArray(pendingClarify.qaHistory) ? [...pendingClarify.qaHistory] : [];
        finalQaHistory.push({
          question: pendingClarify.lastQuestion || '',
          answer: task.prompt
        });
        mainSession = this.#setPendingClarification(mainSession.id, null) || mainSession;
        effectiveRequirement = this.#formatClarifiedRequirement(pendingClarify.initialRequirement || '', finalQaHistory);
      }

      // Stage 1: Master Agent plans & divides work in the Main session (strictly read-only planning)
      const workerLabels = workerPluginIds.join(', ');
      const stageDesc = targetSliceCount > 1
        ? `子 Agent（轮询池：${workerLabels}，目标并行 ${targetSliceCount} 路，并发上限 ${effectiveConcurrency}x）`
        : `子 Agent（${workerLabels}，1 路完整编码落地）`;
      const masterPrompt = [
        `你当前担任【主 Agent（只读架构规划与任务分配）】，当前已启用严格顺序协同链路：主 Agent（${masterPluginId}，仅规划）→ ${stageDesc}${reviewerPluginId ? ` → 验收 Agent（${reviewerPluginId}，质量验收）` : ''}。`,
        `【严格分工红线 — 必读】本阶段（${masterPluginId}）仅负责只读调研工作区、架构设计、目标文件/目录结构规划、接口与数据契约定义，以及给下游子 Agent（${workerLabels}）拆解具体可落地的实现清单。**严禁在本阶段直接创建、修改或删除任何业务代码文件，严禁执行 npm install / npm run build / 脚手架初始化命令，也不要尝试编写最终交付物——全部编码、写文件、依赖安装与运行验证工作必须交给下一步子 Agent（${workerLabels}）完成。**`,
        `用户原始需求：${effectiveRequirement}`,
        targetSliceCount > 1
          ? [
              `请输出清晰的架构方案、公共接口契约，并将任务拆分为最多 ${targetSliceCount} 个【严格互斥文件归属】的并行分片（参考并发槽位：\n${previewSlots.map((sl) => `- 分片 #${sl.index + 1} [${sl.workerId}]：${sl.focus}`).join('\n')}\n）：`,
              `- 只要任务涉及多个模块或文件，请尽量拆满 ${targetSliceCount} 个分片以最大化并行提速；仅在改动极小（确实只有一两个文件）时才减少分片数。`,
              '- 同一个文件路径绝不能同时分配给两个分片；共享依赖/配置文件（如 `package.json`、公共入口）仅能指定给其中 1 个分片负责，避免多路并发写入或 `npm install` 锁冲突。',
              `- 请在回复末尾额外附带一个 \`\`\`json 代码块（用于调度器自动派发分片，勿省略）：\n\`\`\`json\n{"slices":[{"title":"分片职责标题","files":["relative/path/file1.js"],"summary":"该分片需落地的模块职责与接口契约"}]}\n\`\`\``
            ].join('\n')
          : `请输出清晰的架构方案、目标文件目录结构、关键接口契约与验证要点，交由 [${previewSlots[0].workerId}] 完整落地实现：完整落实主 Agent 规划与最终可启动交付`
      ].join('\n\n');

      const masterRes = await this.#runPluginStage({
        task,
        session: mainSession,
        pluginId: masterPluginId,
        stageRole: 'master_plan',
        stageLabel: `主 Agent 规划分工 (${targetSliceCount}路)`,
        stagePrompt: masterPrompt,
        attachments,
        images,
        progressStart: 5,
        progressEnd: 22,
        orchestration,
        allowManualReview: false,
        watchdog,
        controller
      });
      mainSession = masterRes.updatedSession;
      addUsage(masterRes.usage);

      this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
        sessionId: mainSession.id,
        taskId: task.id,
        stageRole: 'master_plan',
        pluginId: masterPluginId,
        message: masterRes.assistantMsg,
        session: mainSession
      });

      const workerSlices = buildOrchestrationWorkerSlices({
        masterContent: masterRes.finalContent,
        effectiveConcurrency,
        workerPluginIds
      });
      const isConcurrent = workerSlices.length > 1;

      // Stage 2: Parallel Worker Coding Barrier (all coding slices execute before consolidated review when multi-slice)
      const sliceOutcomes = new Array(workerSlices.length);
      let allWorkerTouchedFiles = [];

      await this.#runWithConcurrency(workerSlices, effectiveConcurrency, async (sl) => {
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        const subTitle =
          sl.total > 1 ? `子任务 #${sl.index + 1} · ${sl.focus}` : `子任务 · ${sl.focus}`;
        const subGoal = `分片 #${sl.index + 1}/${sl.total}（${sl.focus}）｜来自主会话：${mainSession.title}`;
        let subSession = this.#createChildHierarchySession({
          parentSession: mainSession,
          rootSession: mainSession,
          role: 'subtask',
          title: subTitle,
          goal: subGoal,
          pluginId: sl.workerId,
          taskId: task.id,
          sliceIndex: sl.index,
          sliceTotal: sl.total,
          focus: sl.focus,
          isConcurrent,
          reviewStatus: reviewerPluginId ? 'pending' : 'none'
        });

        const ownedFilesBlock =
          Array.isArray(sl.files) && sl.files.length > 0
            ? `【本分片独占文件清单（仅创建/修改以下文件，严禁修改其他分片文件）】\n${sl.files.map((f) => `- ${f}`).join('\n')}${sl.summary ? `\n分片说明：${sl.summary}` : ''}`
            : sl.summary
            ? `分片职责细则：${sl.summary}`
            : '';
        const peerFiles = workerSlices
          .filter((other) => other.index !== sl.index)
          .flatMap((other) => (Array.isArray(other.files) ? other.files : []));
        const peerFilesBlock =
          peerFiles.length > 0
            ? `【其他并行分片负责的文件（请勿新建或改写，直接按主 Agent 约定的导出接口/路径引用即可，勿等待对方完成）】\n${peerFiles.map((f) => `- ${f}`).join('\n')}`
            : '';

        const workerPrompt = [
          `你当前担任【子 Agent 编码执行分片 #${sl.index + 1}/${sl.total}（${sl.workerId}）】，聚焦职责：${sl.focus}。`,
          `用户原始需求：${effectiveRequirement}`,
          `主 Agent（${masterPluginId}）规划与分工方案：\n${buildCleanSharedPlanForWorkers(masterRes.finalContent, 14000, 2000)}`,
          ownedFilesBlock,
          peerFilesBlock,
          sl.total > 1
            ? `当前共 ${sl.total} 路并发执行（${effectiveConcurrency}x），请只专注于第 #${sl.index + 1} 路职责「${sl.focus}」对应文件的实际创建/修改与模块级自测，严禁覆盖或重写其他分片的文件；严禁读取或探测 IDE 内部数据库（*.sqlite）、日志目录或其他分片会话记录，也严禁在工作区创建或遗留 _*.py、_logs/ 等临时探测脚本；若本分片未分配 \`package.json\`，请勿重复执行全局 \`npm install\`，避免并发锁冲突。同时协同确保工作区最终具备可直接点击打开或后台静默启动的交付入口（如 \`index.html\`、\`.pptx\`/\`.pdf\`/\`.docx\` 成品文件，或无需交互输入的 \`package.json\` \`dev\`/\`start\` 服务 / Python / Node 入口）。`
            : '请严格依据主 Agent 的规划方案在工作区实际编写并落盘全部代码文件、完成必要构建/自测，并确保工作区根目录具备可直接点击打开或后台静默启动的交付入口（如 `index.html`、`.pptx`/`.pdf`/`.docx` 成品文件，或无需交互输入的 `package.json` `dev`/`start` 服务 / Python / Node 入口）。'
        ]
          .filter(Boolean)
          .join('\n\n');

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: subSession.id,
          taskId: task.id,
          pluginId: sl.workerId,
          role: 'user',
          content: workerPrompt,
          metadata: {
            parentSessionId: mainSession.id,
            sliceIndex: sl.index,
            sliceTotal: sl.total,
            focus: sl.focus
          }
        });

        const stageLabel =
          sl.total > 1 ? `子 Agent #${sl.index + 1}/${sl.total} 并行 (${sl.workerId})` : `子 Agent 执行 (${sl.workerId})`;

        const isTransientNetError = (err) =>
          /(socket hang up|econnreset|etimedout|fetch failed|other side closed|und_err_socket|epipe|http 50[234])/i.test(
            String(err?.message || err || '')
          );

        let workerRes;
        try {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              workerRes = await this.#runPluginStage({
                task,
                session: subSession,
                pluginId: sl.workerId,
                stageRole: 'worker_exec',
                stageLabel,
                stagePrompt: workerPrompt,
                attachments,
                images,
                progressStart: isConcurrent ? 25 : 26,
                progressEnd: reviewerPluginId ? 72 : 95,
                orchestration,
                allowManualReview: !reviewerPluginId,
                mirrorProgressSessionId: mainSession.id,
                watchdog,
                controller
              });
              break;
            } catch (tryErr) {
              if (attempt === 0 && !controller.signal.aborted && tryErr?.name !== 'AbortError' && isTransientNetError(tryErr)) {
                await new Promise((r) => setTimeout(r, 1800));
                if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
                continue;
              }
              throw tryErr;
            }
          }
        } catch (sliceErr) {
          if (controller.signal.aborted || sliceErr?.name === 'AbortError') {
            if (subSession && this.db.getSession(subSession.id)) {
              subSession =
                this.#updateSessionHierarchy(subSession.id, {
                  executionStatus: 'cancelled',
                  reviewStatus: reviewerPluginId ? 'cancelled' : 'none',
                  completedAt: Date.now(),
                  collapsedToDrawer: false
                }) || subSession;
              if (!this.suppressedCancelEvents.has(task.id) && mainSession.id !== subSession.id) {
                const abortMainMsg = this.db.insertMessage({
                  id: `msg-${crypto.randomUUID().slice(0, 8)}`,
                  seq: this.nextSeq(),
                  sessionId: mainSession.id,
                  taskId: task.id,
                  pluginId: sl.workerId,
                  role: 'assistant',
                  content: `### 子会话「${subSession.title}」已在当前进度停止\n- 已自动保留截至打断时的工作区文件与进度，可点击下方 **「▶ 从当前进度继续」** 或直接发送 **「继续」** 接续执行（不会重复主规划）。`,
                  metadata: {
                    orchestrationStage: 'worker_exec',
                    orchestrationStageLabel: `${stageLabel} · 已停止`,
                    interrupted: true,
                    jumpSessionId: subSession.id,
                    jumpSessionRole: 'subtask',
                    jumpSessionTitle: subSession.title
                  }
                });
                mainSession = this.db.getSession(mainSession.id) || mainSession;
                this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
                  sessionId: mainSession.id,
                  taskId: task.id,
                  stageRole: 'worker_exec',
                  pluginId: sl.workerId,
                  message: abortMainMsg,
                  session: mainSession
                });
              }
            }
            throw sliceErr;
          }
          const failedAt = Date.now();
          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              executionStatus: 'failed',
              reviewStatus: 'failed',
              completedAt: failedAt,
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;

          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: subSession.id,
            taskId: task.id,
            pluginId: sl.workerId,
            role: 'alert',
            content: `子任务 [${sl.workerId}] 执行失败：${sliceErr.message}`,
            metadata: { code: sliceErr.code || 'TASK_ERROR' }
          });

          const mainFailSummary = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: sl.workerId,
            role: 'assistant',
            content: `### 子会话「${subSession.title}」执行异常\n- 失败原因：${sliceErr.message}\n- 该并发子任务已保持展开标红提醒，可点击下方按钮进入子会话排查。`,
            metadata: {
              orchestrationStage: 'worker_exec',
              orchestrationStageLabel: `${stageLabel} · 异常`,
              failed: true,
              jumpSessionId: subSession.id,
              jumpSessionRole: 'subtask',
              jumpSessionTitle: subSession.title
            }
          });
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'worker_exec',
            pluginId: sl.workerId,
            message: mainFailSummary,
            session: this.db.getSession(mainSession.id) || mainSession
          });
          sliceOutcomes[sl.index] = {
            status: 'failed',
            reviewStatus: 'failed',
            subSession,
            error: sliceErr.message
          };
          return;
        }

        subSession = workerRes.updatedSession;
        addUsage(workerRes.usage);

        // Propagate touched files & completion milestone summary up to Main session
        if (Array.isArray(workerRes.touchedFiles) && workerRes.touchedFiles.length > 0) {
          allWorkerTouchedFiles = this.#mergeTouchedFileLists(allWorkerTouchedFiles, workerRes.touchedFiles);
          mainSession = this.sharedContextStore.updateContext(mainSession.id, {
            addTouchedFiles: workerRes.touchedFiles
          });
        }

        const workerDoneAt = Date.now();
        subSession =
          this.#updateSessionHierarchy(subSession.id, {
            executionStatus: 'completed',
            completedAt: workerDoneAt,
            reviewStatus: !reviewerPluginId ? 'none' : isConcurrent ? 'pending' : 'running'
          }) || subSession;

        const workerCardContent = buildProjectEndSummary({
          title: `子任务完成（${subSession.title}）`,
          goal: subSession.sharedContext?.goal || sl.focus || subSession.title,
          processText: `${sl.workerId} 完成分片编码落地`,
          implementationSources: [workerRes.cleanFinalContent || workerRes.finalContent],
          touchedFiles: workerRes.touchedFiles || [],
          statusText: reviewerPluginId ? '编码已完成，等待独立验收' : '编码已完成',
          footerHint: '完整对话与执行过程已沉淀至独立子会话。'
        });
        const mainWorkerSummaryMsg = this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: mainSession.id,
          taskId: task.id,
          pluginId: sl.workerId,
          role: 'assistant',
          content: workerCardContent,
          metadata: {
            adapterProtocol: workerRes.assistantMsg?.metadata?.adapterProtocol || sl.workerId,
            model: workerRes.assistantMsg?.metadata?.model || null,
            structuredSummary: true,
            touchedFiles: workerRes.touchedFiles || [],
            usage: workerRes.usage,
            latencyMs: workerRes.latencyMs,
            orchestrationStage: 'worker_exec',
            orchestrationStageLabel: stageLabel,
            jumpSessionId: subSession.id,
            jumpSessionRole: 'subtask',
            jumpSessionTitle: subSession.title,
            allowManualReview: !reviewerPluginId
          }
        });

        mainSession = this.db.getSession(mainSession.id) || mainSession;
        this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
          sessionId: mainSession.id,
          taskId: task.id,
          stageRole: 'worker_exec',
          pluginId: sl.workerId,
          message: mainWorkerSummaryMsg,
          session: mainSession
        });

        if (!reviewerPluginId || isConcurrent) {
          sliceOutcomes[sl.index] = {
            status: 'completed',
            reviewStatus: reviewerPluginId ? 'pending' : 'none',
            subSession,
            workerRes
          };
          return;
        }

        // Single-slice Stage 3: Third-party Reviewer verifies inside child Review-session under subSession
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const reviewTitle =
          sl.total > 1 ? `验收 #${sl.index + 1} · ${sl.focus}` : `验收 · ${sl.focus}`;
        let reviewSession = this.#createChildHierarchySession({
          parentSession: subSession,
          rootSession: mainSession,
          role: 'review',
          title: reviewTitle,
          goal: `第三方模型（${reviewerPluginId}）对子会话「${subSession.title}」执行质量验收`,
          pluginId: reviewerPluginId,
          taskId: task.id,
          sliceIndex: sl.index,
          sliceTotal: sl.total,
          focus: sl.focus,
          isConcurrent,
          reviewStatus: 'running'
        });

        const touchedList =
          (workerRes.touchedFiles || [])
            .map((f) => `- ${f.path} (${f.action || 'modified'} by ${f.pluginId || sl.workerId})`)
            .join('\n') || '- 暂无显式文件变更记录';

        const reviewPrompt = [
          `你当前担任【第三方验收 Agent（${reviewerPluginId}）】，请对子会话「${subSession.title}」的产出执行独立质量验收，并明确给出结论（通过 / 需修复项）。`,
          `用户原始需求：${task.prompt}`,
          `子任务职责与方案摘要：#${sl.index + 1} ${sl.focus}`,
          `子 Agent（${sl.workerId}）执行产出：\n${clipWithTail(workerRes.finalContent, 2600, 1000)}`,
          `工作区变更文件：\n${touchedList}`
        ].join('\n\n');

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: reviewSession.id,
          taskId: task.id,
          pluginId: reviewerPluginId,
          role: 'user',
          content: reviewPrompt,
          metadata: {
            parentSessionId: subSession.id,
            rootSessionId: mainSession.id,
            sliceIndex: sl.index
          }
        });

        try {
          const reviewRes = await this.#runPluginStage({
            task,
            session: reviewSession,
            pluginId: reviewerPluginId,
            stageRole: 'reviewer_verify',
            stageLabel: `验收 Agent #${sl.index + 1} (${reviewerPluginId})`,
            stagePrompt: reviewPrompt,
            progressStart: 74,
            progressEnd: 96,
            orchestration,
            allowManualReview: false,
            mirrorProgressSessionId: mainSession.id,
            watchdog,
            controller
          });
          addUsage(reviewRes.usage);

          const verdict = this.#evaluateReviewVerdict(reviewRes.finalContent);
          const reviewedAt = Date.now();
          reviewSession =
            this.#updateSessionHierarchy(reviewSession.id, {
              executionStatus: 'completed',
              reviewStatus: verdict,
              completedAt: reviewedAt
            }) || reviewSession;

          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              reviewStatus: verdict,
              completedAt: reviewedAt,
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;

          const verdictLabel = verdict === 'passed' ? '通过' : '需修复';
          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: subSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'handoff',
            content: `第三方模型（${reviewerPluginId}）已完成验收，结论：【${verdictLabel}】。详情已记录在验收会话「${reviewSession.title}」。`,
            metadata: {
              kind: 'review_completed',
              reviewVerdict: verdict,
              jumpSessionId: reviewSession.id,
              jumpSessionRole: 'review',
              jumpSessionTitle: reviewSession.title
            }
          });

          const sliceReviewContent = buildProjectEndSummary({
            title: `验收结论（${subSession.title}）：${verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}`,
            goal: subSession.sharedContext?.goal || sl.focus || subSession.title,
            processText: `${sl.workerId} 编码落地 → ${reviewerPluginId} 独立质量验收`,
            implementationSources: [
              workerRes.cleanFinalContent || workerRes.finalContent,
              reviewRes.cleanFinalContent || reviewRes.finalContent
            ],
            reviewText: reviewRes.cleanFinalContent || reviewRes.finalContent,
            touchedFiles: workerRes.touchedFiles || [],
            verdict,
            preferIssues: verdict !== 'passed',
            footerHint:
              isConcurrent && verdict === 'passed'
                ? '查看对应子会话或验收会话并切回主会话后，该并发子任务将按时间顺序自动收纳至主会话底部 `···`。'
                : verdict !== 'passed'
                ? '该子任务因验收未通过将保持展开标红提醒，请点击进入子会话或验收会话处理。'
                : ''
          });
          const mainReviewSummaryMsg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'assistant',
            content: sliceReviewContent,
            metadata: {
              model: reviewRes.assistantMsg?.metadata?.model || null,
              structuredSummary: true,
              usage: reviewRes.usage,
              latencyMs: reviewRes.latencyMs,
              orchestrationStage: 'reviewer_verify',
              orchestrationStageLabel: `验收 Agent (${reviewerPluginId}) · #${sl.index + 1}`,
              reviewVerdict: verdict,
              jumpSessionId: reviewSession.id,
              jumpSessionRole: 'review',
              jumpSessionTitle: reviewSession.title,
              subtaskSessionId: subSession.id
            }
          });

          mainSession = this.db.getSession(mainSession.id) || mainSession;
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'reviewer_verify',
            pluginId: reviewerPluginId,
            message: mainReviewSummaryMsg,
            session: mainSession
          });
          if (verdict === 'needs_fix') {
            await this.#emitAssistantReviewFailureReport({
              targetSessions: [reviewSession, mainSession],
              taskId: task.id,
              reviewerPluginId,
              workerPluginId: sl.workerId,
              subjectTitle: subSession.title,
              failureKind: 'needs_fix',
              errorMessage: '验收结论为需修复',
              reviewContent: reviewRes.finalContent || '',
              touchedFiles: workerRes.touchedFiles || [],
              jumpSession: reviewSession
            });
          }

          sliceOutcomes[sl.index] = {
            status: 'completed',
            reviewStatus: verdict,
            subSession,
            reviewSession,
            workerRes,
            reviewSummary: reviewRes.cleanFinalContent || reviewRes.finalContent
          };
        } catch (revErr) {
          if (controller.signal.aborted || revErr?.name === 'AbortError') {
            if (reviewSession && this.db.getSession(reviewSession.id)) {
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'cancelled',
                reviewStatus: 'cancelled',
                completedAt: Date.now()
              });
            }
            if (subSession && this.db.getSession(subSession.id)) {
              this.#updateSessionHierarchy(subSession.id, {
                reviewStatus: 'cancelled',
                completedAt: Date.now(),
                collapsedToDrawer: false
              });
            }
            throw revErr;
          }
          const failTs = Date.now();
          reviewSession =
            this.#updateSessionHierarchy(reviewSession.id, {
              executionStatus: 'failed',
              reviewStatus: 'failed',
              completedAt: failTs
            }) || reviewSession;
          subSession =
            this.#updateSessionHierarchy(subSession.id, {
              reviewStatus: 'failed',
              completedAt: failTs,
              seenAfterReview: false,
              collapsedToDrawer: false
            }) || subSession;

          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: reviewSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'alert',
            content: `验收 Agent [${reviewerPluginId}] 执行失败：${revErr.message}`,
            metadata: { code: revErr.code || 'REVIEW_ERROR' }
          });

          const mainRevFailMsg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'assistant',
            content: `### 验收异常（${subSession.title}）\n- 验收失败原因：${revErr.message}\n- 子任务已保持展开提醒，可进入验收会话查看详情。`,
            metadata: {
              orchestrationStage: 'reviewer_verify',
              orchestrationStageLabel: `验收 Agent (${reviewerPluginId}) · 异常`,
              reviewVerdict: 'failed',
              failed: true,
              jumpSessionId: reviewSession.id,
              jumpSessionRole: 'review',
              jumpSessionTitle: reviewSession.title
            }
          });
          mainSession = this.db.getSession(mainSession.id) || mainSession;
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'reviewer_verify',
            pluginId: reviewerPluginId,
            message: mainRevFailMsg,
            session: mainSession
          });
          await this.#emitAssistantReviewFailureReport({
            targetSessions: [reviewSession, mainSession],
            taskId: task.id,
            reviewerPluginId,
            workerPluginId: sl.workerId,
            subjectTitle: subSession.title,
            failureKind: 'failed',
            errorMessage: revErr?.message || '',
            touchedFiles: workerRes.touchedFiles || [],
            jumpSession: reviewSession
          });
          sliceOutcomes[sl.index] = {
            status: 'review_failed',
            reviewStatus: 'failed',
            subSession,
            reviewSession
          };
        }
      });

      if (controller.signal.aborted || !this.db.getSession(mainSession.id)) {
        throw new DOMException('Aborted', 'AbortError');
      }

      // Stage 2b: Automatic recovery pass for failed slices in multi-slice runs (before consolidated review)
      let recoverySub = null;
      let recRes = null;
      const failedSlices = workerSlices.filter((sl) => sliceOutcomes[sl.index]?.status === 'failed');
      if (failedSlices.length > 0 && workerSlices.length > 1 && !controller.signal.aborted) {
        const healthySlice = workerSlices.find((sl) => sliceOutcomes[sl.index]?.status === 'completed');
        const recoveryWorkerId = healthySlice?.workerId || workerPluginIds[0];
        recoverySub = this.#createChildHierarchySession({
          parentSession: mainSession,
          rootSession: mainSession,
          role: 'subtask',
          title: `子任务 · 自动补全失败分片 (${recoveryWorkerId})`,
          goal: `接力补全 ${failedSlices.length} 个异常分片未完成的编码与可启动交付`,
          pluginId: recoveryWorkerId,
          taskId: task.id,
          sliceIndex: workerSlices.length,
          sliceTotal: workerSlices.length + 1,
          focus: '补全缺失模块与可运行入口',
          isConcurrent: false,
          reviewStatus: reviewerPluginId ? 'pending' : 'none'
        });

        const existingFilesText =
          allWorkerTouchedFiles.map((f) => `- ${f.path}`).join('\n') || '- 暂无显式变更文件';
        const failedDesc = failedSlices
          .map((sl) => `- 分片 #${sl.index + 1} [${sl.workerId}]（${sl.focus}）：${sliceOutcomes[sl.index]?.error || '执行异常'}`)
          .join('\n');
        const recoveryPrompt = [
          `你当前担任【兜底补全子 Agent（${recoveryWorkerId}）】。由于部分并发编码分片执行异常，请基于现有工作区进度接力补全缺失代码并确保最终成品可完整运行：`,
          `失败分片清单：\n${failedDesc}`,
          `已完成的工作区文件（请保留其有效成果并集成衔接）：\n${existingFilesText}`,
          `用户原始需求：${task.prompt}`,
          `主 Agent（${masterPluginId}）规划方案：\n${clipWithTail(masterRes.finalContent, 3000, 900)}`,
          '请立即检查工作区现状，补全全部未实现模块以及可直接打开/后台启动的最终交付入口（如 `index.html`、`.pptx`/`.pdf`/`.docx` 或 `package.json`/服务入口），并完成自测验证。'
        ].join('\n\n');

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: recoverySub.id,
          taskId: task.id,
          pluginId: recoveryWorkerId,
          role: 'user',
          content: recoveryPrompt,
          metadata: { parentSessionId: mainSession.id, isRecovery: true }
        });

        try {
          recRes = await this.#runPluginStage({
            task,
            session: recoverySub,
            pluginId: recoveryWorkerId,
            stageRole: 'worker_exec',
            stageLabel: `子 Agent 兜底补全 (${recoveryWorkerId})`,
            stagePrompt: recoveryPrompt,
            attachments,
            images,
            progressStart: 70,
            progressEnd: reviewerPluginId ? 76 : 96,
            orchestration,
            allowManualReview: !reviewerPluginId,
            mirrorProgressSessionId: mainSession.id,
            watchdog,
            controller
          });
          recoverySub = recRes.updatedSession;
          addUsage(recRes.usage);
          if (Array.isArray(recRes.touchedFiles) && recRes.touchedFiles.length > 0) {
            allWorkerTouchedFiles = this.#mergeTouchedFileLists(allWorkerTouchedFiles, recRes.touchedFiles);
            mainSession = this.sharedContextStore.updateContext(mainSession.id, {
              addTouchedFiles: recRes.touchedFiles
            });
          }
          recoverySub =
            this.#updateSessionHierarchy(recoverySub.id, {
              executionStatus: 'completed',
              completedAt: Date.now(),
              reviewStatus: reviewerPluginId ? 'pending' : 'none'
            }) || recoverySub;

          for (const sl of failedSlices) {
            sliceOutcomes[sl.index] = {
              status: 'completed',
              reviewStatus: reviewerPluginId ? 'pending' : 'none',
              subSession: recoverySub,
              recoveredFromSlice: sl.index + 1,
              workerRes: recRes
            };
          }
          const recMsg = this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: mainSession.id,
            taskId: task.id,
            pluginId: recoveryWorkerId,
            role: 'assistant',
            content: `已通过 **${recoverySub.title}** 自动补全 ${failedSlices.length} 个异常分片的缺失模块${reviewerPluginId ? '（即将统一进入集成验收）' : ''}。`,
            metadata: {
              orchestrationStage: 'worker_exec',
              orchestrationStageLabel: `自动补全 (${recoveryWorkerId})`,
              touchedFiles: recRes.touchedFiles || [],
              jumpSessionId: recoverySub.id,
              jumpSessionRole: 'subtask',
              jumpSessionTitle: recoverySub.title
            }
          });
          mainSession = this.db.getSession(mainSession.id) || mainSession;
          this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
            sessionId: mainSession.id,
            taskId: task.id,
            stageRole: 'worker_exec',
            pluginId: recoveryWorkerId,
            message: recMsg,
            session: mainSession
          });
        } catch (recErr) {
          if (controller.signal.aborted || recErr?.name === 'AbortError') throw recErr;
          recoverySub =
            this.#updateSessionHierarchy(recoverySub.id, {
              executionStatus: 'failed',
              reviewStatus: 'failed',
              completedAt: Date.now(),
              collapsedToDrawer: false
            }) || recoverySub;
        }
      }

      // Stage 3 (multi-slice): Single consolidated integration review after all parallel workers finish
      if (isConcurrent && reviewerPluginId && !controller.signal.aborted) {
        const completedSubSessionsMap = new Map();
        for (const sl of workerSlices) {
          const outcome = sliceOutcomes[sl.index];
          if (outcome?.status === 'completed' && outcome.subSession?.id) {
            completedSubSessionsMap.set(outcome.subSession.id, outcome.subSession);
          }
        }
        const completedSubSessions = [...completedSubSessionsMap.values()];
        if (completedSubSessions.length > 0) {
          for (const subSess of completedSubSessions) {
            const updatedSub = this.#updateSessionHierarchy(subSess.id, { reviewStatus: 'running' });
            if (updatedSub) completedSubSessionsMap.set(subSess.id, updatedSub);
          }

          let reviewSession = this.#createChildHierarchySession({
            parentSession: mainSession,
            rootSession: mainSession,
            role: 'review',
            title: `验收 · 协同集成终验 (${workerSlices.length}路)`,
            goal: `第三方模型（${reviewerPluginId}）对 ${workerSlices.length} 路并发分片进行统一集成与可运行性终验`,
            pluginId: reviewerPluginId,
            taskId: task.id,
            sliceIndex: 0,
            sliceTotal: workerSlices.length,
            focus: '全分片集成联调与可启动交付终验',
            isConcurrent: true,
            reviewStatus: 'running'
          });

          const sliceSummaryBlocks = workerSlices
            .map((sl) => {
              const out = sliceOutcomes[sl.index];
              const filesTxt =
                Array.isArray(sl.files) && sl.files.length > 0 ? sl.files.join(', ') : '未预设固定路径';
              const statusTxt = out?.status === 'completed' ? '已完成' : `异常（${out?.error || '失败'}）`;
              const contentTxt = out?.workerRes?.finalContent
                ? clipWithTail(out.workerRes.finalContent, 1200, 400)
                : '(无产出文本)';
              return `#### 分片 #${sl.index + 1}/${sl.total} [${sl.workerId}] · ${sl.focus}（${statusTxt}）\n- 分配文件：${filesTxt}\n- 执行摘要：\n${contentTxt}`;
            })
            .join('\n\n');
          const touchedAllList =
            allWorkerTouchedFiles
              .map((f) => `- ${f.path} (${f.action || 'modified'} by ${f.pluginId || 'worker'})`)
              .join('\n') || '- 暂无显式文件变更记录';

          const consolidatedReviewPrompt = [
            `你当前担任【第三方协同集成验收 Agent（${reviewerPluginId}）】。${workerSlices.length} 路并行子 Agent 已全部编码完成并落盘，请基于完整工作区统一执行集成验收，核查跨分片接口引用、导入导出契约、冲突与缺失模块以及最终交付可运行性，并明确给出总结论（通过 / 需修复）。`,
            `用户原始需求：${effectiveRequirement}`,
            `主 Agent（${masterPluginId}）规划方案摘要：\n${clipWithTail(masterRes.finalContent, 2000, 600)}`,
            `各并发分片产出汇总：\n${sliceSummaryBlocks}`,
            `工作区全部变更文件（已去重）：\n${touchedAllList}`
          ].join('\n\n');

          this.db.insertMessage({
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            seq: this.nextSeq(),
            sessionId: reviewSession.id,
            taskId: task.id,
            pluginId: reviewerPluginId,
            role: 'user',
            content: consolidatedReviewPrompt,
            metadata: {
              parentSessionId: mainSession.id,
              rootSessionId: mainSession.id,
              consolidatedReview: true,
              sliceTotal: workerSlices.length
            }
          });

          try {
            const reviewRes = await this.#runPluginStage({
              task,
              session: reviewSession,
              pluginId: reviewerPluginId,
              stageRole: 'reviewer_verify',
              stageLabel: `验收 Agent 集成终验 (${reviewerPluginId})`,
              stagePrompt: consolidatedReviewPrompt,
              progressStart: 76,
              progressEnd: 96,
              orchestration,
              allowManualReview: false,
              mirrorProgressSessionId: mainSession.id,
              watchdog,
              controller
            });
            addUsage(reviewRes.usage);

            const verdict = this.#evaluateReviewVerdict(reviewRes.finalContent);
            const reviewedAt = Date.now();
            reviewSession =
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'completed',
                reviewStatus: verdict,
                completedAt: reviewedAt
              }) || reviewSession;

            const verdictLabel = verdict === 'passed' ? '通过' : '需修复';
            for (const subSess of completedSubSessionsMap.values()) {
              this.#updateSessionHierarchy(subSess.id, {
                reviewStatus: verdict,
                completedAt: reviewedAt,
                seenAfterReview: false,
                collapsedToDrawer: false
              });
              this.db.insertMessage({
                id: `msg-${crypto.randomUUID().slice(0, 8)}`,
                seq: this.nextSeq(),
                sessionId: subSess.id,
                taskId: task.id,
                pluginId: reviewerPluginId,
                role: 'handoff',
                content: `第三方模型（${reviewerPluginId}）已完成全分片集成验收，结论：【${verdictLabel}】。详情已记录在验收会话「${reviewSession.title}」。`,
                metadata: {
                  kind: 'review_completed',
                  reviewVerdict: verdict,
                  jumpSessionId: reviewSession.id,
                  jumpSessionRole: 'review',
                  jumpSessionTitle: reviewSession.title
                }
              });
            }

            for (const sl of workerSlices) {
              const out = sliceOutcomes[sl.index];
              if (out?.status === 'completed') {
                out.reviewStatus = verdict;
                out.reviewSession = reviewSession;
                out.reviewSummary = reviewRes.cleanFinalContent || reviewRes.finalContent;
                out.subSession = this.db.getSession(out.subSession?.id) || out.subSession;
              }
            }

            const consolidatedReviewContent = buildProjectEndSummary({
              title: `协同集成验收结论（${workerSlices.length} 路汇总）：${verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}`,
              goal: effectiveRequirement,
              processText: `${masterPluginId} 只读规划 → ${workerLabels} ${workerSlices.length} 路并发实现 → ${reviewerPluginId} 集成终验`,
              implementationSources: [
                ...workerSlices.map((sl) => sliceOutcomes[sl.index]?.workerRes?.cleanFinalContent || sliceOutcomes[sl.index]?.workerRes?.finalContent || ''),
                reviewRes.cleanFinalContent || reviewRes.finalContent
              ],
              reviewText: reviewRes.cleanFinalContent || reviewRes.finalContent,
              touchedFiles: allWorkerTouchedFiles,
              verdict,
              preferIssues: verdict !== 'passed',
              footerHint:
                verdict === 'passed'
                  ? '查看对应子会话或验收会话并切回主会话后，已通过的子任务将按时间顺序自动收纳至主会话底部 `···`。'
                  : '集成验收未通过，相关子任务将保持展开标红提醒，请点击进入验收会话处理。'
            });
            const mainReviewSummaryMsg = this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: mainSession.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'assistant',
              content: consolidatedReviewContent,
              metadata: {
                model: reviewRes.assistantMsg?.metadata?.model || null,
                structuredSummary: true,
                usage: reviewRes.usage,
                latencyMs: reviewRes.latencyMs,
                orchestrationStage: 'reviewer_verify',
                orchestrationStageLabel: `验收 Agent 集成终验 (${reviewerPluginId})`,
                reviewVerdict: verdict,
                jumpSessionId: reviewSession.id,
                jumpSessionRole: 'review',
                jumpSessionTitle: reviewSession.title
              }
            });

            mainSession = this.db.getSession(mainSession.id) || mainSession;
            this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
              sessionId: mainSession.id,
              taskId: task.id,
              stageRole: 'reviewer_verify',
              pluginId: reviewerPluginId,
              message: mainReviewSummaryMsg,
              session: mainSession
            });

            if (verdict === 'needs_fix') {
              await this.#emitAssistantReviewFailureReport({
                targetSessions: [reviewSession, mainSession],
                taskId: task.id,
                reviewerPluginId,
                workerPluginId: workerLabels,
                subjectTitle: reviewSession.title,
                failureKind: 'needs_fix',
                errorMessage: '协同集成验收结论为需修复',
                reviewContent: reviewRes.finalContent || '',
                touchedFiles: allWorkerTouchedFiles,
                jumpSession: reviewSession
              });
            }
          } catch (revErr) {
            if (controller.signal.aborted || revErr?.name === 'AbortError') {
              if (reviewSession && this.db.getSession(reviewSession.id)) {
                this.#updateSessionHierarchy(reviewSession.id, {
                  executionStatus: 'cancelled',
                  reviewStatus: 'cancelled',
                  completedAt: Date.now()
                });
              }
              for (const subSess of completedSubSessionsMap.values()) {
                if (this.db.getSession(subSess.id)) {
                  this.#updateSessionHierarchy(subSess.id, {
                    reviewStatus: 'cancelled',
                    completedAt: Date.now(),
                    collapsedToDrawer: false
                  });
                }
              }
              throw revErr;
            }
            const failTs = Date.now();
            reviewSession =
              this.#updateSessionHierarchy(reviewSession.id, {
                executionStatus: 'failed',
                reviewStatus: 'failed',
                completedAt: failTs
              }) || reviewSession;

            for (const subSess of completedSubSessionsMap.values()) {
              this.#updateSessionHierarchy(subSess.id, {
                reviewStatus: 'failed',
                completedAt: failTs,
                seenAfterReview: false,
                collapsedToDrawer: false
              });
            }
            for (const sl of workerSlices) {
              const out = sliceOutcomes[sl.index];
              if (out?.status === 'completed') {
                out.status = 'review_failed';
                out.reviewStatus = 'failed';
                out.reviewSession = reviewSession;
              }
            }

            this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: reviewSession.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'alert',
              content: `集成验收 Agent [${reviewerPluginId}] 执行失败：${revErr.message}`,
              metadata: { code: revErr.code || 'REVIEW_ERROR' }
            });

            const mainRevFailMsg = this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: mainSession.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'assistant',
              content: `### 集成验收异常（${reviewSession.title}）\n- 验收失败原因：${revErr.message}\n- 相关子任务已保持展开提醒，可进入验收会话查看详情。`,
              metadata: {
                orchestrationStage: 'reviewer_verify',
                orchestrationStageLabel: `验收 Agent (${reviewerPluginId}) · 异常`,
                reviewVerdict: 'failed',
                failed: true,
                jumpSessionId: reviewSession.id,
                jumpSessionRole: 'review',
                jumpSessionTitle: reviewSession.title
              }
            });
            mainSession = this.db.getSession(mainSession.id) || mainSession;
            this.emitEvent?.(EVENTS.TASK_STAGE_COMPLETED, {
              sessionId: mainSession.id,
              taskId: task.id,
              stageRole: 'reviewer_verify',
              pluginId: reviewerPluginId,
              message: mainRevFailMsg,
              session: mainSession
            });
            await this.#emitAssistantReviewFailureReport({
              targetSessions: [reviewSession, mainSession],
              taskId: task.id,
              reviewerPluginId,
              workerPluginId: workerLabels,
              subjectTitle: reviewSession.title,
              failureKind: 'failed',
              errorMessage: revErr?.message || '',
              touchedFiles: allWorkerTouchedFiles,
              jumpSession: reviewSession
            });
          }
        }
      }

      let finalLaunchTargets = [];
      const sameMainWorkspace =
        !mainSession.workspacePath ||
        normalizeFsPath(mainSession.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (sameMainWorkspace && typeof this.workspace.ensureDeliverableLaunchers === 'function') {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: workerPluginIds[0] || masterPluginId,
          touchedFiles: allWorkerTouchedFiles,
          allowAutoGenerate: true
        });
        finalLaunchTargets = ensured.launchTargets || [];
        if (Array.isArray(ensured.generatedFiles) && ensured.generatedFiles.length > 0) {
          allWorkerTouchedFiles = this.#mergeTouchedFileLists(allWorkerTouchedFiles, ensured.generatedFiles);
          mainSession = this.sharedContextStore.updateContext(mainSession.id, {
            addTouchedFiles: ensured.generatedFiles
          });
          for (const gf of ensured.generatedFiles) {
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              sessionId: mainSession.id,
              pluginId: gf.pluginId || workerPluginIds[0] || masterPluginId,
              path: gf.path,
              action: gf.action
            });
          }
        }
      }

      const validOutcomes = sliceOutcomes.filter(Boolean);
      const allPassed = validOutcomes.length === workerSlices.length && validOutcomes.every(
        (outcome) => outcome.status === 'completed' && (!reviewerPluginId || outcome.reviewStatus === 'passed')
      );
      const passedCnt = validOutcomes.filter((o) => o.reviewStatus === 'passed').length;
      const needsFixCnt = validOutcomes.filter((o) => o.reviewStatus === 'needs_fix').length;
      const failedCnt = validOutcomes.filter(
        (o) => o.status === 'failed' || o.reviewStatus === 'failed'
      ).length;
      const completedCnt = validOutcomes.filter((o) => o.status === 'completed').length;
      const orchVerdict = reviewerPluginId
        ? allPassed
          ? 'passed'
          : needsFixCnt > 0
            ? 'needs_fix'
            : failedCnt > 0
              ? 'failed'
              : null
        : null;
      const orchFooterParts = [];
      if (finalLaunchTargets.length === 0 && failedCnt > 0) {
        orchFooterParts.push(`⚠ 部分编码子任务异常（${failedCnt} 项），当前工作区尚未生成网页或可直接打开的成品入口；可点击失败子会话重试或补充生成。`);
      }
      orchFooterParts.push(
        isConcurrent && reviewerPluginId && passedCnt > 0
          ? '点击左侧子任务的「✓ 待查看」或验收会话的「✓ 通过」按钮，即可将该子任务连同验收会话收纳至底部 `···`。'
          : '可在左侧会话树点击任意「子会话」或「验收会话」查看完整推导与过程。'
      );
      const orchSummaryContent = buildProjectEndSummary({
        title: `协同任务执行汇总（共 ${validOutcomes.length} 个子会话）`,
        goal: effectiveRequirement || mainSession.sharedContext?.goal || mainSession.goal || '',
        processText: `${masterPluginId}（只读规划）→ ${workerLabels}（编码落地 · ${validOutcomes.length} 路）${reviewerPluginId ? ` → ${reviewerPluginId}（独立验收：通过 ${passedCnt}/${validOutcomes.length}${needsFixCnt ? `，需修复 ${needsFixCnt}` : ''}${failedCnt ? `，异常 ${failedCnt}` : ''}）` : `（已完成 ${completedCnt}/${validOutcomes.length}${failedCnt ? `，异常 ${failedCnt}` : ''}）`}`,
        implementationSources: [
          ...validOutcomes.map((o) => o.workerRes?.cleanFinalContent || o.workerRes?.finalContent || ''),
          masterRes?.cleanFinalContent || masterRes?.finalContent || ''
        ],
        reviewText: validOutcomes.map((o) => o.reviewSummary || '').filter(Boolean).pop() || '',
        touchedFiles: allWorkerTouchedFiles,
        verdict: orchVerdict,
        statusText: !reviewerPluginId ? `已完成 ${completedCnt}/${validOutcomes.length} 路子任务` : '',
        preferIssues: orchVerdict === 'needs_fix',
        footerHint: orchFooterParts.join('\n'),
        maxBullets: 3
      });
      const finalMsgPluginId = reviewerPluginId || masterPluginId;
      const latencyMs = Date.now() - startMs;
      const finalSummaryMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: mainSession.id,
        taskId: task.id,
        pluginId: finalMsgPluginId,
        role: 'assistant',
        content: orchSummaryContent,
        metadata: {
          orchestrationStage: 'orchestration_summary',
          orchestrationStageLabel: '协同总览 · 汇总完成',
          structuredSummary: true,
          touchedFiles: allWorkerTouchedFiles,
          launchTargets: finalLaunchTargets,
          usage: aggUsage,
          latencyMs,
          orchestration
        }
      });

      mainSession = this.db.getSession(mainSession.id) || mainSession;
      if (!allPassed) {
        const failedReviewSlice = workerSlices.find((sl) => {
          const outcome = sliceOutcomes[sl.index];
          return outcome?.status === 'review_failed' || (outcome?.status === 'completed' && outcome?.reviewStatus === 'needs_fix');
        });
        const failedWorkerSlice = workerSlices.find((sl) => sliceOutcomes[sl.index]?.status === 'failed');
        const failedSlice = failedReviewSlice || failedWorkerSlice;
        const failedAtReview = Boolean(failedReviewSlice);
        const deliveryFailurePluginId = failedAtReview
          ? reviewerPluginId
          : failedWorkerSlice?.workerId || reviewerPluginId || masterPluginId;
        this.db.updateTask(task.id, { promptTokens: aggUsage.promptTokens, completionTokens: aggUsage.completionTokens, costUsd: aggUsage.costUsd, resultSummary: `协同交付未通过：需修复 ${needsFixCnt}，失败 ${failedCnt}` });
        throw Object.assign(
          new Error(`协同交付未通过独立验收（通过 ${passedCnt}/${workerSlices.length}，需修复 ${needsFixCnt}，异常 ${failedCnt}）`),
          {
            code: 'DELIVERY_INCOMPLETE',
            _stagePluginId: deliveryFailurePluginId,
            _deliveryStageRole: failedAtReview ? 'reviewer_verify' : failedSlice ? 'worker_exec' : null
          }
        );
      }
      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: buildCompactTaskResultSummary(orchSummaryContent),
        promptTokens: aggUsage.promptTokens,
        completionTokens: aggUsage.completionTokens,
        costUsd: aggUsage.costUsd,
        latencyMs
      });
      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: finalMsgPluginId,
        sessionId: mainSession.id,
        action: 'task.completed',
        severity: 'info',
        detail: {
          taskId: task.id,
          latencyMs,
          usage: aggUsage,
          orchestration,
          subtaskCount: validOutcomes.length,
          passedCnt,
          needsFixCnt,
          failedCnt
        }
      });
      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: mainSession.id,
        task: completedTask,
        message: finalSummaryMsg,
        session: mainSession,
        orchestration
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: mainSession });
    } catch (err) {
      this.#handleTaskFailure(task, mainSession, err, controller, startMs);
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  async #executeManualReviewLoop({ task, session, reviewSession, reviewerPluginId, customNote = '', controller }) {
    const startMs = Date.now();
    try {
      const targetSession = reviewSession || session;
      const recent = this.db.listMessages(session.id, 10).filter((m) => m.role === 'assistant');
      const latestOutputs =
        recent
          .slice(-3)
          .map((m) => `[${m.pluginId}]: ${truncateTextToTokenBudget(String(m.content || ''), 1600, { mode: 'head_tail', label: `${m.pluginId} 输出` })}`)
          .join('\n\n') || '（暂无前序输出）';
      const touchedList =
        (session.sharedContext?.touchedFiles || []).map((f) => `- ${f.path} (${f.action} by ${f.pluginId})`).join('\n') ||
        '- 暂无变更文件';

      const reviewPrompt = [
        `你当前担任【第三方验收 Agent（${reviewerPluginId}）】，请对会话「${session.title}」中的任务完成情况与工作区改动执行完整质量验收。`,
        `会话任务目标：${session.sharedContext?.goal || session.goal || ''}`,
        customNote ? `用户指定验收重点：${customNote}` : '',
        `前序 Agent 执行产出：\n${latestOutputs}`,
        `工作区变更文件清单：\n${touchedList}`,
        '请检查边界条件、代码正确性及是否满足任务目标，并明确给出验收结论（通过 / 需修复）。请在最终回复末尾简明概括本项目已落地的粗略实现方案与验收结论，勿将读取文件/截断重试等过程独白混入最终结论。'
      ]
        .filter(Boolean)
        .join('\n\n');

      const reviewRes = await this.#runPluginStage({
        task,
        session: targetSession,
        pluginId: reviewerPluginId,
        stageRole: 'reviewer_verify',
        stageLabel: `验收 Agent 验收 (${reviewerPluginId})`,
        stagePrompt: reviewPrompt,
        progressStart: 12,
        progressEnd: 96,
        orchestration: null,
        allowManualReview: false,
        mirrorProgressSessionId: session.id,
        controller
      });

      const verdict = this.#evaluateReviewVerdict(reviewRes.finalContent);
      const reviewedAt = Date.now();
      let updatedReviewSession = targetSession;
      if (reviewSession) {
        updatedReviewSession =
          this.#updateSessionHierarchy(reviewSession.id, {
            executionStatus: 'completed',
            reviewStatus: verdict,
            completedAt: reviewedAt
          }) || reviewRes.updatedSession;
      }

      if (session.sessionRole === 'subtask') {
        this.#updateSessionHierarchy(session.id, {
          reviewStatus: verdict,
          completedAt: reviewedAt,
          seenAfterReview: false,
          collapsedToDrawer: false
        });
      }

      const sameReviewWorkspace =
        !session.workspacePath ||
        normalizeFsPath(session.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      let reviewLaunchTargets = [];
      if (
        verdict === 'passed' &&
        sameReviewWorkspace &&
        typeof this.workspace.ensureDeliverableLaunchers === 'function'
      ) {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: reviewerPluginId,
          touchedFiles: session.sharedContext?.touchedFiles || [],
          allowAutoGenerate: false
        });
        reviewLaunchTargets = ensured.launchTargets || [];
      }

      const implMessages = recent.filter((m) => {
        const stg = m.metadata?.orchestrationStage || '';
        return stg !== 'orchestration_summary' && !/^###\s*(?:人工验收结论|验收结论|协同集成验收结论|协同任务执行汇总)/.test(String(m.content || '').trim());
      });
      const manualReviewSummary = buildProjectEndSummary({
        title: `人工验收结论（${verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}）`,
        goal: session.sharedContext?.goal || session.goal || session.title,
        processText: `由 ${reviewerPluginId} 对会话「${session.title}」产出完成第三方质量验收`,
        implementationSources: [
          ...implMessages.slice(-2).map((m) => m.content),
          reviewRes.cleanFinalContent || reviewRes.finalContent
        ],
        reviewText: reviewRes.cleanFinalContent || reviewRes.finalContent,
        touchedFiles: session.sharedContext?.touchedFiles || [],
        verdict,
        preferIssues: verdict !== 'passed',
        footerHint: `完整验收过程已保存至子级验收会话「${updatedReviewSession.title}」。`
      });
      const parentSummaryMsg =
        reviewSession && reviewSession.id !== session.id
          ? this.db.insertMessage({
              id: `msg-${crypto.randomUUID().slice(0, 8)}`,
              seq: this.nextSeq(),
              sessionId: session.id,
              taskId: task.id,
              pluginId: reviewerPluginId,
              role: 'assistant',
              content: manualReviewSummary,
              metadata: {
                orchestrationStage: 'reviewer_verify',
                orchestrationStageLabel: `验收 Agent (${reviewerPluginId})`,
                model: reviewRes.assistantMsg?.metadata?.model || null,
                structuredSummary: true,
                reviewVerdict: verdict,
                launchTargets: reviewLaunchTargets,
                usage: reviewRes.usage,
                latencyMs: reviewRes.latencyMs,
                jumpSessionId: updatedReviewSession.id,
                jumpSessionRole: 'review',
                jumpSessionTitle: updatedReviewSession.title
              }
            })
          : reviewRes.assistantMsg;

      const latestParentSession = this.db.getSession(session.id) || session;
      const latencyMs = Date.now() - startMs;
      if (verdict !== 'passed') {
        this.db.updateTask(task.id, { promptTokens: reviewRes.usage?.promptTokens || 0, completionTokens: reviewRes.usage?.completionTokens || 0, costUsd: reviewRes.usage?.costUsd || 0 });
        throw Object.assign(new Error('独立验收未通过，请修复后复验'), {
          code: 'REVIEW_REJECTED',
          _failureKind: 'needs_fix',
          _reviewContent: reviewRes.finalContent || ''
        });
      }
      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: buildCompactTaskResultSummary(reviewRes.cleanFinalContent || reviewRes.finalContent),
        promptTokens: reviewRes.usage.promptTokens || 0,
        completionTokens: reviewRes.usage.completionTokens || 0,
        costUsd: reviewRes.usage.costUsd || 0,
        latencyMs
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: reviewerPluginId,
        sessionId: session.id,
        action: 'task.reviewCompleted',
        severity: 'info',
        detail: {
          taskId: task.id,
          reviewSessionId: updatedReviewSession.id,
          verdict,
          latencyMs,
          usage: reviewRes.usage
        }
      });

      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: session.id,
        task: completedTask,
        message: parentSummaryMsg,
        session: latestParentSession
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: latestParentSession });
    } catch (err) {
      const isCancelled = controller.signal.aborted || err?.name === 'AbortError';
      if (reviewSession && this.db.getSession(reviewSession.id)) {
        this.#updateSessionHierarchy(reviewSession.id, {
          executionStatus: isCancelled ? 'cancelled' : 'failed',
          reviewStatus: isCancelled ? 'cancelled' : 'failed',
          completedAt: Date.now()
        });
      }
      if (session.sessionRole === 'subtask' && this.db.getSession(session.id)) {
        this.#updateSessionHierarchy(session.id, {
          reviewStatus: isCancelled ? 'cancelled' : 'failed',
          collapsedToDrawer: false
        });
      }
      this.#handleTaskFailure(task, session, err, controller, startMs);
      if (!isCancelled) {
        await this.#emitAssistantReviewFailureReport({
          targetSessions: [reviewSession, session].filter(Boolean),
          taskId: task.id,
          reviewerPluginId,
          subjectTitle: (reviewSession || session).title,
          failureKind: err?._failureKind || 'failed',
          errorMessage: err?.message || '',
          reviewContent: err?._reviewContent || '',
          touchedFiles: session.sharedContext?.touchedFiles || [],
          jumpSession: reviewSession || session
        });
      }
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  async #executeTaskLoop({
    task,
    session,
    instance,
    controller,
    watchdog = null,
    attachments = [],
    images = []
  }) {
    const startMs = Date.now();
    let streamedText = '';
    const latestHandoff = session.sharedContext?.handoffLogs?.slice(-1)[0]?.pack || null;
    const recentMessages = this.db.listMessages(session.id, 16);
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    const baseAgentConfig = cfgMgr?.getAgentModelConfig?.(task.pluginId) || null;
    this.#assertPluginEndpointAllowed(task.pluginId, session.id);
    const activeModel = baseAgentConfig?.model || null;
    const pendingClarify = session.sharedContext?.pendingClarification?.active
      ? session.sharedContext.pendingClarification
      : null;
    const shouldStartClarify = !pendingClarify && isClarificationFirstRequest(task.prompt);
    const isProceedingAfterClarify = Boolean(pendingClarify && isProceedAfterClarificationRequest(task.prompt));
    const isClarifyTurn = shouldStartClarify || (Boolean(pendingClarify) && !isProceedingAfterClarify);
    const clarifyRound = isClarifyTurn ? (pendingClarify?.rounds || 0) + 1 : 0;
    const clarifyOneByOne = isClarifyTurn
      ? (pendingClarify ? Boolean(pendingClarify.oneByOne) : isOneQuestionAtATimeRequest(task.prompt))
      : false;
    const clarifyInitialRequirement = pendingClarify?.initialRequirement || task.prompt;
    const clarifyQaHistory = Array.isArray(pendingClarify?.qaHistory) ? [...pendingClarify.qaHistory] : [];
    if (pendingClarify) {
      clarifyQaHistory.push({
        question: pendingClarify.lastQuestion || '',
        answer: task.prompt
      });
    }
    let singleEffectivePrompt = task.prompt;
    if (isClarifyTurn) {
      singleEffectivePrompt = this.#buildClarifyInterviewPrompt({
        round: clarifyRound,
        oneByOne: clarifyOneByOne,
        initialRequirement: clarifyInitialRequirement,
        qaHistory: clarifyQaHistory,
        latestAnswer: pendingClarify ? task.prompt : ''
      });
    } else if (isProceedingAfterClarify) {
      this.#setPendingClarification(session.id, null);
      singleEffectivePrompt = this.#formatClarifiedRequirement(clarifyInitialRequirement, clarifyQaHistory);
    } else if (isResumeInterruptedTaskRequest(task.prompt) && session.sharedContext?.interruptedCheckpoint) {
      const cpBlock = this.#formatCheckpointPromptBlock(session.sharedContext.interruptedCheckpoint);
      const extraNote = extractResumeNote(task.prompt);
      singleEffectivePrompt = [
        '【断点续跑要求】你正在接续刚才被打断的任务。请严格承接下方已有文件与进度继续完成剩余工作，严禁推倒重来或重写已完成部分。',
        cpBlock,
        extraNote ? `用户补充要求：${extraNote}` : ''
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const singleStageRole = isClarifyTurn ? 'clarify_interview' : 'single';
    const preflight = this.#applyDefensePreFlight({
      prompt: singleEffectivePrompt,
      pluginId: task.pluginId,
      model: activeModel,
      agentConfig: baseAgentConfig,
      watchdog
    });
    const agentConfig = preflight.effectiveAgentConfig;
    const activeAuthMode = agentConfig?.authMode || 'official';
    const taskSpec = agentConfig?.activeModelSpec || null;
    const taskBudget = resolveContextBudget({
      model: activeModel || '',
      contextWindow: taskSpec?.effectiveContextWindow || taskSpec?.contextWindow || null,
      maxOutputTokens: taskSpec?.maxOutputTokens || null,
      reasoningEffort: agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium'
    });
    const ctxPrompt = await this.#prepareModelContext({
      session,
      rawPrompt: preflight.prompt,
      currentTaskId: task.id,
      targetBudget: taskBudget,
      targetPluginId: task.pluginId,
      taskId: task.id,
      controller
    });
    const taskShellHint = !isClarifyTurn
      ? buildTerminalShellPromptHint(cfgMgr?.getTerminalShell?.() || 'powershell', {
          workspaceRoot: this.workspace?.getRoot?.() || ''
        })
      : '';
    const promptWithShell = taskShellHint ? `${ctxPrompt.prompt}\n\n${taskShellHint}` : ctxPrompt.prompt;
    const safeTaskPrompt = truncateTextToTokenBudget(
      promptWithShell,
      Math.max(512, Math.floor(taskBudget.maxInputTokens * 0.72)),
      { mode: 'head_tail', label: `${task.pluginId} 任务上下文` }
    );

    const wsSnapshotRef = {
      current:
        normalizeFsPath(session.workspacePath || '') === normalizeFsPath(this.workspace.getRoot?.() || '')
          ? this.workspace.captureFileSnapshot?.() || null
          : null
    };
    const liveCliTouched = [];
    let reasoningBuffer = '';
    const executionSteps = [];

    try {
      const result = await instance.runTask({
        taskId: task.id,
        sessionId: session.id,
        prompt: safeTaskPrompt,
        rawPrompt: task.prompt,
        stageRole: isClarifyTurn ? 'clarify_interview' : null,
        attachments,
        images,
        imagePaths: Array.isArray(images) ? images.map((i) => i.absPath).filter(Boolean) : [],
        model: activeModel,
        authMode: activeAuthMode,
        agentConfig,
        sharedContext: session.sharedContext,
        handoffPack: latestHandoff,
        recentMessages: ctxPrompt.priorMessages.length > 0 ? ctxPrompt.priorMessages : recentMessages,
        conversationHistory: ctxPrompt.conversationHistory,
        signal: controller.signal,
        onReasoning: (reasoningText) => {
          if (!reasoningText) return;
          const chunk = String(reasoningText);
          if (reasoningBuffer.length < 12000) {
            reasoningBuffer += chunk.slice(0, 12000 - reasoningBuffer.length);
          }
          this.#recordWatchdogActivity(task.id, {
            pluginId: task.pluginId,
            stageRole: singleStageRole,
            reasoning: chunk
          });
          this.emitEvent?.(EVENTS.TASK_REASONING, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: task.pluginId,
            delta: chunk
          });
        },
        onDelta: (deltaText) => {
          streamedText += deltaText;
          this.#recordWatchdogActivity(task.id, {
            pluginId: task.pluginId,
            stageRole: singleStageRole,
            delta: deltaText
          });
          this.emitEvent?.(EVENTS.TASK_DELTA, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: task.pluginId,
            delta: deltaText
          });
        },
        onTool: (toolInfo) => {
          const stepMeta = this.#formatToolStepMeta(toolInfo);
          this.#recordTraceStep(executionSteps, stepMeta);
          this.#recordWatchdogActivity(task.id, {
            pluginId: task.pluginId,
            stageRole: singleStageRole,
            tool: toolInfo
          });
          this.emitEvent?.(EVENTS.TASK_TOOL, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: task.pluginId,
            ...toolInfo
          });
          if (
            toolInfo?.files?.length > 0 ||
            (toolInfo?.status === 'done' && /command|file_change|cli/i.test(String(toolInfo?.tool || '')))
          ) {
            const synced = this.#syncCliWorkspaceChanges({
              session,
              pluginId: task.pluginId,
              toolInfo,
              snapshotRef: wsSnapshotRef
            });
            if (synced.length > 0) liveCliTouched.push(...synced);
          }
        },
        onProgress: (progressPct, stageLabel, progressMeta = null) => {
          const ctxNote = String(progressMeta?.contextUsage?.note || '').trim();
          if (ctxNote) {
            this.#recordTraceStep(executionSteps, {
              kind: 'stage',
              label: '上下文压缩',
              detail: ctxNote,
              status: 'done'
            });
          } else if (stageLabel) {
            this.#recordTraceStep(executionSteps, {
              kind: 'stage',
              label: '阶段进度',
              detail: String(stageLabel),
              status: Number(progressPct) >= 95 ? 'done' : 'running'
            });
          }
          this.#recordWatchdogActivity(task.id, {
            pluginId: task.pluginId,
            stageRole: singleStageRole,
            stageLabel
          });
          this.db.updateTask(task.id, { progressPct });
          this.emitEvent?.(EVENTS.TASK_PROGRESS, {
            sessionId: session.id,
            taskId: task.id,
            pluginId: task.pluginId,
            progressPct,
            stageLabel,
            ...(progressMeta?.contextUsage ? { contextUsage: progressMeta.contextUsage } : {})
          });
        },
        onActivity: () => this.#recordWatchdogActivity(task.id, {
          pluginId: task.pluginId,
          stageRole: singleStageRole
        })
      });

      if (controller.signal.aborted || !this.db.getSession(session.id)) {
        const suppressed = this.suppressedCancelEvents.delete(task.id);
        if (this.db.getSession(session.id)) {
          const syncedOnCancel = this.#syncCliWorkspaceChanges({
            session,
            pluginId: task.pluginId,
            snapshotRef: wsSnapshotRef
          });
          const cancelTouched = this.#mergeTouchedFileLists(liveCliTouched, syncedOnCancel);
          this.#finalizeTraceSteps(executionSteps);
          this.#saveInterruptedCheckpoint({
            session,
            pluginId: task.pluginId,
            stageRole: singleStageRole,
            partialText: streamedText,
            touchedFiles: cancelTouched,
            executionSteps
          });
          const cancelled = this.db.updateTask(task.id, {
            status: 'cancelled',
            progressPct: 100,
            latencyMs: Date.now() - startMs,
            resultSummary: suppressed ? '任务已由破解防御介入中止' : '任务已被用户取消'
          });
          if (!suppressed) {
            this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: session.id, task: cancelled });
          }
        }
        return;
      }

      const rawFinalContent = result?.content || streamedText || '(已完成执行)';
      const clarifyReady = isClarifyTurn && /\[CLARIFICATION_READY\]/i.test(rawFinalContent);
      const finalContent = isClarifyTurn
        ? (rawFinalContent.replace(/\s*\[CLARIFICATION_READY\]\s*/gi, '').trim() || rawFinalContent)
        : rawFinalContent;
      const singleReplySplit = isClarifyTurn
        ? { finalBody: finalContent, processNarration: '', hadNarration: false }
        : splitProcessNarrationAndFinalReply(finalContent, {
            finalTurnContent: result?.finalTurnContent || '',
            intermediateNarration: result?.intermediateNarration || ''
          });
      const cleanFinalContent = singleReplySplit.finalBody || finalContent;
      const usage = result?.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 };
      const latencyMs = Date.now() - startMs;
      const finalSynced = this.#syncCliWorkspaceChanges({
        session,
        pluginId: task.pluginId,
        snapshotRef: wsSnapshotRef,
        extraTouched: result?.touchedFiles || []
      });
      let mergedTouchedFiles = this.#mergeTouchedFileLists(result?.touchedFiles || [], liveCliTouched, finalSynced);
      let launchTargets = [];
      const sameWorkspace =
        !session.workspacePath ||
        normalizeFsPath(session.workspacePath) === normalizeFsPath(this.workspace.getRoot?.() || '');
      if (!isClarifyTurn && sameWorkspace && typeof this.workspace.ensureDeliverableLaunchers === 'function') {
        const ensured = this.workspace.ensureDeliverableLaunchers({
          pluginId: task.pluginId,
          touchedFiles: mergedTouchedFiles,
          allowAutoGenerate: true
        });
        launchTargets = ensured.launchTargets || [];
        if (Array.isArray(ensured.generatedFiles) && ensured.generatedFiles.length > 0) {
          mergedTouchedFiles = this.#mergeTouchedFileLists(mergedTouchedFiles, ensured.generatedFiles);
          for (const gf of ensured.generatedFiles) {
            this.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
              rootDir: this.workspace.getRoot(),
              sessionId: session.id,
              pluginId: gf.pluginId || task.pluginId,
              path: gf.path,
              action: gf.action
            });
          }
        }
      }

      // Update shared cross-Agent context with outcomes from this sub-branch
      let updatedSession = this.sharedContextStore.updateContext(session.id, {
        upsertMilestones: result?.milestonesUpdate || [
          {
            title: `[${task.pluginId}] ${task.prompt.slice(0, 40)}`,
            status: 'completed',
            ownerPlugin: task.pluginId
          }
        ],
        addDecisions: result?.decisions || [],
        addTouchedFiles: mergedTouchedFiles,
        addOpenIssues: result?.openIssues || []
      });

      if (isClarifyTurn) {
        const singleDoneClarify = clarifyRound >= 2 && clarifyReady;
        updatedSession =
          this.#setPendingClarification(
            session.id,
            singleDoneClarify
              ? null
              : {
                  active: true,
                  initialRequirement: clarifyInitialRequirement,
                  oneByOne: clarifyOneByOne,
                  rounds: clarifyRound,
                  lastQuestion: String(finalContent || '').slice(0, 1200),
                  qaHistory: clarifyQaHistory,
                  startedAt: pendingClarify?.startedAt || Date.now(),
                  updatedAt: Date.now()
                }
          ) || updatedSession;
      }

      this.#finalizeTraceSteps(executionSteps);
      this.#clearInterruptedCheckpoint(session.id);

      const assistantMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: session.id,
        taskId: task.id,
        pluginId: task.pluginId,
        role: 'assistant',
        content: cleanFinalContent,
        metadata: {
          adapterProtocol: result?.adapterProtocol || task.pluginId,
          model: activeModel,
          authMode: activeAuthMode,
          touchedFiles: mergedTouchedFiles,
          launchTargets,
          usage,
          latencyMs,
          ...(isClarifyTurn ? { orchestrationStage: 'clarify_interview', orchestrationStageLabel: `需求澄清 第 ${clarifyRound} 轮` } : {}),
          allowManualReview: !isClarifyTurn,
          ...(singleReplySplit.hadNarration
            ? { processNarration: singleReplySplit.processNarration.slice(0, 12000) }
            : {}),
          ...(reasoningBuffer.trim() ? { reasoningSummary: reasoningBuffer.trim().slice(0, 8000) } : {}),
          ...(executionSteps.length > 0 ? { executionSteps } : {})
        }
      });

      const completedTask = this.db.updateTask(task.id, {
        status: 'completed',
        progressPct: 100,
        resultSummary: buildCompactTaskResultSummary(cleanFinalContent),
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        costUsd: usage.costUsd || 0,
        latencyMs
      });

      this.monitorService?.recordLlmCall?.({
        pluginId: task.pluginId,
        ok: true,
        promptTokens: usage.promptTokens || 0,
        completionTokens: usage.completionTokens || 0,
        costUsd: usage.costUsd || 0,
        latencyMs
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: task.pluginId,
        sessionId: session.id,
        action: 'task.completed',
        severity: 'info',
        detail: { taskId: task.id, latencyMs, usage }
      });

      this.activeControllers.delete(task.id);
      this.emitEvent?.(EVENTS.TASK_COMPLETED, {
        sessionId: session.id,
        task: completedTask,
        message: assistantMsg,
        session: updatedSession
      });
      this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updatedSession });
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        const syncedOnErr = this.#syncCliWorkspaceChanges({
          session,
          pluginId: task.pluginId,
          snapshotRef: wsSnapshotRef,
          extraTouched: err?.touchedFiles || []
        });
        const abortTouched = this.#mergeTouchedFileLists(err?.touchedFiles || [], liveCliTouched, syncedOnErr);
        this.#finalizeTraceSteps(executionSteps);
        this.#saveInterruptedCheckpoint({
          session,
          pluginId: task.pluginId,
          stageRole: singleStageRole,
          partialText: err?.partialContent || streamedText,
          touchedFiles: abortTouched,
          executionSteps
        });
      }
      this.#handleTaskFailure(task, session, err, controller, startMs);
    } finally {
      this.#stopTaskWatchdog(task.id);
      this.activeControllers.delete(task.id);
    }
  }

  #estimateTaskBudgetMs({ prompt, orchestration = null, sensitivity = 'balanced', overrideBudgetMs = null }) {
    const rawOverride = Number(overrideBudgetMs);
    if (Number.isFinite(rawOverride) && rawOverride > 0) {
      return Math.round(rawOverride);
    }
    const text = String(prompt || '').toLowerCase();
    let baseMs = 42_000;
    if (text.length > 260) baseMs += 14_000;
    if (/(重构|架构|全量|多文件|并发|设计|测试|排查|refactor|architect|test|audit|multi)/.test(text)) {
      baseMs += 18_000;
    }
    if (/(简单|一句话|查看|解释|简短|quick|rename)/.test(text)) {
      baseMs -= 10_000;
    }
    if (orchestration?.enabled) {
      const conc = Math.max(1, Number(orchestration.concurrency || this.maxConcurrency || 1));
      const sliceCount = computeTargetSliceCount(conc, orchestration.workerPluginIds);
      const reviewerBonus = orchestration.reviewerPluginId ? 18_000 : 0;
      const serialWaves = Math.ceil(sliceCount / conc);
      baseMs += 20_000 + serialWaves * 24_000 + reviewerBonus;
    }
    const mult = sensitivity === 'strict' ? 0.65 : sensitivity === 'relaxed' ? 1.6 : 1.0;
    return Math.max(25_000, Math.min(240_000, Math.round(baseMs * mult)));
  }

  #normalizeWatchdogConfig(raw) {
    if (!raw || typeof raw !== 'object') {
      return {
        enabled: false,
        antiStall: false,
        antiGptDefensive: false,
        antiDsOverthink: false,
        sensitivity: 'balanced',
        forceLowThinking: false,
        overrideBudgetMs: null
      };
    }
    const sensitivity = ['strict', 'balanced', 'relaxed'].includes(raw.sensitivity)
      ? raw.sensitivity
      : 'balanced';
    const hasExplicitModules =
      raw.antiStall !== undefined ||
      raw.antiGptDefensive !== undefined ||
      raw.antiDsOverthink !== undefined;
    const antiStall = hasExplicitModules ? Boolean(raw.antiStall) : Boolean(raw.enabled);
    const antiGptDefensive = hasExplicitModules ? Boolean(raw.antiGptDefensive) : Boolean(raw.enabled);
    const antiDsOverthink = hasExplicitModules ? Boolean(raw.antiDsOverthink) : Boolean(raw.enabled);
    const anyModuleOn = antiStall || antiGptDefensive || antiDsOverthink;
    const enabled = Boolean(raw.enabled) && anyModuleOn;
    return {
      enabled,
      antiStall: enabled && antiStall,
      antiGptDefensive: enabled && antiGptDefensive,
      antiDsOverthink: enabled && antiDsOverthink,
      sensitivity,
      forceLowThinking: Boolean(raw.forceLowThinking),
      overrideBudgetMs: raw.overrideBudgetMs || null
    };
  }

  #isThinkingModelHint(pluginId, model, agentConfig) {
    if (pluginId === 'dsh') return true;
    const modelStr = String(model || agentConfig?.model || '').toLowerCase();
    if (/(deepseek|reasoner|\br1\b|qwq|o1|o3|o4|thinking|think)/.test(modelStr)) return true;
    const eff = String(agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || '').toLowerCase();
    return ['high', 'xhigh', 'max', 'ultra'].includes(eff);
  }

  #isGptOrCodexHint(pluginId, model, agentConfig) {
    if (pluginId === 'codex') return true;
    const modelStr = String(model || agentConfig?.model || '').toLowerCase();
    return /(gpt|codex|openai|o1|o3|o4)/.test(modelStr);
  }

  #applyDefensePreFlight({ prompt, pluginId, model, agentConfig, watchdog }) {
    const normWd = this.#normalizeWatchdogConfig(watchdog);
    if (!normWd.enabled) {
      return { prompt, effectiveAgentConfig: agentConfig };
    }
    const directives = [];
    let effectiveAgentConfig = agentConfig ? { ...agentConfig } : null;

    if (normWd.antiGptDefensive) {
      const isGpt = this.#isGptOrCodexHint(pluginId, model, agentConfig);
      directives.push(
        `【破除过度防御性编程约束${isGpt ? ' · GPT/Codex 强化' : ''}】严格遵守最小必要改动原则（YAGNI）：直奔核心需求落盘代码，禁止为未提及的假想异常编写冗余 try-catch / 多层兜底 fallback，禁止无端重写无关代码或在同一文件反复来回微调；完成核心验证即交付收尾。`
      );
    }

    if (normWd.antiDsOverthink && (this.#isThinkingModelHint(pluginId, model, agentConfig) || normWd.forceLowThinking)) {
      if (effectiveAgentConfig) {
        const curEff = String(
          effectiveAgentConfig.effectiveReasoningEffort || effectiveAgentConfig.reasoningEffort || 'medium'
        ).toLowerCase();
        let cappedEff = curEff;
        if (normWd.forceLowThinking) {
          cappedEff = 'low';
        } else if (normWd.sensitivity === 'strict') {
          cappedEff = curEff === 'off' ? 'off' : 'low';
        } else if (normWd.sensitivity === 'balanced' && ['high', 'xhigh', 'max', 'ultra'].includes(curEff)) {
          cappedEff = 'medium';
        }
        effectiveAgentConfig.reasoningEffort = cappedEff;
        effectiveAgentConfig.effectiveReasoningEffort = cappedEff;
      }
      directives.push(
        normWd.forceLowThinking
          ? '【破解雷霆大思考 · 直出续跑约束】前序思路已锁定，禁止再次展开长思考或自我反驳；请立即在 1~2 步内直接调用工具写入代码或输出最终结论。'
          : '【破解雷霆大思考约束】禁止在思考过程内反复推演、怀疑或自我否定超过 1 遍（避免「等等/不对/再核对」空转）；请采取短步快跑策略，想清主干后立即调用工具读写验证并稳步推进。'
      );
    }

    if (directives.length === 0) {
      return { prompt, effectiveAgentConfig };
    }
    return {
      prompt: `${prompt}\n\n${directives.join('\n')}`,
      effectiveAgentConfig
    };
  }

  #getDefenseThresholds(sensitivity, pluginId, model = '') {
    const isGpt = this.#isGptOrCodexHint(pluginId, model, null);
    if (sensitivity === 'strict') {
      return {
        maxThinkingChars: 1600,
        maxThinkingSec: 22,
        maxRuminations: 4,
        fileChurn: 2,
        verifyLoop: 4,
        defensiveKeywords: 2
      };
    }
    if (sensitivity === 'relaxed') {
      return {
        maxThinkingChars: 4500,
        maxThinkingSec: 55,
        maxRuminations: 9,
        fileChurn: 4,
        verifyLoop: 8,
        defensiveKeywords: isGpt ? 3 : 4
      };
    }
    return {
      maxThinkingChars: 2800,
      maxThinkingSec: 35,
      maxRuminations: 6,
      fileChurn: 3,
      verifyLoop: 6,
      defensiveKeywords: isGpt ? 2 : 3
    };
  }

  #extractCleanThinkingGist(thinkingText) {
    const raw = String(thinkingText || '').trim();
    if (!raw) return '';
    const cleaned = raw
      .replace(/(?:等等|不对|重新检查|再确认|让我再想|wait[,，\s]|actually[,，\s]|hold on)[\s\S]*$/i, '')
      .trim();
    const candidate = cleaned.length >= 80 ? cleaned : raw;
    return candidate.slice(0, 650).trim();
  }

  #buildUniqueRecoveryTitle(sourceSession) {
    const targetFolder = normalizeFsPath(sourceSession.workspacePath);
    const existingTitles = new Set(
      this.db
        .listSessions()
        .filter((s) => normalizeFsPath(s.workspacePath) === targetFolder)
        .map((s) => s.title)
    );
    const base =
      String(sourceSession.title || '协同会话')
        .replace(/\s*·\s*破局会话(?:\s+\d+)?$/, '')
        .trim() || '协同会话';
    let title = `${base} · 破局会话`;
    let idx = 2;
    while (existingTitles.has(title)) {
      title = `${base} · 破局会话 ${idx}`;
      idx += 1;
    }
    return title;
  }

  #startTaskWatchdog({ task, session, prompt, pluginId, orchestration = null, watchdog = null }) {
    const normWd = this.#normalizeWatchdogConfig(watchdog);
    if (!normWd.enabled) return null;
    const sensitivity = normWd.sensitivity;
    const estimatedMs = this.#estimateTaskBudgetMs({
      prompt,
      orchestration,
      sensitivity,
      overrideBudgetMs: normWd.overrideBudgetMs
    });
    const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
    const agentConfig = cfgMgr?.getAgentModelConfig?.(pluginId) || null;
    const now = Date.now();
    const wd = {
      taskId: task.id,
      sessionId: session.id,
      originalPrompt: prompt,
      orchestration: orchestration || null,
      watchdog: normWd,
      sensitivity,
      modelName: agentConfig?.model || '',
      estimatedMs,
      startedAt: now,
      lastActivityAt: now,
      nextCheckAt: now + estimatedMs,
      scope: 'main',
      currentPluginId: pluginId,
      currentStageRole: orchestration?.enabled ? 'master_plan' : 'single',
      currentStageLabel: '',
      recentTools: [],
      recentDeltas: '',
      fileWriteCounts: new Map(),
      fileChurnOffset: 0,
      consecutiveVerifyCount: 0,
      thinkingChars: 0,
      thinkingStartedAt: 0,
      thinkingText: '',
      thinkingTail: '',
      inThinkTag: false,
      tagCarry: '',
      hasOutputContent: false,
      ruminationCount: 0,
      extendedCount: 0,
      checkInFlight: false,
      activeAlertId: null,
      timer: null
    };
    wd.timer = setInterval(() => {
      void this.#tickTaskWatchdog(task.id);
    }, this.watchdogIntervalMs);
    wd.timer.unref?.();
    this.taskWatchdogs.set(task.id, wd);

    this.emitEvent?.(EVENTS.WATCHDOG_STATUS, {
      sessionId: session.id,
      taskId: task.id,
      state: 'monitoring',
      estimatedSec: Math.max(1, Math.round(estimatedMs / 1000)),
      elapsedSec: 0,
      sensitivity,
      watchdog: normWd
    });
    return wd;
  }

  #startTaskIdleMonitor({ task, session, controller }) {
    this.#stopTaskIdleMonitor(task.id);
    const timer = setInterval(() => {
      if (controller.signal.aborted) {
        this.#stopTaskIdleMonitor(task.id);
        return;
      }
      const currentTask = this.db.getTask(task.id);
      if (!currentTask || currentTask.status !== 'running') {
        this.#stopTaskIdleMonitor(task.id);
        return;
      }
      const lastActivityAt = Number(currentTask.updatedAt || currentTask.createdAt || Date.now());
      if (Date.now() - lastActivityAt < this.taskIdleTimeoutMs) return;

      this.#stopTaskIdleMonitor(task.id);
      const minutes = Math.max(1, Math.round(this.taskIdleTimeoutMs / 60_000));
      const error = Object.assign(
        new Error(`任务已连续 ${minutes} 分钟没有收到进度或 CLI 输出，系统已自动停止`),
        { code: 'TASK_STALLED' }
      );
      this.#handleTaskFailure(currentTask, session, error, controller, Number(currentTask.createdAt || Date.now()));
      controller.abort();
      void this.cancelTask(task.id).catch((cancelErr) => {
        console.error('[branch-dispatcher] idle task cleanup failed:', cancelErr);
      });
    }, this.taskIdleCheckMs);
    timer.unref?.();
    this.taskIdleMonitors.set(task.id, timer);
  }

  #stopTaskIdleMonitor(taskId) {
    const timer = this.taskIdleMonitors.get(taskId);
    if (timer) clearInterval(timer);
    this.taskIdleMonitors.delete(taskId);
  }

  #appendThinkingSample(wd, text) {
    if (!text) return;
    if (!wd.thinkingStartedAt) wd.thinkingStartedAt = Date.now();
    wd.thinkingChars += text.length;
    if (wd.thinkingText.length < 1200) {
      wd.thinkingText = `${wd.thinkingText}${text}`.slice(0, 1200);
    }
    wd.thinkingTail = `${wd.thinkingTail}${text}`.slice(-1200);
    const matches =
      text.match(
        /(等等|不对|重新检查|再确认|再仔细|让我再想|换个思路|等一下|wait[,，\s]|actually[,，\s]|hold on|let me re-?check|double[- ]?check)/gi
      ) || [];
    if (matches.length > 0) {
      wd.ruminationCount += matches.length;
    }
  }

  /**
   * Formats raw tool events into human-readable trace steps.
   */
  #formatToolStepMeta(toolInfo = {}) {
    const rawTool = String(toolInfo?.tool || 'tool').trim();
    const baseTool = rawTool.replace(/^(?:codex|zcode|dsh|antigravity)\./i, '').toLowerCase();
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
    const label = labelMap[baseTool] || rawTool;
    const args = toolInfo?.args || {};
    const argHint = args.path || args.command || args.query || '';
    const rawSummary = String(toolInfo?.summary || '').trim();
    const detail = rawSummary && rawSummary !== 'running' ? rawSummary : String(argHint || rawTool).trim();
    const status = toolInfo?.status === 'running' || toolInfo?.status === 'error' ? toolInfo.status : 'done';
    return { kind: 'tool', tool: rawTool, label, detail: detail.slice(0, 160), status };
  }

  #normalizeStageStepKey(detail = '') {
    return String(detail || '')
      .replace(/(?:\s*·\s*)?已用\s*\d+\s*s/gi, '')
      .replace(/\.+$/g, '')
      .trim();
  }

  #recordTraceStep(steps, { kind = 'tool', tool = '', label = '', detail = '', status = 'done' } = {}) {
    if (!Array.isArray(steps)) return;
    const now = Date.now();
    const cleanDetail = String(detail || '').trim();
    if (!cleanDetail && !label) return;

    if (kind === 'tool' && (status === 'done' || status === 'error')) {
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        if (steps[i].kind === 'tool' && steps[i].tool === tool && steps[i].status === 'running') {
          steps[i].status = status;
          if (cleanDetail) steps[i].detail = cleanDetail;
          steps[i].finishedAt = now;
          return;
        }
      }
    }

    if (kind === 'stage') {
      const nextKey = this.#normalizeStageStepKey(cleanDetail);
      const last = steps[steps.length - 1];
      if (last && last.kind === 'stage' && this.#normalizeStageStepKey(last.detail) === nextKey) {
        last.detail = cleanDetail;
        last.status = status;
        last.updatedAt = now;
        if (status === 'done') last.finishedAt = now;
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
      label: String(label || tool || '步骤'),
      detail: cleanDetail || String(label || tool),
      status,
      startedAt: now,
      ...(status === 'done' || status === 'error' ? { finishedAt: now } : {})
    });
  }

  #finalizeTraceSteps(steps) {
    if (!Array.isArray(steps)) return;
    const now = Date.now();
    for (const s of steps) {
      if (s && s.status === 'running') {
        s.status = 'done';
        s.finishedAt = now;
      }
    }
  }

  #recordWatchdogActivity(
    taskId,
    { pluginId = null, stageRole = null, stageLabel = null, delta = '', reasoning = '', tool = null } = {}
  ) {
    const now = Date.now();
    const lastTouch = this.taskActivityTouches.get(taskId) || 0;
    if (now - lastTouch >= 5000) {
      this.taskActivityTouches.set(taskId, now);
      this.db.touchTask?.(taskId, now);
    }
    const wd = this.taskWatchdogs.get(taskId);
    if (!wd) return;
    wd.lastActivityAt = now;
    if (pluginId && pluginId !== wd.currentPluginId) {
      wd.currentPluginId = pluginId;
      const cfgMgr = this.pluginRuntime?.configManager || this.configManager;
      wd.modelName = cfgMgr?.getAgentModelConfig?.(pluginId)?.model || wd.modelName;
    }
    if (stageRole) {
      wd.currentStageRole = stageRole;
      wd.scope = stageRole === 'worker_exec' ? 'subtask' : 'main';
    }
    if (stageLabel) wd.currentStageLabel = stageLabel;

    if (reasoning) {
      this.#appendThinkingSample(wd, String(reasoning));
    }

    if (delta) {
      let chunk = `${wd.tagCarry || ''}${String(delta)}`;
      wd.tagCarry = '';
      while (chunk.length > 0) {
        if (wd.inThinkTag) {
          const closeIdx = chunk.toLowerCase().indexOf('</think>');
          if (closeIdx >= 0) {
            this.#appendThinkingSample(wd, chunk.slice(0, closeIdx));
            wd.inThinkTag = false;
            chunk = chunk.slice(closeIdx + 8);
          } else {
            const partialStart = chunk.lastIndexOf('<');
            if (partialStart >= 0 && chunk.length - partialStart < 8 && '</think>'.startsWith(chunk.slice(partialStart).toLowerCase())) {
              this.#appendThinkingSample(wd, chunk.slice(0, partialStart));
              wd.tagCarry = chunk.slice(partialStart);
            } else {
              this.#appendThinkingSample(wd, chunk);
            }
            chunk = '';
          }
        } else {
          const openIdx = chunk.toLowerCase().indexOf('<think>');
          if (openIdx >= 0) {
            const outSeg = chunk.slice(0, openIdx);
            if (outSeg.trim()) wd.hasOutputContent = true;
            if (outSeg) wd.recentDeltas = `${wd.recentDeltas}${outSeg}`.slice(-2500);
            wd.inThinkTag = true;
            chunk = chunk.slice(openIdx + 7);
          } else {
            const partialStart = chunk.lastIndexOf('<');
            if (partialStart >= 0 && chunk.length - partialStart < 7 && '<think>'.startsWith(chunk.slice(partialStart).toLowerCase())) {
              const outSeg = chunk.slice(0, partialStart);
              if (outSeg.trim()) wd.hasOutputContent = true;
              if (outSeg) wd.recentDeltas = `${wd.recentDeltas}${outSeg}`.slice(-2500);
              wd.tagCarry = chunk.slice(partialStart);
            } else {
              if (chunk.trim()) wd.hasOutputContent = true;
              wd.recentDeltas = `${wd.recentDeltas}${chunk}`.slice(-2500);
            }
            chunk = '';
          }
        }
      }
    }

    if (tool) {
      const toolName = String(tool.tool || 'tool');
      const toolSummary = String(tool.summary || '').slice(0, 120);
      const entry = {
        tool: toolName,
        status: String(tool.status || ''),
        summary: toolSummary,
        ts: Date.now()
      };
      wd.recentTools.push(entry);
      if (wd.recentTools.length > 24) {
        wd.recentTools = wd.recentTools.slice(-24);
      }

      if (entry.status !== 'running') {
        const lowerName = toolName.toLowerCase();
        if (/(write_file|patch_file|edit_file|apply_patch)/.test(lowerName)) {
          const pathArg =
            tool.args?.path ||
            tool.args?.filePath ||
            toolSummary.match(/([a-zA-Z0-9_.\-/\\]+\.[a-zA-Z0-9]+)/)?.[1] ||
            toolSummary ||
            lowerName;
          const normPath = String(pathArg).trim().toLowerCase();
          wd.fileWriteCounts.set(normPath, (wd.fileWriteCounts.get(normPath) || 0) + 1);
          wd.consecutiveVerifyCount = 0;
        } else if (/(read_file|list_files|search_code|get_diff|run_command|test|check|probe)/.test(lowerName)) {
          wd.consecutiveVerifyCount += 1;
        }
      }
    }
  }

  #stopTaskWatchdog(taskId) {
    const wd = this.taskWatchdogs.get(taskId);
    if (wd) {
      if (wd.timer) clearInterval(wd.timer);
      this.taskWatchdogs.delete(taskId);
      this.emitEvent?.(EVENTS.WATCHDOG_STATUS, {
        sessionId: wd.sessionId,
        taskId,
        state: 'stopped'
      });
    }
    for (const [aid, alert] of this.pendingWatchdogAlerts.entries()) {
      if (alert.taskId === taskId) {
        this.pendingWatchdogAlerts.delete(aid);
      }
    }
  }

  #getMaxFileChurn(wd) {
    let maxChurn = 0;
    let churnFile = '';
    for (const [fpath, cnt] of wd.fileWriteCounts.entries()) {
      const effective = Math.max(0, cnt - (wd.fileChurnOffset || 0));
      if (effective > maxChurn) {
        maxChurn = effective;
        churnFile = fpath;
      }
    }
    return { maxChurn, churnFile };
  }

  #detectRealtimeDefenseBreach(wd) {
    const t = this.#getDefenseThresholds(wd.sensitivity, wd.currentPluginId, wd.modelName);

    if (wd.watchdog?.antiDsOverthink && wd.thinkingChars > 0) {
      const thinkSec = wd.thinkingStartedAt ? Math.max(0, Math.round((Date.now() - wd.thinkingStartedAt) / 1000)) : 0;
      const pureThinkExceeded =
        !wd.hasOutputContent && (wd.thinkingChars >= t.maxThinkingChars || thinkSec >= t.maxThinkingSec);
      const ruminationExceeded = wd.ruminationCount >= t.maxRuminations;
      if (pureThinkExceeded || ruminationExceeded) {
        return {
          isProblem: true,
          diagnosisType: 'ds_overthink',
          reason: ruminationExceeded
            ? `检测到思考流频繁自我反驳/反复核验（${wd.ruminationCount} 次），疑似陷入「DS 雷霆大思考」空转。`
            : `思考流已输出 ${wd.thinkingChars} 字（耗时 ${thinkSec}s）仍未输出正文或调用工具，疑似陷入大思考卡滞。`,
          evidence: `思考累计 ${wd.thinkingChars} 字 / ${thinkSec}s · 反刍转折 ${wd.ruminationCount} 次`,
          suggestedBreakPlan: '提取前半段已收敛思路，降为低思考直出模式并立即接力执行下一步代码或工具调用（或新建干净破局会话）。'
        };
      }
    }

    if (wd.watchdog?.antiGptDefensive) {
      const { maxChurn, churnFile } = this.#getMaxFileChurn(wd);
      if (maxChurn >= t.fileChurn) {
        return {
          isProblem: true,
          diagnosisType: 'defensive_coding',
          reason: `检测到同一文件「${churnFile || '目标文件'}」连续被改写 ${maxChurn} 次仍未收尾，疑似陷入「GPT 防御性编程」反复微调。`,
          evidence: `文件改写频次：${churnFile || '未知'}（${maxChurn} 次）`,
          suggestedBreakPlan: '锁定当前文件有效改动，禁止继续新增冗余 try-catch / 兜底逻辑，新建干净破局会话或约束直出收尾。'
        };
      }
      if (wd.consecutiveVerifyCount >= t.verifyLoop) {
        return {
          isProblem: true,
          diagnosisType: 'defensive_coding',
          reason: `检测到连续 ${wd.consecutiveVerifyCount} 次只读/检查而未产生实质交付，疑似陷入「只验不交」防御性循环。`,
          evidence: `连续只查不改次数：${wd.consecutiveVerifyCount} 次`,
          suggestedBreakPlan: '停止重复读取核对，直接基于已收集信息推进修改或跳转到干净破局会话收尾。'
        };
      }
    }

    return null;
  }

  #analyzeLocalWatchdogSignals(wd) {
    const realtimeBreach = this.#detectRealtimeDefenseBreach(wd);
    if (realtimeBreach) return realtimeBreach;

    const t = this.#getDefenseThresholds(wd.sensitivity, wd.currentPluginId, wd.modelName);

    const sigCount = new Map();
    let maxRepeat = 0;
    let maxSig = '';
    for (const toolEntry of wd.recentTools) {
      const sig = `${toolEntry.tool}:${toolEntry.summary}`.trim();
      if (!sig) continue;
      const cnt = (sigCount.get(sig) || 0) + 1;
      sigCount.set(sig, cnt);
      if (cnt > maxRepeat) {
        maxRepeat = cnt;
        maxSig = sig;
      }
    }
    if (maxRepeat >= 3) {
      return {
        isProblem: true,
        diagnosisType: 'infinite_loop',
        reason: `检测到重复调用同一工具动作（${maxRepeat} 次未收敛），疑似陷入死循环或反复试错。`,
        evidence: `重复操作：${maxSig}（共 ${maxRepeat} 次）`,
        suggestedBreakPlan: '禁止继续重复调用失败工具，直接基于已有上下文给出可行方案或最小修正。'
      };
    }

    const lines = String(wd.recentDeltas || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 16);
    const lineCounts = new Map();
    for (const ln of lines) {
      const c = (lineCounts.get(ln) || 0) + 1;
      if (c >= 3) {
        return {
          isProblem: true,
          diagnosisType: 'infinite_loop',
          reason: '检测到输出流连续重复生成相似片段（≥ 3 次），疑似模型复读或陷入死循环。',
          evidence: `重复文本：「${ln.slice(0, 80)}」`,
          suggestedBreakPlan: '立即打断当前复读输出，直接收敛交付核心改动与最终结论。'
        };
      }
      lineCounts.set(ln, c);
    }

    if (wd.watchdog?.antiGptDefensive) {
      const combined = `${wd.recentDeltas}\n${wd.recentTools.map((x) => `${x.tool} ${x.summary}`).join('\n')}`;
      const defMatches =
        combined.match(
          /(防御性|过度防御|兜底|反复确认|再次检查|额外校验|重复校验|try-catch|fallback|defensive|double-check|re-verify|boundary check)/gi
        ) || [];
      if (defMatches.length >= t.defensiveKeywords) {
        return {
          isProblem: true,
          diagnosisType: 'defensive_coding',
          reason: '日志中高频出现过度校验/兜底/反复确认迹象，疑似陷入「GPT 防御性编程」不收敛。',
          evidence: `特征词频（${defMatches.length} 次）：${[...new Set(defMatches.map((m) => m.toLowerCase()))].slice(0, 5).join('、')}`,
          suggestedBreakPlan: '停止新增冗余防御性分支与重复核查，直奔核心需求完成最小必要修改或新建干净破局会话收尾。'
        };
      }
    }

    if (wd.watchdog?.antiDsOverthink && wd.thinkingChars > 0 && !wd.hasOutputContent) {
      const thinkSec = wd.thinkingStartedAt ? Math.max(0, Math.round((Date.now() - wd.thinkingStartedAt) / 1000)) : 0;
      return {
        isProblem: true,
        diagnosisType: 'ds_overthink',
        reason: `当前仍停留在思考流阶段（${wd.thinkingChars} 字 / ${thinkSec}s），尚未产生正文输出或工具调用。`,
        evidence: `思考累计 ${wd.thinkingChars} 字 / ${thinkSec}s · 反刍 ${wd.ruminationCount} 次`,
        suggestedBreakPlan: '提取已有思路摘要并降为低思考直出模式续跑，或新建干净破局会话稳步推进。'
      };
    }

    const silentMs = Date.now() - (wd.lastActivityAt || wd.startedAt);
    if (silentMs >= 15_000) {
      return {
        isProblem: true,
        diagnosisType: 'stall',
        reason: `任务超出预估耗时，且最近 ${Math.round(silentMs / 1000)}s 无新工具与输出响应，疑似阻塞卡死。`,
        evidence: `当前阶段：${wd.scope === 'subtask' ? '子任务' : '主任务'} (${wd.currentPluginId})`,
        suggestedBreakPlan: '中止阻塞调用，改用本 IDE 模型直接接管或注入精简破局指令重跑。'
      };
    }

    return {
      isProblem: true,
      diagnosisType: 'overrun',
      reason: '任务实际耗时已超出预估时间，建议确认是否陷入局部细节或缓慢循环。',
      evidence: `已耗时 ${Math.max(1, Math.round((Date.now() - wd.startedAt) / 1000))}s / 预估 ${Math.max(1, Math.round(wd.estimatedMs / 1000))}s`,
      suggestedBreakPlan: '注入收敛约束重新聚焦核心目标，或由本 IDE 模型直接接管输出最终结果。'
    };
  }

  async #tickTaskWatchdog(taskId) {
    const wd = this.taskWatchdogs.get(taskId);
    if (!wd || wd.checkInFlight || wd.activeAlertId) return;
    if (!this.activeControllers.has(taskId)) {
      this.#stopTaskWatchdog(taskId);
      return;
    }
    const immediateBreach = this.#detectRealtimeDefenseBreach(wd);
    if (immediateBreach) {
      try {
        await this.#inspectTaskWithWatchdog(taskId, { manual: false, immediateSignal: immediateBreach });
      } catch (err) {
        console.error('[watchdog] realtime defense inspect failed:', err);
      }
      return;
    }
    if (!wd.watchdog?.antiStall) return;
    if (Date.now() < wd.nextCheckAt) return;
    try {
      await this.#inspectTaskWithWatchdog(taskId, { manual: false });
    } catch (err) {
      console.error('[watchdog] tick inspect failed:', err);
    }
  }

  async #inspectTaskWithWatchdog(taskId, { manual = false, immediateSignal = null } = {}) {
    let wd = this.taskWatchdogs.get(taskId);
    if (!wd) {
      if (!manual) return null;
      const task = this.db.getTask(taskId);
      const active = this.activeControllers.get(taskId);
      if (!task || !active) {
        throw new Error('当前没有正在运行的任务可检测');
      }
      wd = this.#startTaskWatchdog({
        task,
        session: this.db.getSession(task.sessionId) || { id: task.sessionId, activePluginId: task.pluginId },
        prompt: task.prompt,
        pluginId: task.pluginId,
        orchestration: null,
        watchdog: { enabled: true, antiStall: true, antiGptDefensive: true, antiDsOverthink: true, sensitivity: 'balanced' }
      });
    }
    if (!wd) return null;
    if (wd.activeAlertId && !manual) {
      return { alert: this.pendingWatchdogAlerts.get(wd.activeAlertId) || null };
    }

    wd.checkInFlight = true;
    try {
      const now = Date.now();
      const elapsedSec = Math.max(1, Math.round((now - wd.startedAt) / 1000));
      const estimatedSec = Math.max(1, Math.round(wd.estimatedMs / 1000));
      const localSig = immediateSignal || this.#analyzeLocalWatchdogSignals(wd);
      const session = this.db.getSession(wd.sessionId);
      const routerModel = this.#pickRouterModelConfig(session, [wd.currentPluginId]);

      let diag = { ...localSig };
      let diagnosedByModel = null;

      if (!immediateSignal && routerModel) {
        const recentToolText = wd.recentTools.length
          ? wd.recentTools.slice(-10).map((t) => `- [${t.tool}] (${t.status}) ${t.summary}`).join('\n')
          : '（暂无工具调用）';
        const diagPrompt = [
          '你是 IDE 破解防御监护专家。请判断当前正在执行的任务是否陷入了「过度防御编程（defensive_coding）」、「DS 雷霆大思考空转（ds_overthink）」、「死循环/重复打转（infinite_loop）」或「阻塞卡死（stall）」。',
          `任务阶段：${wd.scope === 'subtask' ? '子任务（worker_exec）' : '主任务'}，当前执行 Agent：${wd.currentPluginId}${wd.currentStageLabel ? `（${wd.currentStageLabel}）` : ''}`,
          `耗时与思考统计：已运行 ${elapsedSec}s，预估 ${estimatedSec}s，思考流 ${wd.thinkingChars} 字 / 反刍 ${wd.ruminationCount} 次（触发方式：${manual ? '用户手动体检' : '自动巡检'}）`,
          `用户原始任务：${String(wd.originalPrompt).slice(0, 600)}`,
          `最近工具调用轨迹：\n${recentToolText}`,
          `最近输出流片段：\n${wd.recentDeltas.slice(-1200) || wd.thinkingTail.slice(-800) || '（暂无流式输出）'}`,
          '请严格只输出 JSON 对象：',
          '{"isProblem":true|false,"diagnosisType":"defensive_coding|ds_overthink|infinite_loop|stall|normal","scope":"main|subtask","reason":"40字以内中文诊断原因","evidence":"40字以内关键证据","suggestedBreakPlan":"40字以内破局方案"}'
        ].join('\n\n');

        const abortCtl = new AbortController();
        const timer = setTimeout(() => abortCtl.abort(), 12_000);
        try {
          const llmRes = await this.llmInvoker({
            baseUrl: routerModel.cfg.thirdPartyBaseUrl,
            apiKey: routerModel.cfg.thirdPartyApiKey || '',
            model: routerModel.cfg.model,
            apiProtocol: routerModel.cfg.apiProtocol || 'openai_chat',
            reasoningEffort: 'low',
            contextWindow: routerModel.cfg.activeModelSpec?.effectiveContextWindow || null,
            maxOutputTokens: 380,
            systemPrompt: '你是精准的异常诊断分析器，只输出合法 JSON 对象。',
            prompt: diagPrompt,
            signal: abortCtl.signal
          });
          const parsed = this.#parseAutoRouteJson(llmRes?.content || '');
          if (parsed) {
            diagnosedByModel = routerModel.cfg.model;
            if (!manual && parsed.isProblem === false) {
              const extMs = Math.max(15_000, Math.round(wd.estimatedMs * 0.5));
              wd.nextCheckAt = Date.now() + extMs;
              wd.extendedCount += 1;
              this.emitEvent?.(EVENTS.WATCHDOG_STATUS, {
                sessionId: wd.sessionId,
                taskId: wd.taskId,
                state: 'extended_ok',
                estimatedSec: Math.round((wd.nextCheckAt - wd.startedAt) / 1000),
                elapsedSec,
                sensitivity: wd.sensitivity,
                note: parsed.reason || '模型判定任务正在正常推进，自动延长观察窗口'
              });
              return { alert: null, extended: true, note: parsed.reason || '' };
            }
            const validTypes = ['defensive_coding', 'ds_overthink', 'infinite_loop', 'stall', 'normal'];
            diag = {
              isProblem: Boolean(parsed.isProblem),
              diagnosisType: validTypes.includes(parsed.diagnosisType) ? parsed.diagnosisType : localSig.diagnosisType,
              scope: parsed.scope === 'subtask' ? 'subtask' : wd.scope,
              reason: String(parsed.reason || localSig.reason).trim(),
              evidence: String(parsed.evidence || localSig.evidence).trim(),
              suggestedBreakPlan: String(parsed.suggestedBreakPlan || localSig.suggestedBreakPlan).trim()
            };
          }
        } catch {
          // Keep local heuristic diagnosis when LLM check fails
        } finally {
          clearTimeout(timer);
        }
      }

      if (!manual && !immediateSignal && diag.isProblem === false) {
        wd.nextCheckAt = Date.now() + Math.max(15_000, Math.round(wd.estimatedMs * 0.5));
        return { alert: null, extended: true };
      }

      const { maxChurn, churnFile } = this.#getMaxFileChurn(wd);
      const thinkingDurationSec = wd.thinkingStartedAt
        ? Math.max(0, Math.round((now - wd.thinkingStartedAt) / 1000))
        : 0;
      const alertId = `wd-${crypto.randomUUID().slice(0, 8)}`;
      const alert = {
        alertId,
        taskId: wd.taskId,
        sessionId: wd.sessionId,
        sessionTitle: session?.title || '',
        pluginId: wd.currentPluginId,
        scope: diag.scope || wd.scope,
        stageRole: wd.currentStageRole,
        stageLabel: wd.currentStageLabel || '',
        diagnosisType: diag.diagnosisType || localSig.diagnosisType,
        elapsedSec,
        estimatedSec,
        reason: diag.reason,
        evidence: diag.evidence,
        suggestedBreakPlan: diag.suggestedBreakPlan,
        diagnosedByModel,
        originalPrompt: wd.originalPrompt,
        orchestration: wd.orchestration,
        watchdog: wd.watchdog,
        sensitivity: wd.sensitivity,
        recentDeltas: wd.recentDeltas,
        recentTools: [...wd.recentTools],
        thinkingText: wd.thinkingText,
        thinkingStats: {
          chars: wd.thinkingChars,
          durationSec: thinkingDurationSec,
          ruminationCount: wd.ruminationCount
        },
        defensiveStats: {
          maxFileChurn: maxChurn,
          churnFile,
          consecutiveVerifyCount: wd.consecutiveVerifyCount
        }
      };

      this.pendingWatchdogAlerts.set(alertId, alert);
      wd.activeAlertId = alertId;

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: wd.currentPluginId,
        sessionId: wd.sessionId,
        action: 'watchdog.alert',
        severity: 'warn',
        detail: {
          alertId,
          taskId: wd.taskId,
          scope: alert.scope,
          diagnosisType: alert.diagnosisType,
          elapsedSec,
          estimatedSec,
          diagnosedByModel,
          reason: alert.reason
        }
      });

      this.emitEvent?.(EVENTS.WATCHDOG_ALERT, alert);
      return { alert };
    } finally {
      wd.checkInFlight = false;
    }
  }

  async inspectTaskNow(taskId) {
    if (!taskId) throw new Error('taskId is required');
    return this.#inspectTaskWithWatchdog(taskId, { manual: true });
  }

  async respondWatchdogAlert({ alertId, action }) {
    if (!alertId) throw new Error('alertId is required');
    if (!['wait', 'break_retry', 'break_session', 'takeover'].includes(action)) {
      throw new Error(`Invalid watchdog action: ${action}`);
    }
    const alert = this.pendingWatchdogAlerts.get(alertId);
    if (!alert) throw new Error(`Watchdog alert expired or not found: ${alertId}`);
    this.pendingWatchdogAlerts.delete(alertId);

    const wd = this.taskWatchdogs.get(alert.taskId);
    if (wd && wd.activeAlertId === alertId) {
      wd.activeAlertId = null;
    }

    if (action === 'wait') {
      if (wd) {
        const extraMs = Math.max(20_000, Math.round(wd.estimatedMs * 0.8));
        wd.nextCheckAt = Date.now() + extraMs;
        wd.thinkingStartedAt = Date.now();
        wd.ruminationCount = 0;
        wd.consecutiveVerifyCount = 0;
        const { maxChurn } = this.#getMaxFileChurn(wd);
        if (maxChurn > 0) {
          wd.fileChurnOffset = (wd.fileChurnOffset || 0) + maxChurn;
        }
        wd.extendedCount += 1;
        this.emitEvent?.(EVENTS.WATCHDOG_STATUS, {
          sessionId: wd.sessionId,
          taskId: wd.taskId,
          state: 'extended_by_user',
          estimatedSec: Math.round((wd.nextCheckAt - wd.startedAt) / 1000),
          elapsedSec: Math.round((Date.now() - wd.startedAt) / 1000),
          sensitivity: wd.sensitivity
        });
      }
      return { ok: true, action: 'wait', alertId };
    }

    const session = this.db.getSession(alert.sessionId);
    if (!session) throw new Error(`Session not found: ${alert.sessionId}`);
    const routerModel = this.#pickRouterModelConfig(session, [alert.pluginId]);

    // Cancel stuck task cleanly with suppressed duplicate cancel UI reset
    this.suppressedCancelEvents.add(alert.taskId);
    await this.cancelTask(alert.taskId);

    if (action === 'break_retry' || action === 'break_session') {
      let breakDirectives =
        alert.suggestedBreakPlan || '停止多余防御性检查与重复试错，直接聚焦核心改动并收敛输出。';
      const isOverthink = alert.diagnosisType === 'ds_overthink';
      const cleanGist = isOverthink ? this.#extractCleanThinkingGist(alert.thinkingText) : '';

      if (!isOverthink && routerModel) {
        try {
          const synthRes = await this.llmInvoker({
            baseUrl: routerModel.cfg.thirdPartyBaseUrl,
            apiKey: routerModel.cfg.thirdPartyApiKey || '',
            model: routerModel.cfg.model,
            apiProtocol: routerModel.cfg.apiProtocol || 'openai_chat',
            reasoningEffort: 'low',
            contextWindow: routerModel.cfg.activeModelSpec?.effectiveContextWindow || null,
            maxOutputTokens: 320,
            systemPrompt: '你是多 Agent 防卡死纠偏专家，请生成简短直接的破局约束清单（不超过180字）。',
            prompt: `原任务：${alert.originalPrompt}\n卡死类型：${alert.diagnosisType}\n问题原因：${alert.reason}\n关键线索：${alert.evidence}\n卡死输出片段：${String(alert.recentDeltas || '').slice(-600)}\n请给出 2~3 条强制破局规则，禁止防御性拖延或死循环。`
          });
          if (synthRes?.content?.trim()) {
            breakDirectives = synthRes.content.trim();
          }
        } catch {
          // Keep alert.suggestedBreakPlan fallback
        }
      }

      const recoveryPromptParts = [
        alert.originalPrompt,
        '',
        isOverthink
          ? '【IDE 破解雷霆大思考 · 成果接力直出】'
          : '【IDE 破解防御介入 · 强制破局约束】',
        `上一次执行在（${alert.scope === 'subtask' ? '子任务' : '主任务'}）因「${alert.diagnosisType}」已中止：${alert.reason}`
      ];
      if (cleanGist) {
        recoveryPromptParts.push(`前序已确认的核心思路摘要（直接在此基础上落盘推进，禁止重新推演）：\n${cleanGist}`);
      }
      recoveryPromptParts.push(
        isOverthink
          ? '请直接按上述锁定思路，在 1~2 步内立即调用工具或输出核心代码并完成交付，禁止再次长篇内心反刍。'
          : `请严格遵守以下破局约束直接收敛完成：\n${breakDirectives}`
      );
      const refinedPrompt = recoveryPromptParts.join('\n');

      const nextWatchdog = {
        ...(alert.watchdog || {
          enabled: true,
          antiStall: true,
          antiGptDefensive: true,
          antiDsOverthink: true,
          sensitivity: alert.sensitivity || 'balanced'
        }),
        enabled: true,
        forceLowThinking: isOverthink
      };

      if (action === 'break_session') {
        const cleanId = `sess-${crypto.randomUUID().slice(0, 8)}`;
        const cleanTitle = this.#buildUniqueRecoveryTitle(session);
        const now = Date.now();
        const freshSource = this.db.getSession(session.id) || session;
        const clonedCtx = this.#cloneJson(freshSource.sharedContext, {});
        delete clonedCtx.sessionHierarchy;
        clonedCtx.handoffLogs = [];
        clonedCtx.usedAgents = [alert.pluginId || freshSource.activePluginId || 'dsh'];
        clonedCtx.branch = {
          parentSessionId: freshSource.id,
          rootSessionId:
            freshSource.sharedContext?.branch?.rootSessionId ||
            freshSource.sharedContext?.sessionHierarchy?.rootSessionId ||
            freshSource.id,
          parentTitle: freshSource.title,
          branchLabel: '破局会话',
          recoveryFromAlertId: alertId,
          diagnosisType: alert.diagnosisType,
          createdAt: now
        };
        clonedCtx.lineage = {
          kind: 'watchdog_recovery',
          sourceSessionId: freshSource.id,
          sourceTitle: freshSource.title,
          diagnosisType: alert.diagnosisType,
          createdAt: now
        };

        const recoveryActivePlugin =
          alert.pluginId && this.db.getPlugin(alert.pluginId)
            ? alert.pluginId
            : freshSource.activePluginId;

        const cleanSession = this.db.createSession({
          id: cleanId,
          nodeId: this.nodeId,
          title: cleanTitle,
          goal: freshSource.goal || cleanTitle,
          activePluginId: recoveryActivePlugin,
          workspacePath: freshSource.workspacePath,
          sharedContext: clonedCtx
        });

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: freshSource.id,
          taskId: null,
          pluginId: recoveryActivePlugin,
          role: 'handoff',
          content: `🛡⚡ 已开启干净破局会话「${cleanTitle}」接力继续执行（已隔离原会话「${alert.diagnosisType}」脏上下文）。`,
          metadata: {
            kind: 'watchdog_jump_out',
            alertId,
            diagnosisType: alert.diagnosisType,
            jumpSessionId: cleanSession.id,
            jumpSessionRole: 'recovery',
            jumpSessionTitle: cleanTitle
          }
        });

        this.db.insertMessage({
          id: `msg-${crypto.randomUUID().slice(0, 8)}`,
          seq: this.nextSeq(),
          sessionId: cleanSession.id,
          taskId: null,
          pluginId: recoveryActivePlugin,
          role: 'handoff',
          content: `🛡⚡ 此会话是从「${freshSource.title}」脱离「${alert.diagnosisType}」循环新建的干净破局会话（已继承任务目标与有效变更文件清单）。`,
          metadata: {
            kind: 'watchdog_jump_in',
            alertId,
            diagnosisType: alert.diagnosisType,
            jumpSessionId: freshSource.id,
            jumpSessionRole: 'source',
            jumpSessionTitle: freshSource.title
          }
        });

        this.db.addAuditLog({
          nodeId: this.nodeId,
          pluginId: recoveryActivePlugin,
          sessionId: cleanSession.id,
          action: 'watchdog.intervene_break_session',
          severity: 'info',
          detail: {
            alertId,
            sourceSessionId: freshSource.id,
            targetSessionId: cleanSession.id,
            diagnosisType: alert.diagnosisType
          }
        });

        this.emitEvent?.(EVENTS.SESSION_CREATED, {
          session: cleanSession,
          kind: 'branch',
          parentSessionId: freshSource.id
        });

        const dispatched = await this.dispatchTask(cleanSession.id, {
          prompt: refinedPrompt,
          pluginId: alert.orchestration?.enabled ? null : recoveryActivePlugin,
          orchestration: alert.orchestration,
          watchdog: nextWatchdog
        });

        return {
          ok: true,
          action: 'break_session',
          alertId,
          targetSessionId: cleanSession.id,
          session: cleanSession,
          dispatched
        };
      }

      const handoffMsg = this.db.insertMessage({
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        seq: this.nextSeq(),
        sessionId: alert.sessionId,
        taskId: null,
        pluginId: alert.pluginId,
        role: 'handoff',
        content: `🛡⚡ 破解防御已介入（${isOverthink ? '低思考直出接力重跑' : '纠偏破局重跑'}）：已中止卡滞任务并注入破局约束重启执行。`,
        metadata: { kind: 'watchdog_break_retry', alertId, diagnosisType: alert.diagnosisType }
      });

      this.db.addAuditLog({
        nodeId: this.nodeId,
        pluginId: alert.pluginId,
        sessionId: alert.sessionId,
        action: 'watchdog.intervene_break_retry',
        severity: 'info',
        detail: { alertId, taskId: alert.taskId, diagnosisType: alert.diagnosisType, model: routerModel?.cfg?.model || null }
      });

      const dispatched = await this.dispatchTask(alert.sessionId, {
        prompt: refinedPrompt,
        pluginId: alert.orchestration?.enabled ? null : alert.pluginId,
        orchestration: alert.orchestration,
        watchdog: nextWatchdog
      });

      return { ok: true, action: 'break_retry', handoffMessage: handoffMsg, dispatched };
    }

    // action === 'takeover': IDE-connected model directly takes over & resolves the task
    const startTakeoverMs = Date.now();
    const handoffMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: alert.sessionId,
      taskId: null,
      pluginId: routerModel?.pluginId || alert.pluginId,
      role: 'handoff',
      content: `🛡⚡ 破解防御已介入（IDE 模型接管收尾）：已中止原卡滞任务，由${routerModel ? `已接入模型 ${routerModel.cfg.model}` : '兜底接管器'}直接解除循环并交付结果。`,
      metadata: { kind: 'watchdog_takeover_handoff', alertId, diagnosisType: alert.diagnosisType }
    });

    let takeoverContent = '';
    let takeoverUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
    let usedModelName = routerModel?.cfg?.model || 'local-watchdog-fallback';
    const ownerPlugin = routerModel?.pluginId || alert.pluginId || session.activePluginId || 'dsh';

    if (routerModel) {
      const recentMsgs = this.db.listMessages(alert.sessionId, 12);
      const ctxSummary = recentMsgs
        .slice(-6)
        .map((m) => `[${m.role}/${m.pluginId || 'ide'}]: ${String(m.content || '').slice(0, 400)}`)
        .join('\n');
      const takeoverPrompt = [
        '你作为当前 IDE 的接管大脑，原 Agent 在执行过程中疑似陷入防御性编程或死循环，现已被用户确认由你直接接管并输出最终收敛结果。',
        `会话目标：${session.goal || ''}`,
        `用户原始任务：${alert.originalPrompt}`,
        `异常诊断：${alert.diagnosisType}｜${alert.reason}（${alert.evidence}）`,
        `卡滞前输出片段：\n${String(alert.recentDeltas || '').slice(-1200) || '（无）'}`,
        `近期会话上下文：\n${ctxSummary}`,
        '请跳过一切冗余试错、客套与过度防御分支，直接给出清晰可落地的最终方案、核心代码或排查结论。'
      ].join('\n\n');

      const takeoverAbort = new AbortController();
      const takeoverTimer = setTimeout(() => takeoverAbort.abort(), 45_000);
      try {
        const llmRes = await this.llmInvoker({
          baseUrl: routerModel.cfg.thirdPartyBaseUrl,
          apiKey: routerModel.cfg.thirdPartyApiKey || '',
          model: routerModel.cfg.model,
          apiProtocol: routerModel.cfg.apiProtocol || 'openai_chat',
          reasoningEffort: routerModel.cfg.effectiveReasoningEffort || 'medium',
          systemPrompt: '你是果断收敛的接管专家，直接交付准确答案与可落地结论。',
          prompt: takeoverPrompt,
          signal: takeoverAbort.signal
        });
        takeoverContent = String(llmRes?.content || '').trim() || '（IDE 模型已完成接管收尾）';
        takeoverUsage = llmRes?.usage || takeoverUsage;
      } catch (takeoverErr) {
        takeoverContent = [
          '### IDE 破解防御接管兜底结论',
          `- **模型接管调用未完成**：${takeoverErr?.name === 'AbortError' ? '接管模型响应超时 (45s)' : takeoverErr?.message || '调用异常'}`,
          `- **诊断结论**：${alert.reason}`,
          `- **建议突破口**：${alert.suggestedBreakPlan}`
        ].join('\n');
      } finally {
        clearTimeout(takeoverTimer);
      }
    } else {
      takeoverContent = [
        '### IDE 破解防御接管说明',
        `- **诊断结论**：${alert.reason}`,
        `- **关键依据**：${alert.evidence}`,
        `- **建议突破口**：${alert.suggestedBreakPlan}`,
        '- **提示**：当前 IDE 尚未配置第三方接入模型（可在左下角「模型」配置 Base URL 与模型名），配置后即可由大模型自动完成代码接管收尾。'
      ].join('\n');
    }

    if (!this.db.getSession(alert.sessionId)) {
      return { ok: false, action: 'takeover', reason: 'session_deleted' };
    }

    const latencyMs = Date.now() - startTakeoverMs;
    const completedTask = this.db.updateTask(alert.taskId, {
      status: 'completed',
      progressPct: 100,
      resultSummary: takeoverContent.slice(0, 240),
      promptTokens: takeoverUsage.promptTokens || 0,
      completionTokens: takeoverUsage.completionTokens || 0,
      costUsd: takeoverUsage.costUsd || 0,
      latencyMs
    });

    const assistantMsg = this.db.insertMessage({
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      seq: this.nextSeq(),
      sessionId: alert.sessionId,
      taskId: alert.taskId,
      pluginId: ownerPlugin,
      role: 'assistant',
      content: takeoverContent,
      metadata: {
        kind: 'watchdog_takeover',
        adapterProtocol: 'ide-watchdog-takeover',
        model: usedModelName,
        diagnosisType: alert.diagnosisType,
        usage: takeoverUsage,
        latencyMs,
        allowManualReview: true
      }
    });

    const updatedSession = this.db.getSession(alert.sessionId);
    this.db.addAuditLog({
      nodeId: this.nodeId,
      pluginId: ownerPlugin,
      sessionId: alert.sessionId,
      action: 'watchdog.intervene_takeover',
      severity: 'info',
      detail: { alertId, taskId: alert.taskId, diagnosisType: alert.diagnosisType, model: usedModelName, latencyMs }
    });

    this.emitEvent?.(EVENTS.TASK_COMPLETED, {
      sessionId: alert.sessionId,
      task: completedTask,
      handoffMessage: handoffMsg,
      message: assistantMsg,
      session: updatedSession
    });
    this.emitEvent?.(EVENTS.SESSION_UPDATED, { session: updatedSession });

    return { ok: true, action: 'takeover', handoffMessage: handoffMsg, message: assistantMsg };
  }

  recoverOrphanedTasks() {
    const activeRows = this.db.listActiveTasks?.() || [];
    const recovered = [];
    for (const task of activeRows) {
      if (this.activeControllers.has(task.id)) continue;
      if (this.taskQueue.some((item) => item.task?.id === task.id)) continue;
      const updated = this.db.updateTask(task.id, {
        status: 'cancelled',
        progressPct: 100,
        resultSummary: '后端服务重启，未完成任务已自动清理，可重新发送',
        errorMessage: '后端服务已重启，原任务进程已中断'
      });
      this.#reconcileTaskHierarchy(task.id, 'cancelled', Date.now());
      if (updated) recovered.push(updated);
    }

    // A previous process may already have persisted the parent task as
    // cancelled/failed before the child hierarchy update ran. Reconcile those
    // terminal tasks as well so a restart cannot leave a stale “执行中” child.
    for (const candidate of this.db.listSessions?.() || []) {
      const hierarchy = candidate?.sessionHierarchy || candidate?.sharedContext?.sessionHierarchy;
      if (!hierarchy?.taskId) continue;
      const task = this.db.getTask(hierarchy.taskId);
      if (task?.status === 'cancelled' || task?.status === 'failed') {
        this.#reconcileTaskHierarchy(task.id, task.status, task.updatedAt || Date.now());
      }
    }
    return recovered;
  }

  async cancelTask(taskId) {
    this.#stopTaskWatchdog(taskId);
    this.#stopTaskIdleMonitor(taskId);
    this.taskActivityTouches.delete(taskId);
    const qIdx = this.taskQueue.findIndex((item) => item.task.id === taskId);
    if (qIdx >= 0) {
      const [queuedItem] = this.taskQueue.splice(qIdx, 1);
      queuedItem.controller.abort();
      this.permissionGuard?.cancelSessionApprovals?.(queuedItem.session?.id, 'task_cancelled');
      this.activeControllers.delete(taskId);
      const suppressed = this.suppressedCancelEvents.delete(taskId);
      const cancelled = this.db.updateTask(taskId, {
        status: 'cancelled',
        progressPct: 100,
        resultSummary: suppressed ? '任务已由破解防御介入中止' : '已从并发排队队列中取消'
      });
      this.#reconcileTaskHierarchy(taskId, 'cancelled', Date.now());
      if (!suppressed) {
        this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: queuedItem.session.id, task: cancelled });
      }
      this.emitEvent?.(EVENTS.SPEED_UPDATED, this.getConcurrencyState());
      return { cancelled: true, taskId };
    }
    const active = this.activeControllers.get(taskId);
    if (active) {
      const existingTask = this.db.getTask(taskId);
      active.controller.abort();
      if (existingTask?.sessionId) {
        this.permissionGuard?.cancelSessionApprovals?.(existingTask.sessionId, 'task_cancelled');
      }

      // Mark the task terminal immediately. Agent adapters may need time to
      // unwind a subprocess or network request after AbortSignal is raised;
      // the UI must not keep showing a stopped child as “执行中” meanwhile.
      let cancelled = existingTask;
      if (existingTask?.status === 'running' || existingTask?.status === 'queued') {
        cancelled = this.db.updateTask(taskId, {
          status: 'cancelled',
          progressPct: 100,
          latencyMs: Math.max(0, Date.now() - Number(existingTask.createdAt || Date.now())),
          resultSummary: '任务已被用户取消'
        });
        this.#reconcileTaskHierarchy(taskId, 'cancelled', Date.now());
        this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: existingTask.sessionId, task: cancelled });
      }
      const ids = active.pluginIds ? [...active.pluginIds] : [active.pluginId].filter(Boolean);
      for (const pid of ids) {
        try {
          const instance = this.pluginRuntime.getActiveInstance(pid);
          await instance?.cancelTask?.(taskId);
        } catch (err) {
          this.db.addAuditLog({
            nodeId: this.nodeId,
            pluginId: pid,
            sessionId: existingTask?.sessionId || null,
            action: 'task.cancel_cleanup_failed',
            severity: 'warn',
            detail: { taskId, error: err?.message || String(err) }
          });
        }
      }
      return { cancelled: true, taskId, status: cancelled?.status || 'cancelled' };
    }
    const existing = this.db.getTask(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);
    if (existing.status === 'running' || existing.status === 'queued') {
      const cancelled = this.db.updateTask(taskId, {
        status: 'cancelled',
        progressPct: 100,
        resultSummary: '任务已强制中止（原执行进程已不存在）'
      });
      this.#reconcileTaskHierarchy(taskId, 'cancelled', Date.now());
      this.emitEvent?.(EVENTS.TASK_CANCELLED, { sessionId: existing.sessionId, task: cancelled });
      return { cancelled: true, taskId, status: 'cancelled', orphaned: true };
    }
    return { cancelled: existing.status === 'cancelled', taskId, status: existing.status };
  }

  nextSeq() {
    this._seq = (this._seq ?? this.db.getMaxMessageSeq()) + 1;
    return this._seq;
  }
}
