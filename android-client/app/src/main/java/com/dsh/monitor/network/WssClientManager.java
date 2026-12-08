package com.dsh.monitor.network;

import android.os.Handler;
import android.os.Looper;

import com.dsh.monitor.data.DataRepository;
import com.dsh.monitor.security.TofuTlsHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/**
 * Manages encrypted WSS / Relay WebSocket connection, Token handshake,
 * exponential-backoff reconnect, heartbeat ping/pong, and seq cursor catch-up.
 */
public class WssClientManager {
    public interface Listener {
        void onConnectionStateChanged(JSONObject state);
        void onEventReceived(JSONObject eventEnvelope);
        void onRpcResponse(String reqId, JSONObject resultEnvelope);
    }

    private final DataRepository repository;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, String> pendingSyncRequests = new ConcurrentHashMap<>();
    private final OkHttpClient baseClient = new OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build();

    private WebSocket webSocket;
    private JSONObject activeNode;
    private volatile boolean connected = false;
    private volatile boolean manualDisconnect = false;
    private int reconnectAttempt = 0;
    private long lastSeq = 0;
    private long lastPingSentAt = 0;
    private int lastRttMs = 0;
    private Runnable reconnectRunnable;
    private Runnable pingRunnable;

    public WssClientManager(DataRepository repository, Listener listener) {
        this.repository = repository;
        this.listener = listener;
    }

    public synchronized void connect(JSONObject node) {
        this.activeNode = node;
        this.manualDisconnect = false;
        this.reconnectAttempt = 0;
        openSocket(node);
    }

    public synchronized String getActiveNodeId() {
        return activeNode != null ? activeNode.optString("id", "active-node") : "active-node";
    }

    public synchronized void disconnect() {
        this.manualDisconnect = true;
        cancelTimers();
        pendingSyncRequests.clear();
        if (webSocket != null) {
            WebSocket prev = webSocket;
            webSocket = null;
            prev.close(1000, "User disconnect");
        }
        connected = false;
        emitState(false, "disconnected", null);
    }

    private void cancelTimers() {
        if (reconnectRunnable != null) {
            mainHandler.removeCallbacks(reconnectRunnable);
            reconnectRunnable = null;
        }
        if (pingRunnable != null) {
            mainHandler.removeCallbacks(pingRunnable);
            pingRunnable = null;
        }
    }

    private synchronized void openSocket(JSONObject node) {
        cancelTimers();
        if (webSocket != null) {
            WebSocket prev = webSocket;
            webSocket = null;
            prev.cancel();
        }
        connected = false;
        emitState(false, "connecting", null);

        final String nodeId = node.optString("id", "local-pc-ide");
        final String relayNodeId = node.optString("relayNodeId", "").isEmpty()
                ? nodeId
                : node.optString("relayNodeId", nodeId);
        final String expectedFp = node.optString("certFingerprint", "");
        final boolean useRelay = node.optBoolean("useRelay", false);
        final String relayUrl = node.optString("relayUrl", "");
        final String wsUrl = node.optString("wsUrl", "");
        final String token = node.optString("token", "");

        String targetUrl = wsUrl;
        if (useRelay && !relayUrl.isEmpty()) {
            try {
                targetUrl = relayUrl.replaceAll("/+$", "")
                        + "/?role=client&nodeId=" + URLEncoder.encode(relayNodeId, StandardCharsets.UTF_8.name())
                        + "&secret=" + URLEncoder.encode(node.optString("relaySecret", ""), StandardCharsets.UTF_8.name());
            } catch (Exception ignored) {
                targetUrl = wsUrl;
            }
        }

        OkHttpClient.Builder clientBuilder = baseClient.newBuilder();

        TofuTlsHelper.configureTofu(clientBuilder, expectedFp, fp -> {
            repository.updateNodeFingerprint(nodeId, fp);
            try {
                node.put("certFingerprint", fp);
            } catch (Exception ignored) {}
        });

        OkHttpClient client = clientBuilder.build();
        Request request = new Request.Builder().url(targetUrl).build();

        webSocket = client.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket ws, Response response) {
                if (ws != WssClientManager.this.webSocket) return;
                try {
                    JSONObject auth = new JSONObject();
                    auth.put("type", "auth");
                    auth.put("token", token);
                    auth.put("clientKind", "android-host");
                    ws.send(auth.toString());
                } catch (Exception ignored) {}
            }

            @Override
            public void onMessage(WebSocket ws, String text) {
                if (ws != WssClientManager.this.webSocket) return;
                handleIncoming(text);
            }

            @Override
            public void onClosing(WebSocket ws, int code, String reason) {
                ws.close(1000, null);
            }

            @Override
            public void onClosed(WebSocket ws, int code, String reason) {
                if (ws != WssClientManager.this.webSocket) return;
                WssClientManager.this.webSocket = null;
                handleDisconnect(reason);
            }

