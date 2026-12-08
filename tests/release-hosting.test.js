import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRelayServer } from '../relay-server/src/index.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-test-'));

try {
  const srv = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    telemetryDataDir: tmpDir,
    adminToken: 'release-admin-secret'
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // 1. Unauthenticated upload/list must fail with 401
    const unauthPut = await fetch(`${baseUrl}/api/releases/latest.yml`, {
      method: 'PUT',
      body: 'version: 1.0.1\n'
    });
    assert.equal(unauthPut.status, 401);

    const unauthList = await fetch(`${baseUrl}/api/releases`);
    assert.equal(unauthList.status, 401);

    // 2. Reject unsafe filenames / unsupported extensions
    const badExt = await fetch(`${baseUrl}/api/releases/evil.bat`, {
      method: 'PUT',
      headers: { 'X-Admin-Token': 'release-admin-secret' },
      body: '@echo hi'
    });
    assert.equal(badExt.status, 400);

    // 3. Upload a mock installer binary + latest.yml
    const samplePayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const upBin = await fetch(`${baseUrl}/api/releases/DSH-IDE-Setup-1.0.1.exe`, {
      method: 'PUT',
      headers: { 'X-Admin-Token': 'release-admin-secret' },
      body: samplePayload
    });
    assert.equal(upBin.status, 201);
    const upBinJson = await upBin.json();
    assert.equal(upBinJson.ok, true);
    assert.equal(upBinJson.size, samplePayload.length);
    assert.ok(upBinJson.sha512);

    const upYml = await fetch(`${baseUrl}/api/releases/latest.yml`, {
      method: 'PUT',
      headers: { 'X-Admin-Token': 'release-admin-secret' },
      body: 'version: 1.0.1\npath: DSH-IDE-Setup-1.0.1.exe\n'
    });
    assert.equal(upYml.status, 201);

    // 4. Admin list includes both files
    const listRes = await fetch(`${baseUrl}/api/releases`, {
      headers: { Authorization: 'Bearer release-admin-secret' }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(listJson.files.some((f) => f.name === 'DSH-IDE-Setup-1.0.1.exe'));
    assert.ok(listJson.files.some((f) => f.name === 'latest.yml'));

    // 5. Public GET latest.yml returns YAML with no-cache & Accept-Ranges
    const ymlRes = await fetch(`${baseUrl}/releases/latest.yml`);
    assert.equal(ymlRes.status, 200);
    assert.equal(ymlRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(ymlRes.headers.get('cache-control'), 'no-cache');
    assert.ok((await ymlRes.text()).includes('version: 1.0.1'));

    // 6. HTTP Range request for blockmap differential updates (206 Partial Content)
    const rangeRes = await fetch(`${baseUrl}/releases/DSH-IDE-Setup-1.0.1.exe`, {
      headers: { Range: 'bytes=10-19' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-19/${samplePayload.length}`);
    assert.equal(await rangeRes.text(), 'ABCDEFGHIJ');

    // 7. Invalid Range returns 416
    const badRangeRes = await fetch(`${baseUrl}/releases/DSH-IDE-Setup-1.0.1.exe`, {
      headers: { Range: 'bytes=999-1000' }
    });
    assert.equal(badRangeRes.status, 416);

    // 8. Path traversal returns 404
    const travRes = await fetch(`${baseUrl}/releases/..%2Fadmin-token.txt`);
    assert.equal(travRes.status, 404);

    console.log('[PASS] release-hosting.test.js: admin upload auth, YAML serving, HTTP 206 Range, 416 & traversal block');
  } finally {
    await srv.close();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
