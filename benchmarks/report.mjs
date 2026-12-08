import fs from 'node:fs';
import path from 'node:path';
import { ROOT, BATCH } from './platform-driver.mjs';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = file => fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split(/\n/).filter(Boolean).map(JSON.parse)
  : [];
const num = value => Number(value || 0).toLocaleString('en-US');
const link = file => '[' + path.relative(ROOT, file).split(path.sep).join('/') + '](' + file.split(path.sep).join('/') + ')';
const pluginIds = ['codex', 'dsh', 'zcode'];
const sampleMap = { B: new Map(), O: new Map() };
const allAttempts = [];
const nativeIssues = [];
const externalRechecks = new Map();

function projectId(runId) {
  const match = String(runId || '').match(/^[BO]-([A-Z]+)-R$/);
  return match?.[1] || null;
}

function evidenceTime(file, fallback = 0) {
  const match = String(file || '').match(/recheck[-_](\d{10,})/i);
  if (match) return Number(match[1]);
  try { return fs.statSync(file).mtimeMs; } catch { return fallback; }
}

function normalizeAcceptance(value = {}, source = null, timestamp = 0) {
  const failedChecks = Array.isArray(value.failedChecks)
    ? value.failedChecks
    : Array.isArray(value.checks) ? value.checks.filter(check => !check.pass) : [];
  const checks = Array.isArray(value.checks) ? value.checks.length : (value.checkCount ?? null);
  const passed = typeof value.passed === 'boolean'
    ? value.passed
    : typeof value.productAcceptance === 'boolean' ? value.productAcceptance : null;
  return { passed, checkCount: checks, failedChecks, source, timestamp };
}

function addUsage(stage, usage) {
  stage.calls += 1;
  if (usage.input == null || usage.output == null) stage.unknown += 1;
  stage.input += Number(usage.input || 0);
  stage.cached += Number(usage.cached || 0);
  stage.write += Number(usage.write || 0);
  stage.output += Number(usage.output || 0);
}

function emptyStages() {
  return Object.fromEntries(pluginIds.map(id => [id, { input: 0, cached: 0, write: 0, output: 0, unknown: 0, calls: 0 }]));
}

function computeUsage(candidate) {
  const { runDir, row, ledger, native } = candidate;
  const stages = emptyStages();
  const dshLedger = ledger.filter(request => request.pluginId === 'dsh');
  const otherLedger = ledger.filter(request => request.pluginId !== 'dsh');
  const addLedgerRequest = request => {
    const stage = stages[pluginIds.includes(request.pluginId) ? request.pluginId : 'codex'];
    addUsage(stage, {
      input: request.inputTokens,
      cached: request.cachedInputTokens,
      write: request.rawUsage?.cache_creation_input_tokens ?? request.rawUsage?.prompt_cache_write_tokens,
      output: request.outputTokens
    });
  };

  for (const request of otherLedger) addLedgerRequest(request);
  const nativeCalls = native?.dsh?.calls || [];
  if (nativeCalls.length) {
    for (const call of nativeCalls) addUsage(stages.dsh, {
      input: call.inputTokens,
      cached: call.cachedInputTokens,
      write: call.cacheWriteTokens,
      output: call.outputTokens
    });
  } else {
    for (const request of dshLedger) addLedgerRequest(request);
  }

  const unpairedDshRequestCount = nativeCalls.length ? Math.max(0, dshLedger.length - nativeCalls.length) : 0;
  if (unpairedDshRequestCount) {
    // Keep the unmatched ledger requests visible in stage call/unknown counts,
    // even though their proxy token values are replaced by native DSH usage.
    stages.dsh.calls += unpairedDshRequestCount;
    stages.dsh.unknown += unpairedDshRequestCount;
  }
  const sourceMismatchRequests = unpairedDshRequestCount;
  if (sourceMismatchRequests) nativeIssues.push({
    id: candidate.id,
    runId: row.runId,
    proxyDshRequests: dshLedger.length,
    nativeDshCalls: nativeCalls.length,
    sourceMismatchRequests,
    note: 'DSH 原生日志替代代理 DSH token；未能与原生日志配对的代理请求不重复计 token，并按用量不确定调用计入阶段统计。'
  });

  const unknownUsageRequests = Object.values(stages).reduce((sum, stage) => sum + stage.unknown, 0);
  const usage = Object.values(stages).reduce((total, stage) => ({
    input: total.input + stage.input,
    cached: total.cached + stage.cached,
    write: total.write + stage.write,
    output: total.output + stage.output,
    calls: total.calls + stage.calls,
    unknown: total.unknown + stage.unknown
  }), { input: 0, cached: 0, write: 0, output: 0, calls: 0, unknown: 0 });

  const recovery = row.recovery || null;
  if (!ledger.length && recovery?.usage?.requestsWithoutUsage) {
    usage.unknown += recovery.usage.requestsWithoutUsage;
    usage.calls += recovery.usage.requestsStarted || recovery.usage.requestsWithoutUsage;
    usage.input = null;
    usage.output = null;
    usage.cached = null;
    usage.write = null;
  }
  return {
    stages,
    usage,
    ledgerRequests: ledger.length,
    dshProxyRequests: dshLedger.length,
    dshNativeCalls: nativeCalls.length,
    unpairedDshRequestCount,
    sourceMismatchRequests,
    unknownUsageRequests: unknownUsageRequests + (!ledger.length ? recovery?.usage?.requestsWithoutUsage || 0 : 0),
    costUsd: null,
    costSource: 'unknown',
    requestLedger: path.join(runDir, 'request-ledger.jsonl'),
    nativeFile: native ? path.join(runDir, row.runId + '-recovered-usage.json') : null,
    recoveryFile: fs.existsSync(path.join(runDir, 'recovery.json')) ? path.join(runDir, 'recovery.json') : null,
    protectionObservedTotal: row.observedTokenTotal ?? null,
    tokenProtection: row.tokenProtection || null
  };
}

