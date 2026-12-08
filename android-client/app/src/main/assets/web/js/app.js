import {
  ACTIONS,
  CAPABILITIES,
  EVENTS,
  parseChoicePromptFromMessage,
  formatChoicePromptAnswer
} from '../shared/protocol.js';
import { bridge } from './bridge.js';
import { CacheStore } from './cache-store.js';
import { StreamRenderScheduler } from './stream-scheduler.js';

const $ = (id) => document.getElementById(id);
const cache = new CacheStore({ ttlMs: 60_000 });

const state = {
  currentPage: 'nodes',
  sessions: [],
  activeSessionId: null,
  activeSession: null,
  messages: [],
  activeTaskId: null,
  desktopSubscribed: false,
  optionPopup: {
    msgId: null,
    parsed: null,
    multiSelect: false,
    selectedKeys: [],
    customSelected: false,
    customText: '',
    collapsed: false,
    dismissedMsgIds: new Set()
  }
};

const scheduler = new StreamRenderScheduler({
  onFlush: (text, metrics) => {
    $('mStreamText').textContent = text;
    $('mStreamText').scrollTop = $('mStreamText').scrollHeight;
    $('mCoalesceStats').textContent = `合帧调度：收到 ${metrics.incomingChunks} 块 ➔ 绘制 ${metrics.renderFrames} 帧 (合并率 ${Math.round(metrics.coalesceRatio * 100)}%)`;
  }
});

function showToast(msg, isAlert = false) {
  const el = $('mToast');
  el.textContent = msg;
  el.style.borderColor = isAlert ? 'var(--red)' : 'var(--accent)';
  el.classList.remove('hidden');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), 4200);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function updateStaleBanner() {
  const ageSec = cache.getSyncAgeSec('sessions');
  const stale = !bridge.connected || cache.isStale('sessions');
  if (stale && ageSec !== null) {
    $('staleBanner').classList.remove('hidden');
    $('staleBannerText').textContent = bridge.connected
      ? `本地缓存已超过 60s（${ageSec}s 前同步）`
      : `离线模式：当前展示 ${ageSec}s 前的本地缓存`;
  } else {
    $('staleBanner').classList.add('hidden');
  }
}

setInterval(updateStaleBanner, 5000);

let wasConnected = false;

bridge.onConnectionState((info) => {
  const pill = $('connPill');
  if (info.connected) {
    pill.textContent = `在线 (${info.rttMs || 1}ms)`;
    pill.className = 'status-pill ok';
    $('connSubtitle').textContent = `已连接：${info.nodeName || 'PC IDE'}`;
    if (!wasConnected) {
      wasConnected = true;
      syncAllData();
    }
  } else if (info.status === 'reconnecting') {
    wasConnected = false;
    pill.textContent = `重连中 (${info.retryInSec || 1}s)`;
    pill.className = 'status-pill warn';
    $('connSubtitle').textContent = '连接中断，正在指数退避重连...';
  } else if (info.status === 'tls_error') {
    wasConnected = false;
    pill.textContent = '证书未信任';
    pill.className = 'status-pill err';
    $('connSubtitle').textContent = info.error || 'WSS 证书未受信任，请先浏览器放行自签名证书';
  } else {
    wasConnected = false;
    pill.textContent = '离线';
    pill.className = 'status-pill err';
    $('connSubtitle').textContent = info.error || '未连接电脑 IDE';
  }
  updateStaleBanner();
});

