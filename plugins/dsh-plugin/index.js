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

async function streamTextChunks(text, onDelta, signal, chunkSize = 18, delayMs = 12) {
  for (let i = 0; i < text.length; i += chunkSize) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    onDelta(text.slice(i, i + chunkSize));
    if (delayMs > 0) await sleep(delayMs, signal);
  }
}

function buildHandoffBrief(sharedContext, handoffPack) {
  const goal = handoffPack?.goal || sharedContext?.goal || '未指定目标';
  const milestones = handoffPack?.milestones || sharedContext?.milestones || [];
  const touched = handoffPack?.touchedFiles || sharedContext?.touchedFiles || [];
  const fromAgent = handoffPack?.fromAgent || '无';
  return {
    goal,
    fromAgent,
    milestonesText: milestones.map((m) => `- [${m.status}] ${m.title} (${m.ownerPlugin || 'ide'})`).join('\n') || '- 暂无',
    touchedText: touched.map((f) => `- ${f.path} (${f.action} by ${f.pluginId})`).join('\n') || '- 暂无'
  };
}

function buildProtocolEndpoint(baseUrl, pathWithVersion, pathNoVersion) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (/\/(v\d+(?:beta)?)$/i.test(clean)) {
    return `${clean}${pathNoVersion}`;
  }
  return `${clean}${pathWithVersion}`;
}

function isLocalEndpointUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(host);
  } catch {
    return false;
  }
}

function formatCapabilitySummary(apiProtocol, effort, spec) {
  const parts = [`协议: ${apiProtocol || 'openai_chat'}`, `思考强度: ${effort || 'medium'}`];
  if (spec?.contextWindow) {
    parts.push(`上下文: ${Math.round(spec.contextWindow / 1024)}K`);
  }
  if (Array.isArray(spec?.inputTypes) && spec.inputTypes.length > 0) {
    parts.push(`输入: ${spec.inputTypes.join('/')}`);
  }
  return parts.join(' · ');
}

