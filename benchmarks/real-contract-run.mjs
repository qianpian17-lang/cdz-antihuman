import fs from 'node:fs';
import path from 'node:path';
import { SPECS, projectPrompt } from './contract-specs.mjs';
import { ACTIONS, BATCH, appendJson, startIsolated, hashFile } from './platform-driver.mjs';
import { startUsageProxy } from './usage-proxy.mjs';
import { acceptProduct } from './product-acceptance.mjs';
import { recoverDshUsage } from './native-usage.mjs';

const version=process.argv[2]||'B';
if(!['B','O'].includes(version))throw new Error('Version must be B or O');
const selected=process.argv[3]?.split(',')||['WEB','CLI','API','FULL','DESK','ANDROID'];
const runDir=path.join(BATCH,version+'-real-'+Date.now());
fs.mkdirSync(runDir,{recursive:true});
const inputHashes={contractSha256:hashFile(path.join(import.meta.dirname,'contract-specs.mjs')),acceptorSha256:hashFile(path.join(import.meta.dirname,'product-acceptance.mjs')),nativeAcceptorSha256:hashFile(path.join(import.meta.dirname,'native-acceptance.mjs'))};
const frozenInputs=path.join(runDir,'benchmark-inputs');fs.mkdirSync(frozenInputs,{recursive:true});
for(const file of ['contract-specs.mjs','product-acceptance.mjs','native-acceptance.mjs','native-usage.mjs','platform-driver.mjs','usage-proxy.mjs','real-contract-run.mjs'])fs.copyFileSync(path.join(import.meta.dirname,file),path.join(frozenInputs,file));
const results=[];let proxy;let isolated;
const writeResult=()=>fs.writeFileSync(path.join(runDir,'result.json'),JSON.stringify({version,runDir,updatedAt:new Date().toISOString(),mode:'real_provider_delivery',antigravity:'disabled',...inputHashes,results,requestCount:proxy?.ledger.length||0,unknownCostRequests:proxy?.ledger.filter(x=>x.costUsd===null).length||0},null,2));
console.log(JSON.stringify({event:'run_started',version,runDir,selected}));
try{
  proxy=await startUsageProxy(runDir);
  fs.writeFileSync(path.join(runDir,'configuration.json'),JSON.stringify(proxy.configuration,null,2));
  // The baseline's invalid DSH/ZCode options stop before a model request. Give
  // their processes fresh stores anyway; the supported API path uses the proxy.
  process.env.DSH_HOME=path.join(runDir,'isolated-cli','dsh');
  process.env.ZCODE_CLI_SETTINGS_FILE=path.join(runDir,'isolated-cli','zcode','setting.json');
  process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=path.join(runDir,'isolated-cli','zcode','provider_config.json');
  process.env.ZCODE_CLI_CREDENTIALS_FILE=path.join(runDir,'isolated-cli','zcode','credentials.json');
  fs.mkdirSync(process.env.DSH_HOME,{recursive:true});
  fs.mkdirSync(path.dirname(process.env.ZCODE_CLI_SETTINGS_FILE),{recursive:true});
  fs.writeFileSync(process.env.ZCODE_CLI_SETTINGS_FILE,JSON.stringify({hooks:{enabled:false},mcp:{servers:{}},plugins:{enabled:false}}));
  fs.writeFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,JSON.stringify({schemaVersion:1,config:{providerConfigRules:{providerRules:[]}}}));
  isolated=await startIsolated(runDir,{version,agentModels:proxy.agentModels,llm:{baseUrl:proxy.agentModels.codex.baseUrl,apiKey:'benchmark-loopback-key',model:proxy.agentModels.codex.model}});
  for(const id of selected){
    const spec=SPECS.find(x=>x.id===id);if(!spec)throw new Error('Unknown spec '+id);
    const workspace=path.join(runDir,'workspaces',id+' 中文项目');
    const row={runId:version+'-'+id+'-R',workspace,startedAt:Date.now(),attempts:[],status:'running',productAcceptance:false};results.push(row);writeResult();
    const session=await isolated.client.rpc(ACTIONS.SESSION_CREATE,{title:spec.title,goal:spec.title,initialPluginId:'codex',workspacePath:workspace,createWorkspaceIfMissing:true});
    row.sessionId=session.id;proxy.setContext({runId:row.runId,sessionId:session.id,attempt:1});
    const d=await isolated.client.rpc(ACTIONS.TASK_DISPATCH,{sessionId:session.id,prompt:projectPrompt(spec),orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:1},watchdog:{enabled:false}});
    proxy.setContext({runId:row.runId,sessionId:session.id,taskId:d.task.id,attempt:1});row.taskId=d.task.id;writeResult();
    let task;let previousStage;let stageStarted=Date.now();let lastPrint=0;let lastNativeAt=0;let native={inputTokens:0,outputTokens:0};
    while(true){
      task=await isolated.client.rpc(ACTIONS.TASK_GET,{taskId:d.task.id});
      if(['completed','failed','cancelled'].includes(task.status))break;
      const active=isolated.platform.db.listSessions().filter(x=>x.sessionHierarchy?.taskId===d.task.id&&['running','pending'].includes(x.sessionHierarchy?.executionStatus)).map(x=>x.sessionRole).join(',');
      if(active!==previousStage){previousStage=active;stageStarted=Date.now();}
      const records=proxy.ledger.filter(x=>x.runId===row.runId);
      if(version==='O'&&Date.now()-lastNativeAt>5000){lastNativeAt=Date.now();native=recoverDshUsage(runDir,{startedAt:row.startedAt});}
      const proxyTokens=records.reduce((n,x)=>n+(x.inputTokens||0)+(x.outputTokens||0),0);
      const nativeTokens=records.filter(x=>x.pluginId!=='dsh').reduce((n,x)=>n+(x.inputTokens||0)+(x.outputTokens||0),0)+native.inputTokens+native.outputTokens;
      const tokenTotal=Math.max(row.observedTokenTotal||0,proxyTokens,nativeTokens);
      row.observedTokenTotal=tokenTotal;
      row.tokenProtection={limit:1000000,source:version==='O'?'max(proxy,native_dsh_plus_other_providers)':'proxy',includesCachedInput:true,pollIntervalMs:5000};
      const stageLimit=/worker|implementation|subtask/.test(active)?3600000:900000;
      if(Date.now()-row.startedAt>7200000||Date.now()-stageStarted>stageLimit||tokenTotal>=1000000){
        row.externalStop=tokenTotal>=1000000?'reported_token_protection':'deadline';
        await isolated.client.rpc(ACTIONS.TASK_CANCEL,{taskId:d.task.id});
        for(let i=0;i<50;i++){task=await isolated.client.rpc(ACTIONS.TASK_GET,{taskId:d.task.id});if(['completed','failed','cancelled'].includes(task.status))break;await new Promise(r=>setTimeout(r,100));}break;
      }
      if(Date.now()-lastPrint>30000){lastPrint=Date.now();console.log(JSON.stringify({event:'task_progress',runId:row.runId,status:task.status,stage:active,reportedTokens:tokenTotal,elapsedSeconds:Math.round((Date.now()-row.startedAt)/1000)}));}
      await new Promise(r=>setTimeout(r,1000));
    }
    row.platformStatus=task.status;row.platformTask=task;row.status='accepting';writeResult();
    const acceptance=await acceptProduct(spec,workspace,path.join(runDir,'acceptance',id));
    fs.writeFileSync(path.join(runDir,'acceptance',id,'result.json'),JSON.stringify(acceptance,null,2));
    row.productAcceptance=acceptance.passed;row.checkCount=acceptance.checks.length;row.failedChecks=acceptance.checks.filter(x=>!x.pass);
    row.status=acceptance.passed&&task.status==='completed'?'passed':'failed';row.finishedAt=Date.now();
    row.usage=proxy.ledger.filter(x=>x.runId===row.runId).reduce((a,x)=>({requests:a.requests+1,inputTokens:a.inputTokens+(x.inputTokens||0),outputTokens:a.outputTokens+(x.outputTokens||0),requestsWithoutUsage:a.requestsWithoutUsage+(x.usageSource==='unknown'?1:0),costUsd:null,costSource:'unknown'}),{requests:0,inputTokens:0,outputTokens:0,requestsWithoutUsage:0,costUsd:null,costSource:'unknown'});
    if(version==='O'){
      const dsh=recoverDshUsage(runDir,{startedAt:row.startedAt,finishedAt:row.finishedAt});
      const other=proxy.ledger.filter(x=>x.runId===row.runId&&x.pluginId!=='dsh');
      if(dsh.calls.length){
        const evidenceFile=path.join(runDir,row.runId+'-recovered-usage.json');
        const evidence={mode:'native_usage_recovery',runId:row.runId,dsh,inputTokens:dsh.inputTokens+other.reduce((n,x)=>n+(x.inputTokens||0),0),outputTokens:dsh.outputTokens+other.reduce((n,x)=>n+(x.outputTokens||0),0),requestsWithoutUsage:other.filter(x=>x.inputTokens==null||x.outputTokens==null).length,costUsd:null,costSource:'unknown',note:'Native DSH replaces proxy DSH; sources are not summed. Interrupted requests may have unreported cost.'};
        fs.writeFileSync(evidenceFile,JSON.stringify(evidence,null,2));
        row.recoveredUsage={evidenceFile,dshCalls:dsh.calls.length,inputTokens:evidence.inputTokens,outputTokens:evidence.outputTokens,requestsWithoutUsage:evidence.requestsWithoutUsage,costUsd:null,costSource:'unknown'};
      }
    }
    row.children=isolated.platform.db.listSessions().filter(x=>x.sessionHierarchy?.taskId===d.task.id).map(x=>({id:x.id,role:x.sessionRole,hierarchy:x.sessionHierarchy}));
    appendJson(path.join(runDir,'deliveries.jsonl'),row);writeResult();console.log(JSON.stringify({event:'project_finished',runId:row.runId,status:row.status,platformStatus:row.platformStatus,checks:row.checkCount,failed:row.failedChecks.length,usage:row.usage}));
    if(proxy.ledger.some(x=>x.runId===row.runId&&[401,402,403,429].includes(x.httpStatus))){console.log(JSON.stringify({event:'provider_blocked',runId:row.runId}));break;}
  }
}catch(error){results.push({fatal:error.message,stack:error.stack});process.exitCode=1;}
finally{try{await isolated?.close();}finally{await proxy?.close();writeResult();}console.log(JSON.stringify({event:'run_finished',runDir,results:results.map(x=>({runId:x.runId,status:x.status,fatal:x.fatal}))}));}
