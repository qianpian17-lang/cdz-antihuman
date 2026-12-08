# 六类项目开发流程基准：第一阶段审计

日期：2026-12-04，Asia/Tokyo。阶段：审计与矩阵待审核。正式 24 单元基准尚未启动；已经新增两个探索性脚本，并创建、运行了本地模拟工作区。真实模型调用尚未开始，业务源码尚未修改。

执行顺序说明：此前约定先提交具体矩阵审核，再创建正式测试项目；本次在审核前提前运行了探索性探针。现已停止扩展测试，先如实补录证据并提交矩阵。下述探索结果不抵扣正式 24 单元，也不作为产品交付成功率。

## 基础检查

| 项目 | 已观察结果 | 证据边界 |
| --- | --- | --- |
| Node / npm | v24.22.0 / 11.19.1 | 本机版本命令 |
| Git | 根目录没有 .git | 后续需独立源码快照及哈希 |
| npm run test:all | 完整输出通过 | 包含协议、权限、边界、数据库、附件、中继及既有 8 组 E2E 等，不代表真实中型项目交付通过 |
| Android verifyDebugUnitTests assembleDebug | OK (4 tests)，BUILD SUCCESSFUL in 52s | 本次 daemon 日志确认，APK 本次生成 |
| APK | app-debug.apk，6,233,009 字节 | 不能代替新移动项目的设备运行验收 |
| JS 语法扫描 | 未见错误输出 | 不替代功能测试 |

上述基础回归已经执行，产生了临时文件和构建产物，不应称为纯只读操作。没有启动正式基准或调用付费推理。现存 Android testDebugUnitTest XML 日期是 12 月 2 日，不能充作本轮新报告。

本轮 Android 构建依据为 [Gradle daemon 日志](<USER_HOME>/.gradle/daemon/8.14.6/daemon-7664.out.log) 与 [debug APK](android-client/app/build/outputs/apk/debug/app-debug.apk)，不能用这份平台自身 APK 代替拟建 ANDROID 产品的验收。

test:all 包含 Antigravity mock 测试与目录断言；E2E 在临时数据库初始化插件，没有执行 agy 或更改现有用户启用配置。正式基准必须使用只含 Codex、DSH、ZCode 的独立 catalog，避免新数据库自动加载 Antigravity。

## 环境

系统 PATH 未发现 DSH/ZCode 不能推断未安装。指定现有托管目录 pc-ide/data/cli-tools 后，已完成无付费版本探测：Codex @openai/codex 0.173.0，DSH @deepseek-ai/dsh 0.2.2-rc.5，ZCode zcode-app-cli 4.0.0-51，三个检测结果均为 available。检测实现可能在入口存在时回退为 available，版本探测不能证明完整调用协议、服务可达性或真实交付能力。

此前使用空临时 dataDir 时找不到 DSH/ZCode，是托管 CLI 搜索位置随 dataDir 改变导致的测试配置问题，不能据此判断用户现有环境缺失。正式隔离环境需要显式指向已核实入口。

现有配置模型标识为 gpt-6.1-sol、deepseek-v4.1-flash、glm-5.3；均配置 Base URL 与 API Key，仅检查存在性，未输出密钥。配置存在不能证明额度、底层模型身份或价格。

JDK 21、Android SDK 的 adb/emulator/platforms/build-tools/system-images 存在；发现 Medium_Phone_API_37.0 与 Pixel_9_Pro_XL AVD 配置，尚未启动或验证设备。Edge、Chrome 可执行文件存在；Electron 运行和打包依赖待预检。

## 发现与建议

除 A04 已有下节所述探索性动态异常外，下表主要来自静态检查。风险级别表示修复优先级；未经独立故障测试验证的项目，不宣称已经完成动态复现或根因闭环。

| 编号 | 级别 | 发现 | 证据 | 修复与验证方向 |
| --- | --- | --- | --- | --- |
| A01 | P0 | 验收无明确通过结论时默认 passed，空/模糊文本可能被放行 | [branch-dispatcher.js:2954](pc-ide/src/core/branch-dispatcher.js:2954) | 结构化结论加确定性证据；空、否定、矛盾结论不得成功 |
| A02 | P0 | 汇总统计失败/需修复数量后仍把主任务设为 completed | [branch-dispatcher.js:5485](pc-ide/src/core/branch-dispatcher.js:5485) | 区分执行结束与产品验收通过，DB、PC、手机状态一致 |
| A03 | P0 | CLI 有部分文本且没有 strictExitCode 时，非零退出仍可 resolve | [agent-cli-runner.js:870](pc-ide/src/core/agent-cli-runner.js:870) | 明确退出码和终止原因，保留部分成果但不得假成功 |
| A04 | P0 | 共享可变工作区存在串项目风险；探索性并发探针出现两个任务均 completed、A 目标文件缺失 | [permission-guard.js:654](pc-ide/src/core/permission-guard.js:654)、[branch-dispatcher.js:224](pc-ide/src/core/branch-dispatcher.js:224)、下节原始结果 | 补工具级轨迹确认写入归属与根因；任务绑定独立根目录，同目录冲突受控 |
| A05 | P0 | CLI/API 使用同组固定单价；失败监控填零，失败主任务未保存此前累计 usage | [agent-tool-engine.js:114](pc-ide/src/core/agent-tool-engine.js:114)、[agent-cli-runner.js:886](pc-ide/src/core/agent-cli-runner.js:886)、[branch-dispatcher.js:4613](pc-ide/src/core/branch-dispatcher.js:4613) | 请求级账本、模型/渠道价格版本、失败/取消/重试/辅助调用入账；未知不填零 |
| A06 | P1 | DSH 工具循环耗尽仍返回普通内容，没有明确 max_turns 结束原因 | [agent-tool-engine.js:804](pc-ide/src/core/agent-tool-engine.js:804) | 区分结束原因和交付结果，定点恢复，禁止无限加轮数 |
| A07 | P1 | 现有 E2E 为快速排序演示，手动切换三 Agent，未覆盖自动编排中型交付 | [e2e-platform.test.js:259](tests/e2e-platform.test.js:259) | 实际创建/RPC/编排入口、浏览器交互和独立产品验收 |
| A08 | P1 待量化 | 已有 context-budget/摘要/交接；请求重试、阶段重试和 CLI 回退可能叠加，辅助费用需查漏 | [agent-tool-engine.js:24](pc-ide/src/core/agent-tool-engine.js:24)、[branch-dispatcher.js:3269](pc-ide/src/core/branch-dispatcher.js:3269) | 采集后精简重复历史、相关差异和契约；摘要/路由入账，限制累计尝试 |
| A09 | P1 | 现有启动检测偏向网页/Node/Python，类型成功条件不统一 | [workspace-service.js:1735](pc-ide/src/core/workspace-service.js:1735) | API、CLI、桌面、APK 各按产物合同验收，不用额外网页代替原需求 |