bridge.onEvent((env) => {
  const { event, payload } = env;
  if (event === EVENTS.TASK_STARTED && payload.sessionId === state.activeSessionId) {
    state.activeTaskId = payload.task.id;
    scheduler.reset('');
    $('mStreamBox').classList.remove('hidden');
    $('mStreamLabel').textContent = `子分支 [${payload.task.pluginId}] 正在执行...`;
    $('btnMCancel').classList.remove('hidden');
    appendMobileMsg(payload.userMessage);
    syncMobileOptionPopup();
  } else if (event === EVENTS.TASK_DELTA && payload.sessionId === state.activeSessionId) {
    scheduler.push(payload.delta);
  } else if (event === EVENTS.TASK_PROGRESS && payload.sessionId === state.activeSessionId) {
    $('mStreamMetrics').textContent = `${payload.progressPct}%`;
  } else if (event === EVENTS.TASK_COMPLETED && payload.sessionId === state.activeSessionId) {
    state.activeTaskId = null;
    $('mStreamBox').classList.add('hidden');
    $('btnMCancel').classList.add('hidden');
    appendMobileMsg(payload.message);
    state.activeSession = payload.session;
    renderActiveSessionMeta();
    syncMobileOptionPopup();
  } else if ((event === EVENTS.TASK_FAILED || event === EVENTS.TASK_CANCELLED) && payload.sessionId === state.activeSessionId) {
    state.activeTaskId = null;
    $('mStreamBox').classList.add('hidden');
    $('btnMCancel').classList.add('hidden');
    if (payload.message) appendMobileMsg(payload.message);
    syncMobileOptionPopup();
  } else if (event === EVENTS.SESSION_AGENT_SWITCHED) {
    showToast(`已切换子分支 ➔ ${payload.toPlugin}（共享上下文已注入）`);
    loadSessions(payload.session.id);
  } else if (event === EVENTS.DESKTOP_FRAME) {
    drawMobileDesktop(payload);
  } else if (event === EVENTS.ALERT_SECURITY || event === EVENTS.ALERT_EXCEPTION) {
    showToast(`${payload.title}：${payload.message}`, true);
  }
});

// Auth
$('btnLogin').onclick = async () => {
  const res = await bridge.login($('loginUser').value.trim(), $('loginPass').value);
  if (!res.ok) {
    $('authMsg').textContent = res.error || '登录失败';
    return;
  }
  $('authScreen').classList.add('hidden');
  $('mainShell').classList.remove('hidden');
  await loadNodes();
};

$('btnRegister').onclick = async () => {
  const res = await bridge.register($('loginUser').value.trim(), $('loginPass').value);
  $('authMsg').textContent = res.ok ? '注册成功，请点击登录' : res.error || '注册失败';
};

const PAGE_TITLES = {
  nodes: '节点连接',
  tasks: '协同会话与任务',
  plugins: '子分支插件与权限',
  desktop: '桌面画面查看',
  monitor: '监控与审计日志'
};

