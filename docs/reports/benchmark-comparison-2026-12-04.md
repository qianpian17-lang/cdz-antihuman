# 六类项目开发流程与成本对比报告

日期：2026-12-04（Asia/Tokyo）。状态：六类项目的 B/O 主样本均已收敛；失败、取消和中断仍按未交付记录。

本地正常链路 B/O 各通过 6/6。原版把 12/12 个空结论或明确拒绝验收场景误标为完成；优化版正确阻止 12/12 个场景。该夹具结果不代表真实项目交付成功。

## 真实项目结果

| 类型 | 版本 | 平台状态 | 独立产品验收 | 整条链路 | 已执行断言（失败数） | 分钟 | 审计输入 / 输出 token | 停止时保护读数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| WEB | B | completed | 失败 | 失败 | 6（6） | 20.5 | 320,466 / 84,973 | — |
| WEB | O | cancelled | 通过 | 失败 | 38（0） | 17.6 | 3,426,443 / 85,402 | — |
| CLI | B | completed | 失败 | 失败 | 8（8） | 8 | 154,519 / 45,827 | — |
| CLI | O | cancelled | 失败 | 失败 | 33（2） | 7.3 | 982,641 / 48,262 | 1,030,903 |
| API | B | completed | 失败 | 失败 | 4（3） | 4.7 | 143,549 / 26,009 | — |
| API | O | cancelled | 失败 | 失败 | 39（2） | 11.8 | 958,406 / 44,678 | 1,003,084 |
| FULL | B | completed | 失败 | 失败 | 4（4） | 5.9 | 128,101 / 23,353 | — |
| FULL | O | cancelled | 失败 | 失败 | 4（4） | 11.6 | 877,620 / 65,473 | 1,013,916 |
| DESK | B | completed | 失败 | 失败 | 5（4） | 7.2 | 159,025 / 25,377 | — |
| DESK | O | cancelled | 失败 | 失败 | 5（4） | 14.7 | 838,794 / 76,639 | 1,005,981 |
| ANDROID | B | completed | 失败 | 失败 | 3（3） | 3.8 | 153,363 / 11,553 | — |
| ANDROID | O | cancelled | 失败 | 失败 | 3（3） | 12.5 | 863,475 / 65,769 | 1,037,743 |

- B：主样本 6/6，已收敛 6/6，独立产品验收通过 0/6，整条链路通过 0/6；去重后已观测输入 / 输出 1,059,023 / 217,092 token；存在用量不确定的请求 1 次；供应商费用未知。
- O：主样本 6/6，已收敛 6/6，独立产品验收通过 1/6，整条链路通过 0/6；去重后已观测输入 / 输出 7,947,379 / 386,223 token；存在用量不确定的请求 14 次；供应商费用未知。

“审计输入 / 输出”按请求账本统计，并在有 DSH 原生会话用量时用其替代 DSH 代理记录；代理与原生日志绝不相加。请求账本中无法与原生 DSH 调用配对的部分保留为用量不确定调用，不计入 token。停止时保护读数是轮询器用于取消的累计高水位，与事后去重审计数分开显示。

## 请求与用量来源对账

下表按所选 O 主样本逐项目核对请求启动记录、账本和 DSH 原生日志。未配对 DSH 请求数按 max(代理账本 DSH 请求数 − 原生 DSH 调用数, 0) 计算；这部分不能据账本代理值补算 token。

| 项目 | 已启动请求 | 账本记录 | DSH 代理请求 | DSH 原生调用 | 未配对 DSH 请求 |
| --- | --- | --- | --- | --- | --- |
| WEB | 63 | 63 | 53 | 53 | 0 |
| CLI | 30 | 30 | 29 | 28 | 1 |
| API | 27 | 27 | 26 | 25 | 1 |
| FULL | 36 | 36 | 35 | 32 | 3 |
| DESK | 33 | 33 | 32 | 29 | 3 |
| ANDROID | 37 | 37 | 36 | 32 | 4 |