function collectExternalRechecks(runDir, resultVersion) {
  const root = path.join(runDir, 'acceptance-recheck');
  if (!fs.existsSync(root)) return;
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile() && entry.name === 'result.json') {
        const payload = read(full);
        const runId = payload.run || payload.runId || null;
        const id = payload.id || projectId(runId);
        if (!runId || !id) continue;
        const source = full;
        const entryData = normalizeAcceptance(payload, source, fs.statSync(full).mtimeMs);
        const key = resultVersion + ':' + runId;
        if (!externalRechecks.has(key)) externalRechecks.set(key, []);
        externalRechecks.get(key).push(entryData);
      }
    }
  }
}

function collectEmbeddedRechecks(row) {
  return (row.acceptanceRechecks || []).map(item => normalizeAcceptance(item, item.dir || null, evidenceTime(item.dir, 0)));
}

for (const dir of fs.readdirSync(BATCH).filter(name => /^[BO]-real-/.test(name)).sort()) {
  const runDir = path.join(BATCH, dir);
  const resultFile = path.join(runDir, 'result.json');
  if (!fs.existsSync(resultFile)) continue;
  const result = read(resultFile);
  collectExternalRechecks(runDir, result.version);
  const ledger = lines(path.join(runDir, 'request-ledger.jsonl'));
  for (const row of (result.results || []).filter(item => item.runId)) {
    const id = projectId(row.runId);
    if (!id) continue;
    const nativeFile = path.join(runDir, row.runId + '-recovered-usage.json');
    const native = fs.existsSync(nativeFile) ? read(nativeFile) : null;
    const recoveryFile = path.join(runDir, 'recovery.json');
    const recovery = row.recovery || (fs.existsSync(recoveryFile) ? read(recoveryFile) : null);
    const runLedger = ledger.filter(request => request.runId === row.runId);
    const requestStarts = lines(path.join(runDir, 'request-starts.jsonl'))
      .filter(request => request.runId === row.runId);
    const candidate = {
      version: result.version,
      id,
      runId: row.runId,
      runDir,
      resultFile,
      row: { ...row, recovery },
      ledger: runLedger,
      requestStartedCount: requestStarts.length,
      native,
      excludedFromBenchmark: row.excludedFromBenchmark === true || recovery?.excludedFromBenchmark === true,
      startedAt: Number(row.startedAt || 0)
    };
    const baseAcceptance = normalizeAcceptance({
      passed: row.productAcceptance,
      checkCount: row.checkCount,
      failedChecks: row.failedChecks
    }, path.join(runDir, 'acceptance', id, 'result.json'), Number(row.finishedAt || row.startedAt || 0));
    const embedded = collectEmbeddedRechecks(row);
    const external = externalRechecks.get(result.version + ':' + row.runId) || [];
    const acceptanceOptions = [...embedded, ...external].filter(item => item.passed != null || item.checkCount != null);
    candidate.acceptance = acceptanceOptions.sort((a, b) => a.timestamp - b.timestamp).at(-1) || baseAcceptance;
    candidate.usageAudit = computeUsage(candidate);
    candidate.platformStatus = row.retryPlatformStatus || row.platformStatus || (row.status === 'interrupted' ? 'interrupted' : 'running');
    candidate.status = row.status;
    candidate.startedAt = Number(row.startedAt || 0);
    candidate.finishedAt = Number(row.finishedAt || 0) || null;
    candidate.minutes = row.finishedAt && row.startedAt ? Math.round((row.finishedAt - row.startedAt) / 6000) / 10 : null;
    candidate.productPassed = candidate.acceptance.passed === true;
    candidate.fullPassed = candidate.productPassed && candidate.platformStatus === 'completed' && !candidate.excludedFromBenchmark;
    candidate.checks = candidate.acceptance.checkCount;
    candidate.failedChecks = candidate.acceptance.failedChecks || [];
    allAttempts.push(candidate);
    if (!candidate.excludedFromBenchmark) {
      const current = sampleMap[result.version].get(id);
      if (!current || candidate.startedAt >= current.startedAt) sampleMap[result.version].set(id, candidate);
    }
  }
}

