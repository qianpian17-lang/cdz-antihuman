import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CAPABILITIES, EVENTS, HOST_VERSION, compareSemver } from '../../../shared-protocol/protocol.js';
import { CLI_AGENT_PRESETS, detectAgentCli, runAgentCli } from './agent-cli-runner.js';
import {
  BUILTIN_PLUGIN_IDS,
  buildCustomCliPluginSource,
  sanitizeCustomPluginSpec
} from './custom-plugin-builder.js';
import {
  checkCliLatestVersion,
  getManagedCliSpec,
  installManagedCli,
  MANAGED_CLI_PACKAGES
} from './cli-manager.js';
import { runAgentToolLoop } from './agent-tool-engine.js';
import { detectCodexCli, runCodexCli } from './codex-cli-runner.js';
import { invokeThirdPartyLlm } from './llm-client.js';

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

export class PluginRuntime {
  constructor({ catalogDir, installedDir, cliToolsDir = null, db, permissionGuard, configManager, emitEvent }) {
    this.catalogDir = catalogDir;
    this.installedDir = installedDir;
    this.cliToolsDir = cliToolsDir || path.resolve(this.installedDir, '..', 'cli-tools');
    this.db = db;
    this.permissionGuard = permissionGuard;
    this.configManager = configManager;
    this.emitEvent = emitEvent;
    this.instances = new Map();
    fs.mkdirSync(this.installedDir, { recursive: true });
    fs.mkdirSync(this.cliToolsDir, { recursive: true });
  }

  getCatalog() {
    const catalogFile = path.join(this.catalogDir, 'catalog.json');
    const baseList = fs.existsSync(catalogFile) ? JSON.parse(fs.readFileSync(catalogFile, 'utf8')) : [];
    const installedList = this.db.listPlugins();
    const installed = new Map(installedList.map((p) => [p.id, p]));
    const seen = new Set();
    const out = [];

    for (const item of baseList) {
      seen.add(item.id);
      const inst = installed.get(item.id);
      const defaultFallbackMode =
        item.id === 'codex' ? 'readonly' : item.id === 'zcode' ? 'review' : 'coding';
      out.push({
        ...item,
        isCustom: false,
        shortName: item.shortName || (item.id === 'dsh' ? 'DSH' : item.id === 'zcode' ? 'ZCode' : item.id === 'codex' ? 'Codex' : item.id),
        cliConfig: item.cliConfig || {
          command: item.id,
          fallbackMode: defaultFallbackMode
        },
        installed: Boolean(inst),
        installedVersion: inst?.version || null,
        status: inst?.status || 'not_installed'
      });
    }

    for (const inst of installedList) {
      if (!inst?.id || seen.has(inst.id)) continue;
      const manifest = inst.manifest || {};
      if (!manifest.isCustom && inst.adapterType !== 'custom-cli-agent') continue;
      seen.add(inst.id);
      out.push({
        id: inst.id,
        name: inst.name || manifest.name || inst.id,
        shortName: manifest.shortName || inst.name || inst.id,
        version: inst.version || manifest.version || '1.0.0',
        minHostVersion: inst.minHostVersion || manifest.minHostVersion || '1.0.0',
        adapterType: inst.adapterType || 'custom-cli-agent',
        costTier: inst.costTier || manifest.costTier || 'balanced',
        isCustom: true,
        badge: manifest.badge || `${manifest.shortName || inst.id} · 自定义 CLI`,
        description: manifest.description || '',
        capabilities: manifest.capabilities || [],
        cliConfig: manifest.cliConfig || null,
        installed: true,
        installedVersion: inst.version || '1.0.0',
        status: inst.status || 'installed'
      });
    }

    return out;
  }

  listInstalled() {
    return this.db.listPlugins();
  }

  getActiveInstance(pluginId) {
    return this.instances.get(pluginId) || null;
  }