O-WEB 的独立复验通过 38 项，但任务被用量保护取消且没有完成 ZCode 审查，整条链路失败。每类每版只保留一个最新有效主样本；重复取消的 O-DESK、O-ANDROID 记录从基准分母排除，但保留在历史与证据中。未执行的检查不算通过。每类样本量为 1，不能据此推断长期成功率或承诺 95% 交付率。

## 保护阈值与中断记录

后续五个 O 样本因 1,000,000 token 轮询保护被取消，取消时记录的累计高水位都已超过阈值：O-CLI 为 1,030,903（超出 30,903）；O-API 为 1,003,084（超出 3,084）；O-FULL 为 1,013,916（超出 13,916）；O-DESK 为 1,005,981（超出 5,981）；O-ANDROID 为 1,037,743（超出 37,743）。轮询间隔为 5 秒，且在请求完成后才能响应取消，因此不是硬性即时止费。

更早的 O-WEB 同样因旧版 token 保护而取消，但缺少与后续版本可直接比较的保护高水位；旧监控约记录 106 万 token。恢复 DSH 原生日志后，事后去重审计为输入 3,426,443、输出 85,402，合计 3,511,845 token，表明旧监控漏计缓存输入及部分流式 usage。该事后总量不等同于取消瞬间读数。六个 O 项目均未通过整条链路验收。

O-FULL 留有两次不同记录：较早的 O-FULL-R 在执行进程消失后被恢复为 interrupted，最后一个请求没有完成账本记录，token 用量和供应商费用未知；最新主样本 O-FULL-R 的平台状态为 cancelled，按保护读数取消并由产品验收失败。旧样本保留作恢复审计，不与最新项目样本混为一条。

最新 O-ANDROID 真实批次包含 Gradle 项目配置。原工作目录路径含中文，Android Gradle 插件在 Java 编译前拒绝该路径；将未修改项目复制到 ASCII 路径复验后，Gradle 配置成功并进入 Java 编译，但 MainActivity 引用了 7 个缺失的 Activity 类，仍未生成 APK。路径环境错误与源码缺失都影响了最终结果，因此不能表述为“没有 Gradle 项目”。另一次手动取消的重复 O-ANDROID 记录已按单条运行排除于基准统计。

## 优化版阶段用量

| 阶段 | 去重调用数 | 输入 | 缓存读取 | 输出 | usage 不确定调用 |
| --- | --- | --- | --- | --- | --- |
| codex | 15 | 183,287 | 95,658 | 41,983 | 2 |
| dsh | 211 | 7,764,092 | 7,230,848 | 344,240 | 12 |
| zcode | 0 | 0 | 0 | 0 | 0 |

实际费用未知：当前渠道费率及真实扣费无法核实，金额保留 null。部分取消请求没有完成 usage，原生日志与代理账本的请求数也有不一致；上表只展示可去重确认的 token，不推算未知请求的消耗。

## 单 Agent 成本敏感性（仅假设）

没有进行传统单 Agent 的配对项目交付，不能报告实测节省金额。以下敏感性计算使用人为假设，不代表任何厂商费率：高价档每百万普通输入 / 缓存读取 / 输出为 $10 / $1 / $30，经济档为 $1 / $0.1 / $3，缓存写入按普通输入计。第一张表假设多 Agent 的 Codex 按高价档、DSH 与 ZCode 按经济档，单 Agent 分别套用高价档或经济档；第二张表对两种流程统一套用同一档位。单 Agent 用量取实测 DSH 编码阶段用量的 0.8 / 1 / 1.5 倍。两种估算都没有配对交付、未覆盖独立审查，也没有相同质量结果作比较；统一经济档 1 倍场景仅表示单 Agent 用量模型与实测 DSH 阶段相同。

| 单 Agent 假设档位 | 编码用量倍数 | 单 Agent 假设金额 | 多 Agent 假设金额 | 差额（正数为节省） | 差额比例 |
| --- | --- | --- | --- | --- | --- |
| 高价档 | 0.8 | $18.312 | $4.520 | $13.792 | 75.3% |
| 高价档 | 1 | $22.890 | $4.520 | $18.370 | 80.3% |
| 高价档 | 1.5 | $34.336 | $4.520 | $29.815 | 86.8% |
| 经济档 | 0.8 | $1.831 | $4.520 | $-2.689 | -146.9% |
| 经济档 | 1 | $2.289 | $4.520 | $-2.231 | -97.5% |
| 经济档 | 1.5 | $3.434 | $4.520 | $-1.087 | -31.7% |

