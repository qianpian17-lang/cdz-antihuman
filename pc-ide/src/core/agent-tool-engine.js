import {
  buildProtocolEndpoint,
  buildVisionFallbackNote,
  buildVisionUserPayload,
  invokeThirdPartyLlm,
  isVisionRejectedError,
  postJson
} from './llm-client.js';
import { normalizeApiProtocol, resolveProxyUrl } from './model-fetcher.js';
import { normalizeReasoningEffort } from '../config.js';
import {
  compactConversationHybrid,
  fitSingleRequestPrompt,
  parseContextOverflowError,
  resolveContextBudget,
  trimConversationToBudget,
  truncateTextToTokenBudget
} from './context-budget.js';

function isTransientNetworkError(err) {
  return /(socket hang up|econnreset|etimedout|fetch failed|other side closed|und_err_socket|epipe)/i.test(
    String(err?.message || err || '')
  );
}

async function postJsonWithTransientRetry(endpoint, { headers, body, signal, fetchImpl }, maxRetries = 1) {
  const backoffMs = [1200, 2500];
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const resp = await postJson(endpoint, { headers, body, signal, fetchImpl });
      if (resp && !resp.ok && (resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxRetries && !signal?.aborted) {
        try { await resp.text(); } catch {}
        await new Promise((r) => setTimeout(r, backoffMs[attempt] || 2500));
        continue;
      }
      return resp;
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || err?.name === 'AbortError' || !isTransientNetworkError(err) || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, backoffMs[attempt] || 2500));
    }
  }
  throw lastErr;
}

async function postAgentTurnWithOverflowRetry({
  protocol,
  endpoint,
  headers,
  signal,
  fetchImpl,
  effort,
  canDropEffort = effort !== 'off',
  hasVision = false,
  onVisionFallback = null,
  budget,
  budgetSummary,
  systemPrompt,
  items,
  existingSummary = '',
  getTrimmed,
  setTrimmed,
  onOverflowCompacted = null,
  makeRequestBody
}) {
  let resp = await postJsonWithTransientRetry(endpoint, { headers, body: makeRequestBody(canDropEffort), signal, fetchImpl });
  let errBody = '';

  if (!resp.ok && hasVision && (resp.status === 400 || resp.status === 422)) {
    errBody = await resp.text();
    if (isVisionRejectedError(resp.status, errBody)) {
      onVisionFallback?.();
      resp = await postJsonWithTransientRetry(endpoint, { headers, body: makeRequestBody(canDropEffort), signal, fetchImpl });
      errBody = '';
    }
  }

  if (!resp.ok && resp.status === 400 && canDropEffort) {
    errBody = await resp.text();
    const overflow = parseContextOverflowError(errBody);
    if (!overflow) {
      resp = await postJsonWithTransientRetry(endpoint, { headers, body: makeRequestBody(false), signal, fetchImpl });
      errBody = '';
    }
  }

  for (let overflowAttempt = 0; overflowAttempt < 2; overflowAttempt += 1) {
    if (resp.ok || (resp.status !== 400 && resp.status !== 413 && resp.status !== 422)) break;
    if (!errBody) errBody = await resp.text();
    const overflow = parseContextOverflowError(errBody);
    if (!overflow) break;

    if (overflow.reportedLimit && Number.isFinite(overflow.reportedLimit)) {
      budget.contextWindow = Math.min(budget.contextWindow, overflow.reportedLimit);
      budgetSummary.contextWindow = budget.contextWindow;
      budgetSummary.learnedContextWindow = overflow.reportedLimit;
    }

    const shrinkFactor = overflowAttempt === 0 ? 0.72 : 0.58;
    const targetMaxIn =
      overflowAttempt === 0 && overflow.reportedLimit
        ? Math.max(512, Math.min(Math.floor(budget.maxInputTokens * 0.72), Math.floor(overflow.reportedLimit * 0.72)))
        : Math.max(512, Math.floor(budget.maxInputTokens * shrinkFactor));
    budget.maxInputTokens = targetMaxIn;
    budgetSummary.maxInputTokens = targetMaxIn;

    const nextTrimmed = trimConversationToBudget(protocol, {
      systemPrompt,
      items,
      budget,
      existingSummary,
      forceAggressive: true
    });
    setTrimmed(nextTrimmed);
    if (Array.isArray(nextTrimmed.items) && nextTrimmed.items.length < items.length) {
      items.splice(0, items.length, ...nextTrimmed.items);
    }
    budgetSummary.compactedCount += 1;
    budgetSummary.lastLevel = 'L3';
    onOverflowCompacted?.(nextTrimmed, overflow.reportedLimit || null);
    resp = await postJsonWithTransientRetry(endpoint, { headers, body: makeRequestBody(false), signal, fetchImpl });
    errBody = '';
  }

  if (!resp.ok) {
    if (!errBody) errBody = await resp.text();
    throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
  }

  return { resp, trimmed: getTrimmed() };
}