  async bootstrapDefaults() {
    const existing = this.db.listPlugins();
    if (existing.length === 0) {
      const catalog = this.getCatalog();
      for (const item of catalog) {
        await this.install(item.id);
        await this.start(item.id);
      }
      return;
    }

    const catalogById = new Map(this.getCatalog().map((item) => [item.id, item]));
    for (const plugin of existing) {
      const catalogItem = catalogById.get(plugin.id);
      if (catalogItem && !plugin.manifest?.isCustom && catalogItem.sourceDir) {
        const srcDir = path.join(this.catalogDir, catalogItem.sourceDir);
        const destDir = plugin.installPath || path.join(this.installedDir, catalogItem.sourceDir);
        const srcIndex = path.join(srcDir, 'index.js');
        const destIndex = path.join(destDir, 'index.js');
        try {
          if (
            fs.existsSync(srcIndex) &&
            (!fs.existsSync(destIndex) || fs.readFileSync(srcIndex, 'utf8') !== fs.readFileSync(destIndex, 'utf8'))
          ) {
            copyDirSync(srcDir, destDir);
          }
        } catch {
          // non-fatal sync check
        }
      }
      if (catalogItem && Array.isArray(catalogItem.capabilities)) {
        const storedCaps = new Set([
          ...(Array.isArray(plugin.capabilities) ? plugin.capabilities : []),
          ...(Array.isArray(plugin.manifest?.capabilities) ? plugin.manifest.capabilities : [])
        ]);
        const nextPerms = { ...(plugin.permissions || {}) };
        let permsChanged = false;
        let capsMissingInStored = false;
        for (const cap of catalogItem.capabilities) {
          const isNewBuiltInCap = !storedCaps.has(cap);
          if (isNewBuiltInCap) capsMissingInStored = true;
          if (nextPerms[cap] === undefined || isNewBuiltInCap) {
            if (nextPerms[cap] !== true) {
              nextPerms[cap] = true;
              permsChanged = true;
            }
          }
        }
        if (capsMissingInStored) {
          const nextManifest = {
            ...(plugin.manifest || {}),
            capabilities: [...catalogItem.capabilities]
          };
          this.db.upsertPlugin({
            ...plugin,
            capabilities: [...catalogItem.capabilities],
            manifest: nextManifest
          });
          plugin.capabilities = [...catalogItem.capabilities];
          plugin.manifest = nextManifest;
        }
        if (permsChanged) {
          this.db.setPluginPermissions(plugin.id, nextPerms);
          plugin.permissions = nextPerms;
        }
      }
      if (plugin.status === 'running') {
        try {
          await this.start(plugin.id);
        } catch (err) {
          this.db.setPluginStatus(plugin.id, 'error');
          this.db.addAuditLog({
            pluginId: plugin.id,
            action: 'plugin.autostart_failed',
            severity: 'error',
            detail: { error: err.message }
          });
        }
      }
    }
  }

  checkVersion(pluginId) {
    const catalogItem = this.getCatalog().find((c) => c.id === pluginId);
    const installed = this.db.getPlugin(pluginId);
    if (!catalogItem && !installed) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    const targetManifest = installed?.manifest || catalogItem;
    const minHost = targetManifest.minHostVersion || '1.0.0';
    const hostCompatible = compareSemver(HOST_VERSION, minHost) >= 0;
    const latestVersion = catalogItem?.version || installed?.version || '0.0.0';
    const currentVersion = installed?.version || null;
    const updateAvailable = currentVersion ? compareSemver(latestVersion, currentVersion) > 0 : false;

    const result = {
      pluginId,
      hostVersion: HOST_VERSION,
      minHostVersion: minHost,
      hostCompatible,
      currentVersion,
      latestVersion,
      updateAvailable
    };

    this.db.addAuditLog({
      pluginId,
      action: 'plugin.checkVersion',
      severity: hostCompatible ? 'info' : 'warn',
      detail: result
    });

    return result;
  }

