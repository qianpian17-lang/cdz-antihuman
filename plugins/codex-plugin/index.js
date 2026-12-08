import { execFile } from 'node:child_process';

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

/**
 * Translates Codex native JSONL events (`thread.started`, `turn.started`,
 * `item.updated`, `item.completed`, `turn.completed`) into IDE Master protocol.
 */
export class CodexJsonlAdapter {
  translateJsonlLine(lineObj, callbacks) {
    switch (lineObj.type) {
      case 'thread.started':
        callbacks.onProgress?.(18, `Codex Thread 初始化 (${lineObj.thread_id})`);
        break;
      case 'item.completed':
        if (lineObj.item?.type === 'command_execution') {
          callbacks.onTool?.({
            tool: 'codex.workspace_scan',
            status: 'done',
            summary: lineObj.item.summary
          });
        }
        break;
      case 'item.updated':
        if (lineObj.item?.delta) {
          callbacks.onDelta?.(lineObj.item.delta);
        }
        break;
      case 'turn.completed':
        callbacks.onProgress?.(95, 'Codex JSONL Turn 完成');
        break;
      default:
        break;
    }
  }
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

export function createPlugin(ctx) {
  const adapter = new CodexJsonlAdapter();
  const lastHandoffs = new Map();
  let connected = false;

  async function tryLegacyCodexCli(prompt, model, effort, signal) {
    if (process.env.ENABLE_REAL_CODEX_CLI !== '1') return null;
    const args = ['exec', '--json'];
    if (model) args.push('--model', model);
    if (effort && effort !== 'off') {
      args.push('-c', `model_reasoning_effort=${effort}`);
    }
    args.push(prompt);
    return new Promise((resolve) => {
      execFile('codex', args, { timeout: 20_000, signal }, (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(stdout);
      });
    });
  }

  return {
    id: 'codex',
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
        return ctx.workspace.writeFile('src/.codex_probe.txt', `codex probe ${Date.now()}\n`);
      }
      if (capability === 'shell.run') {
        return ctx.shell.run('node -v');
      }
      if (capability === 'session.read') {
        return ctx.session.getSharedContext?.(null);
      }
      return ctx.workspace.listTree();
    },
    async runTask({ taskId, sessionId, prompt, stageRole = null, images = [], imagePaths = [], model, agentConfig, sharedContext, handoffPack, signal, onDelta, onReasoning, onTool, onProgress }) {
      if (!connected) throw new Error('Codex adapter disconnected');
      ctx.session.getSharedContext(sessionId);
      const isMasterPlan = stageRole === 'master_plan';
      const isReadOnlyAnalysis = stageRole === 'read_only_analysis';
      const isClarifyInterview = stageRole === 'clarify_interview';
      const isReadOnlyStage = isMasterPlan || isReadOnlyAnalysis || isClarifyInterview;

      const tree = ctx.workspace.listTree(sessionId);
      const activeHandoff = handoffPack || lastHandoffs.get(sessionId || '_default') || null;
      const goal = activeHandoff?.goal || sharedContext?.goal || prompt;
      const activeModel = model || agentConfig?.model || ctx.getLlmConfig?.()?.model || 'gpt-5.3-codex';
      const apiProtocol = agentConfig?.apiProtocol || 'openai_chat';
      const effort = agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium';
      const spec = agentConfig?.activeModelSpec || null;
      const thirdPartyBase = String(agentConfig?.baseUrl || '').trim();
      const thirdPartyKey = String(agentConfig?.apiKey || '').trim();
      const hasThirdParty = Boolean(
        thirdPartyBase && agentConfig?.model && (thirdPartyKey || isLocalEndpointUrl(thirdPartyBase))
      );

      // Priority A & B: Real Third-Party API configured -> prefer local codex CLI with third-party injection, fallback to built-in read-only Architect tool engine
      if (hasThirdParty) {
        const customCliPath = agentConfig?.cliPath || agentConfig?.codexCliPath || '';
        const cliInfo = ctx.codexCli ? await ctx.codexCli.detect(customCliPath) : { available: false };

        if (cliInfo.available && ctx.codexCli?.run) {
          try {
            onProgress?.(
              12,
              isClarifyInterview
                ? `正在启动本机 codex 只读需求澄清 (${cliInfo.version || 'CLI'})...`
                : isMasterPlan
                ? `正在启动本机 codex 只读架构规划 (${cliInfo.version || 'CLI'})...`
                : `正在注入第三方 API 并启动本机 codex (${cliInfo.version || 'CLI'})...`
            );
            onTool?.({
              tool: 'codex.cli',
              status: 'running',
              args: {
                command: cliInfo.resolvedPath || cliInfo.command,
                model: activeModel,
                apiProtocol,
                reasoningEffort: effort,
                ...(isReadOnlyStage ? { sandboxMode: 'read-only', stageRole } : {})
              }
            });
            const workspaceDir = ctx.workspace.getRootDir?.(sessionId) || tree.rootDir;
            const cliPrompt = isClarifyInterview
              ? `[只读需求澄清阶段]\n本阶段仅向用户提出澄清问题，等待用户回复。严禁输出架构方案、文件清单、任务分工单或代码实现；严禁创建/修改/删除文件、运行安装/构建命令，也严禁启动或委派子 Agent。若目录下已有源码可仅作只读浏览以避开无意义问题。\n\n[平台提供的工作区目录]\n${JSON.stringify(tree).slice(0, 6000)}\n\n[澄清指令与用户需求]\n${prompt}`
              : isReadOnlyAnalysis
              ? `[只读项目理解阶段] 请检查工作区并直接交付项目用途、技术栈、核心目录和关键文件、主要业务/数据流程、启动与测试方式、后续定位指南及未验证事项。结论必须依据实际文件；不要修改文件、运行命令、委派 Agent 或安排下游编码。\n\n[平台提供的工作区目录]\n${JSON.stringify(tree).slice(0,6000)}\n\n[用户需求]\n${prompt}`
              : isMasterPlan
              ? `[平台规划阶段]\n当前仅输出架构、文件清单、数据接口、实现任务书和验收命令。平台将在你返回最终规划后启动 DSH 编码，再启动独立审查。不得在本次 CLI 内启动、委派或等待子 Agent，不得执行编码、安装或构建。以下需求中的实现动作均由下游执行者完成。新项目目录为空时直接依据需求规划；目录信息已提供，避免重复环境检查。若只读命令被策略拒绝，记录读取限制并基于现有信息输出规划，不要重试、提权或另派 Agent。严禁创建、修改、删除工作区文件。\n\n[平台提供的工作区目录]\n${JSON.stringify(tree).slice(0,6000)}\n\n[待规划的完整需求]\n${prompt}`
              : `${prompt}\n\n[平台交付规范] 请确保最终产出可直接点击打开或由 IDE 后台静默启动（免控制台交互输入）：纯前端网站优先输出可直接打开的 \`index.html\`；PPT/文档/报告类任务请在工作区直接产出最终 \`*.pptx\` / \`*.pdf\` / \`*.docx\` 文件；Web 服务/框架项目请确保 \`package.json\`（含非交互 \`dev\` 或 \`start\` 脚本）或 Python/Node 入口脚本可直接启动，方便用户在对话中一键直达网页或产物。`;
            const cliRes = await ctx.codexCli.run({
              taskId,
              command: cliInfo.resolvedPath || cliInfo.command,
              cliArgs: agentConfig?.cliArgs || '',
              sessionId,
              workspaceDir,
              prompt: cliPrompt,
              model: activeModel,
              baseUrl: thirdPartyBase,
              apiKey: thirdPartyKey,
              apiProtocol,
              reasoningEffort: effort,
              contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
              maxOutputTokens: spec?.maxOutputTokens || null,
              ...(isReadOnlyStage ? { sandboxMode: 'read-only', allowSubAgents: false } : {}),
              imagePaths,
              signal,
              onDelta,
              onReasoning,
              onTool,
              onProgress
            });
            onTool?.({
              tool: 'codex.cli',
              status: 'done',
              summary: isClarifyInterview
                ? 'codex CLI 已完成需求澄清提问（等待用户回复）'
                : isReadOnlyAnalysis
                ? 'codex CLI 已完成只读项目分析'
                : isMasterPlan
                ? 'codex CLI 已完成只读规划（等待下游子 Agent 编码）'
                : `codex CLI 已完成 (${cliRes.touchedFiles?.length || 0} 文件变更)`
            });
            return {
              adapterProtocol: 'codex-cli-jsonl',
              content: cliRes.content,
              touchedFiles: isReadOnlyStage ? [] : cliRes.touchedFiles || [],
              decisions: [
                isClarifyInterview
                  ? `通过本机 codex CLI（${activeModel}）完成需求澄清问答`
                  : isReadOnlyAnalysis
                  ? `通过本机 codex CLI（${activeModel}）完成只读项目分析`
                  : isMasterPlan
                  ? `通过本机 codex CLI（${activeModel}）完成只读架构规划`
                  : `通过本机 codex CLI（${activeModel}）完成执行`
              ],
              milestonesUpdate: [
                {
                  id: `m-codex-${Date.now()}`,
                  title: `${isClarifyInterview ? 'Codex CLI 需求澄清' : isReadOnlyAnalysis ? 'Codex CLI 项目分析' : isMasterPlan ? 'Codex CLI 架构规划' : 'Codex CLI 执行'}：${prompt.slice(0, 32)}`,
                  status: 'completed',
                  ownerPlugin: 'codex'
                }
              ],
              usage: cliRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
            };
          } catch (cliErr) {
            if (cliErr?.name === 'AbortError' || signal?.aborted) throw cliErr;
            if (cliErr?.code !== 'ENOENT') throw cliErr;
            const errMsg = String(cliErr?.message || cliErr).slice(0, 180);
            onTool?.({
              tool: 'codex.cli',
              status: 'error',
              summary: `codex CLI 执行失败，已回退内置工具引擎: ${errMsg}`
            });
            onDelta?.(`> ⚠ 本机 \`codex\` CLI 执行失败（${errMsg}），已自动回退内置工具引擎继续执行。\n\n`);
          }
        }

        if (ctx.llmClient?.runToolLoop) {
          const notice = !cliInfo?.available
            ? `> ⚙ 未检测到本机 \`codex\` CLI（${cliInfo.error || 'PATH 中无 codex'}），已启用 **Codex 架构与工作区工具引擎**（\`${activeModel}\` · ${apiProtocol} · 思考强度 ${effort}）。\n\n`
            : '';
          if (notice) onDelta?.(notice);
          onTool?.({
            tool: 'codex.architect_engine',
            status: 'done',
            summary: '已启动内置架构分析与工作区读写引擎'
          });

          const writtenFiles = [];
          const seenWritten = new Set();

          const codexTools = [
            {
              name: 'list_files',
              description: 'List directory structure of the IDE workspace',
              parameters: { type: 'object', properties: {} }
            },
            {
              name: 'search_code',
              description: 'Search symbols or text across workspace files to map dependencies',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: 'Keyword or symbol to search' },
                  maxResults: { type: 'number', description: 'Max matches to return (default 30)' }
                },
                required: ['query']
              }
            },
            {
              name: 'read_file',
              description: 'Read a file from the workspace to inspect interfaces and architecture',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path']
              }
            },
            {
              name: 'write_file',
              description: 'Write or update a file inside the IDE workspace',
              parameters: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: 'Relative path inside workspace' },
                  content: { type: 'string', description: 'Complete file content' }
                },
                required: ['path', 'content']
              }
            },
            {
              name: 'run_command',
              description: 'Run a verification or shell command inside the workspace',
              parameters: {
                type: 'object',
                properties: { command: { type: 'string' } },
                required: ['command']
              }
            },
            {
              name: 'get_workspace_changes',
              description: 'Inspect recently modified files and their diffs in this session',
              parameters: { type: 'object', properties: {} }
            }
          ];
          const activeCodexTools = isReadOnlyStage
            ? codexTools.filter((t) => t.name !== 'write_file' && t.name !== 'run_command')
            : codexTools;

          const executeCodexTool = async (name, args = {}) => {
            if (isReadOnlyStage && (name === 'write_file' || name === 'run_command')) {
              return { error: '主 Agent 规划阶段（read-only）禁止写文件或执行命令，请仅输出规划方案交由子 Agent 执行。' };
            }
            onTool?.({ tool: `codex.${name}`, status: 'running', args: name === 'write_file' ? { path: args.path } : args });
            if (name === 'list_files') {
              const t = ctx.workspace.listTree(sessionId);
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `扫描 ${t.tree.length} 个顶层节点` });
              return t;
            }
            if (name === 'search_code') {
              const res = ctx.workspace.searchText?.(args.query, { maxResults: args.maxResults || 30 }, sessionId) || { matches: [] };
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `命中 ${res.totalMatches || 0} 处 (${args.query})` });
              return res;
            }
            if (name === 'read_file') {
              const file = ctx.workspace.readFile(args.path, sessionId);
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `读取 ${file.path} (${file.size} B)` });
              return { path: file.path, size: file.size, content: file.content.slice(0, 12000) };
            }
            if (name === 'write_file') {
              const res = await ctx.workspace.writeFile(args.path, args.content ?? '', sessionId);
              if (!seenWritten.has(res.path)) {
                seenWritten.add(res.path);
                writtenFiles.push({
                  path: res.path,
                  action: 'modified',
                  pluginId: 'codex',
                  summary: 'Codex 工具引擎写入'
                });
              }
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `写入 ${res.path} (${res.bytes} B)` });
              return { ok: true, path: res.path, bytes: res.bytes };
            }
            if (name === 'run_command') {
              const out = await ctx.shell.run(args.command, sessionId);
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `命令退出码 ${out.exitCode}` });
              return out;
            }
            if (name === 'get_workspace_changes') {
              const changes = ctx.workspace.listChangedFiles?.(sessionId) || [];
              onTool?.({ tool: `codex.${name}`, status: 'done', summary: `变更 ${changes.length} 个文件` });
              return changes;
            }
            return { error: `Unknown tool: ${name}` };
          };

          const systemPrompt = isClarifyInterview
            ? [
                '你是 Codex 只读需求澄清 Agent。',
                `当前会话任务目标：${goal}`,
                `当前工作区顶层节点数：${tree.tree.length}`,
                '严格遵守【先提问澄清再规划/开发】：只依据需求与工作区现状提出澄清问题并等待用户回复。严格遵循输入提示中的“一次一问”或提问轮次规则。',
                '【严格红线】严禁在本阶段输出架构方案、文件清单、代码实现或执行任何写文件/运行命令/委派 Agent 操作。'
              ].join('\n\n')
            : isReadOnlyAnalysis
            ? [
                '你是 Codex 只读项目分析 Agent。',
                `当前会话任务目标：${goal}`,
                `当前工作区顶层节点数：${tree.tree.length}`,
                '请直接检查实际文件并输出项目理解报告，说明项目用途、技术栈、目录与关键文件职责、代表性业务/数据流程、配置依赖、启动与测试方式、后续开发定位和未运行验证事项。关键结论附路径或符号依据。',
                '严格只读：只可调用 list_files、search_code、read_file；不得写文件、执行命令、委派 Agent、规划下游编码或虚构运行结果。先列目录，再按需读少量关键文件，证据充分后立即给出完整报告。'
              ].join('\n\n')
            : isMasterPlan
            ? [
                '你是 Codex 只读架构规划 Agent，正处于协同链路的【主 Agent 规划阶段（read-only）】。',
                `当前会话任务目标：${goal}`,
                `当前工作区顶层节点数：${tree.tree.length}`,
                '请先调用 `list_files` / `search_code` / `read_file` 只读调研工作区，然后输出清晰、可执行的架构设计、文件目录清单、接口/数据契约与给下游子 Agent 的分工任务书。',
                '【严格限制】本阶段严禁尝试写文件或执行命令；全部代码落地和自测将在下一步自动移交下游子 Agent 完成。'
              ].join('\n\n')
            : [
                '你是 Codex 架构规划与执行 Agent，正运行在电脑端 IDE 工作区中。',
                `当前会话任务目标：${goal}`,
                `当前工作区顶层节点数：${tree.tree.length}`,
                `当前运行平台：${process.platform === 'win32' ? 'Windows (cmd.exe，执行 run_command 请使用 dir / node 等 Windows 命令，勿使用 ls / find)' : process.platform}`,
                '请先调用 `list_files` / `search_code` / `read_file` 探测当前工作区现状；如果当前工作区处于开放模式且任务要求生成/修改代码文件，可直接调用 `write_file` 落盘实现并用 `run_command` 实测验证；如果写盘或执行被沙盒策略拒绝，则改为输出架构设计、接口契约与拆分方案，并如实说明限制。',
                '【可启动交付要求】若最终产物是网站，请确保提供可直接打开的 `index.html` 或标准非交互式 `package.json`（含 `dev`/`start`）/ Python / Node Web 服务入口；若产物是 PPT/文档等请直接生成 `.pptx`/`.pdf`/`.docx` 文件，确保用户点击即可直接打开网页或产物而无需控制台输入。'
              ].join('\n\n');

          const llmRes = await ctx.llmClient.runToolLoop({
            taskId,
            sessionId,
            baseUrl: thirdPartyBase,
            apiKey: thirdPartyKey,
            model: activeModel,
            apiProtocol,
            reasoningEffort: effort,
            contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
            maxOutputTokens: spec?.maxOutputTokens || null,
            systemPrompt,
            prompt,
            images,
            tools: activeCodexTools,
            executeTool: executeCodexTool,
            maxTurns: 10,
            reserveFinalTurn: isReadOnlyStage,
            signal,
            onDelta,
            onReasoning,
            onProgress,
            stagePrefix: isClarifyInterview ? 'Codex 需求澄清' : isReadOnlyAnalysis ? 'Codex 只读项目分析' : isMasterPlan ? 'Codex 架构规划' : 'Codex 架构执行'
          });
          const fullContent = `${notice}${llmRes.content || ''}`;
          return {
            adapterProtocol: llmRes.adapterProtocol || 'codex-architect-tools',
            content: fullContent,
            finalTurnContent: llmRes.finalTurnContent || '',
            intermediateNarration: llmRes.intermediateNarration || '',
            touchedFiles: isReadOnlyStage ? [] : writtenFiles,
            decisions: [
              isClarifyInterview
                ? `Codex 工具引擎完成需求澄清提问（${activeModel} · 调用 ${llmRes.toolCallCount || 0} 次只读工具）`
                : isReadOnlyAnalysis
                ? `Codex 工具引擎完成只读项目分析（${activeModel} · 调用 ${llmRes.toolCallCount || 0} 次只读工具）`
                : isMasterPlan
                ? `Codex 工具引擎完成只读架构规划（${activeModel} · 调用 ${llmRes.toolCallCount || 0} 次只读工具）`
                : `Codex 工具引擎完成执行（${activeModel} · 写入 ${writtenFiles.length} 个文件 · 调用 ${llmRes.toolCallCount || 0} 次工具）`
            ],
            milestonesUpdate: [
              {
                id: `m-codex-${Date.now()}`,
                title: `${isReadOnlyAnalysis ? 'Codex 项目分析' : isMasterPlan ? 'Codex 架构规划' : 'Codex 执行'}：${prompt.slice(0, 32)}`,
                status: 'completed',
                ownerPlugin: 'codex'
              }
            ],
            usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
          };
        }

        if (ctx.llmClient?.invoke) {
          const notice = `> ⚠ 未检测到本机 \`codex\` CLI 程序（${cliInfo.error || 'PATH 中无 codex'}），已自动回退为第三方 API 直连执行（\`${activeModel}\` · ${apiProtocol} · 思考强度 ${effort}）。\n\n`;
          onDelta?.(notice);
          onTool?.({
            tool: 'codex.cli_fallback',
            status: 'done',
            summary: '未检测到本机 codex，已回退第三方 API 直连'
          });

          const systemPrompt = [
            '你是 Codex 架构规划与主控调度 Agent，正作为电脑端 IDE 总控制端的核心规划/执行分支运行。',
            `当前会话任务目标：${goal}`,
            `当前工作区节点数：${tree.tree.length}`,
            '请基于上述目标给出清晰、可落地的架构设计、任务拆解与编码方案。'
          ].join('\n\n');

          const llmRes = await ctx.llmClient.invoke({
            taskId,
            sessionId,
            baseUrl: thirdPartyBase,
            apiKey: thirdPartyKey,
            model: activeModel,
            apiProtocol,
            reasoningEffort: effort,
            contextWindow: spec?.effectiveContextWindow || spec?.contextWindow || null,
            maxOutputTokens: spec?.maxOutputTokens || null,
            systemPrompt,
            prompt,
            signal,
            onDelta,
            onReasoning,
            onProgress
          });
          const fullContent = `${notice}${llmRes.content || ''}`;
          return {
            adapterProtocol: 'codex-third-party-fallback',
            content: fullContent,
            touchedFiles: [],
            decisions: [`Codex 第三方 API 直连完成规划（${activeModel}）`],
            milestonesUpdate: [
              {
                id: `m-codex-${Date.now()}`,
                title: `Codex 规划：${prompt.slice(0, 32)}`,
                status: 'completed',
                ownerPlugin: 'codex'
              }
            ],
            usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
          };
        }
      }

      // Priority C: Offline fallback when third-party API / model is not yet configured
      const capParts = [`协议: ${apiProtocol}`, `思考强度: ${effort}`];
      if (spec?.contextWindow) capParts.push(`上下文: ${Math.round(spec.contextWindow / 1024)}K`);
      if (Array.isArray(spec?.inputTypes) && spec.inputTypes.length > 0) {
        capParts.push(`输入: ${spec.inputTypes.join('/')}`);
      }

      const externalJsonl = await tryLegacyCodexCli(prompt, activeModel, effort, signal);
      const fullText = [
        '### [Codex 子分支协议适配响应 · 架构与任务拆解]',
        `- **协议适配通道**：\`codex.exec.jsonl\` ➔ IDE 统一事件流`,
        `- **当前模型与接入**：\`${activeModel}\`（第三方 API 接入 · ${capParts.join(' · ')}）`,
        `- **提示**：当前尚未配置完整的第三方 API Base URL / Key / 模型，正运行本地离线演示规划；点击输入框模型右侧「接入与参数 ⚙」配置后，将优先调用本机 \`codex\` CLI 或自动直连第三方 API。`,
        `- **继承任务目标**：${goal}`,
        `- **工作区基线**：检测到 ${tree.tree.length} 个顶层目录/文件节点`,
        '',
        externalJsonl
          ? `**真实 Codex CLI JSONL 摘要**：\n\`\`\`json\n${externalJsonl.slice(0, 1200)}\n\`\`\``
          : [
              '**架构拆解与里程碑规划**：',
              `1. **步骤一（已完成 · Codex）**：基于任务目标「${goal}」完成需求拆解与接口契约定义。`,
              '2. **步骤二（建议切换 DSH）**：将具体模块编码实现交由高性价比 **DSH 子分支** 落地写入工作区。',
              '3. **步骤三（建议切换 ZCode）**：由 **ZCode 子分支** 接力完成边界检查与单元测试核验。'
            ].join('\n')
      ].join('\n');

      const jsonlStream = [
        { type: 'thread.started', thread_id: `codex-${sessionId}` },
        { type: 'turn.started' },
        {
          type: 'item.completed',
          item: { type: 'command_execution', summary: `扫描工作区 (${tree.rootDir})` }
        }
      ];
      for (let i = 0; i < fullText.length; i += 20) {
        jsonlStream.push({ type: 'item.updated', item: { delta: fullText.slice(i, i + 20) } });
      }
      jsonlStream.push({ type: 'turn.completed', usage: { input_tokens: 410, output_tokens: 230 } });

      for (const lineObj of jsonlStream) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        adapter.translateJsonlLine(lineObj, { onDelta, onTool, onProgress });
        if (lineObj.type === 'item.updated') await sleep(10, signal);
      }

      return {
        adapterProtocol: 'codex-jsonl-adapted',
        content: fullText,
        touchedFiles: [],
        decisions: [
          `Codex 建议三段式性价比调度：Codex(规划) -> DSH(编码实现) -> ZCode(审查核验)`
        ],
        milestonesUpdate: [
          {
            id: 'm-1',
            title: '明确任务目标与工作区上下文分析',
            status: 'completed',
            ownerPlugin: 'codex'
          },
          {
            id: 'm-2',
            title: '核心模块编码实现（待 DSH 接力）',
            status: 'in_progress',
            ownerPlugin: 'dsh'
          },
          {
            id: 'm-3',
            title: '代码审查与测试验证（待 ZCode 接力）',
            status: 'pending',
            ownerPlugin: 'zcode'
          }
        ],
        usage: { promptTokens: 410, completionTokens: 230, costUsd: 0.00145 }
      };
    },
    async cancelTask() {}
  };
}
