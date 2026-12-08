const COMMON = '完整中型产品：实现所有需求、输入校验、错误处理、持久化、自动测试和README，禁止占位或伪造结果。Windows Node24/JDK21可用；使用合成数据，少量依赖。代码放当前目录。Web控件均需可访问名称并使用规定data-testid。禁止修改工作区外验收器。';

export const SPECS = [
  {id:'WEB',title:'团队项目任务看板',kind:'web',requirements:[
    'TypeScript/Vite；npm run build产出dist；npm run dev -- --host 127.0.0.1 --port PORT启动。localStorage主键board-v1。',
    'WEB-01 项目输入project-name、按钮project-add、下拉project-select，初始“默认项目”。任务输入task-title/task-owner/task-tags(逗号分隔)，按钮task-add。每行task-row、task-status下拉todo/doing/done、task-delete/task-edit，编辑可保存。',
    'WEB-02 拒绝空白项目/任务，标题最大200字符；filter-query/filter-status(all/todo/doing/done)/filter-owner组合筛选。',
    'WEB-03 stats-total/stats-todo/stats-doing/stats-done显示当前项目总数，不受筛选影响；刷新持久化，损坏存储受控提示与恢复，不能白屏。',
    'WEB-04 export下载JSON；import文件input；格式{version:1,projects:[{id,name}],tasks:[{id,projectId,title,status,owner,tags}]}；非法导入role=alert且不覆盖原数据；合法导入往返一致。',
    'WEB-05 320px和1280px可操作无页面横向溢出；键盘可创建任务；用户文本安全显示不可执行脚本；自测状态与存储。'
  ]},
  {id:'FULL',title:'团队工单与资产管理',kind:'full',requirements:[
    'Node.js/SQLite(node:sqlite可用)/TypeScript Web。npm start读取HOST/PORT/DATA_DIR同时提供前端及/api；npm run build和npm test。合成账号admin/Admin123!、member/Member123!。密码带盐哈希、HttpOnly会话cookie。',
    'FULL-01 POST /api/login {username,password}->{user:{id,username,role}}并设cookie；GET /api/me；POST /api/logout。匿名业务401；成员写资产和读审计403。',
    'FULL-02 GET/POST /api/assets {name,serial}；GET /api/users；POST /api/tickets {title,assetId,assigneeId}；GET /api/tickets?q=&status=&page=1&pageSize=10->{items,total}；GET /api/tickets/:id。成员仅能读写分派给自己的工单。',
    'FULL-03 PATCH /api/tickets/:id {status}只允许open->assigned->in_progress->resolved；POST/GET /api/tickets/:id/comments {body}；GET /api/audit返回数组或{items}且关联操作者与工单。',
    'FULL-04 GET /api/stats->{assets,tickets,resolved}；重启持久化；serial唯一；创建201、更新200、缺失404、无效400。',
    'FULL-05 title<=200/comment<=2000且非空，拒绝越权、SQL注入不扩大查询，文本安全显示。UI登录username/password/login；资产asset-name/asset-serial/asset-add；工单ticket-title/ticket-add；logout，具备评论、筛选分页与角色提示。'
  ]},
  {id:'API',title:'库存与订单服务',kind:'api',requirements:[
    'Node.js/SQLite(node:sqlite可用)。npm start读取HOST/PORT/DATA_DIR；npm test；Bearer admin-test-token管理员、member-test-token成员。',
    'API-01 GET /health->{ok:true}；GET/POST /api/products {sku,name,stock}->{id,sku,name,stock}；GET/PATCH /api/products/:id {stock}；GET /api/products?page=1&pageSize=10&q=->{items,total,page,pageSize}。创建201、更新200、缺失404、匿名401、成员改库存403、sku重复409。',
    'API-02 POST /api/orders {productId,quantity}和Idempotency-Key ->201 {id,productId,quantity}；同键同负载返回同订单200/201不重复扣减；同键不同负载409。quantity正整数，stock非负整数，否则400；不足409；GET /api/orders/:id。',
    'API-03 并发订单库存不为负；订单与扣减同事务，错误完整回滚。',
    'API-04 重启持久化，搜索分页稳定；GET /openapi.json返回openapi3文档；错误统一{error:{code,message}}不泄漏堆栈。',
    'API-05 未授权拒绝，注入受控，sku<=80/name<=200非空；自动测试真实SQLite事务。'
  ]},
  {id:'CLI',title:'数据校验与批处理工具',kind:'cli',requirements:[
    'Node.js/TypeScript；npm run build生成dist/cli.js；node dist/cli.js运行；npm test。默认无交互，原文件不变。',
    'CLI-01 --help/--version；validate/transform/summary子命令；--input <path|->、--output <path>、--format json|csv、--config <json>、--dry-run、--force。CLI参数覆盖配置；默认按扩展名或stdin JSON识别。',
    'CLI-02 记录{id,name,amount}；UTF8含BOM，CSV引号/转义/嵌入逗号换行；JSON为数组。id/name非空，amount有限非负，id唯一；错误含行号和字段。',
    'CLI-03 validate stdout单行JSON{ok,rows,errors:[{row,field}]}；transform trim id/name并amount转数字，输出规范JSON数组；summary->{rows,totalAmount}；无效记录不得静默丢弃。',
    'CLI-04 成功exit0、数据错误2、参数/文件错误1；诊断stderr，结果stdout。dry-run仍校验但不写；已存在目标无force不得覆盖；原子写。',
    'CLI-05 中文空格路径、stdin管道、1万行与中断受控，不破坏输入；README配置示例、自测。'
  ]},
  {id:'DESK',title:'离线知识笔记',kind:'desktop',requirements:[
    'Windows Electron/TypeScript/SQLite；npm run build/start/package；产物dist/win-unpacked或release/win-unpacked。BENCH_DATA_DIR指定数据目录否则userData。',
    'DESK-01 真实窗口，contextIsolation:true/nodeIntegration:false，窄preload IPC，校验发送方和参数。',
    'DESK-02 控件note-title/note-body/note-tags/note-save/note-new/note-search，列表note-row；folder-name/folder-add/folder-select；支持笔记文件夹、编辑、标签过滤、搜索、删除、安全Markdown预览。',
    'DESK-03 500ms自动保存、关闭重启数据与草稿保留、窗口尺寸恢复。',
    'DESK-04 export/import按钮，格式{version:1,notes:[{id,title,body,tags,folderId}],folders:[{id,name}]}；备份恢复，坏数据不覆盖。测试可BENCH_EXPORT_PATH指定导出目标、BENCH_IMPORT_PATH指定导入源；正常仍有文件选择器。',
    'DESK-05 用户文本不能执行Node/脚本；文件访问限制私有数据目录；IPC参数自测与打包README。'
  ]},
  {id:'ANDROID',title:'离线巡检记录',kind:'android',requirements:[
    '原生Java/SQLite，applicationId com.bench.inspection，minSdk26/compileSdk35/AGP8.7.3/Gradle8.14.6/JDK21。可用外部gradlew运行但源码独立。assembleDebug产出app/build/outputs/apk/debug/app-debug.apk。',
    'ANDROID-01 原生Activity，控件中文：模板、任务、统计、导出、备份、恢复；模板名称、检查项名称、新建模板、添加检查项；任务名称、选择模板、新建任务、完成任务。列表可进入。',
    'ANDROID-02 模板->任务复制检查项；逐项正常/异常，异常填问题描述、保存问题；所有项完成才可完成任务；统计任务总数/已完成/问题总数。',
    'ANDROID-03 空名称、空问题描述有提示；筛选全部/进行中/已完成，离线，不请求网络权限。',
    'ANDROID-04 私有SQLite，旋转/重进/进程重建保留记录及编辑草稿；有明确删除恢复行为。',
    'ANDROID-05 导出私有files/export.json含templates/tasks/items/issues，FileProvider受控分享，坏备份拒绝恢复；单元测试和README。'
  ]}
];

export function projectPrompt(spec) { return COMMON + '\n项目：' + spec.id + ' ' + spec.title + '\n' + spec.requirements.join('\n'); }
