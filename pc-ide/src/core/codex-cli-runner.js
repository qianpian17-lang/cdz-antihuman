import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PC_IDE_ROOT } from '../config.js';
import { normalizeBaseUrl } from './model-fetcher.js';
import { resolveContextBudget, truncateTextToTokenBudget } from './context-budget.js';
import {
  extractSemver,
  getManagedCliSpec,
  resolveCliExecutionTarget,
  resolveManagedCliBinary
} from './cli-manager.js';

const activeCodexSlots = new Set();

function acquireCodexSlot() {
  let idx = 0;
  while (activeCodexSlots.has(idx)) idx += 1;
  activeCodexSlots.add(idx);
  return { idx };
}

function releaseCodexSlot(idx) {
  activeCodexSlots.delete(idx);
}

function parseExtraCliArgs(raw = '') {
  if (Array.isArray(raw)) return raw.map((x) => String(x)).filter(Boolean);
  const str = String(raw || '').trim();
  if (!str) return [];
  const matches = str.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) || [];
  return matches.map((m) =>
    (m.startsWith('"') && m.endsWith('"')) || (m.startsWith("'") && m.endsWith("'")) ? m.slice(1, -1) : m
  );
}

function isCmdWrapper(cmd) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(cmd || '').trim());
}

function quoteCmdArg(arg) {
  const s = String(arg ?? '');
  if (!/[\s"&|<>^()%!]/g.test(s) && s.length > 0) return s;
  return `"${s.replace(/(["%])/g, (ch) => (ch === '"' ? '\\"' : '^%'))}"`;
}

export function formatCleanCommandLabel(rawCmd = '') {
  let s = String(rawCmd || '').trim();
  if (!s) return '';
  s = s
    .replace(/^(?:"[^"]*powershell(?:\.exe)?"|powershell(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-Command\s+/i, '')
    .replace(/^(?:"[^"]*cmd(?:\.exe)?"|cmd(?:\.exe)?)\s+\/[cCkK]\s+/i, '')
    .trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\s+/g, ' ');
  return s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

function killProcessTree(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      return;
    } catch {
      // fall through to child.kill()
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {}
}

function normalizeCodexV1Base(rawBase) {
  const normalized = normalizeBaseUrl(rawBase);
  if (/\/v\d+(?:beta)?$/i.test(normalized)) {
    return normalized;
  }
  return `${normalized}/v1`;
}

function execAsync(execFileImpl, file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export async function detectCodexCli(customPath = '', { execFileImpl = null, cliToolsDir = null } = {}) {
  const execFn = execFileImpl || execFile;
  const spec = getManagedCliSpec('codex');
  const trimmedCustom = String(customPath || '').trim();
  const hasCustomOverride = Boolean(trimmedCustom && trimmedCustom.toLowerCase() !== 'codex');
  const managed = !hasCustomOverride && !execFileImpl && cliToolsDir ? resolveManagedCliBinary('codex', { cliToolsDir }) : null;
  const candidate =
    (hasCustomOverride ? trimmedCustom : '') ||
    (managed?.installed ? managed.resolvedPath : '') ||
    String(process.env.CODEX_CLI_PATH || 'codex').trim() ||
    'codex';
  let resolvedPath = candidate;
  let source = hasCustomOverride ? 'custom' : managed?.installed ? 'platform' : 'system';

  if (hasCustomOverride && (candidate.includes('/') || candidate.includes('\\')) && !execFileImpl) {
    if (!fs.existsSync(candidate)) {
      return {
        available: false,
        command: candidate,
        resolvedPath: candidate,
        scriptPath: '',
        source,
        version: '',
        parsedVersion: '',
        npmPackage: spec?.npmPackage || '@openai/codex',
        canInstall: true,
        error: `指定路径不存在：${candidate}`
      };
    }
  }

  if (source === 'system' && process.platform === 'win32' && !candidate.includes('/') && !candidate.includes('\\') && !execFileImpl) {
    try {
      const { stdout } = await execAsync(execFn, 'where.exe', [candidate], {
        timeout: 3000,
        windowsHide: true
      });
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const preferred = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) || lines[0];
      if (preferred) resolvedPath = preferred;
    } catch {
      // keep candidate and let --version check report accurately
    }
  }

  try {
    const execTarget = !execFileImpl ? resolveCliExecutionTarget(resolvedPath) : null;
    const probeFile = execTarget?.file || resolvedPath;
    const probeArgs = [...(execTarget?.prefixArgs || []), '--version'];
    const { stdout, stderr } = await execAsync(execFn, probeFile, probeArgs, {
      timeout: 10000,
      windowsHide: true,
      shell: execTarget ? execTarget.useShell : isCmdWrapper(resolvedPath)
    });
    const version = `${stdout} ${stderr}`.trim().split(/\r?\n/)[0] || (managed?.version ? `codex-cli ${managed.version}` : 'codex');
    const parsedVersion = extractSemver(version) || managed?.version || '';
    return {
      available: true,
      command: candidate,
      resolvedPath,
      scriptPath: managed?.scriptPath || (execTarget?.directJs ? resolvedPath : ''),
      source,
      version,
      parsedVersion,
      npmPackage: spec?.npmPackage || '@openai/codex',
      canInstall: true,
      error: ''
    };
  } catch (err) {
    if (managed?.installed && fs.existsSync(managed.resolvedPath)) {
      return {
        available: true,
        command: candidate,
        resolvedPath: managed.resolvedPath,
        scriptPath: managed.scriptPath || '',
        source: 'platform',
        version: managed.version || 'codex',
        parsedVersion: managed.version || '',
        npmPackage: spec?.npmPackage || '@openai/codex',
        canInstall: true,
        error: ''
      };
    }
    const code = err?.code || '';
    const msg =
      code === 'ENOENT'
        ? `未在平台托管目录或系统 PATH 找到 codex 可执行文件 (${candidate})`
        : err?.message || 'codex CLI 探测失败';
    return {
      available: false,
      command: candidate,
      resolvedPath,
      scriptPath: '',
      source,
      version: '',
      parsedVersion: '',
      npmPackage: spec?.npmPackage || '@openai/codex',
      canInstall: true,
      error: msg
    };
  }
}

export function buildCodexExecArgs({
  prompt,
  model = '',
  baseUrl = '',
  apiProtocol = 'openai_chat',
  reasoningEffort = 'medium',
  sandboxMode = null,
  executionPolicy = 'auto',
  workspaceMode = 'open',
  imagePaths = [],
  extraArgs = [],
  allowSubAgents = true,
  useStdin = false
}) {
  const args = ['exec', '--json', '--skip-git-repo-check', '--color', 'never'];
  if (!allowSubAgents) args.push('-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false');
  const isReadOnly = sandboxMode === 'read-only' || workspaceMode === 'sandbox';
  const useBypass = !isReadOnly && executionPolicy === 'turbo' && workspaceMode === 'open';
  if (useBypass) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    if (isReadOnly) {
      args.push('--sandbox', 'read-only');
    } else if (sandboxMode === 'open' || sandboxMode === 'danger-full-access') {
      args.push('--sandbox', 'danger-full-access');
    } else if (sandboxMode === 'workspace-write') {
      args.push('--sandbox', 'workspace-write');
    }
    args.push('-c', 'approval_policy="never"');
  }
  if (model && String(model).trim()) {
    args.push('--model', String(model).trim());
  }
  const effort = String(reasoningEffort || '').trim().toLowerCase();
  if (effort && effort !== 'off') {
    args.push('-c', `model_reasoning_effort="${effort}"`);
  }
  if (baseUrl && String(baseUrl).trim()) {
    const v1Base = normalizeCodexV1Base(baseUrl);
    const wireApi = process.env.CODEX_ALLOW_CHAT_WIRE === '1' && apiProtocol !== 'openai_responses' ? 'chat' : 'responses';
    args.push(
      '-c',
      'model_provider="ide_third_party"',
      '-c',
      'model_providers.ide_third_party.name="IDE Third Party"',
      '-c',
      `model_providers.ide_third_party.base_url="${v1Base}"`,
      '-c',
      'model_providers.ide_third_party.env_key="IDE_CODEX_API_KEY"',
      '-c',
      `model_providers.ide_third_party.wire_api="${wireApi}"`
    );
    args.push('-c', 'model_providers.ide_third_party.request_max_retries=3', '-c', 'model_providers.ide_third_party.stream_max_retries=3', '-c', 'features.unbounded_connection_retries=false');
  }
  if (Array.isArray(imagePaths) && imagePaths.length > 0) {
    for (const rawImg of imagePaths) {
      const imgPath = String(rawImg || '').trim();
      if (imgPath) {
        args.push('-i', imgPath);
      }
    }
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map((a) => String(a)));
  }
  args.push(useStdin ? '-' : String(prompt || ''));
  return args;
}

export async function runCodexCli({
  command = 'codex',
  cliArgs = '',
  cliToolsDir = null,
  workspaceDir = process.cwd(),
  prompt,
  model = '',
  baseUrl = '',
  apiKey = '',
  apiProtocol = 'openai_chat',
  reasoningEffort = 'medium',
  contextWindow = null,
  maxOutputTokens = null,
  sandboxMode = null,
  executionPolicy = 'auto',
  workspaceMode = 'open',
  rootSessionId = null,
  imagePaths = [],
  allowSubAgents = true,
  idleTimeoutMs = 300_000,
  postTurnGraceMs = 1500,
  heartbeatIntervalMs = 5000,
  signal = null,
  onDelta = null,
  onReasoning = null,
  onTool = null,
  onProgress = null,
  spawnImpl = null
}) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const spawnFn = spawnImpl || spawn;
  const v1Base = baseUrl ? normalizeCodexV1Base(baseUrl) : '';
  let effectiveCmd = String(command || 'codex').trim() || 'codex';
  if ((!effectiveCmd || effectiveCmd.toLowerCase() === 'codex') && cliToolsDir && !spawnImpl) {
    const managed = resolveManagedCliBinary('codex', { cliToolsDir });
    if (managed?.installed) effectiveCmd = managed.resolvedPath;
  }
  const execTarget = !spawnImpl
    ? resolveCliExecutionTarget(effectiveCmd)
    : { file: effectiveCmd, prefixArgs: [], useShell: isCmdWrapper(effectiveCmd), directJs: false };
  const useCmdShell = execTarget.useShell;
  const useStdin = !spawnImpl && (execTarget.directJs || useCmdShell);
  const budget = resolveContextBudget({
    model,
    contextWindow,
    maxOutputTokens,
    reasoningEffort
  });
  const safePrompt = truncateTextToTokenBudget(prompt, budget.maxInputTokens, {
    mode: 'head_tail',
    label: 'Codex CLI 任务上下文'
  });
  const extraArgs = parseExtraCliArgs(cliArgs);
  const existingImagePaths = Array.isArray(imagePaths)
    ? imagePaths.map((p) => String(p || '').trim()).filter((p) => p && fs.existsSync(p))
    : [];
  const rawArgs = buildCodexExecArgs({
    prompt: safePrompt,
    model,
    baseUrl,
    apiProtocol,
    reasoningEffort,
    sandboxMode,
    executionPolicy,
    workspaceMode,
    imagePaths: existingImagePaths,
    allowSubAgents,
    extraArgs,
    useStdin
  });
  const cmdArgs = useCmdShell && !spawnImpl ? rawArgs.map(quoteCmdArg) : rawArgs;
  const args = [...execTarget.prefixArgs, ...cmdArgs];

  const codexSlot =
    !spawnImpl && process.env.CODEX_USE_USER_HOME !== '1' ? acquireCodexSlot() : null;
  let codexSlotReleased = false;
  const releaseCodexSlotOnce = () => {
    if (!codexSlot || codexSlotReleased) return;
    codexSlotReleased = true;
    releaseCodexSlot(codexSlot.idx);
  };
  let env;
  try {
    const isolatedCodexHome = codexSlot
      ? path.join(
          cliToolsDir || path.join(process.env.DSH_DATA_DIR || path.join(PC_IDE_ROOT, 'data'), 'cli-tools'),
          codexSlot.idx === 0 ? 'codex-home' : `codex-home-s${codexSlot.idx}`
        )
      : null;
    if (isolatedCodexHome) {
      fs.mkdirSync(isolatedCodexHome, { recursive: true });
    }

    env = {
      ...process.env,
      IDE_CODEX_API_KEY: String(apiKey || ''),
      OPENAI_API_KEY: String(apiKey || ''),
      IDE_AGENT_CONTEXT_WINDOW: String(budget.contextWindow),
      IDE_EXECUTION_POLICY: String(executionPolicy || 'auto'),
      IDE_APPROVAL_POLICY: sandboxMode === 'read-only' ? 'read-only' : executionPolicy === 'turbo' ? 'never' : String(executionPolicy || 'auto'),
      IDE_WORKSPACE_MODE: String(workspaceMode || 'open'),
      IDE_SANDBOX_MODE: String(sandboxMode || 'open'),
      ...(rootSessionId ? { IDE_ROOT_SESSION_ID: String(rootSessionId) } : {}),
      ...(isolatedCodexHome ? { CODEX_HOME: isolatedCodexHome } : {}),
      ...(v1Base ? { OPENAI_BASE_URL: v1Base } : {})
    };
  } catch (setupErr) {
    releaseCodexSlotOnce();
    throw setupErr;
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(execTarget.file, args, {
        cwd: workspaceDir || process.cwd(),
        env,
        windowsHide: true,
        shell: useCmdShell,
        ...(useStdin ? { stdio: ['pipe', 'pipe', 'pipe'] } : {})
      });
    } catch (spawnErr) {
      releaseCodexSlotOnce();
      reject(spawnErr);
      return;
    }
    if (useStdin && child.stdin) {
      try {
        child.stdin.end(safePrompt, 'utf8');
      } catch {}
    }

    let stdoutBuf = '';
    let stderrText = '';
    let streamedText = '';
    let hasItemUpdatedDeltas = false;
    let finalText = '';
    let rawLinesCount = 0;
    const touchedFiles = [];
    const seenTouched = new Set();
    let promptTokens = 0;
    let completionTokens = 0;
    let lastErrorMessage = '';
    let lastTransientError = '';
    let settled = false;
    let turnFinished = false;
    let turnCompleted = false;
    let turnFailed = false;
    let currentProgressPct = 18;
    let turnStartedAt = 0;
    let reasoningSteps = 0;
    let hasStreamedReasoningForItem = false;
    let toolSteps = 0;
    let lastActivityLabel = '';
    let idleTimer = null;
    let turnDoneTimer = null;
    let heartbeatTimer = null;

    const cleanupTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (turnDoneTimer) {
        clearTimeout(turnDoneTimer);
        turnDoneTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const emitLiveProgress = (nextPct, label) => {
      const clamped = Math.max(currentProgressPct, Math.min(92, Math.round(nextPct)));
      currentProgressPct = clamped;
      onProgress?.(clamped, label);
    };

    const startHeartbeat = () => {
      if (heartbeatTimer || !(heartbeatIntervalMs > 0) || settled || turnFinished) return;
      heartbeatTimer = setInterval(() => {
        if (settled || turnFinished) return;
        const elapsedSec = Math.max(1, Math.round((Date.now() - (turnStartedAt || Date.now())) / 1000));
        currentProgressPct = Math.min(88, currentProgressPct + (currentProgressPct < 60 ? 2 : 1));
        const stageText = lastActivityLabel || '正在深度推理与执行';
        onProgress?.(currentProgressPct, `Codex CLI ${stageText} (${model || 'default'} · 已用 ${elapsedSec}s)...`);
      }, heartbeatIntervalMs);
    };

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const settleFromOutput = (code = 0) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      cleanupSignal();
      setTimeout(releaseCodexSlotOnce, 300).unref?.();
      if (stdoutBuf.trim()) {
        processJsonlLine(stdoutBuf);
        stdoutBuf = '';
      }
      const content = finalText || streamedText;
      const succeeded = code === 0 && !turnFailed && Boolean(content.trim()) && (turnCompleted || !lastErrorMessage);
      if (!succeeded) {
        const errMsg = lastErrorMessage || lastTransientError || stderrText.trim().slice(0, 400) || `Codex CLI 未成功结束 (exit ${code})`;
        const error = new Error(errMsg);
        error.code = code !== 0 || turnFailed || lastErrorMessage || lastTransientError ? 'CLI_EXIT' : 'CLI_NO_OUTPUT';
        error.exitCode = code;
        error.terminationReason = code !== 0 || turnFailed ? 'nonzero_exit' : (lastErrorMessage || lastTransientError) ? 'provider_error' : 'empty_output';
        error.partialContent = content;
        error.touchedFiles = touchedFiles;
        error.usage = { promptTokens, completionTokens, costUsd: null, costSource: 'unknown' };
        reject(error);
        return;
      }
      resolve({
        content: content || '(Codex CLI 已完成执行)',
        touchedFiles,
        usage: {
          promptTokens,
          completionTokens,
          costUsd: null, costSource:'unknown'
        },
        rawLinesCount
      });
    };

    const armIdleTimer = () => {
      if (settled || turnFinished || !(idleTimeoutMs > 0)) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || turnFinished) return;
        settled = true;
        cleanupTimers();
        cleanupSignal();
        killProcessTree(child);
        setTimeout(releaseCodexSlotOnce, 300).unref?.();
        reject(
          new Error(
            `Codex CLI 长时间无响应（已超过 ${Math.round(idleTimeoutMs / 1000)}s），已自动中止并回退`
          )
        );
      }, idleTimeoutMs);
    };

    const armTurnDoneTimer = () => {
      if (settled || turnDoneTimer) return;
      const graceMs = Math.max(200, Number(postTurnGraceMs) || 1500);
      turnDoneTimer = setTimeout(() => {
        if (settled) return;
        killProcessTree(child);
        settleFromOutput(turnFailed ? 1 : 0);
      }, graceMs);
    };

    armIdleTimer();

    const onAbort = () => {
      killProcessTree(child);
      if (!settled) {
        settled = true;
        cleanupTimers();
        cleanupSignal();
        const error=new DOMException('Aborted','AbortError');
        error.usage={promptTokens,completionTokens,costUsd:null,costSource:'unknown',partial:true};error.partialContent=finalText||streamedText;error.terminationReason='cancelled';
        child.once('close',()=>reject(error));
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const normalizeChangedRelPath = (rawRel) => {
      const s = String(rawRel || '').trim();
      if (!s) return '';
      let rel = s;
      if (path.isAbsolute(rel) && workspaceDir) {
        rel = path.relative(workspaceDir, rel);
      }
      return rel.replace(/\\/g, '/').replace(/^\.\//, '');
    };

    const recordChange = (item) => {
      const changes = Array.isArray(item?.changes) ? item.changes : item?.path ? [item] : [];
      const batch = [];
      for (const ch of changes) {
        const rel = normalizeChangedRelPath(ch?.path || ch?.file || ch?.target);
        if (!rel || rel.startsWith('..')) continue;
        const action = ch?.kind === 'add' || ch?.action === 'created' ? 'created' : 'modified';
        const entry = {
          path: rel,
          action,
          pluginId: 'codex',
          summary: 'Codex CLI 工作区修改'
        };
        batch.push(entry);
        if (!seenTouched.has(rel)) {
          seenTouched.add(rel);
          touchedFiles.push(entry);
        }
      }
      return batch;
    };

    const processJsonlLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      rawLinesCount += 1;
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        return;
      }

      switch (evt.type) {
        case 'thread.started':
          currentProgressPct = Math.max(currentProgressPct, 18);
          onProgress?.(currentProgressPct, `Codex CLI Thread 已启动 (${evt.thread_id || 'ready'})`);
          break;
        case 'turn.started':
          turnStartedAt = Date.now();
          lastActivityLabel = '正在深度推理与执行';
          emitLiveProgress(30, `Codex CLI ${lastActivityLabel} (${model || 'default'})...`);
          startHeartbeat();
          break;
        case 'item.started':
          if (evt.item?.type === 'reasoning') {
            hasStreamedReasoningForItem = false;
            const roundIdx = reasoningSteps + 1;
            lastActivityLabel = `正在深度思考第 ${roundIdx} 轮`;
            emitLiveProgress(Math.min(82, Math.max(currentProgressPct + 2, 32)), `Codex CLI ${lastActivityLabel}...`);
            onTool?.({
              tool: 'codex.reasoning',
              status: 'running',
              summary: `深度思考第 ${roundIdx} 轮`
            });
          } else if (evt.item?.type === 'command_execution') {
            toolSteps += 1;
            lastActivityLabel = `正在执行命令 #${toolSteps}`;
            emitLiveProgress(Math.min(86, Math.max(currentProgressPct + 3, 38)), `Codex CLI ${lastActivityLabel}...`);
            const cmdLabel = formatCleanCommandLabel(evt.item.command || '');
            onTool?.({
              tool: 'codex.command',
              status: 'running',
              summary: cmdLabel ? `执行中: ${cmdLabel}` : 'running',
              args: { command: evt.item.command || '' }
            });
          } else if (evt.item?.type === 'mcp_tool_call') {
            toolSteps += 1;
            lastActivityLabel = `正在调用工具 ${evt.item.tool || `#${toolSteps}`}`;
            emitLiveProgress(Math.min(86, Math.max(currentProgressPct + 3, 38)), `Codex CLI ${lastActivityLabel}...`);
            onTool?.({ tool: evt.item.tool || 'codex.mcp', status: 'running' });
          } else if (evt.item?.type === 'file_change') {
            toolSteps += 1;
            lastActivityLabel = '正在写入工作区文件';
            emitLiveProgress(Math.min(88, Math.max(currentProgressPct + 4, 45)), `Codex CLI ${lastActivityLabel}...`);
            onTool?.({
              tool: 'codex.file_change',
              status: 'running',
              summary: '正在写入工作区文件'
            });
          } else if (evt.item?.type === 'web_search') {
            toolSteps += 1;
            const q = String(evt.item.query || '').trim();
            lastActivityLabel = q ? `联网检索: ${q.slice(0, 36)}` : '联网检索中';
            emitLiveProgress(Math.min(85, Math.max(currentProgressPct + 2, 36)), `Codex CLI ${lastActivityLabel}...`);
            onTool?.({
              tool: 'codex.web_search',
              status: 'running',
              summary: q ? `检索: ${q}` : '联网检索中',
              args: q ? { query: q } : undefined
            });
          }
          break;
        case 'item.updated': {
          if (evt.item?.type === 'reasoning') {
            const rDelta = evt.item?.delta || evt.delta?.text || evt.delta || evt.item?.text || '';
            if (typeof rDelta === 'string' && rDelta) {
              hasStreamedReasoningForItem = true;
              onReasoning?.(rDelta);
            }
            break;
          }
          const delta = evt.item?.delta || evt.delta?.text || evt.delta;
          if (typeof delta === 'string' && delta) {
            hasItemUpdatedDeltas = true;
            streamedText += delta;
            onDelta?.(delta);
          }
          break;
        }
        case 'item.reasoning': {
          const rText = evt.delta?.text || evt.delta || evt.text || '';
          if (typeof rText === 'string' && rText) {
            hasStreamedReasoningForItem = true;
            onReasoning?.(rText);
          }
          break;
        }
        case 'item.completed': {
          const item = evt.item;
          if (!item) break;
          if (item.type === 'reasoning') {
            reasoningSteps += 1;
            lastActivityLabel = `深度思考第 ${reasoningSteps} 轮`;
            emitLiveProgress(
              Math.min(84, Math.max(currentProgressPct + 3, 35)),
              `Codex CLI ${lastActivityLabel} (${model || 'default'})...`
            );
            const rText =
              typeof item.text === 'string'
                ? item.text
                : Array.isArray(item.summary)
                ? item.summary.map((s) => s?.text || '').join('\n')
                : '';
            if (rText && !hasStreamedReasoningForItem) onReasoning?.(rText);
            hasStreamedReasoningForItem = false;
            onTool?.({
              tool: 'codex.reasoning',
              status: 'done',
              summary: rText ? rText.replace(/\s+/g, ' ').trim().slice(0, 72) : `完成第 ${reasoningSteps} 轮思考`
            });
          } else if (item.type === 'command_execution') {
            lastActivityLabel = `已完成命令 #${Math.max(1, toolSteps)}`;
            emitLiveProgress(Math.min(86, Math.max(currentProgressPct + 2, 40)), `Codex CLI ${lastActivityLabel}...`);
            const cmdLabel = formatCleanCommandLabel(item.summary || item.command || `退出码 ${item.exit_code ?? 0}`);
            onTool?.({
              tool: 'codex.command',
              status: Number(item.exit_code || 0) === 0 ? 'done' : 'error',
              summary: cmdLabel || `退出码 ${item.exit_code ?? 0}`
            });
          } else if (item.type === 'mcp_tool_call') {
            onTool?.({ tool: item.tool || 'codex.mcp', status: 'done', summary: item.status || 'completed' });
          } else if (item.type === 'web_search') {
            onTool?.({
              tool: 'codex.web_search',
              status: 'done',
              summary: item.query ? `完成检索: ${String(item.query).slice(0, 60)}` : '检索完成'
            });
          } else if (item.type === 'todo_list') {
            const todoItems = Array.isArray(item.items)
              ? item.items.map((t) => t?.text || t?.title || '').filter(Boolean)
              : [];
            onTool?.({
              tool: 'codex.plan',
              status: 'done',
              summary: todoItems.length > 0 ? todoItems.slice(0, 3).join('；') : '已梳理任务清单'
            });
          } else if (item.type === 'file_change') {
            const batch = recordChange(item);
            const filePreview =
              batch.slice(0, 3).map((f) => f.path).join(', ') +
              (batch.length > 3 ? ` 等 ${batch.length} 个` : '');
            lastActivityLabel = `已写入 ${touchedFiles.length} 个文件`;
            emitLiveProgress(Math.min(90, Math.max(currentProgressPct + 4, 55)), `Codex CLI ${lastActivityLabel}...`);
            onTool?.({
              tool: 'codex.file_change',
              status: 'done',
              summary: filePreview ? `已写入 ${filePreview}` : `变更 ${touchedFiles.length} 个文件`,
              files: batch
            });
          } else if (item.type === 'agent_message' || item.type === 'message') {
            const msgText =
              typeof item.text === 'string'
                ? item.text
                : Array.isArray(item.content)
                ? item.content.map((c) => c?.text || '').join('\n')
                : '';
            if (msgText && msgText.trim()) {
              lastActivityLabel = '正在输出回复';
              emitLiveProgress(Math.min(88, Math.max(currentProgressPct + 4, 42)), `Codex CLI ${lastActivityLabel}...`);
              if (!hasItemUpdatedDeltas) {
                const deltaChunk = (streamedText ? '\n' : '') + msgText;
                streamedText += deltaChunk;
                onDelta?.(deltaChunk);
                finalText = finalText ? `${finalText}\n${msgText}` : msgText;
              } else {
                finalText = msgText;
              }
            }
          }
          break;
        }
        case 'turn.completed':
          if (evt.usage) {
            promptTokens += evt.usage.input_tokens || evt.usage.prompt_tokens || 0;
            completionTokens += evt.usage.output_tokens || evt.usage.completion_tokens || 0;
          }
          turnCompleted = true;
          lastErrorMessage = '';
          lastTransientError = '';
          onProgress?.(95, 'Codex CLI 执行完成');
          turnFinished = true;
          armTurnDoneTimer();
          break;
        case 'error':
        case 'turn.failed': {
          const errMsg = evt.error?.message || evt.message || 'Codex CLI 返回错误';
          if (evt.type === 'error' && /^\s*Reconnecting\.\.\./i.test(errMsg)) {
            lastTransientError = errMsg;
            onProgress?.(currentProgressPct, 'Codex CLI 上游流波动，正在自动重连...');
          } else {
            lastErrorMessage = errMsg;
          }
          if (evt.type === 'turn.failed') {
            turnFinished = true;
            turnFailed = true;
            armTurnDoneTimer();
          }
          break;
        }
        default:
          break;
      }
    };

    child.stdout?.on('data', (chunk) => {
      armIdleTimer();
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const ln of lines) {
        processJsonlLine(ln);
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      releaseCodexSlotOnce();
      if (settled) return;
      settled = true;
      cleanupTimers();
      cleanupSignal();
      reject(err);
    });

    child.on('close', (code) => {
      releaseCodexSlotOnce();
      settleFromOutput(code);
    });
  });
}
