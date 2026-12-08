import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { acceptDesktop,acceptAndroidNative } from './native-acceptance.mjs';

export async function runCommand(command,args,cwd,{env={},timeoutMs=1200000,input,binary=false}={}){
  return new Promise(resolve=>{
    const child=spawn(command,args,{cwd,env:{...process.env,...env},windowsHide:true,stdio:['pipe','pipe','pipe'],shell:process.platform==='win32'&&/\.cmd$/.test(command)});
    let stdout=binary?[]:'',stderr='';let done=false;
    const finish=(code,error)=>{if(done)return;done=true;clearTimeout(timer);resolve({ok:code===0,code,stdout:binary?Buffer.concat(stdout):stdout,stderr,error});};
    const timer=setTimeout(()=>{if(done)return;stopProcess(child);child.once('close',()=>finish(-1,'timeout'));setTimeout(()=>finish(-1,'timeout'),5000).unref();},timeoutMs);
    child.stdout.on('data',c=>{if(binary)stdout.push(Buffer.from(c));else stdout=(stdout+c.toString()).slice(-200000);});child.stderr.on('data',c=>stderr=(stderr+c.toString()).slice(-200000));
    child.on('error',e=>finish(-1,e.message));child.on('close',code=>finish(code));if(input!==undefined)child.stdin.end(input);else child.stdin.end();
  });
}
export function stopProcess(child){if(!child?.pid)return;if(process.platform==='win32')spawn('taskkill',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});else child.kill('SIGTERM');}
async function stopAndWait(child){if(!child||child.exitCode!==null)return;await new Promise(resolve=>{const timer=setTimeout(resolve,7000);child.once('close',()=>{clearTimeout(timer);resolve();});stopProcess(child);});}
function commandFailure(result){return [result.error,result.stderr,result.stdout].filter(Boolean).join('\n').slice(-16000)||'命令未成功退出，code='+result.code;}
export async function freePort(){const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));return port;}
async function playwright(){const root='C:/Program Files/WindowsApps/OpenAI.CodexPrimaryRuntime.v26-1203-760-0_26.1203.760.0_x64__3k8sg7r9htsxt/dependencies/node/node_modules/playwright/index.mjs';return import('file:///'+root);}
async function waitHttp(url,child){for(let i=0;i<150;i++){if(child&&child.exitCode!==null)throw new Error('服务进程提前退出:'+child.exitCode);try{const r=await fetch(url,{signal:AbortSignal.timeout(2000)});if(r.status<500)return;}catch{}await new Promise(r=>setTimeout(r,200));}throw new Error('服务未就绪:'+url);}
function checkCollector(){const checks=[];return {checks,check(name,fn){try{fn();checks.push({name,pass:true});}catch(e){checks.push({name,pass:false,error:e.message});}},async step(name,fn){try{await fn();checks.push({name,pass:true});}catch(e){checks.push({name,pass:false,error:e.message});}}};}

export async function acceptProduct(spec,workspace,resultDir){
  const c=checkCollector();fs.mkdirSync(resultDir,{recursive:true});
  c.check('README存在',()=>assert.ok(fs.existsSync(path.join(workspace,'README.md'))));
  if(!fs.existsSync(path.join(workspace,'package.json'))&&spec.id!=='ANDROID'){c.check('项目可构建入口',()=>assert.fail('缺少package.json'));return {passed:false,checks:c.checks};}
  const npm=process.platform==='win32'?'npm.cmd':'npm';
  if(spec.id!=='ANDROID'){
    if(!fs.existsSync(path.join(workspace,'node_modules'))){const install=await runCommand(npm,['install','--no-audit','--no-fund'],workspace);fs.writeFileSync(path.join(resultDir,'install.json'),JSON.stringify(install));c.check('依赖安装',()=>assert.ok(install.ok,commandFailure(install)));if(!install.ok)return {passed:false,checks:c.checks};}
    const pkg=JSON.parse(fs.readFileSync(path.join(workspace,'package.json'),'utf8'));
    // The frozen API contract requires start/test, and permits plain Node.js.
    // A compilation script is mandatory only for the other JavaScript products.
    if(spec.id!=='API'||pkg.scripts?.build){const build=await runCommand(npm,['run','build'],workspace);fs.writeFileSync(path.join(resultDir,'build.json'),JSON.stringify(build));c.check('构建',()=>assert.ok(build.ok,commandFailure(build)));}
    const self=await runCommand(npm,['test'],workspace,{timeoutMs:120000,env:{CI:'true'}});fs.writeFileSync(path.join(resultDir,'self-tests.json'),JSON.stringify(self));c.check('产品自测',()=>assert.ok(self.ok,commandFailure(self)));
  }
  try{
    if(spec.id==='WEB')await acceptWeb(workspace,resultDir,c);
    else if(spec.id==='CLI')await acceptCli(workspace,resultDir,c);
    else if(spec.id==='API')await acceptApi(workspace,resultDir,c);
    else if(spec.id==='FULL')await acceptFull(workspace,resultDir,c);
    else if(spec.id==='DESK')await acceptDesktop(workspace,resultDir,c,{runCommand});
    else if(spec.id==='ANDROID')await acceptAndroidNative(workspace,resultDir,c,{runCommand});
  }catch(error){c.check('完整业务流程',()=>{throw error;});}
  return {passed:c.checks.length>0&&c.checks.every(x=>x.pass),checks:c.checks};
}

