import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { ACTIONS,BATCH,appendJson,startIsolated,waitTask } from './platform-driver.mjs';
const dir=path.join(BATCH,'recovery-fixtures-'+Date.now());fs.mkdirSync(dir,{recursive:true});
const results=[];let sequence=0;const held=new Map();
const server=http.createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);const messages=body.messages||[];const text=JSON.stringify(messages);
  const markers=[...text.matchAll(/FLOW_MARKER=([A-Z]+)/g)];const marker=markers.at(-1)?.[1]||'A';
  if(body.model==='fixture-codex'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'规划：完成指定模块并核对结果。'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5}}));return;}
  if(text.includes('FAIL_WORKER')&&body.model==='fixture-dsh'){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'local fixture authentication failure'}}));return;}
  if(text.includes('FAIL_REVIEW')&&body.model==='fixture-zcode'){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'local fixture reviewer failure'}}));return;}
  if(text.includes('HOLD_MODEL')){held.set(marker,{res});res.on('close',()=>held.delete(marker));return;}
  const toolResults=messages.filter(x=>x.role==='tool');const call=(name,args)=>({id:'flow-'+(++sequence),type:'function',function:{name,arguments:JSON.stringify(args)}});
  const message=toolResults.length===0?{role:'assistant',content:null,tool_calls:[call('write_file',{path:'marker.txt',content:marker})]}:toolResults.length===1?{role:'assistant',content:null,tool_calls:[call('run_command',{command:'node -e "console.log(process.cwd())"'})]}:{role:'assistant',content:'done '+marker};
  appendJson(path.join(dir,'requests.jsonl'),{at:Date.now(),marker,tools:message.tool_calls?.map(x=>x.function.name)||[]});
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:5}}));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));let env;
const check=async(name,fn)=>{try{await fn();results.push({name,pass:true});}catch(error){results.push({name,pass:false,error:error.message});}};
try{
  const baseUrl='http://127.0.0.1:'+server.address().port;const agentModels=Object.fromEntries(['codex','dsh','zcode'].map(id=>[id,{model:'fixture-'+id,discoveredModels:['fixture-'+id],baseUrl,apiKey:'local',apiProtocol:'openai_chat',reasoningEffort:'off',cliPath:path.join(dir,'missing-'+id+'.cmd')}]));
  env=await startIsolated(dir,{version:'O',agentModels,llm:{baseUrl,apiKey:'local',model:'fixture-router'},concurrency:3});
  const create=(name,workspace=name)=>env.client.rpc(ACTIONS.SESSION_CREATE,{title:name,goal:name,initialPluginId:'dsh',workspacePath:path.join(dir,'workspaces',workspace),createWorkspaceIfMissing:true});
  const dispatch=(session,marker,hold=false)=>env.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,pluginId:'dsh',prompt:'FLOW_MARKER='+marker+(hold?' HOLD_MODEL':''),orchestration:{enabled:false},watchdog:{enabled:false}});
  const a=await create('A 中文');const b=await create('B 空格');
  await check('交错并发项目文件和命令不串目录',async()=>{const tasks=await Promise.all([dispatch(a,'A'),dispatch(b,'B')]);const ends=await Promise.all(tasks.map(x=>waitTask(env.client,x.task.id)));assert.ok(ends.every(x=>x.status==='completed'));assert.equal(fs.readFileSync(path.join(a.workspacePath,'marker.txt'),'utf8'),'A');assert.equal(fs.readFileSync(path.join(b.workspacePath,'marker.txt'),'utf8'),'B');for(const session of [a,b]){const tool=env.client.events.find(x=>x.event==='task.tool'&&x.payload?.sessionId===session.id&&x.payload.tool==='run_command'&&x.payload.status==='done');assert.ok(tool);}});
  const c=await create('hold', '同一目录');const d=await create('queued','同一目录');
  const running=await dispatch(c,'C',true);for(let i=0;i<100&&!held.has('C');i++)await new Promise(resolve=>setTimeout(resolve,20));
  const queued=await dispatch(d,'D');
  await check('同目录任务排队避免冲突写入',async()=>{const task=await env.client.rpc(ACTIONS.TASK_GET,{taskId:queued.task.id});assert.equal(task.status,'queued');assert.equal(fs.existsSync(path.join(d.workspacePath,'marker.txt')),false);});
  await check('排队取消立即收敛',async()=>{await env.client.rpc(ACTIONS.TASK_CANCEL,{taskId:queued.task.id});const task=await waitTask(env.client,queued.task.id);assert.equal(task.status,'cancelled');});
  await check('模型等待期间取消并持久化部分或未知用量',async()=>{await env.client.rpc(ACTIONS.TASK_CANCEL,{taskId:running.task.id});const task=await waitTask(env.client,running.task.id);assert.equal(task.status,'cancelled');for(let i=0;i<100;i++){const calls=env.platform.db.listUsageCalls(task.id);if(calls.length&&calls.every(x=>x.status!=='running'))break;await new Promise(resolve=>setTimeout(resolve,20));}const calls=env.platform.db.listUsageCalls(task.id);assert.ok(calls.length);assert.ok(calls.every(x=>x.status==='cancelled'&&x.usage.costUsd===null&&x.usage.partial===true));});
  await check('取消后目录锁释放且新任务正常完成',async()=>{const next=await dispatch(d,'E');const task=await waitTask(env.client,next.task.id);assert.equal(task.status,'completed');assert.equal(fs.readFileSync(path.join(d.workspacePath,'marker.txt'),'utf8'),'E');});
  await check('规划后编码失败时父子状态一致且无残留执行中',async()=>{
    const session=await create('流水线失败');
    const job=await env.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,prompt:'FLOW_MARKER=F FAIL_WORKER',orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:1},watchdog:{enabled:false}});
    const end=await waitTask(env.client,job.task.id);assert.equal(end.status,'failed');
    const children=env.platform.db.listSessions().filter(x=>x.sessionHierarchy?.taskId===job.task.id);assert.ok(children.length);
    for(const child of children){assert.ok(!['running','pending'].includes(child.sessionHierarchy.executionStatus));assert.ok(!['running','pending'].includes(child.sessionHierarchy.reviewStatus));}
    const failed=env.client.events.find(x=>x.event==='task.failed'&&x.payload?.task?.id===end.id);assert.ok(failed);assert.equal(failed.payload.message.pluginId,'dsh');assert.match(failed.payload.message.content,/协同交付未完成（子 Agent 执行 · dsh）/);
  });
  await check('独立验收异常归属 ZCode 并明确显示验收未完成',async()=>{
    const session=await create('验收异常归属');
    const job=await env.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,prompt:'FLOW_MARKER=R FAIL_REVIEW',orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:1},watchdog:{enabled:false}});
    const end=await waitTask(env.client,job.task.id);assert.equal(end.status,'failed');
    const failed=env.client.events.find(x=>x.event==='task.failed'&&x.payload?.task?.id===end.id);assert.ok(failed);assert.equal(failed.payload.message.pluginId,'zcode');assert.equal(failed.payload.message.metadata.failedStageRole,'reviewer_verify');assert.match(failed.payload.message.content,/协同交付未完成（独立验收 · zcode）/);
    const review=env.platform.db.listSessions().find(x=>x.sessionHierarchy?.taskId===job.task.id&&x.sessionHierarchy?.role==='review');assert.equal(review?.sessionHierarchy?.reviewStatus,'failed');
  });
  await check('服务重启清理孤儿任务、子任务和未结束用量',async()=>{
    const root=await create('restart-root'),child=await create('restart-child');
    env.platform.db.createTask({id:'orphan-fixture',sessionId:root.id,pluginId:'dsh',prompt:'interrupted',status:'running'});
    env.platform.db.updateSession(child.id,{sharedContext:{...child.sharedContext,sessionHierarchy:{role:'subtask',taskId:'orphan-fixture',rootSessionId:root.id,parentSessionId:root.id,executionStatus:'running',reviewStatus:'running'}}});
    env.platform.db.startUsageCall({id:'orphan-call',rootTaskId:'orphan-fixture',sessionId:child.id,pluginId:'dsh',transport:'cli'});
    await env.close();env=await startIsolated(dir,{version:'O',agentModels,llm:{baseUrl,apiKey:'local',model:'fixture-router'},concurrency:3});
    assert.equal((await env.client.rpc(ACTIONS.TASK_GET,{taskId:'orphan-fixture'})).status,'cancelled');
    const restored=env.platform.db.getSession(child.id);assert.equal(restored.sessionHierarchy.executionStatus,'cancelled');assert.equal(restored.sessionHierarchy.reviewStatus,'cancelled');
    const calls=env.platform.db.listUsageCalls('orphan-fixture');assert.equal(calls[0].status,'cancelled');assert.equal(calls[0].usage.partial,true);assert.equal(calls[0].usage.costUsd,null);
  });
}catch(error){results.push({name:'fixture execution',pass:false,error:error.stack});}
finally{for(const item of held.values())item.res.destroy();await env?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({mode:'local_controlled_recovery_no_model_cost',dir,results},null,2));console.log(JSON.stringify({dir,results}));}
if(results.some(x=>!x.pass))process.exitCode=1;
