import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MANAGED_CLI_PACKAGES = Object.freeze({
  codex: Object.freeze({
    pluginId: 'codex',
    npmPackage: '@openai/codex',
    binName: 'codex',
    displayName: 'OpenAI Codex CLI',
    homepage: 'https://github.com/openai/codex'
  }),
  dsh: Object.freeze({
    pluginId: 'dsh',
    npmPackage: '@deepseek-ai/dsh',
    binName: 'dsh',
    displayName: 'DeepSeek Harness CLI (dsh)',
    homepage: 'https://github.com/deepseek-ai/deepseek-harness'
  }),
  zcode: Object.freeze({
    pluginId: 'zcode',
    npmPackage: 'zcode-app-cli',
    binName: 'zcode',
    displayName: 'ZCode CLI (zcode)',
    homepage: 'https://github.com/kingsword09/zcode-cli'
  })
});

export const EXTENDED_NPM_CLI_SPECS = Object.freeze({
  claude: Object.freeze({
    pluginId: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    binName: 'claude',
    displayName: 'Claude Code CLI'
  }),
  gemini: Object.freeze({
    pluginId: 'gemini',
    npmPackage: '@google/gemini-cli',
    binName: 'gemini',
    displayName: 'Gemini CLI'
  }),
  qwen: Object.freeze({
    pluginId: 'qwen',
    npmPackage: '@qwen-code/qwen-code',
    binName: 'qwen',
    displayName: 'Qwen Code CLI'
  }),
  opencode: Object.freeze({
    pluginId: 'opencode',
    npmPackage: 'opencode-ai',
    binName: 'opencode',
    displayName: 'OpenCode CLI'
  }),
  kilo: Object.freeze({
    pluginId: 'kilo',
    npmPackage: '@kilocode/cli',
    binName: 'kilocode',
    displayName: 'Kilo Code CLI'
  }),
  amp: Object.freeze({
    pluginId: 'amp',
    npmPackage: '@sourcegraph/amp',
    binName: 'amp',
    displayName: 'Sourcegraph Amp CLI'
  }),
  cline: Object.freeze({
    pluginId: 'cline',
    npmPackage: 'cline',
    binName: 'cline',
    displayName: 'Cline CLI'
  })
});

const NPM_PACKAGE_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

export function isValidNpmPackageName(raw = '') {
  const pkg = String(raw || '').trim();
  if (!pkg || pkg.length > 214 || pkg.includes('..') || /\s/.test(pkg)) return false;
  return NPM_PACKAGE_NAME_RE.test(pkg);
}

export function resolveEffectiveCliSpec(pluginId = '', { npmPackage = '', binName = '', displayName = '' } = {}) {
  const pid = String(pluginId || '').trim().toLowerCase();
  const base = MANAGED_CLI_PACKAGES[pid] || EXTENDED_NPM_CLI_SPECS[pid] || null;
  const cleanPkg = String(npmPackage || '').trim();
  if (cleanPkg) {
    if (!isValidNpmPackageName(cleanPkg)) {
      throw new Error(`非法的 npm 包名: ${cleanPkg}`);
    }
    const inferredBin = cleanPkg.split('/').pop().replace(/[^a-zA-Z0-9._-]/g, '') || pid || 'cli';
    const cleanBin = String(binName || base?.binName || inferredBin).trim() || inferredBin;
    const cleanName = String(displayName || base?.displayName || `${pid || cleanBin} (${cleanPkg})`).trim();
    return {
      pluginId: pid || cleanBin,
      npmPackage: cleanPkg,
      binName: cleanBin,
      displayName: cleanName
    };
  }
  return base;
}

const VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
const latestVersionCache = new Map();
const activeInstalls = new Map();

export function getManagedCliSpec(pluginId = '') {
  const pid = String(pluginId || '').trim().toLowerCase();
  return MANAGED_CLI_PACKAGES[pid] || null;
}

export function extractSemver(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return m ? m[1] : '';
}

