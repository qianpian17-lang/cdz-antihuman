import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelayServer } from '../relay-server/src/index.js';

const require = createRequire(import.meta.url);
const {
  normalizeServerUrl,
  requestJson,
  sortReleaseArtifactsForUpload,
  uploadReleaseFile,
  scanDistArtifacts
} = require('../admin-console/src/api-client.cjs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-admin-console-test-'));

try {
  assert.equal(normalizeServerUrl('https://agent.qianxiang.site/'), 'https://agent.qianxiang.site');
  assert.throws(() => normalizeServerUrl('ftp://bad.example.com'));

  const sorted = sortReleaseArtifactsForUpload([
    'C:\\dist\\latest.yml',
    'C:\\dist\\DSH-IDE-Setup-1.0.1.exe.blockmap',
    'C:\\dist\\DSH-IDE-Setup-1.0.1.exe'
  ]);
  assert.equal(path.basename(sorted[sorted.length - 1]), 'latest.yml', 'Manifests must upload AFTER binary artifacts');

  const srv = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    telemetryDataDir: tmpDir,
    adminToken: 'console-admin-secret'
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // Seed a telemetry report
    const ingestRes = await requestJson(baseUrl, '/api/telemetry/report', {
      method: 'POST',
      body: {
        type: 'feedback',
        category: 'ui',
        description: 'Console test report',
        env: { appVersion: '1.0.0', platform: 'win32' },
        events: [{ id: 'e1', ts: Date.now(), source: 'frontend', level: 'error', code: 'UI_ERR', message: 'boom' }]
      }
    });
    assert.equal(ingestRes.ok, true);

    const listRes = await requestJson(baseUrl, '/api/telemetry/reports?status=open', {
      token: 'console-admin-secret'
    });
    assert.equal(listRes.items.length, 1);
    const reportId = listRes.items[0].id;

    const patchRes = await requestJson(baseUrl, `/api/telemetry/reports/${encodeURIComponent(reportId)}`, {
      method: 'PATCH',
      token: 'console-admin-secret',
      body: { status: 'resolved' }
    });
    assert.equal(patchRes.report.status, 'resolved');

    const delRes = await requestJson(baseUrl, `/api/telemetry/reports/${encodeURIComponent(reportId)}`, {
      method: 'DELETE',
      token: 'console-admin-secret'
    });
    assert.equal(delRes.ok, true);

    // Test streaming release upload + progress callback + listing
    const mockExe = path.join(tmpDir, 'DSH-IDE-Setup-1.0.9.exe');
    const mockYml = path.join(tmpDir, 'latest.yml');
    const payloadBuf = Buffer.alloc(300 * 1024, 'A');
    fs.writeFileSync(mockExe, payloadBuf);
    fs.writeFileSync(mockYml, 'version: 1.0.9\npath: DSH-IDE-Setup-1.0.9.exe\n', 'utf8');

    const progressEvents = [];
    const upRes = await uploadReleaseFile(baseUrl, 'console-admin-secret', mockExe, {
      onProgress: (p) => progressEvents.push(p)
    });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.size, payloadBuf.length);
    assert.ok(progressEvents.length >= 2, 'Should emit streaming upload progress events');
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

    await uploadReleaseFile(baseUrl, 'console-admin-secret', mockYml);

    const remoteList = await requestJson(baseUrl, '/api/releases', { token: 'console-admin-secret' });
    assert.ok(remoteList.files.some((f) => f.name === 'DSH-IDE-Setup-1.0.9.exe'));
    assert.ok(remoteList.files.some((f) => f.name === 'latest.yml'));

    // Test local dist scanner against actual repo root
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const scan = scanDistArtifacts(repoRoot);
    assert.ok(scan.currentVersion, 'Should read desktop-electron package.json version');
    assert.ok(Array.isArray(scan.artifacts));

    console.log('[PASS] admin-console-client.test.js: bug CRUD, streaming release upload progress, manifest ordering & dist scanner');
  } finally {
    await srv.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
