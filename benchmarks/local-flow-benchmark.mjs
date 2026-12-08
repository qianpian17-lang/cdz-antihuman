import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startPcIdePlatform } from '../pc-ide/src/index.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_ID = `local-baseline-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const RUN_DIR = path.join(PROJECT_ROOT, 'benchmark-runs', RUN_ID);
const WORK_ROOT = path.join(RUN_DIR, 'workspaces');
const DATA_ROOT = path.join(RUN_DIR, 'data');

const PROJECTS = [
  { id: 'WEB', title: '团队项目任务看板', files: ['package.json', 'index.html', 'app.js', 'styles.css', 'src/state.mjs', 'benchmark-smoke.mjs'] },
  { id: 'FULL', title: '团队工单与资产管理', files: ['package.json', 'server.mjs', 'src/db.mjs', 'src/auth.mjs', 'src/routes.mjs', 'benchmark-smoke.mjs'] },
  { id: 'API', title: '库存与订单服务', files: ['package.json', 'src/server.mjs', 'src/store.mjs', 'src/orders.mjs', 'openapi.yaml', 'benchmark-smoke.mjs'] },
  { id: 'CLI', title: '数据校验与批处理工具', files: ['package.json', 'bin/data-tool.mjs', 'src/parse.mjs', 'src/validate.mjs', 'README.md', 'benchmark-smoke.mjs'] },
  { id: 'DESK', title: '离线知识与笔记管理器', files: ['package.json', 'main.cjs', 'preload.cjs', 'renderer/index.html', 'renderer/app.js', 'benchmark-smoke.mjs'] },
  { id: 'ANDROID', title: '离线巡检记录', files: ['settings.gradle', 'build.gradle', 'app/build.gradle', 'app/src/main/AndroidManifest.xml', 'app/src/main/java/com/bench/inspection/MainActivity.java', 'app/src/main/java/com/bench/inspection/InspectionStore.java', 'benchmark-smoke.mjs'] }
];

function jsonFile(id, scripts = { test: 'node benchmark-smoke.mjs' }) {
  return JSON.stringify({ name: `benchmark-${id.toLowerCase()}`, private: true, version: '0.0.1', type: 'module', scripts }, null, 2) + '\n';
}

function smokeFile(spec) {
  const checks = spec.files
    .filter((file) => file !== 'benchmark-smoke.mjs')
    .map((file) => `assert.ok(fs.existsSync(path.join(root, ${JSON.stringify(file)})), ${JSON.stringify(`${spec.id} missing ${file}`)});`)
    .join('\n');
  return [
    "import assert from 'node:assert/strict';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const root = process.cwd();",
    checks,
    `const marker = fs.readFileSync(path.join(root, ${JSON.stringify(spec.files.find((f) => f !== 'benchmark-smoke.mjs'))}), 'utf8');`,
    "assert.ok(marker.length > 20, 'primary artifact must contain an implementation');",
    `console.log(${JSON.stringify(`${spec.id} smoke PASS`)});`,
    ''
  ].join('\n');
}

