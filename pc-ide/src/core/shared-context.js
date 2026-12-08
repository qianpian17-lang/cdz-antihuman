import crypto from 'node:crypto';
import { buildHandoffContextPack } from '../../../shared-protocol/protocol.js';

export function createInitialSharedContext(goal = '', initialPluginId = 'dsh') {
  return {
    goal,
    usedAgents: initialPluginId ? [initialPluginId] : [],
    milestones: [
      {
        id: 'm-1',
        title: '明确任务目标与工作区上下文分析',
        status: 'pending',
        ownerPlugin: initialPluginId,
        updatedAt: Date.now()
      }
    ],
    decisions: [],
    touchedFiles: [],
    openIssues: [],
    handoffLogs: [],
    contextCheckpoints: []
  };
}

export class SharedContextStore {
  constructor(db) {
    this.db = db;
  }

  getContext(sessionId) {
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    return session.sharedContext;
  }

  updateContext(sessionId, patch = {}) {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const ctx = JSON.parse(
      JSON.stringify({
        ...createInitialSharedContext(session.goal, session.activePluginId),
        ...session.sharedContext
      })
    );

    const usedSet = new Set(
      (Array.isArray(ctx.usedAgents) ? ctx.usedAgents : []).filter((id) => typeof id === 'string' && id.trim())
    );
    if (session.activePluginId) usedSet.add(session.activePluginId);
    if (Array.isArray(patch.addUsedAgents)) {
      for (const pid of patch.addUsedAgents) {
        if (typeof pid === 'string' && pid.trim()) usedSet.add(pid.trim());
      }
    }
    ctx.usedAgents = [...usedSet];

    if (patch.sessionHierarchy && typeof patch.sessionHierarchy === 'object') {
      ctx.sessionHierarchy = {
        ...(ctx.sessionHierarchy && typeof ctx.sessionHierarchy === 'object' ? ctx.sessionHierarchy : {}),
        ...patch.sessionHierarchy
      };
    }

    if (typeof patch.goal === 'string') {
      ctx.goal = patch.goal;
    }

    if (Array.isArray(patch.milestones)) {
      ctx.milestones = patch.milestones;
    } else if (Array.isArray(patch.upsertMilestones)) {
      for (const m of patch.upsertMilestones) {
        const idx = ctx.milestones.findIndex((item) => item.id === m.id || item.title === m.title);
        if (idx >= 0) {
          ctx.milestones[idx] = { ...ctx.milestones[idx], ...m, updatedAt: Date.now() };
        } else {
          ctx.milestones.push({
            id: m.id || `m-${ctx.milestones.length + 1}`,
            title: m.title,
            status: m.status || 'in_progress',
            ownerPlugin: m.ownerPlugin || session.activePluginId,
            updatedAt: Date.now()
          });
        }
      }
    }

    if (Array.isArray(patch.addDecisions)) {
      for (const d of patch.addDecisions) {
        if (d && !ctx.decisions.includes(d)) {
          ctx.decisions.push(d);
        }
      }
    }

    if (Array.isArray(patch.addTouchedFiles)) {
      for (const tf of patch.addTouchedFiles) {
        if (!tf?.path) continue;
        const idx = ctx.touchedFiles.findIndex((item) => item.path === tf.path);
        const entry = {
          path: tf.path,
          action: tf.action || 'modified',
          pluginId: tf.pluginId || session.activePluginId,
          summary: tf.summary || '',
          updatedAt: Date.now()
        };
        if (idx >= 0) {
          ctx.touchedFiles[idx] = entry;
        } else {
          ctx.touchedFiles.push(entry);
        }
      }
    }

    if (Array.isArray(patch.openIssues)) {
      ctx.openIssues = patch.openIssues;
    } else if (Array.isArray(patch.addOpenIssues)) {
      for (const issue of patch.addOpenIssues) {
        if (issue && !ctx.openIssues.includes(issue)) {
          ctx.openIssues.push(issue);
        }
      }
    }

    if (patch.upsertContextCheckpoint && typeof patch.upsertContextCheckpoint === 'object') {
      const cp = patch.upsertContextCheckpoint;
      const existing = Array.isArray(ctx.contextCheckpoints) ? ctx.contextCheckpoints : [];
      const filtered = existing.filter((item) => Number(item?.upToSeq) !== Number(cp.upToSeq));
      filtered.push({
        upToSeq: Number(cp.upToSeq) || 0,
        digest: String(cp.digest || ''),
        distillerModel: cp.distillerModel || null,
        distillerPluginId: cp.distillerPluginId || null,
        createdAt: Number(cp.createdAt) || Date.now()
      });
      ctx.contextCheckpoints = filtered.slice(-4);
    }

    if (patch.assistantMemory && typeof patch.assistantMemory === 'object') {
      ctx.assistantMemory = {
        requirements: Array.isArray(patch.assistantMemory.requirements) ? patch.assistantMemory.requirements : [],
        updatedAt: Number(patch.assistantMemory.updatedAt) || Date.now()
      };
    }

    return this.db.updateSession(sessionId, {
      goal: ctx.goal,
      sharedContext: ctx
    });
  }

  prepareHandoff(sessionId, targetPluginId, reason = 'user-switch') {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const recentMessages = this.db.listMessages(sessionId, 30);
    const pack = buildHandoffContextPack(session, recentMessages, targetPluginId, reason);

    const ctx = JSON.parse(
      JSON.stringify({
        ...createInitialSharedContext(session.goal, session.activePluginId),
        ...session.sharedContext
      })
    );
    const usedSet = new Set(
      (Array.isArray(ctx.usedAgents) ? ctx.usedAgents : []).filter((id) => typeof id === 'string' && id.trim())
    );
    if (session.activePluginId) usedSet.add(session.activePluginId);
    if (targetPluginId) usedSet.add(targetPluginId);
    ctx.usedAgents = [...usedSet];

    const logEntry = {
      id: `handoff-${crypto.randomUUID().slice(0, 8)}`,
      fromPlugin: session.activePluginId,
      toPlugin: targetPluginId,
      reason,
      pack,
      createdAt: Date.now()
    };
    ctx.handoffLogs = [...(ctx.handoffLogs || []), logEntry];

    const updated = this.db.updateSession(sessionId, {
      activePluginId: targetPluginId,
      sharedContext: ctx
    });
    return { session: updated, pack, logEntry };
  }
}
