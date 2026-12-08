import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  quoteWinCmdArg,
  resolveCliExecutionTarget,
  resolveManagedCliBinary,
  resolveNpmInvocation
} from '../pc-ide/src/core/cli-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cdz-cli-space-'));

try {
  // 1. Unit check: resolveNpmInvocation preserves spaced --prefix cleanly
  const spacedDir = path.join(tmpBase, 'CDZ antihuman', 'data', 'cli-tools', 'dsh');
  const inv = resolveNpmInvocation(['install', '--no-audit', '--no-fund', '--prefix', spacedDir, '@deepseek-ai/dsh@latest']);
  if (inv.shell) {
    if (process.platform === 'win32') {
      assert.ok(inv.args.includes(`"${spacedDir}"`), 'Shell fallback on Windows must quote spaced --prefix path');
    }
  } else {
    assert.ok(inv.args.includes(spacedDir), 'Direct node/npm-cli invocation must keep exact unsplit --prefix path');
  }

  // 2. Unit check: quoteWinCmdArg & resolveCliExecutionTarget with spaces on .cmd
  const fakeCmd = path.join(tmpBase, 'CDZ antihuman', 'bin', 'custom-tool.cmd');
  fs.mkdirSync(path.dirname(fakeCmd), { recursive: true });
  fs.writeFileSync(fakeCmd, '@echo off\r\necho ok\r\n', 'utf8');
  const target = resolveCliExecutionTarget(fakeCmd);
  assert.equal(target.useShell, process.platform === 'win32');
  if (process.platform === 'win32') {
    assert.equal(target.file, quoteWinCmdArg(fakeCmd));
    assert.ok(target.file.startsWith('"') && target.file.endsWith('"'));
  }

  // 3. Real packaged Electron space-path npm execution test (uses CDZ antihuman.exe with ELECTRON_RUN_AS_NODE=1)
  const packedExe = path.join(repoRoot, 'desktop-electron', 'dist', 'win-unpacked', 'CDZ antihuman.exe');
  if (process.platform === 'win32' && fs.existsSync(packedExe)) {
    const cliToolsDir = path.join(tmpBase, 'CDZ antihuman', 'data', 'cli-tools');
    const installDir = path.join(cliToolsDir, 'dsh');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(
      path.join(installDir, 'package.json'),
      JSON.stringify({ name: 'dsh-managed-cli-dsh', private: true, version: '1.0.0' }, null, 2),
      'utf8'
    );

    // Local dummy @deepseek-ai/dsh package to test real npm install into a path with spaces offline
    const mockPkgSrc = path.join(tmpBase, 'mock-dsh-pkg');
    fs.mkdirSync(path.join(mockPkgSrc, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(mockPkgSrc, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.9.9-test', bin: { dsh: 'bin/dsh.js' } }, null, 2),
      'utf8'
    );
    fs.writeFileSync(path.join(mockPkgSrc, 'bin', 'dsh.js'), '#!/usr/bin/env node\nconsole.log("0.9.9-test");\n', 'utf8');

    const childScript = `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import { resolveNpmInvocation } from ${JSON.stringify(new URL('../pc-ide/src/core/cli-manager.js', import.meta.url).href)};
      const installDir = process.argv[2];
      const pkgSrc = process.argv[3];
      const npmInv = resolveNpmInvocation(['install', '--no-audit', '--no-fund', '--offline', '--prefix', installDir, pkgSrc]);
      assert.equal(npmInv.shell, false, 'Packaged Electron must locate npm-cli.js directly without cmd.exe shell');
      execFileSync(npmInv.file, npmInv.args, {
        cwd: installDir,
        windowsHide: true,
        shell: npmInv.shell,
        env: npmInv.envExtra ? { ...process.env, ...npmInv.envExtra } : process.env,
        stdio: 'pipe'
      });
      console.log('PACKED_ELECTRON_SPACE_NPM_OK');
    `;
    const childMjs = path.join(tmpBase, 'run-packed-check.mjs');
    fs.writeFileSync(childMjs, childScript, 'utf8');

    const run = spawnSync(packedExe, ['--no-warnings', childMjs, installDir, mockPkgSrc], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(run.status, 0, `Packaged Electron space-path check failed:\n${run.stdout}\n${run.stderr}`);
    assert.ok(run.stdout.includes('PACKED_ELECTRON_SPACE_NPM_OK'));

    const resolved = resolveManagedCliBinary('dsh', { cliToolsDir });
    assert.equal(resolved.installed, true);
    assert.equal(resolved.version, '0.9.9-test');
    const targetAfter = resolveCliExecutionTarget(resolved.resolvedPath);
    assert.equal(targetAfter.useShell, false);
    const out = execFileSync(targetAfter.file, targetAfter.prefixArgs, { encoding: 'utf8', windowsHide: true }).trim();
    assert.equal(out, '0.9.9-test');
  }

  console.log('[PASS] cli-space-path.test.js: spaced prefix npm invocation & Electron runtime verification');
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
