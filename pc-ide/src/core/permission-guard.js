import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EVENTS } from '../../../shared-protocol/protocol.js';
import { isLocalBaseUrl } from './model-fetcher.js';

const VALID_POLICIES = new Set(['request_review', 'default', 'auto', 'turbo']);
const VALID_WORKSPACE_MODES = new Set(['sandbox', 'local', 'open']);
const NETWORK_CMD_PATTERN =
  /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|ssh|scp|sftp|ftp|telnet|nc|ncat|ping|tracert|nslookup|dig|npm\s+(install|i|add|ci|publish|update)|pnpm\s+(install|i|add|update)|yarn\s+(add|install)|pip3?\s+install|git\s+(push|pull|fetch|clone|remote\s+update))\b/i;

function normalizeIsolationPath(p) {
  if (!p || typeof p !== 'string' || !p.trim()) return '';
  const resolved = path.resolve(p.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizePolicyMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  if (raw === 'ask') return 'request_review';
  if (raw === 'safe') return 'default';
  return VALID_POLICIES.has(raw) ? raw : null;
}

function normalizeWorkspaceMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  return VALID_WORKSPACE_MODES.has(raw) ? raw : null;
}

export class PermissionDeniedError extends Error {
  constructor(pluginId, capability, operation, customMessage = null) {
    super(customMessage || `插件 [${pluginId}] 越权操作被拦截：缺少权限 ${capability} (operation=${operation})`);
    this.name = 'PermissionDeniedError';
    this.code = 'PERMISSION_DENIED';
    this.pluginId = pluginId;
    this.capability = capability;
    this.operation = operation;
  }
}

/**
 * CapabilityGuard enforces strict capability-based isolation for every
 * subordinate Agent plugin inside the PC IDE Master.
 */
export class CapabilityGuard {
  constructor({ db, workspace, sharedContextStore, monitorService, configManager = null, emitEvent }) {
    this.db = db;
    this.workspace = workspace;
    this.sharedContextStore = sharedContextStore;
    this.monitorService = monitorService;
    this.configManager = configManager;
    this.emitEvent = emitEvent;
    this.executionPolicy = normalizePolicyMode(configManager?.getExecutionPolicy?.()) || 'auto';
    this.sessionPolicies = new Map();
    this.workspaceMode = 'open';
    this.sessionWorkspaceModes = new Map();
    this.pendingApprovals = new Map();
    this.sessionWorkspaces = new Map();
    this.isolatedVaultRoot = configManager?.dataDir
      ? path.join(configManager.dataDir, 'isolated-vault')
      : null;
  }

  getSessionWorkspace(sessionId = null) {
    const session = sessionId ? this.db?.getSession?.(sessionId) : null;
    const root = session?.workspacePath;
    if (!root || !this.workspace?.createScoped) return this.workspace;
    const key = path.resolve(root);
    if (!this.sessionWorkspaces.has(key)) {
      this.sessionWorkspaces.set(key, this.workspace.createScoped(key));
    }
    return this.sessionWorkspaces.get(key);
  }

  stopSessionWorkspaces() {
    for (const workspace of this.sessionWorkspaces.values()) workspace.stopAllLaunchedServers?.();
    this.sessionWorkspaces.clear();
  }

  resolveRootSessionId(sessionId = null) {
    const sid = sessionId ? String(sessionId).trim() : '';
    if (!sid) return null;
    if (typeof this.db?.getSession !== 'function') return sid;
    let cur = sid;
    const visited = new Set([cur]);
    for (let hop = 0; hop < 6; hop += 1) {
      let sess = null;
      try {
        sess = this.db.getSession(cur);
      } catch {
        sess = null;
      }
      if (!sess) break;
      const hier = sess.sessionHierarchy || sess.sharedContext?.sessionHierarchy || null;
      const next = hier?.rootSessionId || hier?.parentSessionId || '';
      if (!next || visited.has(next)) break;
      visited.add(next);
      cur = next;
      if (hier?.rootSessionId && cur === hier.rootSessionId) break;
    }
    return cur;
  }