            @Override
            public void onFailure(WebSocket ws, Throwable t, Response response) {
                if (ws != WssClientManager.this.webSocket) return;
                WssClientManager.this.webSocket = null;
                handleDisconnect(t != null ? t.getMessage() : "Connection failure");
            }
        });
    }

    private void handleIncoming(String text) {
        try {
            JSONObject msg = new JSONObject(text);
            String type = msg.optString("type", "");
            switch (type) {
                case "auth_ok":
                    connected = true;
                    reconnectAttempt = 0;
                    long serverSeq = msg.optLong("latestEventSeq", 0);
                    emitState(true, "connected", null);
                    startHeartbeat();
                    if (lastSeq > 0 && serverSeq > lastSeq) {
                        requestSyncSince(lastSeq);
                    } else {
                        lastSeq = serverSeq;
                    }
                    break;
                case "auth_err":
                    connected = false;
                    manualDisconnect = true;
                    emitState(false, "auth_failed", msg.optString("message", "Token 认证失败"));
                    break;
                case "pong":
                    if (lastPingSentAt > 0) {
                        lastRttMs = (int) Math.max(1, System.currentTimeMillis() - lastPingSentAt);
                        emitState(true, "connected", null);
                    }
                    break;
                case "res":
                    String id = msg.optString("id", "");
                    if (pendingSyncRequests.remove(id) != null) {
                        if (msg.optBoolean("ok", false)) {
                            JSONObject data = msg.optJSONObject("data");
                            if (data != null) {
                                JSONArray events = data.optJSONArray("events");
                                if (events != null) {
                                    for (int i = 0; i < events.length(); i++) {
                                        JSONObject ev = events.getJSONObject(i);
                                        lastSeq = Math.max(lastSeq, ev.optLong("seq", 0));
                                        listener.onEventReceived(ev);
                                    }
                                }
                            }
                        }
                    } else {
                        listener.onRpcResponse(id, msg);
                    }
                    break;
                case "event":
                    long seq = msg.optLong("seq", 0);
                    if (seq > 0) lastSeq = Math.max(lastSeq, seq);
                    listener.onEventReceived(msg);
                    break;
                default:
                    break;
            }
        } catch (Exception ignored) {}
    }

    private void requestSyncSince(long sinceSeq) {
        try {
            String reqId = "sync-" + System.currentTimeMillis();
            pendingSyncRequests.put(reqId, "1");
            JSONObject payload = new JSONObject();
            payload.put("lastSeq", sinceSeq);
            sendRpc(reqId, "connection.syncSince", payload);
        } catch (Exception ignored) {}
    }

    private void startHeartbeat() {
        cancelTimers();
        pingRunnable = new Runnable() {
            @Override
            public void run() {
                WebSocket currentWs = webSocket;
                if (connected && currentWs != null) {
                    try {
                        lastPingSentAt = System.currentTimeMillis();
                        JSONObject ping = new JSONObject();
                        ping.put("type", "ping");
                        ping.put("ts", lastPingSentAt);
                        ping.put("rttMs", lastRttMs);
                        currentWs.send(ping.toString());
                    } catch (Exception ignored) {}
                    mainHandler.postDelayed(this, 10_000L);
                }
            }
        };
        mainHandler.postDelayed(pingRunnable, 10_000L);
    }

    private synchronized void handleDisconnect(String error) {
        connected = false;
        cancelTimers();
        if (manualDisconnect || activeNode == null) {
            emitState(false, "disconnected", error);
            return;
        }
        long delayMs = Math.min(30_000L, 1000L * (1L << Math.min(5, reconnectAttempt)));
        reconnectAttempt++;
        emitState(false, "reconnecting", error, (int) (delayMs / 1000L));
        reconnectRunnable = () -> {
            if (!manualDisconnect && activeNode != null) {
                openSocket(activeNode);
            }
        };
        mainHandler.postDelayed(reconnectRunnable, delayMs);
    }

    public void sendRpc(String reqId, String action, JSONObject payload) {
        if (!connected || webSocket == null) {
            try {
                JSONObject errEnv = new JSONObject();
                errEnv.put("ok", false);
                errEnv.put("error", new JSONObject().put("message", "未连接电脑 IDE 节点"));
                listener.onRpcResponse(reqId, errEnv);
            } catch (Exception ignored) {}
            return;
        }
        try {
            JSONObject req = new JSONObject();
            req.put("type", "req");
            req.put("id", reqId);
            req.put("action", action);
            req.put("payload", payload != null ? payload : new JSONObject());
            req.put("ts", System.currentTimeMillis());
            webSocket.send(req.toString());
        } catch (Exception e) {
            try {
                JSONObject errEnv = new JSONObject();
                errEnv.put("ok", false);
                errEnv.put("error", new JSONObject().put("message", e.getMessage()));
                listener.onRpcResponse(reqId, errEnv);
            } catch (Exception ignored) {}
        }
    }

    private void emitState(boolean isConnected, String status, String error) {
        emitState(isConnected, status, error, 0);
    }

    private void emitState(boolean isConnected, String status, String error, int retryInSec) {
        try {
            JSONObject obj = new JSONObject();
            obj.put("connected", isConnected);
            obj.put("status", status);
            obj.put("rttMs", lastRttMs);
            if (retryInSec > 0) obj.put("retryInSec", retryInSec);
            if (error != null) obj.put("error", error);
            if (activeNode != null) obj.put("nodeName", activeNode.optString("name", "PC IDE"));
            listener.onConnectionStateChanged(obj);
        } catch (Exception ignored) {}
    }
}