function filesFor(spec) {
  const common = { 'benchmark-smoke.mjs': smokeFile(spec) };
  if (spec.id === 'WEB') {
    return {
      ...common,
      'package.json': jsonFile('WEB'),
      'index.html': '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>团队项目任务看板</title><link rel="stylesheet" href="styles.css"></head><body><main><h1>团队项目任务看板</h1><section id="app"></section></main><script type="module" src="app.js"></script></body></html>\n',
      'app.js': "import { createBoardState } from './src/state.mjs';\nconst state = createBoardState();\ndocument.querySelector('#app').textContent = `${state.projects.length} 个项目 · ${state.tasks.length} 个任务`;\n",
      'styles.css': 'body{font-family:system-ui,sans-serif;margin:2rem;background:#f5f7fb;color:#182230}main{max-width:900px;margin:auto}section{padding:1rem;background:white;border-radius:12px}\n',
      'src/state.mjs': "export function createBoardState(){ return { projects:[{id:'p-1',name:'毕业设计'}], tasks:[{id:'t-1',title:'定义需求',status:'todo',tags:['planning']}], filters:{status:'all'} }; }\n"
    };
  }
  if (spec.id === 'FULL') {
    return {
      ...common,
      'package.json': jsonFile('FULL'),
      'server.mjs': "import http from 'node:http';\nimport { createStore } from './src/db.mjs';\nconst store=createStore();\nconst server=http.createServer((req,res)=>{res.setHeader('content-type','application/json'); if(req.url==='/health'){res.end(JSON.stringify({ok:true,records:store.records.length}));return;} res.end(JSON.stringify({error:'route_not_found'}));});\nif (import.meta.url === `file://${process.argv[1]}`) server.listen(process.env.PORT||0);\nexport { server };\n",
      'src/db.mjs': "export function createStore(){ return { records:[], add(record){ this.records.push({...record}); return record; }, list(){ return [...this.records]; } }; }\n",
      'src/auth.mjs': "export function authorize(user, role='member'){ if(!user?.id) throw new Error('unauthorized'); if(role==='admin' && user.role!=='admin') throw new Error('forbidden'); return true; }\n",
      'src/routes.mjs': "export function transitionTicket(ticket,next){ const allowed={open:['assigned'],assigned:['in_progress'],in_progress:['resolved'],resolved:[]}; if(!allowed[ticket.status]?.includes(next)) throw new Error('invalid_transition'); return {...ticket,status:next}; }\n"
    };
  }
  if (spec.id === 'API') {
    return {
      ...common,
      'package.json': jsonFile('API'),
      'src/server.mjs': "export function health(){ return {ok:true,service:'inventory'}; }\nexport function createOrder(store, order){ return store.place(order); }\n",
      'src/store.mjs': "export function createInventory(){ const items=new Map(); return {put(sku,qty){items.set(sku,qty);}, quantity(sku){return items.get(sku)||0;}, reserve(sku,qty){const n=this.quantity(sku); if(qty<=0||n<qty) throw new Error('insufficient_stock'); items.set(sku,n-qty); return true;}}; }\n",
      'src/orders.mjs': "export function createOrderStore(inventory){ const seen=new Set(); return {place(order){ if(seen.has(order.id)) return {id:order.id,replayed:true}; inventory.reserve(order.sku,order.quantity); seen.add(order.id); return {id:order.id,status:'created'}; }}; }\n",
      'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  title: Inventory API\n  version: 0.0.1\npaths:\n  /health:\n    get:\n      responses:\n        "200":\n          description: ok\n'
    };
  }
  if (spec.id === 'CLI') {
    return {
      ...common,
      'package.json': jsonFile('CLI', { test: 'node benchmark-smoke.mjs', 'data-tool': 'node bin/data-tool.mjs' }),
      'bin/data-tool.mjs': "#!/usr/bin/env node\nimport { parseRows } from '../src/parse.mjs';\nimport { validateRows } from '../src/validate.mjs';\nconst input=process.argv[2]||''; const rows=parseRows(input); const result=validateRows(rows); process.stdout.write(JSON.stringify(result)+'\\n'); if(!result.ok) process.exitCode=2;\n",
      'src/parse.mjs': "export function parseRows(text=''){ return String(text).trim().split(/\\r?\\n/).filter(Boolean).map((line)=>line.split(',').map((v)=>v.trim())); }\n",
      'src/validate.mjs': "export function validateRows(rows=[]){ const errors=[]; rows.forEach((row,i)=>{if(!row[0]) errors.push({row:i+1,code:'missing_id'});}); return {ok:errors.length===0,rows:rows.length,errors}; }\n",
      'README.md': '# data-tool\n\n用于校验 CSV/JSON 行并输出稳定错误码。\n'
    };
  }
  if (spec.id === 'DESK') {
    return {
      ...common,
      'package.json': jsonFile('DESK', { start: 'electron .', test: 'node benchmark-smoke.mjs' }),
      'main.cjs': "const {app,BrowserWindow}=require('electron'); function createWindow(){const win=new BrowserWindow({webPreferences:{preload:require('path').join(__dirname,'preload.cjs')}}); win.loadFile('renderer/index.html');} app.whenReady().then(createWindow); module.exports={createWindow};\n",
      'preload.cjs': "const {contextBridge}=require('electron'); contextBridge.exposeInMainWorld('notesApi',{version:'0.0.1'});\n",
      'renderer/index.html': '<!doctype html><html><body><h1>离线知识与笔记</h1><div id="notes"></div><script src="app.js"></script></body></html>\n',
      'renderer/app.js': "const notes=[{title:'首次笔记',tags:['demo']}]; document.querySelector('#notes').textContent=notes.map((n)=>n.title).join(', ');\n"
    };
  }
  return {
    ...common,
    'settings.gradle': "pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }\ndependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories{google();mavenCentral()} }\nrootProject.name='inspection'\ninclude ':app'\n",
    'build.gradle': "plugins { id 'com.android.application' version '8.7.3' apply false }\n",
    'app/build.gradle': "plugins { id 'com.android.application' }\nandroid { namespace 'com.bench.inspection'; compileSdk 35\n defaultConfig { applicationId 'com.bench.inspection'; minSdk 26; targetSdk 35; versionCode 1; versionName '0.0.1' } }\n",
    'app/src/main/AndroidManifest.xml': '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:theme="@style/AppTheme" android:label="巡检记录"><activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity></application></manifest>\n',
    'app/src/main/java/com/bench/inspection/MainActivity.java': 'package com.bench.inspection; public class MainActivity { public String title(){ return "离线巡检记录"; } }\n',
    'app/src/main/java/com/bench/inspection/InspectionStore.java': 'package com.bench.inspection; import java.util.*; public class InspectionStore { private final List<String> issues=new ArrayList<>(); public void add(String issue){issues.add(issue);} public int count(){return issues.size();} }\n'
  };
}