function isCriticalControlError(err) {
  return err?.name === 'AbortError' || err?.code === 'PERMISSION_DENIED';
}

function buildUsage(promptTokens, completionTokens) {
  return {
    promptTokens,
    completionTokens,
    costUsd: null, costSource:'unknown'
  };
}

function buildToolLoopResult({ adapterProtocol, fullParts, turns, toolCallCount, contextBudget, usage }) {
  const cleanedParts = (Array.isArray(fullParts) ? fullParts : [])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  const finalTurnContent = cleanedParts.length > 0 ? cleanedParts[cleanedParts.length - 1] : '';
  const intermediateNarration = cleanedParts.length > 1 ? cleanedParts.slice(0, -1).join('\n\n') : '';
  return {
    adapterProtocol,
    content: fullParts.join('\n'),
    finalTurnContent,
    intermediateNarration,
    turns,
    toolCallCount,
    contextBudget,
    usage
  };
}

function buildMaxTurnsError({ maxTurns, fullParts, promptTokens, completionTokens }) {
  const error = new Error(`工具调用达到 ${maxTurns} 轮上限，任务尚未确认完成`);
  error.code = 'MAX_TURNS';
  error.terminationReason = 'max_turns';
  error.partialContent = fullParts.join('\n');
  error.usage = buildUsage(promptTokens, completionTokens);
  return error;
}

