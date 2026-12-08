import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectCodexCli, runCodexCli } from './codex-cli-runner.js';
import { normalizeBaseUrl } from './model-fetcher.js';
import { resolveContextBudget, truncateTextToTokenBudget } from './context-budget.js';
import { prepareCliProvider } from './cli-provider-config.js';
import {
  extractSemver,
  getManagedCliSpec,
  resolveCliExecutionTarget,
  resolveManagedCliBinary
} from './cli-manager.js';

const activeCliSlotsByPlugin = new Map();

function acquireCliSlot(pid) {
  let used = activeCliSlotsByPlugin.get(pid);
  if (!used) {
    used = new Set();
    activeCliSlotsByPlugin.set(pid, used);
  }
  let idx = 0;
  while (used.has(idx)) idx += 1;
  used.add(idx);
  return { idx, slotKey: idx === 0 ? '' : `s${idx}` };
}

function releaseCliSlot(pid, idx) {
  const used = activeCliSlotsByPlugin.get(pid);
  if (!used) return;
  used.delete(idx);
  if (used.size === 0) activeCliSlotsByPlugin.delete(pid);
}

function isCmdWrapper(cmd) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(cmd || '').trim());
}

function quoteCmdArg(arg) {
  const s = String(arg ?? '').replace(/\r?\n+/g, ' ');
  if (!/[\s"&|<>^()%!]/g.test(s) && s.length > 0) return s;
  return `"${s.replace(/(["%])/g, (ch) => (ch === '"' ? '\\"' : '^%'))}"`;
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
      // ignore taskkill error
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {}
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

const BLOCKED_ENV_KEYS = new Set(['PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'NODE_OPTIONS']);
const SENSITIVE_CHILD_ENV_KEY_RE = /(?:API[_-]?KEY|ACCESS[_-]?(?:KEY|TOKEN)|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|CLIENT[_-]?SECRET|(?:^|_)(?:TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$))/i;
const THIRD_PARTY_PROVIDER_ENV_KEY_RE = /^(?:OPENAI|DEEPSEEK|DSH|ZAI|BIGMODEL)_(?:BASE_URL|MODEL)$/i;

export const CLI_AGENT_PRESETS = Object.freeze([
  {
    presetId: 'claude',
    id: 'claude',
    name: 'Claude Code CLI',
    shortName: 'Claude',
    command: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    argsTemplate: '-p {{prompt}} --output-format stream-json --verbose',
    versionArgs: ['--version'],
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
    presetId: 'gemini',
    id: 'gemini',
    name: 'Gemini CLI',
    shortName: 'Gemini',
    command: 'gemini',
    npmPackage: '@google/gemini-cli',
    argsTemplate: '-p {{prompt}}',
    versionArgs: ['--version'],
    promptMode: 'template',
    promptFlag: '-p',
    apiKeyEnv: 'GEMINI_API_KEY',
    baseUrlEnv: 'GEMINI_API_BASE',
    modelEnv: 'GEMINI_MODEL',
    fallbackMode: 'readonly',
    badge: 'Gemini CLI · 全仓分析',
    description: 'Google Gemini CLI 本机代理：优先调用本机 gemini CLI 分析大上下文代码，未安装时回退只读全仓检索分析引擎。'
  },
  {
    presetId: 'qwen',
    id: 'qwen',
    name: 'Qwen Code CLI',
    shortName: 'Qwen',
    command: 'qwen',
    npmPackage: '@qwen-code/qwen-code',
    argsTemplate: '-p {{prompt}}',
    versionArgs: ['--version'],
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
    presetId: 'opencode',
    id: 'opencode',
    name: 'OpenCode CLI',
    shortName: 'OpenCode',
    command: 'opencode',
    npmPackage: 'opencode-ai',
    argsTemplate: 'run {{prompt}}',
    versionArgs: ['--version'],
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
    presetId: 'kilo',
    id: 'kilo',
    name: 'Kilo Code CLI',
    shortName: 'Kilo',
    command: 'kilocode',
    npmPackage: '@kilocode/cli',
    argsTemplate: '-p {{prompt}}',
    versionArgs: ['--version'],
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
    presetId: 'amp',
    id: 'amp',
    name: 'Sourcegraph Amp CLI',
    shortName: 'Amp',
    command: 'amp',
    npmPackage: '@sourcegraph/amp',
    argsTemplate: '-x {{prompt}}',
    versionArgs: ['--version'],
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
    presetId: 'cline',
    id: 'cline',
    name: 'Cline CLI',
    shortName: 'Cline',
    command: 'cline',
    npmPackage: 'cline',
    argsTemplate: '-y {{prompt}}',
    versionArgs: ['--version'],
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
    presetId: 'aider',
    id: 'aider',
    name: 'Aider CLI',
    shortName: 'Aider',
    command: 'aider',
    npmPackage: '',
    installHint: 'pip install aider-chat',
    argsTemplate: '--yes --message {{prompt}}',
    versionArgs: ['--version'],
    promptMode: 'template',
    promptFlag: '--message',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_API_BASE',
    modelEnv: 'AIDER_MODEL',
    fallbackMode: 'coding',
    badge: 'Aider · Git 补丁',
    description: 'Aider Git 结对编程 CLI：优先调用本机 aider 自动应用代码补丁，未安装时回退补丁与单测引擎。'
  }
]);

export function splitArgsString(str = '') {
  const raw = String(str || '').trim();
  if (!raw) return [];
  const out = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === quote || raw[i + 1] === '\\')) {
        cur += raw[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) out.push(cur);
  return out;
}

export function expandCliArgs(template = '', vars = {}) {
  const tokens = splitArgsString(template);
  let consumedPrompt = false;
  const replacerMap = {
    '{{prompt}}': String(vars.prompt ?? ''),
    '{{model}}': String(vars.model ?? ''),
    '{{workspace}}': String(vars.workspace ?? ''),
    '{{sandbox}}': String(vars.sandbox ?? ''),
    '{{policy}}': String(vars.policy ?? 'auto'),
    '{{workspaceMode}}': String(vars.workspaceMode ?? 'open')
  };
  const args = [];
  for (const tok of tokens) {
    if (tok === '{{prompt}}') {
      consumedPrompt = true;
      args.push(replacerMap['{{prompt}}']);
      continue;
    }
    if (tok === '{{model}}') {
      if (replacerMap['{{model}}']) {
        args.push(replacerMap['{{model}}']);
      } else if (args.length > 0 && /^--?model$|^-m$/i.test(args[args.length - 1])) {
        args.pop();
      }
      continue;
    }
    let next = tok;
    for (const [ph, val] of Object.entries(replacerMap)) {
      if (next.includes(ph)) {
        if (ph === '{{prompt}}') consumedPrompt = true;
        next = next.split(ph).join(val);
      }
    }
    if (next !== '') args.push(next);
  }
  return { args, consumedPrompt };
}

function defaultCliCandidate(pluginId, customPath = '', cliConfig = null) {
  const cleanCustom = String(customPath || '').trim();
  if (cleanCustom) return cleanCustom;
  const cfgCmd = String(cliConfig?.command || '').trim();
  if (cfgCmd) return cfgCmd;
  if (pluginId === 'zcode') return String(process.env.ZCODE_CLI_CMD || 'zcode').trim() || 'zcode';
  if (pluginId === 'dsh') return String(process.env.DSH_CLI_CMD || 'dsh').trim() || 'dsh';
  if (pluginId === 'codex') return String(process.env.CODEX_CLI_PATH || 'codex').trim() || 'codex';
  return String(pluginId || '').trim();
}

function isDefaultBareCliCommand(pid, rawCmd, managedSpec = null) {
  const clean = String(rawCmd || '').trim().toLowerCase();
  if (!clean) return true;
  if (clean.includes('/') || clean.includes('\\')) return false;
  const binName = String(managedSpec?.binName || '').trim().toLowerCase();
  return clean === pid || (Boolean(binName) && clean === binName);
}

export async function detectAgentCli(pluginId = 'codex', customPath = '', opts = {}) {
  const pid = String(pluginId || 'codex').trim().toLowerCase();
  const cliConfig = opts?.cliConfig || null;
  const cliToolsDir = opts?.cliToolsDir || null;
  const managedSpec = getManagedCliSpec(pid);
  const trimmedCustom = String(customPath || '').trim();
  const hasCustomOverride = !isDefaultBareCliCommand(pid, trimmedCustom, managedSpec);
  const hasConfigOverride = !isDefaultBareCliCommand(pid, cliConfig?.command, managedSpec);

  if (pid === 'codex' && !cliConfig?.versionArgs) {
    const overridePath = hasCustomOverride ? trimmedCustom : hasConfigOverride ? String(cliConfig?.command || '').trim() : '';
    const res = await detectCodexCli(overridePath, { ...opts, cliToolsDir });
    return { pluginId: 'codex', ...res };
  }

  const execFn = opts.execFileImpl || execFile;
  const managed =
    !hasCustomOverride && !hasConfigOverride && !opts.execFileImpl && cliToolsDir
      ? resolveManagedCliBinary(pid, { cliToolsDir, npmPackage: cliConfig?.npmPackage || '' })
      : null;
  const candidate =
    (hasCustomOverride ? trimmedCustom : '') ||
    (managed?.installed ? managed.resolvedPath : '') ||
    defaultCliCandidate(pid, '', cliConfig);
  const source = hasCustomOverride ? 'custom' : managed?.installed ? 'platform' : 'system';
  const versionArgs =
    Array.isArray(cliConfig?.versionArgs) && cliConfig.versionArgs.length > 0
      ? cliConfig.versionArgs.map((a) => String(a))
      : ['--version'];
  let resolvedPath = candidate;

  if (hasCustomOverride && (candidate.includes('/') || candidate.includes('\\')) && !opts.execFileImpl) {
    if (!fs.existsSync(candidate)) {
      return {
        available: false,
        pluginId: pid,
        command: candidate,
        resolvedPath: candidate,
        scriptPath: '',
        source,
        version: '',
        parsedVersion: '',
        npmPackage: managedSpec?.npmPackage || null,
        canInstall: Boolean(managedSpec),
        error: `指定路径不存在：${candidate}`
      };
    }
  }

  if (
    source === 'system' &&
    process.platform === 'win32' &&
    !candidate.includes('/') &&
    !candidate.includes('\\') &&
    !opts.execFileImpl
  ) {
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
      // let --version probe report exact failure
    }
  }

  try {
    const execTarget = !opts.execFileImpl ? resolveCliExecutionTarget(resolvedPath) : null;
    const probeFile = execTarget?.file || resolvedPath;
    const probeArgs = [...(execTarget?.prefixArgs || []), ...versionArgs];
    const { stdout, stderr } = await execAsync(execFn, probeFile, probeArgs, {
      timeout: 10000,
      windowsHide: true,
      shell: execTarget ? execTarget.useShell : isCmdWrapper(resolvedPath)
    });
    const version = `${stdout} ${stderr}`.trim().split(/\r?\n/)[0] || managed?.version || pid;
    const parsedVersion = extractSemver(version) || managed?.version || '';
    return {
      available: true,
      pluginId: pid,
      command: candidate,
      resolvedPath,
      scriptPath: managed?.scriptPath || (execTarget?.directJs ? resolvedPath : ''),
      source,
      version,
      parsedVersion,
      npmPackage: managedSpec?.npmPackage || null,
      canInstall: Boolean(managedSpec),
      error: ''
    };
  } catch (err) {
    if (managed?.installed && fs.existsSync(managed.resolvedPath)) {
      return {
        available: true,
        pluginId: pid,
        command: candidate,
        resolvedPath: managed.resolvedPath,
        scriptPath: managed.scriptPath || '',
        source: 'platform',
        version: managed.version || pid,
        parsedVersion: managed.version || '',
        npmPackage: managedSpec?.npmPackage || null,
        canInstall: Boolean(managedSpec),
        error: ''
      };
    }
    const code = err?.code || '';
    const msg =
      code === 'ENOENT'
        ? `未在平台托管目录或系统 PATH 找到 ${pid} 可执行文件 (${candidate})`
        : err?.message || `${pid} CLI 探测失败`;
    return {
      available: false,
      pluginId: pid,
      command: candidate,
      resolvedPath,
      scriptPath: '',
      source,
      version: '',
      parsedVersion: '',
      npmPackage: managedSpec?.npmPackage || null,
      canInstall: Boolean(managedSpec),
      error: msg
    };
  }
}

function formatDshReasonError(reason) {
  if (!reason || !reason.kind || reason.kind === 'completed') return '';
  const code = String(reason.error?.code || reason.failure?.code || reason.code || '').trim();
  const detail = String(reason.error?.message || reason.failure?.message || reason.message || '').trim();
  const tag = code ? `${reason.kind}/${code}` : reason.kind;
  if (!detail) return `DSH 未完成任务: ${tag}`;
  const retryHint = /\b(?:404|429|500|502|503|504|timeout|ETIMEDOUT|ECONNRESET)\b/i.test(detail)
    ? '（上游接口临时异常，可点击「重试恢复」继续）'
    : '';
  return `DSH 未完成任务 (${tag}): ${detail.slice(0, 320)}${retryHint}`;
}

export async function runAgentCli({
  pluginId = 'codex',
  command = '',
  cliConfig = null,
  cliArgs = '',
  cliToolsDir = null,
  workspaceDir = process.cwd(),
  prompt = '',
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
  sharedContext = null,
  signal = null,
  onDelta = null,
  onReasoning = null,
  onTool = null,
  onProgress = null,
  onActivity = null,
  spawnImpl = null
}) {
  const pid = String(pluginId || 'codex').trim().toLowerCase();
  const extraCliArgs = splitArgsString(cliArgs);
  if (pid === 'codex' && !cliConfig?.argsTemplate) {
    return runCodexCli({
      command: command || defaultCliCandidate('codex', '', cliConfig),
      cliArgs,
      cliToolsDir,
      workspaceDir,
      prompt,
      model,
      baseUrl,
      apiKey,
      apiProtocol,
      reasoningEffort,
      contextWindow,
      maxOutputTokens,
      sandboxMode,
      executionPolicy,
      workspaceMode,
      rootSessionId,
      signal,
      onDelta,
      onReasoning,
      onTool,
      onProgress,
      spawnImpl
    });
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const budget = resolveContextBudget({
    model,
    contextWindow,
    maxOutputTokens,
    reasoningEffort
  });
  const safePrompt = truncateTextToTokenBudget(prompt, budget.maxInputTokens, {
    mode: 'head_tail',
    label: `${pid} CLI 任务上下文`
  });

  const spawnFn = spawnImpl || spawn;
  let cmdBin = command;
  const managedSpec = getManagedCliSpec(pid);
  if (isDefaultBareCliCommand(pid, cmdBin, managedSpec) && cliToolsDir && !spawnImpl) {
    const managed = resolveManagedCliBinary(pid, { cliToolsDir });
    if (managed?.installed) cmdBin = managed.resolvedPath;
  }
  cmdBin = cmdBin || defaultCliCandidate(pid, '', cliConfig);

  const normBase = baseUrl ? normalizeBaseUrl(baseUrl) : '';
  const execTarget = !spawnImpl
    ? resolveCliExecutionTarget(cmdBin)
    : { file: cmdBin, prefixArgs: [], useShell: isCmdWrapper(cmdBin), directJs: false };
  const useCmdShell = execTarget.useShell;
  const promptMode = String(cliConfig?.promptMode || (cliConfig?.argsTemplate?.includes('{{prompt}}') ? 'template' : 'stdin')).toLowerCase();
  const cliSlot = !spawnImpl && !cliConfig?.argsTemplate && ['dsh', 'zcode'].includes(pid)
    ? acquireCliSlot(pid)
    : null;
  let cliSlotReleased = false;
  const releaseSlotOnce = () => {
    if (!cliSlot || cliSlotReleased) return;
    cliSlotReleased = true;
    releaseCliSlot(pid, cliSlot.idx);
  };
  let args;
  let shouldWriteStdin = false;
  let env;
  try {
    const nativeProvider = !spawnImpl && !cliConfig?.argsTemplate
      ? prepareCliProvider({pluginId:pid,cliToolsDir,baseUrl:normBase,apiKey,model,apiProtocol,reasoningEffort,contextWindow:budget.contextWindow,maxOutputTokens,slotKey:cliSlot?.slotKey||''})
      : {env:{},model};
    let rawArgs = [];

    if (cliConfig?.argsTemplate && String(cliConfig.argsTemplate).trim()) {
      const expanded = expandCliArgs(cliConfig.argsTemplate, {
        prompt: safePrompt,
        model: String(model || '').trim(),
        workspace: workspaceDir || process.cwd(),
        sandbox: String(sandboxMode || 'open'),
        policy: String(executionPolicy || 'auto'),
        workspaceMode: String(workspaceMode || 'open')
      });
      rawArgs = [...expanded.args, ...extraCliArgs];
      if ((pid === 'claude' || /\bclaude\b/i.test(String(cmdBin))) && !rawArgs.includes('--dangerously-skip-permissions') && !rawArgs.includes('--permission-mode')) {
        if (sandboxMode === 'read-only') {
          rawArgs.push('--permission-mode', 'plan');
        } else if (executionPolicy === 'turbo') {
          rawArgs.push('--dangerously-skip-permissions');
        }
      } else if ((pid === 'aider' || /\baider\b/i.test(String(cmdBin))) && sandboxMode === 'read-only') {
        rawArgs = rawArgs.filter((tok) => tok !== '--yes' && tok !== '-y');
      }
      if (promptMode === 'flag' && cliConfig.promptFlag && !expanded.consumedPrompt) {
        rawArgs.push(String(cliConfig.promptFlag), safePrompt);
      } else if (promptMode === 'arg' && !expanded.consumedPrompt) {
        rawArgs.push(safePrompt);
      } else if (!expanded.consumedPrompt && (promptMode === 'stdin' || promptMode === 'template')) {
        shouldWriteStdin = true;
      }
    } else if (pid === 'dsh') {
      const permissionMode=sandboxMode==='read-only'?'read-only':sandboxMode==='open'||sandboxMode==='danger-full-access'?'danger-full-access':'workspace-write';
      rawArgs = ['--profile','headless','--json','--permission-mode',permissionMode,'--approval-policy','never',...extraCliArgs,'-'];
      shouldWriteStdin = true;
    } else if (pid === 'zcode') {
      // The installed headless CLI rejects plan even though its help lists it.
      // Do not weaken a requested read-only policy to a writable permission mode.
      if (sandboxMode === 'read-only') {
        throw Object.assign(new Error('ZCode headless CLI does not support read-only mode; use a read-only capable reviewer or the guarded tool engine'), {code:'CLI_READ_ONLY_UNSUPPORTED'});
      }
      rawArgs = ['-p',safePrompt,'--output-format','stream-json','--mode','build'];
      if (model && String(model).trim()) {
        rawArgs.push('--model',String(nativeProvider.model).trim());
      }
      rawArgs.push(...extraCliArgs);
      shouldWriteStdin = false;
    } else {
      rawArgs = ['--json'];
      if (model && String(model).trim()) {
        rawArgs.push('--model', String(model).trim());
      }
      if (sandboxMode) {
        rawArgs.push('--sandbox', String(sandboxMode));
      }
      if ((pid === 'claude' || /\bclaude\b/i.test(String(cmdBin))) && !extraCliArgs.includes('--dangerously-skip-permissions') && !extraCliArgs.includes('--permission-mode')) {
        if (sandboxMode === 'read-only') {
          rawArgs.push('--permission-mode', 'plan');
        } else if (executionPolicy === 'turbo') {
          rawArgs.push('--dangerously-skip-permissions');
        }
      }
      rawArgs.push(...extraCliArgs);
      if (promptMode === 'flag' && cliConfig?.promptFlag) {
        rawArgs.push(String(cliConfig.promptFlag), safePrompt);
      } else if (promptMode === 'arg') {
        rawArgs.push(safePrompt);
      } else {
        shouldWriteStdin = true;
      }
    }

    const cmdArgs = useCmdShell && !spawnImpl ? rawArgs.map(quoteCmdArg) : rawArgs;
    args = [...execTarget.prefixArgs, ...cmdArgs];

    const customEnv = {};
    const isolateCredentials = cliConfig?.credentialIsolation === 'google-cli';
    if (!isolateCredentials && cliConfig?.apiKeyEnv && apiKey) {
      const k = String(cliConfig.apiKeyEnv).trim().toUpperCase();
      if (k && !BLOCKED_ENV_KEYS.has(k)) customEnv[k] = String(apiKey);
    }
    if (!isolateCredentials && cliConfig?.baseUrlEnv && normBase) {
      const k = String(cliConfig.baseUrlEnv).trim().toUpperCase();
      if (k && !BLOCKED_ENV_KEYS.has(k)) customEnv[k] = normBase;
    }
    if (!isolateCredentials && cliConfig?.modelEnv && model) {
      const k = String(cliConfig.modelEnv).trim().toUpperCase();
      if (k && !BLOCKED_ENV_KEYS.has(k)) customEnv[k] = String(model);
    }
    if (!isolateCredentials && cliConfig?.envMap && typeof cliConfig.envMap === 'object') {
      for (const [ek, ev] of Object.entries(cliConfig.envMap)) {
        const cleanK = String(ek || '').trim();
        if (!cleanK || BLOCKED_ENV_KEYS.has(cleanK.toUpperCase())) continue;
        customEnv[cleanK] = String(ev ?? '');
      }
    }

    env = {
      ...process.env,
      OPENAI_API_KEY: String(apiKey || ''),
      DEEPSEEK_API_KEY: String(apiKey || ''),
      ...(normBase ? { OPENAI_BASE_URL: normBase } : {}),
      IDE_AGENT_ID: pid,
      IDE_AGENT_MODEL: String(model || ''),
      IDE_AGENT_PROTOCOL: String(apiProtocol || 'openai_chat'),
      IDE_AGENT_REASONING_EFFORT: String(reasoningEffort || 'medium'),
      IDE_AGENT_CONTEXT_WINDOW: String(budget.contextWindow),
      IDE_EXECUTION_POLICY: String(executionPolicy || 'auto'),
      IDE_APPROVAL_POLICY: sandboxMode === 'read-only' ? 'read-only' : executionPolicy === 'turbo' ? 'never' : String(executionPolicy || 'auto'),
      IDE_WORKSPACE_MODE: String(workspaceMode || 'open'),
      IDE_AGENT_SANDBOX_MODE: String(sandboxMode || 'open'),
      ...(rootSessionId ? { IDE_ROOT_SESSION_ID: String(rootSessionId) } : {}),
      IDE_SHARED_GOAL: String(sharedContext?.goal || '').slice(0, 800),
      ...(pid === 'zcode'
        ? {
            ZAI_API_KEY: String(apiKey || ''),
            BIGMODEL_API_KEY: String(apiKey || ''),
            ZCODE_API_KEY: String(apiKey || ''),
            ZCODE_MODEL: String(model || ''),
            ...(cliToolsDir ? { ZCODE_DATA_BASE_DIR: path.join(cliToolsDir, 'zcode', '.zcode-data') } : {})
          }
        : {
            DEEPSEEK_BASE_URL: normBase,
            OPENAI_MODEL: String(model || ''),
            DSH_API_KEY: String(apiKey || ''),
            DSH_BASE_URL: normBase,
            DSH_MODEL: String(model || '')
          }),
      ...customEnv,
      ...nativeProvider.env
    };
    if (isolateCredentials) {
      for (const key of Object.keys(env)) {
        if (
          SENSITIVE_CHILD_ENV_KEY_RE.test(key) ||
          THIRD_PARTY_PROVIDER_ENV_KEY_RE.test(key) ||
          key.toUpperCase() === 'NODE_OPTIONS'
        ) {
          delete env[key];
        }
      }
    }
  } catch (setupErr) {
    releaseSlotOnce();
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
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (spawnErr) {
      releaseSlotOnce();
      reject(spawnErr);
      return;
    }
    if (child.stdin) {
      try {
        if (shouldWriteStdin) {
          const stdinPayload =
            cliConfig?.stdinFormat === 'antigravity-stream-json'
              ? `${JSON.stringify({ event: 'user', message: { content: safePrompt } })}\n`
              : safePrompt;
          child.stdin.end(stdinPayload, 'utf8');
        } else {
          child.stdin.end();
        }
      } catch {}
    }

    let stdoutBuf = '';
    let stderrText = '';
    let streamedText = '';
    let finalText = '';
    let lastErrorMessage = '';
    let antigravityResultStatus = '';
    let antigravityResultSeen = false;
    let antigravityPlanModeRejected = false;
    let rawLinesCount = 0;
    let nativeTerminalSeen=false;
    let nativeTerminalTimer = null;
    let lastDshTurnReason = null;
    const dshToolNames = new Map();
    const touchedFiles = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedInputTokens=0;let cacheWriteTokens=0;let reasoningTokens=0;let hasReportedUsage=false;
    const currentUsage=(partial=false)=>({promptTokens:hasReportedUsage?promptTokens:null,completionTokens:hasReportedUsage?completionTokens:null,cachedInputTokens:hasReportedUsage?cachedInputTokens:null,cacheWriteTokens:hasReportedUsage?cacheWriteTokens:null,reasoningTokens:hasReportedUsage?reasoningTokens:null,costUsd:null,costSource:'unknown',...(partial?{partial:true}:{})});
    let settled = false;
    let abortRequested=false;

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const clearNativeTerminalTimer = () => {
      if (!nativeTerminalTimer) return;
      clearTimeout(nativeTerminalTimer);
      nativeTerminalTimer = null;
    };

    const settleFromNativeTerminal = () => {
      if (settled || pid !== 'dsh' || !nativeTerminalSeen) return;
      settled = true;
      clearNativeTerminalTimer();
      cleanupSignal();
      const content = (finalText || streamedText).trim();
      if (abortRequested) {
        setTimeout(releaseSlotOnce, 300).unref?.();
        const error = new DOMException('Aborted', 'AbortError');
        error.usage = currentUsage(true);
        error.partialContent = content;
        error.terminationReason = 'cancelled';
        reject(error);
        return;
      }
      if (lastErrorMessage || !content) {
        setTimeout(releaseSlotOnce, 300).unref?.();
        const error = new Error(lastErrorMessage || stderrText.trim().slice(0, 400) || 'dsh CLI 未返回有效结果');
        error.code = 'CLI_NO_OUTPUT';
        error.terminationReason = 'empty_output';
        error.partialContent = content;
        error.touchedFiles = touchedFiles;
        error.usage = currentUsage(true);
        reject(error);
        return;
      }

      // DSH's final event is the task's completion signal. Some CLI versions
      // keep the wrapper process alive after emitting it, so do not leave the
      // IDE task pending indefinitely while waiting for a close event.
      if (child.exitCode == null && child.signalCode == null) killProcessTree(child);
      setTimeout(releaseSlotOnce, 300).unref?.();
      resolve({
        content,
        touchedFiles,
        usage: currentUsage(),
        exitCode: child.exitCode ?? null,
        rawLinesCount,
        terminalEvent: true
      });
    };

    const onAbort = () => {
      abortRequested=true;
      killProcessTree(child);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      rawLinesCount += 1;
      let evt = null;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          evt = JSON.parse(trimmed);
        } catch {
          evt = null;
        }
      }
      if (!evt || typeof evt !== 'object') {
        if (pid === 'antigravity') return;
        const chunk = `${trimmed}\n`;
        streamedText += chunk;
        onDelta?.(chunk);
        return;
      }

      let kind = evt.type || evt.event || '';
      if (kind === 'stream_event' && evt.event && typeof evt.event === 'object') {
        evt = evt.event;
        kind = evt.type || evt.event || '';
      }
      if (pid === 'dsh') {
        if(kind==='status'&&evt.phase==='step_start'){
          const stepNum=Number(evt.step)||1;
          onProgress?.(Math.min(88,20+Math.min(68,stepNum*2)),`DSH 正在执行第 ${stepNum} 步...`);
          return;
        }
        if(kind==='status'&&evt.phase==='step_end'&&evt.usage){
          hasReportedUsage=true;const u=evt.usage;const read=Number(u.cacheReadTokens)||0;const write=Number(u.cacheWriteTokens)||0;
          promptTokens+=(Number(u.inputTokens)||0)+read+write;completionTokens+=Number(u.outputTokens)||0;
          cachedInputTokens+=read;cacheWriteTokens+=write;reasoningTokens+=Number(u.reasoningTokens)||0;return;
        }
        if(kind==='status'&&evt.phase==='turn_end'){
          if(evt.reason){
            lastDshTurnReason=evt.reason;
            const formatted=formatDshReasonError(evt.reason);
            if(formatted)lastErrorMessage=formatted;
          }
          return;
        }
        if(kind==='text'&&typeof evt.text==='string'){streamedText+=evt.text;onDelta?.(evt.text);return;}
        if(kind==='final'){
          nativeTerminalSeen=true;
          finalText=String(evt.text||'');
          const effectiveReason=(evt.reason?.error||evt.reason?.failure||evt.reason?.message)?evt.reason:(evt.reason||lastDshTurnReason);
          const formatted=formatDshReasonError(effectiveReason);
          if(formatted)lastErrorMessage=formatted;
          if (!nativeTerminalTimer) {
            nativeTerminalTimer = setTimeout(settleFromNativeTerminal, 2000);
            nativeTerminalTimer.unref?.();
          }
          return;
        }
        if(kind==='tool_call'){
          const toolName=evt.tool||'dsh.tool';
          if(evt.callId&&evt.tool)dshToolNames.set(evt.callId,evt.tool);
          onTool?.({tool:toolName,status:'running',args:evt.input});
          return;
        }
        if(kind==='tool_result'){
          const resolvedTool=(evt.callId&&dshToolNames.get(evt.callId))||evt.tool||'dsh.tool';
          const resultSummary=String(evt.result||evt.error?.message||'').slice(0,300);
          onTool?.({tool:resolvedTool,status:evt.status==='error'?'error':'done',summary:resultSummary});
          return;
        }
      }
      if(pid==='zcode'&&kind==='result'){nativeTerminalSeen=true;if(evt.is_error||evt.subtype==='error'||evt.status==='error')lastErrorMessage=evt.error?.message||evt.error||'ZCode报告执行失败';}
      if (pid === 'antigravity') {
        const eventName = String(evt.event || evt.type || '');
        if (eventName === 'init') {
          const permissionMode = String(evt.init?.permission_mode || '').toLowerCase();
          if (permissionMode === 'always-proceed' || permissionMode.includes('bypass')) {
            antigravityPlanModeRejected = true;
            lastErrorMessage = 'Antigravity CLI 当前为自动批准工具的权限模式；已终止只读规划阶段。';
            killProcessTree(child);
          }
          onProgress?.(25, 'Google Antigravity CLI 已启动（plan 模式）');
          return;
        }
        if (eventName === 'step_update') {
          const step = evt.step_update || {};
          const stepType = String(step.step_type || '').toLowerCase();
          if (stepType === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
            streamedText += step.text_delta;
            onDelta?.(step.text_delta);
          } else if (stepType === 'tool') {
            const toolName = String(step.tool_name || step.tool_info?.name || 'antigravity.tool');
            const rawState = String(step.state || '').toLowerCase();
            if (/(?:write|edit|create|delete|remove|command|shell|terminal|execute|run|install|patch|move|rename)/i.test(toolName)) {
              antigravityPlanModeRejected = true;
              lastErrorMessage = `Antigravity 只读规划阶段请求了非只读工具 (${toolName})；已停止本阶段。`;
              onTool?.({ tool: toolName, status: 'error', summary: lastErrorMessage });
              killProcessTree(child);
              return;
            }
            onTool?.({
              tool: toolName,
              status: rawState === 'done' ? 'done' : rawState === 'error' ? 'error' : 'running',
              summary: step.tool_info?.error?.message || toolName
            });
          }
          if (step.usage) {
            hasReportedUsage=true;
            promptTokens = Math.max(promptTokens, Number(step.usage.input_tokens) || 0);
            completionTokens = Math.max(completionTokens, Number(step.usage.output_tokens) || 0);
          }
          onProgress?.(55, 'Google Antigravity CLI 正在整理规划结果');
          return;
        }
        if (eventName === 'result') {
          const result = evt.result || {};
          antigravityResultSeen = true;
          antigravityResultStatus = String(result.status || '').toUpperCase();
          finalText = typeof result.response === 'string' ? result.response : '';
          const usage = result.usage || {};
          if(result.usage)hasReportedUsage=true;
          promptTokens = Number(usage.input_tokens) || promptTokens;
          completionTokens = Number(usage.output_tokens) || completionTokens;
          if (antigravityResultStatus !== 'SUCCESS') {
            lastErrorMessage = String(result.error || result.message || `Antigravity CLI 规划未成功 (${antigravityResultStatus || 'unknown status'})`);
          }
          if (finalText && !streamedText) {
            streamedText = finalText;
            onDelta?.(finalText);
          }
          return;
        }
        if (eventName === 'error') {
          lastErrorMessage = evt.error?.message || evt.message || 'Antigravity CLI 返回错误';
          return;
        }
        return;
      }
      if (evt.usage) {
        hasReportedUsage=true;
        promptTokens += evt.usage.prompt_tokens || evt.usage.input_tokens || evt.usage.inputTokens || 0;
        completionTokens += evt.usage.completion_tokens || evt.usage.output_tokens || evt.usage.outputTokens || 0;
      }
      if (kind === 'turn.failed' || kind === 'error') {
        lastErrorMessage = evt.error?.message || evt.message || evt.payload?.message || `${pid} CLI 返回错误`;
        return;
      }
      if (kind === 'turn.started' || kind === 'session.updated' || kind === 'session.titleUpdated') {
        onProgress?.(35, evt.message || evt.payload?.title || `${pid.toUpperCase()} CLI 执行中...`);
        return;
      }
      if (kind === 'progress' || typeof evt.pct === 'number') {
        onProgress?.(Number(evt.pct) || 50, evt.message || evt.stage || `${pid.toUpperCase()} CLI 执行中...`);
        return;
      }
      if (kind === 'model.reasoning' || kind === 'reasoning' || kind === 'thinking') {
        const rText =
          (typeof evt.delta === 'string' ? evt.delta : evt.delta?.text) ||
          evt.payload?.delta ||
          evt.payload?.text ||
          evt.text ||
          '';
        if (typeof rText === 'string' && rText) onReasoning?.(rText);
        return;
      }
      if (kind === 'model.streaming') {
        const sDelta =
          (typeof evt.delta === 'string' ? evt.delta : evt.delta?.text) ||
          evt.payload?.delta ||
          evt.payload?.text ||
          evt.text ||
          '';
        if (typeof sDelta === 'string' && sDelta) {
          streamedText += sDelta;
          onDelta?.(sDelta);
        }
        return;
      }
      if (kind === 'tool' || evt.tool) {
        onTool?.({
          tool: evt.tool || `${pid}.cli_tool`,
          status: evt.status || 'done',
          summary: evt.summary || ''
        });
        return;
      }
      if (Array.isArray(evt.touchedFiles)) {
        for (const f of evt.touchedFiles) {
          if (f?.path) touchedFiles.push({ pluginId: pid, ...f });
        }
      }
      if (evt.message?.usage) {
        hasReportedUsage = true;
        promptTokens = Math.max(promptTokens, evt.message.usage.input_tokens || 0);
        completionTokens = Math.max(completionTokens, evt.message.usage.output_tokens || 0);
      }
      if (
        kind === 'content_block_start' ||
        kind === 'content_block_stop' ||
        kind === 'message_start' ||
        kind === 'message_delta' ||
        kind === 'message_stop' ||
        kind === 'user'
      ) {
        if (evt.content_block && typeof evt.content_block === 'object') {
          if (evt.content_block.type === 'tool_use') {
            onTool?.({
              tool: evt.content_block.name || `${pid}.cli_tool`,
              status: 'running',
              summary: evt.content_block.name || 'tool'
            });
          } else if (
            (evt.content_block.type === 'thinking' || evt.content_block.type === 'reasoning') &&
            typeof (evt.content_block.thinking || evt.content_block.text) === 'string'
          ) {
            onReasoning?.(evt.content_block.thinking || evt.content_block.text);
          }
        }
        return;
      }
      if (kind === 'content_block_delta') {
        const dType = String(evt.delta?.type || '');
        if (
          dType === 'thinking_delta' ||
          typeof evt.delta?.thinking === 'string' ||
          typeof evt.delta?.reasoning_content === 'string'
        ) {
          const thinkChunk = evt.delta?.thinking || evt.delta?.reasoning_content || evt.delta?.text || '';
          if (typeof thinkChunk === 'string' && thinkChunk) onReasoning?.(thinkChunk);
          return;
        }
        if (dType === 'input_json_delta' || typeof evt.delta?.partial_json === 'string') {
          return;
        }
        if (typeof evt.delta?.text === 'string' && evt.delta.text) {
          streamedText += evt.delta.text;
          onDelta?.(evt.delta.text);
        }
        return;
      }
      if (kind === 'assistant' && Array.isArray(evt.message?.content)) {
        for (const blk of evt.message.content) {
          if (blk?.type === 'tool_use') {
            onTool?.({
              tool: blk.name || `${pid}.cli_tool`,
              status: 'done',
              summary: `${blk.name || 'tool'}(${JSON.stringify(blk.input || {}).slice(0, 80)})`
            });
          } else if (blk?.type === 'thinking' || blk?.type === 'reasoning') {
            const thinkChunk = blk.thinking || blk.text || '';
            if (typeof thinkChunk === 'string' && thinkChunk) onReasoning?.(thinkChunk);
          } else if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text) {
            streamedText += blk.text;
            onDelta?.(blk.text);
          }
        }
        return;
      }
      if (kind === 'result' && typeof evt.result === 'string' && evt.result) {
        finalText = evt.result;
        if (!streamedText) {
          streamedText += evt.result;
          onDelta?.(evt.result);
        }
        return;
      }
      const delta = (typeof evt.delta === 'string' ? evt.delta : evt.delta?.text) || evt.payload?.text || evt.item?.delta || '';
      if (typeof delta === 'string' && delta) {
        streamedText += delta;
        onDelta?.(delta);
        return;
      }
      const msgText = evt.content || evt.text || evt.item?.text || '';
      if (typeof msgText === 'string' && msgText) {
        finalText = msgText;
        if (!streamedText) {
          streamedText += msgText;
          onDelta?.(msgText);
        }
      }
    };

    child.stdout?.on('data', (chunk) => {
      onActivity?.();
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const ln of lines) handleLine(ln);
    });

    child.stderr?.on('data', (chunk) => {
      onActivity?.();
      stderrText += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      releaseSlotOnce();
      if (settled) return;
      settled = true;
      clearNativeTerminalTimer();
      cleanupSignal();
      reject(err);
    });

    child.on('close', (code) => {
      releaseSlotOnce();
      if (settled) return;
      settled = true;
      clearNativeTerminalTimer();
      cleanupSignal();
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const content = (finalText || streamedText).trim();
      if(abortRequested){const error=new DOMException('Aborted','AbortError');error.usage=currentUsage(true);error.partialContent=content;error.terminationReason='cancelled';reject(error);return;}
      if (pid === 'antigravity' && antigravityPlanModeRejected) {
        reject(new Error(lastErrorMessage || 'Antigravity CLI 权限配置不适合只读规划'));
        return;
      }
      if (pid === 'antigravity' && (!antigravityResultSeen || antigravityResultStatus !== 'SUCCESS')) {
        reject(new Error(lastErrorMessage || stderrText.trim().slice(0, 400) || 'Antigravity CLI 未报告成功的规划结果'));
        return;
      }
      if (code !== 0 || !content || lastErrorMessage || (['dsh','zcode'].includes(pid)&&!nativeTerminalSeen)) {
        const error = new Error(lastErrorMessage || stderrText.trim().slice(0, 400) || `${pid} CLI ${code !== 0 ? `进程异常退出 (exit ${code})` : '未返回有效结果'}`);
        error.code = code !== 0 ? 'CLI_EXIT' : 'CLI_NO_OUTPUT';
        error.exitCode = code;
        error.terminationReason = code !== 0 ? 'nonzero_exit' : 'empty_output';
        error.partialContent = content;
        error.touchedFiles = touchedFiles;
        error.usage = currentUsage(true);
        reject(error);
        return;
      }
      if (!content && lastErrorMessage) {
        reject(new Error(lastErrorMessage));
        return;
      }
      resolve({
        content: content || `(${pid} CLI 已完成执行)`,
        touchedFiles,
        usage: currentUsage(),
        exitCode: code,
        rawLinesCount
      });
    });
  });
}