const localDirs = { B: 'B-local-1796363740973', O: 'O-local-1796368037346' };
const local = Object.fromEntries(Object.entries(localDirs).map(([version, dir]) => {
  const file = path.join(BATCH, dir, 'result.json');
  const result = read(file);
  return [version, {
    file,
    normal: result.results.filter(row => row.runId && row.taskStatus === 'completed' && row.artifactMatches).length,
    faultPass: result.results.filter(row => row.case && row.pass).length,
    faultTotal: result.results.filter(row => row.case).length
  }];
}));

const totals = Object.fromEntries(Object.entries(sampleMap).map(([version, map]) => {
  const rows = [...map.values()];
  return [version, {
    attempted: rows.length,
    finished: rows.filter(row => row.platformStatus !== 'running').length,
    productPassed: rows.filter(row => row.productPassed).length,
    fullPassed: rows.filter(row => row.fullPassed).length,
    requests: rows.reduce((sum, row) => sum + row.usageAudit.usage.calls, 0),
    requestStartedCount: rows.reduce((sum, row) => sum + row.requestStartedCount, 0),
    ledgerCount: rows.reduce((sum, row) => sum + row.usageAudit.ledgerRequests, 0),
    nativeDshCount: rows.reduce((sum, row) => sum + row.usageAudit.dshNativeCalls, 0),
    unpairedDshRequestCount: rows.reduce((sum, row) => sum + row.usageAudit.unpairedDshRequestCount, 0),
    unknownUsageRequests: rows.reduce((sum, row) => sum + row.usageAudit.unknownUsageRequests, 0),
    input: rows.reduce((sum, row) => sum + (row.usageAudit.usage.input || 0), 0),
    output: rows.reduce((sum, row) => sum + (row.usageAudit.usage.output || 0), 0),
    unknownCostRequests: rows.reduce((sum, row) => sum + row.usageAudit.usage.calls, 0)
  }];
}));

const stageTotals = Object.fromEntries(pluginIds.map(id => [id, [...sampleMap.O.values()].reduce((total, row) => {
  const stage = row.usageAudit.stages[id];
  return {
    input: total.input + stage.input,
    cached: total.cached + stage.cached,
    write: total.write + stage.write,
    output: total.output + stage.output,
    calls: total.calls + stage.calls,
    unknown: total.unknown + stage.unknown
  };
}, { input: 0, cached: 0, write: 0, output: 0, calls: 0, unknown: 0 })]));