async function switchPage(nextPage) {
  const prevPage = state.currentPage;
  state.currentPage = nextPage;
  $('headerTitle').textContent = PAGE_TITLES[nextPage] || nextPage;

  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.page === nextPage));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${nextPage}`));

  if (prevPage === 'desktop' && nextPage !== 'desktop' && state.desktopSubscribed && bridge.connected) {
    await bridge.rpc(ACTIONS.DESKTOP_UNSUBSCRIBE).catch(() => {});
    state.desktopSubscribed = false;
  }
  if (nextPage === 'desktop' && bridge.connected) {
    await startDesktopSubscription();
  }
  if (nextPage === 'monitor' && bridge.connected) {
    await loadMonitorAndAudit();
  }
  if (nextPage === 'plugins' && bridge.connected) {
    await loadMobilePlugins();
  }
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.onclick = () => switchPage(btn.dataset.page);
});

$('btnToggleAddNode').onclick = () => $('addNodeDrawer').classList.toggle('hidden');

async function loadNodes() {
  const nodes = await bridge.getSavedNodes();
  const box = $('nodeList');
  box.innerHTML = '';
  if (nodes.length === 0) {
    $('addNodeDrawer').classList.remove('hidden');
    box.innerHTML = '<div class="small muted">暂无节点，请在上方填写电脑 IDE 配对信息并保存</div>';
    return;
  }
  for (const n of nodes) {
    const row = document.createElement('div');
    row.className = 'ag-card';
    row.innerHTML = `
      <div class="row-between">
        <div style="min-width:0;">
          <strong>${escapeHtml(n.name)}</strong>
          <div class="small muted" style="word-break:break-all;">${escapeHtml(n.wsUrl)}</div>
        </div>
        <div class="row-gap">
          <button class="btn-xs-accent" data-conn="${escapeHtml(n.id)}">连接</button>
          <button class="btn-ghost btn-xs" data-del="${escapeHtml(n.id)}">删除</button>
        </div>
      </div>
    `;
    row.querySelector('[data-conn]').onclick = async () => {
      try {
        await bridge.connectNode(n);
        showToast(`已连接到 ${n.name}`);
        switchPage('tasks');
      } catch (err) {
        showToast(`连接失败: ${err.message}`, true);
      }
    };
    row.querySelector('[data-del]').onclick = async () => {
      await bridge.deleteNode(n.id);
      await loadNodes();
    };
    box.appendChild(row);
  }
}

$('btnSaveNode').onclick = async () => {
  try {
    await bridge.saveNode({
      name: $('nodeName').value.trim() || 'PC IDE 节点',
      wsUrl: $('nodeWsUrl').value.trim(),
      certFingerprint: $('nodeFingerprint').value.trim(),
      token: $('nodeToken').value.trim(),
      relayUrl: $('nodeRelayUrl').value.trim(),
      relayNodeId: $('nodeRelayNodeId')?.value.trim() || '',
      relaySecret: $('nodeRelaySecret')?.value.trim() || '',
      useRelay: $('nodeUseRelay').checked
    });
    $('addNodeDrawer').classList.add('hidden');
    showToast('节点已安全保存（Token 已加密）');
    await loadNodes();
  } catch (err) {
    showToast(`保存节点失败: ${err.message}`, true);
  }
};

async function syncAllData() {
  await Promise.all([loadSessions(), loadMobilePlugins(), loadMonitorAndAudit()]);
  updateStaleBanner();
}

$('btnForceSync').onclick = syncAllData;

async function loadSessions(selectId = null) {
  let sessions;
  try {
    sessions = await bridge.rpc(ACTIONS.SESSION_LIST);
    cache.save('sessions', sessions);
  } catch {
    sessions = cache.load('sessions')?.data || [];
  }
  state.sessions = sessions;
  const targetId = selectId || state.activeSessionId || sessions[0]?.id;
  const chipBox = $('mSessionList');
  chipBox.innerHTML = '';
  for (const s of sessions) {
    const btn = document.createElement('button');
    btn.className = `sess-chip ${s.id === targetId ? 'active' : ''}`;
    btn.textContent = `${s.title} (${s.activePluginId || '--'})`;
    btn.onclick = () => selectMobileSession(s.id);
    chipBox.appendChild(btn);
  }
  if (targetId) await selectMobileSession(targetId);
}

async function selectMobileSession(sessionId) {
  state.activeSessionId = sessionId;
  let detail;
  try {
    detail = await bridge.rpc(ACTIONS.SESSION_GET, { sessionId });
    cache.save(`session:${sessionId}`, detail);
  } catch {
    detail = cache.load(`session:${sessionId}`)?.data;
  }
  if (!detail) return;
  state.activeSession = detail.session;
  state.messages = detail.messages || [];
  renderActiveSessionMeta();
  renderMobileMessages();
}

function renderActiveSessionMeta() {
  const s = state.activeSession;
  if (!s) return;
  $('mActiveSessTitle').textContent = s.title;
  $('mActiveAgentBadge').textContent = `子分支: ${s.activePluginId}`;
  $('mSharedGoal').textContent = `目标：${s.goal}`;
  const ms = s.sharedContext?.milestones || [];
  const done = ms.filter((m) => m.status === 'completed').length;
  const pct = ms.length > 0 ? Math.round((done / ms.length) * 100) : 0;
  $('mProgressBar').style.width = `${pct}%`;
  $('mMilestonesSummary').textContent = `里程碑：${done}/${ms.length} 完成 · 变更文件 ${s.sharedContext?.touchedFiles?.length || 0} 个`;

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.agent === s.activePluginId);
  });
}

function renderMobileMessages() {
  const box = $('mChatBox');
  box.innerHTML = '';
  for (const m of state.messages) appendMobileMsg(m, false);
  box.scrollTop = box.scrollHeight;
  syncMobileOptionPopup();
}

function renderMobileInlineMd(escapedText) {
  let out = escapedText;
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return out;
}

function renderMobileMarkdown(raw = '') {
  const src = String(raw || '').replace(/\r\n/g, '\n');
  const fenceSplit = src.split(/(```[^\n]*\n[\s\S]*?```)/g);
  const htmlParts = [];
  for (const part of fenceSplit) {
    if (!part) continue;
    if (part.startsWith('```') && part.endsWith('```')) {
      const codeBody = part.replace(/^```[^\n]*\n/, '').replace(/```$/, '');
      htmlParts.push(`<pre><code>${escapeHtml(codeBody)}</code></pre>`);
      continue;
    }
    const lines = part.split('\n');
    let inList = false;
    const flushList = () => {
      if (inList) {
        htmlParts.push('</ul>');
        inList = false;
      }
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        flushList();
        const tag = hMatch[1].length <= 2 ? 'h3' : 'h4';
        htmlParts.push(`<${tag}>${renderMobileInlineMd(escapeHtml(hMatch[2]))}</${tag}>`);
        continue;
      }
      const liMatch = /^[-*•]\s+(.+)$/.exec(trimmed);
      if (liMatch) {
        if (!inList) {
          htmlParts.push('<ul>');
          inList = true;
        }
        htmlParts.push(`<li>${renderMobileInlineMd(escapeHtml(liMatch[1]))}</li>`);
        continue;
      }
      flushList();
      htmlParts.push(`<p>${renderMobileInlineMd(escapeHtml(trimmed))}</p>`);
    }
    flushList();
  }
  return `<div class="m-md">${htmlParts.join('')}</div>`;
}

function appendMobileMsg(m, scroll = true) {
  if (!m) return;
  const box = $('mChatBox');
  if (m.id && box.querySelector(`[data-msg-id="${m.id}"]`)) {
    return;
  }
  if (m.id && !state.messages.some((existing) => existing.id === m.id)) {
    state.messages.push(m);
  }
  const div = document.createElement('div');
  div.className = `m-msg ${m.role}`;
  if (m.id) div.dataset.msgId = m.id;
  const label = m.role === 'user' ? '我' : m.role === 'handoff' ? '⇄ 上下文交接' : m.pluginId || 'IDE';
  const bodyHtml = m.role === 'user'
    ? `<div>${escapeHtml(m.content).replace(/\n/g, '<br/>')}</div>`
    : renderMobileMarkdown(m.content);
  div.innerHTML = `<div class="small muted">[${escapeHtml(label)}] #${m.seq ?? '-'}</div>${bodyHtml}`;
  box.appendChild(div);
  if (scroll) box.scrollTop = box.scrollHeight;
}

