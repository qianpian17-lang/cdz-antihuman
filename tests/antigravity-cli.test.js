import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runAgentCli } from '../pc-ide/src/core/agent-cli-runner.js';
import { createPlugin } from '../plugins/antigravity-plugin/index.js';

const cliConfig = {
  command: 'agy',
  argsTemplate: '--input-format stream-json --output-format stream-json --mode=plan --print-timeout 10m',
  promptMode: 'stdin',
  stdinFormat: 'antigravity-stream-json',
  credentialIsolation: 'google-cli',
  strictExitCode: true
};

function createMockSpawn({ events = [], exitCode = 0, stderr = '', waitForAbort = false } = {}) {
  const captured = {};
  const spawnImpl = (file, args, options) => {
    const child = new EventEmitter();
    child.stdin = {
      end(payload) {
        captured.stdin = payload;
      }
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      setImmediate(() => child.emit('close', 1));
      return true;
    };
    captured.file = file;
    captured.args = args;
    captured.options = options;
    captured.child = child;

    if (!waitForAbort) {
      setImmediate(() => {
        if (stderr) child.stderr.write(stderr);
        for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
        child.stdout.end();
        setImmediate(() => child.emit('close', exitCode));
      });
    }
    return child;
  };
  return { spawnImpl, captured };
}

function successEvents(response = 'Read-only implementation plan') {
  return [
    { event: 'init', init: { permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: response } },
    {
      event: 'result',
      result: { status: 'SUCCESS', response, usage: { input_tokens: 12, output_tokens: 5 } }
    }
  ];
}

test('Antigravity catalog entry is plan-only and has no write or shell capability', async () => {
  const catalog = JSON.parse(await readFile(new URL('../plugins/catalog.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(await readFile(new URL('../plugins/antigravity-plugin/manifest.json', import.meta.url), 'utf8'));
  const item = catalog.find((entry) => entry.id === 'antigravity');

  assert.ok(item);
  assert.deepEqual([...item.capabilities].sort(), ['network.llm', 'task.exec', 'workspace.read'].sort());
  assert.deepEqual([...item.capabilities].sort(), [...manifest.capabilities].sort());
  assert.match(item.cliConfig.argsTemplate, /--mode=plan/);
  assert.doesNotMatch(item.cliConfig.argsTemplate, /dangerously-skip|always-proceed|--yolo/i);
});

test('Antigravity runner uses plan mode, JSON stdin, and strips inherited credentials', async () => {
  const envKeys = ['OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'OPENAI_BASE_URL', 'NODE_OPTIONS'];
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    OPENAI_API_KEY: 'openai-test-secret',
    GOOGLE_API_KEY: 'google-test-secret',
    GEMINI_API_KEY: 'gemini-test-secret',
    GOOGLE_APPLICATION_CREDENTIALS: 'C:\\private\\google-credentials.json',
    OPENAI_BASE_URL: 'https://proxy.example.invalid',
    NODE_OPTIONS: '--require=unexpected-hook'
  });

  const { spawnImpl, captured } = createMockSpawn({ events: successEvents() });
  try {
    const result = await runAgentCli({
      pluginId: 'antigravity',
      command: 'agy',
      cliConfig,
      workspaceDir: 'C:\\work\\example',
      prompt: 'Design a safe adapter',
      apiKey: 'must-not-be-forwarded',
      baseUrl: 'https://provider.example.invalid',
      model: 'third-party-model',
      sandboxMode: 'read-only',
      spawnImpl
    });

    assert.equal(result.content, 'Read-only implementation plan');
    assert.equal(result.exitCode, 0);
    assert.equal(result.usage.promptTokens, 12);
    assert.equal(result.usage.completionTokens, 5);
    assert.ok(captured.args.includes('--mode=plan'));
    assert.ok(captured.args.includes('--input-format'));
    assert.equal(JSON.parse(captured.stdin).message.content, 'Design a safe adapter');
    const childPath = Object.entries(captured.options.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
    assert.equal(childPath, process.env.PATH);
    for (const key of envKeys) assert.equal(captured.options.env[key], undefined, `${key} must not reach agy`);
    assert.equal(captured.options.env.DSH_API_KEY, undefined);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Antigravity runner rejects non-success result even when it contains partial text', async () => {
  const { spawnImpl } = createMockSpawn({
    events: [
      { event: 'init', init: { permission_mode: 'request-review' } },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'partial' } },
      { event: 'result', result: { status: 'ERROR', response: 'partial', error: 'plan failed' } }
    ]
  });

  await assert.rejects(
    runAgentCli({ pluginId: 'antigravity', command: 'agy', cliConfig, prompt: 'Plan', spawnImpl }),
    /plan failed/
  );
});

test('Antigravity runner refuses an always-proceed permission mode', async () => {
  const { spawnImpl } = createMockSpawn({
    events: [{ event: 'init', init: { permission_mode: 'always-proceed' } }],
    waitForAbort: false
  });

  await assert.rejects(
    runAgentCli({ pluginId: 'antigravity', command: 'agy', cliConfig, prompt: 'Plan', spawnImpl }),
    /自动批准工具的权限模式/
  );
});

test('Antigravity runner stops when the plan stage requests a command or write tool', async () => {
  const { spawnImpl } = createMockSpawn({
    events: [
      { event: 'init', init: { permission_mode: 'request-review' } },
      {
        event: 'step_update',
        step_update: { step_type: 'tool', tool_name: 'run_command', state: 'ACTIVE' }
      }
    ]
  });

  await assert.rejects(
    runAgentCli({ pluginId: 'antigravity', command: 'agy', cliConfig, prompt: 'Plan', spawnImpl }),
    /请求了非只读工具/
  );
});

test('Antigravity cancellation terminates the CLI and rejects the plan', async () => {
  const { spawnImpl } = createMockSpawn({ waitForAbort: true });
  const controller = new AbortController();
  const running = runAgentCli({
    pluginId: 'antigravity',
    command: 'agy',
    cliConfig,
    prompt: 'Plan',
    signal: controller.signal,
    spawnImpl
  });

  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
});

test('Antigravity plugin refuses execution-worker role and does not forward API credentials', async () => {
  const calls = [];
  const ctx = {
    agentCli: {
      detect: async () => ({ available: true, command: 'agy', resolvedPath: 'agy', version: 'test' }),
      run: async (options) => {
        calls.push(options);
        return { content: 'Plan output', usage: { promptTokens: 1, completionTokens: 2 } };
      }
    },
    workspace: { getRootDir: () => 'C:\\work\\example' }
  };
  const plugin = createPlugin(ctx);
  await plugin.connect();
  assert.equal(await plugin.isAvailable(), true);

  await assert.rejects(plugin.runTask({ stageRole: 'worker_exec', prompt: 'Do work' }), /不能作为编码执行/);
  assert.equal(calls.length, 0);

  const result = await plugin.runTask({ stageRole: 'master_plan', sessionId: 's1', prompt: 'Plan safely' });
  assert.equal(result.content, 'Plan output');
  assert.deepEqual(result.touchedFiles, []);
  assert.equal(calls[0].apiKey, '');
  assert.equal(calls[0].baseUrl, '');
  assert.equal(calls[0].cliArgs, '');
  assert.equal(calls[0].sandboxMode, 'read-only');
});
