import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigManager, PC_IDE_ROOT, PROJECT_ROOT, getLanIpv4Addresses } from './config.js';
import { BranchDispatcher } from './core/branch-dispatcher.js';
import { DesktopCaptureService } from './core/desktop-capture.js';
import { MonitorService } from './core/monitor-service.js';
import { CapabilityGuard } from './core/permission-guard.js';
import { AppPluginManager } from './core/app-plugin-manager.js';
import { PluginRuntime } from './core/plugin-runtime.js';
import { SharedContextStore } from './core/shared-context.js';
import { TelemetryService } from './core/telemetry-service.js';
import { WorkspaceService } from './core/workspace-service.js';
import { PlatformDatabase } from './db/database.js';
import { HttpWssServer } from './server/http-wss-server.js';
import { RelayClient } from './server/relay-client.js';
import { ensureTlsCredentials } from './tls.js';

export async function startPcIdePlatform(options = {}) {
  const dataDir = options.dataDir || process.env.DSH_DATA_DIR || path.join(PC_IDE_ROOT, 'data');
  const envOverrides = {};
  const envHttpPort = Number(process.env.DSH_IDE_PORT);
  if (process.env.DSH_IDE_PORT !== undefined && Number.isInteger(envHttpPort) && envHttpPort >= 0 && envHttpPort <= 65535) {
    envOverrides.loopbackHttpPort = envHttpPort;
  }
  const envWssPort = Number(process.env.DSH_WSS_PORT);
  if (process.env.DSH_WSS_PORT !== undefined && Number.isInteger(envWssPort) && envWssPort >= 0 && envWssPort <= 65535) {
    envOverrides.port = envWssPort;
  }
  const configManager = new ConfigManager(dataDir, { ...envOverrides, ...(options.configOverrides || {}) });
  const cfg = configManager.get();
  if (process.env.DSH_DEFAULT_WORKSPACE && cfg.workspaceRoot) {
    fs.mkdirSync(cfg.workspaceRoot, { recursive: true });
  }

  const tlsCreds = ensureTlsCredentials(path.join(dataDir, 'certs'));
  const db = new PlatformDatabase(path.join(dataDir, 'dsh_platform.sqlite'));

  const lanIp = getLanIpv4Addresses()[0] || '127.0.0.1';
  db.seedDefaults({
    nodeId: cfg.nodeId,
    nodeName: cfg.nodeName,
    wsUrl: `wss://${lanIp}:${cfg.port}/ws`,
    relayUrl: cfg.relay.enabled ? cfg.relay.url : null,
    certFingerprint: tlsCreds.fingerprintSha256,
    tokenPreview: `${cfg.accessToken.slice(0, 6)}...`
  });

  const workspace = new WorkspaceService(cfg.workspaceRoot, {
    ignoredAbsDirs: [dataDir],
    getTerminalShell: () => configManager.getTerminalShell()
  });
  const sharedContextStore = new SharedContextStore(db);

  let serverRef = null;
  const emitEvent = (eventName, payload) => {
    serverRef?.emitEvent(eventName, payload);
  };

  const monitorService = new MonitorService({
    db,
    configManager,
    getClientMetrics: () => serverRef?.getClientMetrics() || { activeClients: 0, avgRttMs: 0 }
  });

  const telemetryService = new TelemetryService({
    configManager,
    workspaceRoot: cfg.workspaceRoot,
    appRoot: PROJECT_ROOT,
    dataDir
  });

  const onUncaughtExceptionMonitor = (err) => {
    telemetryService.recordEvent({
      source: 'backend',
      level: 'error',
      category: 'uncaught_exception',
      code: err?.code || err?.name || 'UNCAUGHT_EXCEPTION',
      module: 'process',
      message: err?.message || String(err || ''),
      stack: err?.stack || ''
    });
  };
  const onUnhandledRejection = (reason) => {
    const err = reason instanceof Error ? reason : null;
    telemetryService.recordEvent({
      source: 'backend',
      level: 'error',
      category: 'unhandled_rejection',
      code: err?.code || err?.name || 'UNHANDLED_REJECTION',
      module: 'process',
      message: err?.message || String(reason || ''),
      stack: err?.stack || ''
    });
  };
  process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);
  process.on('unhandledRejection', onUnhandledRejection);

  const desktopCapture = new DesktopCaptureService({ configManager, emitEvent });
  const permissionGuard = new CapabilityGuard({
    db,
    workspace,
    sharedContextStore,
    monitorService,
    configManager,
    emitEvent
  });

  const pluginRuntime = new PluginRuntime({
    catalogDir: options.catalogDir || path.join(PROJECT_ROOT, 'plugins'),
    installedDir: path.join(dataDir, 'installed-plugins'),
    db,
    permissionGuard,
    configManager,
    emitEvent
  });

  await pluginRuntime.bootstrapDefaults();

  const appPluginManager = new AppPluginManager({
    appPluginsDir: path.join(dataDir, 'app-plugins'),
    emitEvent
  });
  appPluginManager.bootstrapAndHeal();

  const branchDispatcher = new BranchDispatcher({
    db,
    workspace,
    sharedContextStore,
    pluginRuntime,
    monitorService,
    configManager,
    permissionGuard,
    emitEvent,
    nodeId: cfg.nodeId
  });
  branchDispatcher.recoverOrphanedTasks();
  branchDispatcher.syncIsolatedVaults();
  db.recoverOrphanedUsageCalls();

  // Only seed a starter demo session when explicitly requested (e.g. demo scripts)
  if (options.seedDemoSession && db.listSessions().length === 0) {
    branchDispatcher.createSession({
      title: '示例工作区协同开发会话',
      goal: '在工作区实现快速排序模块并完成跨 Agent 审查验证',
      initialPluginId: 'codex'
    });
  }

  const relayClient = new RelayClient();

  const server = new HttpWssServer({
    configManager,
    tlsCreds,
    db,
    workspace,
    sharedContextStore,
    pluginRuntime,
    appPluginManager,
    branchDispatcher,
    desktopCapture,
    monitorService,
    permissionGuard,
    telemetryService,
    relayClient,
    pcWebDir: path.join(PC_IDE_ROOT, 'web'),
    mobileWebDir: path.join(PROJECT_ROOT, 'mobile-web'),
    sharedProtocolPath: path.join(PROJECT_ROOT, 'shared-protocol', 'protocol.js')
  });
  serverRef = server;

  const ports = await server.start();

  return {
    ports,
    configManager,
    tlsCreds,
    db,
    workspace,
    sharedContextStore,
    pluginRuntime,
    appPluginManager,
    branchDispatcher,
    desktopCapture,
    monitorService,
    telemetryService,
    relayClient,
    server,
    async shutdown() {
      process.off('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);
      process.off('unhandledRejection', onUnhandledRejection);
      workspace.stopAllLaunchedServers?.();
      permissionGuard.stopSessionWorkspaces?.();
      permissionGuard.cancelAllApprovals('shutdown');
      await pluginRuntime.stopAll({ persistStatus: false });
      await server.stop();
      db.close();
    }
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const app = await startPcIdePlatform();
  const pairing = app.server.getPairingInfo();
  console.log('==========================================================');
  console.log('  DSH 多 AI 编程助手协同 IDE 总控制端已启动');
  console.log(`  本地 IDE 窗口地址 : http://127.0.0.1:${app.ports.loopbackHttpPort}`);
  console.log(`  本地 移动模拟地址 : http://127.0.0.1:${app.ports.loopbackHttpPort}/mobile`);
  console.log(`  远程 WSS 接入地址 : ${pairing.wsUrl}`);
  console.log(`  TLS SHA-256 指纹  : ${pairing.certFingerprint}`);
  console.log(`  节点访问令牌 Token: ${pairing.accessToken}`);
  console.log('==========================================================');

  const handleSig = async () => {
    await app.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', handleSig);
  process.on('SIGTERM', handleSig);
}