$('btnToggleNewSession').onclick = () => $('newSessionBox').classList.toggle('hidden');
$('btnCreateRemoteSession').onclick = async () => {
  try {
    const title = $('mNewTitle').value.trim() || '手机远程协同会话';
    const goal = $('mNewGoal').value.trim() || title;
    const initialPluginId = $('mNewAgent').value;
    const created = await bridge.rpc(ACTIONS.SESSION_CREATE, { title, goal, initialPluginId });
    $('newSessionBox').classList.add('hidden');
    showToast('已在电脑 IDE 创建会话');
    await loadSessions(created.id);
  } catch (err) {
    showToast(`创建会话失败: ${err.message}`, true);
  }
};

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.onclick = async () => {
    if (!state.activeSessionId) return;
    try {
      await bridge.rpc(ACTIONS.SESSION_SWITCH_AGENT, {
        sessionId: state.activeSessionId,
        targetPluginId: btn.dataset.agent,
        reason: 'mobile-app-switch'
      });
    } catch (err) {
      showToast(`切换子分支失败: ${err.message}`, true);
    }
  };
});

document.querySelectorAll('.quick-chip').forEach((chip) => {
  chip.onclick = () => {
    $('mPrompt').value = chip.dataset.quick;
    $('mPrompt').focus();
  };
});

