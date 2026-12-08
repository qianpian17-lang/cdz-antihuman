import fs from 'node:fs';
import os from 'node:os';
import { summarizeBillingUsage } from './model-pricing.js';

export class MonitorService {
  constructor({ db, configManager, getClientMetrics }) {
    this.db = db;
    this.configManager = configManager;
    this.getClientMetrics = getClientMetrics;
    this.prevCpuTimes = this.#readCpuTimes();
    this.lastRelayProbe = null;
    this.runtimeCalls = [];
  }

  #readCpuTimes() {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus()) {
      for (const t of Object.values(cpu.times)) total += t;
      idle += cpu.times.idle;
    }
    return { idle, total };
  }

  getCpuUsagePct() {
    const current = this.#readCpuTimes();
    const idleDiff = current.idle - this.prevCpuTimes.idle;
    const totalDiff = current.total - this.prevCpuTimes.total;
    this.prevCpuTimes = current;
    if (totalDiff <= 0) return 0;
    return Number((100 - (idleDiff / totalDiff) * 100).toFixed(1));
  }

  getDiskStats(targetPath) {
    try {
      const stats = fs.statfsSync(targetPath);
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bfree) * Number(stats.bsize);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        totalGb: Number((totalBytes / 1024 ** 3).toFixed(2)),
        freeGb: Number((freeBytes / 1024 ** 3).toFixed(2)),
        usedPct: totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0
      };
    } catch {
      return { totalGb: 0, freeGb: 0, usedPct: 0 };
    }
  }

  recordLlmCall(entry) {
    this.runtimeCalls.push({
      ...entry,
      ts: Date.now()
    });
    if (this.runtimeCalls.length > 200) {
      this.runtimeCalls.shift();
    }
  }

  getLlmStats() {
    const fullCfg = this.configManager.get();
    const cfg = fullCfg.llm;
    const agg = this.db.getLlmAggregateStats();
    const monthlyBudgetUsd = Number(cfg.monthlyBudgetUsd || 20);
    const spentUsd=null;
    const remainingUsd=null;
    const budgetUsedPct=null;

    const rawCalls = this.db.listUsageCalls?.() || [];
    const hints = this.db.listTaskModelHints?.() || { byTaskPlugin: {}, bySessionPlugin: {}, byPlugin: {} };
    const enrichedCalls = rawCalls.map((call) => {
      if (call.model && String(call.model).trim()) {
        return { ...call, modelInferred: false };
      }
      const pid = String(call.pluginId || '').trim();
      const inferredModel =
        (call.rootTaskId ? hints.byTaskPlugin?.[`${call.rootTaskId}:${pid}`] : null) ||
        (call.sessionId ? hints.bySessionPlugin?.[`${call.sessionId}:${pid}`] : null) ||
        hints.byPlugin?.[pid] ||
        fullCfg.agentModels?.[pid]?.thirdPartyModel ||
        fullCfg.agentModels?.[pid]?.model ||
        (pid === 'dsh' ? cfg.model : null) ||
        null;
      return {
        ...call,
        model: inferredModel ? String(inferredModel).trim() : null,
        modelInferred: Boolean(inferredModel)
      };
    });
    const billingCfg = this.configManager.getBillingConfig?.() || fullCfg.billing || {};
    const billing = summarizeBillingUsage(enrichedCalls, billingCfg);

    return {
      provider: cfg.provider,
      model: cfg.model,
      demoMode: Boolean(cfg.demoMode || !cfg.apiKey),
      hasApiKey: Boolean(cfg.apiKey),
      baseUrl: cfg.baseUrl,
      ...agg,
      monthlyBudgetUsd,
      spentUsd,
      remainingUsd,
      budgetUsedPct,
      billing,
      lastProbe: this.lastRelayProbe
    };
  }

  async probeRelay() {
    const cfg = this.configManager.get().llm;
    const start = Date.now();

    if (!cfg.apiKey && !cfg.relayProbeUrl) {
      const stats = this.getLlmStats();
      this.lastRelayProbe = {
        mode: 'local-budget',
        ok: true,
        statusLabel: '本地额度预算模式（未配置远端探针密钥）',
        rttMs: 0,
        remainingUsd: stats.remainingUsd,
        monthlyBudgetUsd: stats.monthlyBudgetUsd,
        checkedAt: Date.now()
      };
      return this.lastRelayProbe;
    }

    try {
      let url;
      const headers = {};
      if (cfg.relayProbeUrl) {
        url = cfg.relayProbeUrl;
        if (cfg.relayProbeToken || cfg.apiKey) {
          headers.Authorization = `Bearer ${cfg.relayProbeToken || cfg.apiKey}`;
        }
      } else {
        const base = (cfg.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
        url = `${base}/user/balance`;
        headers.Authorization = `Bearer ${cfg.apiKey}`;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, { headers, signal: controller.signal });
      clearTimeout(timeout);
      const rttMs = Date.now() - start;
      const text = await res.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text.slice(0, 200) };
      }

      this.lastRelayProbe = {
        mode: cfg.relayProbeUrl ? 'custom-relay' : 'deepseek-balance',
        ok: res.ok,
        httpStatus: res.status,
        rttMs,
        statusLabel: res.ok ? `中转/供应商连通正常 (${rttMs}ms)` : `探针返回异常 HTTP ${res.status}`,
        remoteData: parsed,
        checkedAt: Date.now()
      };
      return this.lastRelayProbe;
    } catch (err) {
      this.lastRelayProbe = {
        mode: cfg.relayProbeUrl ? 'custom-relay' : 'deepseek-balance',
        ok: false,
        rttMs: Date.now() - start,
        statusLabel: `中转探针不可达：${err.message}`,
        error: err.message,
        checkedAt: Date.now()
      };
      return this.lastRelayProbe;
    }
  }

  getSnapshot() {
    const cfg = this.configManager.get();
    const cpuPct = this.getCpuUsagePct();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memUsedPct = Number(((usedMem / totalMem) * 100).toFixed(1));
    const disk = this.getDiskStats(cfg.workspaceRoot);
    const clientMetrics = this.getClientMetrics?.() || { activeClients: 0, avgRttMs: 0 };
    const llm = this.getLlmStats();

    const reasons = [];
    let grade = 'healthy';
    if (cpuPct > 85) {
      grade = 'warning';
      reasons.push(`CPU 占用偏高 (${cpuPct}%)`);
    }
    if (memUsedPct > 88) {
      grade = 'warning';
      reasons.push(`内存占用偏高 (${memUsedPct}%)`);
    }
    if (disk.usedPct > 92) {
      grade = 'critical';
      reasons.push(`工作区磁盘空间紧张 (${disk.usedPct}%)`);
    }
    if (llm.totalRequests >= 3 && llm.successRate < 0.7) {
      grade = 'critical';
      reasons.push(`大模型请求成功率偏低 (${Math.round(llm.successRate * 100)}%)`);
    }
    const usedPct = llm.billing?.budgetUsedPct ?? llm.budgetUsedPct;
    if (Number.isFinite(usedPct) && usedPct >= 90) {
      grade = grade === 'critical' ? 'critical' : 'warning';
      reasons.push(`月度额度已消耗 ${usedPct}%`);
    }
    if (reasons.length === 0) {
      reasons.push('主机算力、工作区存储与模型接口通道均处于健康状态');
    }

    return {
      ts: Date.now(),
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      uptimeSec: Math.round(process.uptime()),
      cpuPct,
      memory: {
        totalGb: Number((totalMem / 1024 ** 3).toFixed(2)),
        usedGb: Number((usedMem / 1024 ** 3).toFixed(2)),
        usedPct: memUsedPct
      },
      disk,
      network: clientMetrics,
      llm,
      cache: this.db.cache.stats(),
      tableCounts: this.db.getTableCounts(),
      health: {
        grade,
        label: grade === 'healthy' ? '运行健康' : grade === 'warning' ? '轻度预警' : '异常告警',
        reasons
      }
    };
  }
}
