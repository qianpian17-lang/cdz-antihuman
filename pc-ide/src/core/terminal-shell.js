import fs from 'node:fs';
import path from 'node:path';

export const VALID_TERMINAL_SHELLS = Object.freeze(['powershell', 'cmd', 'git_bash', 'wsl']);

export const TERMINAL_SHELL_META = Object.freeze({
  powershell: {
    id: 'powershell',
    label: 'PowerShell',
    desc: 'Windows PowerShell / PowerShell 7（自动启用 UTF-8 编码）'
  },
  cmd: {
    id: 'cmd',
    label: 'Command Prompt',
    desc: 'Windows 命令提示符（chcp 65001 UTF-8）'
  },
  git_bash: {
    id: 'git_bash',
    label: 'Git Bash',
    desc: 'POSIX Bash 环境（原生 UTF-8，无 PowerShell 5.1 乱码）'
  },
  wsl: {
    id: 'wsl',
    label: 'WSL',
    desc: 'Windows Subsystem for Linux（原生 Linux Bash + UTF-8）'
  }
});

const SHELL_ALIASES = new Map([
  ['powershell', 'powershell'],
  ['pwsh', 'powershell'],
  ['powershell.exe', 'powershell'],
  ['pwsh.exe', 'powershell'],
  ['cmd', 'cmd'],
  ['cmd.exe', 'cmd'],
  ['command_prompt', 'cmd'],
  ['command prompt', 'cmd'],
  ['command-prompt', 'cmd'],
  ['git_bash', 'git_bash'],
  ['git-bash', 'git_bash'],
  ['gitbash', 'git_bash'],
  ['git bash', 'git_bash'],
  ['bash', 'git_bash'],
  ['wsl', 'wsl'],
  ['wsl2', 'wsl'],
  ['wsl.exe', 'wsl']
]);

export function normalizeTerminalShell(value, fallback = 'powershell') {
  const clean = String(value ?? '').trim().toLowerCase();
  if (SHELL_ALIASES.has(clean)) {
    return SHELL_ALIASES.get(clean);
  }
  const cleanFallback = String(fallback || 'powershell').trim().toLowerCase();
  return VALID_TERMINAL_SHELLS.includes(cleanFallback) ? cleanFallback : 'powershell';
}

export function toWslPath(winPath = '') {
  const raw = String(winPath || '').trim();
  const match = raw.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (!match) return raw;
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

export function findExecutableOnPath(names, env = process.env, fsImpl = fs) {
  const list = Array.isArray(names) ? names : [names];
  const rawPath = String(env?.PATH || env?.Path || '').trim();
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  for (const name of list) {
    if (!name) continue;
    for (const dir of dirs) {
      const candidate = path.win32.join(dir, name);
      try {
        if (fsImpl.existsSync(candidate)) return candidate;
      } catch {
        // ignore unreadable PATH entry
      }
    }
  }
  return null;
}

function firstExistingPath(candidates, fsImpl = fs) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {
      // ignore stat failure
    }
  }
  return null;
}

export function detectAvailableTerminalShells({
  env = process.env,
  fsImpl = fs,
  platform = process.platform
} = {}) {
  if (platform !== 'win32') {
    const posixBash = firstExistingPath(['/bin/bash', '/usr/bin/bash', '/bin/sh'], fsImpl);
    return VALID_TERMINAL_SHELLS.map((id) => {
      const meta = TERMINAL_SHELL_META[id];
      const available = id === 'git_bash' && Boolean(posixBash);
      return {
        id: meta.id,
        label: meta.label,
        desc: meta.desc,
        detail: available ? posixBash : '仅 Windows 可用',
        available,
        executable: available ? posixBash : null
      };
    });
  }

  const sysRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows';
  const pwshExe = findExecutableOnPath(['pwsh.exe'], env, fsImpl);
  const winPsExe = firstExistingPath(
    [
      path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      findExecutableOnPath(['powershell.exe'], env, fsImpl)
    ],
    fsImpl
  );
  const resolvedPs = pwshExe || winPsExe;

  const cmdExe = firstExistingPath(
    [
      env?.COMSPEC,
      path.win32.join(sysRoot, 'System32', 'cmd.exe'),
      findExecutableOnPath(['cmd.exe'], env, fsImpl)
    ],
    fsImpl
  );

  const gitFromPath = findExecutableOnPath(['git.exe'], env, fsImpl);
  const gitRootFromPath = gitFromPath ? path.win32.dirname(path.win32.dirname(gitFromPath)) : '';
  const gitBashExe = firstExistingPath(
    [
      env?.ProgramW6432 ? path.win32.join(env.ProgramW6432, 'Git', 'bin', 'bash.exe') : '',
      env?.ProgramFiles ? path.win32.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
      env?.['ProgramFiles(x86)'] ? path.win32.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : '',
      env?.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe') : '',
      gitRootFromPath ? path.win32.join(gitRootFromPath, 'bin', 'bash.exe') : '',
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
    ],
    fsImpl
  );

  const wslExe = firstExistingPath(
    [
      path.win32.join(sysRoot, 'System32', 'wsl.exe'),
      findExecutableOnPath(['wsl.exe'], env, fsImpl)
    ],
    fsImpl
  );

  return [
    {
      ...TERMINAL_SHELL_META.powershell,
      detail: pwshExe ? 'PowerShell 7' : resolvedPs ? 'Windows PowerShell 5.1' : '未检测到',
      available: Boolean(resolvedPs),
      executable: resolvedPs
    },
    {
      ...TERMINAL_SHELL_META.cmd,
      detail: cmdExe ? 'cmd.exe (UTF-8)' : '未检测到',
      available: Boolean(cmdExe),
      executable: cmdExe
    },
    {
      ...TERMINAL_SHELL_META.git_bash,
      detail: gitBashExe ? 'bash.exe (UTF-8)' : '未检测到 Git Bash',
      available: Boolean(gitBashExe),
      executable: gitBashExe
    },
    {
      ...TERMINAL_SHELL_META.wsl,
      detail: wslExe ? 'wsl.exe (UTF-8)' : '未检测到 WSL',
      available: Boolean(wslExe),
      executable: wslExe
    }
  ];
}