function autoResizeMobileCustomInput() {
  const el = $('mOptionCustomInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.max(34, Math.min(88, el.scrollHeight))}px`;
}

function updateMobileOptionFooter() {
  const op = state.optionPopup;
  const cleanCustom = String(op.customText || '').trim();
  const count = op.selectedKeys.length + (op.customSelected && cleanCustom ? 1 : 0);
  const anyTouched = op.selectedKeys.length > 0 || op.customSelected || cleanCustom.length > 0;
  if ($('btnMOptionSubmit')) $('btnMOptionSubmit').disabled = count === 0;
  $('btnMOptionClear')?.classList.toggle('hidden', !anyTouched);
  if ($('btnMOptionMode')) {
    $('btnMOptionMode').textContent = op.multiSelect ? '多选' : '单选';
    $('btnMOptionMode').classList.toggle('is-multi', Boolean(op.multiSelect));
  }
  $('mOptionCustomItem')?.classList.toggle('is-selected', Boolean(op.customSelected));
  $('mOptionCustomWrap')?.classList.toggle('hidden', !op.customSelected);
  if ($('mOptionHint')) {
    if (op.customSelected && !cleanCustom && op.selectedKeys.length === 0) {
      $('mOptionHint').textContent = '请在上方填写补充说明后发送';
    } else if (count > 0) {
      $('mOptionHint').textContent = `已选 ${count} 项`;
    } else {
      $('mOptionHint').textContent = '';
    }
  }
}

function renderMobileOptionPopup() {
  const popup = $('mOptionPopup');
  const collapsedBar = $('mOptionCollapsedBar');
  if (!popup || !collapsedBar) return;
  const op = state.optionPopup;
  if (!op.parsed || !op.msgId || state.activeTaskId) {
    popup.classList.add('hidden');
    collapsedBar.classList.add('hidden');
    return;
  }
  if (op.collapsed) {
    popup.classList.add('hidden');
    collapsedBar.classList.remove('hidden');
    if ($('mOptionCollapsedQuestion')) $('mOptionCollapsedQuestion').textContent = op.parsed.question || '';
    return;
  }

  collapsedBar.classList.add('hidden');
  popup.classList.remove('hidden');
  if ($('mOptionQuestion')) $('mOptionQuestion').textContent = op.parsed.question || '请选择你的偏好';

  const listEl = $('mOptionList');
  if (listEl) {
    listEl.innerHTML = '';
    for (const opt of op.parsed.options || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const selected = op.selectedKeys.includes(opt.key);
      btn.className = `m-option-item${selected ? ' is-selected' : ''}`;
      btn.innerHTML = `
        <span class="m-opt-key">${escapeHtml(opt.key)}</span>
        <span class="m-opt-body">
          <span class="m-opt-title">${escapeHtml(opt.title)}</span>
          ${opt.description ? `<span class="m-opt-desc">${escapeHtml(opt.description)}</span>` : ''}
        </span>
      `;
      btn.onclick = () => {
        if (op.multiSelect) {
          const idx = op.selectedKeys.indexOf(opt.key);
          if (idx >= 0) op.selectedKeys.splice(idx, 1);
          else op.selectedKeys.push(opt.key);
        } else {
          const alreadyOnly = op.selectedKeys.length === 1 && op.selectedKeys[0] === opt.key && !op.customSelected;
          op.selectedKeys = alreadyOnly ? [] : [opt.key];
          op.customSelected = false;
        }
        renderMobileOptionPopup();
      };
      listEl.appendChild(btn);
    }
  }

  const customInput = $('mOptionCustomInput');
  if (customInput && customInput.value !== op.customText) {
    customInput.value = op.customText || '';
  }
  updateMobileOptionFooter();
  if (op.customSelected) {
    autoResizeMobileCustomInput();
  }
}

function syncMobileOptionPopup() {
  const op = state.optionPopup;
  if (!state.activeSessionId || state.activeTaskId || !Array.isArray(state.messages) || state.messages.length === 0) {
    op.parsed = null;
    op.msgId = null;
    renderMobileOptionPopup();
    return;
  }
  let latestChoiceMsg = null;
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const m = state.messages[i];
    if (!m) continue;
    if (m.role === 'user') break;
    if (m.role === 'assistant') {
      latestChoiceMsg = m;
      break;
    }
  }
  if (!latestChoiceMsg || !latestChoiceMsg.id || op.dismissedMsgIds.has(latestChoiceMsg.id)) {
    op.parsed = null;
    op.msgId = null;
    renderMobileOptionPopup();
    return;
  }
  const parsed = parseChoicePromptFromMessage(latestChoiceMsg.content, latestChoiceMsg.metadata || {});
  if (!parsed) {
    op.parsed = null;
    op.msgId = null;
    renderMobileOptionPopup();
    return;
  }
  if (op.msgId !== latestChoiceMsg.id) {
    op.msgId = latestChoiceMsg.id;
    op.parsed = parsed;
    op.multiSelect = Boolean(parsed.multiSelect);
    op.selectedKeys = [];
    op.customSelected = false;
    op.customText = '';
    op.collapsed = false;
  } else {
    op.parsed = parsed;
  }
  renderMobileOptionPopup();
}