// Invented sensitivity rates, not prices for any named provider.
const rates = {
  currency: 'USD',
  basis: 'invented_sensitivity_not_actual_price',
  expensive: { input: 10, cached: 1, write: 10, output: 30 },
  economy: { input: 1, cached: 0.1, write: 1, output: 3 }
};
const cost = (stage, rate) => (Math.max(0, stage.input - stage.cached - stage.write) * rate.input + stage.cached * rate.cached + stage.write * rate.write + stage.output * rate.output) / 1_000_000;
const multi = cost(stageTotals.codex, rates.expensive) + cost(stageTotals.dsh, rates.economy) + cost(stageTotals.zcode, rates.economy);
const scenarios = [];
for (const [name, rate] of [['高价档', rates.expensive], ['经济档', rates.economy]]) {
  for (const factor of [0.8, 1, 1.5]) {
    const single = cost(stageTotals.dsh, rate) * factor;
    scenarios.push({ name, factor, multi, single, saving: single - multi, savingPct: single ? (single - multi) / single : null });
  }
}
const uniformScenarios = [];
for (const [name, rate] of [['统一高价档', rates.expensive], ['统一经济档', rates.economy]]) {
  const uniformMulti = pluginIds.reduce((total, id) => total + cost(stageTotals[id], rate), 0);
  for (const factor of [0.8, 1, 1.5]) {
    const single = cost(stageTotals.dsh, rate) * factor;
    uniformScenarios.push({ name, factor, multi: uniformMulti, single, saving: single - uniformMulti, savingPct: single ? (single - uniformMulti) / single : null });
  }
}

const serializableRows = version => [...sampleMap[version].values()].map(candidate => ({
  id: candidate.id,
  runId: candidate.runId,
  runDir: candidate.runDir,
  resultFile: candidate.resultFile,
  status: candidate.status,
  platformStatus: candidate.platformStatus,
  productPassed: candidate.productPassed,
  fullPassed: candidate.fullPassed,
  checks: candidate.checks,
  failedChecks: candidate.failedChecks,
  acceptanceEvidence: candidate.acceptance.source,
  acceptanceTimestamp: candidate.acceptance.timestamp,
  minutes: candidate.minutes,
  requests: candidate.usageAudit.usage.calls,
  unknownUsageRequests: candidate.usageAudit.unknownUsageRequests,
  usage: candidate.usageAudit.usage,
  stages: candidate.usageAudit.stages,
  externalStop: candidate.row.externalStop || null,
  protectionObservedTotal: candidate.usageAudit.protectionObservedTotal,
  protectionLimit: candidate.usageAudit.tokenProtection?.limit ?? null,
  sourceMismatchRequests: candidate.usageAudit.sourceMismatchRequests,
  requestAccounting: {
    requestStartedCount: candidate.requestStartedCount,
    ledgerCount: candidate.usageAudit.ledgerRequests,
    dshProxyCount: candidate.usageAudit.dshProxyRequests,
    nativeDshCount: candidate.usageAudit.dshNativeCalls,
    unpairedDshRequestCount: candidate.usageAudit.unpairedDshRequestCount
  },
  excludedFromBenchmark: candidate.excludedFromBenchmark,
  exclusionReason: candidate.row.exclusionReason || candidate.row.reason || candidate.row.recovery?.reason || null,
  duplicateOf: candidate.row.duplicateOf || candidate.row.recovery?.duplicateOf || null,
  costUsd: null,
  costSource: 'unknown',
  acceptanceEvidenceFile: candidate.acceptance.source,
  nativeFile: candidate.usageAudit.nativeFile,
  recoveryFile: candidate.usageAudit.recoveryFile
}));

