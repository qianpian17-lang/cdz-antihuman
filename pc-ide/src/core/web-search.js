import net from 'node:net';
import { requestRemoteText } from './model-fetcher.js';

const TRIVIAL_GREETING_RE =
  /^(?:你好|您好|hi|hello|hey|早上好|下午好|晚上好|谢谢|感谢|thanks|thank you|ok|okay|好的?|嗯+|拜拜|再见|你是谁|你能做什么)[!！.。?？\s]*$/i;

const GITHUB_TRENDING_RE = /(?:github\s*trending|github.{0,10}(?:今日|本周|本月|今天|热门|趋势|榜单|热榜))/i;
const PUBLIC_URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isSafePublicHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    const ipVer = net.isIP(host);
    if (ipVer === 4) return !isPrivateIpv4(host);
    if (ipVer === 6) {
      if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
        return false;
      }
      if (host.startsWith('::ffff:')) {
        return !isPrivateIpv4(host.slice(7));
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function decodeXmlEntities(text = '') {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

export function stripHtmlTags(raw = '') {
  return decodeXmlEntities(String(raw || ''))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function shouldAutoWebSearch(prompt = '') {
  const clean = String(prompt || '').trim();
  if (clean.length < 2) return false;
  if (TRIVIAL_GREETING_RE.test(clean)) return false;
  return true;
}

export function parseBingRssXml(xml = '', maxResults = 6) {
  const out = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(String(xml || ''))) !== null) {
    const block = m[1];
    const title = stripHtmlTags((block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const link = decodeXmlEntities((block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '').trim();
    const desc = stripHtmlTags((block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) || [])[1] || '');
    const pubDate = stripHtmlTags((block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i) || [])[1] || '');
    if (!title || !isSafePublicHttpUrl(link)) continue;
    out.push({
      title: title.slice(0, 140),
      url: link,
      snippet: desc.slice(0, 320),
      pubDate,
      source: 'bing'
    });
    if (out.length >= maxResults) break;
  }
  return out;
}

export function parseGithubTrendingHtml(html = '', maxResults = 10) {
  const out = [];
  const artRe = /<article\b[^>]*class=["'][^"']*Box-row[^"']*["'][^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = artRe.exec(String(html || ''))) !== null) {
    const block = m[1];
    const repoMatch = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href=["']\/([^/"'\s#?]+\/[^/"'\s#?]+)["'][^>]*>/i);
    if (!repoMatch) continue;
    const repoSlug = repoMatch[1].trim();
    const descMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const langMatch = block.match(/itemprop=["']programmingLanguage["'][^>]*>([^<]+)</i);
    const starsMatch = block.match(/href=["']\/[^"']+\/stargazers["'][^>]*>([\s\S]*?)<\/a>/i);
    const todayMatch = block.match(/([\d,]+)\s+stars\s+(?:today|this week|this month)/i);

    const desc = descMatch ? stripHtmlTags(descMatch[1]) : '';
    const lang = langMatch ? stripHtmlTags(langMatch[1]) : '';
    const stars = starsMatch ? stripHtmlTags(starsMatch[1]) : '';
    const periodStars = todayMatch ? `${todayMatch[1]} stars` : '';
    const metaParts = [lang, stars ? `★ ${stars}` : '', periodStars].filter(Boolean);
    const snippet = [metaParts.join(' · '), desc].filter(Boolean).join(' — ');

    out.push({
      title: repoSlug,
      url: `https://github.com/${repoSlug}`,
      snippet: snippet.slice(0, 320),
      pubDate: '',
      source: 'github-trending'
    });
    if (out.length >= maxResults) break;
  }
  return out;
}

export async function fetchGithubTrending(prompt = '', { signal = null, fetchImpl = null, maxResults = 10, timeoutMs = 4500 } = {}) {
  let since = 'daily';
  if (/本周|weekly|this week|week/i.test(prompt)) since = 'weekly';
  else if (/本月|monthly|this month|month/i.test(prompt)) since = 'monthly';
  const url = `https://github.com/trending?since=${since}`;
  const res = await requestRemoteText(url, {
    headers: { Accept: 'text/html,application/xhtml+xml' },
    timeoutMs,
    fetchImpl,
    signal
  });
  if (!res.ok || !res.text) return [];
  return parseGithubTrendingHtml(res.text, maxResults);
}

export async function fetchPublicUrlSnippet(url, { signal = null, fetchImpl = null, timeoutMs = 5000 } = {}) {
  if (!isSafePublicHttpUrl(url)) return null;
  const res = await requestRemoteText(url, {
    headers: { Accept: 'text/html, text/plain, application/json, application/xml' },
    timeoutMs,
    fetchImpl,
    signal
  });
  if (!res.ok || !res.text) return null;
  const titleMatch = res.text.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtmlTags(titleMatch[1]).slice(0, 120) : new URL(url).hostname;
  const snippet = stripHtmlTags(res.text).slice(0, 1400);
  if (!snippet) return null;
  return {
    title,
    url,
    snippet,
    pubDate: '',
    source: 'webpage'
  };
}

export async function searchBingRss(query, { signal = null, fetchImpl = null, maxResults = 6, timeoutMs = 5000 } = {}) {
  const cleanQ = String(query || '').trim().slice(0, 180);
  if (!cleanQ) return [];
  const endpoints = [
    `https://cn.bing.com/search?q=${encodeURIComponent(cleanQ)}&format=rss`,
    `https://www.bing.com/search?q=${encodeURIComponent(cleanQ)}&format=rss`
  ];
  for (const endpoint of endpoints) {
    try {
      const res = await requestRemoteText(endpoint, {
        headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
        timeoutMs,
        fetchImpl,
        signal
      });
      if (!res.ok || !res.text) continue;
      const items = parseBingRssXml(res.text, maxResults);
      if (items.length > 0) return items;
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
    }
  }
  return [];
}

function buildSearchContextBlock(query, sources = [], fetchedAt = '') {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const lines = [
    `【实时联网检索结果（检索词：「${query}」，抓取时间：${fetchedAt}）】`
  ];
  sources.forEach((item, idx) => {
    const pub = item.pubDate ? `（${item.pubDate}）` : '';
    lines.push(`${idx + 1}. ${item.title}${pub}`);
    lines.push(`   URL: ${item.url}`);
    if (item.snippet) lines.push(`   摘要: ${item.snippet}`);
  });
  return lines.join('\n');
}

export async function searchWebForChat(
  prompt,
  { signal = null, fetchImpl = null, maxResults = 6, timeoutMs = 5500 } = {}
) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return { ok: false, query: '', fetchedAt: '', sources: [], contextBlock: '' };
  }

  const urls = [...new Set((cleanPrompt.match(PUBLIC_URL_RE) || []).map((u) => u.replace(/[.,;!?。，；！？]+$/, '')))].filter(isSafePublicHttpUrl);
  const query = cleanPrompt.replace(PUBLIC_URL_RE, ' ').replace(/\s+/g, ' ').trim() || urls[0] || cleanPrompt;
  const wantsTrending = GITHUB_TRENDING_RE.test(cleanPrompt);

  const tasks = [];
  if (wantsTrending) {
    tasks.push(
      fetchGithubTrending(cleanPrompt, { signal, fetchImpl, maxResults: 10, timeoutMs: Math.min(4500, timeoutMs) }).catch(() => [])
    );
  }
  for (const u of urls.slice(0, 2)) {
    tasks.push(fetchPublicUrlSnippet(u, { signal, fetchImpl, timeoutMs }).catch(() => null));
  }
  tasks.push(searchBingRss(query, { signal, fetchImpl, maxResults, timeoutMs }).catch(() => []));

  const settled = await Promise.allSettled(tasks);
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const merged = [];
  const seenUrls = new Set();
  for (const entry of settled) {
    if (entry.status !== 'fulfilled' || !entry.value) continue;
    const list = Array.isArray(entry.value) ? entry.value : [entry.value];
    for (const item of list) {
      if (!item || !item.url || seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      merged.push(item);
    }
  }

  const limit = wantsTrending ? 12 : maxResults + 2;
  const sources = merged.slice(0, limit);
  const fetchedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  return {
    ok: sources.length > 0,
    query,
    fetchedAt,
    sources,
    contextBlock: buildSearchContextBlock(query, sources, fetchedAt)
  };
}
