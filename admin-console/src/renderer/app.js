const api = window.dshAdminApi;
const $ = (id) => document.getElementById(id);

const state = {
  settings: null,
  activeTab: 'bugs',
  reports: [],
  selectedReportId: null,
  knownOpenIds: null,
  pollTimer: null,
  localArtifacts: [],
  selectedFilePaths: new Set(),
  remoteFiles: [],
  uploading: false,
  building: false
};

function toast(msg) {
  const area = $('toastArea');
  if (!area) return;
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.textContent = msg;
  area.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function showBanner(msg = '') {
  const el = $('bannerNotice');
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.classList.remove('hidden');
    el.textContent = msg;
  }
}

function fmtTime(ts) {
  if (!ts) return '-';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(ts);
  }
}

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function setTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.nav-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-view').forEach((v) => {
    v.classList.toggle('hidden', v.id !== `view-${tabName}`);
  });
  if (tabName === 'releases') {
    void refreshLocalDist();
    void refreshRemoteReleases();
  }
}

function formatReportForAi(item) {
  const lines = [
    `[DSH 内测问题单] ${item.id}`,
    `类型: ${item.type === 'auto_error' ? '自动报错' : '用户反馈'} (${item.category || 'other'})`,
    `状态: ${item.status} · 出现次数: ${item.occurrences || 1}`,
    `环境: v${item.env?.appVersion || '?'} | ${[item.env?.platform, item.env?.arch, item.env?.osRelease].filter(Boolean).join(' ')} | Node ${item.env?.nodeVersion || '?'}`,
    `时间: ${fmtTime(item.lastSeenAt || item.receivedAt)}`
  ];
  if (item.description) {
    lines.push(`用户说明: ${item.description}`);
  }
  const evts = Array.isArray(item.events) ? item.events : [];
  if (evts.length > 0) {
    lines.push('--- 近 5 分钟脱敏诊断事件 ---');
    for (const evt of evts) {
      lines.push(`[${fmtTime(evt.ts)}] [${evt.source}/${evt.category}] ${evt.code || ''} (${evt.module || ''}): ${evt.message}`);
      if (evt.stack) lines.push(evt.stack);
    }
  }
  return lines.join('\n');
}