const history = allAttempts.map(candidate => ({
  version: candidate.version,
  id: candidate.id,
  runId: candidate.runId,
  runDir: candidate.runDir,
  status: candidate.status,
  platformStatus: candidate.platformStatus,
  excludedFromBenchmark: candidate.excludedFromBenchmark,
  exclusionReason: candidate.row.exclusionReason || candidate.row.reason || candidate.row.recovery?.reason || null,
  duplicateOf: candidate.row.duplicateOf || candidate.row.recovery?.duplicateOf || null,
  startedAt: candidate.startedAt,
  finishedAt: candidate.finishedAt,
  acceptancePassed: candidate.productPassed,
  checkCount: candidate.checks,
  failedCheckCount: candidate.failedChecks.length,
  protectionObservedTotal: candidate.usageAudit.protectionObservedTotal,
  usage: candidate.usageAudit.usage,
  unknownUsageRequests: candidate.usageAudit.unknownUsageRequests,
  costUsd: null,
  costSource: 'unknown',
  resultFile: candidate.resultFile,
  acceptanceEvidence: candidate.acceptance.source,
  nativeFile: candidate.usageAudit.nativeFile,
  recoveryFile: candidate.usageAudit.recoveryFile
}));

const allFinished = totals.B.attempted === 6 && totals.O.attempted === 6 && totals.B.finished === 6 && totals.O.finished === 6;
const generatedAt = new Date().toISOString();
const summary = {
  generatedAt,
  timezone: 'Asia/Tokyo',
  status: allFinished ? 'all_planned_units_recorded' : 'in_progress',
  antigravity: 'disabled',
  actualCostUsd: null,
  costSource: 'unknown',
  singleAgentPairedExperiment: false,
  selectionPolicy: 'For each version and project type, use the latest non-excluded run. Keep every excluded/older attempt in attemptHistory. Use the latest available acceptance recheck for a selected run.',
  versions: Object.fromEntries(Object.entries(sampleMap).map(([version]) => [version, serializableRows(version)])),
  attemptHistory: history,
  excludedAttempts: history.filter(row => row.excludedFromBenchmark),
  totals,
  local,
  nativeIssues,
  sourceAccounting: Object.fromEntries(Object.entries(sampleMap).map(([version, map]) => [version,
    [...map.values()].map(candidate => ({
      id: candidate.id,
      runId: candidate.runId,
      requestStartedCount: candidate.requestStartedCount,
      ledgerCount: candidate.usageAudit.ledgerRequests,
      dshProxyCount: candidate.usageAudit.dshProxyRequests,
      nativeDshCount: candidate.usageAudit.dshNativeCalls,
      unpairedDshRequestCount: candidate.usageAudit.unpairedDshRequestCount
    }))
  ])),
  benchmarkExclusions: history.filter(row => row.excludedFromBenchmark).map(row => ({
    version: row.version,
    id: row.id,
    runId: row.runId,
    runDir: row.runDir,
    reason: row.exclusionReason,
    duplicateOf: row.duplicateOf
  })),
  unknownCostPolicy: 'All provider prices are unknown; costs are null. Audited token totals use request-ledger records, replacing DSH proxy usage with native DSH usage when available. Unpaired proxy DSH requests are counted as usage-unknown calls and are not double-counted for tokens.',
  illustrativeOnly: {
    rates,
    stageTotals,
    scenarios,
    uniformScenarios,
    comparisonScope: 'Synthetic sensitivity arithmetic only. Single-agent usage is modeled from the observed DSH coding stage; no paired delivery, review, quality, or cost experiment was performed.'
  }
};

const out = path.join(ROOT, 'docs/reports');
fs.mkdirSync(out, { recursive: true });
const jsonFile = path.join(out, 'benchmark-results-2026-12-04.json');
fs.writeFileSync(jsonFile, JSON.stringify(summary, null, 2));

