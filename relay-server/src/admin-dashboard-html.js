export function renderTelemetryAdminHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DSH 内测问题与报错看板</title>
  <style>
    :root {
      --bg: #090a0d;
      --elev: #111318;
      --elev-2: #171a21;
      --border: rgba(255, 255, 255, 0.1);
      --border-strong: rgba(255, 255, 255, 0.18);
      --text: #f3f4f6;
      --muted: #9ca3af;
      --amber: #f59e0b;
      --red: #ef4444;
      --green: #34d399;
      --blue: #60a5fa;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 13px;
      line-height: 1.5;
    }
    .shell {
      max-width: 1200px;
      margin: 0 auto;
      padding: 20px 18px 40px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 16px;
    }
    .brand {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand span {
      color: var(--muted);
      font-size: 12px;
    }
    .token-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .input, .select {
      background: var(--elev);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 7px 10px;
      font-size: 12.5px;
      outline: none;
    }
    .input:focus, .select:focus {
      border-color: var(--border-strong);
    }
    .btn {
      background: var(--elev-2);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 9px;
      padding: 7px 12px;
      font-size: 12.5px;
      cursor: pointer;
    }
    .btn:hover { background: rgba(255, 255, 255, 0.1); }
    .btn-primary {
      background: #f5f6f8;
      color: #090a0d;
      border-color: transparent;
      font-weight: 600;
    }
    .btn-primary:hover { background: #ffffff; }
    .btn-danger {
      color: #fca5a5;
      border-color: rgba(239, 68, 68, 0.35);
    }
    .btn-danger:hover { background: rgba(239, 68, 68, 0.15); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    .kpi-card {
      background: var(--elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
    }
    .kpi-label {
      color: var(--muted);
      font-size: 11.5px;
      margin-bottom: 4px;
    }
    .kpi-val {
      font-size: 20px;
      font-weight: 700;
      font-family: var(--mono);
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 14px;
      padding: 10px 12px;
      background: var(--elev);
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .toolbar .search {
      flex: 1;
      min-width: 220px;
    }
    .layout {
      display: grid;
      grid-template-columns: 1.05fr 1fr;
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 900px) {
      .layout { grid-template-columns: 1fr; }
    }
    .panel {
      background: var(--elev);
      border: 1px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
    }
    .panel-head {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-weight: 600;
      font-size: 12.5px;
      color: var(--muted);
    }
    .report-list {
      max-height: 68vh;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .report-row {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 5px;
      transition: background-color 0.12s ease;
    }
    .report-row:last-child { border-bottom: none; }
    .report-row:hover { background: rgba(255, 255, 255, 0.03); }
    .report-row.active { background: rgba(255, 255, 255, 0.06); }
    .row-top {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 11px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.04);
      color: var(--text);
    }
    .pill.is-error { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.1); }
    .pill.is-feedback { color: #93c5fd; border-color: rgba(96, 165, 250, 0.35); background: rgba(96, 165, 250, 0.1); }
    .pill.is-open { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); background: rgba(245, 158, 11, 0.1); }
    .pill.is-resolved { color: var(--green); border-color: rgba(52, 211, 153, 0.35); background: rgba(52, 211, 153, 0.1); }
    .pill.is-ignored { color: var(--muted); }
    .row-time {
      margin-left: auto;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .row-summary {
      font-size: 12.5px;
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .row-meta {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .detail-body {
      padding: 14px;
      max-height: 68vh;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .detail-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .kv-box {
      background: var(--elev-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 6px 12px;
      font-size: 11.5px;
    }
    .kv-item span { color: var(--muted); display: block; font-size: 10.5px; }
    .kv-item strong { font-family: var(--mono); font-weight: 500; word-break: break-all; }
    .desc-box {
      background: var(--elev-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .evt-card {
      background: var(--elev-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .evt-head {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 11.5px;
    }
    .evt-stack {
      margin: 0;
      padding: 8px;
      border-radius: 8px;
      background: #06070a;
      border: 1px solid var(--border);
      color: var(--muted);
      font-family: var(--mono);
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 200px;
      overflow-y: auto;
    }
    .empty {
      padding: 36px 16px;
      text-align: center;
      color: var(--muted);
    }
    .auth-notice {
      padding: 14px;
      margin-bottom: 14px;
      border-radius: 12px;
      border: 1px solid rgba(245, 158, 11, 0.35);
      background: rgba(245, 158, 11, 0.08);
      color: #fde68a;
      display: none;
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="topbar">
      <div class="brand">
        <h1>DSH 内测问题与报错看板</h1>
        <span>仅采集脱敏后的软件运行异常与主动反馈（5 分钟滚动窗口）</span>
      </div>
      <div class="token-bar">
        <input id="adminTokenInput" type="password" class="input" placeholder="输入管理口令 (RELAY_ADMIN_TOKEN)" style="min-width:250px;" />
        <button id="btnSaveToken" type="button" class="btn btn-primary">连接看板</button>
      </div>
    </div>

    <div id="authNotice" class="auth-notice"></div>

    <div class="kpi-grid">
      <div class="kpi-card"><div class="kpi-label">待处理</div><div id="kpiOpen" class="kpi-val">-</div></div>
      <div class="kpi-card"><div class="kpi-label">近 24 小时</div><div id="kpi24h" class="kpi-val">-</div></div>
      <div class="kpi-card"><div class="kpi-label">自动报错</div><div id="kpiAuto" class="kpi-val">-</div></div>
      <div class="kpi-card"><div class="kpi-label">主动反馈</div><div id="kpiFeedback" class="kpi-val">-</div></div>
      <div class="kpi-card"><div class="kpi-label">已解决</div><div id="kpiResolved" class="kpi-val">-</div></div>
    </div>

    <div class="toolbar">
      <select id="filterType" class="select">
        <option value="all">全部类型</option>
        <option value="feedback">主动反馈</option>
        <option value="auto_error">自动报错</option>
      </select>
      <select id="filterStatus" class="select">
        <option value="all">全部状态</option>
        <option value="open" selected>待处理</option>
        <option value="resolved">已处理</option>
        <option value="ignored">已忽略</option>
      </select>
      <input id="filterQuery" class="input search" placeholder="搜索错误码、模块名、反馈描述、版本..." />
      <button id="btnRefresh" type="button" class="btn">刷新</button>
    </div>

    <div class="layout">
      <section class="panel">
        <div class="panel-head">
          <span>问题列表</span>
          <span id="listCountMeta">0 条</span>
        </div>
        <div id="reportList" class="report-list">
          <div class="empty">请先输入管理口令并点击「连接看板」</div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <span>详情与近 5 分钟运行日志</span>
          <span id="detailIdMeta">-</span>
        </div>
        <div id="detailBody" class="detail-body">
          <div class="empty">点击左侧任意记录查看详情</div>
        </div>
      </section>
    </div>
  </div>

  <script>
    const TOKEN_KEY = 'dsh_telemetry_admin_token';
    const state = {
      token: sessionStorage.getItem(TOKEN_KEY) || '',
      items: [],
      selectedId: null
    };

    const $ = (id) => document.getElementById(id);
    $('adminTokenInput').value = state.token;

    function fmtTime(ts) {
      if (!ts) return '-';
      try {
        return new Date(ts).toLocaleString('zh-CN', { hour12: false });
      } catch {
        return String(ts);
      }
    }

    function showNotice(msg) {
      const el = $('authNotice');
      if (!msg) {
        el.style.display = 'none';
        el.textContent = '';
        return;
      }
      el.style.display = 'block';
      el.textContent = msg;
    }

    async function apiFetch(path, options = {}) {
      const headers = { ...(options.headers || {}) };
      if (state.token) headers['X-Admin-Token'] = state.token;
      if (options.body) headers['Content-Type'] = 'application/json';
      const res = await fetch(path, { ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || ('HTTP ' + res.status));
        err.status = res.status;
        throw err;
      }
      return data;
    }

    function renderList() {
      const listEl = $('reportList');
      listEl.innerHTML = '';
      $('listCountMeta').textContent = state.items.length + ' 条';
      if (state.items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '暂无符合条件的记录';
        listEl.appendChild(empty);
        return;
      }
      for (const item of state.items) {
        const row = document.createElement('div');
        row.className = 'report-row' + (item.id === state.selectedId ? ' active' : '');

        const top = document.createElement('div');
        top.className = 'row-top';

        const pType = document.createElement('span');
        pType.className = 'pill ' + (item.type === 'auto_error' ? 'is-error' : 'is-feedback');
        pType.textContent = item.type === 'auto_error' ? '自动报错' : '用户反馈';
        top.appendChild(pType);

        const pCat = document.createElement('span');
        pCat.className = 'pill';
        pCat.textContent = item.category || 'other';
        top.appendChild(pCat);

        const pStatus = document.createElement('span');
        pStatus.className = 'pill is-' + (item.status || 'open');
        pStatus.textContent = item.status === 'resolved' ? '已处理' : item.status === 'ignored' ? '已忽略' : '待处理';
        top.appendChild(pStatus);

        if ((item.occurrences || 1) > 1) {
          const pOcc = document.createElement('span');
          pOcc.className = 'pill';
          pOcc.textContent = '×' + item.occurrences;
          top.appendChild(pOcc);
        }

        const timeEl = document.createElement('span');
        timeEl.className = 'row-time';
        timeEl.textContent = fmtTime(item.lastSeenAt || item.receivedAt);
        top.appendChild(timeEl);

        const summary = document.createElement('div');
        summary.className = 'row-summary';
        const firstMsg = item.description || (item.events && item.events[item.events.length - 1]?.message) || item.fingerprint || '(无摘要)';
        summary.textContent = firstMsg;

        const meta = document.createElement('div');
        meta.className = 'row-meta';
        meta.textContent = [
          'v' + (item.env?.appVersion || '?'),
          item.env?.platform || '',
          '事件:' + (item.events?.length || 0),
          item.env?.installId ? '实例:' + String(item.env.installId).slice(0, 8) : ''
        ].filter(Boolean).join(' · ');

        row.appendChild(top);
        row.appendChild(summary);
        row.appendChild(meta);
        row.onclick = () => {
          state.selectedId = item.id;
          renderList();
          renderDetail(item);
        };
        listEl.appendChild(row);
      }
    }

    function renderDetail(item) {
      const box = $('detailBody');
      box.innerHTML = '';
      if (!item) {
        $('detailIdMeta').textContent = '-';
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = '点击左侧任意记录查看详情';
        box.appendChild(empty);
        return;
      }
      $('detailIdMeta').textContent = item.id;

      const actions = document.createElement('div');
      actions.className = 'detail-actions';
      const mkBtn = (label, nextStatus, cls = 'btn') => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.textContent = label;
        b.onclick = async () => {
          await apiFetch('/api/telemetry/reports/' + encodeURIComponent(item.id), {
            method: 'PATCH',
            body: JSON.stringify({ status: nextStatus })
          });
          await loadReports();
        };
        return b;
      };
      if (item.status !== 'resolved') actions.appendChild(mkBtn('标记已处理', 'resolved', 'btn btn-primary'));
      if (item.status !== 'open') actions.appendChild(mkBtn('重新打开', 'open'));
      if (item.status !== 'ignored') actions.appendChild(mkBtn('忽略', 'ignored'));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger';
      delBtn.textContent = '删除';
      delBtn.onclick = async () => {
        await apiFetch('/api/telemetry/reports/' + encodeURIComponent(item.id), { method: 'DELETE' });
        state.selectedId = null;
        await loadReports();
      };
      actions.appendChild(delBtn);
      box.appendChild(actions);

      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'desc-box';
        desc.textContent = item.description;
        box.appendChild(desc);
      }

      const kv = document.createElement('div');
      kv.className = 'kv-box';
      const pairs = [
        ['版本', item.env?.appVersion || '-'],
        ['系统', [item.env?.platform, item.env?.arch, item.env?.osRelease].filter(Boolean).join(' ') || '-'],
        ['Node', item.env?.nodeVersion || '-'],
        ['出现次数', String(item.occurrences || 1)],
        ['首次上报', fmtTime(item.receivedAt)],
        ['最近出现', fmtTime(item.lastSeenAt || item.receivedAt)],
        ['匿名实例 ID', item.env?.installId || '-'],
        ['运行时长(s)', item.env?.uptimeSec !== undefined ? String(item.env.uptimeSec) : '-']
      ];
      for (const [k, v] of pairs) {
        const cell = document.createElement('div');
        cell.className = 'kv-item';
        const s = document.createElement('span');
        s.textContent = k;
        const st = document.createElement('strong');
        st.textContent = v;
        cell.appendChild(s);
        cell.appendChild(st);
        kv.appendChild(cell);
      }
      box.appendChild(kv);

      const evts = Array.isArray(item.events) ? item.events : [];
      if (evts.length === 0) {
        const noEvt = document.createElement('div');
        noEvt.className = 'desc-box';
        noEvt.textContent = '近 5 分钟内无报错事件附带';
        box.appendChild(noEvt);
      } else {
        for (const evt of [...evts].reverse()) {
          const card = document.createElement('div');
          card.className = 'evt-card';
          const head = document.createElement('div');
          head.className = 'evt-head';

          const pSrc = document.createElement('span');
          pSrc.className = 'pill ' + (evt.level === 'error' ? 'is-error' : '');
          pSrc.textContent = [evt.source, evt.category, evt.code].filter(Boolean).join(' · ');
          head.appendChild(pSrc);

          if (evt.module) {
            const pMod = document.createElement('span');
            pMod.className = 'pill';
            pMod.textContent = evt.module;
            head.appendChild(pMod);
          }

          const t = document.createElement('span');
          t.className = 'row-time';
          t.textContent = fmtTime(evt.ts);
          head.appendChild(t);

          const msg = document.createElement('div');
          msg.textContent = evt.message || '(空消息)';

          card.appendChild(head);
          card.appendChild(msg);

          if (evt.meta && Object.keys(evt.meta).length > 0) {
            const metaLine = document.createElement('div');
            metaLine.className = 'row-meta';
            metaLine.textContent = JSON.stringify(evt.meta);
            card.appendChild(metaLine);
          }
          if (evt.stack) {
            const pre = document.createElement('pre');
            pre.className = 'evt-stack';
            pre.textContent = evt.stack;
            card.appendChild(pre);
          }
          box.appendChild(card);
        }
      }
    }

    async function loadReports() {
      if (!state.token) {
        showNotice('请输入管理口令（位于服务端 RELAY_ADMIN_TOKEN 或 data/admin-token.txt）后点击「连接看板」。');
        return;
      }
      try {
        const params = new URLSearchParams({
          type: $('filterType').value,
          status: $('filterStatus').value,
          q: $('filterQuery').value.trim(),
          limit: '150'
        });
        const data = await apiFetch('/api/telemetry/reports?' + params.toString());
        showNotice('');
        const s = data.summary || {};
        $('kpiOpen').textContent = s.open ?? 0;
        $('kpi24h').textContent = s.last24h ?? 0;
        $('kpiAuto').textContent = s.autoErrors ?? 0;
        $('kpiFeedback').textContent = s.feedbacks ?? 0;
        $('kpiResolved').textContent = s.resolved ?? 0;
        state.items = Array.isArray(data.items) ? data.items : [];
        const selected = state.items.find((x) => x.id === state.selectedId) || state.items[0] || null;
        state.selectedId = selected ? selected.id : null;
        renderList();
        renderDetail(selected);
      } catch (err) {
        if (err.status === 401) {
          showNotice('管理口令无效或未授权，请核对 RELAY_ADMIN_TOKEN / data/admin-token.txt。');
        } else {
          showNotice('加载失败：' + (err.message || '未知错误'));
        }
      }
    }

    $('btnSaveToken').onclick = () => {
      state.token = $('adminTokenInput').value.trim();
      sessionStorage.setItem(TOKEN_KEY, state.token);
      loadReports();
    };
    $('btnRefresh').onclick = loadReports;
    $('filterType').onchange = loadReports;
    $('filterStatus').onchange = loadReports;
    $('filterQuery').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadReports();
    });

    if (state.token) loadReports();
  </script>
</body>
</html>
`;
}
