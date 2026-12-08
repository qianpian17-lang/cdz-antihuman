import { isValidPluginId } from '../config.js';
import { CAPABILITIES } from '../../../shared-protocol/protocol.js';

export const BUILTIN_PLUGIN_IDS = new Set(['codex', 'dsh', 'zcode', 'auto']);

const VALID_FALLBACK_MODES = new Set(['coding', 'readonly', 'review']);
const VALID_PROMPT_MODES = new Set(['template', 'stdin', 'flag', 'arg']);

function sanitizeEnvName(raw) {
  const clean = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  return clean.slice(0, 64);
}

function defaultCapsForFallbackMode(mode) {
  if (mode === 'readonly') {
    return ['session.read', 'task.exec', 'workspace.read', 'network.llm'];
  }
  if (mode === 'review') {
    return ['session.read', 'task.exec', 'workspace.read', 'shell.run', 'network.llm'];
  }
  return ['session.read', 'task.exec', 'workspace.read', 'workspace.write', 'shell.run', 'network.llm'];
}

export function sanitizeCustomPluginSpec(rawSpec = {}, { existingManifest = null } = {}) {
  const src = rawSpec && typeof rawSpec === 'object' ? rawSpec : {};
  const id = String(existingManifest?.id || src.id || '')
    .trim()
    .toLowerCase();

  if (!isValidPluginId(id)) {
    throw new Error('插件 ID 须为 2-32 位小写字母、数字、- 或 _（以字母或数字开头）');
  }
  if (!existingManifest && BUILTIN_PLUGIN_IDS.has(id)) {
    throw new Error(`插件 ID [${id}] 为系统内置保留名称，请换一个自定义 ID`);
  }

  const prevCli = existingManifest?.cliConfig || {};
  const rawCli = src.cliConfig && typeof src.cliConfig === 'object' ? src.cliConfig : src;

  const fallbackModeRaw = String(
    rawCli.fallbackMode ?? src.fallbackMode ?? prevCli.fallbackMode ?? existingManifest?.fallbackMode ?? 'coding'
  )
    .trim()
    .toLowerCase();
  const fallbackMode = VALID_FALLBACK_MODES.has(fallbackModeRaw) ? fallbackModeRaw : 'coding';

  const rawMode = String(rawCli.mode ?? src.mode ?? prevCli.mode ?? 'cli').trim().toLowerCase();
  const mode = rawMode === 'api_only' ? 'api_only' : 'cli';

  const rawNpmPackage = String(rawCli.npmPackage ?? src.npmPackage ?? prevCli.npmPackage ?? '').trim();
  if (
    rawNpmPackage &&
    (rawNpmPackage.includes('..') ||
      /\s/.test(rawNpmPackage) ||
      !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(rawNpmPackage))
  ) {
    throw new Error(`非法的 npm 包名: ${rawNpmPackage}`);
  }
  const npmPackage = rawNpmPackage;

  const commandRaw = String(rawCli.command ?? prevCli.command ?? (mode === 'api_only' ? 'api-engine' : id)).trim();
  const command = mode === 'api_only' ? commandRaw || 'api-engine' : commandRaw;
  if (!command) {
    throw new Error('CLI 启动命令不能为空（例如 claude、gemini、qwen 或可执行文件绝对路径）');
  }

  const argsTemplate = String(rawCli.argsTemplate ?? prevCli.argsTemplate ?? '').trim();
  const promptFlag = String(rawCli.promptFlag ?? prevCli.promptFlag ?? '').trim();
  const rawPromptMode = String(
    rawCli.promptMode ?? prevCli.promptMode ?? (argsTemplate.includes('{{prompt}}') ? 'template' : 'stdin')
  )
    .trim()
    .toLowerCase();
  const promptMode = VALID_PROMPT_MODES.has(rawPromptMode) ? rawPromptMode : 'stdin';

  const rawVerArgs = rawCli.versionArgs ?? prevCli.versionArgs;
  const versionArgs = Array.isArray(rawVerArgs)
    ? rawVerArgs.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 8)
    : ['--version'];

  const envMap = {};
  const rawEnvMap = rawCli.envMap ?? prevCli.envMap;
  if (rawEnvMap && typeof rawEnvMap === 'object') {
    for (const [k, v] of Object.entries(rawEnvMap).slice(0, 20)) {
      const ck = sanitizeEnvName(k);
      if (!ck) continue;
      envMap[ck] = String(v ?? '');
    }
  }

  const name = String(src.name ?? existingManifest?.name ?? `${id.toUpperCase()} CLI`).trim().slice(0, 64) || id;
  const shortName =
    String(src.shortName ?? existingManifest?.shortName ?? name.replace(/\s+cli$/i, ''))
      .trim()
      .slice(0, 16) || id;
  const badge =
    String(
      src.badge ??
        existingManifest?.badge ??
        (mode === 'api_only' ? `${shortName} · API 代理` : `${shortName} · 自定义 CLI`)
    )
      .trim()
      .slice(0, 32);
  const modeLabel =
    fallbackMode === 'readonly' ? '只读分析' : fallbackMode === 'review' ? '审查验收' : '完整编码';
  const description =
    String(
      src.description ??
        existingManifest?.description ??
        (mode === 'api_only'
          ? `纯 API Agent（${shortName}）：直接通过配置的 API 协议与内置${modeLabel}工具引擎运行，无需安装本地 CLI。`
          : `自定义 CLI Agent（优先调用本机 ${command}；未检测到 CLI 时自动回退内置 ${modeLabel} 工具引擎）。`)
    )
      .trim()
      .slice(0, 400);

  const rawCaps = Array.isArray(src.capabilities)
    ? src.capabilities.filter((c) => CAPABILITIES.includes(c))
    : Array.isArray(existingManifest?.capabilities)
      ? existingManifest.capabilities.filter((c) => CAPABILITIES.includes(c))
      : defaultCapsForFallbackMode(fallbackMode);

  const capabilities = [...new Set([...rawCaps, 'session.read', 'task.exec', 'workspace.read', 'network.llm'])];

  return {
    id,
    name,
    shortName,
    version: existingManifest?.version || '1.0.0',
    minHostVersion: '1.0.0',
    adapterType: 'custom-cli-agent',
    costTier: src.costTier || existingManifest?.costTier || 'balanced',
    isCustom: true,
    badge,
    entry: 'index.js',
    description,
    capabilities,
    cliConfig: {
      mode,
      command,
      npmPackage,
      argsTemplate,
      versionArgs: versionArgs.length > 0 ? versionArgs : ['--version'],
      promptMode,
      promptFlag,
      apiKeyEnv: sanitizeEnvName(rawCli.apiKeyEnv ?? prevCli.apiKeyEnv ?? 'OPENAI_API_KEY'),
      baseUrlEnv: sanitizeEnvName(rawCli.baseUrlEnv ?? prevCli.baseUrlEnv ?? 'OPENAI_BASE_URL'),
      modelEnv: sanitizeEnvName(rawCli.modelEnv ?? prevCli.modelEnv ?? 'OPENAI_MODEL'),
      envMap,
      fallbackMode
    }
  };
}

