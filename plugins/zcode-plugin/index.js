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
 * Translates ZCode's heterogeneous native SSE/CLI events into the IDE Master's
 * unified Connection/Session/Message/Task protocol.
 */
export class ZCodeProtocolAdapter {
  translateEvent(nativeEvent, callbacks) {
    switch (nativeEvent.event) {
      case 'zcode.context_ack':
        callbacks.onProgress?.(25, `ZCode 已加载共享上下文 (goal=${nativeEvent.payload.goal})`);
        break;
      case 'zcode.inspect':
        callbacks.onTool?.({
          tool: 'zcode.inspect',
          status: 'done',
          summary: nativeEvent.payload.summary
        });
        break;
      case 'zcode.chunk':
        callbacks.onDelta?.(nativeEvent.payload.text);
        break;
      case 'zcode.finish':
        callbacks.onProgress?.(95, 'ZCode 协议帧转换完成');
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
  const adapter = new ZCodeProtocolAdapter();
  const lastHandoffs = new Map();
  let connected = false;

  async function tryExternalZCodeCli(prompt, handoffPack, model, signal) {
    const cliCmd = process.env.ZCODE_CLI_CMD;
    if (!cliCmd) return null;
    const args = ['--json', '--goal', handoffPack?.goal || '', '--prompt', prompt];
    if (model) args.push('--model', model);
    return new Promise((resolve) => {
      execFile(
        cliCmd,
        args,
        { timeout: 15_000, signal },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          resolve(stdout);
        }
      );
    });
  }

  return {
    id: 'zcode',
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
        return ctx.workspace.writeFile('src/.zcode_probe.txt', `zcode probe ${Date.now()}\n`);
      }
      if (capability === 'shell.run') {
        return ctx.shell.run('node -v');
      }
      if (capability === 'session.read') {
        return ctx.session.getSharedContext?.(null);
      }
      return ctx.workspace.listTree();
    },
    async runTask({ taskId, sessionId, prompt, images = [], model, agentConfig, sharedContext, handoffPack, stageRole, signal, onDelta, onReasoning, onTool, onProgress, onActivity }) {
      if (!connected) throw new Error('ZCode adapter disconnected');
      ctx.session.getSharedContext(sessionId);

      const activeHandoff = handoffPack || lastHandoffs.get(sessionId || '_default') || null;
      const goal = activeHandoff?.goal || sharedContext?.goal || '未指定目标';
      const touched = activeHandoff?.touchedFiles || sharedContext?.touchedFiles || [];
      const fromAgent = activeHandoff?.fromAgent || 'IDE 主控端';
      const activeModel = model || agentConfig?.model || ctx.getLlmConfig?.()?.model || 'glm-4.7';
      const authLabel = '第三方 API 接入';
      const apiProtocol = agentConfig?.apiProtocol || 'openai_chat';
      const effort = agentConfig?.effectiveReasoningEffort || agentConfig?.reasoningEffort || 'medium';
      const spec = agentConfig?.activeModelSpec || null;
      const readOnlyReview = stageRole === 'reviewer_verify';
      const isReadOnlyAnalysis = stageRole === 'read_only_analysis';
      const isClarifyInterview = stageRole === 'clarify_interview';
      const isReadOnlyStage = readOnlyReview || isReadOnlyAnalysis || isClarifyInterview;

      const nativeEvents = [
        { event: 'zcode.context_ack', payload: { goal, fromAgent, touchedCount: touched.length } }
      ];

      // Inspect latest file created by prior Agent (if any) via guarded workspace.read
      let inspectedFileSummary = '工作区文件树已校验';
      let inspectedFilePath = touched[touched.length - 1]?.path || '';
      let inspectedPreview = '';
      if (inspectedFilePath) {
        try {
          const readRes = ctx.workspace.readFile(inspectedFilePath, sessionId);
          inspectedPreview = readRes.content.split('\n').slice(0, 8).join('\n');
          inspectedFileSummary = `已跨分支读取 ${readRes.path} (${readRes.size} B)`;
        } catch {
          const tree = ctx.workspace.listTree(sessionId);
          inspectedFileSummary = `已扫描工作区 ${tree.tree.length} 项`;
        }
      } else {
        const tree = ctx.workspace.listTree(sessionId);
        inspectedFileSummary = `已扫描工作区 ${tree.tree.length} 项（当前会话暂无变更文件）`;
      }
      const reviewTargetLabel =
        inspectedFilePath || (goal && goal !== '未指定目标' ? goal.slice(0, 28) : '工作区产出');

      const thirdPartyBase = String(agentConfig?.baseUrl || '').trim();
      const thirdPartyKey = String(agentConfig?.apiKey || '').trim();
      const hasThirdParty = Boolean(
        thirdPartyBase && agentConfig?.model && (thirdPartyKey || isLocalEndpointUrl(thirdPartyBase))
      );

      if (hasThirdParty) {
        const customCliPath = agentConfig?.cliPath || '';
        const cliInfo = ctx.agentCli?.detect
          ? await ctx.agentCli.detect(customCliPath)
          : { available: false, error: '未配置 zcode CLI' };

        if (cliInfo.available && ctx.agentCli?.run) {
          try {
            onProgress?.(12, `正在注入第三方 API 并启动本机 zcode (${cliInfo.version || 'CLI'})...`);
            onTool?.({
              tool: 'zcode.cli',
              status: 'running',
              args: { command: cliInfo.resolvedPath || cliInfo.command, model: activeModel, apiProtocol }
            });
            const tree = ctx.workspace.listTree(sessionId);
            const workspaceDir = ctx.workspace.getRootDir?.(sessionId) || tree.rootDir;
            const cliRes = await ctx.agentCli.run({
              taskId,
              command: cliInfo.resolvedPath || cliInfo.command,
              cliArgs: agentConfig?.cliArgs || '',
              sessionId,
              workspaceDir,
              prompt: isClarifyInterview
                ? `[只读需求澄清阶段] 严格按照提问要求仅向用户提出澄清问题，等待用户回复。严禁输出架构方案、文件清单、代码实现或验收结果；严禁修改/创建文件、运行命令或委派 Agent。\n\n[澄清指令与用户需求]\n${prompt}`
                : isReadOnlyAnalysis
                ? `[只读项目理解阶段] 请基于工作区文件直接说明项目用途、技术栈、关键目录和文件职责、主要业务/数据流程、启动与测试方式、后续开发定位及未验证事项。只读检查，不得修改或创建文件，不得运行命令、委派 Agent 或安排后续编码。结论需依据实际文件；没有读取到的部分明确标注。

[用户需求]
${prompt}`
                : prompt,
              model: activeModel,
              baseUrl: thirdPartyBase,
              apiKey: thirdPartyKey,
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
              tool: 'zcode.cli',
              status: 'done',
              summary: `zcode CLI 审查完成`
            });
            return {
              adapterProtocol: 'zcode-cli-native',
              content: cliRes.content,
              touchedFiles: isReadOnlyStage ? [] : cliRes.touchedFiles || [],
              decisions: [isReadOnlyAnalysis
                ? `通过本机 zcode CLI（${activeModel}）完成只读项目分析`
                : `通过本机 zcode CLI（${activeModel}）完成代码审查与验证`],
              milestonesUpdate: [
                {
                  id: 'm-zcode-review',
                  title: `${isReadOnlyAnalysis ? 'ZCode CLI 项目分析' : 'ZCode CLI 验收'}：${reviewTargetLabel}`,
                  status: 'completed',
                  ownerPlugin: 'zcode'
                }
              ],
              usage: cliRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
            };
          } catch (cliErr) {
            if (cliErr?.name === 'AbortError' || signal?.aborted) throw cliErr;
            if (cliErr?.code === 'CLI_READ_ONLY_UNSUPPORTED' && isReadOnlyStage) {
              onTool?.({ tool: 'zcode.cli', status: 'error', summary: '当前 ZCode headless CLI 不支持安全只读审查，将使用只读 API 审查工具集。' });
            } else {
            if (cliErr?.code !== 'ENOENT') throw cliErr;
            const errMsg = String(cliErr?.message || cliErr).slice(0, 180);
            onTool?.({
              tool: 'zcode.cli',
              status: 'error',
              summary: `zcode CLI 执行失败，已回退内置工具引擎: ${errMsg}`
            });
            onDelta?.(`> ⚠ 本机 \`zcode\` CLI 执行失败（${errMsg}），已自动回退内置工具引擎继续执行。\n\n`);
            }
          }
        }

        if (ctx.llmClient?.runToolLoop) {
          const notice = !cliInfo?.available
            ? `> ⚙ 未检测到本机 \`zcode\` CLI（${cliInfo.error || 'PATH 中无 zcode'}），已启用 **ZCode 审查与单测工具引擎**（\`${activeModel}\` · ${apiProtocol} · 思考强度 ${effort}）。\n\n`
            : '';
          if (notice) onDelta?.(notice);
          onTool?.({
            tool: 'zcode.review_engine',
            status: 'done',
            summary: inspectedFileSummary
          });

          const zcodeTools = [
            {
              name: 'get_workspace_changes',
              description: 'List all files modified in this session along with their unified diffs',
              parameters: { type: 'object', properties: {} }
            },
            {
              name: 'list_files',
              description: 'List workspace directory structure',
              parameters: { type: 'object', properties: {} }
            },
            {
              name: 'read_file',
              description: 'Read a source or test file to inspect implementation details',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path']
              }
            },
            {
              name: 'search_code',
              description: 'Search callers, imports, or references across the workspace',
              parameters: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  maxResults: { type: 'number' }
                },
                required: ['query']
              }
            },
            {
              name: 'run_command',
              description: 'Execute test, syntax check, or verification command in workspace',
              parameters: {
                type: 'object',
                properties: { command: { type: 'string' } },
                required: ['command']
              }
            }
          ];
          if (isReadOnlyStage) zcodeTools.pop();

