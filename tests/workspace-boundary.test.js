import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceService } from '../pc-ide/src/core/workspace-service.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-boundary-'));
const workspaceRoot = path.join(tempRoot, 'workspace');
const outsideRoot = path.join(tempRoot, 'outside');
fs.mkdirSync(workspaceRoot, { recursive: true });
fs.mkdirSync(outsideRoot, { recursive: true });
fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'outside workspace');

try {
  const workspace = new WorkspaceService(workspaceRoot);
  for (const traversalPath of ['../outside/secret.txt', '..\\outside\\secret.txt']) {
    assert.throws(() => workspace.readFile(traversalPath), /Path escape blocked|Relative path is required/);
    assert.throws(() => workspace.writeFile(traversalPath, 'overwritten'), /Path escape blocked|Relative path is required/);
  }

  let symlinkSupported = true;
  try {
    fs.symlinkSync(outsideRoot, path.join(workspaceRoot, 'outside-link'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      symlinkSupported = false;
    } else {
      throw error;
    }
  }
  if (symlinkSupported) {
    assert.throws(() => workspace.readFile('outside-link/secret.txt'), /Symlink escape blocked/);
    assert.throws(() => workspace.writeFile('outside-link/secret.txt', 'overwritten'), /Symlink escape blocked/);
    assert.equal(fs.readFileSync(path.join(outsideRoot, 'secret.txt'), 'utf8'), 'outside workspace');
  } else {
    console.log('[SKIP] symlink boundary assertions: symlink creation is unavailable on this host');
  }

  const valid = workspace.writeFile('nested/ok.txt', 'inside workspace');
  assert.equal(valid.path, 'nested/ok.txt');
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'nested/ok.txt'), 'utf8'), 'inside workspace');
  console.log('[PASS] workspace-boundary.test.js: traversal and symlink read/write containment');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
