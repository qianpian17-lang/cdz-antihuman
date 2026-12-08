import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformDatabase } from '../src/db/database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PC_IDE_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(PC_IDE_ROOT, '..');
const DB_PATH = path.join(PC_IDE_ROOT, 'data', 'dsh_platform.sqlite');

const DEMO_WS = path.join(PROJECT_ROOT, 'demo-workspace');
const IDE_WS = PC_IDE_ROOT;

if (!fs.existsSync(DEMO_WS)) {
  throw new Error(`Missing workspace directory: ${DEMO_WS}`);
}
if (!fs.existsSync(IDE_WS)) {
  throw new Error(`Missing workspace directory: ${IDE_WS}`);
}
if (!fs.existsSync(DB_PATH)) {
  throw new Error(`Missing platform SQLite database: ${DB_PATH}`);
}

const db = new PlatformDatabase(DB_PATH);

try {
  const existingNode = db.db.prepare('SELECT id FROM nodes LIMIT 1').get();
  const nodeId = existingNode?.id || 'local-pc-ide';

  // Clean up any previous seeded demo sessions while keeping user sessions intact.
  db.db.prepare("DELETE FROM sessions WHERE id LIKE 'sess-demo-%'").run();
  db.cache.invalidate('sessions:all');

  let seq = db.getMaxMessageSeq();
  const nextSeq = () => {
    seq += 1;
    return seq;
  };

  const baseNow = Date.now() - 45 * 60 * 1000;
  const at = (minOffset) => baseNow + Math.round(minOffset * 60 * 1000);

  const mainId = 'sess-demo-main';
  const mainTitle = '主干 · 协同开发与多 Agent 分叉演示';
  const mainGoal = '完成计算器核心与异步队列重构，演示多 Agent 协作、并发工作树与分支对比';

  const mainContext = {
    goal: mainGoal,
    milestones: [
      {
        id: 'm-1',
        title: 'Codex 拆解任务目标与文件变更边界',
        status: 'completed',
        ownerPlugin: 'codex',
        updatedAt: at(2)
      },
      {
        id: 'm-2',
        title: 'DSH 与 ZCode 并行实现计算核心与边界单测',
        status: 'completed',
        ownerPlugin: 'dsh',
        updatedAt: at(8)
      },
      {
        id: 'm-3',
        title: '异步任务队列并发度与重试退避改造',
        status: 'in_progress',
        ownerPlugin: 'dsh',
        updatedAt: at(18)
      },
      {
        id: 'm-4',
        title: 'ZCode 终验审查与回归测试报告输出',
        status: 'pending',
        ownerPlugin: 'zcode',
        updatedAt: at(20)
      }
    ],
    decisions: [
      '计算核保持纯函数无副作用，统一暴露给测试与队列调度复用',
      '并行 Worker 写入拆分为 calculator.js 与 sample.test.js 互不冲突',
      '异步任务队列采用可配置并发上限与指数退避重试'
    ],
    touchedFiles: [
      {
        path: 'src/calculator.js',
        action: 'modified',
        pluginId: 'dsh',
        summary: '新增高精度统计均值/方差与边界校验函数',
        updatedAt: at(10)
      },
      {
        path: 'tests/sample.test.js',
        action: 'modified',
        pluginId: 'zcode',
        summary: '补充 NaN / 空数组 / 超大整数回归断言',
        updatedAt: at(12)
      },
      {
        path: 'src/task_queue.py',
        action: 'modified',
        pluginId: 'dsh',
        summary: '引入 worker pool 并发限流与失败退避逻辑',
        updatedAt: at(19)
      }
    ],
    openIssues: [
      'task_queue.py 在队列满载时的背压超时阈值待最终压测确认',
      '需要对比 worker pool 与零依赖极简调度两套分支方案的维护成本'
    ],
    handoffLogs: [
      {
        id: 'handoff-demo-1',
        fromPlugin: 'codex',
        toPlugin: 'dsh',
        reason: '架构拆解完毕，转交 DSH 推进核心实现与队列改造',
        pack: {
          goal: mainGoal,
          milestonesCount: 4,
          touchedFilesCount: 3
        },
        createdAt: at(11)
      }
    ]
  };

  db.createSession({
    id: mainId,
    nodeId,
    title: mainTitle,
    goal: mainGoal,
    activePluginId: 'codex',
    workspacePath: DEMO_WS,
    sharedContext: mainContext
  });

  const mainMessages = [];
  const pushMsg = (sessionId, spec) => {
    const inserted = db.insertMessage({
      id: spec.id || `msg-demo-${crypto.randomUUID().slice(0, 8)}`,
      seq: nextSeq(),
      sessionId,
      taskId: spec.taskId ?? null,
      pluginId: spec.pluginId ?? null,
      role: spec.role,
      content: spec.content,
      metadata: spec.metadata || {},
      createdAt: spec.createdAt
    });
    if (sessionId === mainId) mainMessages.push(inserted);
    return inserted;
  };

  // Init system message
  pushMsg(mainId, {
    id: 'msg-demo-main-init',
    pluginId: 'codex',
    role: 'system',
    content: `IDE 总控端已创建会话「${mainTitle}」，初始挂载子分支 Agent：Codex，绑定工作目录：${DEMO_WS}。任务目标：${mainGoal}`,
    metadata: { kind: 'session_init', activePluginId: 'codex', workspacePath: DEMO_WS },
    createdAt: at(0)
  });

  // Turn 1: Master Plan -> Parallel Workers (DSH + ZCode) -> Reviewer Verify (ZCode)
  const mTurn1User = pushMsg(mainId, {
    id: 'msg-demo-main-t1-u',
    pluginId: 'codex',
    role: 'user',
    content: '请先由 Codex 拆解 demo-workspace 的计算模块与单测改进方案，然后并行交给 DSH 改实现、ZCode 补边界单测，最后完成验收。',
    createdAt: at(1)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t1-plan',
    taskId: 'demo-task-turn1',
    pluginId: 'codex',
    role: 'assistant',
    content: [
      '### 1. 任务分工拆解',
      '- **DSH（实现分支）**：完善 `src/calculator.js`，补齐输入校验与浮点精度处理。',
      '- **ZCode（测试分支）**：扩展 `tests/sample.test.js`，覆盖空数组、`NaN`、负数及极值断言。',
      '- **验收标准**：所有单测零失败，不引入外部运行时依赖。'
    ].join('\n'),
    metadata: {
      orchestrationStage: 'master_plan',
      orchestrationStageLabel: '主 Agent · 规划分工',
      model: 'gpt-5.3-codex',
      usage: { promptTokens: 820, completionTokens: 310 },
      latencyMs: 1680
    },
    createdAt: at(2)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t1-w1',
    taskId: 'demo-task-turn1',
    pluginId: 'dsh',
    role: 'assistant',
    content: [
      '已完成 `src/calculator.js` 核心增强：',
      '```js',
      'export function safeAverage(nums = []) {',
      '  if (!Array.isArray(nums) || nums.length === 0) return 0;',
      '  const valid = nums.filter((n) => Number.isFinite(n));',
      '  return valid.length ? Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(6)) : 0;',
      '}',
      '```'
    ].join('\n'),
    metadata: {
      orchestrationStage: 'worker_exec',
      orchestrationStageLabel: '并行实现 · 计算核心',
      model: 'deepseek-chat',
      touchedFiles: [{ path: 'src/calculator.js', action: 'modified' }],
      usage: { promptTokens: 940, completionTokens: 420 },
      latencyMs: 2150
    },
    createdAt: at(5)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t1-w2',
    taskId: 'demo-task-turn1',
    pluginId: 'zcode',
    role: 'assistant',
    content: '已并行完成 `tests/sample.test.js` 边界用例补充，覆盖空输入、非法非数字项与精度舍入验证。',
    metadata: {
      orchestrationStage: 'worker_exec',
      orchestrationStageLabel: '并行实现 · 边界单测',
      model: 'glm-4.7',
      touchedFiles: [{ path: 'tests/sample.test.js', action: 'modified' }],
      usage: { promptTokens: 780, completionTokens: 290 },
      latencyMs: 1840
    },
    createdAt: at(6)
  });
  const mTurn1Review = pushMsg(mainId, {
    id: 'msg-demo-main-t1-rev',
    taskId: 'demo-task-turn1',
    pluginId: 'zcode',
    role: 'assistant',
    content: '### 阶段验收结论\n- 计算实现与单测变更边界清晰，未发现文件写入冲突。\n- 第一阶段 2 项里程碑已完成，可继续推进异步任务队列优化。',
    metadata: {
      orchestrationStage: 'reviewer_verify',
      orchestrationStageLabel: '验收 Agent · 质量验收',
      model: 'glm-4.7',
      usage: { promptTokens: 610, completionTokens: 210 },
      latencyMs: 1320
    },
    createdAt: at(8)
  });

  // Handoff + Turn 2
  pushMsg(mainId, {
    id: 'msg-demo-main-handoff',
    pluginId: 'dsh',
    role: 'handoff',
    content: '主控端已切换子分支：Codex ➔ DSH（原因：架构拆解完毕，进入持续实现与单测验证）。已同步任务目标、4 项里程碑与变更文件上下文。',
    createdAt: at(11)
  });

  pushMsg(mainId, {
    id: 'msg-demo-main-t2-u',
    pluginId: 'dsh',
    role: 'user',
    content: '参考 Node.js 测试 runner 文档规范，顺手整理一下 calculator 导出接口与示例测试说明。',
    createdAt: at(12)
  });
  const mTurn2Reply = pushMsg(mainId, {
    id: 'msg-demo-main-t2-a',
    taskId: 'demo-task-turn2',
    pluginId: 'dsh',
    role: 'assistant',
    content: [
      '已按标准导出规范更新 `src/calculator.js` 与 `tests/sample.test.js`：',
      '1. 统一函数签名与 JSDoc 参数说明，避免隐式类型转换。',
      '2. 测试用例遵循原生测试结构，可点击查阅参考文档：[Node.js Test Runner 文档](https://nodejs.org/api/test.html)。'
    ].join('\n'),
    metadata: {
      model: 'deepseek-chat',
      touchedFiles: [
        { path: 'src/calculator.js', action: 'modified' },
        { path: 'tests/sample.test.js', action: 'modified' }
      ],
      usage: { promptTokens: 1420, completionTokens: 680 },
      latencyMs: 2450
    },
    createdAt: at(14)
  });

  // Turn 3 (includes master_plan intermediate stage + worker_exec with allowManualReview)
  pushMsg(mainId, {
    id: 'msg-demo-main-t3-u',
    pluginId: 'codex',
    role: 'user',
    content: '接着改造 src/task_queue.py，给队列增加并发控制和失败重试退避，做完后让我挑一个 Agent 验收。',
    createdAt: at(16)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t3-plan',
    taskId: 'demo-task-turn3',
    pluginId: 'codex',
    role: 'assistant',
    content: '### 队列改造规划\n- 在 `src/task_queue.py` 中增加 `max_workers` 信号量限流。\n- 异常任务按 `base_delay * (2 ** attempt)` 退避重试，最多 3 次。',
    metadata: {
      orchestrationStage: 'master_plan',
      orchestrationStageLabel: '主 Agent · 规划分工',
      model: 'gpt-5.3-codex',
      usage: { promptTokens: 690, completionTokens: 240 },
      latencyMs: 1410
    },
    createdAt: at(17)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t3-exec',
    taskId: 'demo-task-turn3',
    pluginId: 'dsh',
    role: 'assistant',
    content: [
      '已实现 `src/task_queue.py` 并发控制与退避重试逻辑：',
      '```python',
      'async def run_with_retry(coro_fn, max_retries=3, base_delay=0.2):',
      '    for attempt in range(max_retries + 1):',
      '        try:',
      '            return await coro_fn()',
      '        except Exception:',
      '            if attempt >= max_retries:',
      '                raise',
      '            await asyncio.sleep(base_delay * (2 ** attempt))',
      '```',
      '你可以从下方直接指定任意 Agent 发起针对本轮改动的验收。'
    ].join('\n'),
    metadata: {
      orchestrationStage: 'worker_exec',
      orchestrationStageLabel: '子 Agent · 执行',
      model: 'deepseek-chat',
      allowManualReview: true,
      touchedFiles: [{ path: 'src/task_queue.py', action: 'modified' }],
      usage: { promptTokens: 1180, completionTokens: 530 },
      latencyMs: 2290
    },
    createdAt: at(19)
  });

  // Turn 4 (final verification)
  pushMsg(mainId, {
    id: 'msg-demo-main-t4-u',
    pluginId: 'zcode',
    role: 'user',
    content: '请对目前全部修改做一次总结检查，列出后续可继续分叉探索的方向。',
    createdAt: at(21)
  });
  pushMsg(mainId, {
    id: 'msg-demo-main-t4-a',
    taskId: 'demo-task-turn4',
    pluginId: 'zcode',
    role: 'assistant',
    content: [
      '### 综合检查结果：通过',
      '- `src/calculator.js` 与 `tests/sample.test.js` 保持零外部依赖。',
      '- `src/task_queue.py` 已补全指数退避重试与并发上限控制。',
      '',
      '**建议可分支对比的两个方向**：',
      '1. 从第 2 轮分叉探索「Worker Pool 异步调度架构」；',
      '2. 从第 1 轮分叉验证「零依赖极简队列方案」。'
    ].join('\n'),
    metadata: {
      orchestrationStage: 'reviewer_verify',
      orchestrationStageLabel: '验收 Agent · 质量验收',
      model: 'glm-4.7',
      usage: { promptTokens: 1050, completionTokens: 390 },
      latencyMs: 1760
    },
    createdAt: at(22)
  });

  // Session 2: Branch 1 from Turn 2 (depth 1 under sess-demo-main)
  const branch1Id = 'sess-demo-branch-1';
  const branch1Label = '分支 1（异步并发重构）';
  const branch1Title = `${mainTitle} · ${branch1Label}`;
  const branch1MessagesPrefix = mainMessages.filter((m) => m.createdAt <= mTurn2Reply.createdAt);

  db.createSession({
    id: branch1Id,
    nodeId,
    title: branch1Title,
    goal: `${mainGoal}（探索 Worker Pool 并发重构）`,
    activePluginId: 'dsh',
    workspacePath: DEMO_WS,
    sharedContext: {
      ...JSON.parse(JSON.stringify(mainContext)),
      touchedFiles: mainContext.touchedFiles.filter((f) => f.updatedAt <= mTurn2Reply.createdAt + 1000),
      branch: {
        parentSessionId: mainId,
        parentTitle: mainTitle,
        branchLabel: branch1Label,
        branchPointMessageId: mTurn2Reply.id,
        branchPointSeq: mTurn2Reply.seq,
        branchPointSnippet: '已按标准导出规范更新 src/calculator.js 与 tests/sample.test.js',
        createdAt: at(25)
      },
      lineage: {
        kind: 'branch',
        sourceSessionId: mainId,
        sourceTitle: mainTitle,
        branchPointMessageId: mTurn2Reply.id,
        createdAt: at(25)
      }
    }
  });

  for (const m of branch1MessagesPrefix) {
    pushMsg(branch1Id, {
      pluginId: m.pluginId,
      role: m.role,
      content: m.content,
      metadata: { ...(m.metadata || {}), branchedFromMessageId: m.id },
      createdAt: m.createdAt
    });
  }
  pushMsg(branch1Id, {
    pluginId: 'dsh',
    role: 'handoff',
    content: `⑂ 已从「${mainTitle}」消息 #${mTurn2Reply.seq} 创建分支「${branch1Label}」，后续对话将在此分支独立演进。`,
    metadata: {
      kind: 'session_branch',
      parentSessionId: mainId,
      parentTitle: mainTitle,
      branchLabel: branch1Label,
      branchPointMessageId: mTurn2Reply.id,
      branchPointSeq: mTurn2Reply.seq
    },
    createdAt: at(25)
  });
  pushMsg(branch1Id, {
    pluginId: 'dsh',
    role: 'user',
    content: '在这条分支里，我们不走简单串行队列，直接评估引入固定大小 Worker Pool + 优先级队列的可行性。',
    createdAt: at(26)
  });
  pushMsg(branch1Id, {
    pluginId: 'dsh',
    role: 'assistant',
    content: '在本分支中可采用 `asyncio.PriorityQueue` 搭配 4 个常驻 Worker：\n- 高优先级交互任务优先出队，防止长任务饥饿；\n- 如需对比回原方案，可点击标题旁「分支自 …」胶囊直接切回主干会话。',
    metadata: {
      model: 'deepseek-chat',
      touchedFiles: [{ path: 'src/task_queue.py', action: 'modified' }],
      usage: { promptTokens: 980, completionTokens: 340 },
      latencyMs: 1890
    },
    createdAt: at(27)
  });

  // Session 3: Branch 2 from Turn 1 (depth 1 sibling under sess-demo-main)
  const branch2Id = 'sess-demo-branch-2';
  const branch2Label = '分支 2（极简零依赖方案）';
  const branch2Title = `${mainTitle} · ${branch2Label}`;
  const branch2Prefix = mainMessages.filter((m) => m.createdAt <= mTurn1Review.createdAt);

  db.createSession({
    id: branch2Id,
    nodeId,
    title: branch2Title,
    goal: '保持纯标准库与最小改动体积的极简分支实验',
    activePluginId: 'zcode',
    workspacePath: DEMO_WS,
    sharedContext: {
      goal: '保持纯标准库与最小改动体积的极简分支实验',
      milestones: mainContext.milestones.slice(0, 2),
      decisions: ['禁止新增三方包', '保留最简洁 API 表面'],
      touchedFiles: mainContext.touchedFiles.filter((f) => f.path !== 'src/task_queue.py'),
      openIssues: [],
      handoffLogs: [],
      branch: {
        parentSessionId: mainId,
        parentTitle: mainTitle,
        branchLabel: branch2Label,
        branchPointMessageId: mTurn1Review.id,
        branchPointSeq: mTurn1Review.seq,
        branchPointSnippet: '第一阶段 2 项里程碑已完成，可继续推进异步任务队列优化',
        createdAt: at(28)
      },
      lineage: {
        kind: 'branch',
        sourceSessionId: mainId,
        sourceTitle: mainTitle,
        branchPointMessageId: mTurn1Review.id,
        createdAt: at(28)
      }
    }
  });

  for (const m of branch2Prefix) {
    pushMsg(branch2Id, {
      pluginId: m.pluginId,
      role: m.role,
      content: m.content,
      metadata: { ...(m.metadata || {}), branchedFromMessageId: m.id },
      createdAt: m.createdAt
    });
  }
  pushMsg(branch2Id, {
    pluginId: 'zcode',
    role: 'handoff',
    content: `⑂ 已从「${mainTitle}」消息 #${mTurn1Review.seq} 创建分支「${branch2Label}」，后续对话将在此分支独立演进。`,
    metadata: {
      kind: 'session_branch',
      parentSessionId: mainId,
      parentTitle: mainTitle,
      branchLabel: branch2Label,
      branchPointMessageId: mTurn1Review.id,
      branchPointSeq: mTurn1Review.seq
    },
    createdAt: at(28)
  });
  pushMsg(branch2Id, {
    pluginId: 'zcode',
    role: 'user',
    content: '只保留最小 FIFO 队列与纯标准库实现，看看代码体积能否压到 50 行以内。',
    createdAt: at(29)
  });
  const b2Reply = pushMsg(branch2Id, {
    id: 'msg-demo-b2-reply',
    pluginId: 'zcode',
    role: 'assistant',
    content: '已裁剪掉复杂调度层，仅用标准库 `collections.deque` 实现轻量化版本，总计 38 行代码，冷启动耗时 < 5ms。',
    metadata: {
      model: 'glm-4.7',
      usage: { promptTokens: 710, completionTokens: 220 },
      latencyMs: 1120
    },
    createdAt: at(30)
  });

  // Session 4: Nested Sub-Branch (depth 2 under sess-demo-branch-2)
  const branch21Id = 'sess-demo-branch-2-1';
  const branch21Label = '基准测试子分支';
  const branch21Title = `${branch2Title} · ${branch21Label}`;

  db.createSession({
    id: branch21Id,
    nodeId,
    title: branch21Title,
    goal: '基于极简零依赖分支补充吞吐基准压测',
    activePluginId: 'codex',
    workspacePath: DEMO_WS,
    sharedContext: {
      goal: '基于极简零依赖分支补充吞吐基准压测',
      milestones: [
        {
          id: 'm-sub-1',
          title: '建立 10k 任务入队/出队吞吐基准脚手架',
          status: 'in_progress',
          ownerPlugin: 'codex',
          updatedAt: at(32)
        }
      ],
      decisions: ['基准脚本独立放置，不污染生产代码'],
      touchedFiles: [],
      openIssues: [],
      handoffLogs: [],
      branch: {
        parentSessionId: branch2Id,
        parentTitle: branch2Title,
        branchLabel: branch21Label,
        branchPointMessageId: b2Reply.id,
        branchPointSeq: b2Reply.seq,
        branchPointSnippet: '已裁剪掉复杂调度层，仅用标准库 collections.deque 实现轻量化版本',
        createdAt: at(31)
      },
      lineage: {
        kind: 'branch',
        sourceSessionId: branch2Id,
        sourceTitle: branch2Title,
        branchPointMessageId: b2Reply.id,
        createdAt: at(31)
      }
    }
  });

  pushMsg(branch21Id, {
    pluginId: 'zcode',
    role: 'user',
    content: '只保留最小 FIFO 队列与纯标准库实现，看看代码体积能否压到 50 行以内。',
    metadata: { branchedFromMessageId: mTurn1User.id },
    createdAt: at(29)
  });
  pushMsg(branch21Id, {
    pluginId: 'zcode',
    role: 'assistant',
    content: b2Reply.content,
    metadata: { model: 'glm-4.7', branchedFromMessageId: b2Reply.id },
    createdAt: at(30)
  });
  pushMsg(branch21Id, {
    pluginId: 'codex',
    role: 'handoff',
    content: `⑂ 已从「${branch2Title}」消息 #${b2Reply.seq} 创建分支「${branch21Label}」，后续对话将在此分支独立演进。`,
    metadata: {
      kind: 'session_branch',
      parentSessionId: branch2Id,
      parentTitle: branch2Title,
      branchLabel: branch21Label,
      branchPointMessageId: b2Reply.id,
      branchPointSeq: b2Reply.seq
    },
    createdAt: at(31)
  });
  pushMsg(branch21Id, {
    pluginId: 'codex',
    role: 'user',
    content: '在二级子分支跑一下 10,000 次出队延迟分布。',
    createdAt: at(32)
  });
  pushMsg(branch21Id, {
    pluginId: 'codex',
    role: 'assistant',
    content: '基准统计（二级分支独立记录）：P50 = 0.04ms，P99 = 0.19ms，适合高并发短任务场景。',
    metadata: {
      model: 'gpt-5.3-codex',
      usage: { promptTokens: 540, completionTokens: 175 },
      latencyMs: 980
    },
    createdAt: at(33)
  });

  // Session 5: Independent Duplicate inside demo-workspace
  const dupId = 'sess-demo-dup';
  const dupTitle = `${mainTitle} (副本)`;
  db.createSession({
    id: dupId,
    nodeId,
    title: dupTitle,
    goal: mainGoal,
    activePluginId: 'codex',
    workspacePath: DEMO_WS,
    sharedContext: {
      ...JSON.parse(JSON.stringify(mainContext)),
      lineage: {
        kind: 'duplicate',
        sourceSessionId: mainId,
        sourceTitle: mainTitle,
        createdAt: at(34)
      }
    }
  });
  for (const m of mainMessages) {
    pushMsg(dupId, {
      pluginId: m.pluginId,
      role: m.role,
      content: m.content,
      metadata: { ...(m.metadata || {}), clonedFromMessageId: m.id },
      createdAt: m.createdAt
    });
  }

  // Session 6: Second workspace folder (pc-ide) with alert node in Work Tree
  const ideAuditId = 'sess-demo-ide-audit';
  const ideAuditTitle = 'PC IDE 前端交互巡检与异常排查';
  const ideAuditGoal = '验证侧边栏、设置中心与工作树在异常中断时的兜底展示';
  db.createSession({
    id: ideAuditId,
    nodeId,
    title: ideAuditTitle,
    goal: ideAuditGoal,
    activePluginId: 'zcode',
    workspacePath: IDE_WS,
    sharedContext: {
      goal: ideAuditGoal,
      milestones: [
        {
          id: 'm-ide-1',
          title: '核查双栏设置中心与顶部快捷入口显隐状态',
          status: 'completed',
          ownerPlugin: 'codex',
          updatedAt: at(36)
        },
        {
          id: 'm-ide-2',
          title: '验证子分支异常报错后自动接力恢复',
          status: 'completed',
          ownerPlugin: 'zcode',
          updatedAt: at(39)
        }
      ],
      decisions: ['工作树需真实呈现失败红节点与后续接管节点'],
      touchedFiles: [
        {
          path: 'web/index.html',
          action: 'modified',
          pluginId: 'codex',
          summary: '顶部窗口入口与分支提示胶囊结构调整',
          updatedAt: at(36)
        },
        {
          path: 'web/js/ide-app.js',
          action: 'modified',
          pluginId: 'zcode',
          summary: '补充右侧栏收纳状态同步与异常兜底处理',
          updatedAt: at(39)
        }
      ],
      openIssues: [],
      handoffLogs: []
    }
  });

  pushMsg(ideAuditId, {
    pluginId: 'zcode',
    role: 'system',
    content: `IDE 总控端已创建会话「${ideAuditTitle}」，绑定工作目录：${IDE_WS}。`,
    metadata: { kind: 'session_init', activePluginId: 'zcode', workspacePath: IDE_WS },
    createdAt: at(35)
  });
  pushMsg(ideAuditId, {
    pluginId: 'dsh',
    role: 'user',
    content: '检查右侧边栏收纳后顶部入口是否同步隐藏/显示，如果中途 DSH 超时请由 ZCode 接手排查。',
    createdAt: at(36)
  });
  pushMsg(ideAuditId, {
    pluginId: 'dsh',
    role: 'alert',
    content: '子分支 [dsh] 执行失败：模拟演示异常（网关 504 超时），已保留现场供工作树与日志排查。',
    createdAt: at(37)
  });
  pushMsg(ideAuditId, {
    pluginId: 'zcode',
    role: 'assistant',
    content: 'ZCode 已自动接管并完成巡检：\n- `setRightCollapsed` 切换时 `#rightCollapsedTabs` 与面板互斥显隐正常。\n- 变更文件与工作树徽标计数同步无遗漏。',
    metadata: {
      model: 'glm-4.7',
      touchedFiles: [
        { path: 'web/index.html', action: 'modified' },
        { path: 'web/js/ide-app.js', action: 'modified' }
      ],
      usage: { promptTokens: 890, completionTokens: 270 },
      latencyMs: 1450
    },
    createdAt: at(39)
  });

  // Session 7: Archived session in pc-ide folder
  const archivedId = 'sess-demo-archived';
  const archivedTitle = '旧版原型调研（已归档示例）';
  db.createSession({
    id: archivedId,
    nodeId,
    title: archivedTitle,
    goal: '保留已归档历史调研记录用于检验归档折叠区',
    activePluginId: 'dsh',
    workspacePath: IDE_WS,
    sharedContext: {
      goal: '保留已归档历史调研记录用于检验归档折叠区',
      milestones: [
        {
          id: 'm-arch-1',
          title: '完成旧版单栏菜单调研并归档封存',
          status: 'completed',
          ownerPlugin: 'dsh',
          updatedAt: at(40)
        }
      ],
      decisions: ['迁移至双栏设置中心与独立思考强度选择器'],
      touchedFiles: [],
      openIssues: [],
      handoffLogs: []
    }
  });
  db.updateSession(archivedId, { status: 'archived' });
  pushMsg(archivedId, {
    pluginId: 'dsh',
    role: 'user',
    content: '整理一版早期交互调研结论后归档保留。',
    createdAt: at(40)
  });
  pushMsg(archivedId, {
    pluginId: 'dsh',
    role: 'assistant',
    content: '调研结论已归档保存。如需恢复为活跃会话，可在侧边栏底部展开「已归档会话」，点击右侧 `...` 选择「取消归档」。',
    metadata: { model: 'deepseek-chat' },
    createdAt: at(41)
  });

  // Session 8..16: 3-tier Multi-Concurrency Orchestration Showcase (Main -> 4 Concurrent Subtasks -> 4 Review Sessions + Bottom '...' Drawer)
  const orchMainId = 'sess-demo-orch-main';
  const orchMainTitle = '主会话 · 多并发协同与三级验收演示';
  const orchMainGoal = '演示主会话统筹拆解、4 路并发子会话独立执行、第三方验收会话嵌套与底部「···」按时间顺序自动收纳';

  const orchSpecs = [
    {
      subId: 'sess-demo-orch-sub1',
      revId: 'sess-demo-orch-rev1',
      index: 0,
      focus: '计算核精度增强',
      workerId: 'dsh',
      reviewerId: 'zcode',
      verdict: 'passed',
      seenAfterReview: true,
      collapsedToDrawer: true,
      doneOffset: 10,
      collapseOffset: 11,
      workerSummary: '已完成 `src/calculator.js` 精度舍入与空数组保护。',
      reviewSummary: '验收结论：通过。数值边界校验完整，零回归缺陷。'
    },
    {
      subId: 'sess-demo-orch-sub2',
      revId: 'sess-demo-orch-rev2',
      index: 1,
      focus: '边界单测补全',
      workerId: 'zcode',
      reviewerId: 'codex',
      verdict: 'passed',
      seenAfterReview: true,
      collapsedToDrawer: true,
      doneOffset: 14,
      collapseOffset: 15,
      workerSummary: '已补充 `tests/sample.test.js` 对 NaN / Infinity / 极值的断言覆盖。',
      reviewSummary: '验收结论：通过。核心分支覆盖充分，断言清晰无副作用。'
    },
    {
      subId: 'sess-demo-orch-sub3',
      revId: 'sess-demo-orch-rev3',
      index: 2,
      focus: '队列限流改造',
      workerId: 'dsh',
      reviewerId: 'zcode',
      verdict: 'passed',
      seenAfterReview: false,
      collapsedToDrawer: false,
      doneOffset: 18,
      collapseOffset: null,
      workerSummary: '已在 `src/task_queue.py` 加入 `Semaphore` 并发限流与任务超时保护。',
      reviewSummary: '验收结论：通过。点开本子会话或验收会话并切回主会话后，将自动收纳进底部「···」。'
    },
    {
      subId: 'sess-demo-orch-sub4',
      revId: 'sess-demo-orch-rev4',
      index: 3,
      focus: '超时退避压测',
      workerId: 'dsh',
      reviewerId: 'codex',
      verdict: 'needs_fix',
      seenAfterReview: false,
      collapsedToDrawer: false,
      doneOffset: 20,
      collapseOffset: null,
      workerSummary: '已新增高频重试压测脚本并记录 P99 耗时曲线。',
      reviewSummary: '验收结论：需修复。发现高并发退避抖动系数未做上限钳制，需保持展开提醒修复。'
    }
  ];

  db.createSession({
    id: orchMainId,
    nodeId,
    title: orchMainTitle,
    goal: orchMainGoal,
    activePluginId: 'codex',
    workspacePath: DEMO_WS,
    sharedContext: {
      goal: orchMainGoal,
      usedAgents: ['codex'],
      milestones: [
        { id: 'm-orch-1', title: 'Codex 主会话完成 4 路并发子任务分工', status: 'completed', ownerPlugin: 'codex', updatedAt: at(2) },
        { id: 'm-orch-2', title: '分片 #1~#3 子会话完成开发与第三方验收通过', status: 'completed', ownerPlugin: 'zcode', updatedAt: at(18) },
        { id: 'm-orch-3', title: '分片 #4 超时退避压测待根据验收建议修复', status: 'in_progress', ownerPlugin: 'codex', updatedAt: at(20) }
      ],
      decisions: [
        '主会话专注统筹与进度总览，详细过程沉淀在各子会话及嵌套验收会话',
        '仅多并发且已完成+验收通过的子会话，在用户查看并切回主会话后按时间顺序收纳进底部 ···'
      ],
      touchedFiles: [
        { path: 'src/calculator.js', action: 'modified', pluginId: 'dsh', summary: '精度增强与空输入校验', updatedAt: at(10) },
        { path: 'tests/sample.test.js', action: 'modified', pluginId: 'zcode', summary: '边界单测覆盖补全', updatedAt: at(14) },
        { path: 'src/task_queue.py', action: 'modified', pluginId: 'dsh', summary: '信号量限流与重试逻辑', updatedAt: at(18) }
      ],
      openIssues: ['分片 #4 需对退避抖动上限补充 clamp 校验'],
      handoffLogs: []
    }
  });

  pushMsg(orchMainId, {
    pluginId: 'codex',
    role: 'system',
    content: `IDE 总控端已创建主会话「${orchMainTitle}」，用于统筹多并发子会话开发与三级验收展示。`,
    metadata: { kind: 'session_init', activePluginId: 'codex', workspacePath: DEMO_WS },
    createdAt: at(1)
  });
  pushMsg(orchMainId, {
    pluginId: 'codex',
    role: 'user',
    content: '请拆分为 4 路并发子任务推进计算器、边界单测、队列限流与压测，并为每个子任务分配第三方模型执行验收。',
    createdAt: at(2)
  });
  pushMsg(orchMainId, {
    pluginId: 'codex',
    role: 'assistant',
    content: [
      '### 主 Agent 分工规划（4 路并发）',
      '- `#1 计算核精度增强` → DSH（验收：ZCode）',
      '- `#2 边界单测补全` → ZCode（验收：Codex）',
      '- `#3 队列限流改造` → DSH（验收：ZCode）',
      '- `#4 超时退避压测` → DSH（验收：Codex）'
    ].join('\n'),
    metadata: { orchestrationStage: 'master_plan', orchestrationStageLabel: '主 Agent 规划分工 (4路)', model: 'gpt-5.3-codex' },
    createdAt: at(3)
  });

  for (const sp of orchSpecs) {
    const subTitle = `子任务 #${sp.index + 1} · ${sp.focus}`;
    const revTitle = `验收 #${sp.index + 1} · ${sp.focus}`;

    db.createSession({
      id: sp.subId,
      nodeId,
      title: subTitle,
      goal: `分片 #${sp.index + 1}/4（${sp.focus}）｜来自主会话：${orchMainTitle}`,
      activePluginId: sp.workerId,
      workspacePath: DEMO_WS,
      sharedContext: {
        goal: `完成并发分片「${sp.focus}」实现与自测`,
        usedAgents: [sp.workerId],
        sessionHierarchy: {
          role: 'subtask',
          parentSessionId: orchMainId,
          rootSessionId: orchMainId,
          parentTitle: orchMainTitle,
          taskId: 'demo-task-orch',
          sliceIndex: sp.index,
          sliceTotal: 4,
          focus: sp.focus,
          isConcurrent: true,
          executionStatus: 'completed',
          reviewStatus: sp.verdict,
          seenAfterReview: sp.seenAfterReview,
          collapsedToDrawer: sp.collapsedToDrawer,
          completedAt: at(sp.doneOffset),
          collapsedAt: sp.collapseOffset ? at(sp.collapseOffset) : null,
          createdAt: at(4 + sp.index)
        },
        milestones: [{ id: `m-${sp.subId}`, title: `完成 ${sp.focus}`, status: 'completed', ownerPlugin: sp.workerId, updatedAt: at(sp.doneOffset - 1) }],
        decisions: [],
        touchedFiles: [],
        openIssues: sp.verdict === 'needs_fix' ? ['退避抖动上限未钳制'] : [],
        handoffLogs: []
      }
    });

    pushMsg(sp.subId, {
      pluginId: sp.workerId,
      role: 'system',
      content: `已创建子会话「${subTitle}」，指派 Agent：${sp.workerId}，上级会话：${orchMainTitle}。`,
      createdAt: at(4 + sp.index)
    });
    pushMsg(sp.subId, {
      pluginId: sp.workerId,
      role: 'user',
      content: `请执行并发分片 #${sp.index + 1}/4：${sp.focus}。`,
      createdAt: at(4.5 + sp.index)
    });
    pushMsg(sp.subId, {
      pluginId: sp.workerId,
      role: 'assistant',
      content: sp.workerSummary,
      metadata: { orchestrationStage: 'worker_exec', orchestrationStageLabel: `子 Agent #${sp.index + 1}/4 (${sp.workerId})` },
      createdAt: at(sp.doneOffset - 1)
    });
    pushMsg(sp.subId, {
      pluginId: sp.reviewerId,
      role: 'handoff',
      content: `第三方模型（${sp.reviewerId}）已完成验收，结论：【${sp.verdict === 'passed' ? '通过' : '需修复'}】。详情已记录在验收会话「${revTitle}」。`,
      metadata: {
        kind: 'review_completed',
        reviewVerdict: sp.verdict,
        jumpSessionId: sp.revId,
        jumpSessionRole: 'review',
        jumpSessionTitle: revTitle
      },
      createdAt: at(sp.doneOffset)
    });

    db.createSession({
      id: sp.revId,
      nodeId,
      title: revTitle,
      goal: `第三方模型（${sp.reviewerId}）对子会话「${subTitle}」执行质量验收`,
      activePluginId: sp.reviewerId,
      workspacePath: DEMO_WS,
      sharedContext: {
        goal: `独立验证「${sp.focus}」实现质量与边界正确性`,
        usedAgents: [sp.reviewerId],
        sessionHierarchy: {
          role: 'review',
          parentSessionId: sp.subId,
          rootSessionId: orchMainId,
          parentTitle: subTitle,
          taskId: 'demo-task-orch',
          sliceIndex: sp.index,
          sliceTotal: 4,
          focus: sp.focus,
          isConcurrent: true,
          executionStatus: 'completed',
          reviewStatus: sp.verdict,
          seenAfterReview: sp.seenAfterReview,
          collapsedToDrawer: false,
          completedAt: at(sp.doneOffset),
          createdAt: at(sp.doneOffset - 0.5)
        },
        milestones: [],
        decisions: [],
        touchedFiles: [],
        openIssues: [],
        handoffLogs: []
      }
    });

    pushMsg(sp.revId, {
      pluginId: sp.reviewerId,
      role: 'system',
      content: `已创建验收会话「${revTitle}」，指派第三方验收 Agent：${sp.reviewerId}，上级子会话：${subTitle}。`,
      createdAt: at(sp.doneOffset - 0.5)
    });
    pushMsg(sp.revId, {
      pluginId: sp.reviewerId,
      role: 'user',
      content: `请对子会话「${subTitle}」的产出执行质量验收：\n${sp.workerSummary}`,
      createdAt: at(sp.doneOffset - 0.3)
    });
    pushMsg(sp.revId, {
      pluginId: sp.reviewerId,
      role: 'assistant',
      content: sp.reviewSummary,
      metadata: { orchestrationStage: 'reviewer_verify', orchestrationStageLabel: `验收 Agent (${sp.reviewerId})` },
      createdAt: at(sp.doneOffset)
    });

    pushMsg(orchMainId, {
      pluginId: sp.workerId,
      role: 'assistant',
      content: `已完成子任务 **${subTitle}**：\n> ${sp.workerSummary}`,
      metadata: {
        orchestrationStage: 'worker_exec',
        orchestrationStageLabel: `子 Agent #${sp.index + 1}/4 (${sp.workerId})`,
        jumpSessionId: sp.subId,
        jumpSessionRole: 'subtask',
        jumpSessionTitle: subTitle
      },
      createdAt: at(sp.doneOffset - 1)
    });
    pushMsg(orchMainId, {
      pluginId: sp.reviewerId,
      role: 'assistant',
      content: `### 验收结论（${subTitle}）：${sp.verdict === 'passed' ? '✓ 通过' : '⚠ 需修复'}\n${sp.reviewSummary}`,
      metadata: {
        orchestrationStage: 'reviewer_verify',
        orchestrationStageLabel: `验收 Agent (${sp.reviewerId}) · #${sp.index + 1}`,
        reviewVerdict: sp.verdict,
        jumpSessionId: sp.revId,
        jumpSessionRole: 'review',
        jumpSessionTitle: revTitle,
        subtaskSessionId: sp.subId
      },
      createdAt: at(sp.doneOffset)
    });
  }

  const allSessions = db.listSessions();
  console.log(
    JSON.stringify(
      {
        seededDemoSessions: allSessions.filter((s) => s.id.startsWith('sess-demo-')).length,
        totalSessions: allSessions.length,
        sessions: allSessions.map((s) => ({
          id: s.id,
          title: s.title,
          workspacePath: s.workspacePath,
          sessionRole: s.sessionRole,
          usedAgents: s.usedAgents,
          activePluginId: s.activePluginId,
          parentSessionId: s.parentSessionId,
          collapsedToDrawer: Boolean(s.sessionHierarchy?.collapsedToDrawer),
          status: s.status,
          lineageKind: s.lineage?.kind || null,
          messages: db.listAllMessages(s.id).length
        }))
      },
      null,
      2
    )
  );
} finally {
  db.close();
}