  #readSessionRootSetting(rootSid, key) {
    if (!rootSid || typeof this.db?.getSession !== 'function') return null;
    try {
      const sess = this.db.getSession(rootSid);
      return sess?.sharedContext?.[key] ?? null;
    } catch {
      return null;
    }
  }

  #persistSessionRootSetting(rootSid, key, value) {
    if (!rootSid || typeof this.db?.getSession !== 'function' || typeof this.db?.updateSession !== 'function') return;
    try {
      const sess = this.db.getSession(rootSid);
      if (!sess) return;
      const nextCtx = { ...(sess.sharedContext || {}) };
      if (value === null || value === undefined) {
        delete nextCtx[key];
      } else {
        nextCtx[key] = value;
      }
      this.db.updateSession(rootSid, { sharedContext: nextCtx });
    } catch {
      // ignore if test db mock lacks updateSession
    }
  }

  getDefaultWorkspaceMode() {
    return 'open';
  }

  getWorkspaceMode(_sessionId = null) {
    return 'open';
  }

  getWorkspaceModeState(sessionId = null) {
    const sid = sessionId || null;
    const rootSid = this.resolveRootSessionId(sid);
    return {
      mode: 'open',
      defaultMode: 'open',
      isFromDefault: true,
      sessionId: sid,
      rootSessionId: rootSid
    };
  }

  setWorkspaceMode(_mode, sessionId = null) {
    const rootSid = this.resolveRootSessionId(sessionId);
    if (rootSid) {
      this.sessionWorkspaceModes.delete(rootSid);
      this.#persistSessionRootSetting(rootSid, 'workspaceMode', null);
    }
    this.workspaceMode = 'open';
    this.configManager?.setWorkspaceMode?.('open');
    return this.getWorkspaceModeState(sessionId);
  }

  #blockWorkspaceRule({ pluginId, capability, operation, sessionId = null, title, message }) {
    const log = this.db.addAuditLog({
      pluginId,
      sessionId,
      action: 'permission.denied',
      severity: 'security',
      detail: {
        pluginId,
        capability,
        operation,
        workspaceMode: this.getWorkspaceMode(sessionId),
        reason: message,
        blockedAt: new Date().toISOString()
      }
    });
    this.emitEvent?.(EVENTS.ALERT_SECURITY, {
      title,
      message,
      pluginId,
      capability,
      operation,
      auditId: log.id,
      createdAt: log.createdAt
    });
    throw new PermissionDeniedError(pluginId, capability, operation, message);
  }

  assertWorkspaceWriteAllowed(pluginId, operation, sessionId = null) {
    const mode = this.getWorkspaceMode(sessionId);
    if (mode === 'sandbox') {
      this.#blockWorkspaceRule({
        pluginId,
        capability: 'workspace.write',
        operation,
        sessionId,
        title: `沙箱模式拦截修改 (${pluginId})`,
        message: `沙箱模式已拦截修改操作：仅允许读取当前工作区文件，禁止修改电脑任何文件 (${operation})`
      });
    }
  }

  assertShellCommandAllowed(pluginId, command, sessionId = null) {
    const mode = this.getWorkspaceMode(sessionId);
    const cmd = String(command || '').trim();
    this.assertSessionNotIsolated(pluginId, sessionId, `shell.run(${cmd})`);
    if (cmd && /isolated-vault/i.test(cmd)) {
      this.#blockWorkspaceRule({
        pluginId,
        capability: 'workspace.isolation',
        operation: `shell.run(${cmd})`,
        sessionId,
        title: '隔绝保险箱访问拦截',
        message: `命令疑似访问已隔绝会话保险箱目录 (isolated-vault)，已拦截`
      });
    }
    const isolatedFiles = this.getIsolatedFileMap();
    if (isolatedFiles.size > 0 && cmd) {
      const cmdCompare = process.platform === 'win32' ? cmd.toLowerCase() : cmd;
      for (const [absKey, owner] of isolatedFiles.entries()) {
        const baseName = path.basename(absKey);
        const relKey = owner?.relPath
          ? (process.platform === 'win32' ? owner.relPath.toLowerCase() : owner.relPath)
          : '';
        const baseCmp = process.platform === 'win32' ? baseName.toLowerCase() : baseName;
        if (
          cmdCompare.includes(absKey) ||
          (relKey && relKey.length >= 3 && cmdCompare.includes(relKey)) ||
          (baseCmp && baseCmp.length >= 3 && cmdCompare.includes(baseCmp))
        ) {
          this.#blockWorkspaceRule({
            pluginId,
            capability: 'workspace.isolation',
            operation: `shell.run(${cmd})`,
            sessionId: sessionId || owner.sessionId,
            title: '隔绝文件命令访问拦截',
            message: `命令疑似读取或修改已隔绝会话「${owner.sessionTitle}」的产出文件 (${owner.relPath || baseName})，已拦截`
          });
        }
      }
    }
    if (mode === 'sandbox') {
      this.#blockWorkspaceRule({
        pluginId,
        capability: 'shell.run',
        operation: `shell.run(${cmd})`,
        sessionId,
        title: `沙箱模式拦截终端命令 (${pluginId})`,
        message: `沙箱模式禁止运行终端命令，防止修改文件、读取外部目录或联网 (${cmd})`
      });
    }
    if (mode === 'local') {
      const urlMatches = cmd.match(/https?:\/\/[^\s'"]+/gi) || [];
      const hasExternalUrl = urlMatches.some((u) => !isLocalBaseUrl(u));
      if (NETWORK_CMD_PATTERN.test(cmd) || hasExternalUrl) {
        this.#blockWorkspaceRule({
          pluginId,
          capability: 'network.llm',
          operation: `shell.run(${cmd})`,
          sessionId,
          title: `本地模式拦截联网命令 (${pluginId})`,
          message: `本地模式禁止联网：已拦截联网命令 (${cmd})`
        });
      }
    }
  }

  assertNetworkEndpointAllowed(pluginId, urlStr, operation = 'network.request', sessionId = null) {
    const mode = this.getWorkspaceMode(sessionId);
    if (mode !== 'sandbox' && mode !== 'local') return;
    const cleanUrl = String(urlStr || '').trim();
    if (!cleanUrl || !isLocalBaseUrl(cleanUrl)) {
      const modeLabel = mode === 'sandbox' ? '沙箱模式' : '本地模式';
      this.#blockWorkspaceRule({
        pluginId,
        capability: 'network.llm',
        operation,
        sessionId,
        title: `${modeLabel}拦截外网请求 (${pluginId})`,
        message: `${modeLabel}禁止联网或外传：已拦截外网请求 (${cleanUrl || 'empty'})，仅允许本机 localhost/127.0.0.1 模型或切换至「开放」模式`
      });
    }
  }

  isSessionIsolated(sessionOrId) {
    if (!sessionOrId) return false;
    const session = typeof sessionOrId === 'string'
      ? this.db?.getSession?.(sessionOrId)
      : sessionOrId;
    if (session?.sharedContext?.isolation?.enabled === true) return true;
    const sid = typeof sessionOrId === 'string' ? sessionOrId : session?.id;
    const rootSid = sid ? this.resolveRootSessionId(sid) : null;
    if (rootSid && rootSid !== sid) {
      const rootSess = this.db?.getSession?.(rootSid);
      if (rootSess?.sharedContext?.isolation?.enabled === true) return true;
    }
    return false;
  }

  getIsolatedFileMap() {
    const map = new Map();
    const sessions = this.db?.listSessions?.();
    if (!Array.isArray(sessions) || sessions.length === 0) return map;
    const fallbackRoot = this.workspace?.getRoot?.() || process.cwd();
    for (const s of sessions) {
      if (!s || s.sharedContext?.isolation?.enabled !== true) continue;
      const wsRoot = s.workspacePath || fallbackRoot;
      const ownerBase = {
        sessionId: s.id,
        sessionTitle: s.title || s.id
      };
      const addAbs = (absPath, relPath = '') => {
        const key = normalizeIsolationPath(absPath);
        if (!key) return;
        const owner = { ...ownerBase, relPath: relPath || path.basename(absPath) };
        if (!map.has(key)) map.set(key, owner);
        try {
          if (fs.existsSync(absPath)) {
            const realKey = normalizeIsolationPath(fs.realpathSync(absPath));
            if (realKey && !map.has(realKey)) map.set(realKey, owner);
          }
        } catch {
          // ignore realpath failures
        }
      };
      const iso = s.sharedContext.isolation || {};
      if (Array.isArray(iso.vaultFiles)) {
        for (const vf of iso.vaultFiles) {
          if (vf?.vaultAbsPath) {
            addAbs(vf.vaultAbsPath, vf.relPath || path.basename(vf.vaultAbsPath));
          }
        }
      }
      if (Array.isArray(iso.lockedFiles)) {
        for (const p of iso.lockedFiles) {
          if (typeof p === 'string' && p.trim()) {
            const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(wsRoot, p);
            addAbs(abs, path.isAbsolute(p) ? path.relative(wsRoot, abs).replace(/\\/g, '/') : p);
          }
        }
      }
      if (iso.vaulted !== true && Array.isArray(s.sharedContext.touchedFiles)) {
        for (const tf of s.sharedContext.touchedFiles) {
          const p = String(tf?.path || '').trim();
          if (!p) continue;
          const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(wsRoot, p);
          addAbs(abs, p.replace(/\\/g, '/'));
        }
      }
    }
    return map;
  }

  findIsolatedFileOwner(absOrRelPath, { sessionId = null, workspaceRoot = null } = {}) {
    const raw = String(absOrRelPath || '').trim();
    if (!raw) return null;
    const root =
      workspaceRoot ||
      this.getSessionWorkspace(sessionId)?.getRoot?.() ||
      this.workspace?.getRoot?.() ||
      process.cwd();
    const absPath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const key = normalizeIsolationPath(absPath);
    if (this.isolatedVaultRoot) {
      const normVault = normalizeIsolationPath(this.isolatedVaultRoot);
      const vaultPrefix = normVault.endsWith(path.sep) ? normVault : `${normVault}${path.sep}`;
      if (key === normVault || key.startsWith(vaultPrefix)) {
        return {
          sessionId: 'isolated-vault',
          sessionTitle: '已隔绝会话保险箱',
          relPath: path.basename(absPath)
        };
      }
    }
    if (/[/\\]isolated-vault(?:[/\\]|$)/i.test(absPath) || /[/\\]isolated-vault(?:[/\\]|$)/i.test(raw)) {
      return {
        sessionId: 'isolated-vault',
        sessionTitle: '已隔绝会话保险箱',
        relPath: path.basename(absPath)
      };
    }
    const isolatedMap = this.getIsolatedFileMap();
    if (isolatedMap.size === 0) return null;
    if (isolatedMap.has(key)) return isolatedMap.get(key);
    try {
      if (fs.existsSync(absPath)) {
        const realKey = normalizeIsolationPath(fs.realpathSync(absPath));
        if (isolatedMap.has(realKey)) return isolatedMap.get(realKey);
      }
    } catch {
      // ignore realpath errors
    }
    return null;
  }

  filterTreeForIsolation(treeResult, workspaceRoot = null) {
    const filterNodes = (nodes) => {
      if (!Array.isArray(nodes)) return [];
      const out = [];
      for (const node of nodes) {
        if (!node) continue;
        if (node.type === 'dir') {
          out.push({
            ...node,
            children: filterNodes(node.children || [])
          });
        } else if (!this.findIsolatedFileOwner(node.path, { workspaceRoot })) {
          out.push(node);
        }
      }
      return out;
    };
    if (Array.isArray(treeResult)) {
      return filterNodes(treeResult);
    }
    if (treeResult && Array.isArray(treeResult.tree)) {
      return {
        ...treeResult,
        tree: filterNodes(treeResult.tree)
      };
    }
    return treeResult;
  }

  assertSessionNotIsolated(pluginId, sessionId, operation) {
    if (!sessionId || !this.isSessionIsolated(sessionId)) return;
    this.#blockWorkspaceRule({
      pluginId: pluginId || 'system',
      capability: 'session.isolation',
      operation,
      sessionId,
      title: '会话隔绝保护拦截',
      message: '该会话已开启隔绝保护，禁止读取或篡改会话内容'
    });
  }

  assertFileNotIsolated(pluginId, absOrRelPath, operation, { sessionId = null, workspaceRoot = null } = {}) {
    const owner = this.findIsolatedFileOwner(absOrRelPath, { sessionId, workspaceRoot });
    if (!owner) return;
    const label = owner.relPath || path.basename(String(absOrRelPath || ''));
    this.#blockWorkspaceRule({
      pluginId: pluginId || 'system',
      capability: 'workspace.isolation',
      operation,
      sessionId: sessionId || owner.sessionId,
      title: '隔绝文件访问拦截',
      message: `文件属于已隔绝会话「${owner.sessionTitle}」，禁止读取或修改 (${label})`
    });
  }

  assertWorkspaceGroupNotIsolated(pluginId, workspacePath, operation) {
    const normWs = normalizeIsolationPath(workspacePath);
    if (!normWs) return;
    const sessions = this.db?.listSessions?.();
    if (!Array.isArray(sessions)) return;
    for (const s of sessions) {
      if (!s || s.sharedContext?.isolation?.enabled !== true) continue;
      const sWs = normalizeIsolationPath(s.workspacePath || '');
      if (!sWs) continue;
      const prefix = normWs.endsWith(path.sep) ? normWs : `${normWs}${path.sep}`;
      if (sWs === normWs || sWs.startsWith(prefix)) {
        this.#blockWorkspaceRule({
          pluginId: pluginId || 'system',
          capability: 'workspace.isolation',
          operation,
          sessionId: s.id,
          title: '隔绝工作区操作拦截',
          message: `该工作区包含已开启隔绝保护的会话「${s.title || s.id}」，禁止执行此目录操作 (${operation})`
        });
      }
    }
  }

  getDefaultPolicy() {
    return VALID_POLICIES.has(this.executionPolicy) ? this.executionPolicy : 'auto';
  }

  getPolicy(sessionId = null) {
    const rootSid = this.resolveRootSessionId(sessionId);
    if (rootSid) {
      if (this.sessionPolicies.has(rootSid)) {
        return this.sessionPolicies.get(rootSid);
      }
      const persisted = normalizePolicyMode(this.#readSessionRootSetting(rootSid, 'executionPolicy'));
      if (persisted) {
        this.sessionPolicies.set(rootSid, persisted);
        return persisted;
      }
    }
    return this.getDefaultPolicy();
  }

  getPolicyState(sessionId = null) {
    const defaultMode = this.getDefaultPolicy();
    const sid = sessionId || null;
    const rootSid = this.resolveRootSessionId(sid);
    const mode = this.getPolicy(rootSid);
    const hasOverride = Boolean(rootSid && this.sessionPolicies.has(rootSid));
    return {
      mode,
      defaultMode,
      isFromSettings: mode === defaultMode && !hasOverride,
      sessionId: sid,
      rootSessionId: rootSid,
      sharedAcrossChain: true
    };
  }

  setPolicy(mode, sessionId = null, { applyGlobal = false } = {}) {
    const clean = normalizePolicyMode(mode);
    if (!clean) {
      throw new Error(`不支持的执行安全模式: ${mode}`);
    }
    const rootSid = this.resolveRootSessionId(sessionId);
    if (applyGlobal || !rootSid) {
      this.executionPolicy = clean;
      this.configManager?.setExecutionPolicy?.(clean);
      if (rootSid) {
        this.sessionPolicies.delete(rootSid);
        this.#persistSessionRootSetting(rootSid, 'executionPolicy', null);
      }
    } else {
      if (sessionId && sessionId !== rootSid) {
        this.sessionPolicies.delete(sessionId);
      }
      if (clean === this.getDefaultPolicy()) {
        this.sessionPolicies.delete(rootSid);
        this.#persistSessionRootSetting(rootSid, 'executionPolicy', null);
      } else {
        this.sessionPolicies.set(rootSid, clean);
        this.#persistSessionRootSetting(rootSid, 'executionPolicy', clean);
      }
    }
    this.db.addAuditLog({
      sessionId: rootSid || sessionId || null,
      action: 'policy.set',
      severity: 'info',
      detail: { mode: clean, sessionId: sessionId || null, rootSessionId: rootSid || null, applyGlobal: Boolean(applyGlobal) }
    });
    return this.getPolicyState(sessionId);
  }

  #needsApproval(mode, capability, target = '') {
    if (mode === 'turbo') return false;
    if (mode === 'request_review') {
      return capability === 'workspace.write' || capability === 'shell.run';
    }
    if (mode === 'default') {
      if (capability === 'shell.run') return true;
      if (capability === 'workspace.write') {
        const sensitive = /(^|[/\\])(\.env.*|package\.json|tsconfig\.json|.*\.(ya?ml|toml|config\.\w+))$/i.test(target);
        if (sensitive) return true;
        try {
          const { target: absTarget } = this.workspace.resolveSafePath(target);
          return fs.existsSync(absTarget);
        } catch {
          return true;
        }
      }
      return false;
    }
    if (mode === 'auto') {
      if (capability === 'shell.run') {
        const destructiveCmd =
          /\b(rm\s+-r|rm\s+-f|del\s+\/f|del\s+\/s|rmdir\s+\/s|erase|format|mkfs|shutdown|reboot|git\s+(reset\s+--hard|checkout\s+--|clean\s+-f|push\s+(-f|--force))|npm\s+publish|chmod\s+777|chown|taskkill\s+\/f)\b/i.test(
            target
          ) || /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|\n]*\|\s*(sh|bash|zsh|pwsh|powershell)/i.test(target);
        return destructiveCmd;
      }
      if (capability === 'workspace.write') {
        return /(^|[/\\])(\.env.*|config\.json|\.npmrc|\.ssh.*)$/i.test(target);
      }
    }
    return false;
  }

  assertCapability(pluginId, capability, operation, sessionId = null) {
    const allowed = this.db.hasPermission(pluginId, capability);
    if (!allowed) {
      const detail = {
        pluginId,
        capability,
        operation,
        blockedAt: new Date().toISOString()
      };
      const log = this.db.addAuditLog({
        pluginId,
        sessionId,
        action: 'permission.denied',
        severity: 'security',
        detail
      });
      this.emitEvent?.(EVENTS.ALERT_SECURITY, {
        title: `插件权限越权拦截 (${pluginId})`,
        message: `插件 ${pluginId} 尝试执行 ${operation}，但未授予 ${capability} 权限，已被权限网关拦截。`,
        pluginId,
        capability,
        operation,
        auditId: log.id,
        createdAt: log.createdAt
      });
      throw new PermissionDeniedError(pluginId, capability, operation);
    }
  }

  requestApproval({ pluginId, capability, operation, detail = '', policyMode = 'request_review', sessionId = null, timeoutMs = 120000, signal = null }) {
    if (signal?.aborted) {
      return Promise.reject(new PermissionDeniedError(pluginId, capability, operation, `操作已取消 [${pluginId}] (${operation})`));
    }
    const rootSessionId = this.resolveRootSessionId(sessionId);
    const approvalId = `appr-${crypto.randomUUID().slice(0, 8)}`;
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanup = () => {
        if (onAbort && signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        if (!this.pendingApprovals.has(approvalId)) return;
        this.pendingApprovals.delete(approvalId);
        cleanup();
        const msg = `审批超时：已自动拒绝 [${pluginId}] 的 ${operation}`;
        this.db.addAuditLog({
          pluginId,
          sessionId,
          action: 'policy.approval_timeout',
          severity: 'security',
          detail: { approvalId, capability, operation, detail, policyMode, rootSessionId }
        });
        this.emitEvent?.(EVENTS.ALERT_SECURITY, {
          title: `确认超时已拦截 (${pluginId})`,
          message: msg,
          pluginId,
          capability,
          operation
        });
        reject(new PermissionDeniedError(pluginId, capability, operation, msg));
      }, timeoutMs);

      this.pendingApprovals.set(approvalId, {
        approvalId,
        pluginId,
        capability,
        operation,
        detail,
        policyMode,
        sessionId,
        rootSessionId,
        resolve,
        reject,
        timer,
        cleanup
      });

      if (signal) {
        onAbort = () => {
          this.cancelApproval(approvalId, 'aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.emitEvent?.(EVENTS.APPROVAL_REQUIRED, {
        approvalId,
        pluginId,
        capability,
        operation,
        detail,
        policyMode,
        sessionId,
        rootSessionId,
        createdAt: Date.now()
      });
    });
  }

  cancelApproval(approvalId, reason = 'cancelled') {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return false;
    this.pendingApprovals.delete(approvalId);
    clearTimeout(entry.timer);
    entry.cleanup?.();
    entry.reject(
      new PermissionDeniedError(entry.pluginId, entry.capability, entry.operation, `操作已取消 (${reason})`)
    );
    return true;
  }

  cancelSessionApprovals(sessionId, reason = 'session_cleanup') {
    if (!sessionId) return 0;
    const rootSid = this.resolveRootSessionId(sessionId);
    let count = 0;
    for (const [approvalId, entry] of [...this.pendingApprovals.entries()]) {
      const matchesDirect = entry.sessionId === sessionId;
      const matchesRoot = Boolean(
        rootSid && (entry.rootSessionId === rootSid || entry.sessionId === rootSid)
      );
      if (matchesDirect || matchesRoot) {
        if (this.cancelApproval(approvalId, reason)) count += 1;
      }
    }
    return count;
  }

  cancelAllApprovals(reason = 'shutdown') {
    let count = 0;
    for (const approvalId of [...this.pendingApprovals.keys()]) {
      if (this.cancelApproval(approvalId, reason)) count += 1;
    }
    return count;
  }

  cleanupSession(sessionId) {
    if (!sessionId) return;
    const rootSid = this.resolveRootSessionId(sessionId);
    this.sessionPolicies.delete(sessionId);
    this.sessionWorkspaceModes.delete(sessionId);
    if (!rootSid || rootSid === sessionId) {
      this.cancelSessionApprovals(sessionId, 'session_deleted');
      return;
    }
    for (const [approvalId, entry] of [...this.pendingApprovals.entries()]) {
      if (entry.sessionId === sessionId) {
        this.cancelApproval(approvalId, 'session_deleted');
      }
    }
  }

  resolveApproval(approvalId, approved, reason = '', { scope = 'once' } = {}) {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) {
      return { resolved: false, approvalId, reason: 'not_found_or_expired' };
    }
    this.pendingApprovals.delete(approvalId);
    clearTimeout(entry.timer);
    entry.cleanup?.();

    if (approved) {
      let policyState = null;
      if (scope === 'session_chain') {
        const targetSid = entry.rootSessionId || entry.sessionId || null;
        policyState = this.setPolicy('turbo', targetSid);
        for (const [otherId, other] of [...this.pendingApprovals.entries()]) {
          const sameChain =
            (entry.rootSessionId && other.rootSessionId === entry.rootSessionId) ||
            (entry.sessionId && other.sessionId === entry.sessionId);
          if (sameChain) {
            this.pendingApprovals.delete(otherId);
            clearTimeout(other.timer);
            other.cleanup?.();
            other.resolve({ approved: true, approvalId: otherId, scope: 'session_chain' });
          }
        }
      }
      this.db.addAuditLog({
        pluginId: entry.pluginId,
        sessionId: entry.sessionId,
        action: 'policy.approval_granted',
        severity: 'info',
        detail: {
          approvalId,
          capability: entry.capability,
          operation: entry.operation,
          reason,
          scope,
          rootSessionId: entry.rootSessionId || null
        }
      });
      entry.resolve({ approved: true, approvalId, scope });
      return { resolved: true, approvalId, approved: true, scope, ...(policyState ? { policyState } : {}) };
    }

    const msg = `用户已拒绝 [${entry.pluginId}] 执行 ${entry.operation}`;
    this.db.addAuditLog({
      pluginId: entry.pluginId,
      sessionId: entry.sessionId,
      action: 'policy.approval_rejected',
      severity: 'security',
      detail: { approvalId, capability: entry.capability, operation: entry.operation, reason }
    });
    this.emitEvent?.(EVENTS.ALERT_SECURITY, {
      title: `已拒绝执行 (${entry.pluginId})`,
      message: msg,
      pluginId: entry.pluginId,
      capability: entry.capability,
      operation: entry.operation
    });
    entry.reject(new PermissionDeniedError(entry.pluginId, entry.capability, entry.operation, msg));
    return { resolved: true, approvalId, approved: false };
  }

  createPluginContext(pluginId, { getLlmConfig, emitPluginEvent, codexCli = null, agentCli = null, llmClient = null }) {
    const guard = this;
    const measuredCall=async(opts,transport,fn)=>{
      const sid=opts?.sessionId||null;
      const session=sid?guard.db?.getSession?.(sid):null;
      const id=crypto.randomUUID();
      const rootSid=guard.resolveRootSessionId(sid);
      const active=guard.db?.listActiveTasks?.().find(t=>t.sessionId===sid||t.sessionId===rootSid);
      const rootTaskId=opts?.taskId||session?.sessionHierarchy?.taskId||active?.id||null;
      const reqModel=opts?.model?String(opts.model).trim()||null:null;
      guard.db?.startUsageCall?.({id,sessionId:sid,rootTaskId,pluginId,transport,model:reqModel});
      try{const result=await fn();guard.db?.finishUsageCall?.(id,{status:'completed',terminationReason:'completed',usage:result?.usage,model:result?.model||reqModel});return result;}
      catch(error){
        const cancelled=error?.name==='AbortError';
        guard.db?.finishUsageCall?.(id,{status:cancelled?'cancelled':'failed',terminationReason:error?.terminationReason||error?.code||error?.name||'failed',usage:error?.usage,model:error?.model||reqModel});
        if(cancelled&&rootTaskId){const task=guard.db?.getTask?.(rootTaskId);if(task?.status==='cancelled')guard.emitEvent?.(EVENTS.TASK_CANCELLED,{sessionId:task.sessionId,task});}
        throw error;
      }
    };
    const wrapCliRunner = (runner, label) =>
      runner
        ? Object.freeze({
            ...runner,
            run: async (opts = {}) => {
              const sid = opts?.sessionId || null;
              guard.assertSessionNotIsolated(pluginId, sid, `${label}.run`);
              const workspaceDir = guard.getSessionWorkspace(sid).getRoot();
              guard.assertCapability(pluginId, 'network.llm', `${label}.run`, sid);
              guard.assertNetworkEndpointAllowed(pluginId, opts?.baseUrl, `${label}.run`, sid);
              const wsMode = guard.getWorkspaceMode(sid);
              const rootSid = guard.resolveRootSessionId(sid);
              let policyMode = guard.getPolicy(sid);
              const isForcedReadOnly = wsMode === 'sandbox' || opts?.sandboxMode === 'read-only';

              if (!isForcedReadOnly && (policyMode === 'request_review' || policyMode === 'default')) {
                await guard.requestApproval({
                  pluginId,
                  capability: 'shell.run',
                  operation: `${label}.run`,
                  detail: `允许 ${pluginId.toUpperCase()} CLI 在当前工作区执行写入与终端命令（策略：${policyMode} · 全链共享）`,
                  policyMode,
                  sessionId: sid,
                  signal: opts?.signal || null
                });
                policyMode = guard.getPolicy(sid);
              }

              const effectiveSandbox = isForcedReadOnly
                ? 'read-only'
                : policyMode === 'turbo' || policyMode === 'auto'
                  ? (wsMode === 'open' ? 'open' : 'workspace-write')
                  : 'workspace-write';

              const nextOpts = {
                ...opts,
                workspaceDir,
                sandboxMode: effectiveSandbox,
                executionPolicy: policyMode,
                workspaceMode: wsMode,
                rootSessionId: rootSid
              };
              return measuredCall(nextOpts,label,()=>runner.run(nextOpts));
            }
          })
        : null;

    const wrappedCodexCli = wrapCliRunner(codexCli, 'codex.cli');
    const wrappedAgentCli = wrapCliRunner(agentCli, 'agent.cli');

    const wrappedLlmClient = llmClient
      ? Object.freeze({
          ...llmClient,
          invoke: async (opts = {}) => {
            const sid = opts?.sessionId || null;
            guard.assertSessionNotIsolated(pluginId, sid, 'llm.invoke');
            guard.assertCapability(pluginId, 'network.llm', 'llm.invoke', sid);
            guard.assertNetworkEndpointAllowed(pluginId, opts?.baseUrl, 'llm.invoke', sid);
            return measuredCall(opts,'api.invoke',()=>llmClient.invoke(opts));
          },
          runToolLoop: llmClient.runToolLoop
            ? async (opts = {}) => {
                const sid = opts?.sessionId || null;
                guard.assertSessionNotIsolated(pluginId, sid, 'llm.runToolLoop');
                guard.assertCapability(pluginId, 'network.llm', 'llm.runToolLoop', sid);
                guard.assertNetworkEndpointAllowed(pluginId, opts?.baseUrl, 'llm.runToolLoop', sid);
                return measuredCall(opts,'api.tools',()=>llmClient.runToolLoop(opts));
              }
            : undefined
        })
      : null;

    const ctx = {
      pluginId,
      getLlmConfig: () => ({ ...getLlmConfig() }),
      policy: Object.freeze({
        getMode: (sessionId = null) => guard.getPolicy(sessionId),
        getState: (sessionId = null) => guard.getPolicyState(sessionId)
      }),
      codexCli: wrappedCodexCli,
      agentCli: wrappedAgentCli,
      llmClient: wrappedLlmClient,
      workspace: Object.freeze({
        getRootDir: (sessionId = null) => guard.getSessionWorkspace(sessionId).getRoot(),
        getMode: (sessionId = null) => guard.getWorkspaceMode(sessionId),
        listTree: (sessionId = null) => {
          guard.assertCapability(pluginId, 'workspace.read', 'workspace.listTree', sessionId);
          const ws = guard.getSessionWorkspace(sessionId);
          return guard.filterTreeForIsolation(ws.getTree(), ws.getRoot());
        },
        searchText: (query, opts = {}, sessionId = null) => {
          guard.assertCapability(pluginId, 'workspace.read', `workspace.searchText(${String(query || '').slice(0, 40)})`, sessionId);
          const ws = guard.getSessionWorkspace(sessionId);
          const root = ws.getRoot();
          const res = ws.searchText(query, opts);
          if (res && Array.isArray(res.matches)) {
            const matches = res.matches.filter(
              (m) => !guard.findIsolatedFileOwner(m.path, { sessionId, workspaceRoot: root })
            );
            return { ...res, matches, totalMatches: matches.length };
          }
          return res;
        },
        listChangedFiles: (sessionId = null) => {
          guard.assertCapability(pluginId, 'workspace.read', 'workspace.listChangedFiles', sessionId);
          const ws = guard.getSessionWorkspace(sessionId);
          const root = ws.getRoot();
          const list = ws.listChangedFiles();
          return Array.isArray(list)
            ? list.filter((item) => !guard.findIsolatedFileOwner(item.path, { sessionId, workspaceRoot: root }))
            : list;
        },
        readFile: (relPath, sessionId = null) => {
          guard.assertFileNotIsolated(pluginId, relPath, `workspace.readFile(${relPath})`, { sessionId });
          guard.assertCapability(pluginId, 'workspace.read', `workspace.readFile(${relPath})`, sessionId);
          return guard.getSessionWorkspace(sessionId).readFile(relPath);
        },
        writeFile: async (relPath, content, sessionId = null, opts = {}) => {
          const workspace = guard.getSessionWorkspace(sessionId);
          const operation = `workspace.writeFile(${relPath})`;
          guard.assertSessionNotIsolated(pluginId, sessionId, operation);
          guard.assertFileNotIsolated(pluginId, relPath, operation, { sessionId, workspaceRoot: workspace.getRoot() });
          guard.assertWorkspaceWriteAllowed(pluginId, operation, sessionId);
          guard.assertCapability(pluginId, 'workspace.write', operation, sessionId);
          const policyMode = guard.getPolicy(sessionId);
          if (guard.#needsApproval(policyMode, 'workspace.write', relPath)) {
            await guard.requestApproval({
              pluginId,
              capability: 'workspace.write',
              operation,
              detail: `写入文件：${relPath} (${Buffer.byteLength(String(content ?? ''), 'utf8')} B)`,
              policyMode,
              sessionId,
              signal: opts?.signal || null
            });
          }
          const res = workspace.writeFile(relPath, content, pluginId);
          guard.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
            pluginId,
            sessionId,
            ...res
          });
          return res;
        },
        patchFile: async (relPath, oldText, newText, sessionId = null, opts = {}) => {
          const workspace = guard.getSessionWorkspace(sessionId);
          const operation = `workspace.patchFile(${relPath})`;
          guard.assertSessionNotIsolated(pluginId, sessionId, operation);
          guard.assertFileNotIsolated(pluginId, relPath, operation, { sessionId, workspaceRoot: workspace.getRoot() });
          guard.assertWorkspaceWriteAllowed(pluginId, operation, sessionId);
          guard.assertCapability(pluginId, 'workspace.write', operation, sessionId);
          const policyMode = guard.getPolicy(sessionId);
          if (guard.#needsApproval(policyMode, 'workspace.write', relPath)) {
            await guard.requestApproval({
              pluginId,
              capability: 'workspace.write',
              operation,
              detail: `局部补丁修改文件：${relPath}`,
              policyMode,
              sessionId,
              signal: opts?.signal || null
            });
          }
          const res = workspace.patchFile(relPath, oldText, newText, pluginId, opts);
          guard.emitEvent?.(EVENTS.WORKSPACE_CHANGED, {
            pluginId,
            sessionId,
            path: res.path,
            action: res.action,
            bytes: res.bytes
          });
          return res;
        },
        getDiff: (relPath, sessionId = null) => {
          guard.assertFileNotIsolated(pluginId, relPath, `workspace.getDiff(${relPath})`, { sessionId });
          guard.assertCapability(pluginId, 'workspace.read', `workspace.getDiff(${relPath})`, sessionId);
          return guard.getSessionWorkspace(sessionId).getDiff(relPath);
        }
      }),
      shell: Object.freeze({
        run: async (command, sessionId = null, opts = {}) => {
          const workspace = guard.getSessionWorkspace(sessionId);
          const operation = `shell.run(${command})`;
          guard.assertShellCommandAllowed(pluginId, command, sessionId);
          guard.assertCapability(pluginId, 'shell.run', operation, sessionId);
          const policyMode = guard.getPolicy(sessionId);
          if (guard.#needsApproval(policyMode, 'shell.run', command)) {
            await guard.requestApproval({
              pluginId,
              capability: 'shell.run',
              operation,
              detail: `运行终端命令：${command}`,
              policyMode,
              sessionId,
              signal: opts?.signal || null
            });
          }
          return workspace.runSafeCommand(command, opts);
        }
      }),
      session: Object.freeze({
        getSharedContext: (sessionId) => {
          guard.assertSessionNotIsolated(pluginId, sessionId, `session.getSharedContext(${sessionId})`);
          guard.assertCapability(pluginId, 'session.read', `session.getSharedContext(${sessionId})`, sessionId);
          return guard.sharedContextStore.getContext(sessionId);
        }
      }),
      metrics: Object.freeze({
        recordLlmCall: (info, sessionId = null) => {
          guard.assertCapability(pluginId, 'metrics.read', 'metrics.recordLlmCall', sessionId);
          guard.monitorService?.recordLlmCall?.({ pluginId, ...info });
        }
      }),
      events: Object.freeze({
        emit: (kind, data) => {
          emitPluginEvent?.(pluginId, kind, data);
        }
      })
    };
    return Object.freeze(ctx);
  }
}
