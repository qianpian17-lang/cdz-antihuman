import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigManager } from '../pc-ide/src/config.js';
import {
  DIAGNOSTIC_WINDOW_MS,
  TelemetryService,
  sanitizeTelemetryStack,
  sanitizeTelemetryText
} from '../pc-ide/src/core/telemetry-service.js';
import { startRelayServer } from '../relay-server/src/index.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-telemetry-test-'));

try {
  // 1. Strict PII & secret redaction checks
  const ctx = {
    workspaceRoot: 'D:\\SecretProject\\my-secret-repo',
    appRoot: 'H:\\Program\\DSH-IDE',
    homeDir: 'C:\\Users\\alice_dev',
    hostname: 'ALICE-WORKSTATION',
    username: 'alice_dev'
  };

  const dirtyMsg =
    'Failed connecting https://alice:SuperSecretPass@api.example.com/v1?api_key=abc123xyz ' +
    'with sk-proj-9876543210abcdef Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig ' +
    'from C:\\Users\\alice_dev\\Documents\\key.txt in D:\\SecretProject\\my-secret-repo\\src\\app.js ' +
    'host=ALICE-WORKSTATION ip=192.168.1.42 email=alice.dev@company.com';
  const cleanedMsg = sanitizeTelemetryText(dirtyMsg, ctx);

  for (const forbidden of [
    'SuperSecretPass',
    'abc123xyz',
    'sk-proj-9876543210abcdef',
    'eyJhbGciOiJIUzI1NiJ9',
    'alice_dev',
    'my-secret-repo',
    'ALICE-WORKSTATION',
    '192.168.1.42',
    'alice.dev@company.com'
  ]) {
    assert.ok(!cleanedMsg.includes(forbidden), `Sanitized message must NOT leak "${forbidden}", got: ${cleanedMsg}`);
  }
  assert.ok(cleanedMsg.includes('<HOME>'), 'User home path should be replaced by <HOME>');
  assert.ok(cleanedMsg.includes('<WORKSPACE>'), 'Workspace path should be replaced by <WORKSPACE>');
  assert.ok(cleanedMsg.includes('<LAN_IP>'), 'LAN IP should be replaced by <LAN_IP>');
  assert.ok(cleanedMsg.includes('<EMAIL>'), 'Email should be replaced by <EMAIL>');

  const cleanedStack = sanitizeTelemetryStack(
    'Error: boom\n    at run (D:\\SecretProject\\my-secret-repo\\src\\index.js:12:4)\n    at H:\\Program\\DSH-IDE\\core.js:9:1',
    ctx
  );
  assert.ok(cleanedStack.includes('<WORKSPACE>'), 'Stack must mask workspace path');
  assert.ok(cleanedStack.includes('<APP>'), 'Stack must mask app root path');

  // 2. Start relay-server with telemetry enabled in temp dir
  const relayDataDir = path.join(tmpDir, 'relay-data');
  const srv = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    telemetryDataDir: relayDataDir,
    adminToken: 'unit-test-admin-token'
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 3. Config defaults + TelemetryService auto-reporting & deduplication
    const pcDataDir = path.join(tmpDir, 'pc-data');
    const cfgMgr = new ConfigManager(pcDataDir, {
      workspaceRoot: ctx.workspaceRoot,
      telemetry: { endpoint: baseUrl, autoReportErrors: true }
    });
    assert.equal(cfgMgr.getTelemetryConfig().autoReportErrors, true);
    assert.equal(cfgMgr.getTelemetryConfig().endpoint, baseUrl);

    const svc = new TelemetryService({
      configManager: cfgMgr,
      workspaceRoot: ctx.workspaceRoot,
      appRoot: ctx.appRoot,
      dataDir: pcDataDir
    });

    // Stale >5min event must be dropped
    const staleRes = svc.recordEvent({
      source: 'frontend',
      level: 'error',
      code: 'OLD_ERR',
      message: 'Should be ignored because older than 5 minutes',
      ts: Date.now() - DIAGNOSTIC_WINDOW_MS - 15_000
    });
    assert.equal(staleRes, null, 'Events older than 5 minutes must not be kept');

    // Benign cancellation error must NOT trigger auto-report
    svc.recordEvent({
      source: 'task',
      level: 'error',
      code: 'TASK_CANCELLED',
      message: 'User cancelled task'
    });

    // Real runtime error triggers auto-report once (second identical one is deduped for 5 min)
    svc.recordEvent({
      source: 'rpc',
      level: 'error',
      code: 'E_RPC_BOOM',
      module: 'task.dispatch',
      message: 'Unexpected crash in C:\\Users\\alice_dev\\app.js with token=secret123',
      meta: { action: 'task.dispatch', prompt: 'SECRET USER PROMPT SHOULD BE STRIPPED', exitCode: 1 }
    });
    svc.recordEvent({
      source: 'rpc',
      level: 'error',
      code: 'E_RPC_BOOM',
      module: 'task.dispatch',
      message: 'Unexpected crash in C:\\Users\\alice_dev\\app.js with token=secret123'
    });

    // Wait briefly for fire-and-forget auto-report POST to finish
    await new Promise((r) => setTimeout(r, 150));

    // Check admin auth enforcement (401 without token)
    const unauthRes = await fetch(`${baseUrl}/api/telemetry/reports`);
    assert.equal(unauthRes.status, 401);

    // Fetch with Bearer token
    const listRes = await fetch(`${baseUrl}/api/telemetry/reports?status=all`, {
      headers: { Authorization: 'Bearer unit-test-admin-token' }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.items.length, 1, 'Duplicate auto_error within 5 min must be deduped');
    const autoItem = listJson.items[0];
    assert.equal(autoItem.type, 'auto_error');
    const autoText = JSON.stringify(autoItem);
    assert.ok(!autoText.includes('SECRET USER PROMPT'), 'Forbidden meta keys must be stripped');
    assert.ok(!autoText.includes('alice_dev'), 'Home username must be stripped');
    assert.ok(!autoText.includes('secret123'), 'Query token must be redacted');

    // Submit a manual feedback with frontend events
    const feedbackRes = await svc.submitFeedback({
      category: 'ui',
      description: 'Clicking button in D:\\SecretProject\\my-secret-repo froze',
      clientEvents: [
        {
          id: 'fe-1',
          ts: Date.now() - 2000,
          source: 'frontend',
          level: 'error',
          code: 'UI_GLITCH',
          module: 'ide-app.js',
          message: 'Cannot read property foo of undefined'
        },
        {
          id: 'fe-stale',
          ts: Date.now() - DIAGNOSTIC_WINDOW_MS - 5000,
          source: 'frontend',
          level: 'error',
          code: 'STALE_FE',
          message: 'Old frontend event should be pruned'
        }
      ],
      clientEnv: { userAgentShort: 'Chrome/135.0.0.0' }
    });
    assert.equal(feedbackRes.ok, true);
    assert.equal(feedbackRes.delivered, true);
    assert.ok(feedbackRes.reportId);

    // Verify manual feedback stored & stale frontend event excluded
    const listAfterFeedback = await (
      await fetch(`${baseUrl}/api/telemetry/reports?type=feedback&status=all`, {
        headers: { 'X-Admin-Token': 'unit-test-admin-token' }
      })
    ).json();
    assert.equal(listAfterFeedback.items.length, 1);
    const fb = listAfterFeedback.items[0];
    assert.ok(fb.description.includes('<WORKSPACE>'));
    assert.ok(!fb.events.some((e) => e.code === 'STALE_FE'), 'Stale frontend events >5m must be pruned');
    assert.ok(fb.events.some((e) => e.code === 'UI_GLITCH'), 'Recent frontend event must be kept');

    // Verify duplicate auto_error aggregation on server side
    const dupIngest1 = await (
      await fetch(`${baseUrl}/api/telemetry/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'auto_error',
          category: 'crash',
          fingerprint: 'agg-fp-test',
          env: { appVersion: '1.0.0' },
          events: [{ id: 'a1', ts: Date.now(), source: 'backend', level: 'error', code: 'AGG', message: 'boom' }]
        })
      })
    ).json();
    const dupIngest2 = await (
      await fetch(`${baseUrl}/api/telemetry/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'auto_error',
          category: 'crash',
          fingerprint: 'agg-fp-test',
          env: { appVersion: '1.0.0' },
          events: [{ id: 'a2', ts: Date.now(), source: 'backend', level: 'error', code: 'AGG', message: 'boom' }]
        })
      })
    ).json();
    assert.equal(dupIngest1.reportId, dupIngest2.reportId);
    assert.equal(dupIngest2.aggregated, true);

    // Update status -> resolved, then delete
    const patchRes = await fetch(`${baseUrl}/api/telemetry/reports/${encodeURIComponent(fb.id)}`, {
      method: 'PATCH',
      headers: {
        'X-Admin-Token': 'unit-test-admin-token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'resolved' })
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.report.status, 'resolved');

    const delRes = await fetch(`${baseUrl}/api/telemetry/reports/${encodeURIComponent(fb.id)}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': 'unit-test-admin-token' }
    });
    assert.equal(delRes.status, 200);

    // Admin HTML page loads cleanly
    const adminHtmlRes = await fetch(`${baseUrl}/admin`);
    assert.equal(adminHtmlRes.status, 200);
    const adminHtml = await adminHtmlRes.text();
    assert.ok(adminHtml.includes('DSH 内测问题与报错看板'));

    // Opt-out toggle disables auto-reporting
    svc.updateSettings({ autoReportErrors: false });
    assert.equal(svc.getPublicConfig().autoReportErrors, false);
    const beforeOptOut = (
      await (
        await fetch(`${baseUrl}/api/telemetry/reports?status=all`, {
          headers: { 'X-Admin-Token': 'unit-test-admin-token' }
        })
      ).json()
    ).items.length;
    svc.recordEvent({
      source: 'backend',
      level: 'error',
      code: 'OPT_OUT_TEST',
      module: 'test',
      message: 'Should stay local only'
    });
    await new Promise((r) => setTimeout(r, 120));
    const afterOptOut = (
      await (
        await fetch(`${baseUrl}/api/telemetry/reports?status=all`, {
          headers: { 'X-Admin-Token': 'unit-test-admin-token' }
        })
      ).json()
    ).items.length;
    assert.equal(afterOptOut, beforeOptOut, 'Opted-out autoReportErrors must not post automatic error reports');

    console.log('[PASS] telemetry-feedback.test.js: PII redaction, 5-min window, dedupe, aggregation, admin auth & opt-out');
  } finally {
    await srv.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