export function createPlugin(ctx) {
  const lastHandoffs = new Map();
  let connected = false;

  const toolsSpec = [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files in the IDE workspace',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_code',
        description: 'Search text or symbol occurrences across the workspace',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            maxResults: { type: 'number' }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a text file from the IDE workspace',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'patch_file',
        description: 'Replace an exact text snippet inside an existing workspace file cleanly without rewriting the whole file',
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
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create a new file or overwrite an entire file in the IDE workspace',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' }
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_diff',
        description: 'Inspect unified line diff of a workspace file compared to baseline',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: 'Execute a safe test or build command inside workspace',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command']
        }
      }
    }
  ];

  const readOnlyToolNames = new Set(['list_files', 'search_code', 'read_file', 'get_diff']);

  async function executeToolCall(name, args = {}, sessionId, touchedFiles, onTool, { readOnly = false, signal = null } = {}) {
    if (readOnly && !readOnlyToolNames.has(name)) {
      return JSON.stringify({ error: '主 Agent 规划阶段（read-only）禁止写文件或执行命令，请仅输出规划方案交由子 Agent 执行。' });
    }
    onTool?.({ tool: name, status: 'running', args });
    if (name === 'list_files') {
      const tree = ctx.workspace.listTree(sessionId);
      onTool?.({ tool: name, status: 'done', summary: `扫描工作区 ${tree.rootDir}` });
      return JSON.stringify(tree);
    }
    if (name === 'search_code') {
      const res = ctx.workspace.searchText?.(args.query, { maxResults: args.maxResults || 35 }, sessionId) || { matches: [] };
      onTool?.({ tool: name, status: 'done', summary: `检索命中 ${res.totalMatches || 0} 处 (${args.query})` });
      return JSON.stringify(res);
    }
    if (name === 'read_file') {
      const file = ctx.workspace.readFile(args.path, sessionId);
      onTool?.({ tool: name, status: 'done', summary: `读取 ${file.path} (${file.size} B)` });
      return file.content;
    }
    if (name === 'patch_file') {
      const res = await ctx.workspace.patchFile(args.path, args.oldText, args.newText, sessionId, {
        replaceAll: Boolean(args.replaceAll)
      });
      touchedFiles.push({ path: res.path, action: 'modified', pluginId: 'dsh', summary: 'DSH 局部补丁修改' });
      onTool?.({ tool: name, status: 'done', summary: `补丁更新 ${res.path} (+${res.diff?.added || 0}/-${res.diff?.removed || 0})` });
      return JSON.stringify(res);
    }
    if (name === 'write_file') {
      const res = await ctx.workspace.writeFile(args.path, args.content, sessionId);
      touchedFiles.push({ path: res.path, action: res.action, pluginId: 'dsh', summary: 'DSH 编码写入' });
      onTool?.({ tool: name, status: 'done', summary: `写入 ${res.path} (${res.bytes} B)` });
      return JSON.stringify(res);
    }
    if (name === 'get_diff') {
      const diff = ctx.workspace.getDiff(args.path, sessionId);
      onTool?.({ tool: name, status: 'done', summary: `Diff ${diff.relPath} (+${diff.added}/-${diff.removed})` });
      return JSON.stringify(diff);
    }
    if (name === 'run_command') {
      const out = await ctx.shell.run(args.command, sessionId, { signal, timeoutMs:1200000 });
      onTool?.({ tool: name, status: 'done', summary: `命令退出码 ${out.exitCode}` });
      return JSON.stringify(out);
    }
    return JSON.stringify({ error: `Unknown tool: ${name}` });
  }

  async function runLiveDeepSeek({ taskId, sessionId, prompt, stageRole = null, images = [], model, authMode, agentConfig, sharedContext, handoffPack, signal, onDelta, onReasoning, onTool, onProgress, onActivity }) {
    const isMasterPlan = stageRole === 'master_plan';
    const isReadOnlyAnalysis = stageRole === 'read_only_analysis';
    const isClarifyInterview = stageRole === 'clarify_interview';
    const isReadOnlyStage = isMasterPlan || isReadOnlyAnalysis || isClarifyInterview;
    const activeToolsSpec = isReadOnlyStage
      ? toolsSpec.filter((t) => readOnlyToolNames.has(t.function?.name))
      : toolsSpec;
    const cfg = ctx.getLlmConfig();
    const activeModel = model || agentConfig?.model || cfg.model || 'deepseek-chat';
    const activeBaseUrl =
      authMode === 'third_party_api' && agentConfig?.baseUrl
        ? agentConfig.baseUrl
        : agentConfig?.baseUrl || cfg.baseUrl || 'https://api.deepseek.com';
    const activeApiKey = String(agentConfig?.apiKey || cfg.apiKey || '').trim();
    const wsMode = ctx.workspace.getMode?.(sessionId) || 'open';
    if ((wsMode === 'sandbox' || wsMode === 'local') && !isLocalEndpointUrl(activeBaseUrl)) {
      throw new Error(`${wsMode === 'sandbox' ? '沙箱模式' : '本地模式'}禁止连接外网模型地址: ${activeBaseUrl}`);
    }
    const brief = buildHandoffBrief(sharedContext, handoffPack || lastHandoffs.get(sessionId || '_default') || null);
    const touchedFiles = [];

    const apiProtocol = agentConfig?.apiProtocol || 'openai_chat';
    const effort = agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium';
    const spec = agentConfig?.activeModelSpec || null;

    if (agentConfig?.cliPath !== undefined || ctx.agentCli?.detect) {
      const cliInfo = ctx.agentCli?.detect ? await ctx.agentCli.detect(agentConfig?.cliPath || '') : { available: false };
      if (cliInfo.available && ctx.agentCli?.run) {
        try {
          onProgress?.(
            12,
            isClarifyInterview
              ? `正在启动本机 dsh 只读需求澄清 (${cliInfo.version || 'CLI'})...`
              : isReadOnlyStage
              ? `正在启动本机 dsh 只读架构规划 (${cliInfo.version || 'CLI'})...`
              : `正在注入第三方 API 并启动本机 dsh (${cliInfo.version || 'CLI'})...`
          );
          onTool?.({
            tool: 'dsh.cli',
            status: 'running',
            args: {
              command: cliInfo.resolvedPath || cliInfo.command,
              model: activeModel,
              apiProtocol,
              ...(isReadOnlyStage ? { sandboxMode: 'read-only', stageRole } : {})
            }
          });
          const tree = ctx.workspace.listTree(sessionId);
            const workspaceDir = ctx.workspace.getRootDir?.(sessionId) || tree.rootDir;
          const cliPrompt = isClarifyInterview
            ? `${prompt}\n\n[只读需求澄清阶段 · 严格限制]\n本阶段仅向用户提出澄清问题并等待用户回复；严禁输出架构方案、文件清单或代码，严禁创建/修改任何文件或运行命令。`
            : isReadOnlyAnalysis
            ? `${prompt}\n\n[只读项目理解阶段] 直接交付有文件依据的项目用途、技术栈、目录与关键文件职责、业务/数据流程、配置依赖、启动与测试说明、后续定位指南及未验证事项。仅可阅读文件；严禁修改文件、运行命令、委派 Agent 或安排下游编码。`
            : isMasterPlan
            ? `${prompt}\n\n[主 Agent 只读规划边界 · 严格限制]\n本阶段仅允许只读调研并输出架构设计、文件清单与子任务分工方案；严禁创建、修改任何文件或执行安装/构建命令。`
            : `${prompt}\n\n[执行收敛规则]\n按需求完成全部业务、README与自动测试；已有规划和接口无需再次展开长篇设计。优先成批创建有关联的文件，再运行构建和测试，根据失败做定点修复。构建与相关测试通过后简洁结束，交由平台下一阶段独立审查；没有新增改动时不重复相同验证，不追加需求之外的视觉装饰或额外演示。最终只报告已实现功能、变更文件及实际执行命令与结果。`;
          const cliRes = await ctx.agentCli.run({
              taskId,
            command: cliInfo.resolvedPath || cliInfo.command,
            cliArgs: agentConfig?.cliArgs || '',
            sessionId,
            workspaceDir,
            prompt: cliPrompt,
            model: activeModel,
            baseUrl: activeBaseUrl,
            apiKey: activeApiKey,
            apiProtocol,
            reasoningEffort: effort,
            contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
            maxOutputTokens: spec?.maxOutputTokens || null,
            ...(isReadOnlyStage ? { sandboxMode: 'read-only' } : {}),
            sharedContext,
            signal,
            onDelta,
            onReasoning,
            onTool,
            onProgress,
            onActivity
          });
          onTool?.({
            tool: 'dsh.cli',
            status: 'done',
            summary: isClarifyInterview
              ? 'dsh CLI 已完成需求澄清提问（等待用户回复）'
              : isReadOnlyAnalysis
              ? 'dsh CLI 已完成只读项目分析'
              : isMasterPlan
              ? 'dsh CLI 已完成只读规划（等待下游子 Agent 编码）'
              : `dsh CLI 已完成 (${cliRes.touchedFiles?.length || 0} 文件变更)`
          });
          return {
            adapterProtocol: 'dsh-cli-native',
            content: cliRes.content,
            touchedFiles: isReadOnlyStage ? [] : cliRes.touchedFiles || [],
            milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `${isClarifyInterview ? 'DSH CLI 需求澄清' : isReadOnlyAnalysis ? 'DSH CLI 项目分析' : isMasterPlan ? 'DSH CLI 规划' : 'DSH CLI 实现'}：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
            usage: cliRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
          };
        } catch (cliErr) {
          if (cliErr?.name === 'AbortError' || signal?.aborted) throw cliErr;
          // Runtime/model failures may already be billed. Never replay them in
          // another engine automatically; fallback is for a missing executable.
          if (cliErr?.code !== 'ENOENT') throw cliErr;
          const errMsg = String(cliErr?.message || cliErr).slice(0, 180);
          onTool?.({
            tool: 'dsh.cli',
            status: 'error',
            summary: `dsh CLI 执行失败，已回退内置工具引擎: ${errMsg}`
          });
          onDelta?.(`> ⚠ 本机 \`dsh\` CLI 执行失败（${errMsg}），已自动回退内置工具引擎继续执行。\n\n`);
        }
      }
    }

    const systemPrompt = isClarifyInterview
      ? [
          '你是 DSH (DeepSeek Harness) 只读需求澄清 Agent。',
          `当前会话任务目标：${brief.goal}`,
          '严格遵守【先提问澄清再规划/开发】：仅向用户提出澄清问题并等待用户回复，严格执行提示中的提问数量限制（如“一次一问”）。',
          '【严格限制】本阶段严禁输出架构方案、文件清单、代码实现，严禁写入文件或执行命令。'
        ].join('\n\n')
      : isReadOnlyAnalysis
      ? [
          '你是 DSH (DeepSeek Harness) 只读项目分析 Agent。',
          `当前会话任务目标：${brief.goal}`,
          '请直接阅读实际文件并交付项目理解报告，说明项目用途、技术栈、关键目录/文件职责、代表性业务与数据流、配置依赖、启动/测试方式、后续修改定位和未运行验证事项；重要结论附文件路径或符号依据。',
          '严格只读：只可调用 list_files、search_code、read_file；禁止写文件或执行命令。优先按目录清单挑选少量关键文件，证据足够后立即给出完整报告，不要转成编码规划或分派子任务。'
        ].join('\n\n')
      : isMasterPlan
      ? [
          '你是 DSH (DeepSeek Harness)，当前处于协同链路的【主 Agent 只读规划阶段（read-only）】。',
          `当前会话任务目标：${brief.goal}`,
          '请先调用 `list_files` / `search_code` / `read_file` 只读了解现有工程结构，然后输出架构设计、目标文件清单、接口契约与子 Agent 分工方案。',
          '【严格限制】本阶段严禁修改或写入任何文件，也严禁运行命令，全部代码编写将在下一阶段交由子 Agent 完成。'
        ].join('\n\n')
      : [
          '你是 DSH (DeepSeek Harness)，作为电脑端 IDE 总控制端下的主力编码与补丁实现 Agent 运行。',
          `当前会话任务目标：${brief.goal}`,
          `上一接管 Agent：${brief.fromAgent}`,
          `当前进度里程碑：\n${brief.milestonesText}`,
          `已变更文件：\n${brief.touchedText}`,
          '请先调用 `list_files` / `search_code` / `read_file` 了解现有实现；修改已有文件优先使用 `patch_file` 精准打补丁，新建文件使用 `write_file`，完成后可用 `get_diff` 和 `run_command` 运行测试自证通过，最后简洁总结改动。',
          '【可启动交付要求】网站项目若为纯前端请直接交付 `index.html`，框架/服务端项目请保证 `package.json`（含 `dev`/`start`）或 Python/Node 服务入口无需交互式控制台输入即可后台启动；若产出为 PPT/文档等请直接生成 `.pptx`/`.pdf`/`.docx` 成品文件，确保用户点击后直接打开网页或文件。'
        ].join('\n\n');

    if (ctx.llmClient?.runToolLoop) {
      const engineTools = activeToolsSpec.map((t) => t.function);
      const llmRes = await ctx.llmClient.runToolLoop({
            taskId,
        sessionId,
        baseUrl: activeBaseUrl,
        apiKey: activeApiKey,
        model: activeModel,
        apiProtocol,
        reasoningEffort: effort,
        contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
        maxOutputTokens: spec?.maxOutputTokens || null,
        systemPrompt,
        prompt,
        images,
        tools: engineTools,
        executeTool: (name, args) => executeToolCall(name, args, sessionId, touchedFiles, onTool, { readOnly: isReadOnlyStage, signal }),
        maxTurns: 8,
        reserveFinalTurn: isReadOnlyStage,
        signal,
        onDelta,
        onReasoning,
        onProgress,
        stagePrefix: isClarifyInterview ? 'DSH 需求澄清' : isReadOnlyAnalysis ? 'DSH 只读项目分析' : isMasterPlan ? 'DSH 架构规划' : 'DSH 编码引擎'
      });
      return {
        adapterProtocol: llmRes.adapterProtocol || `dsh-${apiProtocol}-tools`,
        content: llmRes.content,
        finalTurnContent: llmRes.finalTurnContent || '',
        intermediateNarration: llmRes.intermediateNarration || '',
        touchedFiles: isReadOnlyStage ? [] : touchedFiles,
        decisions: [
          isClarifyInterview
            ? `DSH 工具引擎完成需求澄清提问（${activeModel}）`
            : isReadOnlyAnalysis
            ? `DSH 工具引擎完成只读项目分析（${activeModel}）`
            : isMasterPlan
            ? `DSH 工具引擎完成只读架构规划（${activeModel}）`
            : `DSH 工具引擎完成实现（${activeModel} · ${touchedFiles.length} 个文件变更）`
        ],
        milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `${isClarifyInterview ? 'DSH 需求澄清' : isMasterPlan ? 'DSH 规划' : 'DSH 实现'}：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
        usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
      };
    }

    if ((apiProtocol === 'anthropic' || apiProtocol === 'gemini' || apiProtocol === 'openai_responses') && ctx.llmClient?.invoke) {
      const llmRes = await ctx.llmClient.invoke({
            taskId,
        sessionId,
        baseUrl: activeBaseUrl,
        apiKey: activeApiKey,
        model: activeModel,
        apiProtocol,
        reasoningEffort: effort,
        contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
        maxOutputTokens: spec?.maxOutputTokens || null,
        systemPrompt,
        prompt,
        images,
        signal,
        onDelta,
        onReasoning,
        onProgress
      });
      return {
        adapterProtocol:
          apiProtocol === 'anthropic'
            ? 'dsh-anthropic-messages'
            : apiProtocol === 'gemini'
            ? 'dsh-gemini-native'
            : 'dsh-openai-responses',
        content: llmRes.content,
        touchedFiles,
        milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `DSH 实现：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
        usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
      };
    }

    if (apiProtocol === 'anthropic') {
      const endpoint = buildProtocolEndpoint(activeBaseUrl, '/v1/messages', '/messages');
      const budgetMap = { low: 2048, medium: 4096, high: 8192, xhigh: 16384 };
      const makeBody = (withThinking) => {
        const budget = budgetMap[effort] || 0;
        const baseMax = spec?.maxOutputTokens || 4096;
        const b = {
          model: activeModel,
          system: systemPrompt,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: baseMax
        };
        if (withThinking && effort !== 'off' && budget) {
          b.thinking = { type: 'enabled', budget_tokens: budget };
          if (b.max_tokens <= budget) {
            b.max_tokens = budget + 2048;
          }
        }
        return b;
      };
      onProgress?.(25, `DSH 正在通过 Anthropic Messages 请求 (${activeModel})...`);
      const headers = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01'
      };
      if (activeApiKey) {
        headers['x-api-key'] = activeApiKey;
        headers.Authorization = `Bearer ${activeApiKey}`;
      }
      let resp = await fetch(endpoint, { method: 'POST', signal, headers, body: JSON.stringify(makeBody(true)) });
      if (resp.status === 400 && effort !== 'off') {
        resp = await fetch(endpoint, { method: 'POST', signal, headers, body: JSON.stringify(makeBody(false)) });
      }
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }
      const json = await resp.json();
      const fullContent = (json.content || [])
        .filter((blk) => blk?.type === 'text' && blk?.text)
        .map((blk) => blk.text)
        .join('\n');
      if (fullContent) await streamTextChunks(fullContent, onDelta, signal, 24, 6);
      const pt = json.usage?.input_tokens || 0;
      const ct = json.usage?.output_tokens || 0;
      return {
        adapterProtocol: 'dsh-anthropic-messages',
        content: fullContent,
        touchedFiles,
        milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `DSH 实现：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
        usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
      };
    }

    if (apiProtocol === 'gemini') {
      const cleanModel = encodeURIComponent(String(activeModel).replace(/^models\//, ''));
      const endpoint = buildProtocolEndpoint(
        activeBaseUrl,
        `/v1beta/models/${cleanModel}:generateContent`,
        `/models/${cleanModel}:generateContent`
      );
      onProgress?.(25, `DSH 正在通过 Gemini Native 请求 (${activeModel})...`);
      const resp = await fetch(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': activeApiKey,
          Authorization: `Bearer ${activeApiKey}`
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: spec?.maxOutputTokens ? { maxOutputTokens: spec.maxOutputTokens } : {}
        })
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }
      const json = await resp.json();
      const parts = json.candidates?.[0]?.content?.parts || [];
      const fullContent = parts.map((p) => p?.text || '').filter(Boolean).join('\n');
      if (fullContent) await streamTextChunks(fullContent, onDelta, signal, 24, 6);
      const pt = json.usageMetadata?.promptTokenCount || 0;
      const ct = json.usageMetadata?.candidatesTokenCount || 0;
      return {
        adapterProtocol: 'dsh-gemini-native',
        content: fullContent,
        touchedFiles,
        milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `DSH 实现：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
        usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
      };
    }

    if (apiProtocol === 'openai_responses') {
      const endpoint = buildProtocolEndpoint(activeBaseUrl, '/v1/responses', '/responses');
      const makeBody = (withReasoning) => {
        const b = { model: activeModel, instructions: systemPrompt, input: prompt };
        if (withReasoning && effort && effort !== 'off') b.reasoning = { effort };
        if (spec?.maxOutputTokens) b.max_output_tokens = spec.maxOutputTokens;
        return b;
      };
      onProgress?.(25, `DSH 正在通过 OpenAI Responses 请求 (${activeModel})...`);
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${activeApiKey}` };
      let resp = await fetch(endpoint, { method: 'POST', signal, headers, body: JSON.stringify(makeBody(true)) });
      if (resp.status === 400 && effort !== 'off') {
        resp = await fetch(endpoint, { method: 'POST', signal, headers, body: JSON.stringify(makeBody(false)) });
      }
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }
      const json = await resp.json();
      let fullContent = json.output_text || '';
      if (!fullContent && Array.isArray(json.output)) {
        fullContent = json.output
          .flatMap((o) => o?.content || [])
          .map((c) => c?.text || '')
          .filter(Boolean)
          .join('\n');
      }
      if (fullContent) await streamTextChunks(fullContent, onDelta, signal, 24, 6);
      const pt = json.usage?.input_tokens || 0;
      const ct = json.usage?.output_tokens || 0;
      return {
        adapterProtocol: 'dsh-openai-responses',
        content: fullContent,
        touchedFiles,
        milestonesUpdate: [{ id: `m-dsh-${Date.now()}`, title: `DSH 实现：${prompt.slice(0, 36)}`, status: 'completed', ownerPlugin: 'dsh' }],
        usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
      };
    }

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: prompt }
    ];

    let fullContent = '';
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    const chatEndpoint = buildProtocolEndpoint(activeBaseUrl, '/v1/chat/completions', '/chat/completions');

    for (let turn = 0; turn < 5; turn += 1) {
      onProgress?.(20 + turn * 15, `DSH 正在请求模型 (${activeModel})...`);
      const makeChatBody = (includeEffort) => {
        const body = {
          model: activeModel,
          messages,
          tools: activeToolsSpec,
          stream: true,
          stream_options: { include_usage: true }
        };
        if (spec?.maxOutputTokens) body.max_tokens = spec.maxOutputTokens;
        if (includeEffort && effort && effort !== 'off') {
          body.reasoning_effort = effort;
        }
        return body;
      };
      const chatHeaders = {
        'Content-Type': 'application/json'
      };
      if (activeApiKey) {
        chatHeaders.Authorization = `Bearer ${activeApiKey}`;
      }
      let resp = await fetch(chatEndpoint, {
        method: 'POST',
        signal,
        headers: chatHeaders,
        body: JSON.stringify(makeChatBody(effort && effort !== 'off'))
      });
      if (resp.status === 400 && effort && effort !== 'off') {
        resp = await fetch(chatEndpoint, {
          method: 'POST',
          signal,
          headers: chatHeaders,
          body: JSON.stringify(makeChatBody(false))
        });
      }

      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }

      let assistantTurnText = '';
      const toolCallsMap = new Map();
      const applyChatDelta = (evt) => {
        if (evt.usage) {
          totalPromptTokens += evt.usage.prompt_tokens || 0;
          totalCompletionTokens += evt.usage.completion_tokens || 0;
        }
        const choice = evt.choices?.[0];
        const delta = choice?.delta || choice?.message;
        if (!delta) return;
        const rDelta = delta.reasoning_content || delta.reasoning;
        if (rDelta) {
          onReasoning?.(rDelta);
        }
        if (delta.content) {
          assistantTurnText += delta.content;
          fullContent += delta.content;
          onDelta?.(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const existing = toolCallsMap.get(idx) || {
              id: tc.id || `call_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' }
            };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.function.name += tc.function.name;
            if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
            toolCallsMap.set(idx, existing);
          }
        }
      };

      const respContentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
      if (respContentType.includes('application/json') || !resp.body?.getReader) {
        const json = await resp.json();
        applyChatDelta(json);
      } else {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) return;
          const payloadStr = trimmed.slice(5).trim();
          if (payloadStr === '[DONE]') return;
          try {
            applyChatDelta(JSON.parse(payloadStr));
          } catch {
            // ignore partial/malformed SSE chunk
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            processLine(line);
          }
        }
        if (buffer.trim()) {
          processLine(buffer);
        }
      }

      const toolCalls = [...toolCallsMap.values()];
      if (toolCalls.length === 0) {
        break;
      }

      messages.push({
        role: 'assistant',
        content: assistantTurnText || null,
        tool_calls: toolCalls
      });

      for (const tc of toolCalls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || '{}');
        } catch {
          parsedArgs = {};
        }
        const toolResult = await executeToolCall(tc.function.name, parsedArgs, sessionId, touchedFiles, onTool, {
          readOnly: isReadOnlyStage
        });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: toolResult
        });
      }
    }

    const costUsd = Number(((totalPromptTokens * 0.00014 + totalCompletionTokens * 0.00028) / 1000).toFixed(6));
    return {
      adapterProtocol: 'dsh-openai-stream',
      content: fullContent,
      touchedFiles,
      milestonesUpdate: [
        {
          id: `m-dsh-${Date.now()}`,
          title: `DSH 实现：${prompt.slice(0, 36)}`,
          status: 'completed',
          ownerPlugin: 'dsh'
        }
      ],
      usage: { promptTokens: totalPromptTokens, completionTokens: totalCompletionTokens, costUsd }
    };
  }

  async function runOfflineDemo({ sessionId, prompt, stageRole = null, model, authMode, agentConfig, sharedContext, handoffPack, signal, onDelta, onTool, onProgress }) {
    const isMasterPlan = stageRole === 'master_plan';
    const cfg = ctx.getLlmConfig();
    const activeModel = model || agentConfig?.model || cfg.model || 'deepseek-chat';
    const authLabel = '第三方 API 接入';
    const capSummary = formatCapabilitySummary(
      agentConfig?.apiProtocol,
      agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort,
      agentConfig?.activeModelSpec
    );
    const activeHandoff = handoffPack || lastHandoffs.get(sessionId || '_default') || null;
    const brief = buildHandoffBrief(sharedContext, activeHandoff);
    const touchedFiles = [];

    // 1. Read shared context & workspace via CapabilityGuard
    ctx.session.getSharedContext(sessionId);
    onProgress?.(20, `DSH (${activeModel}) 正在读取共享任务上下文与工作区结构...`);
    onTool?.({ tool: 'list_files', status: 'running' });
    const tree = ctx.workspace.listTree(sessionId);
    onTool?.({ tool: 'list_files', status: 'done', summary: `发现 ${tree.tree.length} 个顶层节点` });

    const lines = [];
    lines.push('### [DSH 子分支执行报告 · DeepSeek Harness]');
    lines.push(`- **当前模型与接入**：\`${activeModel}\`（${authLabel} · ${capSummary}）`);
    lines.push(`- **继承任务目标**：${brief.goal}`);
    if (activeHandoff?.fromAgent) {
      lines.push(`- **跨 Agent 上下文交接**：已承接来自 **${activeHandoff.fromAgent}** 的任务进度与变更清单`);
    }
    lines.push('');

    const lower = prompt.toLowerCase();
    const shouldWrite = !isMasterPlan && /(实现|新增|编写|创建|修改|写入|添加|sort|quicksort|refactor|implement|write|create|feature|module)/.test(
      lower
    );

    if (shouldWrite) {
      onProgress?.(50, 'DSH 正在生成代码并写入受控工作区...');
      const targetPath = /(sort|quicksort|排序)/.test(lower)
        ? 'src/quicksort.js'
        : 'src/dsh_generated_feature.js';
      const codeBody = /(sort|quicksort|排序)/.test(lower)
        ? [
            '/**',
            ` * Implemented by DSH Sub-branch Agent for goal: ${brief.goal}`,
            ' */',
            'export function quickSort(arr) {',
            '  if (!Array.isArray(arr)) throw new TypeError("Input must be an array");',
            '  if (arr.length <= 1) return [...arr];',
            '  const pivot = arr[Math.floor(arr.length / 2)];',
            '  const left = [];',
            '  const middle = [];',
            '  const right = [];',
            '  for (const item of arr) {',
            '    if (item < pivot) left.push(item);',
            '    else if (item > pivot) right.push(item);',
            '    else middle.push(item);',
            '  }',
            '  return [...quickSort(left), ...middle, ...quickSort(right)];',
            '}',
            ''
          ].join('\n')
        : [
            '/**',
            ` * Generated by DSH Sub-branch Agent`,
            ` * Inherited Goal: ${brief.goal}`,
            ` * Prompt: ${prompt.replace(/\*\//g, '')}`,
            ' */',
            'export function executeTaskStep(input = {}) {',
            '  return {',
            '    ok: true,',
            `    handledBy: 'dsh',`,
            `    goal: ${JSON.stringify(brief.goal)},`,
            '    input,',
            '    timestamp: new Date().toISOString()',
            '  };',
            '}',
            ''
          ].join('\n');

      onTool?.({ tool: 'write_file', status: 'running', args: { path: targetPath } });
      const writeRes = await ctx.workspace.writeFile(targetPath, codeBody, sessionId);
      onTool?.({ tool: 'write_file', status: 'done', summary: `已写入 ${writeRes.path} (${writeRes.bytes} B)` });

      touchedFiles.push({
        path: writeRes.path,
        action: writeRes.action,
        pluginId: 'dsh',
        summary: `DSH 根据指令「${prompt.slice(0, 28)}」生成实现代码`
      });

      onProgress?.(78, 'DSH 正在运行工作区校验命令...');
      onTool?.({ tool: 'run_command', status: 'running', args: { command: 'node tests/sample.test.js' } });
      const testOut = await ctx.shell.run('node tests/sample.test.js', sessionId);
      onTool?.({
        tool: 'run_command',
        status: 'done',
        summary: `测试退出码 ${testOut.exitCode}`
      });

      lines.push(`1. **代码落地**：已创建/更新 \`${writeRes.path}\`（${writeRes.bytes} bytes）。`);
      lines.push(`2. **回归校验**：执行 \`node tests/sample.test.js\`，退出码 \`${testOut.exitCode}\`，输出：\`${testOut.stdout.trim() || 'OK'}\`。`);
    } else {
      onProgress?.(55, 'DSH 正在读取工作区代码进行分析...');
      let sampleSnippet = '';
      try {
        const calc = ctx.workspace.readFile('src/calculator.js', sessionId);
        sampleSnippet = calc.content.split('\n').slice(0, 6).join(' | ');
      } catch {
        sampleSnippet = '工作区文件已就绪';
      }
      lines.push(`1. **指令响应**：已基于共享目标「${brief.goal}」完成分析：${prompt}`);
      lines.push(`2. **工作区采样**：\`src/calculator.js\` -> \`${sampleSnippet}\``);
    }

    lines.push('3. **状态同步**：本步进度、修改文件与结论已回写至 IDE 共享上下文，可随时切换至 ZCode 进行单测审查或 Codex 进行架构复盘。');

    const fullText = lines.join('\n');
    await streamTextChunks(fullText, onDelta, signal, 16, 10);
    onProgress?.(95, 'DSH 正在回写任务结果与 Token 统计...');

    const promptTokens = 320 + Math.min(400, prompt.length * 2);
    const completionTokens = Math.max(120, Math.round(fullText.length / 2));
    const costUsd = Number(((promptTokens * 0.00014 + completionTokens * 0.00028) / 1000).toFixed(6));

    return {
      adapterProtocol: 'dsh-harness-demo',
      content: fullText,
      touchedFiles,
      decisions: [`DSH 完成指令「${prompt.slice(0, 32)}」并保持与主控共享上下文一致`],
      milestonesUpdate: [
        {
          id: 'm-dsh-impl',
          title: `DSH 编码推进：${prompt.slice(0, 30)}`,
          status: 'completed',
          ownerPlugin: 'dsh'
        }
      ],
      usage: { promptTokens, completionTokens, costUsd }
    };
  }

  return {
    id: 'dsh',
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
        return ctx.workspace.writeFile('src/.dsh_probe.txt', `probe ${Date.now()}\n`);
      }
      if (capability === 'shell.run') {
        return ctx.shell.run('node -v');
      }
      return ctx.workspace.listTree();
    },
    async runTask(params) {
      if (!connected) throw new Error('DSH plugin is disconnected');
      const cfg = ctx.getLlmConfig();
      const ac = params.agentConfig;
      const hasThirdParty = Boolean(
        ac?.baseUrl && ac?.model && (ac?.apiKey || isLocalEndpointUrl(ac.baseUrl))
      );
      const hasLegacyLive = Boolean((ac?.apiKey || cfg.apiKey) && cfg.demoMode === false);
      if (hasThirdParty || hasLegacyLive) {
        return runLiveDeepSeek(params);
      }
      return runOfflineDemo(params);
    },
    async cancelTask() {
      // AbortSignal handles cancellation
    }
  };
}