async function dispatchMobilePrompt(overridePrompt = null) {
  if (!state.activeSessionId) return false;
  const isOverride = overridePrompt !== null && overridePrompt !== undefined;
  const prompt = (isOverride ? String(overridePrompt) : $('mPrompt').value).trim();
  if (!prompt) return false;
  if (state.optionPopup?.msgId) {
    state.optionPopup.dismissedMsgIds.add(state.optionPopup.msgId);
    syncMobileOptionPopup();
  }
  if (!isOverride) $('mPrompt').value = '';
  try {
    await bridge.rpc(ACTIONS.TASK_DISPATCH, { sessionId: state.activeSessionId, prompt });
    return true;
  } catch (err) {
    if (!isOverride) $('mPrompt').value = prompt;
    showToast(`下发任务失败: ${err.message}`, true);
    return false;
  }
}

$('btnMOptionCustomToggle')?.addEventListener('click', () => {
  const op = state.optionPopup;
  if (op.multiSelect) {
    op.customSelected = !op.customSelected;
  } else {
    const nextState = !op.customSelected;
    op.selectedKeys = [];
    op.customSelected = nextState;
  }
  renderMobileOptionPopup();
  if (op.customSelected) {
    requestAnimationFrame(() => $('mOptionCustomInput')?.focus());
  }
});
$('btnMOptionSubmit')?.addEventListener('click', async () => {
  const op = state.optionPopup;
  if (!op.parsed) return;
  const answerText = formatChoicePromptAnswer({
    options: op.parsed.options,
    selectedKeys: op.selectedKeys,
    customSelected: op.customSelected,
    customText: op.customText
  });
  if (!answerText) {
    showToast('请至少选择一个选项或填写自由补充说明', true);
    return;
  }
  const msgId = op.msgId;
  const ok = await dispatchMobilePrompt(answerText);
  if (!ok && msgId) {
    op.dismissedMsgIds.delete(msgId);
    syncMobileOptionPopup();
  }
});
$('btnMOptionClear')?.addEventListener('click', () => {
  state.optionPopup.selectedKeys = [];
  state.optionPopup.customSelected = false;
  state.optionPopup.customText = '';
  const el = $('mOptionCustomInput');
  if (el) el.style.height = 'auto';
  renderMobileOptionPopup();
});
$('btnMOptionMode')?.addEventListener('click', () => {
  state.optionPopup.multiSelect = !state.optionPopup.multiSelect;
  if (!state.optionPopup.multiSelect && state.optionPopup.selectedKeys.length > 1) {
    state.optionPopup.selectedKeys = [state.optionPopup.selectedKeys[0]];
    state.optionPopup.customSelected = false;
  } else if (!state.optionPopup.multiSelect && state.optionPopup.selectedKeys.length >= 1 && state.optionPopup.customSelected) {
    state.optionPopup.customSelected = false;
  }
  renderMobileOptionPopup();
});
$('btnMOptionCollapse')?.addEventListener('click', () => {
  state.optionPopup.collapsed = true;
  renderMobileOptionPopup();
});
$('btnMOptionExpand')?.addEventListener('click', () => {
  state.optionPopup.collapsed = false;
  renderMobileOptionPopup();
});
const dismissMobileOptions = () => {
  if (state.optionPopup.msgId) state.optionPopup.dismissedMsgIds.add(state.optionPopup.msgId);
  syncMobileOptionPopup();
};
$('btnMOptionClose')?.addEventListener('click', dismissMobileOptions);
$('btnMOptionCollapsedClose')?.addEventListener('click', dismissMobileOptions);
$('mOptionCustomInput')?.addEventListener('input', (e) => {
  state.optionPopup.customText = e.target.value;
  autoResizeMobileCustomInput();
  updateMobileOptionFooter();
});

$('btnMDispatch').onclick = () => dispatchMobilePrompt();

$('btnMCancel').onclick = async () => {
  if (!state.activeTaskId) return;
  try {
    await bridge.rpc(ACTIONS.TASK_CANCEL, { taskId: state.activeTaskId });
  } catch (err) {
    showToast(`取消任务失败: ${err.message}`, true);
  }
};