function customCatalog(root) {
  const catalogDir = path.join(root, 'catalog');
  fs.mkdirSync(catalogDir, { recursive: true });
  const sourceCatalog = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'plugins', 'catalog.json'), 'utf8'))
    .filter((entry) => ['codex', 'dsh', 'zcode'].includes(entry.id));
  fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(sourceCatalog, null, 2));
  for (const entry of sourceCatalog) {
    fs.cpSync(path.join(PROJECT_ROOT, 'plugins', entry.sourceDir), path.join(catalogDir, entry.sourceDir), { recursive: true });
  }
  return catalogDir;
}

function toolCall(name, args, counter) {
  return { id: `bench-call-${counter}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function markerFor(body) {
  const text = JSON.stringify(body.messages || []);
  return text.match(/BENCHMARK_ID=([A-Z]+)/)?.[1] || 'WEB';
}

function stageFor(body) {
  const text = JSON.stringify(body.messages || []);
  if (/代码审查与质量验收|ZCode/i.test(text)) return 'review';
  if (/主力编码|DSH/i.test(text) && !/只读架构规划|read-only/i.test(text)) return 'worker';
  return 'plan';
}

function priorTools(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.filter((message) => message.role === 'tool').length;
}

function priorToolNames(body) {
  return (body.messages || [])
    .filter((message) => message.role === 'assistant' && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls.map((call) => call.function?.name || ''));
}

function mockResponse(body, callSequence) {
  const id = markerFor(body);
  const stage = stageFor(body);
  const spec = PROJECTS.find((item) => item.id === id) || PROJECTS[0];
  const names = priorToolNames(body);
  const count = priorTools(body);
  let message;
  if (stage === 'plan') {
    if (count === 0) message = { role: 'assistant', content: null, tool_calls: [toolCall('list_files', {}, callSequence())] };
    else if (count === 1) message = { role: 'assistant', content: null, tool_calls: [toolCall('search_code', { query: 'benchmark', maxResults: 10 }, callSequence())] };
    else message = { role: 'assistant', content: `### 规划完成\n项目 ${id}：${spec.title}\n[PLAN_COMPLETE]\n执行 Agent 需要创建：${spec.files.join(', ')}。先写入可运行垂直切片，再运行 benchmark-smoke.mjs，最后交给 ZCode 独立验收。`, tool_calls: [] };
  } else if (stage === 'worker') {
    const fileMap = filesFor(spec);
    if (count === 0) {
      message = { role: 'assistant', content: null, tool_calls: [toolCall('list_files', {}, callSequence())] };
    } else if (!names.includes('write_file')) {
      const calls = Object.entries(fileMap).map(([file, content]) => toolCall('write_file', { path: file, content }, callSequence()));
      message = { role: 'assistant', content: null, tool_calls: calls };
    } else if (!names.includes('run_command')) {
      message = { role: 'assistant', content: null, tool_calls: [toolCall('run_command', { command: 'node benchmark-smoke.mjs' }, callSequence())] };
    } else {
      message = { role: 'assistant', content: `### 编码完成\n${id} 已写入 ${spec.files.length} 个交付文件并通过本地 smoke。\n[IMPLEMENTATION_COMPLETE]`, tool_calls: [] };
    }
  } else {
    if (count === 0) message = { role: 'assistant', content: null, tool_calls: [toolCall('get_workspace_changes', {}, callSequence())] };
    else if (!names.includes('run_command')) message = { role: 'assistant', content: null, tool_calls: [toolCall('run_command', { command: 'node benchmark-smoke.mjs' }, callSequence())] };
    else message = { role: 'assistant', content: `### 独立验收\n${id}：文件、smoke 和交接上下文已核查。\n验收结果：通过 [PASS]`, tool_calls: [] };
  }
  const outputText = JSON.stringify(message);
  const inputTokens = Math.max(80, Math.ceil(JSON.stringify(body.messages || []).length / 4));
  const completionTokens = Math.max(20, Math.ceil(outputText.length / 4));
  return { id: `bench-${Date.now()}-${callSequence()}`, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: message.tool_calls?.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: completionTokens, total_tokens: inputTokens + completionTokens } };
}

