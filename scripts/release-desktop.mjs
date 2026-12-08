import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function fail(msg) {
  console.error(`[release-desktop] ERROR: ${msg}`);
  process.exit(1);
}

function updatePackageJsonVersion(filePath, nextVersion) {
  const pkg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const prev = pkg.version;
  pkg.version = nextVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return prev;
}

function updateProtocolHostVersion(filePath, nextVersion) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const next = raw.replace(
    /(export const HOST_VERSION\s*=\s*['"])([^'"]+)(['"];)/,
    `$1${nextVersion}$3`
  );
  if (next === raw && !raw.includes(`'${nextVersion}'`) && !raw.includes(`"${nextVersion}"`)) {
    fail(`Could not locate HOST_VERSION in ${filePath}`);
  }
  fs.writeFileSync(filePath, next, 'utf8');
}

function runBump(nextVersion) {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(nextVersion || '')) {
    fail('Provide a valid semantic version, e.g.: node scripts/release-desktop.mjs bump 1.0.1');
  }
  const pkgFiles = [
    path.join(ROOT_DIR, 'package.json'),
    path.join(ROOT_DIR, 'pc-ide', 'package.json'),
    path.join(ROOT_DIR, 'desktop-electron', 'package.json')
  ];
  for (const f of pkgFiles) {
    const prev = updatePackageJsonVersion(f, nextVersion);
    console.log(`[bump] ${path.relative(ROOT_DIR, f)}: ${prev} -> ${nextVersion}`);
  }
  const protoFiles = [
    path.join(ROOT_DIR, 'shared-protocol', 'protocol.js'),
    path.join(ROOT_DIR, 'android-client', 'app', 'src', 'main', 'assets', 'web', 'shared', 'protocol.js')
  ];
  for (const f of protoFiles) {
    updateProtocolHostVersion(f, nextVersion);
    console.log(`[bump] ${path.relative(ROOT_DIR, f)}: HOST_VERSION -> ${nextVersion}`);
  }
  console.log('\n下一步：');
  console.log('1) npm run build:win');
  console.log('2) set RELAY_ADMIN_TOKEN=你的管理口令 && npm run publish:release');
}

async function uploadArtifact(baseUrl, adminToken, filePath) {
  const fileName = path.basename(filePath);
  const stat = fs.statSync(filePath);
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/api/releases/${encodeURIComponent(fileName)}`;
  const buf = fs.readFileSync(filePath);
  console.log(`[publish] uploading ${fileName} (${(stat.size / (1024 * 1024)).toFixed(2)} MB) -> ${targetUrl}`);
  const res = await fetch(targetUrl, {
    method: 'PUT',
    headers: {
      'X-Admin-Token': adminToken,
      'Content-Type': 'application/octet-stream'
    },
    body: buf
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    fail(`Upload failed for ${fileName}: HTTP ${res.status} ${json.error || ''}`);
  }
  console.log(`[publish] OK: ${fileName} (${json.size} bytes)`);
}

async function runPublish() {
  const serverUrl = String(process.env.DSH_RELEASE_SERVER || 'https://agent.qianxiang.site').trim();
  const adminToken = String(process.env.RELAY_ADMIN_TOKEN || '').trim();
  if (!adminToken) {
    fail('Missing RELAY_ADMIN_TOKEN environment variable (must match relay-server admin token)');
  }

  const desktopPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'desktop-electron', 'package.json'), 'utf8'));
  const version = desktopPkg.version;
  const distDir = path.join(ROOT_DIR, 'desktop-electron', 'dist');
  const artifactPattern = String(desktopPkg.build?.win?.artifactName || 'CDZ-antihuman-Setup-${version}.${ext}');
  const setupFileName = artifactPattern
    .replace(/\$\{version\}/g, version)
    .replace(/\$\{ext\}/g, 'exe');
  const setupExe = path.join(distDir, setupFileName);
  const blockmap = path.join(distDir, `${setupFileName}.blockmap`);
  const latestYml = path.join(distDir, 'latest.yml');

  for (const required of [setupExe, latestYml]) {
    if (!fs.existsSync(required)) {
      fail(`Missing build artifact: ${required}. Run "npm run build:win" first.`);
    }
  }

  // Upload binaries BEFORE latest.yml so autoUpdater never reads latest.yml before .exe is available
  await uploadArtifact(serverUrl, adminToken, setupExe);
  if (fs.existsSync(blockmap)) {
    await uploadArtifact(serverUrl, adminToken, blockmap);
  }
  await uploadArtifact(serverUrl, adminToken, latestYml);

  console.log(`\n[publish] Done! Users running older versions will detect v${version} from ${serverUrl.replace(/\/+$/, '')}/releases/latest.yml`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'bump') {
  runBump(arg);
} else if (cmd === 'publish') {
  await runPublish();
} else {
  console.log('Usage:');
  console.log('  node scripts/release-desktop.mjs bump <version>   # e.g. 1.0.1');
  console.log('  node scripts/release-desktop.mjs publish          # upload dist/ to agent.qianxiang.site');
  process.exit(1);
}
