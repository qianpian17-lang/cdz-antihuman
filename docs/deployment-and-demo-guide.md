# 部署与毕业设计答辩演示手册

## 1. 环境准备与依赖安装

- Node.js `v24+`（内置 `node:sqlite`，无需任何 C++ 原生编译工具）
- JDK 21 + Android SDK（用于编译 Android APK）

在项目根目录 `<PROJECT_ROOT>` 执行：

```powershell
npm run setup
npm run sync:mobile
```

## 2. 启动电脑端 IDE 总控制端

```powershell
npm run start:ide
```

启动后将自动打开独立窗口式 **DSH 多 Agent 协同 IDE 总控制端**（默认地址 `http://127.0.0.1:9440`，远程加密 WSS 端口 `9443`）。
点击顶部 **「手机配对 / WSS」** 即可查看：
- 局域网 `wss://<LAN-IP>:9443/ws` 地址
- TLS 证书 `SHA-256` 指纹
- 节点访问令牌 `Token`

## 3. 配置真实 DeepSeek API 或公网中继（可选）

- **离线演示模式（默认）**：无需外部 API 密钥即可完整演示跨 Agent 上下文切换、代码生成写入工作区、测试执行、权限越权拦截、桌面查看与监控指标。
- **真实 DeepSeek 模式**：点击 IDE 顶部 **「模型与中继设置」**，将模式切换为「真实大模型 API 模式」并填入 DeepSeek（或兼容 OpenAI 中转站）的 `Base URL`、`Model` 与 `API Key`。
- **跨网中继（可选）**：本机演示可运行 `npm run start:relay`（默认只监听 `127.0.0.1:9550`），IDE 中继地址使用 `ws://127.0.0.1:9550`。公网部署必须为中继配置 TLS 证书与私钥，并使用 `wss://` 地址；例如在 PowerShell 中设置 `RELAY_HOST=0.0.0.0`、`RELAY_PORT=9550`、`RELAY_TLS_CERT=<证书文件路径>`、`RELAY_TLS_KEY=<私钥文件路径>` 后启动。服务端会拒绝来自非本机的明文 `ws://` 连接。中继凭据通过 WebSocket 首条认证消息传输，不应把真实凭据写入 URL、代理日志或公开配置；兼容旧客户端的查询串认证仅允许用于 TLS 连接或 loopback 演示。

## 4. Android 客户端编译与测试

```powershell
cd android-client
.\gradlew.bat verifyDebugUnitTests assembleDebug
```

> 说明：由于项目路径包含中文目录名，Windows 下 Gradle 默认 `TestWorker` 存在 `@argfile` 编码限制，因此工程内置了 `verifyDebugUnitTests` 任务直接执行 JUnit 4 单元测试；若将工程拷贝到纯英文路径下，亦可直接运行 `.\gradlew.bat testDebugUnitTest assembleDebug`。

生成的安装包位于：`android-client\app\build\outputs\apk\debug\app-debug.apk`。

## 5. 答辩现场 5 分钟演示脚本建议

1. **展示电脑端 IDE 总控端与手机配对**：展示文件树、代码视图及手机 App 通过 WSS + Token + TOFU 指纹接入。
2. **手机远程创建会话并跨 Agent 无缝接力（核心亮点）**：
   - 在手机端远程创建会话（目标：实现快速排序并审查），初始选择 **Codex** 下发规划任务；
   - 一键切换至高性价比 **DSH** 子分支，展示 IDE 共享上下文看板中的 `HandoffContextPack` 交接记录，DSH 继承目标并实际生成 `src/quicksort.js`；
   - 切换至 **ZCode** 子分支，ZCode 自动读取 DSH 生成的 `src/quicksort.js` 并输出审查结论。
3. **插件生命周期与权限隔离演练**：在「插件权限」页取消勾选 `dsh` 的 `workspace.write` 权限，点击「越权拦截演练」，现场触发实时安全告警弹窗与审计日志。
4. **桌面画面与环境监控**：切入「桌面」页展示 1 FPS 电脑桌面实时画面，切入「监控日志」页展示电脑 CPU/内存/中转站探测与高并发合帧率统计。