统一费率敏感性（多 Agent 各阶段与单 Agent 均使用同一假设费率）：

| 统一假设档位 | 单 Agent 编码用量倍数 | 单 Agent 假设金额 | 多 Agent 假设金额 | 差额（正数为节省） | 差额比例 |
| --- | --- | --- | --- | --- | --- |
| 统一高价档 | 0.8 | $18.312 | $25.122 | $-6.810 | -37.2% |
| 统一高价档 | 1 | $22.890 | $25.122 | $-2.231 | -9.7% |
| 统一高价档 | 1.5 | $34.336 | $25.122 | $9.214 | 26.8% |
| 统一经济档 | 0.8 | $1.831 | $2.512 | $-0.681 | -37.2% |
| 统一经济档 | 1 | $2.289 | $2.512 | $-0.223 | -9.7% |
| 统一经济档 | 1.5 | $3.434 | $2.512 | $0.921 | 26.8% |

按统一经济档与 1 倍 DSH 阶段用量，多 Agent 假设金额高于单 Agent 假设金额；只有单 Agent 假设用量达到 1.5 倍时，这一组算术情景才显示多 Agent 低约 $0.921（26.8%）。这些数字只使用可观测 token，未计入用量不确定的调用成本。

计算式为 Σ[(输入−缓存读取−缓存写入)×普通输入价＋缓存读取×缓存价＋缓存写入×写入价＋输出×输出价]/1,000,000。此处不是实际支出，也不是实测节省；未知价格、未知用量、交付差异和未覆盖的审查阶段都会改变结果。

## 修复与验证

| 问题 | 调整 | 验证与边界 |
| --- | --- | --- |
| 空验收、拒绝验收仍完成 | 要求明确通过；主任务汇总以子任务及审查结果决定终态 | 六类共 12 个负面夹具由全部误放行变为全部正确失败；模型给出错误的明确 PASS 仍需产品验收发现 |
| CLI 部分输出掩盖异常、轮次耗尽假完成 | 非零退出、缺终止事件、工具轮数耗尽明确失败，保留部分结果与用量 | CLI 及四种 API 协议的执行可靠性回归通过 |
| 多项目串目录、同目录冲突 | 工具按 session 绑定工作区；同目录排队；取消释放锁 | 恢复夹具 7/7 通过，覆盖 A/B 并发、排队取消、等待期间取消和继续执行 |
| 固定费率、失败/取消记零 | 持久化调用账本；未知费用/用量保留 null；缓存输入参与计量 | 失败、取消、重启账本和流 usage 测试通过；渠道实际扣费仍未知 |
| 规划内部再委派、历史重复、重试叠加 | 规划只读并禁 CLI 内部委派；有限重试；编码收敛提示；DSH 提前压缩 | 三个托管 CLI 已用本地 HTTP 服务预检；压缩阈值收益须看真实结果 |
| ZCode 只读启动参数不兼容 | 当前 headless CLI 拒绝 plan，改为在启动前明确拒绝不支持的只读请求 | 默认 build 审查模式正常预检；不把可写模式冒充只读 |

平台回归、恢复夹具与 Android 监控客户端构建日志放在正式批次目录。Antigravity 未进入本次隔离 catalog、路由及真实调用，其既有回归使用模拟进程。应用层路径控制不是 OS 沙箱。

## 用量保护缺陷与试验限制

O-WEB 的旧保护在取消时只看到代理侧约 106 万 token；恢复 DSH 原生日志后，事后审计总输入为 3,426,443、输出 85,402，合计 3,511,845。保护漏计缓存和缺失流 usage；事后总量不等同于取消瞬间读数。后续五类项目把原生日志纳入保护，但轮询及完成事件仍可能延后，不能保证请求中途精确止费；五个记录的取消高水位为 1,003,084–1,037,743，均超过 1,000,000 阈值。另已增加累计高水位以防日志临时读取失败导致计数回退；此增强在后续代码中保留，不倒写原测试。

