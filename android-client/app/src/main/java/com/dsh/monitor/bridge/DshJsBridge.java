package com.dsh.monitor.bridge;

import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import com.dsh.monitor.data.DataRepository;
import com.dsh.monitor.network.WssClientManager;
import com.dsh.monitor.plugin.HostPluginManager;

import org.json.JSONObject;

/**
 * JavaScript Bridge exposing Keystore-backed node persistence, salted user auth,
 * host plugin lifecycle dispatch, and encrypted WSS RPC to WebView frontend.
 */
public class DshJsBridge implements WssClientManager.Listener {
    private final WebView webView;
    private final DataRepository repository;
    private final WssClientManager wssClient;
    private final HostPluginManager pluginManager;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean destroyed = false;

    public DshJsBridge(WebView webView, DataRepository repository) {
        this.webView = webView;
        this.repository = repository;
        this.wssClient = new WssClientManager(repository, this);
        this.pluginManager = new HostPluginManager(repository, wssClient);
    }

    @JavascriptInterface
    public String loginUser(String username, String password) {
        try {
            boolean ok = repository.verifyUser(username, password);
            JSONObject res = new JSONObject();
            res.put("ok", ok);
            if (ok) res.put("username", username);
            else res.put("error", "用户名或密码错误（默认 admin / admin123）");
            return res.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":" + JSONObject.quote(e.getMessage()) + "}";
        }
    }

    @JavascriptInterface
    public String registerUser(String username, String password) {
        try {
            boolean ok = repository.registerUser(username, password);
            JSONObject res = new JSONObject();
            res.put("ok", ok);
            if (ok) res.put("username", username);
            else res.put("error", "账号已存在");
            return res.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":" + JSONObject.quote(e.getMessage()) + "}";
        }
    }

    @JavascriptInterface
    public String listNodes() {
        try {
            return repository.listNodes().toString();
        } catch (Exception e) {
            return "[]";
        }
    }

    @JavascriptInterface
    public String saveNode(String nodeJsonStr) {
        try {
            JSONObject saved = repository.saveNode(new JSONObject(nodeJsonStr));
            return saved.toString();
        } catch (Exception e) {
            return "{\"error\":" + JSONObject.quote(e.getMessage()) + "}";
        }
    }

    @JavascriptInterface
    public String deleteNode(String nodeId) {
        repository.deleteNode(nodeId);
        return "{\"ok\":true}";
    }

    @JavascriptInterface
    public String connectNode(String nodeId) {
        try {
            JSONObject node = repository.getNodeWithDecryptedToken(nodeId);
            if (node == null) {
                return "{\"ok\":false,\"error\":\"节点不存在\"}";
            }
            wssClient.connect(node);
            return "{\"ok\":true}";
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":" + JSONObject.quote(e.getMessage()) + "}";
        }
    }

    @JavascriptInterface
    public String disconnectNode() {
        wssClient.disconnect();
        return "{\"ok\":true}";
    }

    @JavascriptInterface
    public void sendRpcAsync(String reqId, String action, String payloadJson) {
        try {
            JSONObject payload = (payloadJson == null || payloadJson.isEmpty())
                    ? new JSONObject()
                    : new JSONObject(payloadJson);
            if (action.startsWith("plugin.")) {
                pluginManager.dispatchLifecycleAction(reqId, action, payload);
            } else {
                wssClient.sendRpc(reqId, action, payload);
            }
        } catch (Exception e) {
            try {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", new JSONObject().put("message", e.getMessage()));
                onRpcResponse(reqId, err);
            } catch (Exception ignored) {}
        }
    }

    @Override
    public void onConnectionStateChanged(JSONObject state) {
        evalJs("window.__dshNativeBridge && window.__dshNativeBridge.onConnectionState(" + JSONObject.quote(state.toString()) + ")");
    }

    @Override
    public void onEventReceived(JSONObject eventEnvelope) {
        evalJs("window.__dshNativeBridge && window.__dshNativeBridge.onEvent(" + JSONObject.quote(eventEnvelope.toString()) + ")");
    }

    @Override
    public void onRpcResponse(String reqId, JSONObject resultEnvelope) {
        evalJs("window.__dshNativeRpcDone && window.__dshNativeRpcDone("
                + JSONObject.quote(reqId) + ","
                + JSONObject.quote(resultEnvelope.toString()) + ")");
    }

    private void evalJs(String script) {
        if (destroyed) return;
        mainHandler.post(() -> {
            if (!destroyed && webView != null) {
                webView.evaluateJavascript(script, null);
            }
        });
    }

    public void shutdown() {
        destroyed = true;
        mainHandler.removeCallbacksAndMessages(null);
        wssClient.disconnect();
    }
}
