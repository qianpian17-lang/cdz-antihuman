import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getLanIpv4Addresses } from './config.js';

function findOpenSslBinary() {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe'
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function ensureTlsCredentials(certsDir) {
  fs.mkdirSync(certsDir, { recursive: true });
  const keyPath = path.join(certsDir, 'server.key');
  const certPath = path.join(certsDir, 'server.crt');
  const extPath = path.join(certsDir, 'openssl-san.cnf');

  const lanIps = getLanIpv4Addresses();
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map((ip) => `IP:${ip}`)];

  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    const openssl = findOpenSslBinary();
    if (!openssl) {
      throw new Error('OpenSSL executable not found. Please install Git for Windows or OpenSSL.');
    }

    const cnfContent = [
      '[req]',
      'default_bits = 2048',
      'prompt = no',
      'default_md = sha256',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      '',
      '[dn]',
      'CN = dsh-pc-ide.local',
      'O = DSH Multi-Agent IDE Platform',
      '',
      '[v3_req]',
      'basicConstraints = CA:FALSE',
      'keyUsage = critical, digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = ${sanEntries.join(', ')}`,
      ''
    ].join('\n');

    fs.writeFileSync(extPath, cnfContent, 'utf8');
    execFileSync(
      openssl,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '825',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-config',
        extPath,
        '-extensions',
        'v3_req'
      ],
      { stdio: 'pipe' }
    );
  }

  const key = fs.readFileSync(keyPath, 'utf8');
  const cert = fs.readFileSync(certPath, 'utf8');
  const x509 = new crypto.X509Certificate(cert);
  const fingerprintSha256 = x509.fingerprint256;

  return {
    key,
    cert,
    keyPath,
    certPath,
    fingerprintSha256,
    sanEntries
  };
}
