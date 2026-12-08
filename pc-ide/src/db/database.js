import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryLruCache } from './cache.js';

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.pbkdf2Sync(password, salt, 10000, 32, 'sha256').toString('hex');
  return `${salt}:${derived}`;
}

function passwordMatches(password, passwordHash) {
  const [salt, expectedHex] = String(passwordHash || '').split(':');
  if (!salt || !/^[\da-f]{64}$/i.test(expectedHex || '')) return false;
  const actual = crypto.pbkdf2Sync(password, salt, 10000, 32, 'sha256');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function createUnusableBootstrapPasswordHash() {
  // The users row is currently a database ownership placeholder; PC IDE login
  // is not implemented. Never seed a predictable password that could become
  // active accidentally if authentication is added later.
  return hashPassword(crypto.randomBytes(32).toString('base64url'));
}

export class PlatformDatabase {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.cache = new MemoryLruCache({ maxEntries: 800, ttlMs: 30_000 });
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'owner',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        ws_url TEXT NOT NULL,
        relay_url TEXT,
        cert_fingerprint TEXT,
        token_encrypted TEXT,
        status TEXT NOT NULL DEFAULT 'online',
        last_rtt_ms INTEGER DEFAULT 0,
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        min_host_version TEXT NOT NULL DEFAULT '1.0.0',
        adapter_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'installed',
        cost_tier TEXT NOT NULL DEFAULT 'balanced',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        manifest_json TEXT NOT NULL DEFAULT '{}',
        install_path TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS permissions (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        granted INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        UNIQUE(plugin_id, capability),
        FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        active_plugin_id TEXT,
        workspace_path TEXT NOT NULL,
        shared_context_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        handoff_from_plugin TEXT,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        result_summary TEXT,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS message_index (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        task_id TEXT,
        plugin_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        node_id TEXT,
        plugin_id TEXT,
        session_id TEXT,
        action TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON message_index(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
      CREATE TABLE IF NOT EXISTS usage_calls (
        id TEXT PRIMARY KEY, root_task_id TEXT, session_id TEXT, plugin_id TEXT NOT NULL,
        transport TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL, termination_reason TEXT, usage_json TEXT, model TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usage_calls_task ON usage_calls(root_task_id);
    `);
    try {
      this.db.exec('ALTER TABLE usage_calls ADD COLUMN model TEXT');
    } catch {
      // ignore when model column already exists
    }
  }

  seedDefaults({ nodeId, nodeName, wsUrl, relayUrl, certFingerprint, tokenPreview }) {
    const now = Date.now();
    const userId = 'user-admin';
    const existingUser = this.db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get(userId);
    if (!existingUser) {
      this.db
        .prepare(
          'INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(userId, 'admin', createUnusableBootstrapPasswordHash(), 'owner', now, now);
    } else if (passwordMatches('admin123', existingUser.password_hash)) {
      // Rotate the old demo credential on existing databases too.
      this.db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(createUnusableBootstrapPasswordHash(), now, userId);
    }

    const existingNode = this.db.prepare('SELECT id FROM nodes WHERE id = ?').get(nodeId);
    if (!existingNode) {
      this.db
        .prepare(
          `INSERT INTO nodes (id, user_id, name, ws_url, relay_url, cert_fingerprint, token_encrypted, status, last_rtt_ms, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          nodeId,
          userId,
          nodeName,
          wsUrl,
          relayUrl ?? null,
          certFingerprint ?? null,
          tokenPreview ?? null,
          'online',
          1,
          now,
          now
        );
    } else {
      this.db
        .prepare(
          'UPDATE nodes SET name = ?, ws_url = ?, relay_url = ?, cert_fingerprint = ?, status = ?, last_seen_at = ? WHERE id = ?'
        )
        .run(nodeName, wsUrl, relayUrl ?? null, certFingerprint ?? null, 'online', now, nodeId);
    }
    this.cache.invalidatePrefix('node:');
  }

  close() {
    this.db.close();
  }

  getTableCounts() {
    const tables = [
      'users',
      'nodes',
      'plugins',
      'permissions',
      'sessions',
      'tasks',
      'message_index',
      'audit_logs'
    ];
    const counts = {};
    for (const t of tables) {
      counts[t] = this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${t}`).get().cnt;
    }
    return counts;
  }

  // --- Nodes ---
  getNode(nodeId) {
    const cached = this.cache.get(`node:${nodeId}`);
    if (cached) return cached;
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
    if (row) this.cache.set(`node:${nodeId}`, row);
    return row || null;
  }

  // --- Plugins & Permissions ---
  listPlugins() {
    const cached = this.cache.get('plugins:all');
    if (cached) return cached;
    const rows = this.db.prepare('SELECT * FROM plugins ORDER BY installed_at ASC').all();
    const parsed = rows.map((r) => this.#hydratePluginRow(r));
    this.cache.set('plugins:all', parsed);
    return parsed;
  }

  getPlugin(pluginId) {
    const cached = this.cache.get(`plugin:${pluginId}`);
    if (cached) return cached;
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId);
    if (!row) return null;
    const hydrated = this.#hydratePluginRow(row);
    this.cache.set(`plugin:${pluginId}`, hydrated);
    return hydrated;
  }

  #hydratePluginRow(row) {
    const perms = this.getPluginPermissions(row.id);
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      minHostVersion: row.min_host_version,
      adapterType: row.adapter_type,
      status: row.status,
      costTier: row.cost_tier,
      capabilities: JSON.parse(row.capabilities_json || '[]'),
      manifest: JSON.parse(row.manifest_json || '{}'),
      installPath: row.install_path,
      permissions: perms,
      installedAt: row.installed_at,
      updatedAt: row.updated_at
    };
  }

  upsertPlugin(plugin) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO plugins (id, name, version, min_host_version, adapter_type, status, cost_tier, capabilities_json, manifest_json, install_path, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           version=excluded.version,
           min_host_version=excluded.min_host_version,
           adapter_type=excluded.adapter_type,
           status=excluded.status,
           cost_tier=excluded.cost_tier,
           capabilities_json=excluded.capabilities_json,
           manifest_json=excluded.manifest_json,
           install_path=excluded.install_path,
           updated_at=excluded.updated_at`
      )
      .run(
        plugin.id,
        plugin.name,
        plugin.version,
        plugin.minHostVersion || '1.0.0',
        plugin.adapterType || 'sub-branch-agent',
        plugin.status || 'installed',
        plugin.costTier || 'balanced',
        JSON.stringify(plugin.capabilities || []),
        JSON.stringify(plugin.manifest || {}),
        plugin.installPath,
        plugin.installedAt || now,
        now
      );
    this.cache.invalidate('plugins:all');
    this.cache.invalidate(`plugin:${plugin.id}`);
    return this.getPlugin(plugin.id);
  }

  setPluginStatus(pluginId, status) {
    const now = Date.now();
    this.db.prepare('UPDATE plugins SET status = ?, updated_at = ? WHERE id = ?').run(status, now, pluginId);
    this.cache.invalidate('plugins:all');
    this.cache.invalidate(`plugin:${pluginId}`);
    return this.getPlugin(pluginId);
  }

  deletePlugin(pluginId) {
    this.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId);
    this.cache.invalidate('plugins:all');
    this.cache.invalidate(`plugin:${pluginId}`);
    this.cache.invalidate(`perms:${pluginId}`);
  }

  getPluginPermissions(pluginId) {
    const cached = this.cache.get(`perms:${pluginId}`);
    if (cached) return cached;
    const rows = this.db.prepare('SELECT capability, granted FROM permissions WHERE plugin_id = ?').all(pluginId);
    const map = {};
    for (const r of rows) {
      map[r.capability] = r.granted === 1;
    }
    this.cache.set(`perms:${pluginId}`, map);
    return map;
  }

  setPluginPermissions(pluginId, permMap) {
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO permissions (id, plugin_id, capability, granted, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id, capability) DO UPDATE SET granted=excluded.granted, updated_at=excluded.updated_at`
    );
    for (const [capability, granted] of Object.entries(permMap)) {
      stmt.run(`${pluginId}:${capability}`, pluginId, capability, granted ? 1 : 0, now);
    }
    this.cache.invalidate(`perms:${pluginId}`);
    this.cache.invalidate(`plugin:${pluginId}`);
    this.cache.invalidate('plugins:all');
    return this.getPluginPermissions(pluginId);
  }

  hasPermission(pluginId, capability) {
    const perms = this.getPluginPermissions(pluginId);
    return perms[capability] === true;
  }

  // --- Sessions ---
  listSessions() {
    const cached = this.cache.get('sessions:all');
    if (cached) return cached;
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC').all();
    const list = rows.map((r) => this.#hydrateSession(r));
    this.cache.set('sessions:all', list);
    return list;
  }

  getSession(sessionId) {
    const cached = this.cache.get(`session:${sessionId}`);
    if (cached) return cached;
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!row) return null;
    const hydrated = this.#hydrateSession(row);
    this.cache.set(`session:${sessionId}`, hydrated);
    return hydrated;
  }

  #hydrateSession(row) {
    const sharedContext = JSON.parse(row.shared_context_json || '{}');
    const branchMeta = sharedContext?.branch || null;
    const sessionHierarchy = sharedContext?.sessionHierarchy || null;
    const sessionRole = sessionHierarchy?.role || (branchMeta ? 'branch' : 'main');
    const parentSessionId = sessionHierarchy?.parentSessionId || branchMeta?.parentSessionId || null;

    let usedAgents;
    if (Array.isArray(sharedContext?.usedAgents) && sharedContext.usedAgents.length > 0) {
      const seen = new Set();
      usedAgents = [];
      for (const pid of sharedContext.usedAgents) {
        if (typeof pid === 'string' && pid.trim() && !seen.has(pid.trim())) {
          seen.add(pid.trim());
          usedAgents.push(pid.trim());
        }
      }
      if (row.active_plugin_id && !seen.has(row.active_plugin_id)) {
        usedAgents.push(row.active_plugin_id);
      }
    } else {
      const derived = [
        row.active_plugin_id,
        ...(sharedContext?.handoffLogs || []).flatMap((h) => [h?.fromPlugin, h?.toPlugin]),
        ...(sharedContext?.milestones || []).map((m) => m?.ownerPlugin)
      ];
      const seen = new Set();
      usedAgents = [];
      for (const pid of derived) {
        if (typeof pid === 'string' && pid.trim() && !seen.has(pid.trim())) {
          seen.add(pid.trim());
          usedAgents.push(pid.trim());
        }
      }
    }

    return {
      id: row.id,
      nodeId: row.node_id,
      title: row.title,
      goal: row.goal,
      activePluginId: row.active_plugin_id,
      workspacePath: row.workspace_path,
      sharedContext,
      sessionRole,
      sessionHierarchy,
      usedAgents,
      parentSessionId,
      branchMeta,
      lineage: sharedContext?.lineage || null,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  createSession({ id, nodeId, title, goal, activePluginId, workspacePath, sharedContext }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (id, node_id, title, goal, active_plugin_id, workspace_path, shared_context_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run(
        id,
        nodeId,
        title,
        goal || '',
        activePluginId ?? null,
        workspacePath,
        JSON.stringify(sharedContext || {}),
        now,
        now
      );
    this.cache.invalidate('sessions:all');
    return this.getSession(id);
  }

  updateSession(sessionId, { title, goal, activePluginId, workspacePath, sharedContext, status }) {
    const existing = this.getSession(sessionId);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET title = ?, goal = ?, active_plugin_id = ?, workspace_path = ?, shared_context_json = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        title ?? existing.title,
        goal ?? existing.goal,
        activePluginId !== undefined ? activePluginId : existing.activePluginId,
        workspacePath ?? existing.workspacePath,
        JSON.stringify(sharedContext ?? existing.sharedContext),
        status ?? existing.status,
        now,
        sessionId
      );
    this.cache.invalidate('sessions:all');
    this.cache.invalidate(`session:${sessionId}`);
    return this.getSession(sessionId);
  }

  deleteSession(sessionId) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    this.cache.invalidate('sessions:all');
    this.cache.invalidate(`session:${sessionId}`);
    this.cache.invalidatePrefix(`messages:${sessionId}`);
    this.cache.invalidatePrefix(`tasks:${sessionId}`);
  }

  // --- Tasks ---
  startUsageCall({id,rootTaskId=null,sessionId=null,pluginId,transport,model=null}) {
    const cleanModel=model?String(model).trim()||null:null;
    this.db.prepare('INSERT INTO usage_calls(id,root_task_id,session_id,plugin_id,transport,started_at,status,model) VALUES(?,?,?,?,?,?,?,?)').run(id,rootTaskId,sessionId,pluginId,transport,Date.now(),'running',cleanModel);
    return id;
  }

  finishUsageCall(id,{status,terminationReason,usage,model=null}) {
    const safeUsage=usage?{promptTokens:Number.isFinite(usage.promptTokens)?usage.promptTokens:null,completionTokens:Number.isFinite(usage.completionTokens)?usage.completionTokens:null,cachedInputTokens:Number.isFinite(usage.cachedInputTokens)?usage.cachedInputTokens:null,cacheWriteTokens:Number.isFinite(usage.cacheWriteTokens)?usage.cacheWriteTokens:null,reasoningTokens:Number.isFinite(usage.reasoningTokens)?usage.reasoningTokens:null,partial:usage.partial===true,costUsd:null,costSource:'unknown'}:{promptTokens:null,completionTokens:null,costUsd:null,costSource:'unknown'};
    const cleanModel=model?String(model).trim()||null:null;
    this.db.prepare('UPDATE usage_calls SET finished_at=?,status=?,termination_reason=?,usage_json=?,model=COALESCE(?,model) WHERE id=?').run(Date.now(),status,terminationReason||status,JSON.stringify(safeUsage),cleanModel,id);
  }

  recoverOrphanedUsageCalls() {
    const rows=this.db.prepare("SELECT * FROM usage_calls WHERE status='running'").all();
    const update=this.db.prepare('UPDATE usage_calls SET finished_at=?,status=?,termination_reason=?,usage_json=? WHERE id=?');
    for(const row of rows){
      let usage;
      try{usage=row.usage_json?JSON.parse(row.usage_json):null;}catch{usage=null;}
      usage={...(usage||{}),promptTokens:Number.isFinite(usage?.promptTokens)?usage.promptTokens:null,completionTokens:Number.isFinite(usage?.completionTokens)?usage.completionTokens:null,partial:true,costUsd:null,costSource:'unknown'};
      update.run(Date.now(),'cancelled','service_restarted',JSON.stringify(usage),row.id);
    }
    return rows.map(row=>row.id);
  }

  listUsageCalls(rootTaskId=null) {
    const rows=rootTaskId?this.db.prepare('SELECT * FROM usage_calls WHERE root_task_id=? ORDER BY started_at').all(rootTaskId):this.db.prepare('SELECT * FROM usage_calls ORDER BY started_at').all();
    return rows.map(r=>({id:r.id,rootTaskId:r.root_task_id,sessionId:r.session_id,pluginId:r.plugin_id,transport:r.transport,startedAt:r.started_at,finishedAt:r.finished_at,status:r.status,terminationReason:r.termination_reason,model:r.model||null,usage:r.usage_json?JSON.parse(r.usage_json):null}));
  }

  listTaskModelHints() {
    const rows = this.db
      .prepare(
        `SELECT task_id AS taskId, session_id AS sessionId, plugin_id AS pluginId,
                json_extract(metadata_json, '$.model') AS model
         FROM message_index
         WHERE role = 'assistant'
           AND json_extract(metadata_json, '$.model') IS NOT NULL
         ORDER BY seq DESC`
      )
      .all();
    const byTaskPlugin = {};
    const bySessionPlugin = {};
    const byPlugin = {};
    for (const row of rows) {
      const m = String(row.model || '').trim();
      if (!m || m === 'local-assistant-template') continue;
      const pid = String(row.pluginId || '').trim();
      if (!pid) continue;
      if (row.taskId) {
        const tpKey = `${row.taskId}:${pid}`;
        if (!byTaskPlugin[tpKey]) byTaskPlugin[tpKey] = m;
      }
      if (row.sessionId) {
        const spKey = `${row.sessionId}:${pid}`;
        if (!bySessionPlugin[spKey]) bySessionPlugin[spKey] = m;
      }
      if (!byPlugin[pid]) byPlugin[pid] = m;
    }
    return { byTaskPlugin, bySessionPlugin, byPlugin };
  }

  createTask(task) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tasks (id, session_id, plugin_id, prompt, status, handoff_from_plugin, progress_pct, result_summary, prompt_tokens, completion_tokens, cost_usd, latency_ms, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.sessionId,
        task.pluginId,
        task.prompt,
        task.status || 'running',
        task.handoffFromPlugin ?? null,
        task.progressPct || 0,
        task.resultSummary ?? null,
        task.promptTokens || 0,
        task.completionTokens || 0,
        task.costUsd || 0,
        task.latencyMs || 0,
        task.errorMessage ?? null,
        now,
        now
      );
    this.cache.invalidatePrefix(`tasks:${task.sessionId}`);
    return this.getTask(task.id);
  }

  updateTask(taskId, patch) {
    const current = this.getTask(taskId);
    if (!current) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, progress_pct = ?, result_summary = ?, prompt_tokens = ?, completion_tokens = ?, cost_usd = ?, latency_ms = ?, error_message = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status ?? current.status,
        patch.progressPct ?? current.progressPct,
        patch.resultSummary !== undefined ? patch.resultSummary : current.resultSummary,
        patch.promptTokens ?? current.promptTokens,
        patch.completionTokens ?? current.completionTokens,
        patch.costUsd ?? current.costUsd ?? 0,
        patch.latencyMs ?? current.latencyMs,
        patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage,
        now,
        taskId
      );
    this.cache.invalidatePrefix(`tasks:${current.sessionId}`);
    return this.getTask(taskId);
  }

  touchTask(taskId, at = Date.now()) {
    const current = this.db.prepare('SELECT session_id FROM tasks WHERE id = ?').get(taskId);
    if (!current) return false;
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(at, taskId);
    this.cache.invalidatePrefix(`tasks:${current.session_id}`);
    return true;
  }

  getTask(taskId) {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    return row ? this.#hydrateTask(row) : null;
  }

  listTasks(sessionId = null, limit = 50) {
    if (sessionId) {
      const rows = this.db
        .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(sessionId, limit);
      return rows.map((r) => this.#hydrateTask(r));
    }
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows.map((r) => this.#hydrateTask(r));
  }

  listActiveTasks() {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE status IN ('running', 'queued') ORDER BY created_at DESC")
      .all();
    return rows.map((r) => this.#hydrateTask(r));
  }

  deleteTasksByIds(sessionId, taskIds = []) {
    const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!sessionId || ids.length === 0) return { deletedCount: 0 };
    const stmt = this.db.prepare('DELETE FROM tasks WHERE session_id = ? AND id = ?');
    let deletedCount = 0;
    for (const id of ids) {
      const info = stmt.run(sessionId, id);
      deletedCount += Number(info.changes || 0);
    }
    this.cache.invalidatePrefix(`tasks:${sessionId}`);
    return { deletedCount };
  }

  getLlmAggregateStats() {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalRequests,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS successRequests,
           COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failedRequests,
           COALESCE(SUM(prompt_tokens), 0) AS totalPromptTokens,
           COALESCE(SUM(completion_tokens), 0) AS totalCompletionTokens,
           COALESCE(SUM(cost_usd), 0) AS totalCostUsd,
           COALESCE(AVG(NULLIF(latency_ms, 0)), 0) AS avgLatencyMs
         FROM tasks`
      )
      .get();

    const legacyByPlugin = this.db
      .prepare(
        `SELECT plugin_id AS pluginId,
                COUNT(*) AS requests,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens,
                COALESCE(SUM(cost_usd), 0) AS costUsd
         FROM tasks
         GROUP BY plugin_id`
      )
      .all();

    const calls=this.listUsageCalls();
    const costSource=calls.length?'unknown':'legacy_estimate';
    return {
      ...row,
      accountingScope:'agent_invocations',
      observedCalls:calls.length,
      unknownUsageCalls:calls.filter(x=>x.usage?.promptTokens==null||x.usage?.completionTokens==null).length,
      unpricedCalls:calls.length,
      usageComplete:calls.length>0&&calls.every(x=>x.status!=='running'&&!x.usage?.partial&&x.usage?.promptTokens!=null&&x.usage?.completionTokens!=null),
      costSource:'unknown',
      legacyEstimatedCostUsd:row.totalCostUsd,
      totalCostUsd:null,
      totalPromptTokens:calls.reduce((n,x)=>n+(x.usage?.promptTokens||0),0),
      totalCompletionTokens:calls.reduce((n,x)=>n+(x.usage?.completionTokens||0),0),
      totalTokens:calls.reduce((n,x)=>n+(x.usage?.promptTokens||0)+(x.usage?.completionTokens||0),0),
      successRate:
        row.totalRequests > 0 ? Number(((row.successRequests || 0) / row.totalRequests).toFixed(3)) : 1,
      byPlugin:calls.length?Object.values(calls.reduce((out,x)=>{const key=x.pluginId;const a=out[key]||(out[key]={pluginId:key,requests:0,tokens:0,costUsd:null,costSource:'unknown'});a.requests++;a.tokens+=(x.usage?.promptTokens||0)+(x.usage?.completionTokens||0);return out;},{})):legacyByPlugin.map(x=>({...x,costUsd:null,costSource:'unknown',legacyEstimatedCostUsd:x.costUsd}))
    };
  }

  #hydrateTask(row) {
    const calls=this.listUsageCalls(row.id);
    const result = {
      id: row.id,
      sessionId: row.session_id,
      pluginId: row.plugin_id,
      prompt: row.prompt,
      status: row.status,
      handoffFromPlugin: row.handoff_from_plugin,
      progressPct: row.progress_pct,
      resultSummary: row.result_summary,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      costUsd: row.cost_usd,
      latencyMs: row.latency_ms,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
    if(calls.length){
      result.promptTokens=calls.reduce((n,x)=>n+(x.usage?.promptTokens||0),0);
      result.completionTokens=calls.reduce((n,x)=>n+(x.usage?.completionTokens||0),0);
      result.costUsd=null;result.costSource='unknown';
      result.usageComplete=calls.every(x=>x.status!=='running'&&!x.usage?.partial&&x.usage?.promptTokens!=null&&x.usage?.completionTokens!=null);
      result.terminationReason=calls.at(-1).terminationReason;
    }else{result.costSource='legacy_estimate';result.usageComplete=false;}
    return result;
  }

  // --- Message Index ---
  getMaxMessageSeq() {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM message_index').get();
    return row.maxSeq || 0;
  }

  insertMessage({ id, seq, sessionId, taskId, pluginId, role, content, metadata, createdAt }) {
    const now = Number.isFinite(createdAt) ? createdAt : Date.now();
    this.db
      .prepare(
        `INSERT INTO message_index (id, seq, session_id, task_id, plugin_id, role, content, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        seq,
        sessionId,
        taskId ?? null,
        pluginId ?? null,
        role,
        content,
        JSON.stringify(metadata || {}),
        now
      );
    this.cache.invalidatePrefix(`messages:${sessionId}`);
    return {
      id,
      seq,
      sessionId,
      taskId: taskId ?? null,
      pluginId: pluginId ?? null,
      role,
      content,
      metadata: metadata || {},
      createdAt: now
    };
  }

  listMessages(sessionId, limit = 100) {
    const cacheKey = `messages:${sessionId}:${limit}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM message_index WHERE session_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`
      )
      .all(sessionId, limit);
    const list = rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      sessionId: r.session_id,
      taskId: r.task_id,
      pluginId: r.plugin_id,
      role: r.role,
      content: r.content,
      metadata: JSON.parse(r.metadata_json || '{}'),
      createdAt: r.created_at
    }));
    this.cache.set(cacheKey, list);
    return list;
  }

  deleteMessagesFromSeq(sessionId, fromSeq) {
    if (!sessionId || !Number.isFinite(Number(fromSeq))) return { deletedCount: 0 };
    const info = this.db
      .prepare('DELETE FROM message_index WHERE session_id = ? AND seq >= ?')
      .run(sessionId, Number(fromSeq));
    this.cache.invalidatePrefix(`messages:${sessionId}`);
    return { deletedCount: Number(info.changes || 0) };
  }

  listAllMessages(sessionId) {
    const rows = this.db
      .prepare('SELECT * FROM message_index WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId);
    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      sessionId: r.session_id,
      taskId: r.task_id,
      pluginId: r.plugin_id,
      role: r.role,
      content: r.content,
      metadata: JSON.parse(r.metadata_json || '{}'),
      createdAt: r.created_at
    }));
  }

  searchMessages(query, sessionId = null) {
    const like = `%${query}%`;
    const rows = sessionId
      ? this.db
          .prepare('SELECT * FROM message_index WHERE session_id = ? AND content LIKE ? ORDER BY seq DESC LIMIT 50')
          .all(sessionId, like)
      : this.db
          .prepare('SELECT * FROM message_index WHERE content LIKE ? ORDER BY seq DESC LIMIT 50')
          .all(like);
    return rows.map((r) => ({
      id: r.id,
      seq: r.seq,
      sessionId: r.session_id,
      taskId: r.task_id,
      pluginId: r.plugin_id,
      role: r.role,
      content: r.content,
      metadata: JSON.parse(r.metadata_json || '{}'),
      createdAt: r.created_at
    }));
  }

  // --- Audit Logs ---
  addAuditLog({ userId = 'user-admin', nodeId = 'local-pc-ide', pluginId = null, sessionId = null, action, severity = 'info', detail = {} }) {
    const id = `audit-${crypto.randomUUID()}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, user_id, node_id, plugin_id, session_id, action, severity, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, userId ?? null, nodeId ?? null, pluginId ?? null, sessionId ?? null, action, severity, JSON.stringify(detail), now);
    this.cache.invalidatePrefix('audit:');
    return { id, userId, nodeId, pluginId, sessionId, action, severity, detail, createdAt: now };
  }

  listAuditLogs({ severity = null, pluginId = null, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (severity) {
      clauses.push('severity = ?');
      params.push(severity);
    }
    if (pluginId) {
      clauses.push('plugin_id = ?');
      params.push(pluginId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params);
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      nodeId: r.node_id,
      pluginId: r.plugin_id,
      sessionId: r.session_id,
      action: r.action,
      severity: r.severity,
      detail: JSON.parse(r.detail_json || '{}'),
      createdAt: r.created_at
    }));
  }
}