本批 O 五类真实项目启动时的 DSH 压缩阈值为上下文窗口的 20%。本机模型配置窗口为 1,000,000，因此实际触发点为 200,000，未能及时减少中型任务的重复历史。当前代码已将触发点封顶 40,000，近期保留封顶 8,192，避免随百万窗口放大；已启动批次使用此前加载的代码，不能把新策略的预期节省写成该批已测收益。大窗口配置回归及 CLI 本地预检验证配置可用性，尚不能证明真实交付收益。

需求合同保持不变，验收器在执行中做了修正，不能称为自始至终冻结：WEB 编辑选择器、异步导入等待已修正；Android 改用 Java GradleWrapperMain 启动以支持中文空格路径，并显式提供 SDK 环境；纯 Node.js API 合同只要求 start/test，取消未规定的 build 强制检查。B/O 均按修正验收器复验，保留旧结果、执行副本及哈希，不删除失败证据。

Android 原版首次出现 spawn EINVAL 属于验收器缺陷。最新 O-ANDROID 工作区包含 Gradle 项目配置；中文路径构建在 Java 编译前失败，复制到 ASCII 路径后 Gradle 配置成功，但 Java 编译因 7 个未定义 Activity 类失败，仍未生成 APK。桌面须能启动真实 Electron 窗口，Android 须有可安装 APK 和设备业务流程，JVM 测试或目录存在不能代替。断言数量为实际走到的检查数；早期失败会中断后续检查，未执行不算通过。部分需求覆盖目标仍未达到，应按逐条证据评价。

B 使用冻结的业务源码；O-WEB 与后续五类之间又加入了配置、用量及收敛提示修复，优化组并非同一代码修订。托管 CLI 和配置模型标识保持相同，但模型供应商真实身份无法独立核实。B 的 DSH/ZCode 原生参数不兼容时走内置工具引擎，O 使用真实 CLI；这是实际路径变化，不能把差异仅归因于提示词优化。各类型每版一个样本，顺序执行、依赖缓存及环境负载也会影响耗时。

## 下一步建议

- 以确定性构建和业务测试决定产品交付，保留明确失败与定点重试；不为显示完成反复自动重做。模型明确给出 PASS 仍可能出错。
- 达到用量保护或同一报错循环时保存成果并结束本单元；仅对有剩余预算且有具体失败定位的项目进行最多一轮返工。
- 使用项目失败摘要和相关文件交接，保留原需求入口；把压缩辅助调用也计费，避免隐藏成本。
- 配置真实渠道费率并补齐辅助调用归属，再评估实际金额；进一步路由和替代模型应另列实验。
- 依据本轮逐项产品证据继续修复未覆盖的业务边界，当前结果不足以承诺所有项目类型均有最佳、最流畅体验。


## 证据索引