async function loadMobilePlugins() {
  try {
    const [catalog, installed] = await Promise.all([
      bridge.rpc(ACTIONS.PLUGIN_CATALOG),
      bridge.rpc(ACTIONS.PLUGIN_LIST)
    ]);
    const instMap = new Map(installed.map((p) => [p.id, p]));
    const box = $('mPluginList');
    box.innerHTML = '';

    for (const item of catalog) {
      const inst = instMap.get(item.id);
      const card = document.createElement('div');
      card.className = 'ag-card';
      const perms = inst
        ? CAPABILITIES.map(
            (cap) => `
            <div class="perm-row">
              <span>${escapeHtml(cap)}</span>
              <label class="switch">
                <input type="checkbox" data-mp-id="${escapeHtml(item.id)}" data-mp-cap="${escapeHtml(cap)}" ${inst.permissions?.[cap] ? 'checked' : ''} />
                <span class="slider"></span>
              </label>
            </div>`
          ).join('')
        : '';
      card.innerHTML = `
        <div class="row-between">
          <strong>${escapeHtml(item.name)}</strong>
          <span class="status-pill ${inst?.status === 'running' ? 'ok' : ''}">${escapeHtml(inst?.status || '未安装')}</span>
        </div>
        <div class="small muted" style="margin:4px 0;">${escapeHtml(item.description)}</div>
        <div class="row-gap" style="flex-wrap:wrap;margin:8px 0;">
          ${!inst ? `<button class="btn-xs-accent" data-ma="install" data-mid="${escapeHtml(item.id)}">安装</button>` : ''}
          ${inst && inst.status !== 'running' ? `<button class="btn-xs-accent" data-ma="start" data-mid="${escapeHtml(item.id)}">启动</button>` : ''}
          ${inst && inst.status === 'running' ? `<button class="btn-ghost btn-xs" data-ma="stop" data-mid="${escapeHtml(item.id)}">停用</button>` : ''}
          ${inst ? `<button class="btn-ghost btn-xs" data-ma="uninstall" data-mid="${escapeHtml(item.id)}">卸载</button>` : ''}
          ${inst?.status === 'running' ? `<button class="btn-danger-sm" style="padding:4px 9px;font-size:11px;" data-ma="probe" data-mid="${escapeHtml(item.id)}">越权演练</button>` : ''}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">${perms}</div>
      `;
      box.appendChild(card);
    }

    box.querySelectorAll('button[data-ma]').forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.mid;
        const a = b.dataset.ma;
        try {
          if (a === 'install') await bridge.rpc(ACTIONS.PLUGIN_INSTALL, { pluginId: id });
          if (a === 'start') await bridge.rpc(ACTIONS.PLUGIN_START, { pluginId: id });
          if (a === 'stop') await bridge.rpc(ACTIONS.PLUGIN_STOP, { pluginId: id });
          if (a === 'uninstall') await bridge.rpc(ACTIONS.PLUGIN_UNINSTALL, { pluginId: id });
          if (a === 'probe') {
            await bridge.rpc(ACTIONS.PLUGIN_TEST_ISOLATION, { pluginId: id, capability: 'workspace.write' });
            showToast(`${id} 写权限有效，演练通过（关闭开关可测越权拦截）`);
          }
          await loadMobilePlugins();
        } catch (err) {
          showToast(err.message, true);
        }
      };
    });

    box.querySelectorAll('input[data-mp-id]').forEach((chk) => {
      chk.onchange = async () => {
        const nextChecked = chk.checked;
        try {
          await bridge.rpc(ACTIONS.PLUGIN_UPDATE_PERMISSIONS, {
            pluginId: chk.dataset.mpId,
            permissions: { [chk.dataset.mpCap]: nextChecked }
          });
          showToast(`权限已更新: ${chk.dataset.mpCap}`);
        } catch (err) {
          chk.checked = !nextChecked;
          showToast(`权限更新失败: ${err.message}`, true);
        }
      };
    });
  } catch (err) {
    showToast(`加载插件列表失败: ${err.message}`, true);
  }
}

$('btnMRefreshPlugins').onclick = loadMobilePlugins;

async function startDesktopSubscription() {
  try {
    const fps = Number($('desktopFpsSelect').value) || 1;
    await bridge.rpc(ACTIONS.DESKTOP_SUBSCRIBE, { fps });
    state.desktopSubscribed = true;
    $('btnMDesktopToggle').textContent = '暂停';
  } catch (err) {
    showToast(`桌面订阅失败: ${err.message}`, true);
  }
}