function parseSemverParts(raw = '') {
  const clean = extractSemver(raw);
  if (!clean) return null;
  const [core, ...preParts] = clean.split('-');
  const [maj, min, pat] = core.split('.').map((n) => parseInt(n, 10) || 0);
  const preStr = preParts.join('-');
  const pre = preStr ? preStr.split('.').filter(Boolean) : [];
  return { maj, min, pat, pre };
}

export function compareCliSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.maj !== pb.maj) return pa.maj > pb.maj ? 1 : -1;
  if (pa.min !== pb.min) return pa.min > pb.min ? 1 : -1;
  if (pa.pat !== pb.pat) return pa.pat > pb.pat ? 1 : -1;

  const aPre = pa.pre;
  const bPre = pb.pre;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const nx = Number(x);
      const ny = Number(y);
      if (nx !== ny) return nx > ny ? 1 : -1;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

export function resolveManagedCliBinary(
  pluginId,
  { cliToolsDir = null, npmPackage = '', binName = '', displayName = '' } = {}
) {
  const pid = String(pluginId || '').trim().toLowerCase();
  const spec = resolveEffectiveCliSpec(pid, { npmPackage, binName, displayName });
  if (!spec) {
    return { installed: false, pluginId: pid, npmPackage: null, displayName: pid };
  }
  if (!cliToolsDir) {
    return {
      installed: false,
      pluginId: pid,
      npmPackage: spec.npmPackage,
      displayName: spec.displayName
    };
  }

  const installDir = path.join(cliToolsDir, pid);
  const pkgParts = spec.npmPackage.split('/');
  const pkgDir = path.join(installDir, 'node_modules', ...pkgParts);
  const pkgJsonPath = path.join(pkgDir, 'package.json');

  if (!fs.existsSync(pkgJsonPath)) {
    return {
      installed: false,
      pluginId: pid,
      npmPackage: spec.npmPackage,
      displayName: spec.displayName,
      installDir
    };
  }

  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    pkg = null;
  }

  let scriptPath = '';
  if (pkg?.bin) {
    const rawBin =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin[spec.binName] || Object.values(pkg.bin)[0] || '';
    if (rawBin) {
      const candidateScript = path.resolve(pkgDir, rawBin);
      if (fs.existsSync(candidateScript)) {
        scriptPath = candidateScript;
      }
    }
  }

  const fallbackBinKey =
    pkg?.bin && typeof pkg.bin === 'object' ? Object.keys(pkg.bin)[0] || '' : '';
  const candidateBinNames = [...new Set([spec.binName, fallbackBinKey].filter(Boolean))];
  let binPath = '';
  for (const bName of candidateBinNames) {
    const shimName = process.platform === 'win32' ? `${bName}.cmd` : bName;
    const candidateBin = path.join(installDir, 'node_modules', '.bin', shimName);
    if (fs.existsSync(candidateBin)) {
      binPath = candidateBin;
      break;
    }
  }
  const resolvedPath = scriptPath || binPath;

  if (!resolvedPath) {
    return {
      installed: false,
      pluginId: pid,
      npmPackage: spec.npmPackage,
      displayName: spec.displayName,
      installDir
    };
  }

  return {
    installed: true,
    pluginId: pid,
    npmPackage: spec.npmPackage,
    displayName: spec.displayName,
    version: extractSemver(pkg?.version || '') || String(pkg?.version || ''),
    installDir,
    scriptPath: scriptPath || '',
    binPath,
    resolvedPath,
    source: 'platform'
  };
}

