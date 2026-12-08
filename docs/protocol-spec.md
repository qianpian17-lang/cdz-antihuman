# 统一 WebSocket 通信协议与跨 Agent 交接规范 (`v1.0.0`)

协议源码定义在 `shared-protocol/protocol.js`。电脑端服务、桌面前端、移动 Web 前端和 Android 内置的 WebView 资源应使用一致的协议定义；修改移动 Web 资源后执行 `npm run sync:mobile`，并通过 `npm run test:protocol` 检查副本一致性。

## 1. 消息信封格式

| 类型 `type` | 方向 | 说明 |
|---|---|---|
| `auth` | Client → Server | `{ type: "auth", token, clientKind }`；`clientKind` 用于标记客户端类型 |
| `auth_ok` | Server → Client | `{ type: "auth_ok", protocolVersion, hostVersion, nodeId, latestEventSeq }` |
| `auth_err` | Server → Client | `{ type: "auth_err", code, message }` |
| `req` | Client → Server | `{ type: "req", id, action, payload, ts }` |
| `res` | Server → Client | `{ type: "res", id, ok, data, error, ts }` |
| `event` | Server → Client | `{ type: "event", seq, event, payload, ts }`（单调递增 `seq` 支持断线增量补拉） |
| `ping` / `pong` | 双向 | 心跳保活与 RTT 往返时延测量 |

## 2. RPC 接口分组

- **连接与节点 (`connection.*`, `node.*`)**：握手、心跳、配对信息、节点信息，以及基于事件序号的 `connection.syncSince({ lastSeq })` 增量补拉。
- **工作区 (`workspace.*`)**：目录树、文件读取/预览/写入、Diff、工作区根目录和模式、系统打开/定位、文件夹选择与重命名、已完成工作区归档目录设置、收纳和恢复。
- **会话与层级 (`session.*`)**：会话列表、创建、读取、更新、上下文更新、切换 Agent、交接历史、删除、复制、分叉、层级视图同步与工作区分组删除。
- **任务与消息 (`task.*`, `message.*`)**：任务分发、取消、列表/详情、Agent 推荐、任务审查；消息列表和搜索。
- **Agent 插件 (`plugin.*`)**：插件目录、已安装列表、安装/启停/卸载、版本兼容性、权限更新、隔离测试，以及自定义 CLI 插件创建/更新。
- **IDE 应用插件 (`appPlugin.*`)**：应用插件列表、创建、导入本地目录、更新、启停、删除、修复和打开插件目录。
- **模型与 CLI (`agent.*`, `codex.cli.*`)**：Agent 模型读取/更新/远端发现，CLI 检查、全量扫描、版本更新检查和安装。
- **策略与审批 (`policy.*`)**：执行策略读取/更新以及对待审批请求的响应。
- **并发与 watchdog (`speed.*`, `watchdog.*`)**：并发度读取/更新、任务即时检查和 watchdog 告警响应。
- **桌面、监控与审计 (`desktop.*`, `monitor.*`, `audit.*`)**：桌面画面单次采集/订阅/取消订阅/采集配置，监控快照、模型统计、中继探测和配置更新，审计日志查询。

完整的 action 字符串和常量以 `shared-protocol/protocol.js` 中的 `ACTIONS` 为准。服务端 action 分发完整性由 `tests/protocol-contract.test.js` 检查；该检查也会校验前端 action 引用和移动 Web / Android assets 同步状态。

## 3. 事件通知

服务端通过带单调递增 `seq` 的 `event` 信封推送会话创建/更新/删除、Agent 切换、任务生命周期与流式增量、工作区变化、插件更新、CLI 安装进度、桌面帧、监控快照、安全/异常告警、策略和审批状态、并发状态及 watchdog 状态。断线客户端记录最后处理的序号，并使用 `connection.syncSince` 补拉缓冲区中的遗漏事件；当响应标记 `truncated: true` 时，应通过重新读取相关会话或状态快照恢复视图。

## 4. 跨 Agent 交接包结构 (`HandoffContextPack`)

```json
{
  "sessionId": "sess-xxxxxxxx",
  "sessionTitle": "算法模块协同开发",
  "fromAgent": "codex",
  "toAgent": "dsh",
  "reason": "cost-performance-routing",
  "goal": "实现快速排序模块并完成单测审查",
  "milestones": [{ "id": "m-1", "title": "...", "status": "completed", "ownerPlugin": "codex" }],
  "decisions": ["..."],
  "touchedFiles": [{ "path": "src/quicksort.js", "action": "created", "pluginId": "dsh" }],
  "openIssues": [],
  "recentSummary": "[user] ...\n[assistant:codex] ...",
  "createdAt": "2026-12-02T05:00:00.000Z"
}
```
