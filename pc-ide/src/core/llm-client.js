import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { normalizeApiProtocol, normalizeBaseUrl, resolveProxyUrl } from './model-fetcher.js';
import { fitSingleRequestPrompt, parseContextOverflowError, resolveContextBudget } from './context-budget.js';

export function buildVisionUserPayload(proto, text, images = []) {
  const validImages = Array.isArray(images)
    ? images.filter((img) => img && img.base64 && img.mimeType)
    : [];
  const baseText = String(text || '');
  if (validImages.length === 0) {
    if (proto === 'gemini') return [{ text: baseText }];
    return baseText;
  }

  if (proto === 'anthropic') {
    const blocks = [{ type: 'text', text: baseText }];
    for (const img of validImages) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.base64
        }
      });
    }
    return blocks;
  }

  if (proto === 'gemini') {
    const parts = [{ text: baseText }];
    for (const img of validImages) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64
        }
      });
    }
    return parts;
  }

  if (proto === 'openai_responses') {
    const content = [{ type: 'input_text', text: baseText }];
    for (const img of validImages) {
      content.push({
        type: 'input_image',
        image_url: `data:${img.mimeType};base64,${img.base64}`
      });
    }
    return content;
  }

  // Default: openai_chat
  const content = [{ type: 'text', text: baseText }];
  for (const img of validImages) {
    content.push({
      type: 'image_url',
      image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
    });
  }
  return content;
}

export function isVisionRejectedError(status, errBody = '') {
  if (status !== 400 && status !== 422) return false;
  const s = String(errBody || '').toLowerCase();
  return (
    s.includes('image_url') ||
    s.includes('input_image') ||
    s.includes('multimodal') ||
    s.includes('vision') ||
    s.includes('does not support image') ||
    s.includes('image is not supported') ||
    s.includes('images are not supported') ||
    s.includes('expected a string') ||
    s.includes('unknown variant')
  );
}

export function buildVisionFallbackNote(images = []) {
  const valid = Array.isArray(images) ? images.filter((i) => i?.absPath || i?.name) : [];
  if (valid.length === 0) return '';
  return `\n\n[注：当前模型接口不支持直接图像多模态输入，已自动转为文本模式；本地图片路径如下：\n${valid
    .map((i) => `- ${i.name || 'image'}: ${i.absPath || ''}`)
    .join('\n')}\n]`;
}

async function postWithOverflowRetry({
  endpoint,
  headers,
  signal,
  fetchImpl,
  budget,
  systemPrompt,
  prompt,
  effort,
  hasImages = false,
  makeRequestBody,
  onShrink,
  onVisionFallback,
  onProgress,
  model
}) {
  let allowImages = Boolean(hasImages);
  let resp = await postJson(endpoint, { headers, body: makeRequestBody(effort !== 'off', allowImages), signal, fetchImpl });
  let errBody = '';

  if (!resp.ok && allowImages && (resp.status === 400 || resp.status === 422)) {
    errBody = await resp.text();
    if (isVisionRejectedError(resp.status, errBody)) {
      allowImages = false;
      onVisionFallback?.();
      onProgress?.(27, `当前模型不支持直接看图，自动降级为纯文本重试 (${model})...`);
      resp = await postJson(endpoint, { headers, body: makeRequestBody(effort !== 'off', false), signal, fetchImpl });
      errBody = '';
    }
  }

  if (!resp.ok && resp.status === 400 && effort !== 'off') {
    if (!errBody) errBody = await resp.text();
    const overflow = parseContextOverflowError(errBody);
    if (!overflow) {
      resp = await postJson(endpoint, { headers, body: makeRequestBody(false, allowImages), signal, fetchImpl });
      errBody = '';
    }
  }

  if (!resp.ok && (resp.status === 400 || resp.status === 413)) {
    if (!errBody) errBody = await resp.text();
    const overflow = parseContextOverflowError(errBody);
    if (overflow) {
      const targetMaxIn = overflow.reportedLimit
        ? Math.max(512, Math.min(Math.floor(budget.maxInputTokens * 0.75), Math.floor(overflow.reportedLimit * 0.72)))
        : Math.max(512, Math.floor(budget.maxInputTokens * 0.62));
      const refitted = fitSingleRequestPrompt({
        systemPrompt,
        prompt,
        budget: { ...budget, maxInputTokens: targetMaxIn }
      });
      onShrink?.(refitted);
      onProgress?.(28, `上下文超限，正在自动收缩后单次重试 (${model})...`);
      resp = await postJson(endpoint, { headers, body: makeRequestBody(false, allowImages), signal, fetchImpl });
      errBody = '';
    }
  }

  if (!resp.ok) {
    if (!errBody) errBody = await resp.text();
    throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
  }

  return resp;
}