export function resolveCliExecutionTarget(commandPath = '') {
  const cmd = String(commandPath || '').trim();
  if (!cmd) {
    return { file: '', prefixArgs: [], useShell: false, directJs: false };
  }

  if (/\.(?:js|mjs|cjs)$/i.test(cmd) && fs.existsSync(cmd)) {
    return {
      file: process.execPath,
      prefixArgs: [cmd],
      useShell: false,
      directJs: true
    };
  }

  if (process.platform === 'win32' && /\.cmd$/i.test(cmd) && fs.existsSync(cmd)) {
    try {
      const shimText = fs.readFileSync(cmd, 'utf8');
      const m = shimText.match(/"%(?:~dp0|dp0%)(?:\\|\/)([^"\r\n]+\.(?:js|mjs|cjs))"/i);
      if (m?.[1]) {
        const relTarget = m[1].replace(/[\\/]+/g, path.sep);
        const resolvedJs = path.resolve(path.dirname(cmd), relTarget);
        if (fs.existsSync(resolvedJs)) {
          return {
            file: process.execPath,
            prefixArgs: [resolvedJs],
            useShell: false,
            directJs: true
          };
        }
      }
    } catch {
      // fall through to cmd wrapper
    }
    return {
      file: process.platform === 'win32' && /\s/.test(cmd) ? quoteWinCmdArg(cmd) : cmd,
      prefixArgs: [],
      useShell: true,
      directJs: false
    };
  }

  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd)) {
    return {
      file: /\s/.test(cmd) ? quoteWinCmdArg(cmd) : cmd,
      prefixArgs: [],
      useShell: true,
      directJs: false
    };
  }

  return { file: cmd, prefixArgs: [], useShell: false, directJs: false };
}