export function buildShellSpawnSpec(
  shellId,
  command,
  { cwd = '', env = process.env, fsImpl = fs, platform = process.platform } = {}
) {
  const cmdText = String(command || '');
  if (platform !== 'win32') {
    const posixExe = firstExistingPath(['/bin/bash', '/usr/bin/bash', '/bin/sh'], fsImpl) || '/bin/sh';
    return {
      file: posixExe,
      args: ['-lc', cmdText],
      envPatch: { LANG: 'C.UTF-8', PYTHONUTF8: '1' },
      resolvedShellId: 'sh',
      label: 'sh'
    };
  }

  const normalized = normalizeTerminalShell(shellId, 'powershell');
  const detected = detectAvailableTerminalShells({ env, fsImpl, platform });
  let chosen = detected.find((item) => item.id === normalized && item.available);
  if (!chosen) {
    chosen =
      detected.find((item) => item.id === 'powershell' && item.available) ||
      detected.find((item) => item.id === 'cmd' && item.available) ||
      detected.find((item) => item.available) ||
      null;
  }

  const resolvedId = chosen?.id || 'cmd';
  const exe = chosen?.executable || (resolvedId === 'powershell' ? 'powershell.exe' : 'cmd.exe');

  if (resolvedId === 'git_bash') {
    return {
      file: exe,
      args: ['-lc', cmdText],
      envPatch: {
        CHERE_INVOKING: '1',
        MSYS_NO_PATHCONV: '1',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        PYTHONUTF8: '1'
      },
      resolvedShellId: 'git_bash',
      label: TERMINAL_SHELL_META.git_bash.label
    };
  }

  if (resolvedId === 'wsl') {
    const args = cwd ? ['--cd', cwd, '--', 'bash', '-lc', cmdText] : ['--', 'bash', '-lc', cmdText];
    return {
      file: exe,
      args,
      envPatch: { PYTHONUTF8: '1' },
      resolvedShellId: 'wsl',
      label: TERMINAL_SHELL_META.wsl.label
    };
  }

  if (resolvedId === 'cmd') {
    return {
      file: exe,
      args: ['/d', '/c', `chcp 65001 >nul && ${cmdText}`],
      envPatch: { PYTHONUTF8: '1' },
      resolvedShellId: 'cmd',
      label: TERMINAL_SHELL_META.cmd.label
    };
  }

  const psUtf8Prefix =
    '[Console]::InputEncoding=[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[System.Text.UTF8Encoding]::new($false); ';
  return {
    file: exe,
    args: ['-NoProfile', '-NonInteractive', '-Command', `${psUtf8Prefix}${cmdText}`],
    envPatch: { PYTHONUTF8: '1' },
    resolvedShellId: 'powershell',
    label: TERMINAL_SHELL_META.powershell.label
  };
}

export function decodeShellOutput(buf, platform = process.platform) {
  if (!buf || buf.length === 0) return '';
  const utf8 = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  if (platform === 'win32' && utf8.includes('\uFFFD') && Buffer.isBuffer(buf)) {
    try {
      const gbkText = new TextDecoder('gbk').decode(buf);
      if (!gbkText.includes('\uFFFD')) return gbkText;
    } catch {
      // ignore unsupported encoding fallback
    }
  }
  return utf8;
}

export function buildTerminalShellPromptHint(shellId, { workspaceRoot = '' } = {}) {
  const id = normalizeTerminalShell(shellId, 'powershell');
  const meta = TERMINAL_SHELL_META[id] || TERMINAL_SHELL_META.powershell;
  const wslPathHint = id === 'wsl' && workspaceRoot ? `（工作区 WSL 路径：${toWslPath(workspaceRoot)}）` : '';
  return `【集成终端与编码规范】当前首选集成终端 Shell 为「${meta.label}」${wslPathHint}；修改中文文本/代码文件时务必优先使用内置 edit/write 工具并保持 UTF-8（无 BOM）编码，严禁在 PowerShell 5.1 下直接用 \`Get-Content | Set-Content\` 覆写含中文文件（必须显式指定 \`-Encoding UTF8\` 或使用 Node.js UTF-8 写入），避免双重编码乱码。`;
}
