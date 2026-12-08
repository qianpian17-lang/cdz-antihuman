# CDZ antihuman（基于 WebSocket 的插件化多 AI 编程助手协同与远程控制平台）

## 核心特性

1. **主从式多 Agent 协同 IDE 总控制端 (`pc-ide/`)**
   - 独立窗口式多栏 Web IDE（工作区文件树、代码编辑与 Diff、统一会话与任务调度、共享上下文与交接看板、子分支插件中心、硬件/中转监控与桌面推流）。
2. **受控子分支插件与跨 Agent 无缝接力 (`plugins/`)**
   - **DSH (`dsh-plugin`)**：完整实现 DeepSeek Harness，支持真实 OpenAI/DeepSeek 流式推理 + 工具闭环，以及内置离线演示闭环。
   - **ZCode (`zcode-plugin`) & Codex (`codex-plugin`)**：完成异构协议（SSE / JSONL）到统一平台协议的适配验证。
   - 切换子分支时自动编译 `HandoffContextPack`（目标、里程碑、决策、变更文件、对话摘要），实现不同能力/成本 Agent 间的无缝任务接力。
3. **CapabilityGuard 权限隔离与 8 表持久化**
   - 细粒度声明式能力网关实时拦截越权调用并生成安全审计告警；SQLite 8 表 + 内存 LRU 缓存保证数据一致性。
4. **Android 远程任务发布与监控宿主 (`android-client/`)**
   - Java + WebView 混合架构，Keystore AES-256-GCM 令牌加密、TOFU 证书指纹校验、WSS 长连接、指数退避重连与 `seq` 增量补拉、高频合帧渲染与离线过期缓存提示。

## 快速命令

```powershell
npm run setup          # 安装 pc-ide 与 relay-server 依赖
npm run start:ide      # 启动电脑端 IDE 总控制端（独立桌面窗口）
npm run sync:mobile    # 同步 mobile-web 到 Android assets
npm run test:all       # 运行高频合帧测试 + 8 项全链路 E2E 测试
npm run build:android  # 运行 Android JUnit 单元测试并编译 debug APK
```

## 文档导航

- [系统总体架构与时序设计](./docs/architecture.md)
- [统一 WebSocket 通信协议规范](./docs/protocol-spec.md)
- [8 表数据库与安全存储设计](./docs/database-design.md)
- [部署与演示手册](./docs/deployment-and-demo-guide.md)
