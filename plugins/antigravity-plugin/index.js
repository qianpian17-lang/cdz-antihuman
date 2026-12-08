const PLUGIN_ID = 'antigravity';

function plannerPrompt(prompt, stageRole = 'single') {
  const isClarify = stageRole === 'clarify_interview';
  return [
    String(prompt || '').trim(),
    isClarify
      ? '本次运行固定为只读需求澄清：严格按要求仅提出澄清问题并等待用户回复，不要输出架构方案、文件清单或代码，不要改写、创建或删除文件，不要运行命令，不要请求切换到其他执行模式。'
      : '本次运行固定为只读规划：只检查当前工作区并输出方案、涉及文件和验证步骤。不要改写、创建或删除文件，不要运行命令，不要请求切换到其他执行模式。'
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function createPlugin(ctx) {
  let connected = false;
  let cachedCliInfo = null;
  let cachedCliProbeAt = 0;

  async function inspectCli() {
    if (cachedCliInfo && Date.now() - cachedCliProbeAt < 15000) return cachedCliInfo;
    cachedCliInfo = await ctx.agentCli.detect('');
    cachedCliProbeAt = Date.now();
    return cachedCliInfo;
  }

  return {
    async init() {},

    async connect() {
      connected = true;
    },

    async disconnect() {
      connected = false;
    },

    async isAvailable() {
      try {
        return Boolean((await inspectCli()).available);
      } catch {
        return false;
      }
    },

    async runTask({
      sessionId,
      prompt,
      stageRole = 'single',
      signal,
      onDelta,
      onReasoning,
      onTool,
      onProgress,
      onActivity
    }) {
      if (!connected) throw new Error('Google Antigravity CLI 插件尚未连接');
      if (stageRole === 'worker_exec') {
        throw new Error('Google Antigravity CLI 仅用于只读规划，不能作为编码执行子 Agent');
      }
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const cliInfo = await inspectCli();
      if (!cliInfo.available) {
        throw new Error(`未找到 Google Antigravity CLI（agy）。请先安装官方 CLI 并完成其自身登录：${cliInfo.error || '命令不可用'}`);
      }

      const command = cliInfo.resolvedPath || cliInfo.command || 'agy';
      const workspaceDir = ctx.workspace.getRootDir(sessionId);
      const isClarify = stageRole === 'clarify_interview';
      onProgress?.(
        10,
        isClarify
          ? `正在启动 Google Antigravity CLI 只读需求澄清 (${cliInfo.version || 'agy'})...`
          : `正在启动 Google Antigravity CLI 只读规划 (${cliInfo.version || 'agy'})...`
      );
      onTool?.({
        tool: 'antigravity.cli',
        status: 'running',
        args: { command, mode: isClarify ? 'clarify' : 'plan', workspaceDir, stageRole }
      });

      try {
        const result = await ctx.agentCli.run({
          command,
          cliArgs: '',
          sessionId,
          workspaceDir,
          prompt: plannerPrompt(prompt, stageRole),
          model: '',
          baseUrl: '',
          apiKey: '',
          apiProtocol: 'openai_chat',
          reasoningEffort: 'medium',
          sandboxMode: 'read-only',
          signal,
          onDelta,
          onReasoning,
          onTool,
          onProgress,
          onActivity
        });

        const content = String(result?.content || '').trim();
        if (!content) throw new Error('Google Antigravity CLI 未返回有效规划内容');

        onTool?.({
          tool: 'antigravity.cli',
          status: 'done',
          summary: isClarify ? 'Antigravity CLI 需求澄清提问完成；等待用户回复' : 'Antigravity CLI 只读规划完成；将交给下游编码 Agent'
        });

        return {
          adapterProtocol: 'antigravity-cli-headless-plan',
          content,
          touchedFiles: [],
          milestonesUpdate: [
            {
              id: `m-antigravity-${Date.now()}`,
              title: `${isClarify ? 'Antigravity 需求澄清' : 'Antigravity 只读规划'}：${String(prompt || '').slice(0, 36)}`,
              status: 'completed',
              ownerPlugin: PLUGIN_ID
            }
          ],
          usage: {
            promptTokens: Number(result?.usage?.promptTokens) || 0,
            completionTokens: Number(result?.usage?.completionTokens) || 0,
            costUsd: 0
          }
        };
      } catch (err) {
        onTool?.({
          tool: 'antigravity.cli',
          status: signal?.aborted || err?.name === 'AbortError' ? 'cancelled' : 'error',
          summary: String(err?.message || err).slice(0, 220)
        });
        throw err;
      }
    }
  };
}