export function quoteWinCmdArg(arg = '') {
  const s = String(arg ?? '');
  if (process.platform !== 'win32') return s;
  if (!s) return '""';
  if (/^".*"$/.test(s)) return s;
  if (!/[\s"&|<>^%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

export function findSystemNpmCli() {
  const candidateDirs = [];
  const addDir = (dir) => {
    const clean = String(dir || '').trim();
    if (!clean) return;
    if (!candidateDirs.includes(clean)) candidateDirs.push(clean);
  };

  addDir(path.dirname(process.execPath));
  if (process.platform === 'win32') {
    addDir(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'));
    addDir(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs'));
    if (process.env.NVM_SYMLINK) addDir(process.env.NVM_SYMLINK);
  }
  const pathEnv = String(process.env.PATH || process.env.Path || '');
  for (const seg of pathEnv.split(path.delimiter)) {
    addDir(seg);
  }

  const nodeExeName = process.platform === 'win32' ? 'node.exe' : 'node';
  let fallbackCandidate = null;

  for (const dir of candidateDirs) {
    const directNpmCli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const unixNpmCli = process.platform !== 'win32'
      ? path.resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : '';
    const npmCliJs = fs.existsSync(directNpmCli)
      ? directNpmCli
      : unixNpmCli && fs.existsSync(unixNpmCli)
        ? unixNpmCli
        : '';
    if (!npmCliJs) continue;

    const siblingNode = path.join(dir, nodeExeName);
    if (fs.existsSync(siblingNode)) {
      return { nodeBin: siblingNode, npmCliJs, useElectronAsNode: false };
    }
    if (!fallbackCandidate) {
      fallbackCandidate = { nodeBin: process.execPath, npmCliJs, useElectronAsNode: true };
    }
  }

  return fallbackCandidate;
}

export function resolveNpmInvocation(args = []) {
  const found = findSystemNpmCli();
  if (found) {
    return {
      file: found.nodeBin,
      args: [found.npmCliJs, ...args],
      shell: false,
      envExtra: found.useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : null
    };
  }
  const safeArgs = process.platform === 'win32' ? args.map(quoteWinCmdArg) : [...args];
  return {
    file: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    args: safeArgs,
    shell: process.platform === 'win32',
    envExtra: null
  };
}

function runNpmViewVersion(pkgName, execFileImpl = null) {
  const execFn = execFileImpl || execFile;
  const inv = resolveNpmInvocation(['view', pkgName, 'version']);
  return new Promise((resolve, reject) => {
    execFn(
      inv.file,
      inv.args,
      {
        timeout: 8000,
        windowsHide: true,
        shell: inv.shell,
        ...(inv.envExtra ? { env: { ...process.env, ...inv.envExtra } } : {})
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const ver = extractSemver(String(stdout || '').trim()) || String(stdout || '').trim();
        resolve(ver);
      }
    );
  });
}

export async function checkCliLatestVersion(
  pluginId,
  {
    currentVersion = '',
    cliToolsDir = null,
    forceRefresh = false,
    fetchImpl = null,
    execFileImpl = null
  } = {}
) {
  const pid = String(pluginId || '').trim().toLowerCase();
  const spec = getManagedCliSpec(pid);
  if (!spec) {
    return {
      pluginId: pid,
      npmPackage: null,
      displayName: pid,
      currentVersion: extractSemver(currentVersion) || '',
      latestVersion: '',
      updateAvailable: false,
      checkedAt: Date.now(),
      source: 'unsupported',
      error: `不支持自动版本检测的 CLI: ${pid}`
    };
  }

  const managed = resolveManagedCliBinary(pid, { cliToolsDir });
  const curVer = extractSemver(currentVersion) || managed.version || '';

  const cached = latestVersionCache.get(spec.npmPackage);
  if (!forceRefresh && cached && Date.now() - cached.checkedAt < VERSION_CACHE_TTL_MS && cached.latestVersion) {
    const updateAvailable = Boolean(curVer && compareCliSemver(cached.latestVersion, curVer) > 0);
    return {
      pluginId: pid,
      npmPackage: spec.npmPackage,
      displayName: spec.displayName,
      currentVersion: curVer,
      latestVersion: cached.latestVersion,
      updateAvailable,
      checkedAt: cached.checkedAt,
      source: cached.source,
      error: ''
    };
  }

  let latestVersion = '';
  let source = 'npm-registry';
  let errMsg = '';

  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const url = `https://registry.npmjs.org/${encodeURIComponent(spec.npmPackage)}/latest`;
      const resp = await doFetch(url, {
        headers: { Accept: 'application/json' },
        signal: ctrl.signal
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = await resp.json();
      latestVersion = extractSemver(data?.version || '') || String(data?.version || '').trim();
    } catch (err) {
      errMsg = err?.name === 'AbortError' ? '连接 npm 仓库超时' : err?.message || '查询 npm 仓库失败';
    } finally {
      clearTimeout(timer);
    }
  }

  if (!latestVersion) {
    try {
      const viaNpm = await runNpmViewVersion(spec.npmPackage, execFileImpl);
      if (viaNpm) {
        latestVersion = viaNpm;
        source = 'npm-view';
        errMsg = '';
      }
    } catch (npmErr) {
      if (!errMsg) errMsg = npmErr?.message || 'npm view 查询失败';
    }
  }

  const checkedAt = Date.now();
  if (latestVersion) {
    latestVersionCache.set(spec.npmPackage, { latestVersion, checkedAt, source });
  }

  const updateAvailable = Boolean(curVer && latestVersion && compareCliSemver(latestVersion, curVer) > 0);
  return {
    pluginId: pid,
    npmPackage: spec.npmPackage,
    displayName: spec.displayName,
    currentVersion: curVer,
    latestVersion,
    updateAvailable,
    checkedAt,
    source,
    error: latestVersion ? '' : errMsg
  };
}

export async function installManagedCli(
  pluginId,
  { cliToolsDir, version = 'latest', npmPackage = '', binName = '', displayName = '', onProgress = null, signal = null } = {}
) {
  const pid = String(pluginId || '').trim().toLowerCase();
  const spec = resolveEffectiveCliSpec(pid, { npmPackage, binName, displayName });
  if (!spec) {
    throw new Error(`插件 [${pid}] 暂不支持平台托管安装，请填写 npm 包名或使用手动配置路径`);
  }
  if (!cliToolsDir) {
    throw new Error('缺少平台 cliToolsDir 安装目录配置');
  }
  if (activeInstalls.has(pid)) {
    throw new Error(`${spec.displayName} 正在安装或更新中，请稍候`);
  }

  const installPromise = (async () => {
    const installDir = path.join(cliToolsDir, pid);
    fs.mkdirSync(installDir, { recursive: true });
    const hostPkgPath = path.join(installDir, 'package.json');
    if (!fs.existsSync(hostPkgPath)) {
      fs.writeFileSync(
        hostPkgPath,
        JSON.stringify({ name: `dsh-managed-cli-${pid}`, private: true, version: '1.0.0' }, null, 2),
        'utf8'
      );
    }

    const pkgTarget = `${spec.npmPackage}@${String(version || 'latest').trim() || 'latest'}`;
    onProgress?.({
      pluginId: pid,
      npmPackage: spec.npmPackage,
      stage: 'installing',
      progress: 15,
      message: `正在安装 ${pkgTarget} 至平台托管目录...`
    });

    const inv = resolveNpmInvocation(['install', '--no-audit', '--no-fund', '--prefer-online', '--prefix', installDir, pkgTarget]);

    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      const startTime = Date.now();
      const child = spawn(inv.file, inv.args, {
        cwd: installDir,
        windowsHide: true,
        shell: inv.shell,
        env: inv.envExtra ? { ...process.env, ...inv.envExtra } : process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let settled = false;
      let progressPct = 22;
      let tailLog = '';
      let heartbeatTimer = null;
      let timeoutTimer = null;

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      heartbeatTimer = setInterval(() => {
        if (settled) return;
        progressPct = Math.min(90, Math.max(progressPct, 25) + 4);
        const elapsed = Math.round((Date.now() - startTime) / 1000);
        onProgress?.({
          pluginId: pid,
          npmPackage: spec.npmPackage,
          stage: 'installing',
          progress: progressPct,
          message: `正在下载并安装 ${pkgTarget}... (已耗时 ${elapsed}s)`
        });
      }, 4000);

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
        reject(new Error(`安装 ${pkgTarget} 超时（超过 300 秒）`));
      }, 300000);

      function onAbort() {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      const feedLog = (chunk) => {
        const text = chunk.toString('utf8');
        tailLog = `${tailLog}${text}`.slice(-2400);
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines.length > 0) {
          progressPct = Math.min(88, progressPct + 8);
          onProgress?.({
            pluginId: pid,
            npmPackage: spec.npmPackage,
            stage: 'installing',
            progress: progressPct,
            message: lines[lines.length - 1].slice(0, 140)
          });
        }
      };

      child.stdout?.on('data', feedLog);
      child.stderr?.on('data', feedLog);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`无法启动 npm 安装器: ${err?.message || err}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (code !== 0) {
          const concise = tailLog
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-6)
            .join(' | ');
          reject(new Error(`npm install 失败 (exit ${code}): ${concise || '请检查网络或 npm 镜像源'}`));
          return;
        }
        resolve();
      });
    });

    const managed = resolveManagedCliBinary(pid, {
      cliToolsDir,
      npmPackage: spec.npmPackage,
      binName: spec.binName,
      displayName: spec.displayName
    });
    if (!managed.installed) {
      throw new Error(`包 ${pkgTarget} 安装完成但未找到可执行入口 (${spec.binName})`);
    }

    latestVersionCache.set(spec.npmPackage, {
      latestVersion: managed.version,
      checkedAt: Date.now(),
      source: 'installed'
    });

    onProgress?.({
      pluginId: pid,
      npmPackage: spec.npmPackage,
      stage: 'done',
      progress: 100,
      version: managed.version,
      message: `${spec.displayName} v${managed.version} 安装完成`
    });

    return {
      ok: true,
      pluginId: pid,
      npmPackage: spec.npmPackage,
      displayName: spec.displayName,
      version: managed.version,
      latestVersion: managed.version,
      updateAvailable: false,
      resolvedPath: managed.resolvedPath,
      scriptPath: managed.scriptPath,
      binPath: managed.binPath,
      source: 'platform'
    };
  })();

  activeInstalls.set(pid, installPromise);
  try {
    return await installPromise;
  } finally {
    activeInstalls.delete(pid);
  }
}