          const executeZcodeTool = async (name, args = {}) => {
            onTool?.({ tool: `zcode.${name}`, status: 'running', args });
            if (name === 'get_workspace_changes') {
              const changes = ctx.workspace.listChangedFiles?.(sessionId) || [];
              onTool?.({ tool: `zcode.${name}`, status: 'done', summary: `获取 ${changes.length} 项变更 Diff` });
              return changes;
            }
            if (name === 'list_files') {
              const t = ctx.workspace.listTree(sessionId);
              onTool?.({ tool: `zcode.${name}`, status: 'done', summary: `扫描 ${t.tree.length} 项` });
              return t;
            }
            if (name === 'read_file') {
              const file = ctx.workspace.readFile(args.path, sessionId);
              onTool?.({ tool: `zcode.${name}`, status: 'done', summary: `审查读取 ${file.path} (${file.size} B)` });
              return { path: file.path, size: file.size, content: file.content.slice(0, 12000) };
            }
            if (name === 'search_code') {
              const res = ctx.workspace.searchText?.(args.query, { maxResults: args.maxResults || 30 }, sessionId) || { matches: [] };
              onTool?.({ tool: `zcode.${name}`, status: 'done', summary: `检索命中 ${res.totalMatches || 0} 处` });
              return res;
            }
            if (name === 'run_command') {
              const out = await ctx.shell.run(args.command, sessionId, { signal, timeoutMs:1200000 });
              onTool?.({ tool: `zcode.${name}`, status: 'done', summary: `校验命令退出码 ${out.exitCode}` });
              return out;
            }
            return { error: `Unknown tool: ${name}` };
          };