function renderReportList() {
  const box = $('reportList');
  box.innerHTML = '';
  $('listCountMeta').textContent = `${state.reports.length} 条`;
  if (state.reports.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = state.settings?.hasToken ? '暂无符合条件的报错或反馈' : '请先在「连接设置」中填入管理口令';
    box.appendChild(empty);
    return;
  }

  for (const item of state.reports) {
    const row = document.createElement('div');
    row.className = `report-row${item.id === state.selectedReportId ? ' active' : ''}`;

    const top = document.createElement('div');
    top.className = 'row-top';

    const pType = document.createElement('span');
    pType.className = `pill ${item.type === 'auto_error' ? 'is-error' : 'is-feedback'}`;
    pType.textContent = item.type === 'auto_error' ? '自动报错' : '用户反馈';
    top.appendChild(pType);

    const pCat = document.createElement('span');
    pCat.className = 'pill';
    pCat.textContent = item.category || 'other';
    top.appendChild(pCat);

    const pStatus = document.createElement('span');
    pStatus.className = `pill is-${item.status || 'open'}`;
    pStatus.textContent = item.status === 'resolved' ? '已处理' : item.status === 'ignored' ? '已忽略' : '待处理';
    top.appendChild(pStatus);

    if ((item.occurrences || 1) > 1) {
      const pOcc = document.createElement('span');
      pOcc.className = 'pill';
      pOcc.textContent = `×${item.occurrences}`;
      top.appendChild(pOcc);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'row-time';
    timeEl.textContent = fmtTime(item.lastSeenAt || item.receivedAt);
    top.appendChild(timeEl);

    const summary = document.createElement('div');
    summary.className = 'row-summary';
    const lastEvt = Array.isArray(item.events) && item.events.length > 0 ? item.events[item.events.length - 1] : null;
    summary.textContent = item.description || lastEvt?.message || item.fingerprint || '(无摘要)';

    const meta = document.createElement('div');
    meta.className = 'row-meta';
    meta.textContent = [
      `v${item.env?.appVersion || '?'}`,
      item.env?.platform || '',
      `事件:${item.events?.length || 0}`,
      item.env?.installId ? `实例:${String(item.env.installId).slice(0, 8)}` : ''
    ]
      .filter(Boolean)
      .join(' · ');

    row.appendChild(top);
    row.appendChild(summary);
    row.appendChild(meta);
    row.onclick = () => {
      state.selectedReportId = item.id;
      renderReportList();
      renderReportDetail(item);
    };
    box.appendChild(row);
  }
}

function renderReportDetail(item) {
  const box = $('detailBody');
  box.innerHTML = '';
  if (!item) {
    $('detailIdMeta').textContent = '-';
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = '点击左侧任意记录查看详情';
    box.appendChild(empty);
    return;
  }
  $('detailIdMeta').textContent = item.id;

  const actions = document.createElement('div');
  actions.className = 'detail-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-sm';
  copyBtn.textContent = '复制诊断文本（发给 AI 修复）';
  copyBtn.onclick = async () => {
    await api.copyText(formatReportForAi(item));
    toast('已复制脱敏诊断文本到剪贴板');
  };
  actions.appendChild(copyBtn);

  const mkStatusBtn = (label, nextStatus, cls = 'btn btn-sm') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.onclick = async () => {
      await api.updateReportStatus(item.id, nextStatus);
      toast(`状态已更新为「${label}」`);
      await refreshReports({ notifyNew: false });
    };
    return b;
  };
  if (item.status !== 'resolved') actions.appendChild(mkStatusBtn('标记已处理', 'resolved', 'btn btn-sm btn-primary'));
  if (item.status !== 'open') actions.appendChild(mkStatusBtn('重新打开', 'open'));
  if (item.status !== 'ignored') actions.appendChild(mkStatusBtn('忽略', 'ignored'));

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn-sm btn-danger';
  delBtn.textContent = '删除';
  delBtn.onclick = async () => {
    await api.deleteReport(item.id);
    state.selectedReportId = null;
    toast('已删除该记录');
    await refreshReports({ notifyNew: false });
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
    ['应用版本', item.env?.appVersion || '-'],
    ['系统', [item.env?.platform, item.env?.arch, item.env?.osRelease].filter(Boolean).join(' ') || '-'],
    ['Node', item.env?.nodeVersion || '-'],
    ['出现次数', String(item.occurrences || 1)],
    ['首次上报', fmtTime(item.receivedAt)],
    ['最近出现', fmtTime(item.lastSeenAt || item.receivedAt)],
    ['匿名实例', item.env?.installId || '-'],
    ['运行时长(s)', item.env?.uptimeSec !== undefined ? String(item.env.uptimeSec) : '-']
  ];
  for (const [k, v] of pairs) {
    const cell = document.createElement('div');
    cell.className = 'kv-item';
    const sp = document.createElement('span');
    sp.textContent = k;
    const st = document.createElement('strong');
    st.textContent = v;
    cell.appendChild(sp);
    cell.appendChild(st);
    kv.appendChild(cell);
  }
  box.appendChild(kv);

  const evts = Array.isArray(item.events) ? item.events : [];
  if (evts.length === 0) {
    const emptyEvt = document.createElement('div');
    emptyEvt.className = 'desc-box';
    emptyEvt.textContent = '近 5 分钟内无附带运行异常事件';
    box.appendChild(emptyEvt);
  } else {
    for (const evt of [...evts].reverse()) {
      const card = document.createElement('div');
      card.className = 'evt-card';
      const head = document.createElement('div');
      head.className = 'evt-head';

      const pill = document.createElement('span');
      pill.className = `pill ${evt.level === 'error' ? 'is-error' : ''}`;
      pill.textContent = [evt.source, evt.category, evt.code].filter(Boolean).join(' · ');
      head.appendChild(pill);

      if (evt.module) {
        const modPill = document.createElement('span');
        modPill.className = 'pill';
        modPill.textContent = evt.module;
        head.appendChild(modPill);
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

async function refreshReports({ notifyNew = true } = {}) {
  if (!state.settings?.hasToken) {
    $('connStatusPill').textContent = '○ 待填口令';
    $('connStatusPill').className = 'conn-pill';
    renderReportList();
    return;
  }
  try {
    const data = await api.listReports({
      type: $('filterType').value,
      status: $('filterStatus').value,
      q: $('filterQuery').value.trim(),
      limit: 150
    });
    showBanner('');
    $('connStatusPill').textContent = '● 已连接';
    $('connStatusPill').className = 'conn-pill ok';

    const s = data.summary || {};
    const openCount = Number(s.open || 0);
    $('kpiOpen').textContent = openCount;
    $('kpi24h').textContent = s.last24h ?? 0;
    $('kpiAuto').textContent = s.autoErrors ?? 0;
    $('kpiFeedback').textContent = s.feedbacks ?? 0;
    $('kpiResolved').textContent = s.resolved ?? 0;

    const badge = $('navOpenBadge');
    badge.textContent = String(openCount);
    badge.classList.toggle('hidden', openCount <= 0);

    const items = Array.isArray(data.items) ? data.items : [];
    state.reports = items;

    // Check for new open reports to notify
    if (notifyNew && state.settings?.notifyOnNewReports && $('filterStatus').value !== 'resolved' && $('filterStatus').value !== 'ignored') {
      const openItems = items.filter((r) => r.status === 'open');
      if (state.knownOpenIds === null) {
        state.knownOpenIds = new Set(openItems.map((r) => r.id));
      } else {
        const brandNew = openItems.filter((r) => !state.knownOpenIds.has(r.id));
        for (const r of openItems) state.knownOpenIds.add(r.id);
        if (brandNew.length > 0) {
          const newest = brandNew[0];
          const text = newest.description || newest.events?.[0]?.message || newest.fingerprint || '点击查看详情';
          void api.showNotification({
            title: brandNew.length > 1 ? `收到 ${brandNew.length} 条新内测问题` : `收到新${newest.type === 'auto_error' ? '报错' : '用户反馈'}`,
            body: String(text).slice(0, 120),
            reportId: newest.id
          });
        }
      }
    }

    const selected = items.find((r) => r.id === state.selectedReportId) || items[0] || null;
    state.selectedReportId = selected ? selected.id : null;
    renderReportList();
    renderReportDetail(selected);
  } catch (err) {
    $('connStatusPill').textContent = err.status === 401 ? '○ 口令无效' : '○ 连接失败';
    $('connStatusPill').className = 'conn-pill err';
    showBanner(`连接服务器失败 (${state.settings?.serverUrl}): ${err.message || '请检查网络与口令'}`);
  }
}

function renderLocalArtifacts() {
  const box = $('localArtifactsList');
  box.innerHTML = '';
  if (state.localArtifacts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = 'dist/ 下暂无打包产物，可先点击左侧「一键构建 Windows .exe」或手动选择文件';
    box.appendChild(empty);
    return;
  }

  for (const item of state.localArtifacts) {
    const row = document.createElement('label');
    row.className = 'artifact-row';

    const left = document.createElement('div');
    left.className = 'artifact-left';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = state.selectedFilePaths.has(item.path);
    chk.onchange = () => {
      if (chk.checked) state.selectedFilePaths.add(item.path);
      else state.selectedFilePaths.delete(item.path);
    };

    const name = document.createElement('span');
    name.className = 'artifact-name';
    name.textContent = item.name;
    name.title = item.path;

    left.appendChild(chk);
    left.appendChild(name);

    if (item.recommended) {
      const pill = document.createElement('span');
      pill.className = 'pill is-resolved';
      pill.textContent = '当前版本';
      left.appendChild(pill);
    }

    const sizeEl = document.createElement('span');
    sizeEl.className = 'mono muted';
    sizeEl.textContent = fmtSize(item.size);

    row.appendChild(left);
    row.appendChild(sizeEl);
    box.appendChild(row);
  }
}

async function refreshLocalDist() {
  try {
    const res = await api.scanLocalDist();
    const ver = res?.currentVersion || '-';
    $('localVersionTag').textContent = `当前 v${ver}`;
    if (!$('bumpVersionInput').value.trim() && ver && /^\d+\.\d+\.\d+$/.test(ver)) {
      const parts = ver.split('.').map(Number);
      parts[2] += 1;
      $('bumpVersionInput').value = parts.join('.');
    }
    state.localArtifacts = Array.isArray(res?.artifacts) ? res.artifacts : [];
    state.selectedFilePaths = new Set(
      state.localArtifacts.filter((a) => a.recommended).map((a) => a.path)
    );
    renderLocalArtifacts();
  } catch {}
}

async function refreshRemoteReleases() {
  const box = $('remoteReleasesList');
  if (!state.settings?.hasToken) {
    $('remoteReleaseCount').textContent = '0 个文件';
    box.innerHTML = '<div class="empty-box">请先在「连接设置」填入管理口令</div>';
    return;
  }
  try {
    const res = await api.listRemoteReleases();
    const files = Array.isArray(res?.files) ? res.files : [];
    state.remoteFiles = files;
    $('remoteReleaseCount').textContent = `${files.length} 个文件`;
    box.innerHTML = '';
    if (files.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-box';
      empty.textContent = '服务器上尚未上传任何发布文件';
      box.appendChild(empty);
      return;
    }
    for (const f of files) {
      const row = document.createElement('div');
      row.className = 'remote-row';

      const left = document.createElement('div');
      left.className = 'artifact-left';

      const name = document.createElement('span');
      name.className = 'artifact-name';
      name.textContent = f.name;

      const meta = document.createElement('span');
      meta.className = 'muted mono';
      meta.textContent = `${fmtSize(f.size)} · ${fmtTime(f.mtimeMs)}`;

      left.appendChild(name);
      left.appendChild(meta);

      const copyLinkBtn = document.createElement('button');
      copyLinkBtn.type = 'button';
      copyLinkBtn.className = 'btn btn-xs';
      copyLinkBtn.textContent = '复制下载链接';
      copyLinkBtn.onclick = async () => {
        const url = `${state.settings.serverUrl}/releases/${encodeURIComponent(f.name)}`;
        await api.copyText(url);
        toast(`已复制下载链接: ${url}`);
      };

      row.appendChild(left);
      row.appendChild(copyLinkBtn);
      box.appendChild(row);
    }
  } catch (err) {
    box.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'empty-box';
    empty.textContent = `加载线上文件失败：${err.message || '请检查连接'}`;
    box.appendChild(empty);
  }
}

function resetPollingTimer() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  const sec = Number(state.settings?.pollIntervalSec ?? 30);
  $('pollHintLabel').textContent = sec > 0 ? `自动轮询：${sec}s` : '自动轮询：已关闭';
  if (sec > 0) {
    state.pollTimer = setInterval(() => {
      void refreshReports({ notifyNew: true });
    }, sec * 1000);
  }
}

function applySettingsToUi(cfg) {
  state.settings = cfg;
  $('headerServerLabel').textContent = cfg.serverUrl;
  $('cfgServerUrl').value = cfg.serverUrl;
  $('cfgAdminToken').value = cfg.adminToken || '';
  $('cfgProjectRoot').value = cfg.projectRoot || '';
  $('cfgPollSec').value = String(cfg.pollIntervalSec ?? 30);
  $('cfgNotifyEnabled').checked = cfg.notifyOnNewReports !== false;
  resetPollingTimer();
}

async function init() {
  const cfg = await api.getSettings();
  applySettingsToUi(cfg);
  if (!cfg.hasToken) {
    setTab('settings');
  } else {
    void refreshReports({ notifyNew: true });
  }
  void refreshLocalDist();

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.onclick = () => setTab(btn.dataset.tab);
  });

  $('btnGlobalRefresh').onclick = () => {
    if (state.activeTab === 'releases') {
      void refreshLocalDist();
      void refreshRemoteReleases();
    } else {
      void refreshReports({ notifyNew: false });
    }
  };

  $('filterType').onchange = () => refreshReports({ notifyNew: false });
  $('filterStatus').onchange = () => refreshReports({ notifyNew: false });
  $('filterQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void refreshReports({ notifyNew: false });
  });

  $('btnPresetProd').onclick = () => {
    $('cfgServerUrl').value = 'https://agent.qianxiang.site';
  };
  $('btnPresetLocal').onclick = () => {
    $('cfgServerUrl').value = 'http://127.0.0.1:9550';
  };
  $('btnPickProjectRoot').onclick = async () => {
    const picked = await api.pickProjectDir();
    if (picked) $('cfgProjectRoot').value = picked;
  };
  $('btnSaveAndTest').onclick = async () => {
    const statusEl = $('settingsTestStatus');
    statusEl.textContent = '正在测试连接...';
    try {
      const saved = await api.saveSettings({
        serverUrl: $('cfgServerUrl').value.trim(),
        adminToken: $('cfgAdminToken').value.trim(),
        projectRoot: $('cfgProjectRoot').value.trim(),
        pollIntervalSec: Number($('cfgPollSec').value),
        notifyOnNewReports: Boolean($('cfgNotifyEnabled').checked)
      });
      state.knownOpenIds = null;
      applySettingsToUi(saved);
      await api.fetchHealth();
      await refreshReports({ notifyNew: false });
      statusEl.textContent = '连接成功';
      toast('配置已保存并连接成功');
    } catch (err) {
      statusEl.textContent = `测试失败：${err.message || '未知错误'}`;
      toast(`测试连接失败: ${err.message || ''}`);
    }
  };

  $('btnBumpVersion').onclick = async () => {
    const nextVer = $('bumpVersionInput').value.trim();
    try {
      const res = await api.bumpVersion(nextVer);
      toast(`版本号已同步至 v${res.version}`);
      await refreshLocalDist();
    } catch (err) {
      toast(`同步版本号失败: ${err.message || ''}`);
    }
  };

  api.onBuildLog((chunk) => {
    const pre = $('buildLogPre');
    pre.textContent += chunk;
    pre.scrollTop = pre.scrollHeight;
  });

  $('btnRunWinBuild').onclick = async () => {
    if (state.building) return;
    state.building = true;
    $('btnRunWinBuild').disabled = true;
    $('btnRunWinBuild').textContent = '构建中...';
    $('buildLogDetails').open = true;
    $('buildLogPre').textContent = '';
    $('buildStatusTag').textContent = '（正在打包 .exe，请稍候...）';
    try {
      await api.runWinBuild();
      $('buildStatusTag').textContent = '（构建成功）';
      toast('Windows 安装包构建完成！');
      await refreshLocalDist();
    } catch (err) {
      $('buildStatusTag').textContent = '（构建失败）';
      toast(`构建失败: ${err.message || ''}`);
    } finally {
      state.building = false;
      $('btnRunWinBuild').disabled = false;
      $('btnRunWinBuild').textContent = '一键构建 Windows .exe';
    }
  };

  $('btnRescanDist').onclick = refreshLocalDist;

  $('btnPickUploadFiles').onclick = async () => {
    const picked = await api.pickReleaseFiles();
    if (!Array.isArray(picked) || picked.length === 0) return;
    for (const item of picked) {
      if (!state.localArtifacts.some((x) => x.path === item.path)) {
        state.localArtifacts.unshift(item);
      }
      state.selectedFilePaths.add(item.path);
    }
    renderLocalArtifacts();
  };

  const dropZone = $('uploadDropZone');
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files || []);
    for (const f of files) {
      const fp = api.getFilePath(f);
      if (!fp) continue;
      if (!state.localArtifacts.some((x) => x.path === fp)) {
        state.localArtifacts.unshift({
          name: f.name,
          path: fp,
          size: f.size,
          mtimeMs: Date.now(),
          recommended: true
        });
      }
      state.selectedFilePaths.add(fp);
    }
    renderLocalArtifacts();
  });

  api.onUploadProgress((p) => {
    $('uploadProgressBox').classList.remove('hidden');
    $('uploadProgressLabel').textContent = `正在上传 (${p.index}/${p.totalFiles}): ${p.fileName} (${fmtSize(p.sentBytes)} / ${fmtSize(p.totalBytes)})`;
    $('uploadProgressPct').textContent = `${p.percent}%`;
    $('uploadProgressFill').style.width = `${p.percent}%`;
  });

  $('btnUploadSelected').onclick = async () => {
    if (state.uploading) return;
    const files = [...state.selectedFilePaths];
    if (files.length === 0) {
      toast('请先勾选要上传的文件');
      return;
    }
    state.uploading = true;
    $('btnUploadSelected').disabled = true;
    $('btnUploadSelected').textContent = '上传发布中...';
    $('uploadProgressBox').classList.remove('hidden');
    try {
      await api.uploadFiles(files);
      toast(`发布完成！已上传 ${files.length} 个文件到服务器`);
      await refreshRemoteReleases();
    } catch (err) {
      toast(`上传失败: ${err.message || ''}`);
    } finally {
      state.uploading = false;
      $('btnUploadSelected').disabled = false;
      $('btnUploadSelected').textContent = '一键上传并发布';
    }
  };

  api.onNotificationClick((reportId) => {
    setTab('bugs');
    if (reportId) state.selectedReportId = reportId;
    void refreshReports({ notifyNew: false });
  });
}

void init();
