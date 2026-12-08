import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIONS } from '../shared-protocol/protocol.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(projectRoot, 'pc-ide/src/server/http-wss-server.js');
const pcWebDir = path.join(projectRoot, 'pc-ide/web');
const mobileWebDir = path.join(projectRoot, 'mobile-web');
const androidWebDir = path.join(projectRoot, 'android-client/app/src/main/assets/web');
const androidProtocolPath = path.join(androidWebDir, 'shared/protocol.js');

function listFilesRecursive(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relPath = path.posix.join(prefix, entry.name);
    const absPath = path.join(directory, entry.name);
    return entry.isDirectory() ? listFilesRecursive(absPath, relPath) : [relPath];
  }).sort();
}

const serverSource = fs.readFileSync(serverPath, 'utf8');
const missingHandlers = Object.entries(ACTIONS)
  .filter(([key]) => !new RegExp(`\\bcase\\s+ACTIONS\\.${key}\\s*:`).test(serverSource))
  .map(([key, action]) => `${key} (${action})`);
assert.deepEqual(missingHandlers, [], 'Every shared protocol action must have a server RPC handler');

const pcHtml = fs.readFileSync(path.join(pcWebDir, 'index.html'), 'utf8');
const pcScripts = [...pcHtml.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]);
for (const src of pcScripts) {
  if (!src.startsWith('/js/')) continue;
  const jsPath = path.join(pcWebDir, src.slice(1));
  assert.ok(fs.existsSync(jsPath), `PC IDE script referenced by index.html must exist: ${src}`);
}
const pcActionRefs = new Set();
for (const relPath of listFilesRecursive(path.join(pcWebDir, 'js')).filter((p) => p.endsWith('.js'))) {
  const source = fs.readFileSync(path.join(pcWebDir, 'js', relPath), 'utf8');
  for (const match of source.matchAll(/\bACTIONS\.([A-Z][A-Z0-9_]*)\b/g)) pcActionRefs.add(match[1]);
}
const unknownPcActions = [...pcActionRefs].filter((key) => !Object.hasOwn(ACTIONS, key));
assert.deepEqual(unknownPcActions, [], 'PC IDE action references must exist in shared protocol');

const mobileActionRefs = new Set();
for (const relPath of listFilesRecursive(mobileWebDir).filter((p) => p.endsWith('.js'))) {
  const source = fs.readFileSync(path.join(mobileWebDir, relPath), 'utf8');
  for (const match of source.matchAll(/\bACTIONS\.([A-Z][A-Z0-9_]*)\b/g)) mobileActionRefs.add(match[1]);
}
const unknownMobileActions = [...mobileActionRefs].filter((key) => !Object.hasOwn(ACTIONS, key));
assert.deepEqual(unknownMobileActions, [], 'Mobile action references must exist in shared protocol');

for (const relPath of listFilesRecursive(mobileWebDir)) {
  const mobilePath = path.join(mobileWebDir, relPath);
  const androidPath = path.join(androidWebDir, relPath);
  assert.ok(fs.existsSync(androidPath), `Android mobile asset is missing ${relPath}; run npm run sync:mobile`);
  assert.deepEqual(
    fs.readFileSync(androidPath),
    fs.readFileSync(mobilePath),
    `Android mobile asset differs from mobile-web/${relPath}; run npm run sync:mobile`
  );
}

const sharedProtocol = fs.readFileSync(path.join(projectRoot, 'shared-protocol/protocol.js'));
assert.deepEqual(
  fs.readFileSync(androidProtocolPath),
  sharedProtocol,
  'Android shared protocol differs from shared-protocol/protocol.js; run npm run sync:mobile'
);

console.log(`[PASS] protocol-contract.test.js: ${Object.keys(ACTIONS).length} server actions; PC/mobile references; mobile asset parity`);
