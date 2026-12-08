import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PlatformDatabase } from '../pc-ide/src/db/database.js';

function legacyAdminHash() {
  const salt = '00112233445566778899aabbccddeeff';
  const derived = crypto.pbkdf2Sync('admin123', salt, 10000, 32, 'sha256').toString('hex');
  return `${salt}:${derived}`;
}

function matches(password, passwordHash) {
  const [salt, expectedHex] = String(passwordHash || '').split(':');
  if (!salt || !/^[\da-f]{64}$/i.test(expectedHex || '')) return false;
  const actual = crypto.pbkdf2Sync(password, salt, 10000, 32, 'sha256');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-db-bootstrap-'));
const seed = {
  nodeId: 'test-node',
  nodeName: 'Test Node',
  wsUrl: 'wss://127.0.0.1:9443/ws',
  relayUrl: null,
  certFingerprint: 'test-fingerprint',
  tokenPreview: 'token…'
};

try {
  const freshPath = path.join(tempRoot, 'fresh.sqlite');
  const freshDb = new PlatformDatabase(freshPath);
  freshDb.seedDefaults(seed);
  const freshHash = freshDb.db.prepare('SELECT password_hash FROM users WHERE username = ?').get('admin').password_hash;
  assert.equal(matches('admin123', freshHash), false, 'fresh bootstrap must not accept the legacy demo password');
  freshDb.close();

  const legacyPath = path.join(tempRoot, 'legacy.sqlite');
  const legacyDb = new PlatformDatabase(legacyPath);
  legacyDb.seedDefaults(seed);
  legacyDb.db.prepare('UPDATE users SET password_hash = ? WHERE username = ?').run(legacyAdminHash(), 'admin');
  legacyDb.close();

  const migratedDb = new PlatformDatabase(legacyPath);
  migratedDb.seedDefaults(seed);
  const migratedHash = migratedDb.db.prepare('SELECT password_hash FROM users WHERE username = ?').get('admin').password_hash;
  assert.equal(matches('admin123', migratedHash), false, 'seedDefaults must rotate a legacy demo password');
  migratedDb.close();
  console.log('[PASS] database-bootstrap.test.js: fresh and legacy admin hashes reject admin123');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