应用层路径检查不是 OS 沙箱；本轮不扩大成无关安全重构。

## 已执行的探索性探针

### 顺序流程与文件检查

脚本：[local-flow-benchmark.mjs](benchmarks/local-flow-benchmark.mjs)。原始结果：[result.json](benchmark-runs/local-baseline-2026-12-04T05-21-28-035Z/result.json)。目录名虽含 baseline，本记录将它归类为探索性探针，不作为正式 B-L 基线。

通过本机模拟 OpenAI Chat 服务提供确定性响应，强制 CLI 不可用后走内置工具引擎；直接调用 createSession/dispatchTask。六类均记录 completed，并通过文件存在/长度 smoke，共 60 个本机模拟请求。模拟输入计数合计 **41,507**，模拟输出 **6,365**，合计 **47,872**；此前沟通中的输入 39,507 为加总错误，以本记录纠正。

这些计数来自脚本按字符长度估算的模拟 usage，并非模型服务实测。结果中的 costUsd 合计 0.007594 来自平台固定费率公式，属于模拟计算字段，不能作为实际支出或节省依据。

该探针的证据限制：

- 写入的是预制小型骨架，未实现拟议的中型业务模块；Android 骨架不是完整可运行应用，桌面未启动 Electron。
- 未经过 PC 浏览器、真实 RPC、真实 CLI 或模型服务；不能证明这些入口的连通性。
- smoke 位于生成工作区，只检查文件存在/长度；不是冻结在工作区外的独立产品验收，也没有验证全部项目能构建运行。
- 阶段识别会检查完整历史文本，可能被历史角色名影响；正式采集前须改为明确阶段标识。
- terminalHierarchy 均为 null，不能据此验证父子任务终态；没有保存逐请求原始账本。
- 初始化失败和资源清理仍需完善，当前脚本不具备正式基准所需的失败取证和隔离完整性。

前两次探索运行分别因数据父目录未创建、测试模型缺少 discoveredModels 配置失败。第二次出现 completed 但缺 package.json，受测试夹具配置错误影响，不能直接归因于用户的真实模型配置。修正仅发生在新增探索脚本中，未修改业务源码。首次失败遗留的探针进程已手动停止。

### 并发工作区哨兵

脚本：[workspace-isolation-probe.mjs](benchmarks/workspace-isolation-probe.mjs)。原始结果：[result.json](benchmark-runs/workspace-isolation-1796361826295/result.json)。

在独立临时平台中，两个 DSH 任务并发请求分别向各自目录写 marker.txt，预期 A 目录内容 A、B 目录内容 B。实际两个任务均为 completed，A 文件不存在，B 文件内容为 B，脚本输出 leak: true。这证明本次探针中完成状态与目标目录文件结果不一致，足以列为正式基准前的阻断候选。

尚缺工具调用的实际根目录、写入时间及命令轨迹，不能断言 A 的全部写入过程或具体覆盖顺序；脚本也未将 leak 转为失败退出码，尚不适合作为正式回归门禁。审核后先完善采集与断言，再确认根因和修复。

### 当前文件与执行范围

已新增两份审核文档、两个探索脚本，以及 benchmark-runs 下的探索结果与工作区。业务源码未修改；真实模型调用和正式 24 单元均未启动；Antigravity 未执行。现有探索产物保留作为证据，不在待审核阶段继续扩展或自动计入正式结果。

## 下一步

先提交 [具体矩阵及任务清单](docs/benchmark-plan-2026-12-04.md) 供用户审核；审核前仅校正文档与核对已有证据。批准后制作无密钥源码快照、独立采集器与冻结验收，完善探索脚本或另建正式驱动；先记录现状再修复。正式计划 24 单元分为 12 本地、12 真实，分别统计。已证实的确定性阻断不重复付费，blocked/not_run 按实记录。
