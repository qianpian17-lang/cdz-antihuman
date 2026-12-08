import fs from 'node:fs';
import path from 'node:path';
import { SPECS } from './contract-specs.mjs';
import { ACTIONS, startIsolated, waitTask } from './platform-driver.mjs';
import { startUsageProxy } from './usage-proxy.mjs';
import { acceptProduct } from './product-acceptance.mjs';
import { recoverDshUsage } from './native-usage.mjs';
const runDir=path.resolve(process.argv[2]);const id=process.argv[3];
const file=path.join(runDir,'result.json');const result=JSON.parse(fs.readFileSync(file,'utf8'));
const row=result.results.find(x=>x.runId===result.version+'-'+id+'-R');if(!row)throw new Error('Unknown run');
if(row.attempts?.length)throw new Error('Only one targeted rework allowed');
const priorTokens=(row.recoveredUsage?.inputTokens??row.usage?.inputTokens??0)+(row.recoveredUsage?.outputTokens??row.usage?.outputTokens??0);
if(priorTokens>=1000000)throw new Error('Project token protection already reached; further paid rework is not allowed in this unit');
const child=row.children.find(x=>x.role==='subtask');if(!child)throw new Error('No worker session to retry');
let proxy;let env;
try{
  proxy=await startUsageProxy(runDir);
  process.env.DSH_HOME=path.join(runDir,'isolated-cli','dsh');
  process.env.ZCODE_CLI_SETTINGS_FILE=path.join(runDir,'isolated-cli','zcode','setting.json');
  process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=path.join(runDir,'isolated-cli','zcode','provider_config.json');
  process.env.ZCODE_CLI_CREDENTIALS_FILE=path.join(runDir,'isolated-cli','zcode','credentials.json');
  env=await startIsolated(runDir,{version:result.version,agentModels:proxy.agentModels,llm:{baseUrl:proxy.agentModels.codex.baseUrl,apiKey:'benchmark-loopback-key',model:proxy.agentModels.codex.model}});
  row.attempts=[{attempt:1,platformStatus:row.platformStatus,productAcceptance:row.productAcceptance,checkCount:row.checkCount,failedChecks:row.failedChecks,usage:row.usage}];
  fs.writeFileSync(file,JSON.stringify(result,null,2));
  proxy.setContext({runId:row.runId,sessionId:child.id,attempt:2});
  const failures=row.failedChecks.map(x=>x.name+': '+String(x.error||'').slice(0,1400)).join('\n');
  const note='独立验收发现以下失败。只进行一轮定点修复，保留原需求和已完成业务，运行构建/测试并处理所有失败，禁止伪造验收。\n'+failures;
  const retry=await env.client.rpc(ACTIONS.TASK_RETRY_SUBTASK,{sessionId:child.id,customNote:note,reviewerPluginId:'zcode'});
  proxy.setContext({runId:row.runId,sessionId:child.id,taskId:retry.task.id,attempt:2});
  console.log(JSON.stringify({event:'retry_started',runId:row.runId,taskId:retry.task.id}));
  let task;const started=Date.now();let last=0;
  while(true){task=await env.client.rpc(ACTIONS.TASK_GET,{taskId:retry.task.id});if(['completed','failed','cancelled'].includes(task.status))break;
    const native=result.version==='O'?recoverDshUsage(runDir,{startedAt:started}):{inputTokens:0,outputTokens:0};
    const tokens=Math.max(proxy.ledger.reduce((n,x)=>n+(x.inputTokens||0)+(x.outputTokens||0),0),proxy.ledger.filter(x=>x.pluginId!=='dsh').reduce((n,x)=>n+(x.inputTokens||0)+(x.outputTokens||0),0)+native.inputTokens+native.outputTokens);
    if(Date.now()-started>3600000||tokens+priorTokens>=1000000){await env.client.rpc(ACTIONS.TASK_CANCEL,{taskId:task.id});task=await env.client.rpc(ACTIONS.TASK_GET,{taskId:task.id});row.externalStop='rework_protection';break;}
    if(Date.now()-last>30000){console.log(JSON.stringify({event:'retry_progress',runId:row.runId,status:task.status,elapsedSeconds:Math.round((Date.now()-started)/1000),reportedTokens:tokens}));last=Date.now();}await new Promise(r=>setTimeout(r,1000));
  }
  const acceptance=await acceptProduct(SPECS.find(x=>x.id===id),row.workspace,path.join(runDir,'acceptance',id+'-rework'));
  fs.writeFileSync(path.join(runDir,'acceptance',id+'-rework','result.json'),JSON.stringify(acceptance,null,2));
  row.retryTaskId=task.id;row.retryPlatformStatus=task.status;row.productAcceptance=acceptance.passed;row.checkCount=acceptance.checks.length;row.failedChecks=acceptance.checks.filter(x=>!x.pass);
  row.status=acceptance.passed&&task.status==='completed'?'passed_after_rework':'failed';row.finishedAt=Date.now();
  const ledger=fs.readFileSync(path.join(runDir,'request-ledger.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.runId===row.runId);
  row.usage={requests:ledger.length,inputTokens:ledger.reduce((n,x)=>n+(x.inputTokens||0),0),outputTokens:ledger.reduce((n,x)=>n+(x.outputTokens||0),0),requestsWithoutUsage:ledger.filter(x=>x.usageSource==='unknown').length,costUsd:null,costSource:'unknown'};
  row.attempts.push({attempt:2,taskId:task.id,platformStatus:task.status,productAcceptance:acceptance.passed});
  console.log(JSON.stringify({event:'retry_finished',runId:row.runId,status:row.status,failed:row.failedChecks.length,usage:row.usage}));
}catch(error){row.reworkError=error.message;console.log(JSON.stringify({event:'retry_error',error:error.message}));process.exitCode=1;}
finally{try{await env?.close();}finally{await proxy?.close();fs.writeFileSync(file,JSON.stringify(result,null,2));}}
