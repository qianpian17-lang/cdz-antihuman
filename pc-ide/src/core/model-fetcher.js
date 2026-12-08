import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const VALID_API_PROTOCOLS = ['openai_chat', 'openai_responses', 'anthropic', 'gemini'];
export const VALID_MODEL_INPUT_TYPES = ['text', 'image', 'file', 'audio', 'video'];

export function normalizeApiProtocol(proto, fallback = 'openai_chat') {
  const s = String(proto || '').trim().toLowerCase();
  if (VALID_API_PROTOCOLS.includes(s)) return s;
  return fallback;
}

let cachedWinProxy = undefined;

export function isLocalBaseUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') {
      return true;
    }
    if (net.isIPv4(host)) {
      const parts = host.split('.').map(Number);
      return parts[0] === 127 || host === '0.0.0.0';
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(rawBase) {
  let s = String(rawBase || '').trim();
  if (!s) {
    throw new Error('API Base URL 不能为空');
  }
  s = s.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) {
    const hostPart = s.split('/')[0].toLowerCase();
    const looksLocal =
      /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)(:|$)/.test(hostPart);
    s = `${looksLocal ? 'http' : 'https'}://${s}`;
  }
  s = s.replace(/\/+(chat\/completions|completions|responses|messages|generateContent)\/?$/i, '');
  s = s.replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`API Base URL 格式不合法：${rawBase}`);
  }
  if (!parsed.hostname) {
    throw new Error(`API Base URL 缺少主机名：${rawBase}`);
  }
  return s;
}

export function buildModelCandidateUrls(rawBase, apiProtocol = 'openai_chat') {
  const normalizedBase = normalizeBaseUrl(rawBase);
  const proto = normalizeApiProtocol(apiProtocol);
  const candidates = [];
  const add = (u) => {
    if (u && !candidates.includes(u)) candidates.push(u);
  };

  if (/\/(models|api\/tags)$/i.test(normalizedBase)) {
    add(normalizedBase);
  } else if (proto === 'gemini') {
    if (/\/(v\d+(?:beta)?)$/i.test(normalizedBase)) {
      add(`${normalizedBase}/models`);
      add(`${normalizedBase}/v1beta/models`);
    } else {
      add(`${normalizedBase}/v1beta/models`);
      add(`${normalizedBase}/v1/models`);
      add(`${normalizedBase}/models`);
    }
  } else if (/\/(v\d+(?:beta)?|openai|paas\/v\d+)$/i.test(normalizedBase)) {
    add(`${normalizedBase}/models`);
    add(`${normalizedBase}/v1/models`);
  } else {
    add(`${normalizedBase}/v1/models`);
    add(`${normalizedBase}/models`);
  }

  if (/:11434\b|ollama/i.test(normalizedBase) && !normalizedBase.endsWith('/api/tags')) {
    const rootOrigin = new URL(normalizedBase).origin;
    add(`${rootOrigin}/api/tags`);
  }

  return { normalizedBase, candidates };
}

function firstPositiveInt(...values) {
  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      return Math.round(n);
    }
  }
  return null;
}

function parseInputTypesFromItem(item) {
  if (!item || typeof item !== 'object') return null;
  const detected = new Set();
  let hasExplicitHint = false;

  const modalityLists = [
    item.architecture?.input_modalities,
    item.input_modalities,
    item.modalities
  ];
  for (const list of modalityLists) {
    if (!Array.isArray(list) || list.length === 0) continue;
    hasExplicitHint = true;
    for (const raw of list) {
      const token = String(raw || '').trim().toLowerCase();
      if (!token) continue;
      if (token === 'text' || token === 'txt') detected.add('text');
      else if (token === 'image' || token === 'images' || token === 'vision' || token === 'picture') detected.add('image');
      else if (token === 'file' || token === 'files' || token === 'pdf' || token === 'document' || token === 'documents') detected.add('file');
      else if (token === 'audio' || token === 'speech' || token === 'voice') detected.add('audio');
      else if (token === 'video') detected.add('video');
    }
  }

  const boolHints = [
    ['image', item.capabilities?.vision ?? item.supports_vision ?? item.vision],
    ['audio', item.capabilities?.audio ?? item.supports_audio],
    ['video', item.capabilities?.video ?? item.supports_video],
    ['file', item.capabilities?.pdf ?? item.supports_pdf ?? item.supports_files]
  ];
  for (const [kind, flag] of boolHints) {
    if (typeof flag === 'boolean') {
      hasExplicitHint = true;
      if (flag) detected.add(kind);
    }
  }

  if (!hasExplicitHint) return null;
  detected.add('text');
  return VALID_MODEL_INPUT_TYPES.filter((t) => detected.has(t));
}