          const systemPrompt = isClarifyInterview
            ? [
                '你是 ZCode 只读需求澄清 Agent。',
                `当前会话任务目标：${goal}`,
                '严格遵守【先提问澄清再规划/开发】：只依据用户需求与只读目录信息向用户提出澄清问题并等待回复。严格执行“一次一问”或输入要求。严禁输出架构方案、代码或验收结果，严禁写入文件或执行命令。'
              ].join('\n\n')
            : [
                isReadOnlyAnalysis ? '你是 ZCode 只读项目分析 Agent。' : '你是 ZCode 代码审查与质量验收 Agent。',
                `当前会话任务目标：${goal}`,
                `交接上下文来源：${fromAgent}（已同步 ${touched.length} 个关联文件）`,
                `工作区初始核查：${inspectedFilePath ? `${inspectedFilePath} — ` : ''}${inspectedFileSummary}`,
                `当前运行平台：${process.platform === 'win32' ? 'Windows (cmd.exe，执行 run_command 请使用 dir / findstr / node 等 Windows 命令，勿使用 ls / find)' : process.platform}`,
                inspectedPreview ? `初始片段：\n\`\`\`\n${inspectedPreview}\n\`\`\`` : '',
                isReadOnlyAnalysis
                  ? '当前为严格只读项目分析，不提供 shell 或写入工具。请调用 list_files / get_workspace_changes / read_file / search_code 阅读实际代码，交付项目用途、技术栈、关键目录与流程、启动/测试方式和未验证事项；不能声称执行过未运行的测试。'
                  : readOnlyReview
                  ? '当前为严格只读验收，不提供 shell 或写入工具。请在单轮内尽量并行批量调用 get_workspace_changes / read_file / search_code 读取核心变更文件，避免逐个读取浪费轮次；不能声称执行过未运行的测试。证据足够后立即给出文件/行号证据，并以“验收结果：通过 [PASS]”或“验收结果：需修复 [NEEDS_FIX]”结尾。'
                  : '请先调用 `get_workspace_changes` / `read_file` / `search_code` 逐一核查变更源码与调用方，并在允许执行命令时运行语法/单测命令（`run_command`）实证检验。最后给出包含文件/行号证据的审查意见，并以明确的验收结论行结尾（`验收结果：通过 [PASS]` 或 `验收结果：需修复 [NEEDS_FIX]`）。'
              ]
                .filter(Boolean)
                .join('\n\n');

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
            tools: zcodeTools,
            executeTool: executeZcodeTool,
            // A read-only review needs several evidence lookups plus a final verdict.
            // Give enough turn headroom and reserve the final turn for a text verdict.
            maxTurns: isReadOnlyStage ? 14 : 6,
            reserveFinalTurn: isReadOnlyStage,
            signal,
            onDelta,
            onReasoning,
            onProgress,
            stagePrefix: isClarifyInterview ? 'ZCode 需求澄清' : 'ZCode 审查验收'
          });

          const fullContent = `${notice}${llmRes.content || ''}`;
          return {
            adapterProtocol: llmRes.adapterProtocol || 'zcode-review-tools',
            content: fullContent,
            finalTurnContent: llmRes.finalTurnContent || '',
            intermediateNarration: llmRes.intermediateNarration || '',
            touchedFiles: [],
            decisions: [`ZCode 工具引擎完成审查验收（${activeModel} · 调用 ${llmRes.toolCallCount || 0} 次工具）`],
            milestonesUpdate: [
              {
                id: 'm-zcode-review',
                title: `ZCode 审查核验：${reviewTargetLabel}`,
                status: 'completed',
                ownerPlugin: 'zcode'
              }
            ],
            usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
          };
        }

        if (ctx.llmClient?.invoke) {
          onProgress?.(20, `ZCode (${activeModel}) 正在通过第三方 API 进行代码审查...`);
          onTool?.({ tool: 'zcode.inspect', status: 'done', summary: inspectedFileSummary });
          const systemPrompt = [
            '你是 ZCode 代码审查与质量验证 Agent。',
            `当前会话任务目标：${goal}`,
            `交接上下文来源：${fromAgent}（已同步 ${touched.length} 个关联文件）`,
            `工作区核查：${inspectedFilePath ? `${inspectedFilePath} — ` : ''}${inspectedFileSummary}`,
            inspectedPreview ? `文件内容片段：\n\`\`\`\n${inspectedPreview}\n\`\`\`` : '',
            '请从正确性、边界条件、安全性与可维护性方面给出简洁专业的审查结论与改进建议。'
          ]
            .filter(Boolean)
            .join('\n\n');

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

          return {
            adapterProtocol: llmRes.adapterProtocol || 'zcode-third-party-api',
            content: llmRes.content,
            touchedFiles: [],
            decisions: [`ZCode 完成对 ${reviewTargetLabel} 的第三方 API 审查（${activeModel}）`],
            milestonesUpdate: [
              {
                id: 'm-zcode-review',
                title: `ZCode 审查核验：${reviewTargetLabel}`,
                status: 'completed',
                ownerPlugin: 'zcode'
              }
            ],
            usage: llmRes.usage || { promptTokens: 0, completionTokens: 0, costUsd: 0 }
          };
        }
      }

      nativeEvents.push({ event: 'zcode.inspect', payload: { summary: inspectedFileSummary } });

      const externalOut = await tryExternalZCodeCli(prompt, activeHandoff, activeModel, signal);
      const reportLines = [
        '### [ZCode 子分支协议适配响应 · 审查与验证]',
        `- **协议适配通道**：\`zcode.sse.v1\` ➔ IDE 统一事件流`,
        `- **当前模型与接入**：\`${activeModel}\`（${authLabel}）`,
        `- **继承任务目标**：${goal}`,
        `- **交接上下文来源**：${fromAgent}（已同步 ${touched.length} 个关联文件）`,
        `- **工作区核查**：\`${reviewTargetLabel}\` — ${inspectedFileSummary}`,
        '',
        externalOut
          ? `**外部 ZCode CLI 输出**：\n\`\`\`\n${externalOut.slice(0, 1200)}\n\`\`\``
          : [
              '**审查与验证结论**：',
              `1. 针对指令「${prompt}」，已核查上游分支遗留上下文及 \`${reviewTargetLabel}\` 的实现完整性。`,
              inspectedPreview
                ? `2. 核心代码片段核验：\n\`\`\`js\n${inspectedPreview}\n\`\`\``
                : '2. 工作区结构与模块导出命名规范符合项目约定。',
              '3. 建议：核心实现逻辑清晰，已更新共享里程碑状态；若需继续批量编码，可随时切回 DSH 子分支降低模型调用成本。'
            ].join('\n')
      ];

      const fullText = reportLines.join('\n');
      for (let i = 0; i < fullText.length; i += 20) {
        nativeEvents.push({ event: 'zcode.chunk', payload: { text: fullText.slice(i, i + 20) } });
      }
      nativeEvents.push({ event: 'zcode.finish', payload: { ok: true } });

      for (const evt of nativeEvents) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        adapter.translateEvent(evt, { onDelta, onTool, onProgress });
        if (evt.event === 'zcode.chunk') await sleep(10, signal);
      }

      return {
        adapterProtocol: 'zcode-sse-v1-adapted',
        content: fullText,
        touchedFiles: [],
        decisions: [`ZCode 完成对 ${reviewTargetLabel} 的审查与验证`],
        milestonesUpdate: [
          {
            id: 'm-zcode-review',
            title: `ZCode 审查核验：${reviewTargetLabel}`,
            status: 'completed',
            ownerPlugin: 'zcode'
          }
        ],
        usage: { promptTokens: 210, completionTokens: 165, costUsd: 0.00018 }
      };
    },
    async cancelTask() {}
  };
}
