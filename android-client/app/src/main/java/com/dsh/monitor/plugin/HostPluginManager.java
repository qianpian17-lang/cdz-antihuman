package com.dsh.monitor.plugin;

import com.dsh.monitor.data.DataRepository;
import com.dsh.monitor.network.WssClientManager;

import org.json.JSONObject;

/**
 * Java Host Plugin Manager coordinating lifecycle & permission checks with the PC IDE Master.
 */
public class HostPluginManager {
    private final DataRepository repository;
    private final WssClientManager wssClient;

    public HostPluginManager(DataRepository repository, WssClientManager wssClient) {
        this.repository = repository;
        this.wssClient = wssClient;
    }

    public void dispatchLifecycleAction(String reqId, String action, JSONObject payload) {
        JSONObject safePayload = payload != null ? payload : new JSONObject();
        String pluginId = safePayload.optString("pluginId", "");
        repository.addAuditLog(wssClient.getActiveNodeId(), pluginId, "android." + action, "info", safePayload.toString());
        wssClient.sendRpc(reqId, action, safePayload);
    }
}