export function extractModelDetailsFromPayload(json, apiProtocol = 'openai_chat') {
  const proto = normalizeApiProtocol(apiProtocol);
  const rawList = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json?.models)
    ? json.models
    : Array.isArray(json)
    ? json
    : [];

  const specsById = {};
  const idSet = new Set();

  for (const item of rawList) {
    let rawId = typeof item === 'string' ? item : item?.id || item?.name || item?.model;
    if (!rawId) continue;
    let id = String(rawId).trim();
    if (!id) continue;
    if (proto === 'gemini' && id.startsWith('models/')) {
      id = id.slice('models/'.length).trim();
      if (!id) continue;
    }
    idSet.add(id);

    if (item && typeof item === 'object') {
      const contextWindow = firstPositiveInt(
        item.context_length,
        item.context_window,
        item.input_token_limit,
        item.inputTokenLimit,
        item.max_context_length,
        item.max_model_len,
        item.top_provider?.context_length
      );
      const maxOutputTokens = firstPositiveInt(
        item.max_output_tokens,
        item.output_token_limit,
        item.outputTokenLimit,
        item.max_completion_tokens,
        item.top_provider?.max_completion_tokens
      );
      const inputTypes = parseInputTypesFromItem(item);

      if (contextWindow || maxOutputTokens || inputTypes) {
        const spec = { detectedFromApi: true };
        if (contextWindow) {
          spec.contextWindow = contextWindow;
          spec.detectedContextWindow = contextWindow;
        }
        if (maxOutputTokens) {
          spec.maxOutputTokens = maxOutputTokens;
          spec.detectedMaxOutputTokens = maxOutputTokens;
        }
        if (inputTypes) spec.inputTypes = inputTypes;
        specsById[id] = { ...(specsById[id] || {}), ...spec };
      }
    }
  }

  const models = [...idSet].sort((a, b) => a.localeCompare(b)).slice(0, 200);
  const modelSpecs = {};
  for (const m of models) {
    if (specsById[m]) {
      modelSpecs[m] = specsById[m];
    }
  }
  return { models, modelSpecs };
}

export function extractModelsFromPayload(json, apiProtocol = 'openai_chat') {
  return extractModelDetailsFromPayload(json, apiProtocol).models;
}

function readWindowsSystemProxy() {
  if (cachedWinProxy !== undefined) return cachedWinProxy;
  if (process.platform !== 'win32') {
    cachedWinProxy = null;
    return null;
  }
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true }
    );
    const enabledMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (!enabledMatch || parseInt(enabledMatch[1], 16) !== 1) {
      cachedWinProxy = null;
      return null;
    }
    const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    const rawServer = serverMatch?.[1]?.trim();
    if (!rawServer) {
      cachedWinProxy = null;
      return null;
    }
    let chosen = rawServer;
    if (rawServer.includes('=')) {
      const parts = rawServer.split(';').map((p) => p.trim());
      const httpsPart = parts.find((p) => /^https=/i.test(p));
      const httpPart = parts.find((p) => /^http=/i.test(p));
      const picked = httpsPart || httpPart;
      chosen = picked ? picked.split('=').slice(1).join('=').trim() : '';
    }
    if (!chosen) {
      cachedWinProxy = null;
      return null;
    }
    if (!/^https?:\/\//i.test(chosen)) {
      chosen = `http://${chosen}`;
    }
    new URL(chosen);
    cachedWinProxy = chosen;
    return chosen;
  } catch {
    cachedWinProxy = null;
    return null;
  }
}

export function resolveProxyUrl(targetUrl, env = process.env, { checkWindowsRegistry = true } = {}) {
  if (isLocalBaseUrl(targetUrl)) return null;
  let targetHost = '';
  let targetProto = 'https:';
  try {
    const u = new URL(targetUrl);
    targetHost = u.hostname.toLowerCase();
    targetProto = u.protocol;
  } catch {
    return null;
  }

  const noProxyRaw = env.NO_PROXY || env.no_proxy || '';
  if (noProxyRaw) {
    const rules = noProxyRaw
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean);
    for (const rule of rules) {
      if (rule === '*') return null;
      const cleanRule = rule.replace(/^\./, '');
      if (targetHost === cleanRule || targetHost.endsWith(`.${cleanRule}`)) {
        return null;
      }
    }
  }

  const candidates =
    targetProto === 'https:'
      ? [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
      : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const c of candidates) {
    const trimmed = String(c || '').trim();
    if (!trimmed) continue;
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    try {
      new URL(withProto);
      return withProto;
    } catch {}
  }

  if (checkWindowsRegistry && env === process.env) {
    return readWindowsSystemProxy();
  }
  return null;
}