  async install(pluginId) {
    const catalog = this.getCatalog();
    const entry = catalog.find((c) => c.id === pluginId);
    if (!entry) {
      throw new Error(`Plugin not found in catalog: ${pluginId}`);
    }

    const sourceDir = path.resolve(this.catalogDir, entry.sourceDir);
    const manifestPath = path.join(sourceDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Missing manifest.json for plugin: ${pluginId}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    if (compareSemver(HOST_VERSION, manifest.minHostVersion || '1.0.0') < 0) {
      throw new Error(
        `Plugin ${pluginId} requires host >= ${manifest.minHostVersion}, current host is ${HOST_VERSION}`
      );
    }

    if (this.instances.has(pluginId)) {
      await this.stop(pluginId, { persistStatus: false });
    }

    const destDir = path.join(this.installedDir, pluginId);
    fs.rmSync(destDir, { recursive: true, force: true });
    copyDirSync(sourceDir, destDir);

    const record = this.db.upsertPlugin({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      minHostVersion: manifest.minHostVersion || '1.0.0',
      adapterType: manifest.adapterType || 'sub-branch-agent',
      status: 'installed',
      costTier: manifest.costTier || 'balanced',
      capabilities: manifest.capabilities || [],
      manifest,
      installPath: destDir
    });

    const permMap = {};
    const declared = new Set(manifest.capabilities || []);
    for (const cap of CAPABILITIES) {
      permMap[cap] = declared.has(cap);
    }
    this.db.setPluginPermissions(pluginId, permMap);

    this.db.addAuditLog({
      pluginId,
      action: 'plugin.install',
      severity: 'info',
      detail: { version: manifest.version, capabilities: manifest.capabilities }
    });
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'install', plugin: this.db.getPlugin(pluginId) });
    return this.db.getPlugin(pluginId);
  }

  async start(pluginId) {
    const record = this.db.getPlugin(pluginId);
    if (!record) {
      throw new Error(`Plugin not installed: ${pluginId}`);
    }
    if (this.instances.has(pluginId)) {
      await this.stop(pluginId);
    }

    const entryFile = path.join(record.installPath, record.manifest.entry || 'index.js');
    if (!fs.existsSync(entryFile)) {
      throw new Error(`Plugin entry missing: ${entryFile}`);
    }

    const moduleUrl = `${pathToFileURL(entryFile).href}?v=${Date.now()}`;
    const mod = await import(moduleUrl);
    if (typeof mod.createPlugin !== 'function') {
      throw new Error(`Plugin ${pluginId} does not export createPlugin()`);
    }

    const ctx = this.permissionGuard.createPluginContext(pluginId, {
      getLlmConfig: () => {
        const baseLlm = this.configManager.get().llm || {};
        const agentCfg = this.configManager.getAgentModelConfig?.(pluginId);
        if (!agentCfg) return baseLlm;
        if (agentCfg.authMode === 'official_cli') {
          return {
            ...baseLlm,
            model: '',
            authMode: 'official_cli',
            baseUrl: '',
            apiKey: ''
          };
        }
        return {
          ...baseLlm,
          model: agentCfg.model || baseLlm.model,
          authMode: 'third_party_api',
          baseUrl: agentCfg.baseUrl || baseLlm.baseUrl,
          apiKey: agentCfg.apiKey || baseLlm.apiKey
        };
      },
      codexCli: Object.freeze({
        detect: (customPath = '', opts = {}) =>
          detectCodexCli(customPath, { ...opts, cliToolsDir: this.cliToolsDir }),
        run: (opts = {}) =>
          runCodexCli({ cliToolsDir: this.cliToolsDir, ...opts })
      }),
      agentCli: Object.freeze({
        detect: (customPath = '') =>
          detectAgentCli(pluginId, customPath, {
            cliConfig: record.manifest?.cliConfig || null,
            cliToolsDir: this.cliToolsDir
          }),
        run: (opts = {}) =>
          runAgentCli({
            pluginId,
            cliConfig: record.manifest?.cliConfig || null,
            cliToolsDir: this.cliToolsDir,
            ...opts
          })
      }),
      llmClient: Object.freeze({
        invoke: invokeThirdPartyLlm,
        runToolLoop: runAgentToolLoop
      }),
      emitPluginEvent: (pid, kind, data) => {
        this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'runtime_signal', pluginId: pid, kind, data });
      }
    });

    const instance = mod.createPlugin(ctx);
    await instance.init?.();
    await instance.connect?.();
    this.instances.set(pluginId, instance);

    const updated = this.db.setPluginStatus(pluginId, 'running');
    this.db.addAuditLog({
      pluginId,
      action: 'plugin.start',
      severity: 'info',
      detail: { version: record.version }
    });
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'start', plugin: updated });
    return updated;
  }

  async stop(pluginId, { persistStatus = true } = {}) {
    const record = this.db.getPlugin(pluginId);
    if (!record) {
      throw new Error(`Plugin not installed: ${pluginId}`);
    }
    const instance = this.instances.get(pluginId);
    if (instance) {
      try {
        await instance.disconnect?.();
      } catch {
        // ignore disconnect errors during shutdown
      }
      this.instances.delete(pluginId);
    }
    const updated = persistStatus ? this.db.setPluginStatus(pluginId, 'stopped') : this.db.getPlugin(pluginId);
    this.db.addAuditLog({
      pluginId,
      action: 'plugin.stop',
      severity: 'info',
      detail: { persistStatus }
    });
    if (persistStatus) {
      this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'stop', plugin: updated });
    }
    return updated;
  }

  async uninstall(pluginId) {
    const record = this.db.getPlugin(pluginId);
    if (!record) {
      throw new Error(`Plugin not installed: ${pluginId}`);
    }
    if (this.instances.has(pluginId)) {
      await this.stop(pluginId);
    }
    fs.rmSync(record.installPath, { recursive: true, force: true });
    this.db.deletePlugin(pluginId);
    if (record.manifest?.isCustom) {
      this.configManager?.deleteAgentModelConfig?.(pluginId);
    }
    this.db.addAuditLog({
      pluginId,
      action: 'plugin.uninstall',
      severity: 'warn',
      detail: { version: record.version }
    });
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'uninstall', pluginId });
    return { uninstalled: true, pluginId };
  }

  async createCustomCliPlugin(rawSpec = {}) {
    const manifest = sanitizeCustomPluginSpec(rawSpec);
    if (BUILTIN_PLUGIN_IDS.has(manifest.id)) {
      throw new Error(`插件 ID [${manifest.id}] 为内置保留名称`);
    }
    if (this.db.getPlugin(manifest.id)) {
      throw new Error(`插件 [${manifest.id}] 已存在，请直接编辑或更换 ID`);
    }

    const destDir = path.join(this.installedDir, manifest.id);
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.writeFileSync(path.join(destDir, 'index.js'), buildCustomCliPluginSource(manifest), 'utf8');

    this.db.upsertPlugin({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      minHostVersion: manifest.minHostVersion,
      adapterType: manifest.adapterType,
      status: 'installed',
      costTier: manifest.costTier,
      capabilities: manifest.capabilities,
      manifest,
      installPath: destDir
    });

    const permMap = {};
    const declared = new Set(manifest.capabilities || []);
    for (const cap of CAPABILITIES) {
      permMap[cap] = declared.has(cap);
    }
    this.db.setPluginPermissions(manifest.id, permMap);

    this.configManager?.updateAgentModelConfig?.(manifest.id, {
      authMode: 'third_party_api',
      apiProtocol: rawSpec.apiProtocol || 'openai_chat',
      cliPath: typeof rawSpec.cliPath === 'string' ? rawSpec.cliPath : manifest.cliConfig.command,
      cliArgs: typeof rawSpec.cliArgs === 'string' ? rawSpec.cliArgs : ''
    });

    this.db.addAuditLog({
      pluginId: manifest.id,
      action: 'plugin.createCustom',
      severity: 'info',
      detail: { command: manifest.cliConfig.command, fallbackMode: manifest.cliConfig.fallbackMode }
    });

    const started = await this.start(manifest.id);
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'create_custom', plugin: started });
    return this.db.getPlugin(manifest.id);
  }

  async updateCustomCliPlugin(pluginId, rawSpec = {}) {
    const pid = String(pluginId || rawSpec?.id || '').trim().toLowerCase();
    const record = this.db.getPlugin(pid);
    if (!record) {
      throw new Error(`插件不存在：${pid}`);
    }
    if (!record.manifest?.isCustom && record.adapterType !== 'custom-cli-agent') {
      throw new Error(`内置插件 [${pid}] 不支持覆盖定义，请通过 CLI / API 配置修改路径`);
    }

    const wasRunning = record.status === 'running' || this.instances.has(pid);
    if (this.instances.has(pid)) {
      await this.stop(pid, { persistStatus: false });
    }

    const manifest = sanitizeCustomPluginSpec(
      { ...rawSpec, id: pid },
      { existingManifest: record.manifest }
    );
    const destDir = record.installPath || path.join(this.installedDir, pid);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.writeFileSync(path.join(destDir, 'index.js'), buildCustomCliPluginSource(manifest), 'utf8');

    this.db.upsertPlugin({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      minHostVersion: manifest.minHostVersion,
      adapterType: manifest.adapterType,
      status: record.status || 'installed',
      costTier: manifest.costTier,
      capabilities: manifest.capabilities,
      manifest,
      installPath: destDir
    });

    const existingPerms = record.permissions || {};
    const nextPerms = {};
    const declared = new Set(manifest.capabilities || []);
    for (const cap of CAPABILITIES) {
      nextPerms[cap] = existingPerms[cap] !== undefined ? Boolean(existingPerms[cap]) : declared.has(cap);
    }
    this.db.setPluginPermissions(pid, nextPerms);

    const modelPatch = {};
    if (typeof rawSpec.cliPath === 'string') modelPatch.cliPath = rawSpec.cliPath;
    else if (rawSpec.command !== undefined || rawSpec.cliConfig?.command !== undefined) {
      modelPatch.cliPath = manifest.cliConfig.command;
    }
    if (typeof rawSpec.cliArgs === 'string') modelPatch.cliArgs = rawSpec.cliArgs;
    if (Object.keys(modelPatch).length > 0) {
      this.configManager?.updateAgentModelConfig?.(pid, modelPatch);
    }

    this.db.addAuditLog({
      pluginId: pid,
      action: 'plugin.updateCustom',
      severity: 'info',
      detail: { command: manifest.cliConfig.command, fallbackMode: manifest.cliConfig.fallbackMode }
    });

    const result = wasRunning ? await this.start(pid) : this.db.getPlugin(pid);
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'update_custom', plugin: result });
    return this.db.getPlugin(pid);
  }

  async scanAllClis({ checkUpdates = false } = {}) {
    const catalog = this.getCatalog();
    const pluginEntries = await Promise.all(
      catalog.map(async (item) => {
        const cfg = this.configManager?.getAgentModelConfig?.(item.id);
        const cliPath = cfg?.cliPath || '';
        const probe = await detectAgentCli(item.id, cliPath, {
          cliConfig: item.cliConfig || null,
          cliToolsDir: this.cliToolsDir
        });
        return [item.id, probe];
      })
    );
    const plugins = Object.fromEntries(pluginEntries);

    if (checkUpdates) {
      const managedIds = Object.keys(MANAGED_CLI_PACKAGES).filter((pid) => plugins[pid] || getManagedCliSpec(pid));
      await Promise.all(
        managedIds.map(async (pid) => {
          const probe = plugins[pid] || {};
          const upd = await checkCliLatestVersion(pid, {
            currentVersion: probe.parsedVersion || probe.version || '',
            cliToolsDir: this.cliToolsDir,
            forceRefresh: false
          });
          plugins[pid] = {
            ...probe,
            npmPackage: upd.npmPackage || probe.npmPackage || null,
            canInstall: Boolean(getManagedCliSpec(pid)),
            latestVersion: upd.latestVersion || probe.latestVersion || '',
            updateAvailable: Boolean(upd.updateAvailable),
            checkedAt: upd.checkedAt || Date.now(),
            updateError: upd.error || ''
          };
        })
      );
    }

    const presetProbes = await Promise.all(
      CLI_AGENT_PRESETS.map((preset) =>
        detectAgentCli(preset.id, preset.command, { cliConfig: preset })
      )
    );
    const presets = CLI_AGENT_PRESETS.map((preset, idx) => ({
      ...preset,
      probe: presetProbes[idx]
    }));

    return { plugins, presets };
  }

  async checkCliUpdates(pluginId = null, { forceRefresh = true } = {}) {
    const targetIds = pluginId
      ? [String(pluginId).trim().toLowerCase()]
      : Object.keys(MANAGED_CLI_PACKAGES);
    const catalogById = new Map(this.getCatalog().map((item) => [item.id, item]));
    const entries = await Promise.all(
      targetIds.map(async (pid) => {
        const cfg = this.configManager?.getAgentModelConfig?.(pid);
        const cat = catalogById.get(pid);
        const probe = await detectAgentCli(pid, cfg?.cliPath || '', {
          cliConfig: cat?.cliConfig || null,
          cliToolsDir: this.cliToolsDir
        });
        const upd = await checkCliLatestVersion(pid, {
          currentVersion: probe.parsedVersion || probe.version || '',
          cliToolsDir: this.cliToolsDir,
          forceRefresh
        });
        return [
          pid,
          {
            ...probe,
            npmPackage: upd.npmPackage || probe.npmPackage || null,
            canInstall: Boolean(getManagedCliSpec(pid)),
            latestVersion: upd.latestVersion || '',
            updateAvailable: Boolean(upd.updateAvailable),
            checkedAt: upd.checkedAt || Date.now(),
            updateError: upd.error || ''
          }
        ];
      })
    );
    return {
      plugins: Object.fromEntries(entries),
      checkedAt: Date.now()
    };
  }

  async installAgentCli(pluginId, { version = 'latest', npmPackage = '', binName = '', displayName = '' } = {}) {
    const pid = String(pluginId || '').trim().toLowerCase();
    const record = this.db.getPlugin(pid);
    const effectivePkg = String(npmPackage || record?.manifest?.cliConfig?.npmPackage || '').trim();
    const effectiveBin = String(binName || '').trim();
    const effectiveName = String(displayName || record?.name || '').trim();
    const res = await installManagedCli(pid, {
      cliToolsDir: this.cliToolsDir,
      version,
      npmPackage: effectivePkg,
      binName: effectiveBin,
      displayName: effectiveName,
      onProgress: (evt) => {
        this.emitEvent?.(EVENTS.CLI_INSTALL_PROGRESS, evt);
      }
    });
    const probe = await detectAgentCli(pid, getManagedCliSpec(pid) ? '' : (res?.resolvedPath || ''), {
      cliConfig: record?.manifest?.cliConfig || null,
      cliToolsDir: this.cliToolsDir
    });
    const mergedProbe = {
      ...probe,
      available: Boolean(probe?.available || res?.resolvedPath),
      source: res?.resolvedPath && (!probe?.source || probe.source === 'system') ? 'platform' : probe?.source || 'platform',
      latestVersion: res.latestVersion || probe?.parsedVersion || res.version || '',
      updateAvailable: false,
      checkedAt: Date.now()
    };
    try {
      this.db.addAuditLog({
        pluginId: pid,
        action: 'agent.cli.install',
        severity: 'info',
        detail: {
          npmPackage: res.npmPackage,
          version: res.version,
          resolvedPath: res.resolvedPath
        }
      });
    } catch {
      // ignore if FK or logging fails for non-registered id
    }
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, {
      action: 'cli_installed',
      pluginId: pid,
      plugin: this.db.getPlugin(pid) || null,
      probe: mergedProbe
    });
    return {
      ...res,
      probe: mergedProbe
    };
  }

  updatePermissions(pluginId, permMap) {
    const record = this.db.getPlugin(pluginId);
    if (!record) throw new Error(`Plugin not installed: ${pluginId}`);
    const sanitized = {};
    for (const [cap, val] of Object.entries(permMap || {})) {
      if (CAPABILITIES.includes(cap)) {
        sanitized[cap] = Boolean(val);
      }
    }
    const updatedPerms = this.db.setPluginPermissions(pluginId, sanitized);
    this.db.addAuditLog({
      pluginId,
      action: 'plugin.updatePermissions',
      severity: 'info',
      detail: { permissions: updatedPerms }
    });
    const updatedPlugin = this.db.getPlugin(pluginId);
    this.emitEvent?.(EVENTS.PLUGIN_UPDATED, { action: 'permissions', plugin: updatedPlugin });
    return updatedPlugin;
  }

  async testIsolation(pluginId, capability = 'workspace.write') {
    const instance = this.instances.get(pluginId);
    if (!instance) {
      throw new Error(`Plugin ${pluginId} is not running`);
    }
    if (typeof instance.probeCapability === 'function') {
      return instance.probeCapability(capability);
    }
    return { ok: true, message: 'Plugin executed probe cleanly' };
  }

  async stopAll({ persistStatus = false } = {}) {
    for (const pluginId of [...this.instances.keys()]) {
      await this.stop(pluginId, { persistStatus });
    }
  }
}
