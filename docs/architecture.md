# 系统总体架构设计（基于 Java 与 WebSocket 的插件化多 AI 编程助手远程控制平台）

## 1. 主从架构与设计理念

本系统采用 **“电脑端 IDE 总控制端为主干，多 AI 编程助手为受控子分支，Android 移动宿主为远程任务发布与监控端”** 的分离式架构：

- **电脑端 IDE 总控制端 (`pc-ide/`)**：基于 Node.js + SQLite (`node:sqlite`) + HTTPS/WSS 搭建，提供独立桌面窗口式多栏 Web IDE（文件树、代码编辑与 Diff、统一会话与任务调度、共享上下文看板、子分支插件中心、硬件/中转监控与桌面推流）。
- **子分支 Agent 插件层 (`plugins/`)**：DSH（DeepSeek Harness，完整实现）、ZCode（协议适配验证）、Codex（协议适配验证）均作为 IDE 主控端的受控子分支插件运行，统一受 `CapabilityGuard` 权限网关隔离约束。
- **跨 Agent 共享上下文与接力 (`SharedContextStore`)**：会话归属于 IDE 主控而非单一工具。每次切换子分支时，IDE 自动打包 `HandoffContextPack`（含任务目标、进度里程碑、决策、变更文件与近期摘要）并注入新接管 Agent，实现高性价比的无缝任务接力。
- **Android 远程宿主 (`android-client/`)**：基于 Java + WebView（`WebViewAssetLoader`）+ OkHttp WSS 混合开发，使用 Android Keystore AES-256-GCM 加密存储节点访问令牌，配合本地 SQLite + LRU 缓存、TOFU 证书指纹校验与高频合帧渲染。

## 2. 系统总体拓扑图

```mermaid
flowchart TB
  subgraph Mobile["Android 远程任务发布与监控宿主 (Java + WebView)"]
    MUI["原生模块化 WebView 前端<br/>(StreamRenderScheduler / CacheStore)"]
    Bridge["DshJsBridge (JSInterface)"]
    AndroidCore["HostPluginManager · Keystore AES-256-GCM<br/>SQLite 8表 + LRU缓存 · TOFU OkHttp WSS"]
    MUI <--> Bridge <--> AndroidCore
  end

  Relay["可选公网 WebSocket 中继服务 (relay-server)"]

  subgraph PC["电脑端 IDE 总控制端 (pc-ide / Node.js)"]
    WSS["HTTPS/WSS + Loopback HTTP 服务"]
    Master["IDE 总控内核<br/>BranchDispatcher · SharedContextStore · CapabilityGuard"]
    DB["SQLite 8表 + MemoryLruCache"]
    Sys["WorkspaceService · DesktopCapture · MonitorService"]
    WSS <--> Master
    Master <--> DB
    Master <--> Sys
  end

  subgraph Branches["IDE 受控子分支插件层 (plugins/)"]
    DSH["DSH 子分支 (完整实现)<br/>DeepSeek 流式 + 工具闭环"]
    Codex["Codex 子分支 (协议适配)<br/>JSONL ➔ 统一协议"]
    ZCode["ZCode 子分支 (协议适配)<br/>SSE/CLI ➔ 统一协议"]
  end

  AndroidCore -- "局域网 WSS/TLS + Token" --> WSS
  AndroidCore -. "跨网可选中继" .-> Relay -.-> WSS
  Master -- "受控 Context + HandoffContextPack" --> DSH
  Master -- "受控 Context + HandoffContextPack" --> Codex
  Master -- "受控 Context + HandoffContextPack" --> ZCode
```

## 3. 跨 Agent 无缝接力时序图

```mermaid
sequenceDiagram
  actor User as 开发者(PC IDE / 手机App)
  participant IDE as PC IDE 总控端 (BranchDispatcher)
  participant Ctx as SharedContextStore
  participant Codex as Codex 子分支
  participant DSH as DSH 子分支
  participant ZCode as ZCode 子分支

  User->>IDE: 1. 创建统一会话 (目标 + 初始挂载 Codex)
  User->>IDE: 2. 下发任务「拆解需求与里程碑」
  IDE->>Codex: 注入 SharedContext 并执行
  Codex-->>IDE: 返回规划方案与里程碑状态
  IDE->>Ctx: 持久化里程碑与决策

  User->>IDE: 3. 切换子分支 ➔ DSH（追求高性价比编码）
  IDE->>Ctx: 生成 HandoffContextPack
  IDE->>DSH: onHandoffReceive(HandoffContextPack)
  User->>IDE: 4. 下发任务「实现核心模块并测试」
  IDE->>DSH: 携带接力上下文执行 + CapabilityGuard 校验
  DSH-->>IDE: 真实写入工作区文件并流式回传结果
  IDE->>Ctx: 更新 touchedFiles 与里程碑

  User->>IDE: 5. 切换子分支 ➔ ZCode（审查与验证）
  IDE->>ZCode: 注入含 DSH 变更文件的 HandoffContextPack
  ZCode-->>IDE: 读取同一文件并输出审查报告
```