function drawMobileDesktop(frame) {
  if (!frame?.base64) return;
  $('mDesktopMeta').textContent = `${frame.width}×${frame.height} · ${Math.round((frame.bytes || 0) / 1024)} KB · ${new Date(frame.capturedAt).toLocaleTimeString()}`;
  const canvas = $('mDesktopCanvas');
  const ctx = canvas.getContext('2d');
  const img = new Image();
  img.onload = () => {
    canvas.width = img.width;
    canvas.height = img.height;
    ctx.drawImage(img, 0, 0);
  };
  img.src = `data:${frame.mimeType || 'image/jpeg'};base64,${frame.base64}`;
}

$('desktopFpsSelect').onchange = async () => {
  if (state.desktopSubscribed && bridge.connected) {
    try {
      await bridge.rpc(ACTIONS.DESKTOP_SET_CONFIG, { fps: Number($('desktopFpsSelect').value) || 1 });
    } catch (err) {
      showToast(`帧率调整失败: ${err.message}`, true);
    }
  }
};

$('btnMDesktopOnce').onclick = async () => {
  try {
    const frame = await bridge.rpc(ACTIONS.DESKTOP_CAPTURE_ONCE);
    drawMobileDesktop(frame);
  } catch (err) {
    showToast(`截图失败: ${err.message}`, true);
  }
};

$('btnMDesktopToggle').onclick = async () => {
  try {
    if (state.desktopSubscribed) {
      await bridge.rpc(ACTIONS.DESKTOP_UNSUBSCRIBE);
      state.desktopSubscribed = false;
      $('btnMDesktopToggle').textContent = '继续';
    } else {
      await startDesktopSubscription();
    }
  } catch (err) {
    showToast(`操作失败: ${err.message}`, true);
  }
};

async function loadMonitorAndAudit() {
  try {
    const [snap, logs] = await Promise.all([
      bridge.rpc(ACTIONS.MONITOR_GET_SNAPSHOT),
      bridge.rpc(ACTIONS.AUDIT_LIST, { limit: 20 })
    ]);
    cache.save('monitor', snap);
    const b = snap?.llm?.billing;
    const billingLine = b
      ? `本月花费 ¥${Number(b.monthSpentCny || 0).toFixed(2)} / 预算 ¥${Number(b.monthlyBudgetCny || 150).toFixed(2)}（${Number(b.observedCalls || 0)} 次调用 · 已计价 ${Number(b.pricedCalls || 0)}${Number(b.monthCacheSavedCny || 0) > 0 ? ` · 缓存省 ¥${Number(b.monthCacheSavedCny).toFixed(2)}` : ''}）`
      : `任务 ${snap.llm.totalRequests} 次 · 实际费用未知（未配置渠道费率） · 历史估算仅供参考`;
    $('mHealthCard').innerHTML = `
      <div><strong>环境评估：</strong><span class="status-pill ${snap.health.grade === 'healthy' ? 'ok' : 'warn'}">${escapeHtml(snap.health.label)}</span></div>
      <div class="small">CPU ${snap.cpuPct}% · 内存 ${snap.memory.usedPct}% · 磁盘 ${snap.disk.usedPct}%</div>
      <div class="small">${escapeHtml(billingLine)}</div>
      <div class="small muted">${escapeHtml((snap.health.reasons || []).join('；'))}</div>
    `;
    $('mAuditList').innerHTML = logs
      .map(
        (l) => `<div class="small"><strong>[${escapeHtml(l.severity)}] ${escapeHtml(l.action)}</strong> <span class="muted">${new Date(l.createdAt).toLocaleTimeString()}</span></div>`
      )
      .join('');
  } catch {
    const snap = cache.load('monitor')?.data;
    if (snap) {
      $('mHealthCard').innerHTML = `<div class="small muted">缓存快照：CPU ${snap.cpuPct}% · 内存 ${snap.memory.usedPct}%</div>`;
    }
  }
}

$('btnMProbeRelay').onclick = async () => {
  try {
    const res = await bridge.rpc(ACTIONS.MONITOR_PROBE_RELAY);
    showToast(res.statusLabel);
  } catch (err) {
    showToast(`探测失败: ${err.message}`, true);
  }
};
$('btnMRefreshAudit').onclick = loadMonitorAndAudit;

$('btnTheme').onclick = () => {
  const cur = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
};