function parseJsonBody(text, status) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`接口返回非 JSON 内容 (HTTP ${status})：${trimmed.slice(0, 140)}`);
  }
}

function sendViaHttpProxy(urlStr, { headers, timeoutMs, proxyUrl, redirectsLeft = 3 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const proxy = new URL(proxyUrl);
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const proxyLib = proxy.protocol === 'https:' ? https : http;
    const proxyAuth =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username || '')}:${decodeURIComponent(proxy.password || '')}`).toString('base64')}`
        : null;
    const reqHeaders = {
      Accept: 'application/json',
      'User-Agent': 'DSH-IDE/1.0',
      ...headers
    };

    let settled = false;
    const doneErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const doneOk = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const handleHttpResponse = (resp) => {
      const status = resp.statusCode || 0;
      const loc = resp.headers?.location;
      if ([301, 302, 307, 308].includes(status) && loc && redirectsLeft > 0) {
        resp.resume();
        const nextUrl = new URL(loc, urlStr).toString();
        sendViaHttpProxy(nextUrl, { headers, timeoutMs, proxyUrl, redirectsLeft: redirectsLeft - 1 })
          .then(doneOk, doneErr);
        return;
      }
      const chunks = [];
      resp.on('data', (chunk) => chunks.push(chunk));
      resp.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        doneOk({ status, statusText: resp.statusMessage || '', text });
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
          method: 'GET',
          path: urlStr,
          headers: httpHeaders,
          timeout: timeoutMs
        },
        handleHttpResponse
      );
      req.on('timeout', () => {
        req.destroy(new Error(`ETIMEDOUT: 连接超时 (${timeoutMs}ms)`));
      });
      req.on('error', (err) => {
        err._proxyFailure = true;
        doneErr(err);
      });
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

    connectReq.on('timeout', () => {
      connectReq.destroy(new Error(`ETIMEDOUT: 代理连接超时 (${timeoutMs}ms)`));
    });
    connectReq.on('error', (err) => {
      err._proxyFailure = true;
      doneErr(err);
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        const err = new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`);
        err._proxyFailure = true;
        doneErr(err);
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname
      });
      tlsSocket.on('error', doneErr);

      const innerReq = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: { ...reqHeaders, Host: target.host },
          createConnection: () => tlsSocket,
          timeout: timeoutMs
        },
        handleHttpResponse
      );
      innerReq.on('timeout', () => {
        innerReq.destroy(new Error(`ETIMEDOUT: 请求超时 (${timeoutMs}ms)`));
      });
      innerReq.on('error', doneErr);
      innerReq.end();
    });
    connectReq.end();
  });
}

function buildSignal(timeoutMs, externalSignal = null) {
  const timerSignal = AbortSignal.timeout(timeoutMs);
  if (externalSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, timerSignal]);
  }
  return timerSignal;
}

export async function requestRemoteText(
  urlStr,
  { headers = {}, timeoutMs = 7000, proxyUrl = undefined, fetchImpl = null, signal = null } = {}
) {
  const resolvedProxy = fetchImpl ? null : proxyUrl === undefined ? resolveProxyUrl(urlStr) : proxyUrl;
  const reqHeaders = {
    Accept: 'application/json, text/html, application/xml, text/xml;q=0.9, */*;q=0.8',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DSH-IDE/1.0',
    ...headers
  };

  if (fetchImpl || !resolvedProxy) {
    const fn = fetchImpl || globalThis.fetch;
    const resp = await fn(urlStr, {
      method: 'GET',
      headers: reqHeaders,
      signal: buildSignal(timeoutMs, signal)
    });
    const text = await resp.text().catch(() => '');
    return {
      status: resp.status,
      ok: resp.ok,
      statusText: resp.statusText || '',
      text
    };
  }

  try {
    const res = await sendViaHttpProxy(urlStr, { headers: reqHeaders, timeoutMs, proxyUrl: resolvedProxy });
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      statusText: res.statusText,
      text: res.text
    };
  } catch (err) {
    if (err?._proxyFailure) {
      const resp = await globalThis.fetch(urlStr, {
        method: 'GET',
        headers: reqHeaders,
        signal: buildSignal(timeoutMs, signal)
      });
      const text = await resp.text().catch(() => '');
      return {
        status: resp.status,
        ok: resp.ok,
        statusText: resp.statusText || '',
        text
      };
    }
    throw err;
  }
}

async function requestCandidateJson(urlStr, { headers, timeoutMs, proxyUrl, fetchImpl }) {
  return requestRemoteText(urlStr, {
    headers: { Accept: 'application/json', 'User-Agent': 'DSH-IDE/1.0', ...headers },
    timeoutMs,
    proxyUrl,
    fetchImpl
  });
}

function formatNetworkError(err, urlStr, proxyUrl) {
  const code = err?.cause?.code || err?.code || '';
  const msg = err?.cause?.message || err?.message || String(err);
  if (/TimeoutError|AbortError|ETIMEDOUT/i.test(`${code} ${msg} ${err?.name || ''}`)) {
    return `请求超时 (${urlStr})${proxyUrl ? ` · 已使用代理 ${proxyUrl}` : ' · 请检查网络连通性或是否需要代理'}`;
  }
  if (/ECONNREFUSED/i.test(`${code} ${msg}`)) {
    return `连接被拒绝 (${urlStr})：请确认目标服务或端口已启动`;
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(`${code} ${msg}`)) {
    return `域名解析失败 (${urlStr})：请检查 Base URL 拼写或代理配置`;
  }
  if (/CERT_|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(`${code} ${msg}`)) {
    return `TLS/SSL 证书校验失败 (${urlStr})：${msg}`;
  }
  return `网络请求失败 (${urlStr})：${msg}`;
}

export async function fetchRealModels({
  rawBase,
  apiKey = '',
  apiProtocol = 'openai_chat',
  timeoutMs = 15000,
  fetchImpl = null
}) {
  const proto = normalizeApiProtocol(apiProtocol);
  const { normalizedBase, candidates } = buildModelCandidateUrls(rawBase, proto);
  const headers = {};
  if (proto === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
  }
  const cleanKey = apiKey ? String(apiKey).trim() : '';
  if (cleanKey) {
    if (proto === 'anthropic') {
      headers['x-api-key'] = cleanKey;
      headers.Authorization = `Bearer ${cleanKey}`;
    } else if (proto === 'gemini') {
      headers['x-goog-api-key'] = cleanKey;
      headers.Authorization = `Bearer ${cleanKey}`;
    } else {
      headers.Authorization = `Bearer ${cleanKey}`;
    }
  }

  let lastErrorMsg = '';
  for (let i = 0; i < candidates.length; i += 1) {
    const urlStr = candidates[i];
    const proxyUrl = fetchImpl ? null : resolveProxyUrl(urlStr);
    let res;
    try {
      res = await requestCandidateJson(urlStr, { headers, timeoutMs, proxyUrl, fetchImpl });
    } catch (err) {
      lastErrorMsg = formatNetworkError(err, urlStr, proxyUrl);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      let detail = '';
      try {
        const j = JSON.parse(res.text);
        detail = j?.error?.message || j?.message || '';
      } catch {}
      throw new Error(
        `认证失败 (HTTP ${res.status} · ${urlStr})：${detail || '请检查 API Key 是否有效、未过期且具备访问权限'}`
      );
    }

    if (res.status === 404 || res.status === 405) {
      lastErrorMsg = `接口路径不存在 (HTTP ${res.status} · ${urlStr})`;
      continue;
    }

    if (!res.ok) {
      throw new Error(
        `拉取模型失败 (HTTP ${res.status} · ${urlStr}): ${String(res.text || '').slice(0, 180) || res.statusText}`
      );
    }

    const json = parseJsonBody(res.text, res.status);
    const { models, modelSpecs } = extractModelDetailsFromPayload(json, proto);
    if (models.length === 0 && i < candidates.length - 1) {
      lastErrorMsg = `接口未返回模型列表 (${urlStr})`;
      continue;
    }
    return {
      models,
      modelSpecs,
      sourceUrl: urlStr,
      normalizedBase,
      apiProtocol: proto
    };
  }

  throw new Error(lastErrorMsg || `未能从 ${normalizedBase} 获取可用模型列表`);
}
