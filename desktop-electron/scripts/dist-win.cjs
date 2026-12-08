const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

process.env.ELECTRON_MIRROR =
  process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/';
process.env.ELECTRON_BUILDER_BINARIES_MIRROR =
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/';

const { getNsisElevatePath } = require('app-builder-lib/out/toolsets/windows');

async function main() {
  const pkgPath = path.resolve(__dirname, '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const nsisVersion = pkg?.build?.toolsets?.nsis || '1.2.1';

  const elevatePath = await getNsisElevatePath(nsisVersion);
  const bundleRoot = path.dirname(elevatePath);
  const winDir = path.join(bundleRoot, 'windows');

  if (!fs.existsSync(path.join(winDir, 'Bin', 'makensis.exe'))) {
    throw new Error(`Expected NSIS direct binary not found: ${path.join(winDir, 'Bin', 'makensis.exe')}`);
  }

  const winElevate = path.join(winDir, 'elevate.exe');
  if (!fs.existsSync(winElevate)) {
    fs.copyFileSync(elevatePath, winElevate);
  }

  const cliPath = require.resolve('electron-builder/cli.js');
  const args = [cliPath, '--win', 'nsis', '--x64', '--publish', 'never', ...process.argv.slice(2)];

  const res = spawnSync(process.execPath, args, {
    cwd: path.resolve(__dirname, '..'),
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_BUILDER_NSIS_DIR: winDir,
      ELECTRON_BUILDER_NSIS_RESOURCES_DIR: bundleRoot
    }
  });

  if (res.error) {
    throw res.error;
  }
  process.exit(res.status ?? 1);
}

main().catch((err) => {
  console.error('[dist-win]', err?.stack || err?.message || err);
  process.exit(1);
});