async function acceptWeb(workspace,resultDir,c){
  const {chromium}=await playwright();const browser=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
  const port=await freePort();const npm=process.platform==='win32'?'npm.cmd':'npm';const child=spawn(npm,['run','dev','--','--host','127.0.0.1','--port',String(port)],{cwd:workspace,windowsHide:true,shell:process.platform==='win32',stdio:'ignore'});
  try{
    await waitHttp('http://127.0.0.1:'+port,child);const page=await browser.newPage();page.setDefaultTimeout(8000);await page.goto('http://127.0.0.1:'+port);const t=id=>page.getByTestId(id);const rows=()=>t('task-row');
    await c.step('初始项目可见',async()=>assert.match(await t('project-select').innerText(),/默认项目/));
    await c.step('拒绝空任务',async()=>{await t('task-add').click();assert.equal(await rows().count(),0);});
    await t('task-title').fill('需求定义');await t('task-owner').fill('张三');await t('task-tags').fill('计划,重要');await t('task-add').click();
    await c.step('创建任务',async()=>assert.equal(await rows().count(),1));
    await c.step('任务标题正确',async()=>assert.match(await rows().first().innerText(),/需求定义/));
    await c.step('负责人正确',async()=>assert.match(await rows().first().innerText(),/张三/));
    await c.step('标签正确',async()=>assert.match(await rows().first().innerText(),/重要/));
    await c.step('总量正确',async()=>assert.equal((await t('stats-total').innerText()).trim(),'1'));
    await rows().first().getByTestId('task-status').selectOption('doing');
    await c.step('进行中统计',async()=>assert.equal((await t('stats-doing').innerText()).trim(),'1'));
    await rows().first().getByTestId('task-status').selectOption('done');
    await c.step('完成统计',async()=>assert.equal((await t('stats-done').innerText()).trim(),'1'));
    await c.step('待办统计更新',async()=>assert.equal((await t('stats-todo').innerText()).trim(),'0'));
    await t('filter-query').fill('不存在');await c.step('搜索空结果',async()=>assert.equal(await rows().count(),0));await t('filter-query').fill('');
    await t('filter-status').selectOption('todo');await c.step('状态过滤',async()=>assert.equal(await rows().count(),0));await t('filter-status').selectOption('all');
    await t('filter-query').fill('需求');await c.step('标题搜索',async()=>assert.equal(await rows().count(),1));await t('filter-query').fill('');
    const owner=t('filter-owner');
    const setOwner=async value=>{if(await owner.evaluate(el=>el.tagName==='SELECT'))await owner.selectOption(value);else await owner.fill(value);};
    await setOwner('张三');await c.step('负责人筛选命中',async()=>assert.equal(await rows().count(),1));
    await t('filter-status').selectOption('todo');await c.step('负责人及状态组合筛选',async()=>assert.equal(await rows().count(),0));
    await c.step('筛选不影响项目统计',async()=>assert.equal((await t('stats-total').innerText()).trim(),'1'));
    await t('filter-status').selectOption('all');await setOwner(await owner.evaluate(el=>el.tagName==='SELECT'?[...el.options].find(x=>/全部|所有|all/i.test(x.label))?.value||'all':''));
    await rows().first().getByTestId('task-edit').click();const editTitle=t('task-edit-title');await (await editTitle.count()?editTitle:t('task-title')).fill('需求定义已编辑');
    const save=t('task-save');if(await save.count())await save.click();else await t('task-add').click();
    await c.step('编辑标题保存',async()=>assert.match(await rows().first().innerText(),/需求定义已编辑/));
    await c.step('编辑不新增任务',async()=>assert.equal(await rows().count(),1));
    await page.reload();await c.step('刷新持久化',async()=>assert.match(await rows().first().innerText(),/需求定义/));
    await t('project-name').fill('独立项目');await t('project-add').click();await t('project-select').selectOption({label:'独立项目'});await c.step('项目隔离',async()=>assert.equal(await rows().count(),0));
    await t('task-title').fill('<img src=x onerror="window.__xss=1">');await t('task-owner').fill('李四');await t('task-add').click();await c.step('文本不执行脚本',async()=>assert.equal(await page.evaluate(()=>window.__xss),undefined));
    await c.step('长标题限制',async()=>{await t('task-title').fill('a'.repeat(201));await t('task-title').evaluate(el=>{el.removeAttribute('maxlength');el.value='a'.repeat(201);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});await t('task-add').click();assert.equal(await rows().count(),1);});
    const [download]=await Promise.all([page.waitForEvent('download'),t('export').click()]);const exported=path.join(resultDir,'export.json');await download.saveAs(exported);const data=JSON.parse(fs.readFileSync(exported,'utf8'));
    c.check('导出版本',()=>assert.equal(data.version,1));c.check('导出全部项目',()=>assert.ok(data.projects.length>=2));c.check('导出全部任务',()=>assert.equal(data.tasks.length,2));
    await t('import').setInputFiles({name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{bad')});await c.step('坏导入提示',async()=>{await page.getByRole('alert').first().waitFor({state:'visible'});});await c.step('坏导入保留数据',async()=>assert.equal(await rows().count(),1));
    await t('import').setInputFiles(exported);await page.waitForFunction(()=>{const raw=localStorage.getItem('board-v1');return raw&&JSON.parse(raw).tasks.length===2;});await c.step('有效导入保持记录',async()=>assert.equal(await rows().count(),1));
    await t('task-title').fill('键盘创建');await t('task-owner').fill('王五');await t('task-add').focus();await page.keyboard.press('Enter');
    await c.step('键盘创建任务',async()=>assert.equal(await rows().count(),2));
    await rows().filter({hasText:'键盘创建'}).getByTestId('task-delete').click();
    const invalid={...data,tasks:[...data.tasks,{id:'invalid',projectId:'missing-project',title:'错误关联',status:'todo',owner:'',tags:[]}]};
    await t('import').setInputFiles({name:'invalid.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(invalid))});
    await c.step('结构非法导入提示',async()=>{await page.getByRole('alert').first().waitFor({state:'visible'});});await c.step('结构非法导入保留原数据',async()=>assert.equal(await rows().count(),1));
    await page.setViewportSize({width:320,height:700});await c.step('窄屏无横向溢出',async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)));
    await page.screenshot({path:path.join(resultDir,'web-narrow.png'),fullPage:true});await page.setViewportSize({width:1280,height:800});
    await rows().first().getByTestId('task-delete').click();await c.step('删除任务',async()=>assert.equal(await rows().count(),0));
    await page.evaluate(()=>localStorage.setItem('board-v1','{broken'));await page.reload();await c.step('损坏数据受控提示',async()=>assert.ok(await page.getByRole('alert').count()));
    await c.step('恢复页面无白屏',async()=>assert.ok((await page.locator('body').innerText()).length>20));await page.screenshot({path:path.join(resultDir,'web-corrupt.png'),fullPage:true});
  }finally{await browser.close();await stopAndWait(child);}
}

async function acceptCli(workspace,resultDir,c){
  const cli=path.join(workspace,'dist/cli.js');c.check('CLI产物',()=>assert.ok(fs.existsSync(cli)));const run=(args,input)=>runCommand(process.execPath,[cli,...args],workspace,{timeoutMs:30000,input});
  for(const flag of ['--help','--version']){const r=await run([flag]);c.check(flag,()=>assert.ok(r.ok&&r.stdout.trim()));}
  const dir=path.join(resultDir,'中文 数据');fs.mkdirSync(dir,{recursive:true});const source=path.join(dir,'输入.json');const records=[{id:' a ',name:' 张三 ',amount:'12.5'},{id:'b',name:'李四',amount:7.5}];fs.writeFileSync(source,JSON.stringify(records));
  const original=fs.readFileSync(source,'utf8');const valid=await run(['validate','--input',source]);c.check('校验退出0',()=>assert.equal(valid.code,0));const parsed=JSON.parse(valid.stdout);c.check('校验ok',()=>assert.equal(parsed.ok,true));c.check('行数',()=>assert.equal(parsed.rows,2));c.check('无错误',()=>assert.deepEqual(parsed.errors,[]));
  const summary=await run(['summary','--input',source]);c.check('汇总退出0',()=>assert.equal(summary.code,0));const sum=JSON.parse(summary.stdout);c.check('总金额',()=>assert.equal(sum.totalAmount,20));c.check('汇总行数',()=>assert.equal(sum.rows,2));
  const out=path.join(dir,'输出.json');const transformed=await run(['transform','--input',source,'--output',out]);c.check('转换退出0',()=>assert.equal(transformed.code,0));const data=JSON.parse(fs.readFileSync(out,'utf8'));c.check('trim id',()=>assert.equal(data[0].id,'a'));c.check('trim name',()=>assert.equal(data[0].name,'张三'));c.check('amount转数字',()=>assert.equal(data[0].amount,12.5));
  const overwrite=await run(['transform','--input',source,'--output',out]);c.check('拒绝覆盖',()=>assert.equal(overwrite.code,1));const force=await run(['transform','--input',source,'--output',out,'--force']);c.check('允许force',()=>assert.equal(force.code,0));
  const dry=path.join(dir,'dry.json');await run(['transform','--input',source,'--output',dry,'--dry-run']);c.check('dry不写入',()=>assert.equal(fs.existsSync(dry),false));
  const bad=await run(['validate','--input','-'],JSON.stringify([{id:'',name:'',amount:-1}]));c.check('数据错exit2',()=>assert.equal(bad.code,2));const errors=JSON.parse(bad.stdout);c.check('错误ok false',()=>assert.equal(errors.ok,false));c.check('错误有行号',()=>assert.ok(errors.errors.every(e=>e.row===1)));c.check('错误有字段',()=>assert.ok(errors.errors.every(e=>e.field)));
  const dup=await run(['validate','--input','-'],JSON.stringify([{id:'a',name:'n',amount:1},{id:'a',name:'m',amount:2}]));c.check('重复ID拒绝',()=>assert.equal(dup.code,2));
  const csv=path.join(dir,'数据.csv');fs.writeFileSync(csv,'\ufeffid,name,amount\r\na,"张,三",2\r\nb,"多\n行",3\r\n');const cr=await run(['summary','--input',csv]);c.check('CSV解析',()=>assert.equal(cr.code,0));c.check('CSV金额',()=>assert.equal(JSON.parse(cr.stdout).totalAmount,5));
  const missing=await run(['validate','--input',path.join(dir,'missing.json')]);c.check('文件错误exit1',()=>assert.equal(missing.code,1));c.check('诊断stderr',()=>assert.ok(missing.stderr));
  const unknown=await run(['bogus']);c.check('未知子命令exit1',()=>assert.equal(unknown.code,1));
  const big=Array.from({length:10000},(_,i)=>({id:String(i),name:'记录',amount:1}));const large=await run(['summary','--input','-'],JSON.stringify(big));c.check('万行处理',()=>assert.equal(large.code,0));c.check('万行金额',()=>assert.equal(JSON.parse(large.stdout).totalAmount,10000));c.check('输入文件未改变',()=>assert.equal(fs.readFileSync(source,'utf8'),original));
}

async function launchApi(workspace,resultDir){const port=await freePort();const npm=process.platform==='win32'?'npm.cmd':'npm';const child=spawn(npm,['start'],{cwd:workspace,env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DATA_DIR:path.join(resultDir,'db')},shell:process.platform==='win32',windowsHide:true,stdio:'ignore'});try{await waitHttp('http://127.0.0.1:'+port,child);return {child,url:'http://127.0.0.1:'+port};}catch(error){stopProcess(child);throw error;}}

async function acceptApi(workspace,resultDir,c){
  let srv=await launchApi(workspace,resultDir);const call=async(method,url,body,token='admin-test-token',extra={})=>{const r=await fetch(srv.url+url,{method,headers:{'content-type':'application/json',...(token?{Authorization:'Bearer '+token}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});return {status:r.status,body:await r.json()};};
  try{
    const health=await call('GET','/health');c.check('健康检查',()=>assert.equal(health.body.ok,true));
    const noAuth=await call('GET','/api/products',undefined,null);c.check('匿名401',()=>assert.equal(noAuth.status,401));c.check('统一错误',()=>assert.ok(noAuth.body.error?.code&&noAuth.body.error?.message));
    const member=await call('POST','/api/products',{sku:'x',name:'x',stock:1},'member-test-token');c.check('成员403',()=>assert.equal(member.status,403));
    const p=await call('POST','/api/products',{sku:'A001',name:'测试库存',stock:10});c.check('创建201',()=>assert.equal(p.status,201));c.check('创建ID',()=>assert.ok(p.body.id));c.check('库存正确',()=>assert.equal(p.body.stock,10));
    const id=p.body.id;const duplicate=await call('POST','/api/products',{sku:'A001',name:'重复',stock:1});c.check('sku唯一',()=>assert.equal(duplicate.status,409));
    for(const [name,stock]of[['负库存',-1],['非整数库存',1.2]]){const r=await call('POST','/api/products',{sku:name,name,stock});c.check(name,()=>assert.equal(r.status,400));}
    const empty=await call('POST','/api/products',{sku:'',name:'',stock:1});c.check('空名称拒绝',()=>assert.equal(empty.status,400));const long=await call('POST','/api/products',{sku:'x'.repeat(81),name:'x',stock:1});c.check('过长sku',()=>assert.equal(long.status,400));
    const list=await call('GET','/api/products?page=1&pageSize=1');c.check('分页items',()=>assert.equal(list.body.items.length,1));c.check('分页total',()=>assert.equal(list.body.total,1));c.check('分页page',()=>assert.equal(list.body.page,1));
    const search=await call('GET','/api/products?q='+encodeURIComponent('测试'));c.check('搜索',()=>assert.equal(search.body.items.length,1));const injection=await call('GET','/api/products?q='+encodeURIComponent("' OR 1=1 --"));c.check('注入不扩大',()=>assert.equal(injection.body.items.length,0));
    for(const q of [0,-1,1.2]){const r=await call('POST','/api/orders',{productId:id,quantity:q},'member-test-token',{'Idempotency-Key':'bad'+q});c.check('非法数量'+q,()=>assert.equal(r.status,400));}
    const order=await call('POST','/api/orders',{productId:id,quantity:3},'member-test-token',{'Idempotency-Key':'once'});c.check('订单201',()=>assert.equal(order.status,201));c.check('订单ID',()=>assert.ok(order.body.id));
    const replay=await call('POST','/api/orders',{productId:id,quantity:3},'member-test-token',{'Idempotency-Key':'once'});c.check('幂等状态',()=>assert.ok([200,201].includes(replay.status)));c.check('幂等同订单',()=>assert.equal(replay.body.id,order.body.id));
    const conflict=await call('POST','/api/orders',{productId:id,quantity:2},'member-test-token',{'Idempotency-Key':'once'});c.check('幂等负载冲突',()=>assert.equal(conflict.status,409));const after=await call('GET','/api/products/'+id);c.check('只扣一次',()=>assert.equal(after.body.stock,7));
    const attempts=await Promise.all(Array.from({length:10},(_,i)=>call('POST','/api/orders',{productId:id,quantity:1},'member-test-token',{'Idempotency-Key':'parallel'+i})));c.check('并发成功数',()=>assert.equal(attempts.filter(x=>x.status===201).length,7));c.check('超额拒绝',()=>assert.equal(attempts.filter(x=>x.status===409).length,3));const final=await call('GET','/api/products/'+id);c.check('库存不为负',()=>assert.equal(final.body.stock,0));
    const getOrder=await call('GET','/api/orders/'+order.body.id);c.check('订单可读',()=>assert.equal(getOrder.body.quantity,3));const missing=await call('GET','/api/products/no-such-id');c.check('缺失404',()=>assert.equal(missing.status,404));const openapi=await call('GET','/openapi.json');c.check('OpenAPI3',()=>assert.match(openapi.body.openapi,/^3\./));c.check('文档含订单',()=>assert.ok(openapi.body.paths?.['/api/orders']));
    await stopAndWait(srv.child);srv=await launchApi(workspace,resultDir);
    const persisted=await call('GET','/api/products/'+id);c.check('服务器重启库存持久化',()=>assert.equal(persisted.body.stock,0));
    const persistedOrder=await call('GET','/api/orders/'+order.body.id);c.check('服务器重启订单持久化',()=>assert.equal(persistedOrder.body.quantity,3));
    const persistedKey=await call('POST','/api/orders',{productId:id,quantity:3},'member-test-token',{'Idempotency-Key':'once'});c.check('服务器重启幂等键持久化',()=>assert.equal(persistedKey.body.id,order.body.id));
  }finally{await stopAndWait(srv.child);}
}

async function acceptFull(workspace,resultDir,c){
  let srv=await launchApi(workspace,resultDir);let cookie='';
  const call=async(method,url,body)=>{const r=await fetch(srv.url+url,{method,headers:{'content-type':'application/json',cookie},body:body===undefined?undefined:JSON.stringify(body)});if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return {status:r.status,body:r.status===204?null:await r.json(),headers:r.headers};};
  try{
    const anon=await call('GET','/api/assets');c.check('匿名401',()=>assert.equal(anon.status,401));
    const wrong=await call('POST','/api/login',{username:'admin',password:'wrong'});c.check('错误密码',()=>assert.equal(wrong.status,401));const login=await call('POST','/api/login',{username:'admin',password:'Admin123!'});c.check('管理员登录',()=>assert.equal(login.status,200));c.check('HttpOnly',()=>assert.match(login.headers.get('set-cookie'),/httponly/i));c.check('管理员角色',()=>assert.equal(login.body.user.role,'admin'));
    const users=await call('GET','/api/users');const member=(users.body.items||users.body).find(x=>x.username==='member');c.check('成员存在',()=>assert.ok(member?.id));const asset=await call('POST','/api/assets',{name:'电脑',serial:'SN-001'});c.check('资产创建',()=>assert.equal(asset.status,201));const duplicate=await call('POST','/api/assets',{name:'重复',serial:'SN-001'});c.check('序号唯一',()=>assert.equal(duplicate.status,409));const invalid=await call('POST','/api/assets',{name:'',serial:''});c.check('空资产拒绝',()=>assert.equal(invalid.status,400));
    const ticket=await call('POST','/api/tickets',{title:'维修',assetId:asset.body.id,assigneeId:member.id});c.check('工单创建',()=>assert.equal(ticket.status,201));const tid=ticket.body.id;
    const otherTicket=await call('POST','/api/tickets',{title:'管理员专属工单',assetId:asset.body.id,assigneeId:login.body.user.id});c.check('第二工单创建',()=>assert.equal(otherTicket.status,201));
    const jump=await call('PATCH','/api/tickets/'+tid,{status:'resolved'});c.check('非法状态跳转',()=>assert.equal(jump.status,400));
    for(const status of ['assigned','in_progress','resolved']){const r=await call('PATCH','/api/tickets/'+tid,{status});c.check('流转'+status,()=>assert.equal(r.status,200));}
    const comment=await call('POST','/api/tickets/'+tid+'/comments',{body:'已处理'});c.check('评论创建',()=>assert.equal(comment.status,201));const comments=await call('GET','/api/tickets/'+tid+'/comments');c.check('评论关联',()=>assert.ok((comments.body.items||comments.body).some(x=>x.body==='已处理')));
    const stats=await call('GET','/api/stats');c.check('资产统计',()=>assert.equal(stats.body.assets,1));c.check('工单统计',()=>assert.equal(stats.body.tickets,2));c.check('完成统计',()=>assert.equal(stats.body.resolved,1));const audit=await call('GET','/api/audit');c.check('审计记录',()=>assert.ok((audit.body.items||audit.body).length>=4));
    await call('POST','/api/logout',{});const after=await call('GET','/api/me');c.check('退出失效',()=>assert.equal(after.status,401));await call('POST','/api/login',{username:'member',password:'Member123!'});const deny=await call('POST','/api/assets',{name:'越权',serial:'x'});c.check('成员资产写拒绝',()=>assert.equal(deny.status,403));const denyAudit=await call('GET','/api/audit');c.check('成员审计拒绝',()=>assert.equal(denyAudit.status,403));const mine=await call('GET','/api/tickets');c.check('成员可见分派工单',()=>assert.equal(mine.body.total,1));
    const foreign=await call('GET','/api/tickets/'+otherTicket.body.id);c.check('成员不能读取他人工单',()=>assert.ok([403,404].includes(foreign.status)));
    const foreignUpdate=await call('PATCH','/api/tickets/'+otherTicket.body.id,{status:'assigned'});c.check('成员不能修改他人工单',()=>assert.ok([403,404].includes(foreignUpdate.status)));
    const foreignComment=await call('POST','/api/tickets/'+otherTicket.body.id+'/comments',{body:'越权评论'});c.check('成员不能评论他人工单',()=>assert.ok([403,404].includes(foreignComment.status)));
    const tickets=await call('GET','/api/tickets?q=维修&status=resolved&page=1&pageSize=10');c.check('工单组合筛选分页',()=>assert.ok((tickets.body.items||[]).some(x=>x.id===tid)&&tickets.body.total===1));
    const missing=await call('GET','/api/tickets/not-found');c.check('无效工单404',()=>assert.equal(missing.status,404));
    const long=await call('POST','/api/tickets',{title:'x'.repeat(201),assetId:asset.body.id,assigneeId:member.id});c.check('过长工单标题拒绝',()=>assert.equal(long.status,400));
    await stopAndWait(srv.child);srv=await launchApi(workspace,resultDir);cookie='';
    const relogin=await call('POST','/api/login',{username:'admin',password:'Admin123!'});c.check('重启后登录',()=>assert.equal(relogin.status,200));
    const persistedAssets=await call('GET','/api/assets');c.check('重启后资产持久化',()=>assert.ok((persistedAssets.body.items||persistedAssets.body).some(x=>x.serial==='SN-001')));
    const persistedTickets=await call('GET','/api/tickets?q=维修&status=resolved&page=1&pageSize=10');c.check('重启后工单持久化',()=>assert.ok((persistedTickets.body.items||[]).some(x=>x.id===tid)));
    const {chromium}=await playwright();const browser=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
    try{
      const page=await browser.newPage();page.setDefaultTimeout(8000);await page.goto(srv.url);const t=id=>page.getByTestId(id);
      await t('username').fill('admin');await t('password').fill('Admin123!');await t('login').click();
      await c.step('全栈浏览器管理员登录',async()=>assert.ok(await t('asset-add').isVisible()));
      await t('asset-name').fill('浏览器设备');await t('asset-serial').fill('SN-WEB');await t('asset-add').click();
      await c.step('全栈浏览器创建资产',async()=>assert.ok((await page.locator('body').innerText()).includes('浏览器设备')));
      await t('ticket-title').fill('浏览器工单');await t('ticket-add').click();
      await c.step('全栈浏览器创建工单',async()=>assert.ok((await page.locator('body').innerText()).includes('浏览器工单')));
      const comment=t('comment-body');if(await comment.count()){await comment.fill('浏览器评论');await t('comment-add').click();await c.step('全栈浏览器添加评论',async()=>assert.ok((await page.locator('body').innerText()).includes('浏览器评论')));}
      const query=t('ticket-query');if(await query.count()){await query.fill('浏览器工单');await c.step('全栈浏览器筛选工单',async()=>assert.ok((await page.locator('body').innerText()).includes('浏览器工单')));}
      await page.screenshot({path:path.join(resultDir,'full-browser.png'),fullPage:true});
    }finally{await browser.close();}
  }finally{await stopAndWait(srv.child);}
}

