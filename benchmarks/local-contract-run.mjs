import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { SPECS, projectPrompt } from './contract-specs.mjs';
import { ACTIONS, EVENTS, BATCH, appendJson, startIsolated, waitTask } from './platform-driver.mjs';

const version=process.argv[2]||'B';
const runDir=path.join(BATCH,version+'-local-'+Date.now());
fs.mkdirSync(runDir,{recursive:true});
let sequence=0;
const requests=[];
const server=http.createServer(async(req,res)=>{
  try{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);const model=body.model||'';
    const messages=body.messages||[];const text=JSON.stringify(messages);
    const marker=text.match(/CONTRACT_ID=([A-Z]+)/)?.[1]||'WEB';
    const toolResults=messages.filter(x=>x.role==='tool');
    const isReview=model==='local-zcode';const isWorker=model==='local-dsh';
    const fault=text.includes('FAULT_REVIEW_EMPTY')?'empty':text.includes('FAULT_REVIEW_REJECT')?'reject':null;
    const call=(name,args)=>({id:'c'+(++sequence),type:'function',function:{name,arguments:JSON.stringify(args)}});
    let message={role:'assistant',content:'规划：按冻结需求实现业务模块并运行自测。',tool_calls:[]};
    if(isWorker){
      if(toolResults.length===0)message={role:'assistant',content:null,tool_calls:[call('write_file',{path:'contract-marker.json',content:JSON.stringify({project:marker,fixture:true,version:1})})]};
      else if(toolResults.length===1)message={role:'assistant',content:null,tool_calls:[call('run_command',{command:'node -e "console.log(process.cwd())"'})]};
      else message={role:'assistant',content:'本地夹具已写入并执行目录命令。',tool_calls:[]};
    }else if(isReview){
      if(toolResults.length===0)message={role:'assistant',content:null,tool_calls:[call('read_file',{path:'contract-marker.json'})]};
      else message={role:'assistant',content:fault==='empty'?'已检查文件。':fault==='reject'?'验收结果：需修复 [NEEDS_FIX]':'验收结果：通过 [PASS]',tool_calls:[]};
    }
    const usage={prompt_tokens:100,completion_tokens:20,total_tokens:120};
    const response={id:'mock-'+(++sequence),choices:[{index:0,message,finish_reason:message.tool_calls.length?'tool_calls':'stop'}],usage};
    const entry={at:Date.now(),model,marker,fault,tools:message.tool_calls.map(x=>x.function.name),usage,usageSource:'synthetic'};
    requests.push(entry);appendJson(path.join(runDir,'requests.jsonl'),entry);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));
  }catch(error){res.writeHead(500);res.end(JSON.stringify({error:error.message}));}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let env;
const results=[];
try{
  const baseUrl='http://127.0.0.1:'+server.address().port;
  const agentModels=Object.fromEntries(['codex','dsh','zcode'].map(id=>[id,{model:'local-'+id,discoveredModels:['local-'+id],apiProtocol:'openai_chat',reasoningEffort:'off',baseUrl,apiKey:'local-fixture',cliPath:path.join(runDir,'missing-'+id+'.cmd')} ]));
  env=await startIsolated(runDir,{version,agentModels,llm:{baseUrl,apiKey:'local-fixture',model:'local-router'}});
  for(const spec of SPECS){
    const workspace=path.join(runDir,'workspaces',spec.id+' 中文路径');
    const session=await env.client.rpc(ACTIONS.SESSION_CREATE,{title:spec.title,goal:spec.title,initialPluginId:'codex',workspacePath:workspace,createWorkspaceIfMissing:true});
    const started=Date.now();
    const dispatched=await env.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,prompt:'CONTRACT_ID='+spec.id+'\n'+projectPrompt(spec),orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:1},watchdog:{enabled:false}});
    const task=await waitTask(env.client,dispatched.task.id);
    const detail=await env.client.rpc(ACTIONS.SESSION_GET,{sessionId:session.id});
    const markerFile=path.join(workspace,'contract-marker.json');
    const artifact=fs.existsSync(markerFile)?JSON.parse(fs.readFileSync(markerFile,'utf8')):null;
    const childSessions=env.platform.db.listSessions().filter(x=>x.sessionHierarchy?.taskId===task.id);
    const terminalEvent=env.client.events.find(e=>[EVENTS.TASK_COMPLETED,EVENTS.TASK_FAILED].includes(e.event)&&e.payload?.task?.id===task.id);
    results.push({runId:version+'-'+spec.id+'-L',mode:'controlled_platform_fixture',taskStatus:task.status,sessionCreatedViaRpc:session.workspacePath===workspace,artifactMatches:artifact?.project===spec.id,childTerminals:childSessions.map(x=>({role:x.sessionRole,...x.sessionHierarchy})),terminalEvent:terminalEvent?.event||null,latencyMs:Date.now()-started,productAcceptance:'not_applicable_local_fixture',requests:requests.filter(x=>x.marker===spec.id).length});
    for(const fault of ['EMPTY','REJECT']){
      const d=await env.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,prompt:'CONTRACT_ID='+spec.id+' FAULT_REVIEW_'+fault,orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:1},watchdog:{enabled:false}});
      const t=await waitTask(env.client,d.task.id);
      results.push({case:spec.id+'-review-'+fault,expected:'failed',actual:t.status,pass:t.status==='failed'});
    }
  }
}catch(error){results.push({fatal:error.message,stack:error.stack});process.exitCode=1;}
finally{if(env)await env.close();await new Promise(resolve=>server.close(resolve));}
fs.writeFileSync(path.join(runDir,'result.json'),JSON.stringify({version,generatedAt:new Date().toISOString(),antigravity:'disabled',results,requestCount:requests.length,costSource:'local_mock_no_model_call'},null,2));
console.log(JSON.stringify({runDir,results},null,2));
if(version==='O')for(const result of results){if(result.runId)assert.ok(result.taskStatus==='completed'&&result.artifactMatches,result.runId);else if(result.case)assert.ok(result.pass,result.case);}
