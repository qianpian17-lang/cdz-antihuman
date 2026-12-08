package com.dsh.monitor.data;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import com.dsh.monitor.security.KeystoreTokenCipher;
import com.dsh.monitor.security.PasswordHasher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.UUID;

/**
 * Repository coordinating SQLite persistence, Keystore token encryption, and LRU caching.
 */
public class DataRepository {
    private final AppDatabaseHelper dbHelper;
    private final KeystoreTokenCipher cipher;
    private final MemoryCache<JSONArray> listCache = new MemoryCache<>(64, 30_000L);

    public DataRepository(Context context) {
        this.dbHelper = new AppDatabaseHelper(context.getApplicationContext());
        this.cipher = new KeystoreTokenCipher();
        seedDefaultAdmin();
    }

    private void seedDefaultAdmin() {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        try (Cursor c = db.rawQuery("SELECT id FROM users WHERE username = ?", new String[]{"admin"})) {
            if (!c.moveToFirst()) {
                long now = System.currentTimeMillis();
                ContentValues cv = new ContentValues();
                cv.put("id", "user-admin");
                cv.put("username", "admin");
                cv.put("password_hash", PasswordHasher.hash("admin123"));
                cv.put("role", "owner");
                cv.put("created_at", now);
                cv.put("updated_at", now);
                db.insert("users", null, cv);
            }
        }
    }

    public boolean verifyUser(String username, String password) {
        SQLiteDatabase db = dbHelper.getReadableDatabase();
        try (Cursor c = db.rawQuery("SELECT password_hash FROM users WHERE username = ?", new String[]{username})) {
            if (!c.moveToFirst()) return false;
            return PasswordHasher.verify(password, c.getString(0));
        }
    }

    public boolean registerUser(String username, String password) {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        try (Cursor c = db.rawQuery("SELECT id FROM users WHERE username = ?", new String[]{username})) {
            if (c.moveToFirst()) return false;
        }
        long now = System.currentTimeMillis();
        ContentValues cv = new ContentValues();
        cv.put("id", "user-" + UUID.randomUUID().toString().substring(0, 8));
        cv.put("username", username);
        cv.put("password_hash", PasswordHasher.hash(password));
        cv.put("role", "operator");
        cv.put("created_at", now);
        cv.put("updated_at", now);
        db.insert("users", null, cv);
        return true;
    }

    public JSONObject saveNode(JSONObject nodeJson) throws Exception {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        String id = nodeJson.optString("id", "").trim();
        if (id.isEmpty()) id = "node-" + UUID.randomUUID().toString().substring(0, 8);
        String rawToken = nodeJson.optString("token", "");
        String encryptedToken = rawToken.isEmpty() ? "" : cipher.encrypt(rawToken);
        String rawRelaySecret = nodeJson.optString("relaySecret", "");
        String encryptedRelaySecret = rawRelaySecret.isEmpty() ? "" : cipher.encrypt(rawRelaySecret);

        boolean exists = false;
        try (Cursor c = db.rawQuery("SELECT 1 FROM nodes WHERE id = ?", new String[]{id})) {
            exists = c.moveToFirst();
        }

        ContentValues cv = new ContentValues();
        cv.put("name", nodeJson.optString("name", "PC IDE 节点"));
        cv.put("ws_url", nodeJson.optString("wsUrl", ""));
        cv.put("relay_url", nodeJson.optString("relayUrl", ""));
        cv.put("relay_node_id", nodeJson.optString("relayNodeId", ""));
        if (!encryptedRelaySecret.isEmpty()) {
            cv.put("relay_secret", encryptedRelaySecret);
        }
        cv.put("use_relay", nodeJson.optBoolean("useRelay", false) ? 1 : 0);
        cv.put("cert_fingerprint", nodeJson.optString("certFingerprint", ""));
        if (!encryptedToken.isEmpty()) {
            cv.put("token_encrypted", encryptedToken);
        }

        if (exists) {
            db.update("nodes", cv, "id = ?", new String[]{id});
        } else {
            cv.put("id", id);
            cv.put("user_id", "user-admin");
            cv.put("status", "offline");
            cv.put("created_at", System.currentTimeMillis());
            db.insertOrThrow("nodes", null, cv);
        }
        listCache.invalidate("nodes");

        JSONObject saved = new JSONObject(nodeJson.toString());
        saved.put("id", id);
        return saved;
    }

    public void updateNodeFingerprint(String nodeId, String sha256Fingerprint) {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("cert_fingerprint", sha256Fingerprint);
        db.update("nodes", cv, "id = ?", new String[]{nodeId});
        listCache.invalidate("nodes");
    }

    public JSONArray listNodes() throws Exception {
        JSONArray cached = listCache.get("nodes");
        if (cached != null) return cached;

        JSONArray arr = new JSONArray();
        SQLiteDatabase db = dbHelper.getReadableDatabase();
        try (Cursor c = db.rawQuery(
                "SELECT id, name, ws_url, relay_url, relay_node_id, use_relay, cert_fingerprint, status, last_rtt_ms FROM nodes ORDER BY created_at DESC",
                null
        )) {
            while (c.moveToNext()) {
                JSONObject obj = new JSONObject();
                obj.put("id", c.getString(0));
                obj.put("name", c.getString(1));
                obj.put("wsUrl", c.getString(2));
                obj.put("relayUrl", c.getString(3));
                obj.put("relayNodeId", c.getString(4) == null ? "" : c.getString(4));
                obj.put("useRelay", c.getInt(5) == 1);
                obj.put("certFingerprint", c.getString(6));
                obj.put("status", c.getString(7));
                obj.put("lastRttMs", c.getInt(8));
                arr.put(obj);
            }
        }
        listCache.put("nodes", arr);
        return arr;
    }

    public JSONObject getNodeWithDecryptedToken(String nodeId) throws Exception {
        SQLiteDatabase db = dbHelper.getReadableDatabase();
        try (Cursor c = db.rawQuery(
                "SELECT id, name, ws_url, relay_url, relay_node_id, relay_secret, use_relay, cert_fingerprint, token_encrypted FROM nodes WHERE id = ?",
                new String[]{nodeId}
        )) {
            if (!c.moveToFirst()) return null;
            JSONObject obj = new JSONObject();
            obj.put("id", c.getString(0));
            obj.put("name", c.getString(1));
            obj.put("wsUrl", c.getString(2));
            obj.put("relayUrl", c.getString(3));
            obj.put("relayNodeId", c.getString(4) == null ? "" : c.getString(4));
            String encRelaySecret = c.getString(5);
            obj.put("relaySecret", encRelaySecret == null || encRelaySecret.isEmpty() ? "" : cipher.decrypt(encRelaySecret));
            obj.put("useRelay", c.getInt(6) == 1);
            obj.put("certFingerprint", c.getString(7));
            String enc = c.getString(8);
            obj.put("token", enc == null || enc.isEmpty() ? "" : cipher.decrypt(enc));
            return obj;
        }
    }

    public void deleteNode(String nodeId) {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        db.delete("nodes", "id = ?", new String[]{nodeId});
        listCache.invalidate("nodes");
    }

    public void addAuditLog(String nodeId, String pluginId, String action, String severity, String detailJson) {
        SQLiteDatabase db = dbHelper.getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put("id", "audit-" + UUID.randomUUID().toString().substring(0, 8));
        cv.put("node_id", nodeId);
        cv.put("plugin_id", pluginId);
        cv.put("action", action);
        cv.put("severity", severity);
        cv.put("detail_json", detailJson);
        cv.put("created_at", System.currentTimeMillis());
        db.insert("audit_logs", null, cv);
    }
}
