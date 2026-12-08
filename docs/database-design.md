# 数据库与安全存储设计（8 大核心数据对象）

电脑端（`pc-ide/src/db/database.js`）与 Android 端（`android-client/app/src/main/java/com/dsh/monitor/data/AppDatabaseHelper.java`）均围绕开题指标规定的 **8 个核心实体** 进行建模，并结合内存 LRU 缓存（`MemoryLruCache` / `MemoryCache`）实现本地持久化与高速读取。

## 1. 实体关系图（ER Diagram）

```mermaid
erDiagram
  users ||--o{ nodes : owns
  nodes ||--o{ sessions : hosts
  plugins ||--o{ permissions : declares
  sessions ||--o{ tasks : dispatches
  sessions ||--o{ message_index : indexes
  nodes ||--o{ audit_logs : records

  users {
    TEXT id PK
    TEXT username UK
    TEXT password_hash
    TEXT role
    INTEGER created_at
  }
  nodes {
    TEXT id PK
    TEXT user_id FK
    TEXT name
    TEXT ws_url
    TEXT relay_url
    TEXT cert_fingerprint
    TEXT token_encrypted
    TEXT status
    INTEGER last_rtt_ms
  }
  plugins {
    TEXT id PK
    TEXT name
    TEXT version
    TEXT min_host_version
    TEXT adapter_type
    TEXT status
    TEXT cost_tier
    TEXT capabilities_json
  }
  permissions {
    TEXT id PK
    TEXT plugin_id FK
    TEXT capability
    INTEGER granted
    INTEGER updated_at
  }
  sessions {
    TEXT id PK
    TEXT node_id FK
    TEXT title
    TEXT goal
    TEXT active_plugin_id
    TEXT workspace_path
    TEXT shared_context_json
  }
  tasks {
    TEXT id PK
    TEXT session_id FK
    TEXT plugin_id
    TEXT prompt
    TEXT status
    TEXT handoff_from_plugin
    INTEGER progress_pct
    INTEGER prompt_tokens
    INTEGER completion_tokens
    REAL cost_usd
    INTEGER latency_ms
  }
  message_index {
    TEXT id PK
    INTEGER seq UK
    TEXT session_id FK
    TEXT task_id
    TEXT plugin_id
    TEXT role
    TEXT content
  }
  audit_logs {
    TEXT id PK
    TEXT user_id
    TEXT node_id
    TEXT plugin_id
    TEXT session_id
    TEXT action
    TEXT severity
    TEXT detail_json
  }
```

## 2. 安全存储策略

- **口令保护**：用户登录口令采用 `PBKDF2WithHmacSHA256` + 16 字节随机盐哈希存储。
- **访问令牌加密**：Android 端 `KeystoreTokenCipher` 使用 `AndroidKeyStore` 托管的 `AES-256-GCM` 密钥加密节点 Token 后再写入 `nodes.token_encrypted`。
- **传输加密与 TOFU 校验**：远程接入强制使用自签名 TLS `wss://`，客户端验证服务端证书 `SHA-256` 指纹（TOFU 首次配对锁定），防止局域网中间人劫持。