export function buildCustomCliPluginSource(manifest) {
  const embedded = JSON.stringify({
    id: manifest.id,
    name: manifest.name,
    shortName: manifest.shortName || manifest.name,
    cliConfig: manifest.cliConfig
  });

  return `// Auto-generated custom CLI Agent plugin (${manifest.id})
const PLUGIN_SPEC = ${embedded};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function streamTextChunks(text, onDelta, signal, chunkSize = 20, delayMs = 8) {
  const s = String(text || '');
  for (let i = 0; i < s.length; i += chunkSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    onDelta?.(s.slice(i, i + chunkSize));
    if (delayMs > 0) await sleep(delayMs, signal);
  }
}

function isLocalEndpointUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '');
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      /^127\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$/.test(host)
    );
  } catch {
    return false;
  }
}

function buildFallbackTools(mode) {
  const listFilesTool = {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List directory tree in the IDE workspace',
      parameters: { type: 'object', properties: {} }
    }
  };
  const searchCodeTool = {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search text or symbol occurrences across the workspace',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, maxResults: { type: 'number' } },
        required: ['query']
      }
    }
  };
  const readFileTool = {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file from the IDE workspace',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  };
  const changesTool = {
    type: 'function',
    function: {
      name: 'get_workspace_changes',
      description: 'List modified files and unified diffs tracked in this session',
      parameters: { type: 'object', properties: {} }
    }
  };
  const patchTool = {
    type: 'function',
    function: {
      name: 'patch_file',
      description: 'Replace an exact text snippet inside an existing workspace file',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
          replaceAll: { type: 'boolean' }
        },
        required: ['path', 'oldText', 'newText']
      }
    }
  };
  const writeTool = {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new file or overwrite an entire file in the IDE workspace',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content']
      }
    }
  };
  const diffTool = {
    type: 'function',
    function: {
      name: 'get_diff',
      description: 'Inspect unified diff for a specific file path',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
    }
  };
  const runCmdTool = {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command or test script in the workspace',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
    }
  };

  if (mode === 'readonly') {
    return [listFilesTool, searchCodeTool, readFileTool, changesTool];
  }
  if (mode === 'review') {
    return [changesTool, listFilesTool, searchCodeTool, readFileTool, runCmdTool];
  }
  return [listFilesTool, searchCodeTool, readFileTool, patchTool, writeTool, diffTool, runCmdTool];
}

export function createPlugin(ctx) {
  const lastHandoffs = new Map();
  let connected = false;

  async function executeToolCall(name, args = {}, sessionId, touchedFiles, onTool) {
    onTool?.({ tool: name, status: 'running', args });
    if (name === 'list_files') {
      const tree = ctx.workspace.listTree(sessionId);
      onTool?.({ tool: name, status: 'done', summary: \`扫描工作区 \${tree.rootDir}\` });
      return JSON.stringify(tree);
    }
    if (name === 'search_code') {
      const res = ctx.workspace.searchText?.(args.query, { maxResults: args.maxResults || 35 }, sessionId) || { matches: [] };
      onTool?.({ tool: name, status: 'done', summary: \`检索命中 \${res.totalMatches || 0} 处 (\${args.query})\` });
      return JSON.stringify(res);
    }
    if (name === 'read_file') {
      const file = ctx.workspace.readFile(args.path, sessionId);
      onTool?.({ tool: name, status: 'done', summary: \`读取 \${file.path} (\${file.size} B)\` });
      return file.content;
    }
    if (name === 'get_workspace_changes') {
      const changes = ctx.workspace.listChangedFiles?.(sessionId) || [];
      onTool?.({ tool: name, status: 'done', summary: \`共 \${changes.length} 个变更文件\` });
      return JSON.stringify(changes);
    }
    if (name === 'patch_file') {
      const res = await ctx.workspace.patchFile(args.path, args.oldText, args.newText, sessionId, {
        replaceAll: Boolean(args.replaceAll)
      });
      touchedFiles.push({ path: res.path, action: 'modified', pluginId: PLUGIN_SPEC.id, summary: \`\${PLUGIN_SPEC.shortName} 补丁修改\` });
      onTool?.({ tool: name, status: 'done', summary: \`补丁更新 \${res.path} (+\${res.diff?.added || 0}/-\${res.diff?.removed || 0})\` });
      return JSON.stringify(res);
    }
    if (name === 'write_file') {
      const res = await ctx.workspace.writeFile(args.path, args.content, sessionId);
      touchedFiles.push({ path: res.path, action: res.action, pluginId: PLUGIN_SPEC.id, summary: \`\${PLUGIN_SPEC.shortName} 写入文件\` });
      onTool?.({ tool: name, status: 'done', summary: \`写入 \${res.path} (\${res.bytes} B)\` });
      return JSON.stringify(res);
    }
    if (name === 'get_diff') {
      const diff = ctx.workspace.getDiff(args.path, sessionId);
      onTool?.({ tool: name, status: 'done', summary: \`Diff \${diff.relPath} (+\${diff.added}/-\${diff.removed})\` });
      return JSON.stringify(diff);
    }
    if (name === 'run_command') {
      const out = await ctx.shell.run(args.command, sessionId);
      onTool?.({ tool: name, status: 'done', summary: \`命令退出码 \${out.exitCode}\` });
      return JSON.stringify(out);
    }
    return JSON.stringify({ error: \`Unknown tool: \${name}\` });
  }

  return {
    id: PLUGIN_SPEC.id,
    async init() {
      connected = true;
    },
    async connect() {
      connected = true;
    },
    async disconnect() {
      connected = false;
    },
    async onHandoffReceive(pack) {
      lastHandoffs.set(pack?.sessionId || '_default', pack);
    },
    async probeCapability(capability) {
      if (capability === 'workspace.write') {
        return ctx.workspace.writeFile(\`src/.\${PLUGIN_SPEC.id}_probe.txt\`, \`\${PLUGIN_SPEC.id} probe \${Date.now()}\\n\`);
      }
      if (capability === 'shell.run') {
        return ctx.shell.run('node -v');
      }
      if (capability === 'session.read') {
        return ctx.session.getSharedContext?.(null);
      }
      return ctx.workspace.listTree();
    },
    async runTask({ sessionId, prompt, model, agentConfig, sharedContext, handoffPack, signal, onDelta, onTool, onProgress }) {
      if (!connected) throw new Error(\`\${PLUGIN_SPEC.name} adapter disconnected\`);
      const cfg = ctx.getLlmConfig?.() || {};
      const activeHandoff = handoffPack || lastHandoffs.get(sessionId || '_default') || null;
      const goal = activeHandoff?.goal || sharedContext?.goal || '未指定目标';
      const activeModel = model || agentConfig?.model || cfg.model || '';
      const activeBaseUrl = agentConfig?.baseUrl || agentConfig?.thirdPartyBaseUrl || cfg.baseUrl || '';
      const activeApiKey = agentConfig?.apiKey || agentConfig?.thirdPartyApiKey || cfg.apiKey || '';
      const apiProtocol = agentConfig?.apiProtocol || 'openai_chat';
      const effort = agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium';
      const spec = agentConfig?.activeModelSpec || null;
      const contextWindow = spec?.effectiveContextWindow || spec?.contextWindow || null;
      const maxOutputTokens = spec?.maxOutputTokens || null;
      const customCliPath = agentConfig?.cliPath || PLUGIN_SPEC.cliConfig?.command || '';
      const customCliArgs = agentConfig?.cliArgs || '';
      const fallbackMode = PLUGIN_SPEC.cliConfig?.fallbackMode || 'coding';

      ctx.session.getSharedContext(sessionId);
      const isApiOnly = PLUGIN_SPEC.cliConfig?.mode === 'api_only' || customCliPath === 'api-engine';

      // Track A: Local CLI first (skipped for API-only agents)
      if (!isApiOnly && ctx.agentCli?.detect && ctx.agentCli?.run) {
        onProgress?.(12, \`正在探测本机 \${PLUGIN_SPEC.shortName} CLI...\`);
        const cliInfo = await ctx.agentCli.detect(customCliPath);
        if (cliInfo.available) {
          onProgress?.(35, \`已调用本机 \${PLUGIN_SPEC.shortName} CLI (\${cliInfo.version || cliInfo.command})\`);
          onTool?.({
            tool: \`\${PLUGIN_SPEC.id}.cli\`,
            status: 'running',
            summary: \`启动本机 CLI: \${cliInfo.resolvedPath}\`
          });
          const wsMode = ctx.workspace.getMode?.(sessionId) || 'open';
          const cliRes = await ctx.agentCli.run({
            command: cliInfo.resolvedPath,
            cliConfig: PLUGIN_SPEC.cliConfig,
            cliArgs: customCliArgs,
            workspaceDir: ctx.workspace.getRootDir(),
            prompt: \`[IDE 协同目标] \${goal}\\n\\n[用户任务]\\n\${prompt}\`,
            model: activeModel,
            baseUrl: activeBaseUrl,
            apiKey: activeApiKey,
            apiProtocol,
            reasoningEffort: effort,
            contextWindow,
            maxOutputTokens,
            sandboxMode: wsMode === 'sandbox' ? 'read-only' : 'workspace-write',
            sharedContext,
            signal,
            onDelta,
            onTool,
            onProgress
          });
          onTool?.({
            tool: \`\${PLUGIN_SPEC.id}.cli\`,
            status: 'done',
            summary: \`\${PLUGIN_SPEC.shortName} CLI 完成 (\${cliRes.touchedFiles?.length || 0} 文件变更)\`
          });
          onProgress?.(100, \`\${PLUGIN_SPEC.shortName} CLI 执行完成\`);
          return {
            adapterProtocol: \`custom-cli-\${PLUGIN_SPEC.id}\`,
            content: cliRes.content,
            touchedFiles: cliRes.touchedFiles || [],
            decisions: [\`通过本机 \${PLUGIN_SPEC.shortName} CLI 完成执行 (\${cliInfo.version || cliInfo.command})\`],
            usage: cliRes.usage
          };
        }
      } else if (isApiOnly) {
        onProgress?.(20, \`正在连接 \${PLUGIN_SPEC.shortName} API 工具引擎...\`);
      }

      // Track B: Third-party API + Tool Engine fallback
      const hasUsableApi = Boolean(activeBaseUrl) && (Boolean(activeApiKey) || isLocalEndpointUrl(activeBaseUrl));
      const touchedFiles = [];
      if (hasUsableApi && activeModel && ctx.llmClient?.runToolLoop) {
        onProgress?.(25, \`未检测到本机 CLI，切换至 \${PLUGIN_SPEC.shortName} 内置工具引擎...\`);
        const systemPrompt =
          \`你是本多 Agent IDE 中接入的【\${PLUGIN_SPEC.name}】分支。\\n\` +
          \`- 当前共享目标：\${goal}\\n\` +
          \`- 工作模式：\${fallbackMode === 'readonly' ? '只读全仓分析' : fallbackMode === 'review' ? 'Diff 审查与测试验收' : '完整编码与补丁实现'}\\n\` +
          \`- 请通过工具读取工作区真实代码后再作答；使用简体中文回答。\`;
        const llmRes = await ctx.llmClient.runToolLoop({
          apiProtocol,
          baseUrl: activeBaseUrl,
          apiKey: activeApiKey,
          model: activeModel,
          reasoningEffort: effort,
          contextWindow,
          maxOutputTokens,
          systemPrompt,
          prompt,
          tools: buildFallbackTools(fallbackMode).map((t) => t.function),
          maxTurns: 8,
          signal,
          onDelta,
          executeTool: (name, args) => executeToolCall(name, args, sessionId, touchedFiles, onTool)
        });
        onProgress?.(100, \`\${PLUGIN_SPEC.shortName} 工具引擎完成\`);
        return {
          adapterProtocol: llmRes.adapterProtocol || \`\${PLUGIN_SPEC.id}-\${apiProtocol}-tools\`,
          content: llmRes.content,
          touchedFiles,
          decisions: [\`\${PLUGIN_SPEC.shortName} 工具引擎完成（调用 \${llmRes.toolCallCount || 0} 次工具）\`],
          usage: llmRes.usage
        };
      }

      // Unconfigured / offline guidance
      onProgress?.(40, \`等待配置 \${PLUGIN_SPEC.shortName} CLI 或第三方 API...\`);
      const guide =
        \`### 【\${PLUGIN_SPEC.name}】未检测到本机 CLI 且尚未配置可用模型 API\\n\\n\` +
        \`请任选以下一种方式启用 **\${PLUGIN_SPEC.shortName}**：\\n\` +
        \`1. **本机 CLI（推荐）**：安装并确保命令 \\\`\${customCliPath}\\\` 在系统 PATH 中，或在「子分支插件 -> CLI / API」中填写可执行文件路径；\\n\` +
        \`2. **API 兜底工具引擎**：在「配置模型 API」弹窗中填写 Base URL / API Key 并拉取模型，即可直接使用内置多轮工具引擎。\\n\`;
      await streamTextChunks(guide, onDelta, signal);
      onProgress?.(100, '完成状态说明');
      return {
        adapterProtocol: \`custom-cli-\${PLUGIN_SPEC.id}-unconfigured\`,
        content: guide,
        touchedFiles: [],
        decisions: [\`提示用户配置本机 \${customCliPath} CLI 或第三方 API\`],
        usage: { promptTokens: 45, completionTokens: 90, costUsd: 0 }
      };
    }
  };
}
`;
}