async function startMockLlm() {
  let sequence = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('chat/completions')) {
      res.writeHead(404); res.end('not found'); return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    requests.push({ at: Date.now(), body });
    const response = mockResponse(body, () => ++sequence);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function waitForTask(db, taskId, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = db.getTask(taskId);
    if (task && ['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Task ${taskId} did not reach a terminal state within ${timeoutMs}ms`);
}

function runExternalAcceptance(workspace, spec) {
  for (const file of spec.files) assert.ok(fs.existsSync(path.join(workspace, file)), `${spec.id} missing ${file}`);
  const stdout = execFileSync(process.execPath, ['benchmark-smoke.mjs'], { cwd: workspace, encoding: 'utf8', timeout: 20_000 });
  assert.match(stdout, /smoke PASS/);
  return { ok: true, stdout: stdout.trim() };
}

async function main() {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const mock = await startMockLlm();
  const platformRoot = fs.mkdtempSync(path.join(DATA_ROOT, 'platform-'));
  const catalogDir = customCatalog(platformRoot);
  const agentModels = Object.fromEntries(['codex', 'dsh', 'zcode'].map((id) => [id, {
    authMode: 'third_party_api', model: `bench-${id}`, discoveredModels: [`bench-${id}`], apiProtocol: 'openai_chat', reasoningEffort: 'off',
    baseUrl: mock.baseUrl, apiKey: 'benchmark-local-key', cliPath: path.join(platformRoot, `missing-${id}.cmd`), cliArgs: ''
  }]));
  const platform = await startPcIdePlatform({
    dataDir: path.join(platformRoot, 'data'), catalogDir,
    configOverrides: {
      host: '127.0.0.1', port: 0, loopbackHttpPort: 0, workspaceRoot: WORK_ROOT,
      executionPolicy: 'auto', workspaceMode: 'open', taskConcurrency: 1,
      llm: { demoMode: false, baseUrl: mock.baseUrl, model: 'bench-router', apiKey: 'benchmark-local-key' },
      agentModels, relay: { enabled: false }
    }
  });
  const results = [];
  try {
    for (const spec of PROJECTS) {
      const workspace = path.join(WORK_ROOT, spec.id.toLowerCase());
      const created = platform.branchDispatcher.createSession({
        title: `${spec.id} 本地基线`, goal: `[BENCHMARK_ID=${spec.id}] ${spec.title}：完成中型产品垂直切片、测试和验收`,
        initialPluginId: 'codex', workspacePath: workspace, createWorkspaceIfMissing: true
      });
      const startedAt = Date.now();
      const dispatched = await platform.branchDispatcher.dispatchTask(created.id, {
        prompt: `[BENCHMARK_ID=${spec.id}] 请按冻结需求完成 ${spec.title}，必须创建可运行产物、测试和 README，并交给独立验收 Agent。`,
        orchestration: { enabled: true, masterPluginId: 'codex', workerPluginIds: ['dsh'], reviewerPluginId: 'zcode', concurrency: 1 }
      });
      const task = await waitForTask(platform.db, dispatched.task.id);
      const detail = platform.db.getSession(created.id);
      const acceptance = task.status === 'completed' ? runExternalAcceptance(workspace, spec) : { ok: false, skipped: true };
      results.push({
        id: spec.id, sessionId: created.id, taskId: task.id, taskStatus: task.status, resultSummary: task.resultSummary || '',
        latencyMs: Date.now() - startedAt, workspace, acceptance, requests: mock.requests.filter((item) => JSON.stringify(item.body.messages || []).includes(`BENCHMARK_ID=${spec.id}`)).length,
        promptTokens: task.promptTokens || 0, completionTokens: task.completionTokens || 0, costUsd: task.costUsd || 0,
        terminalHierarchy: detail?.sharedContext?.sessionHierarchy || null
      });
    }
  } finally {
    await platform.shutdown();
    await mock.close();
  }
  const report = { runId: RUN_ID, mode: 'local_deterministic_model', antigravity: 'disabled', generatedAt: new Date().toISOString(), results, mockRequests: mock.requests.length };
  fs.writeFileSync(path.join(RUN_DIR, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  assert.equal(results.length, PROJECTS.length);
  assert.ok(results.every((item) => item.taskStatus === 'completed' && item.acceptance.ok), 'all local benchmark projects must complete and pass external acceptance');
}

main().catch((err) => { console.error(err.stack || err); process.exitCode = 1; });