const text = [];
const p = value => text.push(value);
p('# 六类项目开发流程与成本对比报告');
p('');
p('日期：2026-12-04（Asia/Tokyo）。状态：' + (allFinished ? '六类项目的 B/O 主样本均已收敛；失败、取消和中断仍按未交付记录。' : '部分真实项目尚未收敛，不能视为最终成功率。'));
p('');
p('本地正常链路 B/O 各通过 ' + local.B.normal + '/6。原版把 ' + (local.B.faultTotal - local.B.faultPass) + '/' + local.B.faultTotal + ' 个空结论或明确拒绝验收场景误标为完成；优化版正确阻止 ' + local.O.faultPass + '/' + local.O.faultTotal + ' 个场景。该夹具结果不代表真实项目交付成功。');
p('');
p('## 真实项目结果');
p('');
p('| 类型 | 版本 | 平台状态 | 独立产品验收 | 整条链路 | 已执行断言（失败数） | 分钟 | 审计输入 / 输出 token | 停止时保护读数 |');
p('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const id of ['WEB', 'CLI', 'API', 'FULL', 'DESK', 'ANDROID']) {
  for (const version of ['B', 'O']) {
    const row = sampleMap[version].get(id);
    if (!row) {
      p('| ' + id + ' | ' + version + ' | 未运行 | 未验收 | 未运行 | — | — | 未知 | — |');
      continue;
    }
    const audit = row.usageAudit.usage;
    const failed = row.failedChecks.length;
    p('| ' + id + ' | ' + version + ' | ' + row.platformStatus + ' | ' + (row.productPassed ? '通过' : '失败') + ' | ' + (row.fullPassed ? '通过' : '失败') + ' | ' + (row.checks ?? '—') + '（' + failed + '） | ' + (row.minutes ?? '—') + ' | ' + num(audit.input) + ' / ' + num(audit.output) + ' | ' + (row.usageAudit.protectionObservedTotal == null ? '—' : num(row.usageAudit.protectionObservedTotal)) + ' |');
  }
}
p('');
for (const version of ['B', 'O']) {
  const total = totals[version];
  p('- ' + version + '：主样本 ' + total.attempted + '/6，已收敛 ' + total.finished + '/6，独立产品验收通过 ' + total.productPassed + '/6，整条链路通过 ' + total.fullPassed + '/6；去重后已观测输入 / 输出 ' + num(total.input) + ' / ' + num(total.output) + ' token；存在用量不确定的请求 ' + total.unknownUsageRequests + ' 次；供应商费用未知。');
}
p('');
p('“审计输入 / 输出”按请求账本统计，并在有 DSH 原生会话用量时用其替代 DSH 代理记录；代理与原生日志绝不相加。请求账本中无法与原生 DSH 调用配对的部分保留为用量不确定调用，不计入 token。停止时保护读数是轮询器用于取消的累计高水位，与事后去重审计数分开显示。');
p('');
p('## 请求与用量来源对账');
p('');
p('下表按所选 O 主样本逐项目核对请求启动记录、账本和 DSH 原生日志。未配对 DSH 请求数按 max(代理账本 DSH 请求数 − 原生 DSH 调用数, 0) 计算；这部分不能据账本代理值补算 token。');
p('');
p('| 项目 | 已启动请求 | 账本记录 | DSH 代理请求 | DSH 原生调用 | 未配对 DSH 请求 |');
p('| --- | --- | --- | --- | --- | --- |');
for (const id of ['WEB', 'CLI', 'API', 'FULL', 'DESK', 'ANDROID']) {
  const row = sampleMap.O.get(id);
  if (!row) continue;
  p('| ' + id + ' | ' + row.requestStartedCount + ' | ' + row.usageAudit.ledgerRequests + ' | ' + row.usageAudit.dshProxyRequests + ' | ' + row.usageAudit.dshNativeCalls + ' | ' + row.usageAudit.unpairedDshRequestCount + ' |');
}
p('');
p('O-WEB 的独立复验通过 38 项，但任务被用量保护取消且没有完成 ZCode 审查，整条链路失败。每类每版只保留一个最新有效主样本；重复取消的 O-DESK、O-ANDROID 记录从基准分母排除，但保留在历史与证据中。未执行的检查不算通过。每类样本量为 1，不能据此推断长期成功率或承诺 95% 交付率。');
p('');
p('## 保护阈值与中断记录');
p('');
p('后续五个 O 样本因 1,000,000 token 轮询保护被取消，取消时记录的累计高水位都已超过阈值：O-CLI 为 1,030,903（超出 30,903）；O-API 为 1,003,084（超出 3,084）；O-FULL 为 1,013,916（超出 13,916）；O-DESK 为 1,005,981（超出 5,981）；O-ANDROID 为 1,037,743（超出 37,743）。轮询间隔为 5 秒，且在请求完成后才能响应取消，因此不是硬性即时止费。');
p('');
p('更早的 O-WEB 同样因旧版 token 保护而取消，但缺少与后续版本可直接比较的保护高水位；旧监控约记录 106 万 token。恢复 DSH 原生日志后，事后去重审计为输入 3,426,443、输出 85,402，合计 3,511,845 token，表明旧监控漏计缓存输入及部分流式 usage。该事后总量不等同于取消瞬间读数。六个 O 项目均未通过整条链路验收。');
p('');
const oldFull = allAttempts.find(row => row.version === 'O' && row.id === 'FULL' && row.status === 'interrupted');
const newFull = sampleMap.O.get('FULL');
p('O-FULL 留有两次不同记录：较早的 ' + (oldFull?.runId || '旧样本') + ' 在执行进程消失后被恢复为 interrupted，最后一个请求没有完成账本记录，token 用量和供应商费用未知；最新主样本 ' + (newFull?.runId || '新样本') + ' 的平台状态为 ' + (newFull?.platformStatus || '未知') + '，按保护读数取消并由产品验收失败。旧样本保留作恢复审计，不与最新项目样本混为一条。');
p('');
const android = sampleMap.O.get('ANDROID');
p('最新 O-ANDROID 真实批次包含 Gradle 项目配置。原工作目录路径含中文，Android Gradle 插件在 Java 编译前拒绝该路径；将未修改项目复制到 ASCII 路径复验后，Gradle 配置成功并进入 Java 编译，但 MainActivity 引用了 7 个缺失的 Activity 类，仍未生成 APK。路径环境错误与源码缺失都影响了最终结果，因此不能表述为“没有 Gradle 项目”。另一次手动取消的重复 O-ANDROID 记录已按单条运行排除于基准统计。');
p('');
p('## 优化版阶段用量');
p('');
p('| 阶段 | 去重调用数 | 输入 | 缓存读取 | 输出 | usage 不确定调用 |');
p('| --- | --- | --- | --- | --- | --- |');
for (const [id, stage] of Object.entries(stageTotals)) p('| ' + id + ' | ' + stage.calls + ' | ' + num(stage.input) + ' | ' + num(stage.cached) + ' | ' + num(stage.output) + ' | ' + stage.unknown + ' |');
p('');
p('实际费用未知：当前渠道费率及真实扣费无法核实，金额保留 null。部分取消请求没有完成 usage，原生日志与代理账本的请求数也有不一致；上表只展示可去重确认的 token，不推算未知请求的消耗。');
p('');
p('## 单 Agent 成本敏感性（仅假设）');
p('');
p('没有进行传统单 Agent 的配对项目交付，不能报告实测节省金额。以下敏感性计算使用人为假设，不代表任何厂商费率：高价档每百万普通输入 / 缓存读取 / 输出为 $10 / $1 / $30，经济档为 $1 / $0.1 / $3，缓存写入按普通输入计。第一张表假设多 Agent 的 Codex 按高价档、DSH 与 ZCode 按经济档，单 Agent 分别套用高价档或经济档；第二张表对两种流程统一套用同一档位。单 Agent 用量取实测 DSH 编码阶段用量的 0.8 / 1 / 1.5 倍。两种估算都没有配对交付、未覆盖独立审查，也没有相同质量结果作比较；统一经济档 1 倍场景仅表示单 Agent 用量模型与实测 DSH 阶段相同。');
p('');
p('| 单 Agent 假设档位 | 编码用量倍数 | 单 Agent 假设金额 | 多 Agent 假设金额 | 差额（正数为节省） | 差额比例 |');
p('| --- | --- | --- | --- | --- | --- |');
for (const scenario of scenarios) p('| ' + scenario.name + ' | ' + scenario.factor + ' | $' + scenario.single.toFixed(3) + ' | $' + scenario.multi.toFixed(3) + ' | $' + scenario.saving.toFixed(3) + ' | ' + (scenario.savingPct * 100).toFixed(1) + '% |');
p('');
p('统一费率敏感性（多 Agent 各阶段与单 Agent 均使用同一假设费率）：');
p('');
p('| 统一假设档位 | 单 Agent 编码用量倍数 | 单 Agent 假设金额 | 多 Agent 假设金额 | 差额（正数为节省） | 差额比例 |');
p('| --- | --- | --- | --- | --- | --- |');
for (const scenario of uniformScenarios) p('| ' + scenario.name + ' | ' + scenario.factor + ' | $' + scenario.single.toFixed(3) + ' | $' + scenario.multi.toFixed(3) + ' | $' + scenario.saving.toFixed(3) + ' | ' + (scenario.savingPct * 100).toFixed(1) + '% |');
p('');
p('按统一经济档与 1 倍 DSH 阶段用量，多 Agent 假设金额高于单 Agent 假设金额；只有单 Agent 假设用量达到 1.5 倍时，这一组算术情景才显示多 Agent 低约 $0.921（26.8%）。这些数字只使用可观测 token，未计入用量不确定的调用成本。');
p('');
p('计算式为 Σ[(输入−缓存读取−缓存写入)×普通输入价＋缓存读取×缓存价＋缓存写入×写入价＋输出×输出价]/1,000,000。此处不是实际支出，也不是实测节省；未知价格、未知用量、交付差异和未覆盖的审查阶段都会改变结果。');
p('');
p(fs.readFileSync(path.join(import.meta.dirname, 'report-notes.md'), 'utf8'));
p('');
p('## 证据索引');
p('');
p('- 机器可读汇总：' + link(jsonFile));
for (const version of ['B', 'O']) p('- ' + version + ' 本地夹具：' + link(local[version].file));
for (const version of ['B', 'O']) {
  for (const row of sampleMap[version].values()) {
    p('- ' + row.runId + '：运行记录 ' + link(row.resultFile) + '；最新独立验收 ' + (row.acceptance.source ? link(row.acceptance.source) : link(path.join(row.runDir, 'acceptance', row.id, 'result.json'))) + (row.usageAudit.nativeFile ? '；DSH 原生用量 ' + link(row.usageAudit.nativeFile) : '') + (row.usageAudit.recoveryFile ? '；恢复记录 ' + link(row.usageAudit.recoveryFile) : '') + '。');
  }
}
for (const row of history.filter(item => item.excludedFromBenchmark || (item.version === 'O' && item.id === 'FULL' && item.status === 'interrupted'))) {
  const knownUsage = row.usage.input != null && row.usage.output != null
    ? '；账本记录输入 / 输出 ' + num(row.usage.input) + ' / ' + num(row.usage.output) + ' token'
    : '';
  const stopUsage = row.protectionObservedTotal == null ? '' : '；停止时保护读数 ' + num(row.protectionObservedTotal);
  p('- 历史/排除记录 ' + row.runId + (row.exclusionReason ? '（' + row.exclusionReason + '）' : '') + (row.duplicateOf ? '；重复于 ' + row.duplicateOf.runDir : '') + knownUsage + stopUsage + '：' + link(row.resultFile) + (row.recoveryFile ? '；恢复说明 ' + link(row.recoveryFile) : '') + '。');
}
const androidAsciiEvidence = path.join(BATCH, 'O-real-1796371988802', 'acceptance', 'ANDROID-ascii-path-recheck');
if (fs.existsSync(path.join(androidAsciiEvidence, 'result.json'))) {
  p('- O-ANDROID ASCII 路径复核：' + link(path.join(androidAsciiEvidence, 'result.json')) + '；Gradle 构建日志 ' + link(path.join(androidAsciiEvidence, 'build.log')) + '。');
}

const report = path.join(out, 'benchmark-comparison-2026-12-04.md');
fs.writeFileSync(report, text.join('\n'));
console.log(JSON.stringify({ report, jsonFile, status: summary.status, totals }));