async function emitChunks(text, onDelta, chunkSize = 24, delayMs = 6) {
  if (!text || !onDelta) return;
  for (let i = 0; i < text.length; i += chunkSize) {
    onDelta(text.slice(i, i + chunkSize));
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

async function safeExecuteTool(executeTool, name, argsObj, maxToolResultTokens = 12000) {
  try {
    const out = await executeTool(name, argsObj);
    const rawStr = typeof out === 'string' ? out : JSON.stringify(out);
    return truncateTextToTokenBudget(rawStr, maxToolResultTokens, { label: `工具 ${name} 输出` });
  } catch (err) {
    if (isCriticalControlError(err)) throw err;
    return JSON.stringify({ ok: false, error: err?.message || String(err) });
  }
}

async function readOpenAiChatResponse({ resp, useStream, onDelta, onReasoning }) {
  let turnText = '';
  let pt = 0;
  let ct = 0;
  const toolCallsMap = new Map();

  const applyDelta = (evt) => {
    if (evt.usage) {
      pt += evt.usage.prompt_tokens || 0;
      ct += evt.usage.completion_tokens || 0;
    }
    const choice = evt.choices?.[0];
    const delta = choice?.delta || choice?.message;
    if (!delta) return;
    const rDelta = delta.reasoning_content || delta.reasoning;
    if (rDelta) {
      onReasoning?.(rDelta);
    }
    if (delta.content) {
      turnText += delta.content;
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

  const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
  const canStream = Boolean(useStream && resp.body?.getReader && !contentType.includes('application/json'));

  if (canStream) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const consumeLines = (lines) => {
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;
        try {
          applyDelta(JSON.parse(payloadStr));
        } catch {
          // ignore partial JSON
        }
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) consumeLines(buffer.split('\n'));
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      consumeLines(lines);
    }
  } else {
    const json = await resp.json();
    const choiceMsg = json.choices?.[0]?.message;
    const rText = choiceMsg?.reasoning_content || choiceMsg?.reasoning || '';
    if (rText) onReasoning?.(rText);
    if (choiceMsg?.content) {
      turnText = choiceMsg.content;
      await emitChunks(turnText, onDelta);
    }
    if (Array.isArray(choiceMsg?.tool_calls)) {
      choiceMsg.tool_calls.forEach((tc, idx) => {
        toolCallsMap.set(idx, {
          id: tc.id || `call_${idx}`,
          type: 'function',
          function: {
            name: tc.function?.name || '',
            arguments: typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments || {})
          }
        });
      });
    }
    pt += json.usage?.prompt_tokens || 0;
    ct += json.usage?.completion_tokens || 0;
  }

  return {
    turnText,
    toolCalls: [...toolCallsMap.values()],
    promptTokens: pt,
    completionTokens: ct
  };
}

const FINAL_TURN_CONVERGENCE_NOTE =
  '【最后一轮收敛提示】工具调研轮次已用完，本轮禁止再调用任何工具。请立即基于已读取的文件与证据直接输出完整最终结论（简明概括已落地/核验的粗略实现方案与结论，勿重复读取或截断过程独白；若为代码验收，请务必以“验收结果：通过 [PASS]”或“验收结果：需修复 [NEEDS_FIX]”结尾）。';

/**
 * Unified multi-turn tool-calling engine across OpenAI Chat, OpenAI Responses,
 * Anthropic Messages, and Gemini Native protocols.
 */
export async function runAgentToolLoop({
  baseUrl,
  apiKey = '',
  model,
  apiProtocol = 'openai_chat',
  protocol = null,
  reasoningEffort = 'medium',
  contextWindow = null,
  maxOutputTokens = null,
  systemPrompt = '',
  prompt = '',
  userPrompt = null,
  images = [],
  tools = [],
  executeTool,
  maxTurns = 6,
  reserveFinalTurn = false,
  signal = null,
  onDelta = null,
  onReasoning = null,
  onProgress = null,
  fetchImpl = null,
  summarizeImpl = null,
  stagePrefix = 'Agent'
}) {
  const cleanKey = String(apiKey || '').trim();
  const proto = normalizeApiProtocol(protocol || apiProtocol);
  const effort = normalizeReasoningEffort(reasoningEffort);
  const safeMaxTurns = Math.max(1, Math.min(16, Number(maxTurns) || 6));
  const reserveConclusionTurn = Boolean(reserveFinalTurn);
  let activeImages = Array.isArray(images) ? images.filter((i) => i && i.base64 && i.mimeType) : [];
  const normalizedTools = (Array.isArray(tools) ? tools : [])
    .map((t) => (t?.type === 'function' && t?.function ? t.function : t))
    .filter((t) => t && t.name);

  const budget = resolveContextBudget({
    model,
    contextWindow,
    maxOutputTokens,
    reasoningEffort: effort,
    tools: normalizedTools
  });
  const fittedInitial = fitSingleRequestPrompt({
    systemPrompt,
    prompt: userPrompt !== null ? userPrompt : prompt,
    budget
  });
  const safeSystemPrompt = fittedInitial.systemPrompt;
  let safePrompt = fittedInitial.prompt;
  const budgetSummary = {
    contextWindow: budget.contextWindow,
    maxInputTokens: budget.maxInputTokens,
    outputReserve: budget.outputReserve,
    compactedCount: 0,
    lastLevel: null,
    learnedContextWindow: null,
    lastInputTokens: 0
  };
  let workingMemorySummary = '';

  const effectiveSummarizeImpl =
    typeof summarizeImpl === 'function'
      ? summarizeImpl
      : !fetchImpl && baseUrl && model
      ? async ({ transcript, existingSummary, maxTokens, signal: sumSignal }) => {
          const res = await invokeThirdPartyLlm({
            baseUrl,
            apiKey: cleanKey,
            apiProtocol: proto,
            model,
            contextWindow: budget.contextWindow,
            maxOutputTokens: Math.min(1800, Math.max(320, maxTokens || 1200)),
            reasoningEffort: 'low',
            systemPrompt:
              '你是高精度任务上下文压缩器。请把已执行历史浓缩为 5 个极简要点（1. 原始目标与约束 2. 已创建或修改的文件路径 3. 关键技术决策 4. 已验证结果与报错 5. 剩余待办），严禁编造未出现的路径或结论。',
            prompt: `${existingSummary ? `已有工作记忆:\n${existingSummary}\n\n` : ''}新增待压缩执行流水:\n${transcript}`,
            signal: sumSignal
          });
          return res?.content || '';
        }
      : null;

  const formatWinShort = (n) => {
    const num = Number(n) || 0;
    if (num >= 1000000) return `${Math.round(num / 100000) / 10}M`;
    if (num >= 1000) return `${Math.round(num / 1000)}K`;
    return String(num);
  };

  const buildUsageMeta = (usedTokens, level = null, summarySource = 'none', note = '') => ({
    contextUsage: {
      usedTokens: Math.max(0, Math.round(Number(usedTokens) || 0)),
      maxInputTokens: budget.maxInputTokens,
      contextWindow: budget.contextWindow,
      ratio: Number(((Number(usedTokens) || 0) / Math.max(1, budget.contextWindow)).toFixed(4)),
      level: level || budgetSummary.lastLevel || null,
      compactedCount: budgetSummary.compactedCount,
      summarySource,
      note
    }
  });

  const prepareTurnContext = async (protocolName, items, turn, label) => {
    const trimmed = await compactConversationHybrid(protocolName, {
      systemPrompt: safeSystemPrompt,
      items,
      budget,
      existingSummary: workingMemorySummary,
      summarizeImpl: effectiveSummarizeImpl,
      signal
    });
    if (trimmed.workingMemorySummary) {
      workingMemorySummary = trimmed.workingMemorySummary;
    }
    if (Array.isArray(trimmed.mutatedItems)) {
      items.splice(0, items.length, ...trimmed.mutatedItems);
    }
    let note = '';
    if (trimmed.compacted) {
      budgetSummary.compactedCount += 1;
      budgetSummary.lastLevel = trimmed.compactionLevel || 'L1';
      const pct = Math.min(99, Math.round((trimmed.estimatedInputTokens / Math.max(1, budget.maxInputTokens)) * 100));
      if (trimmed.compactionLevel === 'L1') {
        note = `L1 上下文达 ${pct}% 水位，已自动折叠早期工具输出`;
      } else if (trimmed.compactionLevel === 'L3') {
        note = `L3 上下文接近极限，已执行强力压缩并保留工作记忆`;
      } else {
        note =
          trimmed.summarySource === 'llm'
            ? `L2 上下文达高水位，已生成模型工作记忆摘要保留关键进展`
            : `L2 上下文达高水位，已提取结构化工作记忆保留文件与进展`;
      }
    }
    budgetSummary.lastInputTokens = trimmed.estimatedInputTokens;
    onProgress?.(
      Math.min(90, 20 + turn * 12),
      label,
      buildUsageMeta(trimmed.estimatedInputTokens, trimmed.compactionLevel, trimmed.summarySource, note)
    );
    return trimmed;
  };

  const notifyOverflowCompacted = (pct, label, nextTrimmed, reportedLimit) => {
    if (nextTrimmed?.workingMemorySummary) {
      workingMemorySummary = nextTrimmed.workingMemorySummary;
    }
    budgetSummary.lastInputTokens = nextTrimmed?.estimatedInputTokens || budgetSummary.lastInputTokens;
    const limitNote = reportedLimit ? `（已自适应模型上限 ${formatWinShort(reportedLimit)}）` : '';
    onProgress?.(
      pct,
      label,
      buildUsageMeta(
        budgetSummary.lastInputTokens,
        'L3',
        'local',
        `L3 上下文触及窗口上限，已自动二次压缩重试${limitNote}`
      )
    );
  };

  let totalPt = 0;
  let totalCt = 0;
  let toolCallCount = 0;
  const fullParts = [];
  try {

  if (proto === 'anthropic') {
    const endpoint = buildProtocolEndpoint(baseUrl, '/v1/messages', '/messages');
    const anthropicTools = normalizedTools.map((t) => ({
      name: t.name,
      description: t.description || '',
      input_schema: t.parameters || { type: 'object', properties: {} }
    }));
    const messages = [{ role: 'user', content: buildVisionUserPayload('anthropic', safePrompt, activeImages) }];
    const headers = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(cleanKey ? { 'x-api-key': cleanKey, Authorization: `Bearer ${cleanKey}` } : {})
    };

    for (let turn = 0; turn < safeMaxTurns; turn += 1) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const turnPct = Math.min(90, 20 + turn * 12);
      const turnLabel = `${stagePrefix} 推理轮次 #${turn + 1} (${model})...`;
      const allowTools = !reserveConclusionTurn || turn < safeMaxTurns - 1;
      if (!allowTools && turn > 0 && toolCallCount > 0) {
        const lastMsg = messages[messages.length - 1];
        if (lastMsg?.role === 'user' && Array.isArray(lastMsg.content)) {
          lastMsg.content.push({ type: 'text', text: FINAL_TURN_CONVERGENCE_NOTE });
        } else {
          messages.push({ role: 'user', content: FINAL_TURN_CONVERGENCE_NOTE });
        }
      }
      let trimmed = await prepareTurnContext('anthropic', messages, turn, turnLabel);

      const makeBody = (withThinking) => {
        const body = {
          model,
          ...(trimmed.systemPrompt ? { system: trimmed.systemPrompt } : {}),
          messages: trimmed.items,
          ...(allowTools && anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
          max_tokens: budget.outputReserve
        };
        if (withThinking && effort !== 'off' && budget.thinkingBudget > 0) {
          body.thinking = { type: 'enabled', budget_tokens: budget.thinkingBudget };
        }
        return body;
      };

      const { resp } = await postAgentTurnWithOverflowRetry({
        protocol: 'anthropic',
        endpoint,
        headers,
        signal,
        fetchImpl,
        effort,
        canDropEffort: effort !== 'off' && budget.thinkingBudget > 0,
        hasVision: activeImages.length > 0,
        onVisionFallback: () => {
          const imgs = activeImages;
          activeImages = [];
          safePrompt = `${safePrompt}${buildVisionFallbackNote(imgs)}`;
          messages[0] = { role: 'user', content: safePrompt };
          trimmed = trimConversationToBudget('anthropic', {
            systemPrompt: safeSystemPrompt,
            items: messages,
            budget,
            existingSummary: workingMemorySummary
          });
        },
        budget,
        budgetSummary,
        systemPrompt: safeSystemPrompt,
        items: messages,
        existingSummary: workingMemorySummary,
        getTrimmed: () => trimmed,
        setTrimmed: (next) => {
          trimmed = next;
        },
        onOverflowCompacted: (nextTrimmed, reportedLimit) =>
          notifyOverflowCompacted(turnPct, turnLabel, nextTrimmed, reportedLimit),
        makeRequestBody: makeBody
      });
      const json = await resp.json();
      const turnInTokens = json.usage?.input_tokens || 0;
      totalPt += turnInTokens;
      totalCt += json.usage?.output_tokens || 0;
      if (turnInTokens > 0) {
        budgetSummary.lastInputTokens = turnInTokens;
        onProgress?.(turnPct, turnLabel, buildUsageMeta(turnInTokens, trimmed.compactionLevel, trimmed.summarySource));
      }

      const blocks = Array.isArray(json.content) ? json.content : [];
      const thinkingTurn = blocks.filter((b) => b?.type === 'thinking' && b.thinking).map((b) => b.thinking).join('\n');
      if (thinkingTurn) onReasoning?.(thinkingTurn);
      const textTurn = blocks.filter((b) => b?.type === 'text' && b.text).map((b) => b.text).join('\n');
      if (textTurn) {
        const sep = fullParts.length > 0 ? '\n' : '';
        fullParts.push(textTurn);
        await emitChunks(`${sep}${textTurn}`, onDelta);
      }

      const toolUses = blocks.filter((b) => b?.type === 'tool_use');
      if (toolUses.length === 0) {
        return buildToolLoopResult({
          adapterProtocol: 'agent-anthropic-tools',
          fullParts,
          turns: turn + 1,
          toolCallCount,
          contextBudget: budgetSummary,
          usage: buildUsage(totalPt, totalCt)
        });
      }

      if (!allowTools) {
        throw buildMaxTurnsError({
          maxTurns: safeMaxTurns,
          fullParts,
          promptTokens: totalPt,
          completionTokens: totalCt
        });
      }

      messages.push({ role: 'assistant', content: blocks });
      const resultBlocks = [];
      for (const tu of toolUses) {
        toolCallCount += 1;
        const resultStr = await safeExecuteTool(executeTool, tu.name, tu.input || {}, budget.maxSingleToolResultTokens);
        resultBlocks.push({ type: 'tool_result', tool_use_id: tu.id, content: resultStr });
      }
      messages.push({ role: 'user', content: resultBlocks });
    }

    throw buildMaxTurnsError({ maxTurns: safeMaxTurns, fullParts, promptTokens: totalPt, completionTokens: totalCt });
  }

  if (proto === 'gemini') {
    const cleanModel = encodeURIComponent(String(model || '').replace(/^models\//, ''));
    const endpoint = buildProtocolEndpoint(
      baseUrl,
      `/v1beta/models/${cleanModel}:generateContent`,
      `/models/${cleanModel}:generateContent`
    );
    const geminiTools = normalizedTools.length
      ? [{ functionDeclarations: normalizedTools.map((t) => ({ name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } })) }]
      : undefined;
    const contents = [{ role: 'user', parts: buildVisionUserPayload('gemini', safePrompt, activeImages) }];
    const headers = {
      'Content-Type': 'application/json',
      ...(cleanKey ? { 'x-goog-api-key': cleanKey, Authorization: `Bearer ${cleanKey}` } : {})
    };

    for (let turn = 0; turn < safeMaxTurns; turn += 1) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const turnPct = Math.min(90, 20 + turn * 12);
      const turnLabel = `${stagePrefix} Gemini 推理轮次 #${turn + 1} (${model})...`;
      const allowTools = !reserveConclusionTurn || turn < safeMaxTurns - 1;
      if (!allowTools && turn > 0 && toolCallCount > 0) {
        const lastContent = contents[contents.length - 1];
        if (lastContent?.role === 'user' && Array.isArray(lastContent.parts)) {
          lastContent.parts.push({ text: FINAL_TURN_CONVERGENCE_NOTE });
        } else {
          contents.push({ role: 'user', parts: [{ text: FINAL_TURN_CONVERGENCE_NOTE }] });
        }
      }
      let trimmed = await prepareTurnContext('gemini', contents, turn, turnLabel);

      const makeGeminiBody = () => ({
        ...(trimmed.systemPrompt ? { systemInstruction: { parts: [{ text: trimmed.systemPrompt }] } } : {}),
        contents: trimmed.items,
        ...(allowTools && geminiTools ? { tools: geminiTools } : {}),
        generationConfig: { maxOutputTokens: budget.outputReserve }
      });
      const { resp } = await postAgentTurnWithOverflowRetry({
        protocol: 'gemini',
        endpoint,
        headers,
        signal,
        fetchImpl,
        effort,
        canDropEffort: false,
        hasVision: activeImages.length > 0,
        onVisionFallback: () => {
          const imgs = activeImages;
          activeImages = [];
          safePrompt = `${safePrompt}${buildVisionFallbackNote(imgs)}`;
          contents[0] = { role: 'user', parts: [{ text: safePrompt }] };
          trimmed = trimConversationToBudget('gemini', {
            systemPrompt: safeSystemPrompt,
            items: contents,
            budget,
            existingSummary: workingMemorySummary
          });
        },
        budget,
        budgetSummary,
        systemPrompt: safeSystemPrompt,
        items: contents,
        existingSummary: workingMemorySummary,
        getTrimmed: () => trimmed,
        setTrimmed: (next) => {
          trimmed = next;
        },
        onOverflowCompacted: (nextTrimmed, reportedLimit) =>
          notifyOverflowCompacted(turnPct, turnLabel, nextTrimmed, reportedLimit),
        makeRequestBody: makeGeminiBody
      });
      const json = await resp.json();
      const turnInTokens = json.usageMetadata?.promptTokenCount || 0;
      totalPt += turnInTokens;
      totalCt += json.usageMetadata?.candidatesTokenCount || 0;
      if (turnInTokens > 0) {
        budgetSummary.lastInputTokens = turnInTokens;
        onProgress?.(turnPct, turnLabel, buildUsageMeta(turnInTokens, trimmed.compactionLevel, trimmed.summarySource));
      }

      const parts = json.candidates?.[0]?.content?.parts || [];
      const textTurn = parts.filter((p) => typeof p?.text === 'string' && p.text).map((p) => p.text).join('\n');
      if (textTurn) {
        const sep = fullParts.length > 0 ? '\n' : '';
        fullParts.push(textTurn);
        await emitChunks(`${sep}${textTurn}`, onDelta);
      }

      const fnCalls = parts.filter((p) => p?.functionCall?.name);
      if (fnCalls.length === 0) {
        return buildToolLoopResult({
          adapterProtocol: 'agent-gemini-tools',
          fullParts,
          turns: turn + 1,
          toolCallCount,
          contextBudget: budgetSummary,
          usage: buildUsage(totalPt, totalCt)
        });
      }

      if (!allowTools) {
        throw buildMaxTurnsError({
          maxTurns: safeMaxTurns,
          fullParts,
          promptTokens: totalPt,
          completionTokens: totalCt
        });
      }

      contents.push({ role: 'model', parts });
      const responseParts = [];
      for (const p of fnCalls) {
        toolCallCount += 1;
        const resultStr = await safeExecuteTool(executeTool, p.functionCall.name, p.functionCall.args || {}, budget.maxSingleToolResultTokens);
        responseParts.push({
          functionResponse: {
            name: p.functionCall.name,
            response: { result: resultStr }
          }
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    throw buildMaxTurnsError({ maxTurns: safeMaxTurns, fullParts, promptTokens: totalPt, completionTokens: totalCt });
  }

  if (proto === 'openai_responses') {
    const endpoint = buildProtocolEndpoint(baseUrl, '/v1/responses', '/responses');
    const respTools = normalizedTools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} }
    }));
    const inputItems = [{ role: 'user', content: buildVisionUserPayload('openai_responses', safePrompt, activeImages) }];
    const headers = {
      'Content-Type': 'application/json',
      ...(cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {})
    };

    for (let turn = 0; turn < safeMaxTurns; turn += 1) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const turnPct = Math.min(90, 20 + turn * 12);
      const turnLabel = `${stagePrefix} Responses 轮次 #${turn + 1} (${model})...`;
      const allowTools = !reserveConclusionTurn || turn < safeMaxTurns - 1;
      if (!allowTools && turn > 0 && toolCallCount > 0) {
        inputItems.push({ role: 'user', content: FINAL_TURN_CONVERGENCE_NOTE });
      }
      let trimmed = await prepareTurnContext('openai_responses', inputItems, turn, turnLabel);

      const makeBody = (withReasoning) => {
        const body = {
          model,
          ...(trimmed.systemPrompt ? { instructions: trimmed.systemPrompt } : {}),
          input: trimmed.items,
          ...(allowTools && respTools.length > 0 ? { tools: respTools } : {}),
          max_output_tokens: budget.outputReserve
        };
        if (withReasoning && effort !== 'off') body.reasoning = { effort };
        return body;
      };

      const { resp } = await postAgentTurnWithOverflowRetry({
        protocol: 'openai_responses',
        endpoint,
        headers,
        signal,
        fetchImpl,
        effort,
        hasVision: activeImages.length > 0,
        onVisionFallback: () => {
          const imgs = activeImages;
          activeImages = [];
          safePrompt = `${safePrompt}${buildVisionFallbackNote(imgs)}`;
          inputItems[0] = { role: 'user', content: safePrompt };
          trimmed = trimConversationToBudget('openai_responses', {
            systemPrompt: safeSystemPrompt,
            items: inputItems,
            budget,
            existingSummary: workingMemorySummary
          });
        },
        budget,
        budgetSummary,
        systemPrompt: safeSystemPrompt,
        items: inputItems,
        existingSummary: workingMemorySummary,
        getTrimmed: () => trimmed,
        setTrimmed: (next) => {
          trimmed = next;
        },
        onOverflowCompacted: (nextTrimmed, reportedLimit) =>
          notifyOverflowCompacted(turnPct, turnLabel, nextTrimmed, reportedLimit),
        makeRequestBody: makeBody
      });
      const json = await resp.json();
      const turnInTokens = json.usage?.input_tokens || 0;
      totalPt += turnInTokens;
      totalCt += json.usage?.output_tokens || 0;
      if (turnInTokens > 0) {
        budgetSummary.lastInputTokens = turnInTokens;
        onProgress?.(turnPct, turnLabel, buildUsageMeta(turnInTokens, trimmed.compactionLevel, trimmed.summarySource));
      }

      const outputItems = Array.isArray(json.output) ? json.output : [];
      let textTurn = json.output_text || '';
      if (!textTurn) {
        textTurn = outputItems
          .filter((o) => o?.type === 'message')
          .flatMap((o) => o?.content || [])
          .map((c) => c?.text || '')
          .filter(Boolean)
          .join('\n');
      }
      if (textTurn) {
        const sep = fullParts.length > 0 ? '\n' : '';
        fullParts.push(textTurn);
        await emitChunks(`${sep}${textTurn}`, onDelta);
      }

      const fnCalls = outputItems.filter((o) => o?.type === 'function_call' && o.name);
      if (fnCalls.length === 0) {
        return buildToolLoopResult({
          adapterProtocol: 'agent-openai-responses-tools',
          fullParts,
          turns: turn + 1,
          toolCallCount,
          contextBudget: budgetSummary,
          usage: buildUsage(totalPt, totalCt)
        });
      }

      if (!allowTools) {
        throw buildMaxTurnsError({
          maxTurns: safeMaxTurns,
          fullParts,
          promptTokens: totalPt,
          completionTokens: totalCt
        });
      }

      for (const item of outputItems) {
        inputItems.push(item);
      }
      for (const fc of fnCalls) {
        toolCallCount += 1;
        let parsedArgs = {};
        try {
          parsedArgs = typeof fc.arguments === 'string' ? JSON.parse(fc.arguments || '{}') : fc.arguments || {};
        } catch {
          parsedArgs = {};
        }
        const resultStr = await safeExecuteTool(executeTool, fc.name, parsedArgs, budget.maxSingleToolResultTokens);
        inputItems.push({
          type: 'function_call_output',
          call_id: fc.call_id || fc.id,
          output: resultStr
        });
      }
    }

    throw Object.assign(new Error('工具调用达到轮数上限，任务尚未确认完成'), { code:'MAX_TURNS', terminationReason:'max_turns', partialContent:fullParts.join('\n'), usage:buildUsage(totalPt,totalCt) });
  }

  // Default: openai_chat
  const chatEndpoint = buildProtocolEndpoint(baseUrl, '/v1/chat/completions', '/chat/completions');
  const chatTools = normalizedTools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} }
    }
  }));
  const messages = [];
  if (safeSystemPrompt) messages.push({ role: 'system', content: safeSystemPrompt });
  const chatUserIdx = messages.length;
  messages.push({ role: 'user', content: buildVisionUserPayload('openai_chat', safePrompt, activeImages) });
  const headers = {
    'Content-Type': 'application/json',
    ...(cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {})
  };
  const useStream = true;

  for (let turn = 0; turn < safeMaxTurns; turn += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const turnPct = Math.min(90, 20 + turn * 12);
    const turnLabel = `${stagePrefix} 推理轮次 #${turn + 1} (${model})...`;
    const allowTools = !reserveConclusionTurn || turn < safeMaxTurns - 1;
    if (!allowTools && turn > 0 && toolCallCount > 0) {
      messages.push({ role: 'user', content: FINAL_TURN_CONVERGENCE_NOTE });
    }
    let trimmed = await prepareTurnContext('openai_chat', messages, turn, turnLabel);

    const makeChatBody = (includeEffort) => {
      const body = {
        model,
        messages: trimmed.items,
        ...(allowTools && chatTools.length > 0 ? { tools: chatTools } : {}),
        max_tokens: budget.outputReserve,
        stream: useStream
      };
      if (useStream) body.stream_options = { include_usage: true };
      if (includeEffort && effort !== 'off') body.reasoning_effort = effort;
      return body;
    };

    let turnText = '';
    let toolCalls = [];
    let promptTokens = 0;
    let completionTokens = 0;
    for (let streamAttempt = 0; streamAttempt < 2; streamAttempt += 1) {
      const { resp } = await postAgentTurnWithOverflowRetry({
        protocol: 'openai_chat',
        endpoint: chatEndpoint,
        headers,
        signal,
        fetchImpl,
        effort,
        hasVision: activeImages.length > 0,
        onVisionFallback: () => {
          const imgs = activeImages;
          activeImages = [];
          safePrompt = `${safePrompt}${buildVisionFallbackNote(imgs)}`;
          messages[chatUserIdx] = { role: 'user', content: safePrompt };
          trimmed = trimConversationToBudget('openai_chat', {
            systemPrompt: safeSystemPrompt,
            items: messages,
            budget,
            existingSummary: workingMemorySummary
          });
        },
        budget,
        budgetSummary,
        systemPrompt: safeSystemPrompt,
        items: messages,
        existingSummary: workingMemorySummary,
        getTrimmed: () => trimmed,
        setTrimmed: (next) => {
          trimmed = next;
        },
        onOverflowCompacted: (nextTrimmed, reportedLimit) =>
          notifyOverflowCompacted(turnPct, turnLabel, nextTrimmed, reportedLimit),
        makeRequestBody: makeChatBody
      });

      let turnTextStartEmitted = false;
      let streamedAnyChunk = false;
      try {
        const readOut = await readOpenAiChatResponse({
          resp,
          useStream,
          onReasoning: (r) => {
            streamedAnyChunk = true;
            onReasoning?.(r);
          },
          onDelta: (d) => {
            streamedAnyChunk = true;
            if (turn > 0 && fullParts.length > 0 && !turnTextStartEmitted) {
              turnTextStartEmitted = true;
              onDelta?.('\n');
            }
            onDelta?.(d);
          }
        });
        turnText = readOut.turnText;
        toolCalls = readOut.toolCalls;
        promptTokens = readOut.promptTokens;
        completionTokens = readOut.completionTokens;
        break;
      } catch (streamErr) {
        if (
          streamAttempt === 0 &&
          !streamedAnyChunk &&
          !signal?.aborted &&
          streamErr?.name !== 'AbortError' &&
          /(terminated|socket hang up|econnreset|other side closed|und_err_socket|etimedout)/i.test(
            String(streamErr?.message || streamErr || '')
          )
        ) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        throw streamErr;
      }
    }
    totalPt += promptTokens;
    totalCt += completionTokens;
    if (promptTokens > 0) {
      budgetSummary.lastInputTokens = promptTokens;
      onProgress?.(turnPct, turnLabel, buildUsageMeta(promptTokens, trimmed.compactionLevel, trimmed.summarySource));
    }
    if (turnText) fullParts.push(turnText);

    if (toolCalls.length === 0) {
      return buildToolLoopResult({
        adapterProtocol: 'agent-openai-chat-tools',
        fullParts,
        turns: turn + 1,
        toolCallCount,
        contextBudget: budgetSummary,
        usage: buildUsage(totalPt, totalCt)
      });
    }

    if (!allowTools) {
      throw buildMaxTurnsError({
        maxTurns: safeMaxTurns,
        fullParts,
        promptTokens: totalPt,
        completionTokens: totalCt
      });
    }

    messages.push({
      role: 'assistant',
      content: turnText || null,
      tool_calls: toolCalls
    });
    for (const tc of toolCalls) {
      toolCallCount += 1;
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(tc.function.arguments || '{}');
      } catch {
        parsedArgs = {};
      }
      const resultStr = await safeExecuteTool(executeTool, tc.function.name, parsedArgs, budget.maxSingleToolResultTokens);
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: resultStr
      });
    }
  }

  throw buildMaxTurnsError({ maxTurns: safeMaxTurns, fullParts, promptTokens: totalPt, completionTokens: totalCt });
  } catch(error) {
    if(!error.usage)error.usage={...buildUsage(totalPt,totalCt),partial:true};
    if(!error.partialContent)error.partialContent=fullParts.join('\n');
    throw error;
  }
}
