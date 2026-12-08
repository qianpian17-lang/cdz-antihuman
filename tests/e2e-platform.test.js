import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../pc-ide/node_modules/ws/wrapper.mjs';
import { startPcIdePlatform } from '../pc-ide/src/index.js';
import { startRelayServer } from '../relay-server/src/index.js';
import { ACTIONS, ENVELOPE_TYPES, EVENTS, createRequest } from '../shared-protocol/protocol.js';

function createWsClient(url, { token, rejectUnauthorized = false, certFingerprint = null, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { rejectUnauthorized });
    let reqCounter = 0;
    const pending = new Map();
    const rawWaiters = [];
    const events = [];
    let authDone = false;

    const timer = setTimeout(() => {
      if (!authDone) {
        ws.close();
        reject(new Error(`WS connect/auth timeout: ${url}`));
      }
    }, timeoutMs);

    ws.on('open', () => {
      if (certFingerprint) {
        const sock = ws._socket;
        const peerCert = sock?.getPeerCertificate?.();
        if (!peerCert?.fingerprint256) {
          clearTimeout(timer);
          ws.close();
          reject(new Error('Missing peer TLS certificate fingerprint'));
          return;
        }
        if (peerCert.fingerprint256.toUpperCase() !== certFingerprint.toUpperCase()) {
          clearTimeout(timer);
          ws.close();
          reject(new Error(`Fingerprint mismatch: ${peerCert.fingerprint256}`));
          return;
        }
      }
      ws.send(JSON.stringify({ type: ENVELOPE_TYPES.AUTH, token, clientKind: 'e2e-test' }));
    });

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === ENVELOPE_TYPES.AUTH_OK) {
        authDone = true;
        clearTimeout(timer);
        resolve({
          ws,
          authInfo: msg,
          events,
          rpc(action, payload = {}) {
            return new Promise((resRpc, rejRpc) => {
              const id = `t-${++reqCounter}`;
              const t = setTimeout(() => {
                pending.delete(id);
                rejRpc(new Error(`RPC timeout: ${action}`));
              }, 15_000);
              pending.set(id, {
                resolve: (d) => {
                  clearTimeout(t);
                  resRpc(d);
                },
                reject: (e) => {
                  clearTimeout(t);
                  rejRpc(e);
                }
              });
              ws.send(JSON.stringify(createRequest(id, action, payload)));
            });
          },
          rawRequest(envelope) {
            return new Promise((resolveRaw, rejectRaw) => {
              const onResponse = (response) => {
                clearTimeout(timerRaw);
                resolveRaw(response);
              };
              const timerRaw = setTimeout(() => {
                const index = rawWaiters.indexOf(onResponse);
                if (index >= 0) rawWaiters.splice(index, 1);
                rejectRaw(new Error(`Raw RPC timeout: ${envelope.action || '(missing action)'}`));
              }, 5000);
              rawWaiters.push(onResponse);
              ws.send(JSON.stringify(envelope));
            });
          },
          waitForEvent(predicate, waitMs = 12_000) {
            const existing = events.find(predicate);
            if (existing) return Promise.resolve(existing);
            return new Promise((resEv, rejEv) => {
              const iv = setInterval(() => {
                const found = events.find(predicate);
                if (found) {
                  clearInterval(iv);
                  clearTimeout(to);
                  resEv(found);
                }
              }, 30);
              const to = setTimeout(() => {
                clearInterval(iv);
                rejEv(new Error('Timed out waiting for WS event'));
              }, waitMs);
            });
          },
          close() {
            return new Promise((resC) => {
              if (ws.readyState === 3) return resC();
              ws.once('close', resC);
              ws.close();
            });
          }
        });
      } else if (msg.type === ENVELOPE_TYPES.AUTH_ERR) {
        clearTimeout(timer);
        ws.close();
        reject(new Error(`AUTH_ERR:${msg.code}:${msg.message}`));
      } else if (msg.type === ENVELOPE_TYPES.RES && msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.error?.message || 'RPC_ERROR'));
      } else if (msg.type === ENVELOPE_TYPES.RES && rawWaiters.length > 0) {
        rawWaiters.shift()(msg);
      } else if (msg.type === ENVELOPE_TYPES.EVENT) {
        events.push(msg);
      }
    });

    ws.on('error', (err) => {
      if (!authDone) {
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'));
const tempDataDir = path.join(tmpRoot, 'data');
const tempWorkspace = path.join(tmpRoot, 'workspace');
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.cpSync(path.join(projectRoot, 'demo-workspace'), tempWorkspace, { recursive: true });

let relaySrv = null;
let platform = null;
let client = null;

try {
  // Start Relay Server on ephemeral port
  relaySrv = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const relaySecret = crypto.randomBytes(8).toString('hex');

  // Start PC IDE Platform on ephemeral ports
  platform = await startPcIdePlatform({
    dataDir: tempDataDir,
    configOverrides: {
      host: '127.0.0.1',
      port: 0,
      loopbackHttpPort: 0,
      workspaceRoot: tempWorkspace,
      relay: {
        enabled: true,
        url: `ws://127.0.0.1:${relaySrv.port}`,
        nodeId: 'local-pc-ide',
        secret: relaySecret
      }
    }
  });

  const pairing = platform.server.getPairingInfo();
  const wssUrl = `wss://127.0.0.1:${platform.ports.httpsPort}/ws`;

  // 1. WSS TLS + Fingerprint + Token Auth Test
  await assert.rejects(
    () => createWsClient(wssUrl, { token: 'wrong-token-xxx', certFingerprint: pairing.certFingerprint }),
    /AUTH_ERR:INVALID_TOKEN/
  );
  client = await createWsClient(wssUrl, {
    token: pairing.accessToken,
    certFingerprint: pairing.certFingerprint
  });
  const hs = await client.rpc(ACTIONS.CONNECTION_HANDSHAKE);
  assert.equal(hs.protocolVersion, '1.0.0');
  console.log('[PASS] 1. WSS TLS + SHA-256 fingerprint + Token rejection/acceptance');

  // RPC envelope validation and unknown action error behavior
  for (const invalidEnvelope of [
    { type: ENVELOPE_TYPES.REQ, action: ACTIONS.CONNECTION_HANDSHAKE, payload: {} },
    { type: ENVELOPE_TYPES.REQ, id: 'x'.repeat(129), action: ACTIONS.CONNECTION_HANDSHAKE, payload: {} },
    { type: ENVELOPE_TYPES.REQ, id: 'bad-action', action: 'x'.repeat(129), payload: {} },
    { type: ENVELOPE_TYPES.REQ, id: 'array-payload', action: ACTIONS.CONNECTION_HANDSHAKE, payload: [] },
    { type: ENVELOPE_TYPES.REQ, id: 'null-payload', action: ACTIONS.CONNECTION_HANDSHAKE, payload: null }
  ]) {
    const response = await client.rawRequest(invalidEnvelope);
    assert.equal(response.type, ENVELOPE_TYPES.RES);
    assert.equal(response.ok, false);
    assert.equal(response.error?.code, 'BAD_REQUEST');
  }
  const unknownAction = await client.rawRequest({
    type: ENVELOPE_TYPES.REQ,
    id: 'unknown-action',
    action: 'not.a.real.action',
    payload: {}
  });
  assert.equal(unknownAction.ok, false);
  assert.equal(unknownAction.error?.code, 'RPC_ERROR');
  assert.match(unknownAction.error?.message || '', /Unknown action/);
  console.log('[PASS] RPC envelope shape/length validation and unknown-action error contract');

  // 2. 8 SQLite Tables & LRU Cache Verification
  const snap0 = await client.rpc(ACTIONS.MONITOR_GET_SNAPSHOT);
  assert.equal(Object.keys(snap0.tableCounts).length, 8);
  assert.ok(snap0.tableCounts.users >= 1 && snap0.tableCounts.nodes >= 1 && snap0.tableCounts.plugins === 4);
  await client.rpc(ACTIONS.PLUGIN_LIST);
  await client.rpc(ACTIONS.PLUGIN_LIST);
  const snap1 = await client.rpc(ACTIONS.MONITOR_GET_SNAPSHOT);
  assert.ok(snap1.cache.hits > 0, 'Expected LRU cache hits');
  console.log('[PASS] 2. 8 SQLite tables populated + Memory LRU cache active');

  // 3. Plugin Lifecycle (catalog, checkVersion, uninstall, install, stop, start)
  const catalog = await client.rpc(ACTIONS.PLUGIN_CATALOG);
  assert.equal(catalog.length, 4);
  const antigravity = catalog.find((plugin) => plugin.id === 'antigravity');
  assert.ok(antigravity, 'Google Antigravity CLI planner must be listed in the plugin catalog');
  assert.deepEqual([...antigravity.capabilities].sort(), ['network.llm', 'task.exec', 'workspace.read'].sort());
  const ver = await client.rpc(ACTIONS.PLUGIN_CHECK_VERSION, { pluginId: 'dsh' });
  assert.equal(ver.hostCompatible, true);
  await client.rpc(ACTIONS.PLUGIN_UNINSTALL, { pluginId: 'zcode' });
  await client.rpc(ACTIONS.PLUGIN_INSTALL, { pluginId: 'zcode' });
  await client.rpc(ACTIONS.PLUGIN_STOP, { pluginId: 'zcode' });
  const zStarted = await client.rpc(ACTIONS.PLUGIN_START, { pluginId: 'zcode' });
  assert.equal(zStarted.status, 'running');
  console.log('[PASS] 3. Plugin install/start/stop/uninstall/SemVer check');

  // 4. CapabilityGuard Permission Isolation & Audit Alert
  await client.rpc(ACTIONS.PLUGIN_UPDATE_PERMISSIONS, {
    pluginId: 'dsh',
    permissions: { 'workspace.write': false }
  });
  await assert.rejects(
    () => client.rpc(ACTIONS.PLUGIN_TEST_ISOLATION, { pluginId: 'dsh', capability: 'workspace.write' }),
    /越权操作被拦截/
  );
  const secAlert = await client.waitForEvent((e) => e.event === EVENTS.ALERT_SECURITY);
  assert.equal(secAlert.payload.pluginId, 'dsh');
  const audits = await client.rpc(ACTIONS.AUDIT_LIST, { severity: 'security', limit: 10 });
  assert.ok(audits.some((a) => a.action === 'permission.denied' && a.pluginId === 'dsh'));
  await client.rpc(ACTIONS.PLUGIN_UPDATE_PERMISSIONS, {
    pluginId: 'dsh',
    permissions: { 'workspace.write': true }
  });
  console.log('[PASS] 4. CapabilityGuard blocked unauthorized write + emitted security alert & audit log');

  // 5. Cross-Agent Seamless Handoff E2E (Codex -> DSH -> ZCode)
  const sess = await client.rpc(ACTIONS.SESSION_CREATE, {
    title: 'E2E 跨 Agent 接力测试',
    goal: '实现快速排序模块并完成单测审查',
    initialPluginId: 'codex'
  });

  const t1 = await client.rpc(ACTIONS.TASK_DISPATCH, {
    sessionId: sess.id,
    prompt: '请拆解快速排序开发步骤并规划里程碑'
  });
  await client.waitForEvent((e) => e.event === EVENTS.TASK_COMPLETED && e.payload.task.id === t1.task.id);

  const switchedToDsh = await client.rpc(ACTIONS.SESSION_SWITCH_AGENT, {
    sessionId: sess.id,
    targetPluginId: 'dsh',
    reason: 'e2e-cost-effective-coding'
  });
  assert.equal(switchedToDsh.pack.fromAgent, 'codex');
  assert.equal(switchedToDsh.pack.toAgent, 'dsh');
  assert.equal(switchedToDsh.pack.goal, '实现快速排序模块并完成单测审查');

  const t2 = await client.rpc(ACTIONS.TASK_DISPATCH, {
    sessionId: sess.id,
    prompt: '请根据接力上下文实现快速排序 quicksort 模块并运行测试'
  });
  const t2Done = await client.waitForEvent(
    (e) => e.event === EVENTS.TASK_COMPLETED && e.payload.task.id === t2.task.id
  );
  assert.ok(
    fs.existsSync(path.join(tempWorkspace, 'src/quicksort.js')),
    'DSH must write src/quicksort.js into workspace'
  );
  assert.ok(t2Done.payload.message.content.includes('codex'), 'DSH must cite inherited Codex handoff');

  await client.rpc(ACTIONS.SESSION_SWITCH_AGENT, {
    sessionId: sess.id,
    targetPluginId: 'zcode',
    reason: 'e2e-review'
  });
  const t3 = await client.rpc(ACTIONS.TASK_DISPATCH, {
    sessionId: sess.id,
    prompt: '请审查刚实现的快速排序代码质量'
  });
  const t3Done = await client.waitForEvent(
    (e) => e.event === EVENTS.TASK_COMPLETED && e.payload.task.id === t3.task.id
  );
  assert.ok(
    t3Done.payload.message.content.includes('src/quicksort.js'),
    'ZCode must read and inspect src/quicksort.js created by DSH'
  );

  const detail = await client.rpc(ACTIONS.SESSION_GET, { sessionId: sess.id });
  assert.ok(detail.messages.some((m) => m.role === 'handoff'));
  assert.ok(detail.session.sharedContext.handoffLogs.length >= 2);
  console.log('[PASS] 5. Cross-Agent Codex -> DSH -> ZCode seamless context handoff & file execution');

  // 6. Disconnect / Reconnect syncSince Zero-Message-Loss Test
  const seqBeforeDisconnect = t3Done.seq;
  await client.close();
  // Trigger an event while mobile client is offline
  await platform.branchDispatcher.switchAgent(sess.id, 'dsh', 'offline-catchup-test');
  client = await createWsClient(wssUrl, {
    token: pairing.accessToken,
    certFingerprint: pairing.certFingerprint
  });
  const syncRes = await client.rpc(ACTIONS.CONNECTION_SYNC_SINCE, { lastSeq: seqBeforeDisconnect });
  assert.ok(
    syncRes.events.some((e) => e.event === EVENTS.SESSION_AGENT_SWITCHED),
    'syncSince must recover missed agentSwitched event after reconnect'
  );
  console.log('[PASS] 6. Reconnect connection.syncSince zero-event-loss recovery');

  // 7. Desktop Capture & Monitor Probe
  const frame = await client.rpc(ACTIONS.DESKTOP_CAPTURE_ONCE);
  assert.ok(frame.base64 && frame.width > 0 && frame.height > 0, 'Desktop capture should return valid JPEG frame');
  const probe = await client.rpc(ACTIONS.MONITOR_PROBE_RELAY);
  assert.equal(probe.ok, true);
  console.log(`[PASS] 7. Desktop capture (${frame.width}x${frame.height}) & monitor probe`);

  // 8. Optional Relay Server Tunneling E2E
  const relayClientUrl = `ws://127.0.0.1:${relaySrv.port}/?role=client&nodeId=local-pc-ide&secret=${relaySecret}&clientId=e2e-relay-mobile`;
  const relayMobile = await createWsClient(relayClientUrl, { token: pairing.accessToken });
  const relayedSessions = await relayMobile.rpc(ACTIONS.SESSION_LIST);
  assert.ok(Array.isArray(relayedSessions) && relayedSessions.length >= 1);
  await relayMobile.close();
  console.log('[PASS] 8. Optional relay-server host <-> mobile tunneling E2E');

  console.log('\nALL 8 E2E TEST SUITES PASSED!');
} finally {
  await client?.close().catch(() => {});
  await platform?.shutdown().catch(() => {});
  await relaySrv?.close().catch(() => {});
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
