package com.dsh.monitor.data;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

/**
 * Local SQLite persistence implementing all 8 core entities:
 * users, nodes, plugins, permissions, sessions, tasks, message_index, audit_logs.
 */
public class AppDatabaseHelper extends SQLiteOpenHelper {
    private static final String DB_NAME = "dsh_android_host.db";
    private static final int DB_VERSION = 2;

    public AppDatabaseHelper(Context context) {
        super(context, DB_NAME, null, DB_VERSION);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE IF NOT EXISTS users (" +
                "id TEXT PRIMARY KEY," +
                "username TEXT NOT NULL UNIQUE," +
                "password_hash TEXT NOT NULL," +
                "role TEXT NOT NULL DEFAULT 'operator'," +
                "created_at INTEGER NOT NULL," +
                "updated_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS nodes (" +
                "id TEXT PRIMARY KEY," +
                "user_id TEXT NOT NULL," +
                "name TEXT NOT NULL," +
                "ws_url TEXT NOT NULL," +
                "relay_url TEXT," +
                "relay_node_id TEXT," +
                "relay_secret TEXT," +
                "use_relay INTEGER NOT NULL DEFAULT 0," +
                "cert_fingerprint TEXT," +
                "token_encrypted TEXT," +
                "status TEXT NOT NULL DEFAULT 'offline'," +
                "last_rtt_ms INTEGER DEFAULT 0," +
                "last_seen_at INTEGER," +
                "created_at INTEGER NOT NULL," +
                "FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE)");

        db.execSQL("CREATE TABLE IF NOT EXISTS plugins (" +
                "id TEXT PRIMARY KEY," +
                "name TEXT NOT NULL," +
                "version TEXT NOT NULL," +
                "min_host_version TEXT NOT NULL," +
                "adapter_type TEXT NOT NULL," +
                "status TEXT NOT NULL," +
                "manifest_json TEXT," +
                "updated_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS permissions (" +
                "id TEXT PRIMARY KEY," +
                "plugin_id TEXT NOT NULL," +
                "capability TEXT NOT NULL," +
                "granted INTEGER NOT NULL DEFAULT 1," +
                "updated_at INTEGER NOT NULL," +
                "UNIQUE(plugin_id, capability)," +
                "FOREIGN KEY(plugin_id) REFERENCES plugins(id) ON DELETE CASCADE)");

        db.execSQL("CREATE TABLE IF NOT EXISTS sessions (" +
                "id TEXT PRIMARY KEY," +
                "node_id TEXT NOT NULL," +
                "title TEXT NOT NULL," +
                "goal TEXT," +
                "active_plugin_id TEXT," +
                "shared_context_json TEXT," +
                "updated_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS tasks (" +
                "id TEXT PRIMARY KEY," +
                "session_id TEXT NOT NULL," +
                "plugin_id TEXT NOT NULL," +
                "prompt TEXT NOT NULL," +
                "status TEXT NOT NULL," +
                "progress_pct INTEGER DEFAULT 0," +
                "updated_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS message_index (" +
                "id TEXT PRIMARY KEY," +
                "seq INTEGER NOT NULL," +
                "session_id TEXT NOT NULL," +
                "plugin_id TEXT," +
                "role TEXT NOT NULL," +
                "content TEXT NOT NULL," +
                "created_at INTEGER NOT NULL)");

        db.execSQL("CREATE TABLE IF NOT EXISTS audit_logs (" +
                "id TEXT PRIMARY KEY," +
                "node_id TEXT," +
                "plugin_id TEXT," +
                "action TEXT NOT NULL," +
                "severity TEXT NOT NULL," +
                "detail_json TEXT," +
                "created_at INTEGER NOT NULL)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            db.execSQL("ALTER TABLE nodes ADD COLUMN relay_node_id TEXT");
            db.execSQL("ALTER TABLE nodes ADD COLUMN relay_secret TEXT");
        }
    }
}