- 机器可读汇总：[docs/reports/benchmark-results-2026-12-04.json](docs/reports/benchmark-results-2026-12-04.json)
- B 本地夹具：[benchmark-runs/formal-2026-12-04/B-local-1796363740973/result.json](benchmark-runs/formal-2026-12-04/B-local-1796363740973/result.json)
- O 本地夹具：[benchmark-runs/formal-2026-12-04/O-local-1796368037346/result.json](benchmark-runs/formal-2026-12-04/O-local-1796368037346/result.json)
- B-WEB-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796364917412/result.json](benchmark-runs/formal-2026-12-04/B-real-1796364917412/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796364917412/acceptance/WEB-recheck-1796367302084](benchmark-runs/formal-2026-12-04/B-real-1796364917412/acceptance/WEB-recheck-1796367302084)。
- B-CLI-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/CLI-recheck-1796369210302](benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/CLI-recheck-1796369210302)。
- B-API-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance-recheck/API/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance-recheck/API/result.json)。
- B-FULL-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/FULL-recheck-1796369219901](benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/FULL-recheck-1796369219901)。
- B-DESK-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/DESK-recheck-1796369222682](benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/DESK-recheck-1796369222682)。
- B-ANDROID-R：运行记录 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json](benchmark-runs/formal-2026-12-04/B-real-1796367220815/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/ANDROID-recheck-1796369075291](benchmark-runs/formal-2026-12-04/B-real-1796367220815/acceptance/ANDROID-recheck-1796369075291)。
- O-WEB-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796366122202/result.json](benchmark-runs/formal-2026-12-04/O-real-1796366122202/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796366122202/acceptance/WEB-recheck-1796367839310](benchmark-runs/formal-2026-12-04/O-real-1796366122202/acceptance/WEB-recheck-1796367839310)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796366122202/O-WEB-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796366122202/O-WEB-R-recovered-usage.json)。
- O-CLI-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/acceptance/CLI/result.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/acceptance/CLI/result.json)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/O-CLI-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/O-CLI-R-recovered-usage.json)；恢复记录 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json)。
- O-API-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/acceptance-recheck/API/result.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/acceptance-recheck/API/result.json)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/O-API-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/O-API-R-recovered-usage.json)；恢复记录 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json)。
- O-FULL-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796371021663/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371021663/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796371021663/acceptance/FULL/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371021663/acceptance/FULL/result.json)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796371021663/O-FULL-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796371021663/O-FULL-R-recovered-usage.json)。
- O-DESK-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796370846269/result.json](benchmark-runs/formal-2026-12-04/O-real-1796370846269/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796370846269/acceptance/DESK/result.json](benchmark-runs/formal-2026-12-04/O-real-1796370846269/acceptance/DESK/result.json)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796370846269/O-DESK-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796370846269/O-DESK-R-recovered-usage.json)。
- O-ANDROID-R：运行记录 [benchmark-runs/formal-2026-12-04/O-real-1796371988802/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371988802/result.json)；最新独立验收 [benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID/result.json)；DSH 原生用量 [benchmark-runs/formal-2026-12-04/O-real-1796371988802/O-ANDROID-R-recovered-usage.json](benchmark-runs/formal-2026-12-04/O-real-1796371988802/O-ANDROID-R-recovered-usage.json)。
- 历史/排除记录 O-FULL-R（执行进程已不存在；events.jsonl 最后事件为 2026-12-04T07:45:12.494Z，之后没有新事件；当前进程清单未发现对应 worker/CLI。请求 3e6be62c-req-58 已开始但没有完成账本记录，因此 token 用量和上游费用均未知。）：[benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/result.json)；恢复说明 [benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json](benchmark-runs/formal-2026-12-04/O-real-1796369075317/recovery.json)。
- 历史/排除记录 O-ANDROID-R（因我方重复运行更正而主动取消；保留原始完整用量、验收结果和事件记录作为取消证据。）；重复于 benchmark-runs/formal-2026-12-04/O-real-1796371988802；账本记录输入 / 输出 12,193 / 8,722 token；停止时保护读数 20,915：[benchmark-runs/formal-2026-12-04/O-real-1796370846269/result.json](benchmark-runs/formal-2026-12-04/O-real-1796370846269/result.json)。
- 历史/排除记录 O-DESK-R（重复启动的 O-DESK-R 已由用户 Ctrl+C 中断；该 run 无对应 worker/CLI 进程，events.jsonl 最后事件 2026-12-04T08:09:56.252Z；请求 8e816c65-req-1 有 started 记录但无完成 usage/ledger。token 用量与供应商费用未知。该重复批次排除于基准样本，原样本保留在 benchmark-runs/formal-2026-12-04/O-real-1796370846269。）；重复于 benchmark-runs/formal-2026-12-04/O-real-1796370846269：[benchmark-runs/formal-2026-12-04/O-real-1796371734739/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371734739/result.json)；恢复说明 [benchmark-runs/formal-2026-12-04/O-real-1796371734739/recovery.json](benchmark-runs/formal-2026-12-04/O-real-1796371734739/recovery.json)。
- O-ANDROID ASCII 路径复核：[benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID-ascii-path-recheck/result.json](benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID-ascii-path-recheck/result.json)；Gradle 构建日志 [benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID-ascii-path-recheck/build.log](benchmark-runs/formal-2026-12-04/O-real-1796371988802/acceptance/ANDROID-ascii-path-recheck/build.log)。