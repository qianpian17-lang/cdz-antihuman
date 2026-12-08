import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'mobile-web');
const destDir = path.join(rootDir, 'android-client', 'app', 'src', 'main', 'assets', 'web');
const sharedSrc = path.join(rootDir, 'shared-protocol', 'protocol.js');
const sharedDest = path.join(destDir, 'shared', 'protocol.js');

function copyRecursive(from, to) {
  if (!fs.existsSync(from)) {
    throw new Error(`Source directory does not exist: ${from}`);
  }
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const srcPath = path.join(from, entry.name);
    const dstPath = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

fs.rmSync(destDir, { recursive: true, force: true });
copyRecursive(srcDir, destDir);

if (fs.existsSync(sharedSrc)) {
  fs.mkdirSync(path.dirname(sharedDest), { recursive: true });
  fs.copyFileSync(sharedSrc, sharedDest);
}

console.log(`Synced mobile-web + shared-protocol -> ${destDir}`);