export function buildProtocolEndpoint(baseUrl, pathWithVersion, pathNoVersion) {
  const clean = normalizeBaseUrl(baseUrl).replace(/\/+$/, '');
  if (/\/(v\d+(?:beta)?)$/i.test(clean)) {
    return `${clean}${pathNoVersion}`;
  }
  return `${clean}${pathWithVersion}`;
}

function postViaHttpProxy(urlStr, { headers, bodyStr, timeoutMs, proxyUrl, signal = null, expectStream = false }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const target = new URL(urlStr);
    const proxy = new URL(proxyUrl);
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const proxyLib = proxy.protocol === 'https:' ? https : http;
    const proxyAuth =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username || '')}:${decodeURIComponent(proxy.password || '')}`).toString('base64')}`
        : null;
    const reqHeaders = {
      Accept: expectStream ? 'text/event-stream, application/json' : 'application/json',
      'User-Agent': 'DSH-IDE/1.0',
      'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
      ...headers
    };

    let activeReq = null;
    let activeSocket = null;
    let activeResp = null;
    let headersReceived = false;
    let settled = false;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      const err = new DOMException('Aborted', 'AbortError');
      try { activeResp?.destroy(err); } catch {}
      try { activeReq?.destroy(err); } catch {}
      try { activeSocket?.destroy(); } catch {}
      doneErr(err);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const doneErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const doneOk = (res, keepAbortHook = false) => {
      if (settled) return;
      settled = true;
      if (!keepAbortHook) cleanup();
      resolve(res);
    };

    const handleResp = (resp) => {
      headersReceived = true;
      activeResp = resp;
      const respHeaders = {
        get(name) {
          const v = resp.headers?.[String(name || '').toLowerCase()];
          if (Array.isArray(v)) return v.join(', ');
          return v ?? null;
        }
      };
      const status = resp.statusCode || 0;
      const ok = status >= 200 && status < 300;
      const ct = String(respHeaders.get('content-type') || '').toLowerCase();

      if (expectStream && ok && !ct.includes('application/json')) {
        const webBody = Readable.toWeb(resp);
        resp.once('end', cleanup);
        resp.once('close', cleanup);
        resp.once('error', cleanup);
        doneOk(
          {
            status,
            ok,
            statusText: resp.statusMessage || '',
            headers: respHeaders,
            body: webBody,
            async text() {
              const reader = webBody.getReader();
              const dec = new TextDecoder();
              let out = '';
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                out += dec.decode(value, { stream: true });
              }
              return out + dec.decode();
            },
            async json() {
              return JSON.parse((await this.text()) || '{}');
            }
          },
          true
        );
        return;
      }

      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        doneOk({
          status,
          ok,
          statusText: resp.statusMessage || '',
          headers: respHeaders,
          body: null,
          text: rawText
        });
      });
      resp.on('error', doneErr);
    };

    if (target.protocol === 'http:') {
      const httpHeaders = { ...reqHeaders, Host: target.host };
      if (proxyAuth) httpHeaders['Proxy-Authorization'] = proxyAuth;
      const req = proxyLib.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: 'POST',
          path: urlStr,
          headers: httpHeaders,
          timeout: timeoutMs
        },
        handleResp
      );
      activeReq = req;
      req.on('socket', (sock) => sock?.setKeepAlive?.(true, 15000));
      req.on('timeout', () => req.destroy(new Error(`ETIMEDOUT: 连接超时 (${timeoutMs}ms)`)));
      req.on('error', (err) => {
        if (!headersReceived) err._proxyFailure = true;
        doneErr(err);
      });
      req.write(bodyStr);
      req.end();
      return;
    }

    const targetPort = Number(target.port) || 443;
    const authority = `${target.hostname}:${targetPort}`;
    const connectHeaders = { Host: authority };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    const connectReq = proxyLib.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      timeout: timeoutMs
    });
    activeReq = connectReq;

    connectReq.on('timeout', () => connectReq.destroy(new Error(`ETIMEDOUT: 代理连接超时 (${timeoutMs}ms)`)));
    connectReq.on('error', (err) => {
      err._proxyFailure = true;
      doneErr(err);
    });
    connectReq.on('connect', (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      socket.setKeepAlive?.(true, 15000);
      activeSocket = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`);
        err._proxyFailure = true;
        doneErr(err);
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      tlsSocket.setKeepAlive?.(true, 15000);
      activeSocket = tlsSocket;
      tlsSocket.on('error', (err) => {
        if (!headersReceived) err._proxyFailure = true;
        doneErr(err);
      });

      const innerReq = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          headers: { ...reqHeaders, Host: target.host },
          createConnection: () => tlsSocket,
          timeout: timeoutMs
        },
        handleResp
      );
      activeReq = innerReq;
      innerReq.on('timeout', () => innerReq.destroy(new Error(`ETIMEDOUT: 请求超时 (${timeoutMs}ms)`)));
      innerReq.on('error', (err) => {
        if (!headersReceived) err._proxyFailure = true;
        doneErr(err);
      });
      innerReq.write(bodyStr);
      innerReq.end();
    });
    connectReq.end();
  });
}

export async function postJson(urlStr, { headers, body, signal, timeoutMs = 300000, fetchImpl = null }) {
  const bodyStr = JSON.stringify(body);
  const proxyUrl = fetchImpl ? null : resolveProxyUrl(urlStr);

  if (fetchImpl || !proxyUrl) {
    const fn = fetchImpl || globalThis.fetch;
    const resp = await fn(urlStr, {
      method: 'POST',
      signal,
      headers,
      body: bodyStr
    });
    return resp;
  }

  try {
    const res = await postViaHttpProxy(urlStr, {
      headers,
      bodyStr,
      timeoutMs,
      proxyUrl,
      signal,
      expectStream: Boolean(body?.stream)
    });
    if (res.body) {
      return res;
    }
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers || null,
      body: null,
      async text() {
        return res.text;
      },
      async json() {
        return JSON.parse(res.text || '{}');
      }
    };
  } catch (err) {
    if (err?._proxyFailure && !signal?.aborted) {
      return globalThis.fetch(urlStr, {
        method: 'POST',
        signal,
        headers,
        body: bodyStr
      });
    }
    throw err;
  }
}

async function emitChunks(text, onDelta) {
  if (!text || !onDelta) return;
  for (let i = 0; i < text.length; i += 24) {
    onDelta(text.slice(i, i + 24));
  }
}

export async function invokeThirdPartyLlm({
  baseUrl,
  apiKey = '',
  model,
  apiProtocol = 'openai_chat',
  reasoningEffort = 'medium',
  contextWindow = null,
  maxOutputTokens = null,
  systemPrompt = '',
  prompt = '',
  images = [],
  signal = null,
  onDelta = null,
  onReasoning = null,
  onProgress = null,
  fetchImpl = null
}) {
  if (!baseUrl) throw new Error('第三方 API Base URL 未配置');
  if (!model) throw new Error('尚未选择可用模型');
  const proto = normalizeApiProtocol(apiProtocol);
  const effort = String(reasoningEffort || 'medium').trim().toLowerCase();
  const cleanKey = String(apiKey || '').trim();
  const activeImages = Array.isArray(images) ? images.filter((i) => i && i.base64 && i.mimeType) : [];

  const budget = resolveContextBudget({
    model,
    contextWindow,
    maxOutputTokens,
    reasoningEffort: effort
  });
  const fitted = fitSingleRequestPrompt({ systemPrompt, prompt, budget });
  let safeSystemPrompt = fitted.systemPrompt;
  let safePrompt = fitted.prompt;
  const cappedOutTokens = budget.outputReserve;

  if (proto === 'anthropic') {
    const endpoint = buildProtocolEndpoint(baseUrl, '/v1/messages', '/messages');
    const effectiveBudget = effort !== 'off' ? budget.thinkingBudget : 0;
    const finalMaxTokens = cappedOutTokens;
    const makeBody = (withThinking, includeImages = true) => {
      const userContent = buildVisionUserPayload(
        'anthropic',
        safePrompt,
        includeImages ? activeImages : []
      );
      const b = {
        model,
        system: safeSystemPrompt,
        messages: [{ role: 'user', content: userContent }],
        max_tokens: finalMaxTokens
      };
      if (withThinking && effort !== 'off' && effectiveBudget > 0) {
        b.thinking = { type: 'enabled', budget_tokens: effectiveBudget };
      }
      return b;
    };
    const headers = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(cleanKey ? { 'x-api-key': cleanKey, Authorization: `Bearer ${cleanKey}` } : {})
    };
    onProgress?.(25, `正在通过 Anthropic 协议请求 (${model})...`);
    const resp = await postWithOverflowRetry({
      endpoint,
      headers,
      signal,
      fetchImpl,
      budget,
      systemPrompt: safeSystemPrompt,
      prompt: safePrompt,
      effort,
      hasImages: activeImages.length > 0,
      makeRequestBody: (withThinking, includeImages) => makeBody(withThinking, includeImages),
      onShrink: ({ systemPrompt: nextSys, prompt: nextPrompt }) => {
        safeSystemPrompt = nextSys;
        safePrompt = nextPrompt;
      },
      onVisionFallback: () => {
        safePrompt = `${safePrompt}${buildVisionFallbackNote(activeImages)}`;
      },
      onProgress,
      model
    });
    const json = await resp.json();
    const thinkingText = (json.content || [])
      .filter((b) => b?.type === 'thinking' && b?.thinking)
      .map((b) => b.thinking)
      .join('\n');
    if (thinkingText) onReasoning?.(thinkingText);
    const content = (json.content || [])
      .filter((b) => b?.type === 'text' && b?.text)
      .map((b) => b.text)
      .join('\n');
    await emitChunks(content, onDelta);
    const pt = json.usage?.input_tokens || 0;
    const ct = json.usage?.output_tokens || 0;
    return {
      adapterProtocol: 'third-party-anthropic',
      content,
      usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
    };
  }

  if (proto === 'gemini') {
    const cleanModel = encodeURIComponent(String(model).replace(/^models\//, ''));
    const endpoint = buildProtocolEndpoint(
      baseUrl,
      `/v1beta/models/${cleanModel}:generateContent`,
      `/models/${cleanModel}:generateContent`
    );
    const headers = {
      'Content-Type': 'application/json',
      ...(cleanKey ? { 'x-goog-api-key': cleanKey, Authorization: `Bearer ${cleanKey}` } : {})
    };
    const makeGeminiBody = (includeImages = true) => ({
      systemInstruction: { parts: [{ text: safeSystemPrompt }] },
      contents: [
        {
          role: 'user',
          parts: buildVisionUserPayload('gemini', safePrompt, includeImages ? activeImages : [])
        }
      ],
      generationConfig: cappedOutTokens ? { maxOutputTokens: cappedOutTokens } : {}
    });
    onProgress?.(25, `正在通过 Gemini 协议请求 (${model})...`);
    let resp = await postJson(endpoint, {
      headers,
      body: makeGeminiBody(activeImages.length > 0),
      signal,
      fetchImpl
    });
    if (!resp.ok && activeImages.length > 0 && (resp.status === 400 || resp.status === 422)) {
      const errBody = await resp.text();
      if (isVisionRejectedError(resp.status, errBody)) {
        safePrompt = `${safePrompt}${buildVisionFallbackNote(activeImages)}`;
        resp = await postJson(endpoint, {
          headers,
          body: makeGeminiBody(false),
          signal,
          fetchImpl
        });
      } else {
        throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
      }
    }
    if (!resp.ok) {
      const errBody = await resp.text();
      throw new Error(`LLM HTTP ${resp.status}: ${errBody.slice(0, 300)}`);
    }
    const json = await resp.json();
    const parts = json.candidates?.[0]?.content?.parts || [];
    const content = parts.map((p) => p?.text || '').filter(Boolean).join('\n');
    await emitChunks(content, onDelta);
    const pt = json.usageMetadata?.promptTokenCount || 0;
    const ct = json.usageMetadata?.candidatesTokenCount || 0;
    return {
      adapterProtocol: 'third-party-gemini',
      content,
      usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
    };
  }

  if (proto === 'openai_responses') {
    const endpoint = buildProtocolEndpoint(baseUrl, '/v1/responses', '/responses');
    const makeBody = (withReasoning, includeImages = true) => {
      const imgs = includeImages ? activeImages : [];
      const input =
        imgs.length > 0
          ? [{ role: 'user', content: buildVisionUserPayload('openai_responses', safePrompt, imgs) }]
          : safePrompt;
      const b = { model, instructions: safeSystemPrompt, input };
      if (withReasoning && effort && effort !== 'off') b.reasoning = { effort };
      if (cappedOutTokens) b.max_output_tokens = cappedOutTokens;
      return b;
    };
    const headers = {
      'Content-Type': 'application/json',
      ...(cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {})
    };
    onProgress?.(25, `正在通过 OpenAI Responses 协议请求 (${model})...`);
    const resp = await postWithOverflowRetry({
      endpoint,
      headers,
      signal,
      fetchImpl,
      budget,
      systemPrompt: safeSystemPrompt,
      prompt: safePrompt,
      effort,
      hasImages: activeImages.length > 0,
      makeRequestBody: (withReasoning, includeImages) => makeBody(withReasoning, includeImages),
      onShrink: ({ systemPrompt: nextSys, prompt: nextPrompt }) => {
        safeSystemPrompt = nextSys;
        safePrompt = nextPrompt;
      },
      onVisionFallback: () => {
        safePrompt = `${safePrompt}${buildVisionFallbackNote(activeImages)}`;
      },
      onProgress,
      model
    });
    const json = await resp.json();
    let content = json.output_text || '';
    if (!content && Array.isArray(json.output)) {
      content = json.output
        .flatMap((o) => o?.content || [])
        .map((c) => c?.text || '')
        .filter(Boolean)
        .join('\n');
    }
    await emitChunks(content, onDelta);
    const pt = json.usage?.input_tokens || 0;
    const ct = json.usage?.output_tokens || 0;
    return {
      adapterProtocol: 'third-party-openai-responses',
      content,
      usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
    };
  }

  // Default: openai_chat (supports SSE stream or plain JSON fallback)
  const endpoint = buildProtocolEndpoint(baseUrl, '/v1/chat/completions', '/chat/completions');
  const buildChatMessages = (includeImages = true) => {
    const msgs = [];
    if (safeSystemPrompt) msgs.push({ role: 'system', content: safeSystemPrompt });
    msgs.push({
      role: 'user',
      content: buildVisionUserPayload('openai_chat', safePrompt, includeImages ? activeImages : [])
    });
    return msgs;
  };

  const makeChatBody = (includeEffort, streamFlag, includeImages = true) => {
    const b = {
      model,
      messages: buildChatMessages(includeImages),
      stream: streamFlag
    };
    if (streamFlag) b.stream_options = { include_usage: true };
    if (cappedOutTokens) b.max_tokens = cappedOutTokens;
    if (includeEffort && effort && effort !== 'off') b.reasoning_effort = effort;
    return b;
  };
  const headers = {
    'Content-Type': 'application/json',
    ...(cleanKey ? { Authorization: `Bearer ${cleanKey}` } : {})
  };
  onProgress?.(25, `正在通过 OpenAI Chat 协议请求 (${model})...`);
  const useStream = true;
  const resp = await postWithOverflowRetry({
    endpoint,
    headers,
    signal,
    fetchImpl,
    budget,
    systemPrompt: safeSystemPrompt,
    prompt: safePrompt,
    effort,
    hasImages: activeImages.length > 0,
    makeRequestBody: (includeEffort, includeImages) => makeChatBody(includeEffort, useStream, includeImages),
    onShrink: ({ systemPrompt: nextSys, prompt: nextPrompt }) => {
      safeSystemPrompt = nextSys;
      safePrompt = nextPrompt;
    },
    onVisionFallback: () => {
      safePrompt = `${safePrompt}${buildVisionFallbackNote(activeImages)}`;
    },
    onProgress,
    model
  });

  let content = '';
  let pt = 0;
  let ct = 0;

  const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
  const canStreamRead = Boolean(useStream && resp.body?.getReader && !contentType.includes('application/json'));

  if (canStreamRead) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const consumeLines = (lines) => {
      for (const ln of lines) {
        const trimmed = ln.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(payloadStr);
        } catch {
          continue;
        }
        if (evt.usage) {
          pt += evt.usage.prompt_tokens || 0;
          ct += evt.usage.completion_tokens || 0;
        }
        const deltaObj = evt.choices?.[0]?.delta;
        const reasoningDelta = deltaObj?.reasoning_content || deltaObj?.reasoning;
        if (reasoningDelta) {
          onReasoning?.(reasoningDelta);
        }
        const deltaText = deltaObj?.content;
        if (deltaText) {
          content += deltaText;
          onDelta?.(deltaText);
        }
      }
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          consumeLines(buffer.split('\n'));
          buffer = '';
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      consumeLines(lines);
    }
  } else {
    const json = await resp.json();
    const msg = json.choices?.[0]?.message;
    const rText = msg?.reasoning_content || msg?.reasoning || '';
    if (rText) onReasoning?.(rText);
    content = msg?.content || '';
    pt = json.usage?.prompt_tokens || 0;
    ct = json.usage?.completion_tokens || 0;
    await emitChunks(content, onDelta);
  }

  return {
    adapterProtocol: 'third-party-openai-chat',
    content,
    usage: { promptTokens: pt, completionTokens: ct, costUsd: Number(((pt * 0.00014 + ct * 0.00028) / 1000).toFixed(6)) }
  };
}
