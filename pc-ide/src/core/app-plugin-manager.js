import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EVENTS, HOST_VERSION } from '../../../shared-protocol/protocol.js';

const SKIP_COPY_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__']);

export const APP_PLUGIN_TEMPLATES = Object.freeze({
  starter: Object.freeze({
    id: 'starter',
    name: '效率工具示例',
    desc: '包含主题同步、本地持久化与一键填入对话输入框'
  }),
  snippets: Object.freeze({
    id: 'snippets',
    name: '代码片段快贴',
    desc: '快速收藏与插入常用提示词/代码片段'
  }),
  pomodoro: Object.freeze({
    id: 'pomodoro',
    name: '番茄专注计时',
    desc: '25 分钟专注倒计时与完成提醒小工具'
  }),
  blank: Object.freeze({
    id: 'blank',
    name: '极简空白模板',
    desc: '最小 HTML 骨架 + DSHPlugin SDK 用法注释'
  })
});

function escapeHtmlServer(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function makeUniquePluginId(rawIdOrName, existingIds = new Set()) {
  const existing = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  let base = String(rawIdOrName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  if (!/^[a-z0-9]/.test(base) || base.length < 2) {
    const hash = crypto
      .createHash('sha1')
      .update(String(rawIdOrName || Date.now()))
      .digest('hex')
      .slice(0, 8);
    base = `app-${hash}`;
  }
  let candidate = base;
  let idx = 2;
  while (existing.has(candidate)) {
    const suffix = `-${idx}`;
    candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    idx += 1;
  }
  return candidate;
}

export function normalizePluginUrl(rawUrl) {
  let clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error('请输入外部应用网页地址 (URL)');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
    clean = `https://${clean}`;
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`无效的网页地址: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 协议的网页地址');
  }
  return parsed.toString();
}

export function buildAppPluginTemplateHtml(templateId, { name = '我的应用插件', description = '' } = {}) {
  const safeName = escapeHtmlServer(name);
  const safeDesc = escapeHtmlServer(description || '已接入 DSHPlugin SDK，支持主题同步、持久化存储与对话联动');
  const commonStyle = `
    <style>
      :root { color-scheme: dark light; }
      * { box-sizing: border-box; }
      body {
        margin: 0; padding: 14px;
        font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        background: var(--dsh-bg, #0b0c10);
        color: var(--dsh-text, #f3f4f6);
      }
      .card {
        background: var(--dsh-elev, #14161d);
        border: 1px solid var(--dsh-border, rgba(255,255,255,0.1));
        border-radius: 12px;
        padding: 12px;
        margin-bottom: 10px;
      }
      .title { font-size: 14px; font-weight: 700; margin: 0 0 4px; }
      .muted { font-size: 11.5px; color: var(--dsh-muted, #9ca3af); margin: 0; line-height: 1.45; }
      .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
      input, textarea {
        width: 100%; border-radius: 8px; padding: 7px 9px; font-size: 12.5px; font-family: inherit;
        background: var(--dsh-canvas, #07080b); color: var(--dsh-text, #f3f4f6);
        border: 1px solid var(--dsh-border, rgba(255,255,255,0.12)); outline: none;
      }
      input:focus, textarea:focus { border-color: var(--dsh-accent, #5b8ef7); }
      button {
        border: 1px solid var(--dsh-border, rgba(255,255,255,0.14));
        background: var(--dsh-elev, #1a1d26); color: var(--dsh-text, #f3f4f6);
        border-radius: 8px; padding: 5px 10px; font-size: 12px; cursor: pointer;
      }
      button.primary {
        background: var(--dsh-accent, #5b8ef7); border-color: transparent; color: #fff; font-weight: 600;
      }
      button:hover { filter: brightness(1.08); }
    </style>
  `;

  if (templateId === 'pomodoro') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName}</title>
  ${commonStyle}
</head>
<body>
  <div class="card">
    <h3 class="title">🍅 ${safeName}</h3>
    <p class="muted">${safeDesc}</p>
  </div>
  <div class="card" style="text-align:center;">
    <div id="timerDisplay" style="font-size:34px;font-weight:700;font-family:Consolas,monospace;margin:10px 0;">25:00</div>
    <div class="row" style="justify-content:center;">
      <button class="primary" id="btnStart">开始专注</button>
      <button id="btnPause">暂停</button>
      <button id="btnReset">重置 25m</button>
    </div>
  </div>
  <div class="card">
    <div class="muted" id="statsText">已完成专注：0 次</div>
  </div>
  <script>
    (async () => {
      let seconds = 25 * 60;
      let timer = null;
      let doneCount = Number(await window.DSHPlugin?.storage?.get('doneCount')) || 0;
      const disp = document.getElementById('timerDisplay');
      const stats = document.getElementById('statsText');
      const render = () => {
        const m = String(Math.floor(seconds / 60)).padStart(2, '0');
        const s = String(seconds % 60).padStart(2, '0');
        disp.textContent = m + ':' + s;
        stats.textContent = '已完成专注：' + doneCount + ' 次';
      };
      render();
      document.getElementById('btnStart').onclick = () => {
        if (timer) return;
        timer = setInterval(async () => {
          seconds -= 1;
          if (seconds <= 0) {
            clearInterval(timer); timer = null; seconds = 25 * 60;
            doneCount += 1;
            await window.DSHPlugin?.storage?.set('doneCount', doneCount);
            window.DSHPlugin?.toast?.('专注完成', '已完成第 ' + doneCount + ' 个番茄钟！');
          }
          render();
        }, 1000);
      };
      document.getElementById('btnPause').onclick = () => { clearInterval(timer); timer = null; };
      document.getElementById('btnReset').onclick = () => { clearInterval(timer); timer = null; seconds = 25 * 60; render(); };
    })();
  </script>
</body>
</html>`;
  }

  if (templateId === 'snippets') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName}</title>
  ${commonStyle}
</head>
<body>
  <div class="card">
    <h3 class="title">📎 ${safeName}</h3>
    <p class="muted">${safeDesc}</p>
  </div>
  <div class="card">
    <input id="snipTitle" placeholder="片段标题（如：代码审查规范）" style="margin-bottom:6px;" />
    <textarea id="snipBody" rows="3" placeholder="输入片段内容..."></textarea>
    <div class="row" style="margin-top:8px;justify-content:flex-end;">
      <button class="primary" id="btnSaveSnip">+ 保存片段</button>
    </div>
  </div>
  <div id="snipList"></div>
  <script>
    (async () => {
      let items = (await window.DSHPlugin?.storage?.get('items')) || [
        { id: '1', title: '全面代码审查', body: '请逐文件检查潜在空指针、边界条件与并发竞争问题，并给出最小修复方案。' }
      ];
      const listEl = document.getElementById('snipList');
      const saveAll = () => window.DSHPlugin?.storage?.set('items', items);
      const render = () => {
        listEl.innerHTML = '';
        items.forEach((it) => {
          const card = document.createElement('div');
          card.className = 'card';
          const h = document.createElement('div');
          h.className = 'title';
          h.textContent = it.title;
          const p = document.createElement('p');
          p.className = 'muted';
          p.style.marginBottom = '8px';
          p.textContent = it.body;
          const row = document.createElement('div');
          row.className = 'row';
          const useBtn = document.createElement('button');
          useBtn.className = 'primary';
          useBtn.textContent = '↗ 填入输入框';
          useBtn.onclick = () => window.DSHPlugin?.insertPrompt?.(it.body);
          const delBtn = document.createElement('button');
          delBtn.textContent = '删除';
          delBtn.onclick = async () => { items = items.filter((x) => x.id !== it.id); await saveAll(); render(); };
          row.append(useBtn, delBtn);
          card.append(h, p, row);
          listEl.appendChild(card);
        });
      };
      render();
      document.getElementById('btnSaveSnip').onclick = async () => {
        const t = document.getElementById('snipTitle').value.trim();
        const b = document.getElementById('snipBody').value.trim();
        if (!t || !b) return;
        items.unshift({ id: String(Date.now()), title: t, body: b });
        await saveAll();
        document.getElementById('snipTitle').value = '';
        document.getElementById('snipBody').value = '';
        render();
      };
    })();
  </script>
</body>
</html>`;
  }

  if (templateId === 'blank') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName}</title>
  ${commonStyle}
</head>
<body>
  <div class="card">
    <h3 class="title">${safeName}</h3>
    <p class="muted">${safeDesc}</p>
  </div>
  <div class="card">
    <p class="muted">可直接在插件目录编辑 index.html，并调用内置 SDK：<br/>
      • <code>DSHPlugin.insertPrompt('文本')</code><br/>
      • <code>DSHPlugin.toast('标题', '详情')</code><br/>
      • <code>await DSHPlugin.storage.set/get('key', val)</code>
    </p>
  </div>
</body>
</html>`;
  }

  // default 'starter'
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName}</title>
  ${commonStyle}
</head>
<body>
  <div class="card">
    <h3 class="title">🧩 ${safeName}</h3>
    <p class="muted">${safeDesc}</p>
  </div>
  <div class="card">
    <label class="muted" style="display:block;margin-bottom:5px;">快捷草稿 / 常用工作指令（自动保存）</label>
    <textarea id="draftBox" rows="4" placeholder="在这里写下常用提示词、检查清单或工作草稿..."></textarea>
    <div class="row" style="margin-top:8px;justify-content:space-between;">
      <button id="btnToast">测试通知</button>
      <button class="primary" id="btnSendPrompt">↗ 发送到对话输入框</button>
    </div>
  </div>
  <script>
    (async () => {
      const box = document.getElementById('draftBox');
      const saved = await window.DSHPlugin?.storage?.get('draft');
      if (typeof saved === 'string') box.value = saved;
      box.addEventListener('input', () => {
        window.DSHPlugin?.storage?.set('draft', box.value);
      });
      document.getElementById('btnSendPrompt').onclick = () => {
        if (!box.value.trim()) {
          window.DSHPlugin?.toast?.('内容为空', '请先输入要发送的指令文本', 'warn');
          return;
        }
        window.DSHPlugin?.insertPrompt?.(box.value);
      };
      document.getElementById('btnToast').onclick = () => {
        window.DSHPlugin?.toast?.('${safeName}', '插件与主平台 SDK 通信正常！');
      };
    })();
  </script>
</body>
</html>`;
}

function findEntryCandidate(pluginDir, manifestEntry = '') {
  const cleanRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const candidates = [];
  if (manifestEntry) candidates.push(cleanRel(manifestEntry));
  candidates.push('index.html', 'main.html', 'app.html');
  for (const c of candidates) {
    if (!c) continue;
    const abs = path.resolve(pluginDir, c);
    if (abs.startsWith(path.resolve(pluginDir)) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return { kind: 'html', relPath: c };
    }
  }

  // Search root HTML files
  const rootEntries = fs.readdirSync(pluginDir, { withFileTypes: true });
  const rootHtml = rootEntries.find((e) => e.isFile() && /\.html?$/i.test(e.name));
  if (rootHtml) return { kind: 'html', relPath: rootHtml.name };

  // Search dist/build/public HTML files
  for (const subDir of ['dist', 'build', 'public', 'web']) {
    const absSub = path.join(pluginDir, subDir);
    if (fs.existsSync(absSub) && fs.statSync(absSub).isDirectory()) {
      const subFiles = fs.readdirSync(absSub, { withFileTypes: true });
      const idx = subFiles.find((e) => e.isFile() && /^index\.html?$/i.test(e.name));
      if (idx) return { kind: 'html', relPath: `${subDir}/${idx.name}` };
      const anyHtml = subFiles.find((e) => e.isFile() && /\.html?$/i.test(e.name));
      if (anyHtml) return { kind: 'html', relPath: `${subDir}/${anyHtml.name}` };
    }
  }

  // Fallback to JS entry file if user dropped only JS files
  for (const jsName of ['index.js', 'main.js', 'app.js']) {
    if (fs.existsSync(path.join(pluginDir, jsName)) && fs.statSync(path.join(pluginDir, jsName)).isFile()) {
      return { kind: 'js', relPath: jsName };
    }
  }
  const anyJs = rootEntries.find((e) => e.isFile() && /\.m?js$/i.test(e.name));
  if (anyJs) return { kind: 'js', relPath: anyJs.name };

  return { kind: 'none', relPath: '' };
}

export function adaptAndRepairLocalPluginDir(pluginDir, meta = {}) {
  fs.mkdirSync(pluginDir, { recursive: true });
  const warnings = [];
  let repaired = false;

  const manifestPath = path.join(pluginDir, 'manifest.json');
  let rawManifest = {};
  if (fs.existsSync(manifestPath)) {
    try {
      rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
        rawManifest = {};
        warnings.push('原 manifest.json 格式非对象，已自动重建标准清单');
        repaired = true;
      }
    } catch {
      const backupPath = path.join(pluginDir, 'manifest.json.broken');
      try {
        fs.copyFileSync(manifestPath, backupPath);
      } catch {}
      warnings.push('检测到损坏的 manifest.json，已备份为 manifest.json.broken 并自动修复');
      repaired = true;
      rawManifest = {};
    }
  } else {
    warnings.push('未发现 manifest.json，已自动生成标准应用插件清单');
    repaired = true;
  }

  const found = findEntryCandidate(pluginDir, rawManifest.entry || meta.entry || '');
  let entry = 'index.html';

  if (found.kind === 'html') {
    entry = found.relPath;
  } else if (found.kind === 'js') {
    entry = 'index.html';
    const wrapperHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlServer(meta.name || rawManifest.name || path.basename(pluginDir))}</title>
</head>
<body>
  <div id="app"></div>
  <script src="./${escapeHtmlServer(found.relPath)}"></script>
</body>
</html>`;
    fs.writeFileSync(path.join(pluginDir, 'index.html'), wrapperHtml, 'utf8');
    warnings.push(`仅检测到脚本 ${found.relPath}，已自动生成引导入口 index.html`);
    repaired = true;
  } else {
    entry = 'index.html';
    const starterHtml = buildAppPluginTemplateHtml(meta.template || 'starter', {
      name: meta.name || rawManifest.name || path.basename(pluginDir),
      description: meta.description || rawManifest.description || ''
    });
    fs.writeFileSync(path.join(pluginDir, 'index.html'), starterHtml, 'utf8');
    warnings.push('未发现 HTML/JS 入口文件，已自动补全可运行的默认 index.html');
    repaired = true;
  }

  const pluginName = String(meta.name || rawManifest.name || path.basename(pluginDir)).trim() || '自定义应用插件';
  const normalizedManifest = {
    id: String(meta.id || rawManifest.id || path.basename(pluginDir)).trim(),
    name: pluginName,
    shortName: String(meta.shortName || rawManifest.shortName || pluginName).trim().slice(0, 14),
    version: String(meta.version || rawManifest.version || '1.0.0').trim(),
    minHostVersion: HOST_VERSION,
    category: 'app',
    mode: 'local',
    entry,
    description: String(meta.description ?? rawManifest.description ?? '').trim()
  };

  fs.writeFileSync(manifestPath, JSON.stringify(normalizedManifest, null, 2), 'utf8');

  return {
    entry,
    manifest: normalizedManifest,
    repaired,
    warnings
  };
}

export function injectPluginBridgeIntoHtml(html, plugin = {}) {
  const pluginId = String(plugin.id || 'custom-app');
  const pluginName = String(plugin.name || pluginId);
  const bridgeScript = `
<script data-dsh-plugin-bridge="1">
(function () {
  if (window.__DSH_BRIDGE_READY__) return;
  window.__DSH_BRIDGE_READY__ = true;
  var PLUGIN_ID = ${JSON.stringify(pluginId)};
  var PLUGIN_NAME = ${JSON.stringify(pluginName)};
  var pending = new Map();
  var themeListeners = [];
  var currentCtx = { pluginId: PLUGIN_ID, pluginName: PLUGIN_NAME, theme: 'dark' };

  function applyThemeVars(theme) {
    var isLight = theme === 'light';
    var root = document.documentElement;
    if (root) {
      root.setAttribute('data-theme', isLight ? 'light' : 'dark');
      root.style.setProperty('--dsh-bg', isLight ? '#ffffff' : '#070709');
      root.style.setProperty('--dsh-canvas', isLight ? '#f6f7f9' : '#0b0c10');
      root.style.setProperty('--dsh-elev', isLight ? '#ffffff' : '#13151c');
      root.style.setProperty('--dsh-text', isLight ? '#181c26' : '#f3f4f6');
      root.style.setProperty('--dsh-muted', isLight ? '#5f687a' : '#989ba6');
      root.style.setProperty('--dsh-border', isLight ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.12)');
      root.style.setProperty('--dsh-accent', isLight ? '#2563eb' : '#5b8ef7');
    }
  }

  function showPluginErrorBanner(msg) {
    try {
      var bannerId = '__dsh_plugin_err_banner__';
      var el = document.getElementById(bannerId);
      if (!el) {
        el = document.createElement('div');
        el.id = bannerId;
        el.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:99999;background:#2b1215;color:#fecaca;border:1px solid #f87171;border-radius:8px;padding:7px 10px;font-size:11.5px;display:flex;align-items:center;justify-content:space-between;gap:8px;box-shadow:0 6px 20px rgba(0,0,0,0.4);';
        (document.body || document.documentElement).appendChild(el);
      }
      el.innerHTML = '';
      var span = document.createElement('span');
      span.textContent = '插件脚本提示：' + String(msg || '未知异常');
      var actions = document.createElement('span');
      actions.style.cssText = 'display:inline-flex;gap:6px;flex-shrink:0;';
      var reloadBtn = document.createElement('button');
      reloadBtn.textContent = '重载';
      reloadBtn.style.cssText = 'background:#7f1d1d;color:#fff;border:none;border-radius:5px;padding:2px 8px;cursor:pointer;font-size:11px;';
      reloadBtn.onclick = function () { location.reload(); };
      var closeBtn = document.createElement('button');
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:transparent;color:#fecaca;border:1px solid rgba(254,202,202,0.4);border-radius:5px;padding:1px 6px;cursor:pointer;font-size:11px;';
      closeBtn.onclick = function () { el.remove(); };
      actions.appendChild(reloadBtn);
      actions.appendChild(closeBtn);
      el.appendChild(span);
      el.appendChild(actions);
    } catch (_) {}
  }

  window.addEventListener('error', function (ev) {
    showPluginErrorBanner(ev && ev.message ? ev.message : '运行时脚本错误');
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev && ev.reason ? (ev.reason.message || String(ev.reason)) : 'Promise 未处理异常';
    showPluginErrorBanner(reason);
  });

  window.addEventListener('message', function (ev) {
    var data = ev && ev.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'dsh-plugin:theme') {
      currentCtx.theme = data.theme === 'light' ? 'light' : 'dark';
      applyThemeVars(currentCtx.theme);
      themeListeners.forEach(function (fn) { try { fn(currentCtx.theme); } catch (_) {} });
      return;
    }
    if (data.type === 'dsh-plugin:reply' && data.reqId && pending.has(data.reqId)) {
      var h = pending.get(data.reqId);
      pending.delete(data.reqId);
      if (data.ok === false) h.reject(new Error(data.error || 'Bridge call failed'));
      else h.resolve(data.data);
    }
  });

  function callHost(action, payload) {
    return new Promise(function (resolve, reject) {
      var reqId = 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
      var timer = setTimeout(function () {
        if (pending.has(reqId)) {
          pending.delete(reqId);
          resolve(null);
        }
      }, 2000);
      pending.set(reqId, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); }
      });
      try {
        window.parent.postMessage({ type: action, pluginId: PLUGIN_ID, reqId: reqId, payload: payload || {} }, '*');
      } catch (e) {
        clearTimeout(timer);
        pending.delete(reqId);
        resolve(null);
      }
    });
  }

  window.DSHPlugin = {
    pluginId: PLUGIN_ID,
    pluginName: PLUGIN_NAME,
    getContext: function () { return Object.assign({}, currentCtx); },
    onThemeChange: function (cb) {
      if (typeof cb === 'function') {
        themeListeners.push(cb);
        try { cb(currentCtx.theme); } catch (_) {}
      }
    },
    insertPrompt: function (text) {
      return callHost('dsh-plugin:insertPrompt', { text: String(text || '') });
    },
    toast: function (title, detail, level) {
      return callHost('dsh-plugin:toast', { title: String(title || PLUGIN_NAME), detail: String(detail || ''), level: level || 'info' });
    },
    storage: {
      get: function (key) { return callHost('dsh-plugin:storage:get', { key: String(key || '') }); },
      set: function (key, value) { return callHost('dsh-plugin:storage:set', { key: String(key || ''), value: value }); },
      remove: function (key) { return callHost('dsh-plugin:storage:remove', { key: String(key || '') }); }
    }
  };

  applyThemeVars(currentCtx.theme);
  callHost('dsh-plugin:init', {}).then(function (ctx) {
    if (ctx && ctx.theme) {
      currentCtx.theme = ctx.theme;
      applyThemeVars(ctx.theme);
      themeListeners.forEach(function (fn) { try { fn(currentCtx.theme); } catch (_) {} });
    }
  });
})();
</script>`;

  const raw = String(html || '');
  if (/<head[^>]*>/i.test(raw)) {
    return raw.replace(/<head[^>]*>/i, (m) => `${m}\n${bridgeScript}`);
  }
  if (/<html[^>]*>/i.test(raw)) {
    return raw.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${bridgeScript}</head>`);
  }
  return `${bridgeScript}\n${raw}`;
}

function copyDirFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_COPY_DIRS.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(src, dest);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dest);
    }
  }
}

export class AppPluginManager {
  constructor({ appPluginsDir, emitEvent = null }) {
    this.appPluginsDir = path.resolve(appPluginsDir);
    this.registryPath = path.join(this.appPluginsDir, 'registry.json');
    this.emitEvent = emitEvent;
    this.plugins = [];
    fs.mkdirSync(this.appPluginsDir, { recursive: true });
  }

  #loadRegistry() {
    if (!fs.existsSync(this.registryPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  #saveRegistry() {
    fs.mkdirSync(this.appPluginsDir, { recursive: true });
    fs.writeFileSync(this.registryPath, JSON.stringify(this.plugins, null, 2), 'utf8');
  }

  #formatPlugin(record) {
    const mode = record.mode === 'url' ? 'url' : 'local';
    const entry = record.entry || 'index.html';
    const pluginDir = mode === 'local' ? path.join(this.appPluginsDir, record.id) : '';
    return {
      ...record,
      mode,
      entry,
      entryUrl: mode === 'local' ? `/app-plugins/${encodeURIComponent(record.id)}/${entry}` : '',
      pluginDir
    };
  }

  #emitChanged(action, pluginId) {
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, {
      category: 'app',
      action,
      pluginId
    });
  }

  bootstrapAndHeal() {
    const rawList = this.#loadRegistry();
    const byId = new Map();
    for (const item of rawList) {
      if (!item?.id) continue;
      byId.set(item.id, item);
    }

    // Discover manually dropped subdirectories inside appPluginsDir
    for (const entry of fs.readdirSync(this.appPluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dirName = entry.name;
      if (byId.has(dirName)) continue;
      const safeId = makeUniquePluginId(dirName, new Set(byId.keys()));
      const targetDir = path.join(this.appPluginsDir, safeId);
      if (safeId !== dirName) {
        fs.renameSync(path.join(this.appPluginsDir, dirName), targetDir);
      }
      const adapted = adaptAndRepairLocalPluginDir(targetDir, { id: safeId });
      const now = Date.now();
      byId.set(safeId, {
        id: safeId,
        name: adapted.manifest.name,
        shortName: adapted.manifest.shortName,
        description: adapted.manifest.description,
        version: adapted.manifest.version,
        mode: 'local',
        template: 'imported',
        entry: adapted.entry,
        url: '',
        enabled: true,
        health: 'ok',
        warnings: adapted.warnings,
        createdAt: now,
        updatedAt: now
      });
    }

    // Validate/heal registered plugins
    const nextList = [];
    for (const rec of byId.values()) {
      if (rec.mode === 'url') {
        try {
          const normUrl = normalizePluginUrl(rec.url);
          nextList.push({ ...rec, url: normUrl, health: 'ok', warnings: [] });
        } catch (err) {
          nextList.push({ ...rec, health: 'warn', warnings: [err.message] });
        }
      } else {
        const dir = path.join(this.appPluginsDir, rec.id);
        const adapted = adaptAndRepairLocalPluginDir(dir, rec);
        nextList.push({
          ...rec,
          entry: adapted.entry,
          health: 'ok',
          warnings: adapted.warnings,
          updatedAt: adapted.repaired ? Date.now() : rec.updatedAt || Date.now()
        });
      }
    }

    this.plugins = nextList;
    this.#saveRegistry();
    return this.list();
  }

  list() {
    return this.plugins.map((p) => this.#formatPlugin(p));
  }

  get(pluginId) {
    const found = this.plugins.find((p) => p.id === pluginId);
    return found ? this.#formatPlugin(found) : null;
  }

  create({
    id = '',
    name = '',
    shortName = '',
    description = '',
    mode = 'local',
    template = 'starter',
    url = '',
    customHtml = ''
  } = {}) {
    const cleanName = String(name || '').trim() || '自定义应用插件';
    const existingIds = new Set(this.plugins.map((p) => p.id));
    const safeId = makeUniquePluginId(id || cleanName, existingIds);
    const cleanShort = String(shortName || cleanName).trim().slice(0, 14) || safeId;
    const cleanDesc = String(description || '').trim();
    const now = Date.now();

    if (mode === 'url') {
      const normalizedUrl = normalizePluginUrl(url);
      const record = {
        id: safeId,
        name: cleanName,
        shortName: cleanShort,
        description: cleanDesc || `外部应用页面：${normalizedUrl}`,
        version: '1.0.0',
        mode: 'url',
        template: 'url',
        entry: '',
        url: normalizedUrl,
        enabled: true,
        health: 'ok',
        warnings: [],
        createdAt: now,
        updatedAt: now
      };
      this.plugins.unshift(record);
      this.#saveRegistry();
      this.#emitChanged('app_created', safeId);
      return this.#formatPlugin(record);
    }

    const pluginDir = path.join(this.appPluginsDir, safeId);
    fs.mkdirSync(pluginDir, { recursive: true });
    const htmlContent = String(customHtml || '').trim()
      ? String(customHtml)
      : buildAppPluginTemplateHtml(template, { name: cleanName, description: cleanDesc });
    fs.writeFileSync(path.join(pluginDir, 'index.html'), htmlContent, 'utf8');

    const adapted = adaptAndRepairLocalPluginDir(pluginDir, {
      id: safeId,
      name: cleanName,
      shortName: cleanShort,
      description: cleanDesc,
      template
    });

    const record = {
      id: safeId,
      name: cleanName,
      shortName: cleanShort,
      description: cleanDesc || '自定义本地应用插件（已接入 SDK 桥接）',
      version: '1.0.0',
      mode: 'local',
      template: APP_PLUGIN_TEMPLATES[template] ? template : 'starter',
      entry: adapted.entry,
      url: '',
      enabled: true,
      health: 'ok',
      warnings: adapted.warnings.filter((w) => !w.includes('未发现 manifest.json')),
      createdAt: now,
      updatedAt: now
    };
    this.plugins.unshift(record);
    this.#saveRegistry();
    this.#emitChanged('app_created', safeId);
    return this.#formatPlugin(record);
  }

  importLocalDir({ sourceDir, id = '', name = '', shortName = '', description = '' } = {}) {
    const rawDir = String(sourceDir || '').trim();
    if (!rawDir) {
      throw new Error('请选择要导入的本地插件文件夹');
    }
    const resolvedSrc = path.resolve(rawDir);
    if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) {
      throw new Error(`插件目录不存在或不是有效文件夹: ${resolvedSrc}`);
    }

    let manifestGuess = {};
    const srcManifestPath = path.join(resolvedSrc, 'manifest.json');
    if (fs.existsSync(srcManifestPath)) {
      try {
        manifestGuess = JSON.parse(fs.readFileSync(srcManifestPath, 'utf8')) || {};
      } catch {}
    }

    const baseName = String(name || manifestGuess.name || path.basename(resolvedSrc)).trim() || '导入应用插件';
    const existingIds = new Set(this.plugins.map((p) => p.id));
    const safeId = makeUniquePluginId(id || manifestGuess.id || baseName, existingIds);
    const destDir = path.join(this.appPluginsDir, safeId);

    copyDirFiltered(resolvedSrc, destDir);

    const adapted = adaptAndRepairLocalPluginDir(destDir, {
      id: safeId,
      name: baseName,
      shortName: shortName || manifestGuess.shortName || baseName.slice(0, 14),
      description: description || manifestGuess.description || ''
    });

    const now = Date.now();
    const record = {
      id: safeId,
      name: adapted.manifest.name,
      shortName: adapted.manifest.shortName,
      description: adapted.manifest.description || `从本地目录导入 (${path.basename(resolvedSrc)})`,
      version: adapted.manifest.version || '1.0.0',
      mode: 'local',
      template: 'imported',
      entry: adapted.entry,
      url: '',
      enabled: true,
      health: 'ok',
      warnings: adapted.warnings,
      sourceDir: resolvedSrc,
      createdAt: now,
      updatedAt: now
    };
    this.plugins.unshift(record);
    this.#saveRegistry();
    this.#emitChanged('app_imported', safeId);
    return {
      plugin: this.#formatPlugin(record),
      repaired: adapted.repaired,
      warnings: adapted.warnings
    };
  }

  update(pluginId, patch = {}) {
    const idx = this.plugins.findIndex((p) => p.id === pluginId);
    if (idx < 0) {
      throw new Error(`未找到应用插件: ${pluginId}`);
    }
    const prev = this.plugins[idx];
    const next = {
      ...prev,
      name: patch.name !== undefined ? String(patch.name).trim() || prev.name : prev.name,
      shortName:
        patch.shortName !== undefined
          ? String(patch.shortName).trim().slice(0, 14) || prev.shortName
          : prev.shortName,
      description:
        patch.description !== undefined ? String(patch.description).trim() : prev.description,
      updatedAt: Date.now()
    };

    if (next.mode === 'url') {
      if (patch.url !== undefined) {
        next.url = normalizePluginUrl(patch.url);
      }
      next.health = 'ok';
      next.warnings = [];
    } else {
      const dir = path.join(this.appPluginsDir, next.id);
      if (patch.customHtml !== undefined && String(patch.customHtml).trim()) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, next.entry || 'index.html'), String(patch.customHtml), 'utf8');
      }
      const adapted = adaptAndRepairLocalPluginDir(dir, next);
      next.entry = adapted.entry;
      next.health = 'ok';
      next.warnings = adapted.warnings.filter((w) => !w.includes('未发现 manifest.json'));
    }

    this.plugins[idx] = next;
    this.#saveRegistry();
    this.#emitChanged('app_updated', next.id);
    return this.#formatPlugin(next);
  }

  toggle(pluginId, enabled) {
    const idx = this.plugins.findIndex((p) => p.id === pluginId);
    if (idx < 0) {
      throw new Error(`未找到应用插件: ${pluginId}`);
    }
    const nextEnabled = Boolean(enabled);
    let current = { ...this.plugins[idx], enabled: nextEnabled, updatedAt: Date.now() };
    if (nextEnabled) {
      if (current.mode === 'local') {
        const adapted = adaptAndRepairLocalPluginDir(path.join(this.appPluginsDir, current.id), current);
        current.entry = adapted.entry;
        current.health = 'ok';
        current.warnings = adapted.warnings;
      } else {
        current.url = normalizePluginUrl(current.url);
        current.health = 'ok';
        current.warnings = [];
      }
    }
    this.plugins[idx] = current;
    this.#saveRegistry();
    this.#emitChanged('app_toggled', current.id);
    return this.#formatPlugin(current);
  }

  repair(pluginId = null, { forceEnable = true } = {}) {
    const targets = pluginId
      ? this.plugins.filter((p) => p.id === pluginId)
      : this.plugins;
    if (pluginId && targets.length === 0) {
      throw new Error(`未找到应用插件: ${pluginId}`);
    }

    const results = [];
    let repairedCount = 0;

    for (const item of targets) {
      const idx = this.plugins.findIndex((p) => p.id === item.id);
      if (idx < 0) continue;
      if (item.mode === 'url') {
        let nextUrl = item.url;
        let warnings = [];
        let health = 'ok';
        try {
          nextUrl = normalizePluginUrl(item.url);
        } catch (err) {
          health = 'warn';
          warnings = [err.message];
        }
        this.plugins[idx] = {
          ...item,
          url: nextUrl,
          enabled: forceEnable && health === 'ok' ? true : item.enabled,
          health,
          warnings,
          updatedAt: Date.now()
        };
        repairedCount += 1;
        results.push({ id: item.id, repaired: true, warnings });
      } else {
        const adapted = adaptAndRepairLocalPluginDir(path.join(this.appPluginsDir, item.id), item);
        this.plugins[idx] = {
          ...item,
          entry: adapted.entry,
          enabled: forceEnable ? true : item.enabled,
          health: 'ok',
          warnings: adapted.warnings,
          updatedAt: Date.now()
        };
        if (adapted.repaired || forceEnable) repairedCount += 1;
        results.push({ id: item.id, repaired: adapted.repaired, warnings: adapted.warnings });
      }
    }

    this.#saveRegistry();
    this.#emitChanged('app_repaired', pluginId || 'all');
    return {
      repairedCount,
      results,
      plugins: this.list()
    };
  }

  delete(pluginId) {
    const idx = this.plugins.findIndex((p) => p.id === pluginId);
    if (idx < 0) {
      throw new Error(`未找到应用插件: ${pluginId}`);
    }
    const [removed] = this.plugins.splice(idx, 1);
    const dir = path.join(this.appPluginsDir, removed.id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    this.#saveRegistry();
    this.#emitChanged('app_deleted', removed.id);
    return { deleted: true, pluginId: removed.id };
  }

  resolveStaticFile(pluginId, relPath = '') {
    const plugin = this.get(pluginId);
    if (!plugin || plugin.mode !== 'local') return null;
    const baseDir = path.resolve(this.appPluginsDir, plugin.id);
    const cleanRel = String(relPath || '').replace(/^\/+/, '').trim() || plugin.entry || 'index.html';
    const target = path.resolve(baseDir, cleanRel);
    const sep = path.sep;
    if (target !== baseDir && !target.startsWith(`${baseDir}${sep}`)) {
      return null;
    }
    return { plugin, filePath: target };
  }
}
