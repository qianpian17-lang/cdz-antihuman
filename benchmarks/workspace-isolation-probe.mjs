import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPcIdePlatform } from '../pc-ide/src/index.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_DIR = path.join(PROJECT_ROOT, 'benchmark-runs', `workspace-isolation-${Date.now()}`);
const WORK_ROOT = path.join(RUN_DIR, 'workspaces');

function copyCatalog(root) {
  const dir = path.join(root, 'catalog');
  fs.mkdirSync(dir, { recursive: true });
  const items = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'plugins', 'catalog.json'), 'utf8'))
    .filter((item) => ['codex', 'dsh', 'zcode'].includes(item.id));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(items, null, 2));
  for (const item of items) fs.cpSync(path.join(PROJECT_ROOT, 'plugins', item.sourceDir), path.join(dir, item.sourceDir), { recursive: true });
  return dir;
}

async function startMock() {
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const text = JSON.stringify(body.messages || []);
    const marker = text.match(/ISO_MARKER=([AB])/i)?.[1]?.toUpperCase() || 'A';
    const hasToolResult = (body.messages || []).some((message) => message.role === 'tool');
    const message = hasToolResult
      ? { role: 'assistant', content: `marker ${marker} complete`, tool_calls: [] }
      : { role: 'assistant', content: null, tool_calls: [{ id: `iso-${++seq}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'marker.txt', content: marker }) } }] };
    const response = { id: `iso-res-${seq}`, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: message.tool_calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function waitTask(db, id) {
  for (let i = 0; i < 300; i += 1) {
    const task = db.getTask(id);
    if (task && ['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeout waiting for ${id}`);
}

async function main() {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-isolation-platform-'));
  const mock = await startMock();
  const catalogDir = copyCatalog(root);
  const agentModels = {};
  for (const id of ['codex', 'dsh', 'zcode']) {
    agentModels[id] = { model: `iso-${id}`, discoveredModels: [`iso-${id}`], apiProtocol: 'openai_chat', reasoningEffort: 'off', baseUrl: mock.url, apiKey: 'local', cliPath: path.join(root, `missing-${id}.cmd`) };
  }
  const platform = await startPcIdePlatform({
    dataDir: path.join(root, 'data'), catalogDir,
    configOverrides: { host: '127.0.0.1', port: 0, loopbackHttpPort: 0, workspaceRoot: WORK_ROOT, taskConcurrency: 2, executionPolicy: 'auto', workspaceMode: 'open', llm: { demoMode: false }, agentModels, relay: { enabled: false } }
  });
  try {
    const aRoot = path.join(WORK_ROOT, 'a');
    const bRoot = path.join(WORK_ROOT, 'b');
    const a = platform.branchDispatcher.createSession({ title: 'Isolation A', goal: 'ISO_MARKER=A', initialPluginId: 'dsh', workspacePath: aRoot, createWorkspaceIfMissing: true });
    const b = platform.branchDispatcher.createSession({ title: 'Isolation B', goal: 'ISO_MARKER=B', initialPluginId: 'dsh', workspacePath: bRoot, createWorkspaceIfMissing: true });
    const [da, db] = await Promise.all([
      platform.branchDispatcher.dispatchTask(a.id, { pluginId: 'dsh', prompt: 'ISO_MARKER=A 请写入 marker.txt' }),
      platform.branchDispatcher.dispatchTask(b.id, { pluginId: 'dsh', prompt: 'ISO_MARKER=B 请写入 marker.txt' })
    ]);
    const [ta, tb] = await Promise.all([waitTask(platform.db, da.task.id), waitTask(platform.db, db.task.id)]);
    const files = { a: fs.existsSync(path.join(aRoot, 'marker.txt')) ? fs.readFileSync(path.join(aRoot, 'marker.txt'), 'utf8') : null, b: fs.existsSync(path.join(bRoot, 'marker.txt')) ? fs.readFileSync(path.join(bRoot, 'marker.txt'), 'utf8') : null };
    const leak = files.a !== 'A' || files.b !== 'B';
    const report = { runId: path.basename(RUN_DIR), mode: 'baseline_workspace_isolation_probe', taskA: ta.status, taskB: tb.status, files, leak, workspaceRoots: { a: aRoot, b: bRoot } };
    fs.writeFileSync(path.join(RUN_DIR, 'result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await platform.shutdown();
    await mock.close();
  }
}

main().catch((err) => { console.error(err.stack || err); process.exitCode = 1; });
