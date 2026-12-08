import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runAgentCli, CLI_AGENT_PRESETS } from '../pc-ide/src/core/agent-cli-runner.js';
import { isValidNpmPackageName, resolveEffectiveCliSpec } from '../pc-ide/src/core/cli-manager.js';
import { sanitizeCustomPluginSpec, buildCustomCliPluginSource } from '../pc-ide/src/core/custom-plugin-builder.js';
import { runCodexCli } from '../pc-ide/src/core/codex-cli-runner.js';
import { createPlugin as createCodexPlugin } from '../plugins/codex-plugin/index.js';
import { createPlugin as createZcodePlugin } from '../plugins/zcode-plugin/index.js';
import { runAgentToolLoop } from '../pc-ide/src/core/agent-tool-engine.js';
import { PlatformDatabase } from '../pc-ide/src/db/database.js';
import { prepareCliProvider, normalizeDshReasoningEffort } from '../pc-ide/src/core/cli-provider-config.js';
import { isReadOnlyAnalysisRequest } from '../pc-ide/src/core/task-intent.js';
import { WorkspaceService } from '../pc-ide/src/core/workspace-service.js';
import { CapabilityGuard } from '../pc-ide/src/core/permission-guard.js';
import { SharedContextStore } from '../pc-ide/src/core/shared-context.js';
import {
  BranchDispatcher,
  buildCleanSharedPlanForWorkers,
  computeTargetSliceCount,
  parseMasterShardPlan,
  buildOrchestrationWorkerSlices,
  stripMasterThinkingPrefix
} from '../pc-ide/src/core/branch-dispatcher.js';
import { EVENTS } from '../shared-protocol/protocol.js';
import {
  ConfigManager,
  selectLanIpv4Addresses,
  VALID_REASONING_EFFORTS,
  normalizeReasoningEffort,
  normalizeSupportedReasoningEfforts,
  resolveSupportedReasoningEffort
} from '../pc-ide/src/config.js';
import { buildQrMatrix, renderQrSvg } from '../pc-ide/web/js/qr-lite.js';
import {
  isSafePublicHttpUrl,
  parseBingRssXml,
  parseGithubTrendingHtml,
  searchWebForChat,
  shouldAutoWebSearch
} from '../pc-ide/src/core/web-search.js';
import { MonitorService } from '../pc-ide/src/core/monitor-service.js';
import {
  resolveModelPricing,
  calculateCallCostCny,
  summarizeBillingUsage
} from '../pc-ide/src/core/model-pricing.js';
import {
  buildAssistantMemoryPromptBlock,
  createMemoryOpsStreamFilter,
  extractMemoryOpsFromReply,
  inferFallbackMemoryOps,
  applyMemoryOps
} from '../pc-ide/src/core/assistant-memory.js';
import {
  splitProcessNarrationAndFinalReply,
  buildProjectEndSummary,
  buildCompactTaskResultSummary
} from '../pc-ide/src/core/reply-summary.js';
import {
  compactConversationHybrid,
  computeContextWatermarks,
  extractStructuredTurnSummary,
  resolveContextBudget,
  trimConversationToBudget
} from '../pc-ide/src/core/context-budget.js';
import {
  captureWorkspaceCheckpoint,
  diffWorkspaceCheckpoint,
  restoreWorkspaceCheckpoint
} from '../pc-ide/src/core/turn-checkpoint.js';
import {
  getFeatureById,
  DEFAULT_PROMPT_TEMPLATES,
  createPromptTemplate,
  updatePromptTemplate,
  togglePromptTemplateActive,
  togglePromptTemplatePin,
  deletePromptTemplate,
  restoreDefaultPromptTemplates,
  filterAndSortPromptTemplates,
  composePromptWithActiveTemplates
} from '../pc-ide/web/js/feature-hub.js';
import {
  VALID_TERMINAL_SHELLS,
  normalizeTerminalShell,
  toWslPath,
  detectAvailableTerminalShells,
  buildShellSpawnSpec
} from '../pc-ide/src/core/terminal-shell.js';

function mockChild(events=[],code=0){let captured;return {get captured(){return captured;},spawnImpl(file,args,options){const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin={end(){}};child.kill=()=>{setImmediate(()=>child.emit('close',1));};captured={file,args,options};setImmediate(()=>{for(const event of events)child.stdout.write(JSON.stringify(event)+'\n');child.stdout.end();child.emit('close',code);});return child;}};}

test('DSH partial output with a nonzero exit retains usage and fails',async()=>{const mock=mockChild([{type:'text',text:'partial'},{type:'status',phase:'step_end',usage:{inputTokens:19,outputTokens:4}}],1);await assert.rejects(runAgentCli({pluginId:'dsh',prompt:'x',spawnImpl:mock.spawnImpl}),e=>e.code==='CLI_EXIT'&&e.partialContent==='partial'&&e.usage.promptTokens===19&&e.usage.costUsd===null);});
test('DSH input includes disjoint cached tokens without double-counting reasoning',async()=>{const mock=mockChild([{type:'status',phase:'step_end',usage:{inputTokens:10,cacheReadTokens:80,cacheWriteTokens:5,outputTokens:12,reasoningTokens:7}},{type:'final',text:'done',reason:{kind:'completed'}}]);const result=await runAgentCli({pluginId:'dsh',prompt:'x',spawnImpl:mock.spawnImpl});assert.equal(result.usage.promptTokens,95);assert.equal(result.usage.cachedInputTokens,80);assert.equal(result.usage.completionTokens,12);assert.equal(result.usage.reasoningTokens,7);});
test('CLI success without reported usage stays unknown',async()=>{const mock=mockChild([{type:'final',text:'done',reason:{kind:'completed'}}]);const result=await runAgentCli({pluginId:'dsh',prompt:'x',spawnImpl:mock.spawnImpl});assert.equal(result.usage.promptTokens,null);assert.equal(result.usage.completionTokens,null);});
test('large model windows cannot postpone DSH compaction beyond forty thousand tokens',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-pressure-'));
  try{for(const contextWindow of [64000,200000,1000000]){
    const provider=prepareCliProvider({pluginId:'dsh',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'local-only',model:'fixture-'+contextWindow,apiProtocol:'openai_chat',contextWindow});
    const patch=JSON.parse(fs.readFileSync(path.join(provider.env.DSH_HOME,'cordis.patch.yml'),'utf8'));
    const policy=patch.find(x=>x.id==='compaction-basic').config;
    assert.ok(contextWindow*policy.thresholdRatio<=40000);
    assert.ok(policy.retainTokens<contextWindow*policy.thresholdRatio);
    assert.ok(policy.retainTokens+policy.maxTokens<contextWindow*policy.thresholdRatio);
    if(contextWindow>=200000)assert.ok(policy.maxTokens>=16384);
    assert.equal(policy.retainRatio,undefined);
  }}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('DSH needs a final event and uses supported headless permissions',async()=>{const mock=mockChild([{type:'text',text:'only a log'}]);await assert.rejects(runAgentCli({pluginId:'dsh',prompt:'x',sandboxMode:'read-only',spawnImpl:mock.spawnImpl}));assert.ok(mock.captured.args.includes('--permission-mode'));assert.ok(!mock.captured.args.includes('--sandbox'));});
test('DSH surfaces nested error code/message and preserves tool names across callId',async()=>{
  const toolsSeen=[];
  const mock=mockChild([
    {type:'tool_call',callId:'c1',tool:'edit',input:{file_path:'a.js'}},
    {type:'tool_result',callId:'c1',status:'completed',result:'updated'},
    {type:'final',text:'partial',reason:{kind:'error',error:{code:'INVALID_REQUEST',message:'404: {"message":"not found"}'}}}
  ]);
  await assert.rejects(
    runAgentCli({pluginId:'dsh',prompt:'x',spawnImpl:mock.spawnImpl,onTool:t=>toolsSeen.push(t)}),
    e=>e.message.includes('INVALID_REQUEST')&&e.message.includes('404')&&e.message.includes('重试恢复')
  );
  assert.deepEqual(toolsSeen.map(t=>`${t.tool}:${t.status}`),['edit:running','edit:done']);
});
test('ZCode incomplete JSON stream fails despite exit zero',async()=>{const mock=mockChild([{type:'assistant',message:{content:[{type:'text',text:'partial'}]}}]);await assert.rejects(runAgentCli({pluginId:'zcode',prompt:'x',spawnImpl:mock.spawnImpl}));assert.ok(!mock.captured.args.includes('--yes'));});
test('ZCode rejects unsupported headless read-only mode before spawning',async()=>{const mock=mockChild();await assert.rejects(runAgentCli({pluginId:'zcode',prompt:'review',sandboxMode:'read-only',spawnImpl:mock.spawnImpl}),e=>e.code==='CLI_READ_ONLY_UNSUPPORTED');assert.equal(mock.captured,undefined);});
test('Codex nonzero exit cannot be masked by partial content',async()=>{const mock=mockChild([{type:'item.completed',item:{type:'agent_message',text:'partial'}}],1);await assert.rejects(runCodexCli({prompt:'x',spawnImpl:mock.spawnImpl}),e=>e.code==='CLI_EXIT'&&e.partialContent==='partial');});
test('empty successful process is incomplete',async()=>{const mock=mockChild();await assert.rejects(runCodexCli({prompt:'x',spawnImpl:mock.spawnImpl}),e=>e.code==='CLI_NO_OUTPUT');});

test('Codex planning stays in one CLI and bounds provider reconnects',async()=>{const mock=mockChild([{type:'item.completed',item:{type:'agent_message',text:'planning only'}},{type:'turn.completed',usage:{input_tokens:11,output_tokens:3}}]);await runCodexCli({prompt:'plan',allowSubAgents:false,sandboxMode:'read-only',baseUrl:'http://127.0.0.1:1',spawnImpl:mock.spawnImpl});const args=mock.captured.args;assert.ok(args.includes('features.multi_agent=false'));assert.ok(args.includes('features.multi_agent_v2=false'));assert.ok(args.includes('read-only'));assert.ok(args.includes('model_providers.ide_third_party.request_max_retries=3'));assert.ok(args.includes('model_providers.ide_third_party.stream_max_retries=3'));assert.ok(args.includes('features.unbounded_connection_retries=false'));});
test('Codex recovered transient reconnect warning does not fail a completed turn',async()=>{
  const mock=mockChild([
    {type:'error',message:'Reconnecting... 1/3 (stream disconnected before completion: Unable to forward upstream stream)'},
    {type:'item.completed',item:{type:'agent_message',text:'deployment complete'}},
    {type:'turn.completed',usage:{input_tokens:100,output_tokens:20}}
  ],0);
  const res=await runCodexCli({prompt:'deploy',spawnImpl:mock.spawnImpl});
  assert.equal(res.content,'deployment complete');
  assert.equal(res.usage.promptTokens,100);
});
test('Codex unrecovered reconnect error fails when turn fails or exits with no output',async()=>{
  const mock=mockChild([
    {type:'error',message:'Reconnecting... 3/3 (stream disconnected)'},
    {type:'turn.failed',error:{message:'stream disconnected before completion'}}
  ],1);
  await assert.rejects(
    runCodexCli({prompt:'deploy',spawnImpl:mock.spawnImpl}),
    e=>e.code==='CLI_EXIT'&&e.message.includes('stream disconnected before completion')
  );
});

test('platform master supplies the workspace tree and delegates coding after planning',async()=>{let invocation;const plugin=createCodexPlugin({session:{getSharedContext:()=>({})},workspace:{listTree:()=>({rootDir:'C:/isolated',tree:[]}),getRootDir:()=> 'C:/isolated'},codexCli:{detect:async()=>({available:true,command:'fixture'}),run:async args=>{invocation=args;return {content:'architecture',touchedFiles:[]};}}});await plugin.init();const result=await plugin.runTask({sessionId:'s',prompt:'Build product',stageRole:'master_plan',agentConfig:{model:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:'local'}});assert.equal(invocation.allowSubAgents,false);assert.equal(invocation.sandboxMode,'read-only');assert.ok(invocation.prompt.includes("tree"));assert.deepEqual(result.touchedFiles,[]);});
test('ZCode reviewer refuses writable CLI, uses read-only API tools, and has room for a verdict',async()=>{let cliArgs,loop;const plugin=createZcodePlugin({session:{getSharedContext:()=>({})},workspace:{listTree:()=>({rootDir:'C:/isolated',tree:[]}),getRootDir:()=> 'C:/isolated',listChangedFiles:()=>[],readFile:()=>({path:'src/a.js',size:10,content:'const x=1'}),searchText:()=>({matches:[],totalMatches:0})},agentCli:{detect:async()=>({available:true,command:'fixture'}),run:async args=>{cliArgs=args;throw Object.assign(new Error('read-only unsupported'),{code:'CLI_READ_ONLY_UNSUPPORTED'});}},llmClient:{runToolLoop:async args=>{loop=args;return {content:'验收结果：需修复 [NEEDS_FIX]',usage:{promptTokens:12,completionTokens:3}};}}});await plugin.init();const result=await plugin.runTask({taskId:'t',sessionId:'s',prompt:'Review changes',stageRole:'reviewer_verify',agentConfig:{model:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:'local'}});assert.equal(cliArgs.sandboxMode,'read-only');assert.ok(loop.tools.some(x=>x.name==='read_file'));assert.ok(!loop.tools.some(x=>x.name==='run_command'));assert.ok(loop.systemPrompt.includes('严格只读验收'));assert.equal(loop.maxTurns,14);assert.equal(result.touchedFiles.length,0);});

test('ZCode read-only analysis also blocks commands and reserves a verdict turn',async()=>{let cliArgs,loop;const plugin=createZcodePlugin({session:{getSharedContext:()=>({})},workspace:{listTree:()=>({rootDir:'C:/isolated',tree:[]}),getRootDir:()=> 'C:/isolated',listChangedFiles:()=>[],readFile:()=>({path:'src/a.js',size:10,content:'const x=1'}),searchText:()=>({matches:[],totalMatches:0})},agentCli:{detect:async()=>({available:true,command:'fixture'}),run:async args=>{cliArgs=args;throw Object.assign(new Error('read-only unsupported'),{code:'CLI_READ_ONLY_UNSUPPORTED'});}},llmClient:{runToolLoop:async args=>{loop=args;return {content:'项目理解报告',usage:{promptTokens:12,completionTokens:3}};}}});await plugin.init();const result=await plugin.runTask({taskId:'t',sessionId:'s',prompt:'先不用动，只读分析项目结构',stageRole:'read_only_analysis',agentConfig:{model:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:'local'}});assert.equal(cliArgs.sandboxMode,'read-only');assert.match(cliArgs.prompt,/不得运行命令/);assert.ok(loop.tools.some(x=>x.name==='read_file'));assert.ok(!loop.tools.some(x=>x.name==='run_command'));assert.ok(loop.systemPrompt.includes('严格只读项目分析'));assert.equal(loop.maxTurns,14);assert.equal(loop.reserveFinalTurn,true);assert.equal(result.touchedFiles.length,0);});

test('read-only intent recognizes explicit no-change wording without masking repair requests',()=>{
  assert.equal(isReadOnlyAnalysisRequest('先不用动，只读分析项目结构'),true);
  assert.equal(isReadOnlyAnalysisRequest('检查项目并修复发现的问题'),false);
});

for(const protocol of ['openai_chat','openai_responses','anthropic','gemini'])test(protocol+' tool budget exhaustion is not completion',async()=>{
  let requests=0;let tools=0;const usage={input_tokens:13,output_tokens:5};
  const payload={
    openai_chat:{choices:[{message:{content:'working',tool_calls:[{id:'a',type:'function',function:{name:'read_file',arguments:'{}'}}]}}],usage:{prompt_tokens:13,completion_tokens:5}},
    openai_responses:{output:[{type:'function_call',call_id:'a',name:'read_file',arguments:'{}'}],usage},
    anthropic:{content:[{type:'tool_use',id:'a',name:'read_file',input:{}}],usage},
    gemini:{candidates:[{content:{parts:[{functionCall:{name:'read_file',args:{}}}]}}],usageMetadata:{promptTokenCount:13,candidatesTokenCount:5}}
  }[protocol];
  await assert.rejects(runAgentToolLoop({baseUrl:'http://127.0.0.1:1',apiKey:'local',model:'fixture',apiProtocol:protocol,reasoningEffort:'off',prompt:'read',maxTurns:1,tools:[{name:'read_file',parameters:{type:'object'}}],executeTool:async()=>{tools++;return 'ok';},fetchImpl:async()=>{requests++;return new Response(JSON.stringify(payload),{status:200,headers:{'content-type':'application/json'}});}}),e=>e.code==='MAX_TURNS'&&e.usage.promptTokens===13&&e.usage.completionTokens===5);
  assert.equal(requests,1);assert.equal(tools,1);
});

for(const protocol of ['openai_chat','openai_responses','anthropic','gemini'])test(protocol+' reserves a final no-tool conclusion turn',async()=>{
  let requests=0;let toolCalls=0;const bodies=[];
  const responses={
    openai_chat:[{choices:[{message:{content:'checking',tool_calls:[{id:'a',type:'function',function:{name:'read_file',arguments:'{}'}}]}}],usage:{prompt_tokens:13,completion_tokens:5}},{choices:[{message:{content:'验收结果：通过 [PASS]'}}],usage:{prompt_tokens:7,completion_tokens:4}}],
    openai_responses:[{output:[{type:'function_call',call_id:'a',name:'read_file',arguments:'{}'}],usage:{input_tokens:13,output_tokens:5}},{output_text:'验收结果：通过 [PASS]',output:[{type:'message',content:[{type:'output_text',text:'验收结果：通过 [PASS]'}]}],usage:{input_tokens:7,output_tokens:4}}],
    anthropic:[{content:[{type:'tool_use',id:'a',name:'read_file',input:{}}],usage:{input_tokens:13,output_tokens:5}},{content:[{type:'text',text:'验收结果：通过 [PASS]'}],usage:{input_tokens:7,output_tokens:4}}],
    gemini:[{candidates:[{content:{parts:[{functionCall:{name:'read_file',args:{}}}]}}],usageMetadata:{promptTokenCount:13,candidatesTokenCount:5}},{candidates:[{content:{parts:[{text:'验收结果：通过 [PASS]'}]}}],usageMetadata:{promptTokenCount:7,candidatesTokenCount:4}}]
  }[protocol];
  const result=await runAgentToolLoop({baseUrl:'http://127.0.0.1:1',apiKey:'local',model:'fixture',apiProtocol:protocol,reasoningEffort:'off',prompt:'review',maxTurns:2,reserveFinalTurn:true,tools:[{name:'read_file',parameters:{type:'object'}}],executeTool:async()=>{toolCalls++;return 'ok';},fetchImpl:async(_url,init)=>{bodies.push(JSON.parse(init.body));const payload=responses[requests++];return new Response(JSON.stringify(payload),{status:200,headers:{'content-type':'application/json'}});}});
  assert.equal(requests,2);assert.equal(toolCalls,1);assert.match(result.content,/验收结果：通过/);
  assert.equal(bodies[0].tools?.length > 0,true);assert.equal(bodies[1].tools,undefined);
  assert.ok(JSON.stringify(bodies[1]).includes('最后一轮收敛提示'));
});

for(const protocol of ['openai_chat','openai_responses','anthropic','gemini'])test(protocol+' rejects a tool call on the reserved conclusion turn',async()=>{
  let requests=0;let toolCalls=0;
  const payloads={
    openai_chat:{choices:[{message:{content:'still checking',tool_calls:[{id:'a',type:'function',function:{name:'read_file',arguments:'{}'}}]}}],usage:{prompt_tokens:1,completion_tokens:1}},
    openai_responses:{output:[{type:'function_call',call_id:'a',name:'read_file',arguments:'{}'}],usage:{input_tokens:1,output_tokens:1}},
    anthropic:{content:[{type:'tool_use',id:'a',name:'read_file',input:{}}],usage:{input_tokens:1,output_tokens:1}},
    gemini:{candidates:[{content:{parts:[{functionCall:{name:'read_file',args:{}}}]}}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1}}
  }[protocol];
  await assert.rejects(runAgentToolLoop({baseUrl:'http://127.0.0.1:1',apiKey:'local',model:'fixture',apiProtocol:protocol,reasoningEffort:'off',prompt:'review',maxTurns:2,reserveFinalTurn:true,tools:[{name:'read_file',parameters:{type:'object'}}],executeTool:async()=>{toolCalls++;return 'ok';},fetchImpl:async()=>{requests++;return new Response(JSON.stringify(payloads),{status:200,headers:{'content-type':'application/json'}});}}),e=>e.code==='MAX_TURNS');
  assert.equal(requests,2);assert.equal(toolCalls,1);
});

test('durable usage preserves failed calls and never invents a cost',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usage-ledger-'));let db;try{db=new PlatformDatabase(path.join(dir,'test.sqlite'));db.startUsageCall({id:'one',rootTaskId:'task',pluginId:'dsh',transport:'cli'});db.finishUsageCall('one',{status:'failed',terminationReason:'nonzero_exit',usage:{promptTokens:44,completionTokens:9,costUsd:0.123}});db.startUsageCall({id:'two',pluginId:'zcode',transport:'cli'});db.finishUsageCall('two',{status:'cancelled'});db.close();db=new PlatformDatabase(path.join(dir,'test.sqlite'));const calls=db.listUsageCalls();assert.equal(calls[0].status,'failed');assert.equal(calls[0].usage.promptTokens,44);assert.equal(calls[0].usage.costUsd,null);assert.equal(calls[1].usage.promptTokens,null);const aggregate=db.getLlmAggregateStats();assert.equal(aggregate.totalCostUsd,null);assert.equal(aggregate.totalTokens,53);assert.equal(aggregate.unknownUsageCalls,1);}finally{db?.close();fs.rmSync(dir,{recursive:true,force:true});}});
test('restart recovery closes unfinished usage as partial, cancelled, and unpriced',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usage-restart-'));let db;try{const file=path.join(dir,'test.sqlite');db=new PlatformDatabase(file);db.startUsageCall({id:'call',rootTaskId:'task',pluginId:'dsh',transport:'cli'});assert.deepEqual(db.recoverOrphanedUsageCalls(),['call']);db.close();db=new PlatformDatabase(file);const call=db.listUsageCalls('task')[0];assert.equal(call.status,'cancelled');assert.equal(call.terminationReason,'service_restarted');assert.equal(call.usage.partial,true);assert.equal(call.usage.promptTokens,null);assert.equal(call.usage.costUsd,null);assert.equal(call.usage.costSource,'unknown');assert.deepEqual(db.recoverOrphanedUsageCalls(),[]);}finally{db?.close();fs.rmSync(dir,{recursive:true,force:true});}});

function loadFrontendResolveLaunchTargets(){
  const src=fs.readFileSync(path.resolve('pc-ide/web/js/ide-app.js'),'utf8');
  const start=src.indexOf('function normalizeDisplayRelPath(');
  const end=src.indexOf('\nfunction appendMessageCard(');
  assert.ok(start!==-1&&end>start,'expected launch target helpers in ide-app.js');
  const ctx=vm.createContext({state:{workspaceRoot:''}});
  vm.runInContext(`${src.slice(start,end)}\nglobalThis.resolveMessageLaunchTargets=resolveMessageLaunchTargets;`,ctx);
  const vmFn=ctx.resolveMessageLaunchTargets;
  return (...args)=>JSON.parse(JSON.stringify(vmFn(...args)));
}

function writeFixtureFiles(root,files){
  for(const [rel,content] of Object.entries(files)){
    const full=path.join(root,rel);
    fs.mkdirSync(path.dirname(full),{recursive:true});
    fs.writeFileSync(full,content,'utf8');
  }
}

test('ensureDeliverableLaunchers returns only html, exe/msi/apk, and office/pdf deliverables',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'deliverables-vpn-'));
  try{
    writeFixtureFiles(dir,{
      'index.html':'<html></html>',
      'manage.py':'#!/usr/bin/env python3\nimport argparse\nprint("cli")\n',
      'scripts/deploy.sh':'#!/bin/sh\necho deploy\n',
      'scripts/lib/common.sh':'#!/bin/sh\n',
      'scripts/windows/Deploy-Remote.ps1':'Write-Output "ok"\n',
      'release/vpn-client.exe':'exe-stub',
      'release/vpn-setup.msi':'msi-stub',
      'release/vpn-android.apk':'apk-stub',
      'docs/guide.pdf':'%PDF-1.4',
      'docs/manual.docx':'docx-stub'
    });
    const ws=new WorkspaceService(dir);
    const touched=[
      'index.html','manage.py','scripts/deploy.sh','scripts/lib/common.sh',
      'scripts/windows/Deploy-Remote.ps1','release/vpn-client.exe',
      'release/vpn-setup.msi','release/vpn-android.apk','docs/guide.pdf','docs/manual.docx'
    ].map(p=>({path:p,action:'created'}));
    const res=ws.ensureDeliverableLaunchers({touchedFiles:touched});
    const actualPairs=res.launchTargets.map(t=>`${t.path}:${t.kind}`);
    assert.equal(actualPairs[0],'index.html:html');
    assert.equal(actualPairs[1],'release/vpn-client.exe:app');
    assert.deepEqual(
      [...actualPairs].sort(),
      [
        'docs/guide.pdf:pdf',
        'docs/manual.docx:doc',
        'index.html:html',
        'release/vpn-android.apk:installer',
        'release/vpn-client.exe:app',
        'release/vpn-setup.msi:installer'
      ].sort()
    );
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('ensureDeliverableLaunchers returns empty for pure CLI/script projects without deliverables',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'deliverables-cli-'));
  try{
    writeFixtureFiles(dir,{
      'manage.py':'#!/usr/bin/env python3\nimport sys\nprint(sys.argv)\n',
      'scripts/deploy.sh':'#!/bin/sh\n',
      'scripts/run.ps1':'Write-Output "run"\n',
      'start.bat':'@echo off\n',
      'app.js':'console.log("cli tool");\n'
    });
    const ws=new WorkspaceService(dir);
    const res=ws.ensureDeliverableLaunchers({
      touchedFiles:['manage.py','scripts/deploy.sh','scripts/run.ps1','start.bat','app.js'].map(p=>({path:p,action:'created'}))
    });
    assert.deepEqual(res.launchTargets,[]);
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('ensureDeliverableLaunchers detects genuine web apps without root index.html as single webapp target',()=>{
  const viteDir=fs.mkdtempSync(path.join(os.tmpdir(),'deliverables-vite-'));
  const djangoDir=fs.mkdtempSync(path.join(os.tmpdir(),'deliverables-django-'));
  try{
    writeFixtureFiles(viteDir,{
      'package.json':JSON.stringify({name:'demo',scripts:{dev:'vite'},dependencies:{react:'18.0.0'},devDependencies:{vite:'5.0.0'}}),
      'scripts/dev.sh':'#!/bin/sh\nvite\n',
      'start.bat':'npm run dev\n'
    });
    const viteRes=new WorkspaceService(viteDir).ensureDeliverableLaunchers({
      touchedFiles:[{path:'package.json',action:'created'},{path:'scripts/dev.sh',action:'created'}]
    });
    assert.deepEqual(viteRes.launchTargets.map(t=>({path:t.path,kind:t.kind})),[{path:'package.json',kind:'webapp'}]);

    writeFixtureFiles(djangoDir,{
      'manage.py':'import os\nfrom django.core.management import execute_from_command_line\n',
      'deploy.sh':'#!/bin/sh\n'
    });
    const djangoRes=new WorkspaceService(djangoDir).ensureDeliverableLaunchers({
      touchedFiles:[{path:'manage.py',action:'created'},{path:'deploy.sh',action:'created'}]
    });
    assert.deepEqual(djangoRes.launchTargets.map(t=>({path:t.path,kind:t.kind})),[{path:'manage.py',kind:'webapp'}]);
  }finally{
    fs.rmSync(viteDir,{recursive:true,force:true});
    fs.rmSync(djangoDir,{recursive:true,force:true});
  }
});

test('resolveMessageLaunchTargets filters legacy persisted targets and script touchedFiles while respecting empty lists',()=>{
  const resolveMessageLaunchTargets=loadFrontendResolveLaunchTargets();

  const legacyFiltered=resolveMessageLaunchTargets({
    metadata:{
      launchTargets:[
        {path:'index.html',kind:'html',label:'直接打开网页 index.html'},
        {path:'scripts/deploy.sh',kind:'launcher',label:'一键静默启动 deploy.sh'},
        {path:'scripts/windows/Deploy-Remote.ps1',kind:'launcher',label:'一键静默启动 Deploy-Remote.ps1'},
        {path:'manage.py',kind:'script_app',label:'一键运行并打开产物'},
        {path:'dist/app.exe',kind:'launcher',label:'一键静默启动 app.exe'},
        {path:'package.json',kind:'webapp',label:'一键启动并打开网页'}
      ]
    }
  },[]);
  assert.deepEqual(
    legacyFiltered.map(t=>({path:t.path,kind:t.kind,label:t.label})),
    [
      {path:'index.html',kind:'html',label:'直接打开网页 index.html'},
      {path:'dist/app.exe',kind:'app',label:'直接运行程序 app.exe'},
      {path:'package.json',kind:'webapp',label:'一键启动并打开网页'}
    ]
  );

  const fallbackInferred=resolveMessageLaunchTargets(
    {metadata:{}},
    [
      {path:'scripts/deploy.sh'},
      {path:'scripts/lib/common.sh'},
      {path:'scripts/windows/Deploy-Remote.ps1'},
      {path:'manage.py'},
      {path:'index.html'}
    ]
  );
  assert.deepEqual(fallbackInferred.map(t=>({path:t.path,kind:t.kind})),[{path:'index.html',kind:'html'}]);

  const explicitEmpty=resolveMessageLaunchTargets(
    {metadata:{launchTargets:[]}},
    [{path:'index.html'},{path:'scripts/deploy.sh'}]
  );
  assert.deepEqual(explicitEmpty,[]);
});

test('WorkspaceService never launches explorer.exe with windowsHide: true and uses Shell COM APIs',()=>{
  const src=fs.readFileSync(path.resolve('pc-ide/src/core/workspace-service.js'),'utf8');
  const explorerSpawns=[...src.matchAll(/spawn\(\s*['"]explorer\.exe['"][\s\S]{0,240}?\}\s*\)/g)];
  for(const match of explorerSpawns){
    assert.ok(!/windowsHide\s*:\s*true/.test(match[0]),`explorer.exe must not use windowsHide: true: ${match[0]}`);
  }
  assert.ok(src.includes('Shell.Application')&&src.includes('$shell.Open($target)'));
  assert.ok(src.includes('SHOpenFolderAndSelectItems')&&src.includes('IDE_EXPLORER_TARGET'));
});

test('renderMarkdownLite renders all ATX headings and blockquote headings without literal hashes',()=>{
  const src=fs.readFileSync(path.resolve('pc-ide/web/js/ide-app.js'),'utf8');
  const start=src.indexOf('function escapeHtml(');
  const end=src.indexOf('\nfunction toast(');
  assert.ok(start!==-1&&end>start,'expected renderMarkdownLite in ide-app.js');
  const ctx=vm.createContext({});
  vm.runInContext(`${src.slice(start,end)}\nglobalThis.renderMarkdownLite=renderMarkdownLite;`,ctx);

  const md=[
    '# 标题1',
    '## 已实现',
    '### 小节',
    '#### 细节',
    '##### 提示',
    '###### 注释',
    '> ## 交付结果',
    '> - 已生成文件',
    '---',
    '```bash',
    '## comment inside code',
    '```'
  ].join('\n');
  const html=ctx.renderMarkdownLite(md);
  assert.match(html,/<h1>标题1<\/h1>/);
  assert.match(html,/<h2>已实现<\/h2>/);
  assert.match(html,/<h3>小节<\/h3>/);
  assert.match(html,/<h4>细节<\/h4>/);
  assert.match(html,/<h5>提示<\/h5>/);
  assert.match(html,/<h6>注释<\/h6>/);
  assert.match(html,/<blockquote class="md-quote"><div class="md-quote-heading">交付结果<\/div>/);
  assert.match(html,/<div class="md-quote-li">• 已生成文件<\/div><\/blockquote>/);
  assert.match(html,/<hr class="md-hr">/);
  assert.match(html,/<code>## comment inside code\s*<\/code>/);
  assert.ok(!html.includes('<h2>##'), 'heading tags must not contain literal ##');
  assert.ok(!html.includes('<div class="md-quote-heading">##'), 'blockquote heading must not contain literal ##');
  assert.ok(!html.includes('<p>##'), 'paragraphs must not contain literal ##');
});

test('workspace access mode UI is removed and CapabilityGuard locks workspace mode to open',()=>{
  const html=fs.readFileSync(path.resolve('pc-ide/web/index.html'),'utf8');
  assert.ok(!html.includes('btnComposerMode'));
  assert.ok(!html.includes('composerModePopover'));
  assert.ok(!html.includes('工作区访问模式'));

  const persistCalls=[];
  const guard=new CapabilityGuard({
    db:{
      getSession:(id)=>({id,rootSessionId:id,sharedContext:{settings:{workspaceMode:'sandbox'}}}),
      updateSession:()=>{}
    },
    workspace:{},
    sharedContextStore:{
      updateContext:(sid,patch)=>persistCalls.push({sid,patch})
    },
    monitorService:{},
    configManager:{
      getWorkspaceMode:()=>'sandbox',
      setWorkspaceMode:(m)=>persistCalls.push({defaultMode:m})
    },
    emitEvent:()=>{}
  });
  assert.equal(guard.getDefaultWorkspaceMode(),'open');
  assert.equal(guard.getWorkspaceMode('sess-1'),'open');
  assert.equal(guard.getWorkspaceModeState('sess-1').mode,'open');
  assert.equal(guard.setWorkspaceMode('local','sess-1').mode,'open');
  assert.equal(guard.getWorkspaceMode('sess-1'),'open');
});

test('prompt templates module is ready, assignable, supports CRUD/filter/restore, and prepends active rules once',()=>{
  const feat=getFeatureById('prompts');
  assert.equal(feat?.status,'ready');
  assert.equal(feat?.assignableToRightSidebar,true);
  assert.equal(feat?.paneId,'rpPanePrompts');

  let list=restoreDefaultPromptTemplates([]);
  assert.equal(list.length,DEFAULT_PROMPT_TEMPLATES.length);
  assert.equal(composePromptWithActiveTemplates('实现登录接口',list),'实现登录接口');

  const created=createPromptTemplate({title:'API 安全规范',content:'校验全部入参与鉴权状态',category:'review'});
  assert.ok(created);
  list=[created,...list];
  list=togglePromptTemplateActive(list,created.id);
  list=togglePromptTemplatePin(list,created.id);
  list=updatePromptTemplate(list,created.id,{title:'API 安全与鉴权规范'});

  const activeOnly=filterAndSortPromptTemplates(list,{filter:'active'});
  assert.equal(activeOnly.length,1);
  assert.equal(activeOnly[0].title,'API 安全与鉴权规范');

  const reviewFiltered=filterAndSortPromptTemplates(list,{filter:'review',query:'鉴权'});
  assert.equal(reviewFiltered.length,1);

  const composed=composePromptWithActiveTemplates('实现登录接口',list);
  assert.ok(composed.startsWith('[生效的提示词模板与规范]'));
  assert.ok(composed.includes('【API 安全与鉴权规范】（评审规范）'));
  assert.ok(composed.endsWith('[当前任务]\n实现登录接口'));
  assert.equal(composePromptWithActiveTemplates(composed,list),composed);

  list=deletePromptTemplate(list,'tpl-review-strict');
  assert.equal(list.some((t)=>t.id==='tpl-review-strict'),false);
  list=restoreDefaultPromptTemplates(list);
  assert.equal(list.some((t)=>t.id==='tpl-review-strict'),true);
});

test('session isolation blocks reading and tampering with session and produced files across sessions and plugins',async()=>{
  const tmpRoot=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-iso-'));
  const wsDir=path.join(tmpRoot,'ws');
  const dbPath=path.join(tmpRoot,'platform.db');
  const db=new PlatformDatabase(dbPath);
  try{
    db.seedDefaults({nodeId:'node-test',nodeName:'Test',wsUrl:'wss://127.0.0.1:9443'});
    db.upsertPlugin({id:'dsh',name:'DSH',version:'1.0.0',status:'running',capabilities:['session.read','workspace.read','workspace.write','shell.run','network.llm'],installPath:'builtin'});
    db.setPluginPermissions('dsh',{'session.read':true,'workspace.read':true,'workspace.write':true,'shell.run':true,'network.llm':true});

    const ws=new WorkspaceService(wsDir,{registerExitHandler:false,createIfMissing:true});
    const sharedStore=new SharedContextStore(db);
    const guard=new CapabilityGuard({db,workspace:ws,sharedContextStore:sharedStore,monitorService:null,configManager:{dataDir:tmpRoot},emitEvent:()=>{}});
    const dispatcher=new BranchDispatcher({
      db,
      workspace:ws,
      sharedContextStore:sharedStore,
      pluginRuntime:{getActiveInstance:()=>null},
      monitorService:null,
      configManager:{getTaskConcurrency:()=>2,dataDir:tmpRoot},
      permissionGuard:guard,
      emitEvent:()=>{},
      nodeId:'node-test'
    });

    const sessA=dispatcher.createSession({title:'保密会话',goal:'敏感任务',initialPluginId:'dsh',workspacePath:wsDir});
    const sessB=dispatcher.createSession({title:'普通会话',goal:'普通任务',initialPluginId:'dsh',workspacePath:wsDir});
    ws.writeFile('secret.txt','top-secret-data','dsh');
    ws.writeFile('onlyA.txt','only-a-content','dsh');
    ws.writeFile('public.txt','public-hello','dsh');
    sharedStore.updateContext(sessA.id,{addTouchedFiles:[{path:'secret.txt',action:'created',pluginId:'dsh'},{path:'onlyA.txt',action:'created',pluginId:'dsh'}]});

    const isoRes=dispatcher.setSessionIsolation(sessA.id,true);
    assert.equal(isoRes.isolated,true);
    assert.equal(isoRes.lockedFileCount,2);

    // Physical vaulting removes produced files from workspace so external CLIs cannot see/read/modify them
    assert.equal(fs.existsSync(path.join(wsDir,'secret.txt')),false);
    assert.equal(fs.existsSync(path.join(wsDir,'onlyA.txt')),false);
    assert.equal(fs.existsSync(path.join(tmpRoot,'isolated-vault',sessA.id,'secret.txt')),true);

    const listed=dispatcher.listSessions();
    const listedA=listed.find((s)=>s.id===sessA.id);
    assert.equal(listedA.isolated,true);
    assert.equal(listedA.goal,'');
    assert.equal(listedA.sharedContext.touchedFiles,undefined);

    assert.throws(()=>dispatcher.getSessionDetail(sessA.id),/隔绝/);
    assert.throws(()=>dispatcher.updateSessionMeta(sessA.id,{title:'篡改'}),/隔绝/);
    assert.throws(()=>dispatcher.duplicateSession({sessionId:sessA.id}),/隔绝/);
    assert.throws(()=>dispatcher.forkSession({sessionId:sessA.id}),/隔绝/);
    assert.throws(()=>dispatcher.deleteSession(sessA.id),/隔绝/);
    await assert.rejects(()=>dispatcher.dispatchTask(sessA.id,{prompt:'hello'}),/隔绝/);
    await assert.rejects(()=>dispatcher.switchAgent(sessA.id,'dsh','test'),/隔绝/);
    await assert.rejects(()=>dispatcher.reviewTask(sessA.id,{reviewerPluginId:'dsh'}),/隔绝/);
    await assert.rejects(()=>dispatcher.reviewTask(sessB.id,{reviewerPluginId:'dsh'}),/Sub-branch runtime instance missing for dsh/);
    assert.throws(()=>guard.assertWorkspaceGroupNotIsolated('pc-ide',wsDir,'delete'),/隔绝/);

    const pluginCtx=guard.createPluginContext('dsh',{getLlmConfig:()=>({})});
    assert.throws(()=>pluginCtx.session.getSharedContext(sessA.id),/隔绝/);
    const vaultSecretAbs=path.join(tmpRoot,'isolated-vault',sessA.id,'secret.txt');
    assert.throws(()=>pluginCtx.workspace.readFile(vaultSecretAbs,sessB.id),/隔绝/);
    await assert.rejects(()=>pluginCtx.shell.run(`type "${vaultSecretAbs}"`,sessB.id),/隔绝/);

    const treeForB=pluginCtx.workspace.listTree(sessB.id);
    assert.equal(treeForB.tree.some((n)=>n.name==='secret.txt'||n.name==='onlyA.txt'),false);
    assert.equal(treeForB.tree.some((n)=>n.name==='public.txt'),true);

    const searchRes=pluginCtx.workspace.searchText('top-secret-data',{},sessB.id);
    assert.equal(searchRes.totalMatches,0);
    assert.equal(pluginCtx.workspace.readFile('public.txt',sessB.id).content,'public-hello');

    // A non-isolated session in the same folder can cleanly write its own fresh same-named file
    await pluginCtx.workspace.writeFile('secret.txt','from-sess-b',sessB.id);
    assert.equal(pluginCtx.workspace.readFile('secret.txt',sessB.id).content,'from-sess-b');

    const unisoRes=dispatcher.setSessionIsolation(sessA.id,false);
    assert.equal(unisoRes.isolated,false);
    assert.equal(dispatcher.getSessionDetail(sessA.id).session.goal,'敏感任务');
    // Unconflicted file restores to original workspace path; conflicted filename restores without overwriting sessB's file
    assert.equal(fs.readFileSync(path.join(wsDir,'onlyA.txt'),'utf8'),'only-a-content');
    assert.equal(pluginCtx.workspace.readFile('secret.txt',sessB.id).content,'from-sess-b');
    assert.ok(unisoRes.restoredConflictDir);
    assert.equal(fs.readFileSync(path.join(unisoRes.restoredConflictDir,'secret.txt'),'utf8'),'top-secret-data');
  }finally{
    try{db.close();}catch{}
    fs.rmSync(tmpRoot,{recursive:true,force:true});
  }
});

test('reasoning effort levels include max and ultra across normalization and budgets',()=>{
  assert.deepEqual(VALID_REASONING_EFFORTS,['off','low','medium','high','xhigh','max','ultra']);
  assert.equal(normalizeReasoningEffort('max'),'max');
  assert.equal(normalizeReasoningEffort('ULTRA'),'ultra');
  assert.deepEqual(
    normalizeSupportedReasoningEfforts(['ultra','high','max','invalid']),
    ['high','max','ultra']
  );
  assert.equal(resolveSupportedReasoningEffort('ultra',['low','medium','high']),'high');
  assert.equal(resolveSupportedReasoningEffort('ultra',['high','max','ultra']),'ultra');

  const xhighBudget=resolveContextBudget({model:'custom-1m',contextWindow:1000000,reasoningEffort:'xhigh'});
  const maxBudget=resolveContextBudget({model:'custom-1m',contextWindow:1000000,reasoningEffort:'max'});
  const ultraBudget=resolveContextBudget({model:'custom-1m',contextWindow:1000000,reasoningEffort:'ultra'});
  assert.ok(maxBudget.outputReserve>xhighBudget.outputReserve);
  assert.ok(ultraBudget.outputReserve>maxBudget.outputReserve);
  assert.ok(maxBudget.thinkingBudget>xhighBudget.thinkingBudget);
  assert.ok(ultraBudget.thinkingBudget>maxBudget.thinkingBudget);
});

test('round-robin sharding and disjoint master shard plan parsing',()=>{
  assert.equal(computeTargetSliceCount(4,['dsh']),4);
  assert.equal(computeTargetSliceCount(8,['dsh']),8);
  assert.equal(computeTargetSliceCount(1,['dsh','zcode']),2);

  const fallbackSingle4x=buildOrchestrationWorkerSlices({masterContent:'no json plan',effectiveConcurrency:4,workerPluginIds:['dsh']});
  assert.equal(fallbackSingle4x.length,4);
  assert.deepEqual(fallbackSingle4x.map((s)=>s.workerId),['dsh','dsh','dsh','dsh']);

  const fallbackDual4x=buildOrchestrationWorkerSlices({masterContent:'plain text',effectiveConcurrency:4,workerPluginIds:['dsh','zcode']});
  assert.deepEqual(fallbackDual4x.map((s)=>s.workerId),['dsh','zcode','dsh','zcode']);

  const masterOut=[
    '架构规划如下：',
    '```json',
    JSON.stringify({
      slices:[
        {title:'数据模型层',files:['src/models/user.js'],summary:'user schema'},
        {title:'API 路由层',files:['src/routes/api.js','src/models/user.js'],summary:'api endpoints'},
        {title:'重复独占被剔除',files:['src/models/user.js'],summary:'duplicate should drop'},
        {title:'前端页面层',files:['./web\\app.js'],summary:'ui'},
        {title:'越权路径过滤',files:['../escape.js','src/utils/fmt.js'],summary:'fmt'},
        {title:'超出上限切片',files:['src/extra.js'],summary:'extra'}
      ]
    }),
    '```'
  ].join('\n');

  const parsed=parseMasterShardPlan(masterOut,{maxSlices:4,workerPluginIds:['dsh','zcode']});
  assert.ok(parsed);
  assert.equal(parsed.length,4);
  assert.deepEqual(parsed.map((s)=>s.workerId),['dsh','zcode','dsh','zcode']);
  assert.deepEqual(parsed[0].files,['src/models/user.js']);
  assert.deepEqual(parsed[1].files,['src/routes/api.js']);
  assert.deepEqual(parsed[2].files,['web/app.js']);
  assert.deepEqual(parsed[3].files,['src/utils/fmt.js']);
});

test('prepareCliProvider isolates per-slot home and sqlite db directories',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cli-slot-iso-'));
  try{
    const d0=prepareCliProvider({pluginId:'dsh',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'k',model:'m',apiProtocol:'openai_chat',slotKey:''});
    const d1=prepareCliProvider({pluginId:'dsh',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'k',model:'m',apiProtocol:'openai_chat',slotKey:'s1'});
    const d2=prepareCliProvider({pluginId:'dsh',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'k',model:'m',apiProtocol:'openai_chat',slotKey:'s2'});
    assert.notEqual(d0.env.DSH_HOME,d1.env.DSH_HOME);
    assert.notEqual(d1.env.DSH_HOME,d2.env.DSH_HOME);

    const z0=prepareCliProvider({pluginId:'zcode',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'k',model:'m',apiProtocol:'openai_chat',slotKey:''});
    const z1=prepareCliProvider({pluginId:'zcode',cliToolsDir:dir,baseUrl:'http://127.0.0.1:1',apiKey:'k',model:'m',apiProtocol:'openai_chat',slotKey:'s1'});
    assert.notEqual(z0.env.ZCODE_SESSION_DB_PATH,z1.env.ZCODE_SESSION_DB_PATH);
    assert.notEqual(z0.env.ZCODE_DATA_BASE_DIR,z1.env.ZCODE_DATA_BASE_DIR);
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('parallel single-worker orchestration spawns up to concurrency slices and runs one consolidated review',async()=>{
  const tmpRoot=fs.mkdtempSync(path.join(os.tmpdir(),'orch-4x-'));
  const dbPath=path.join(tmpRoot,'platform.db');
  const wsDir=path.join(tmpRoot,'workspace');
  fs.mkdirSync(wsDir,{recursive:true});

  const db=new PlatformDatabase(dbPath);
  db.seedDefaults({nodeId:'node-orch-test',nodeName:'Test',wsUrl:'wss://127.0.0.1:9443'});
  const ws=new WorkspaceService(wsDir,{registerExitHandler:false,createIfMissing:true});
  const sharedStore=new SharedContextStore(db);
  const guard=new CapabilityGuard({db,workspace:ws,sharedContextStore:sharedStore,monitorService:null,configManager:{dataDir:tmpRoot},emitEvent:()=>{}});

  const regPlugin=(id,caps)=>{
    db.upsertPlugin({
      id,
      name:id,
      version:'1.0.0',
      minHostVersion:'1.0.0',
      adapterType:'cli',
      status:'running',
      costTier:'low',
      capabilities:caps,
      manifest:{id,name:id,version:'1.0.0',capabilities:caps},
      installPath:tmpRoot
    });
  };
  regPlugin('codex',['workspace.read','workspace.write','task.run']);
  regPlugin('dsh',['workspace.read','workspace.write','task.run']);
  regPlugin('zcode',['workspace.read','workspace.write','review.run']);

  let workerInFlight=0;
  let maxWorkerInFlight=0;
  const workerPrompts=[];
  const reviewPrompts=[];
  const createdFiles=['mod-a.js','mod-b.js','mod-c.js','mod-d.js'];
  let reviewFilesPresentAtStart=false;

  const instances={
    codex:{
      isAvailable:async()=>true,
      runTask:async()=>({
        content:[
          '架构方案已规划完成。',
          '```json',
          JSON.stringify({
            slices:[
              {title:'模块 A',files:['mod-a.js'],summary:'实现 A'},
              {title:'模块 B',files:['mod-b.js'],summary:'实现 B'},
              {title:'模块 C',files:['mod-c.js'],summary:'实现 C'},
              {title:'模块 D',files:['mod-d.js'],summary:'实现 D'}
            ]
          }),
          '```'
        ].join('\n'),
        touchedFiles:[],
        usage:{promptTokens:10,completionTokens:20,costUsd:0}
      })
    },
    dsh:{
      isAvailable:async()=>true,
      runTask:async({prompt})=>{
        workerPrompts.push(prompt);
        workerInFlight+=1;
        if(workerInFlight>maxWorkerInFlight)maxWorkerInFlight=workerInFlight;
        await new Promise((r)=>setTimeout(r,45));
        const match=prompt.match(/独占文件清单[^\n]*\n- (mod-[a-d]\.js)/);
        const rel=match?match[1]:'fallback.js';
        ws.writeFile(rel,`// generated ${rel}\nexport const ok = true;\n`,'dsh');
        workerInFlight-=1;
        return {
          content:`已完成 ${rel}`,
          touchedFiles:[{path:rel,action:'created',pluginId:'dsh'}],
          usage:{promptTokens:15,completionTokens:25,costUsd:0}
        };
      }
    },
    zcode:{
      isAvailable:async()=>true,
      runTask:async({prompt})=>{
        reviewFilesPresentAtStart=createdFiles.every((f)=>fs.existsSync(path.join(wsDir,f)));
        reviewPrompts.push(prompt);
        return {
          content:'集成检查全部完毕，未发现阻塞。\n\n验收结论：通过',
          touchedFiles:[],
          usage:{promptTokens:12,completionTokens:10,costUsd:0}
        };
      }
    }
  };

  let settledTask=null;
  let resolveDone;
  const donePromise=new Promise((res)=>{resolveDone=res;});
  const dispatcher=new BranchDispatcher({
    db,
    workspace:ws,
    sharedContextStore:sharedStore,
    pluginRuntime:{getActiveInstance:(pid)=>instances[pid]||null},
    monitorService:null,
    configManager:{getTaskConcurrency:()=>4,getAgentModelConfig:()=>null,dataDir:tmpRoot},
    permissionGuard:guard,
    emitEvent:(evt,payload)=>{
      if(evt===EVENTS.TASK_COMPLETED||evt===EVENTS.TASK_FAILED){
        settledTask={evt,payload};
        resolveDone();
      }
    },
    nodeId:'node-orch-test'
  });

  try{
    const sess=dispatcher.createSession({title:'4路并行测试',goal:'多模块并行开发',initialPluginId:'codex',workspacePath:wsDir});
    await dispatcher.dispatchTask(sess.id,{
      prompt:'请创建一个包含四个模块的 HTML 交付物 index.html 与四个 JS 模块，用于测试并行开发',
      orchestration:{enabled:true,masterPluginId:'codex',workerPluginIds:['dsh'],reviewerPluginId:'zcode',concurrency:4}
    });
    await donePromise;
    assert.equal(settledTask?.evt,EVENTS.TASK_COMPLETED,settledTask?.payload?.error||'expected task.completed');
    assert.equal(workerPrompts.length,4);
    assert.equal(maxWorkerInFlight,4);
    for(const f of createdFiles){
      assert.equal(fs.existsSync(path.join(wsDir,f)),true);
      assert.ok(workerPrompts.some((p)=>p.includes(`- ${f}`)));
    }
    assert.equal(reviewPrompts.length,1);
    assert.equal(reviewFilesPresentAtStart,true);
    const childReviews=dispatcher.listSessions().filter((s)=>s.sessionHierarchy?.role==='review');
    assert.equal(childReviews.length,1);
    assert.equal(childReviews[0].sessionHierarchy?.reviewStatus,'passed');
  }finally{
    try{db.close();}catch{}
    fs.rmSync(tmpRoot,{recursive:true,force:true});
  }
});

test('multi-channel CLI presets, npm package validation, and api_only custom plugin spec work end-to-end',()=>{
  assert.equal(CLI_AGENT_PRESETS.length,8);
  for(const id of ['claude','gemini','qwen','opencode','kilo','amp','cline','aider']){
    assert.ok(CLI_AGENT_PRESETS.some((p)=>p.id===id),`missing preset ${id}`);
  }

  assert.equal(isValidNpmPackageName('@anthropic-ai/claude-code'),true);
  assert.equal(isValidNpmPackageName('cline'),true);
  assert.equal(isValidNpmPackageName('evil && rm -rf'),false);
  assert.equal(isValidNpmPackageName('../escape'),false);

  const resolvedCustomNpm=resolveEffectiveCliSpec('my-agent',{npmPackage:'@scope/cool-cli'});
  assert.equal(resolvedCustomNpm.npmPackage,'@scope/cool-cli');
  assert.equal(resolvedCustomNpm.binName,'cool-cli');
  assert.throws(()=>resolveEffectiveCliSpec('bad',{npmPackage:'bad pkg;whoami'}),/非法/);

  const apiManifest=sanitizeCustomPluginSpec({
    id:'openai-proxy',
    name:'OpenAI API 代理',
    shortName:'OpenAI',
    cliConfig:{mode:'api_only',fallbackMode:'coding'}
  });
  assert.equal(apiManifest.cliConfig.mode,'api_only');
  assert.equal(apiManifest.cliConfig.command,'api-engine');
  const apiSource=buildCustomCliPluginSource(apiManifest);
  assert.ok(apiSource.includes('isApiOnly'));

  const npmManifest=sanitizeCustomPluginSpec({
    id:'custom-cline',
    cliConfig:{mode:'cli',command:'cline',npmPackage:'cline',fallbackMode:'review'}
  });
  assert.equal(npmManifest.cliConfig.mode,'cli');
  assert.equal(npmManifest.cliConfig.npmPackage,'cline');
  assert.throws(
    ()=>sanitizeCustomPluginSpec({id:'bad-npm',cliConfig:{command:'x',npmPackage:'x;echo 1'}}),
    /非法/
  );
});

test('model pricing resolves GPT-6/DeepSeek/GLM/Qwen/Claude, cache discounts, custom overrides, and MonitorService billing',()=>{
  const cfg={monthlyBudgetCny:200,usdToCnyRate:7.2,relayMultiplier:1.5,customPrices:{}};
  assert.equal(resolveModelPricing('gpt-6.1-sol',cfg)?.id,'gpt-6.1');
  assert.equal(resolveModelPricing('gpt-6',cfg)?.id,'gpt-6');
  assert.equal(resolveModelPricing('deepseek-v4.1-flash',cfg)?.currency,'CNY');
  assert.equal(resolveModelPricing('glm-5.3',cfg)?.vendor,'zhipu');
  assert.equal(resolveModelPricing('qwen3.8-max',cfg)?.vendor,'qwen');
  assert.equal(resolveModelPricing('claude-5.6-sonnet-20261101',cfg)?.id,'claude-5.6-sonnet');
  assert.equal(resolveModelPricing('openai/gpt-5.4:latest',cfg)?.id,'gpt-5.4');
  assert.equal(resolveModelPricing('unknown-model-xyz',cfg),null);

  const deepseekCalc=calculateCallCostCny(
    {model:'deepseek-chat',usage:{promptTokens:1000000,completionTokens:500000,cachedInputTokens:600000}},
    cfg
  );
  // 400k uncached * 2 + 600k cached * 0.2 + 500k out * 8 = 0.8 + 0.12 + 4.0 = 4.92 CNY
  assert.equal(deepseekCalc.priced,true);
  assert.equal(deepseekCalc.costCny,4.92);
  assert.ok(deepseekCalc.cacheSavedCny>1.0);

  const claudeCalc=calculateCallCostCny(
    {model:'claude-5.6-sonnet',usage:{promptTokens:1000000,completionTokens:1000000,cachedInputTokens:0}},
    cfg
  );
  // (3 + 15) USD * 7.2 * 1.5 = 194.4 CNY
  assert.equal(claudeCalc.costCny,194.4);

  const customCfg={
    ...cfg,
    customPrices:{'unknown-model-xyz':{label:'My Custom',inputPer1M:10,outputPer1M:20,cacheHitPer1M:1}}
  };
  const customCalc=calculateCallCostCny(
    {model:'unknown-model-xyz',usage:{promptTokens:1000000,completionTokens:500000,cachedInputTokens:0}},
    customCfg
  );
  assert.equal(customCalc.source,'custom');
  assert.equal(customCalc.costCny,20);

  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'billing-mon-'));
  let db;
  try{
    const configMgr=new ConfigManager(dir);
    configMgr.updateBillingConfig({monthlyBudgetCny:300,usdToCnyRate:7.25,relayMultiplier:1});
    db=new PlatformDatabase(path.join(dir,'plat.sqlite'));
    db.seedDefaults({nodeId:'node-bill',nodeName:'Bill Node',wsUrl:'wss://127.0.0.1:9443',relayUrl:'',certFingerprint:'aa',tokenPreview:'tok'});
    db.startUsageCall({id:'c1',rootTaskId:'t1',sessionId:'s1',pluginId:'dsh',transport:'agent.cli',model:'deepseek-v4.1-flash'});
    db.finishUsageCall('c1',{status:'completed',terminationReason:'completed',usage:{promptTokens:1000000,completionTokens:250000,cachedInputTokens:500000}});
    db.startUsageCall({id:'c2',rootTaskId:'t2',sessionId:'s1',pluginId:'codex',transport:'agent.cli',model:'unknown-proprietary-x'});
    db.finishUsageCall('c2',{status:'completed',terminationReason:'completed',usage:{promptTokens:1000,completionTokens:1000}});
    const monitor=new MonitorService({db,configManager:configMgr,getClientMetrics:()=>({activeClients:1,avgRttMs:1})});
    const stats=monitor.getLlmStats();
    assert.equal(db.getLlmAggregateStats().totalCostUsd,null);
    assert.equal(stats.billing.currency,'CNY');
    assert.equal(stats.billing.monthlyBudgetCny,300);
    assert.equal(stats.billing.pricedCalls,1);
    assert.equal(stats.billing.unpricedCalls,1);
    assert.deepEqual(stats.billing.unpricedModels,['unknown-proprietary-x']);
    // 500k * 1 + 500k * 0.1 + 250k * 4 = 0.5 + 0.05 + 1.0 = 1.55 CNY
    assert.equal(stats.billing.totalSpentCny,1.55);
    assert.equal(stats.billing.remainingCny,298.45);
  }finally{
    db?.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('assistant memory injects English override, strips <<<MEMORY_OPS>>> across split stream chunks, and isolates session requirements',async()=>{
  const promptBlock=buildAssistantMemoryPromptBlock({
    habits:[{id:'h1',category:'language',content:'持续使用英语（English）进行对话与回复',enabled:true,source:'auto'}],
    requirements:[
      {id:'r1',title:'导出 PDF 报表',detail:'支持一键导出统计报表',status:'active'},
      {id:'r2',title:'旧版暗黑主题',detail:'移除暗黑模式',status:'deprecated'}
    ]
  });
  assert.ok(promptBlock.includes('Respond strictly in English'));
  assert.ok(promptBlock.includes('导出 PDF 报表'));
  assert.ok(promptBlock.includes('[已废除]'));

  let streamed='';
  const filter=createMemoryOpsStreamFilter((d)=>{streamed+=d;});
  const payload='Hello! Your prompt is ready.<<<MEMORY_OPS>>>{"addHabits":[{"category":"language","content":"English only"}]}<<<END_MEMORY_OPS>>> Done.';
  for(let i=0;i<payload.length;i+=2){
    filter.push(payload.slice(i,i+2));
  }
  filter.flush();
  assert.equal(streamed,'Hello! Your prompt is ready. Done.');

  const unclosed=extractMemoryOpsFromReply('Answer text\n<<<MEMORY_OPS>>>{"addRequirements":[{"title":"A","detail":"B"}]}');
  assert.equal(unclosed.displayText,'Answer text');
  assert.equal(unclosed.ops.addRequirements.length,1);

  const fallbackEn=inferFallbackMemoryOps('请以后持续英语对话');
  assert.equal(fallbackEn.addHabits.length,1);
  assert.match(fallbackEn.addHabits[0].content,/英语|English/);

  const fallbackDep=inferFallbackMemoryOps('废除离线同步功能', {
    requirements:[{id:'req-1',title:'离线同步功能',detail:'离线同步',status:'active'}]
  });
  assert.deepEqual(fallbackDep.deprecateRequirements,['req-1']);

  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'asst-mem-'));
  const wsA=path.join(dir,'ws-a');
  const wsB=path.join(dir,'ws-b');
  fs.mkdirSync(wsA,{recursive:true});
  fs.mkdirSync(wsB,{recursive:true});
  let db;
  try{
    const configMgr=new ConfigManager(path.join(dir,'cfg'),{
      agentModels:{assistant:{baseUrl:'http://127.0.0.1:9999',apiKey:'k',model:'gpt-6',discoveredModels:['gpt-6']}}
    });
    db=new PlatformDatabase(path.join(dir,'plat.sqlite'));
    db.seedDefaults({nodeId:'n1',nodeName:'Mem Node',wsUrl:'wss://127.0.0.1:9443',relayUrl:'',certFingerprint:'aa',tokenPreview:'tok'});
    db.upsertPlugin({
      id:'dsh',
      name:'DSH',
      version:'1.0.0',
      adapterType:'sub-branch-agent',
      status:'running',
      capabilities:['session.read','task.exec','workspace.read','workspace.write','network.llm'],
      installPath:'plugins/dsh-plugin',
      manifest:{id:'dsh',name:'DSH',shortName:'DSH',version:'1.0.0'}
    });
    const wsSvc=new WorkspaceService(wsA,{registerExitHandler:false,createIfMissing:true});
    const sharedContextStore=new SharedContextStore(db);
    const guard=new CapabilityGuard({db,workspace:wsSvc,sharedContextStore,monitorService:null,configManager:configMgr,emitEvent:()=>{}});
    let capturedSystemPrompt='';
    const dispatcher=new BranchDispatcher({
      db,
      sharedContextStore,
      workspace:wsSvc,
      permissionGuard:guard,
      configManager:configMgr,
      pluginRuntime:{listPlugins:()=>[],configManager:configMgr},
      emitEvent:()=>{},
      llmInvoker:async(opts)=>{
        capturedSystemPrompt=opts.systemPrompt||'';
        const raw='Understood! Let us continue in English.\n<<<MEMORY_OPS>>>{"addHabits":[{"category":"language","content":"Always reply in English"}],"addRequirements":[{"title":"Chess timer","detail":"Add 10-minute blitz clock"}]}<<<END_MEMORY_OPS>>>';
        opts.onDelta?.('Understood! Let us ');
        opts.onDelta?.('continue in English.\n<<<MEM');
        opts.onDelta?.('ORY_OPS>>>{"addHabits":[]}<<<END_MEMORY_OPS>>>');
        return {content:raw,usage:{promptTokens:120,completionTokens:40}};
      },
      nodeId:'n1'
    });

    const sessA=dispatcher.createSession({title:'Sess A',goal:'Goal A',workspacePath:wsA});
    const sessB=dispatcher.createSession({title:'Sess B',goal:'Goal B',workspacePath:wsB});
    const res=await dispatcher.dispatchTask(sessA.id,{
      prompt:'请持续英语对话，并增加 Chess timer 功能',
      clientAssistant:{enabled:true,plannerPluginId:'codex'}
    });
    for(let i=0;i<50;i++){
      const task=db.getTask(res.task.id);
      if(task.status==='completed')break;
      await new Promise((r)=>setTimeout(r,20));
    }
    const msgsA=db.listAllMessages(sessA.id);
    const asstMsg=msgsA.find((m)=>m.role==='assistant');
    assert.ok(asstMsg&&!asstMsg.content.includes('MEMORY_OPS'));
    assert.ok(capturedSystemPrompt.includes('Respond strictly in English'));

    const memA=dispatcher.getAssistantMemory(sessA.id);
    const memB=dispatcher.getAssistantMemory(sessB.id);
    assert.ok(memA.habits.some((h)=>h.enabled&&/English/i.test(h.content)));
    assert.ok(memA.requirements.some((r)=>r.title==='Chess timer'&&r.status==='active'));
    assert.equal(memB.habits.length,memA.habits.length);
    assert.equal(memB.requirements.length,0);

    const depRes=dispatcher.setAssistantRequirementStatus(sessA.id,memA.requirements[0].id,'deprecated');
    assert.equal(depRes.requirement.status,'deprecated');
    dispatcher.upsertAssistantRequirement(sessA.id,{title:'Chess timer',detail:'Duplicate shorter'});
    const cons=dispatcher.consolidateAssistantMemory(sessA.id);
    assert.ok(cons.habits.length>=1);
  }finally{
    db?.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('reply-summary splits tool narration from final reply, builds 4-item project summary, and preserves concise prose',()=>{
  const structured=splitProcessNarrationAndFinalReply('part1\npart2',{
    finalTurnContent:'我将先查看文件：\n## 实现方案\n- 使用双层状态机管理动画与帧循环，降低重绘开销。',
    intermediateNarration:'我将先读取 index.html。'
  });
  assert.equal(structured.hadNarration,true);
  assert.ok(structured.finalBody.startsWith('## 实现方案'));
  assert.ok(structured.processNarration.includes('读取 index.html'));

  const zcodeRaw=[
    '我将对会话「tets · 协同会话」的产出执行第三方质量验收。首先并行获取工作区变更与核心文件内容。',
    '`index.html` 内容在约 1/2 处被截断（速度线部分之后），我需要验证剩余的动画逻辑：',
    '文件较大仍被截断（JS 逻辑在 520-680 行区间未完整可见）。通过并行搜索关键 JS 片段来验证动画逻辑正确性：',
    '## 三、实现核查',
    '- 基于 SVG 分层组件构建鹈鹕与自行车联动场景，实现 2 连杆逆向运动学脚蹬追踪。',
    '- 结合 reduced-motion 与 Pause/Resume 双通道降级控制帧率与速度线动画。',
    '```js\nconsole.log("ignore code dump");\n```',
    '## 四、结论',
    '代码数学正确、边界条件处理完备，达到任务目标与质量验收标准。',
    '验收结果：通过 [PASS]'
  ].join('\n');
  const heuristic=splitProcessNarrationAndFinalReply(zcodeRaw);
  assert.equal(heuristic.hadNarration,true);
  assert.ok(heuristic.finalBody.startsWith('## 三、实现核查'));
  assert.ok(!heuristic.finalBody.includes('被截断'));

  const shortProse=splitProcessNarrationAndFinalReply('已为你生成登录页面组件，点击右侧可直接预览效果。');
  assert.equal(shortProse.hadNarration,false);
  assert.equal(shortProse.finalBody,'已为你生成登录页面组件，点击右侧可直接预览效果。');

  const summary=buildProjectEndSummary({
    title:'人工验收结论（✓ 通过）',
    goal:'实现鹈鹕骑行 SVG 动画页面',
    processText:'由 zcode 对会话「tets」产出完成第三方质量验收',
    implementationSources:[zcodeRaw],
    reviewText:zcodeRaw,
    touchedFiles:[{path:'index.html',action:'modified'},{path:'app.js',action:'created'}],
    verdict:'passed',
    footerHint:'完整验收过程已保存至子级验收会话「人工验收」。'
  });
  assert.ok(summary.includes('**过程概览**'));
  assert.ok(summary.includes('**实现方案**'));
  assert.ok(summary.includes('**关键文件**'));
  assert.ok(summary.includes('**验收结论**：✓ 通过'));
  assert.ok(!summary.includes('被截断'));
  assert.ok(!summary.includes('ignore code dump'));
  assert.ok(summary.includes('`index.html`、`app.js`'));
  assert.equal(buildCompactTaskResultSummary(zcodeRaw),'代码数学正确、边界条件处理完备，达到任务目标与质量验收标准。');
});

test('runAgentToolLoop exposes finalTurnContent and intermediateNarration while keeping content intact',async()=>{
  let requests=0;
  const responses=[
    {choices:[{message:{content:'我将先读取 index.html，内容在约 1/2 处被截断，继续搜索关键逻辑：',tool_calls:[{id:'t1',type:'function',function:{name:'read_file',arguments:'{}'}}]}}],usage:{prompt_tokens:20,completion_tokens:10}},
    {choices:[{message:{content:'## 实现方案\n- 完成登录与仪表盘模块联调。\n\n验收结果：通过 [PASS]'}}],usage:{prompt_tokens:15,completion_tokens:12}}
  ];
  const res=await runAgentToolLoop({
    baseUrl:'http://127.0.0.1:1',
    apiKey:'local',
    model:'fixture',
    apiProtocol:'openai_chat',
    reasoningEffort:'off',
    prompt:'review',
    maxTurns:4,
    reserveFinalTurn:true,
    tools:[{name:'read_file',parameters:{type:'object'}}],
    executeTool:async()=>'ok',
    fetchImpl:async()=>new Response(JSON.stringify(responses[requests++]),{status:200,headers:{'content-type':'application/json'}})
  });
  assert.ok(res.content.includes('被截断'));
  assert.ok(res.intermediateNarration.includes('读取 index.html'));
  assert.ok(res.finalTurnContent.startsWith('## 实现方案'));
  assert.ok(!res.finalTurnContent.includes('被截断'));
});

test('cancelling an in-flight Requirement Assistant task completes abort without ReferenceError',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'asst-abort-'));
  const wsDir=path.join(dir,'ws');
  fs.mkdirSync(wsDir,{recursive:true});
  let db;
  const origConsoleError=console.error;
  const capturedErrors=[];
  console.error=(...args)=>{capturedErrors.push(args.map((a)=>String(a?.stack||a)).join(' '));};
  try{
    const configMgr=new ConfigManager(path.join(dir,'cfg'),{
      agentModels:{assistant:{baseUrl:'http://127.0.0.1:9999',apiKey:'k',model:'gpt-6',discoveredModels:['gpt-6']}}
    });
    db=new PlatformDatabase(path.join(dir,'plat.sqlite'));
    db.seedDefaults({nodeId:'n-abort',nodeName:'Abort Node',wsUrl:'wss://127.0.0.1:9443',relayUrl:'',certFingerprint:'aa',tokenPreview:'tok'});
    db.upsertPlugin({
      id:'dsh',
      name:'DSH',
      version:'1.0.0',
      adapterType:'sub-branch-agent',
      status:'running',
      capabilities:['session.read','task.exec','workspace.read','workspace.write','network.llm'],
      installPath:'plugins/dsh-plugin',
      manifest:{id:'dsh',name:'DSH',shortName:'DSH',version:'1.0.0'}
    });
    const wsSvc=new WorkspaceService(wsDir,{registerExitHandler:false,createIfMissing:true});
    const sharedContextStore=new SharedContextStore(db);
    const guard=new CapabilityGuard({db,workspace:wsSvc,sharedContextStore,monitorService:null,configManager:configMgr,emitEvent:()=>{}});

    // Case 1: User explicit cancel via cancelTask
    const dispatcher=new BranchDispatcher({
      db,
      sharedContextStore,
      workspace:wsSvc,
      permissionGuard:guard,
      configManager:configMgr,
      pluginRuntime:{listPlugins:()=>[],configManager:configMgr},
      emitEvent:()=>{},
      llmInvoker:({signal})=>new Promise((_,reject)=>{
        const abortErr=()=>reject(new DOMException('Aborted','AbortError'));
        if(signal?.aborted)return abortErr();
        signal?.addEventListener('abort',abortErr,{once:true});
      }),
      nodeId:'n-abort'
    });
    const sess=dispatcher.createSession({title:'Abort Test',goal:'Test cancel',workspacePath:wsDir});
    const d1=await dispatcher.dispatchTask(sess.id,{prompt:'需求测试中断',clientAssistant:{enabled:true}});
    await new Promise((r)=>setTimeout(r,40));
    await dispatcher.cancelTask(d1.task.id);
    await new Promise((r)=>setTimeout(r,80));
    assert.equal(db.getTask(d1.task.id)?.status,'cancelled');

    // Case 2: Network/AbortError thrown directly by llmInvoker without prior cancelTask
    dispatcher.llmInvoker=async()=>{throw new DOMException('Aborted by network','AbortError');};
    const d2=await dispatcher.dispatchTask(sess.id,{prompt:'需求测试异常中断',clientAssistant:{enabled:true}});
    for(let i=0;i<30;i++){
      const t=db.getTask(d2.task.id);
      if(t?.status==='cancelled'||t?.status==='failed')break;
      await new Promise((r)=>setTimeout(r,20));
    }
    assert.equal(db.getTask(d2.task.id)?.status,'cancelled');
    assert.equal(capturedErrors.some((e)=>/ReferenceError|unexpected scheduled failure/.test(e)),false,`unexpected console.error: ${capturedErrors.join(' | ')}`);
  }finally{
    console.error=origConsoleError;
    db?.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('selectLanIpv4Addresses skips APIPA 169.254 and deprioritizes virtual interfaces', () => {
  const ips = selectLanIpv4Addresses({
    '以太网 2': [{ family: 'IPv4', internal: false, address: '169.254.83.107' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.24.16.1' }],
    WLAN: [{ family: 'IPv4', internal: false, address: '192.168.1.88' }],
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }]
  });
  assert.deepEqual(ips, ['192.168.1.88', '172.24.16.1']);

  const fallbackOnly = selectLanIpv4Addresses({
    OnlyApipa: [{ family: 'IPv4', internal: false, address: '169.254.83.107' }]
  });
  assert.deepEqual(fallbackOnly, ['169.254.83.107']);
});

test('inferFallbackMemoryOps cross-language deprecation and meta directive filtering', () => {
  let habits = [];
  let requirements = [];

  const turn1 = inferFallbackMemoryOps('Please always reply in English from now on.', {
    habits,
    requirements,
    isLocalFallback: true
  });
  ({ habits, requirements } = applyMemoryOps({ habits, requirements, ops: turn1 }));
  assert.equal(habits.some((h) => h.category === 'language' && /English/i.test(h.content)), true);
  assert.equal(requirements.length, 0);

  const turn2 = inferFallbackMemoryOps('Also keep replies concise and confirm before coding.', {
    habits,
    requirements,
    isLocalFallback: true
  });
  ({ habits, requirements } = applyMemoryOps({ habits, requirements, ops: turn2 }));
  assert.equal(habits.some((h) => h.category === 'style' && /简洁/.test(h.content)), true);
  assert.equal(requirements.length, 0);

  const turn3 = inferFallbackMemoryOps('Support PDF export and Markdown export for single notes.', {
    habits,
    requirements,
    isLocalFallback: true
  });
  ({ habits, requirements } = applyMemoryOps({ habits, requirements, ops: turn3 }));
  assert.equal(requirements.filter((r) => r.status === 'active').length, 1);

  const turn4 = inferFallbackMemoryOps('不要导出 PDF，改为只导出 Markdown。', {
    habits,
    requirements,
    isLocalFallback: true
  });
  ({ habits, requirements } = applyMemoryOps({ habits, requirements, ops: turn4 }));
  const deprecatedReqs = requirements.filter((r) => r.status === 'deprecated');
  const activeReqs = requirements.filter((r) => r.status === 'active');
  assert.equal(deprecatedReqs.length, 1);
  assert.match(deprecatedReqs[0].detail, /PDF/i);
  assert.equal(activeReqs.length, 1);
  assert.match(activeReqs[0].detail, /Markdown/i);

  const turn5 = inferFallbackMemoryOps('Summarize our current core features and architecture plan.', {
    habits,
    requirements,
    isLocalFallback: true
  });
  ({ habits, requirements } = applyMemoryOps({ habits, requirements, ops: turn5 }));
  assert.equal(requirements.filter((r) => r.status === 'active').length, 1);
});

test('qr-lite generates valid QR matrix and SVG with finder patterns', () => {
  const { version, size, modules } = buildQrMatrix('https://10.55.228.25:9443/mobile/');
  assert.ok(version >= 2 && version <= 8);
  assert.equal(size, 21 + 4 * (version - 1));
  assert.equal(modules[0][0], 1);
  assert.equal(modules[3][3], 1);
  assert.equal(modules[0][size - 1], 1);
  assert.equal(modules[size - 1][0], 1);
  const svg = renderQrSvg('https://10.55.228.25:9443/mobile/');
  assert.match(svg, /^<svg\s/);
  assert.match(svg, /<path d="M/);
});

test('prepareCliProvider maps ultra effort to max and sets DSH_TELEMETRY_MODE to DISABLED', () => {
  assert.equal(normalizeDshReasoningEffort('ultra'), 'max');
  assert.equal(normalizeDshReasoningEffort('high'), 'high');
  assert.equal(normalizeDshReasoningEffort('unknown-tier'), 'medium');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-effort-map-'));
  try {
    const ultra = prepareCliProvider({
      pluginId: 'dsh',
      cliToolsDir: dir,
      baseUrl: 'https://api.example.com',
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      apiProtocol: 'openai_chat',
      reasoningEffort: 'ultra'
    });
    assert.equal(ultra.env.DSH_TELEMETRY_MODE, 'DISABLED');
    const ultraPatch = JSON.parse(fs.readFileSync(path.join(ultra.env.DSH_HOME, 'cordis.patch.yml'), 'utf8'));
    const piAi = ultraPatch.find((x) => x.id === 'llm-pi-ai')?.config?.providers?.ide;
    const defModel = ultraPatch.find((x) => x.id === 'agent-default-model')?.config;
    assert.deepEqual(piAi.models[0].reasoningEfforts, { max: 'max' });
    assert.equal(piAi.reasoning, 'max');
    assert.equal(defModel.reasoningEffort, 'max');

    const off = prepareCliProvider({
      pluginId: 'dsh',
      cliToolsDir: dir,
      baseUrl: 'https://api.example.com',
      apiKey: 'test-key',
      model: 'deepseek-v4.1-flash',
      apiProtocol: 'openai_chat',
      reasoningEffort: 'off'
    });
    const offPatch = JSON.parse(fs.readFileSync(path.join(off.env.DSH_HOME, 'cordis.patch.yml'), 'utf8'));
    const offPiAi = offPatch.find((x) => x.id === 'llm-pi-ai')?.config?.providers?.ide;
    const offDef = offPatch.find((x) => x.id === 'agent-default-model')?.config;
    assert.equal(offPiAi.models[0].reasoningEfforts, false);
    assert.equal(offPiAi.reasoning, undefined);
    assert.equal(offDef.reasoningEffort, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BranchDispatcher runQuickChat performs pure Q&A without creating sessions or tasks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-chat-test-'));
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  let db;
  try {
    const configMgr = new ConfigManager(path.join(dir, 'cfg'), {
      agentModels: { assistant: { baseUrl: 'http://127.0.0.1:9999', apiKey: 'k', model: 'gpt-6', discoveredModels: ['gpt-6'] } }
    });
    db = new PlatformDatabase(path.join(dir, 'plat.sqlite'));
    db.seedDefaults({ nodeId: 'n-qchat', nodeName: 'QChat Node', wsUrl: 'wss://127.0.0.1:9443', relayUrl: '', certFingerprint: 'aa', tokenPreview: 'tok' });
    const wsSvc = new WorkspaceService(wsDir, { registerExitHandler: false, createIfMissing: true });
    const sharedContextStore = new SharedContextStore(db);
    const guard = new CapabilityGuard({ db, workspace: wsSvc, sharedContextStore, monitorService: null, configManager: configMgr, emitEvent: () => {} });
    let capturedSystem = '';
    const streamed = [];
    const dispatcher = new BranchDispatcher({
      db,
      sharedContextStore,
      workspace: wsSvc,
      permissionGuard: guard,
      configManager: configMgr,
      pluginRuntime: { listPlugins: () => [], configManager: configMgr },
      emitEvent: () => {},
      llmInvoker: async ({ systemPrompt, onDelta }) => {
        capturedSystem = systemPrompt;
        onDelta?.('你好，');
        onDelta?.('这是纯聊天问答回复。');
        return { content: '你好，这是纯聊天问答回复。', usage: { promptTokens: 20, completionTokens: 12 } };
      },
      nodeId: 'n-qchat'
    });

    const sessionsBefore = db.listSessions().length;
    const res = await dispatcher.runQuickChat({
      chatId: 'qc-1',
      prompt: '什么是事件循环？',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      onDelta: (d) => streamed.push(d)
    });
    assert.equal(res.content, '你好，这是纯聊天问答回复。');
    assert.equal(res.model, 'gpt-6');
    assert.deepEqual(streamed, ['你好，', '这是纯聊天问答回复。']);
    assert.match(capturedSystem, /纯聊天问答/);
    assert.equal(db.listSessions().length, sessionsBefore);
    assert.equal(db.listTasks().length, 0);

    dispatcher.llmInvoker = ({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
    const pending = dispatcher.runQuickChat({ chatId: 'qc-abort', prompt: 'cancel me' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(dispatcher.cancelQuickChat('qc-abort'), { cancelled: true });
    await assert.rejects(pending, /AbortError/);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('web-search parses Bing RSS & GitHub Trending safely and blocks SSRF URLs', async () => {
  assert.equal(isSafePublicHttpUrl('https://github.com/trending'), true);
  assert.equal(isSafePublicHttpUrl('http://127.0.0.1:9440/'), false);
  assert.equal(isSafePublicHttpUrl('http://192.168.1.10/admin'), false);
  assert.equal(isSafePublicHttpUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafePublicHttpUrl('http://localhost:8080'), false);
  assert.equal(isSafePublicHttpUrl('file:///etc/passwd'), false);
  assert.equal(shouldAutoWebSearch('你好'), false);
  assert.equal(shouldAutoWebSearch('今日 GitHub Trending 榜单有哪些热门项目'), true);

  const rssItems = parseBingRssXml(`
    <rss><channel>
      <item><title><![CDATA[OpenAI News &amp; Updates]]></title><link>https://openai.com/news</link><description>Latest releases</description><pubDate>Mon, 07 Dec 2026</pubDate></item>
      <item><title>Localhost Leak</title><link>http://127.0.0.1:8080/secret</link><description>Should be filtered</description></item>
    </channel></rss>
  `);
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].title, 'OpenAI News & Updates');
  assert.equal(rssItems[0].url, 'https://openai.com/news');

  const ghItems = parseGithubTrendingHtml(`
    <article class="Box-row">
      <h2><a href="/acme/awesome-agent">acme / awesome-agent</a></h2>
      <p>Fast multi-agent runtime</p>
      <span itemprop="programmingLanguage">TypeScript</span>
      <a href="/acme/awesome-agent/stargazers">12,345</a>
      <span>678 stars today</span>
    </article>
  `);
  assert.equal(ghItems.length, 1);
  assert.equal(ghItems[0].title, 'acme/awesome-agent');
  assert.equal(ghItems[0].url, 'https://github.com/acme/awesome-agent');
  assert.match(ghItems[0].snippet, /TypeScript/);
  assert.match(ghItems[0].snippet, /678 stars/);

  const mockFetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () =>
      url.includes('github.com/trending')
        ? '<article class="Box-row"><h2><a href="/demo/repo1">demo/repo1</a></h2><p>Trending repo</p></article>'
        : '<rss><channel><item><title>Bing Hit</title><link>https://example.org/hit</link><description>Summary</description></item></channel></rss>'
  });
  const searched = await searchWebForChat('今日 GitHub Trending 榜单', { fetchImpl: mockFetch });
  assert.equal(searched.ok, true);
  assert.equal(searched.sources.some((s) => s.url === 'https://github.com/demo/repo1'), true);
  assert.equal(searched.sources.some((s) => s.url === 'https://example.org/hit'), true);
  assert.match(searched.contextBlock, /实时联网检索结果/);
});

test('BranchDispatcher runQuickChat injects live webSearchImpl context and emits status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-chat-web-'));
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  let db;
  try {
    const configMgr = new ConfigManager(path.join(dir, 'cfg'), {
      agentModels: {
        assistant: {
          baseUrl: 'http://127.0.0.1:9999',
          apiKey: 'k',
          model: 'deepseek-v4.1-flash',
          discoveredModels: ['deepseek-v4.1-flash']
        }
      }
    });
    db = new PlatformDatabase(path.join(dir, 'plat.sqlite'));
    db.seedDefaults({ nodeId: 'n-qcweb', nodeName: 'QCWeb', wsUrl: 'wss://127.0.0.1:9443', relayUrl: '', certFingerprint: 'aa', tokenPreview: 'tok' });
    const wsSvc = new WorkspaceService(wsDir, { registerExitHandler: false, createIfMissing: true });
    const sharedContextStore = new SharedContextStore(db);
    const guard = new CapabilityGuard({ db, workspace: wsSvc, sharedContextStore, monitorService: null, configManager: configMgr, emitEvent: () => {} });

    let capturedSystem = '';
    const statuses = [];
    const dispatcher = new BranchDispatcher({
      db,
      sharedContextStore,
      workspace: wsSvc,
      permissionGuard: guard,
      configManager: configMgr,
      pluginRuntime: { listPlugins: () => [], configManager: configMgr },
      emitEvent: () => {},
      llmInvoker: async ({ systemPrompt }) => {
        capturedSystem = systemPrompt;
        return { content: '今日 GitHub Trending 榜单第一名是 demo/trending。', usage: { promptTokens: 50, completionTokens: 20 } };
      },
      nodeId: 'n-qcweb'
    });

    const res = await dispatcher.runQuickChat({
      chatId: 'qc-web-1',
      prompt: '此刻的 GitHub Trending 榜单',
      webSearch: true,
      onStatus: (st) => statuses.push(st),
      webSearchImpl: async () => ({
        ok: true,
        query: '此刻的 GitHub Trending 榜单',
        fetchedAt: '2026-12-07 23:25:00',
        sources: [{ title: 'demo/trending', url: 'https://github.com/demo/trending', source: 'github-trending', snippet: 'Hot repo' }],
        contextBlock: '【实时联网检索结果】\n1. demo/trending\n   URL: https://github.com/demo/trending'
      })
    });

    assert.equal(res.webSearched, true);
    assert.equal(res.sources.length, 1);
    assert.equal(statuses.length >= 2, true);
    assert.match(capturedSystem, /已开启实时联网检索能力/);
    assert.match(capturedSystem, /demo\/trending/);
    assert.equal(db.listTasks().length, 0);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('turn-checkpoint captures, diffs, and restores created/modified/deleted workspace files safely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-cp-'));
  try {
    fs.writeFileSync(path.join(dir, 'existing.txt'), 'v1-original', 'utf8');
    fs.writeFileSync(path.join(dir, 'to-delete.txt'), 'restore-me', 'utf8');
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const cp = captureWorkspaceCheckpoint(dir);
    assert.equal(cp.files.has('existing.txt'), true);
    assert.equal(cp.files.has('to-delete.txt'), true);
    assert.equal(cp.files.has('.git/HEAD'), false);

    fs.writeFileSync(path.join(dir, 'existing.txt'), 'v2-corrupted', 'utf8');
    fs.unlinkSync(path.join(dir, 'to-delete.txt'));
    fs.mkdirSync(path.join(dir, 'nested', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nested', 'sub', 'created.js'), 'console.log(1);', 'utf8');

    const diff = diffWorkspaceCheckpoint(cp, dir);
    assert.equal(diff.totalCount, 3);
    assert.deepEqual(
      diff.changes.map((c) => `${c.action}:${c.path}`),
      ['modified:existing.txt', 'created:nested/sub/created.js', 'deleted:to-delete.txt']
    );

    const restored = restoreWorkspaceCheckpoint(cp, dir);
    assert.equal(restored.restoredFiles.length, 3);
    assert.equal(restored.skippedFiles.length, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'v1-original');
    assert.equal(fs.readFileSync(path.join(dir, 'to-delete.txt'), 'utf8'), 'restore-me');
    assert.equal(fs.existsSync(path.join(dir, 'nested', 'sub', 'created.js')), false);
    assert.equal(fs.existsSync(path.join(dir, 'nested')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BranchDispatcher rollbackLastTurn cancels active/completed turn, restores workspace files and sharedContext, and enforces latest-user-message-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-rb-'));
  const wsDir = path.join(dir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  let db;
  try {
    const configMgr = new ConfigManager(path.join(dir, 'cfg'), {
      agentModels: {
        dsh: {
          baseUrl: 'http://127.0.0.1:9999',
          apiKey: 'k',
          model: 'deepseek-v4.1-flash',
          discoveredModels: ['deepseek-v4.1-flash']
        }
      }
    });
    db = new PlatformDatabase(path.join(dir, 'plat.sqlite'));
    db.seedDefaults({ nodeId: 'n-rb', nodeName: 'Rollback Node', wsUrl: 'wss://127.0.0.1:9443', relayUrl: '', certFingerprint: 'aa', tokenPreview: 'tok' });
    db.upsertPlugin({
      id: 'dsh',
      name: 'DSH',
      type: 'agent',
      version: '1.0.0',
      status: 'running',
      capabilities: ['session.read', 'task.exec', 'workspace.read', 'workspace.write', 'network.llm'],
      installPath: 'plugins/dsh-plugin',
      manifest: { id: 'dsh', name: 'DSH', shortName: 'DSH', version: '1.0.0' }
    });
    const wsSvc = new WorkspaceService(wsDir, { registerExitHandler: false, createIfMissing: true });
    const sharedContextStore = new SharedContextStore(db);
    const guard = new CapabilityGuard({ db, workspace: wsSvc, sharedContextStore, monitorService: null, configManager: configMgr, emitEvent: () => {} });

    let mode = 'turn1';
    const dshInstance = {
      async runTask({ signal }) {
        if (mode === 'turn1') {
          fs.writeFileSync(path.join(wsDir, 'base.html'), '<h1>base</h1>', 'utf8');
          return {
            content: '已完成基础页面',
            touchedFiles: [{ path: 'base.html', action: 'created' }],
            usage: { promptTokens: 10, completionTokens: 5 }
          };
        }
        if (mode === 'turn2') {
          fs.writeFileSync(path.join(wsDir, 'base.html'), '<h1>corrupted</h1>', 'utf8');
          fs.writeFileSync(path.join(wsDir, 'new-shop.html'), '<h1>shop</h1>', 'utf8');
          return {
            content: '已写入错误方向的购物网站文件',
            touchedFiles: [{ path: 'base.html', action: 'modified' }, { path: 'new-shop.html', action: 'created' }],
            usage: { promptTokens: 20, completionTokens: 8 }
          };
        }
        if (mode === 'turn3_hang') {
          return new Promise((_, reject) => {
            const failAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (signal?.aborted) return failAbort();
            signal?.addEventListener('abort', failAbort, { once: true });
          });
        }
        fs.writeFileSync(path.join(wsDir, 'base.html'), '<h1>kept-on-disk</h1>', 'utf8');
        return { content: 'ok', touchedFiles: [{ path: 'base.html', action: 'modified' }] };
      }
    };

    const dispatcher = new BranchDispatcher({
      db,
      sharedContextStore,
      workspace: wsSvc,
      permissionGuard: guard,
      configManager: configMgr,
      pluginRuntime: { getActiveInstance: (pid) => (pid === 'dsh' ? dshInstance : null), listPlugins: () => [], configManager: configMgr },
      emitEvent: () => {},
      nodeId: 'n-rb'
    });

    const sess = dispatcher.createSession({ title: 'Rollback Test', goal: 'Initial Goal', initialPluginId: 'dsh', workspacePath: wsDir });

    const r1 = await dispatcher.dispatchTask(sess.id, { prompt: '第一轮建立基础文件' });
    for (let i = 0; i < 40; i++) {
      if (db.getTask(r1.task.id)?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(fs.readFileSync(path.join(wsDir, 'base.html'), 'utf8'), '<h1>base</h1>');

    mode = 'turn2';
    const r2 = await dispatcher.dispatchTask(sess.id, {
      prompt: '仿淘宝购物网站需求，请加购物车与结算',
      preVerifiedAttachments: [{ id: 'att-1', sessionId: sess.id, name: 'spec.txt', kind: 'text', size: 12 }],
      preLoadedImages: []
    });
    for (let i = 0; i < 40; i++) {
      if (db.getTask(r2.task.id)?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    sharedContextStore.updateContext(sess.id, { goal: 'Wrong Goal' });
    assert.equal(fs.readFileSync(path.join(wsDir, 'new-shop.html'), 'utf8'), '<h1>shop</h1>');

    assert.throws(
      () => dispatcher.previewRollbackLastTurn(sess.id, r1.userMessage.id),
      /仅支持回退最近一条用户消息/
    );

    const preview = dispatcher.previewRollbackLastTurn(sess.id, r2.userMessage.id);
    assert.equal(preview.needsConfirm, true);
    assert.equal(preview.changedFileCount, 2);
    assert.equal(preview.promptText, '仿淘宝购物网站需求，请加购物车与结算');
    assert.equal(preview.attachments.length, 1);

    const rb2 = await dispatcher.rollbackLastTurn(sess.id, { messageId: r2.userMessage.id, restoreFiles: true });
    assert.equal(rb2.rolledBack, true);
    assert.equal(rb2.promptText, '仿淘宝购物网站需求，请加购物车与结算');
    assert.equal(rb2.attachments.length, 1);
    assert.equal(rb2.restoredFiles.length, 2);
    assert.equal(fs.existsSync(path.join(wsDir, 'new-shop.html')), false);
    assert.equal(fs.readFileSync(path.join(wsDir, 'base.html'), 'utf8'), '<h1>base</h1>');
    assert.equal(db.getSession(sess.id).goal, 'Initial Goal');
    assert.equal(db.listAllMessages(sess.id).some((m) => m.id === r2.userMessage.id), false);
    assert.equal(db.listAllMessages(sess.id).some((m) => m.id === r1.userMessage.id), true);

    mode = 'turn3_hang';
    const r3 = await dispatcher.dispatchTask(sess.id, { prompt: '执行中的错误指令' });
    await new Promise((r) => setTimeout(r, 30));
    const p3 = dispatcher.previewRollbackLastTurn(sess.id, r3.userMessage.id);
    assert.equal(p3.isRunning, true);
    assert.equal(p3.needsConfirm, false);
    const rb3 = await dispatcher.rollbackLastTurn(sess.id, { messageId: r3.userMessage.id, restoreFiles: true });
    assert.equal(rb3.promptText, '执行中的错误指令');
    assert.equal(db.listAllMessages(sess.id).some((m) => m.id === r3.userMessage.id), false);

    mode = 'turn4';
    const r4 = await dispatcher.dispatchTask(sess.id, { prompt: '保留文件的回退测试' });
    for (let i = 0; i < 40; i++) {
      if (db.getTask(r4.task.id)?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const rb4 = await dispatcher.rollbackLastTurn(sess.id, { messageId: r4.userMessage.id, restoreFiles: false });
    assert.equal(rb4.restoredFiles.length, 0);
    assert.equal(fs.readFileSync(path.join(wsDir, 'base.html'), 'utf8'), '<h1>kept-on-disk</h1>');
    assert.equal(db.listAllMessages(sess.id).some((m) => m.id === r4.userMessage.id), false);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('context-budget L1 folding, L2 hybrid LLM working memory checkpoint with fallback, and 272k watermarks', async () => {
  const wm272 = computeContextWatermarks({ maxInputTokens: 200000 });
  assert.equal(wm272.fold70, 140000);
  assert.equal(wm272.compact82, 164000);
  assert.equal(wm272.emergency92, 184000);

  const budget = { contextWindow: 6000, maxInputTokens: 2000 };
  const bigChunkA = 'A'.repeat(2200); // ~850 tokens
  const bigChunkB = 'B'.repeat(2200);
  const bigChunkC = 'C'.repeat(2200);
  const bigChunkD = 'D'.repeat(2200);
  const items = [
    { role: 'system', content: 'You are a helpful coding agent.' },
    { role: 'user', content: '请构建仿淘宝页面并校验。' },
    {
      role: 'assistant',
      content: '准备修改 shop.html',
      tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'write_file', arguments: '{"path":"src/shop.html"}' } }]
    },
    { role: 'tool', tool_call_id: 'tc-1', content: `写入 src/shop.html 成功\n${bigChunkA}` },
    {
      role: 'assistant',
      content: '准备修改 cart.js',
      tool_calls: [{ id: 'tc-2', type: 'function', function: { name: 'edit_file', arguments: '{"path":"src/cart.js"}' } }]
    },
    { role: 'tool', tool_call_id: 'tc-2', content: `修改 src/cart.js 完成\n${bigChunkB}` },
    {
      role: 'assistant',
      content: '准备读取样式',
      tool_calls: [{ id: 'tc-3', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/style.css"}' } }]
    },
    { role: 'tool', tool_call_id: 'tc-3', content: `读取完成\n${bigChunkC}` },
    {
      role: 'assistant',
      content: '最近工具输出应当保留',
      tool_calls: [{ id: 'tc-4', type: 'function', function: { name: 'run_command', arguments: '{"command":"npm test"}' } }]
    },
    { role: 'tool', tool_call_id: 'tc-4', content: `Tests passed\n${bigChunkD}` }
  ];

  // L1 only (local folding without dropping turns when under compact82)
  const l1Only = trimConversationToBudget('openai_chat', {
    systemPrompt: 'You are a helpful coding agent.',
    items: items.slice(0, 8),
    budget: { contextWindow: 12000, maxInputTokens: 3200 }
  });
  assert.equal(l1Only.compacted, true);
  assert.equal(l1Only.compactionLevel, 'L1');
  assert.equal(l1Only.droppedTurns, 0);

  // L2 hybrid LLM working memory injection + replacement without stacking
  let sumCalls = 0;
  const l2Llm = await compactConversationHybrid('openai_chat', {
    systemPrompt: 'You are a helpful coding agent.\n\n【工作记忆检查点（自动压缩保留）】\n旧锚点应被替换\n【/工作记忆检查点】',
    items,
    budget,
    summarizeImpl: async ({ transcript }) => {
      sumCalls += 1;
      assert.match(transcript, /shop\.html|cart\.js/);
      return '1. 目标: 构建仿淘宝页面\n2. 已改文件: src/shop.html, src/cart.js\n3. 结论: 核心页面已写完';
    }
  });
  assert.equal(sumCalls, 1);
  assert.equal(l2Llm.compacted, true);
  assert.equal(l2Llm.compactionLevel, 'L2');
  assert.equal(l2Llm.summarySource, 'llm');
  assert.match(l2Llm.systemPrompt, /src\/shop\.html, src\/cart\.js/);
  assert.equal(l2Llm.systemPrompt.includes('旧锚点应被替换'), false);
  assert.equal((l2Llm.systemPrompt.match(/【工作记忆检查点（自动压缩保留）】/g) || []).length, 1);
  // Latest 2 turns stay intact in mutatedItems
  assert.equal(l2Llm.mutatedItems.some((m) => m.tool_call_id === 'tc-4'), true);

  // L2 fallback when LLM summarizer throws
  const l2Fallback = await compactConversationHybrid('openai_chat', {
    systemPrompt: 'Base sys',
    items,
    budget,
    summarizeImpl: async () => {
      throw new Error('summarizer unavailable');
    }
  });
  assert.equal(l2Fallback.summarySource, 'local-fallback');
  assert.equal(l2Fallback.compactionLevel, 'L2');
  assert.match(l2Fallback.systemPrompt, /src\/shop\.html/);
  assert.match(l2Fallback.systemPrompt, /src\/cart\.js/);

  const rawExtracted = extractStructuredTurnSummary('openai_chat', [items.slice(2, 4)], { maxTokens: 800 });
  assert.match(rawExtracted, /src\/shop\.html/);
});

test('runAgentToolLoop learns 272k reported limit on overflow, retries progressively across protocols, and emits live contextUsage', async () => {
  let reqCount = 0;
  const progressEvents = [];
  const fetchMock = async (_url, init) => {
    reqCount += 1;
    const body = JSON.parse(init.body || '{}');
    if (reqCount === 1) {
      return new Response(
        JSON.stringify({
          error: { message: 'This model maximum context length is 272000 tokens, please reduce your prompt.' }
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (reqCount === 2) {
      assert.ok(Array.isArray(body.messages));
      return new Response(
        JSON.stringify({
          id: 'msg-overflow-recovered',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: '已适应 272K 上下文并完成分析。' }],
          usage: { input_tokens: 185000, output_tokens: 42 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected call #${reqCount}`);
  };

  const res = await runAgentToolLoop({
    baseUrl: 'https://api.example.com',
    apiKey: 'k-test',
    apiProtocol: 'anthropic',
    model: 'claude-custom',
    contextWindow: 1000000,
    maxOutputTokens: 8192,
    prompt: `请执行大型工作区任务\n${'X'.repeat(6000)}`,
    tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    executeTool: async () => 'ok',
    fetchImpl: fetchMock,
    onProgress: (pct, label, meta) => {
      progressEvents.push({ pct, label, meta });
    }
  });

  assert.equal(reqCount, 2);
  assert.match(res.content, /已适应 272K 上下文/);
  assert.equal(res.contextBudget.learnedContextWindow, 272000);
  assert.equal(res.contextBudget.contextWindow, 272000);
  assert.equal(res.contextBudget.compactedCount >= 1, true);
  assert.equal(res.contextBudget.lastLevel, 'L3');
  assert.equal(
    progressEvents.some((e) => e.meta?.contextUsage?.level === 'L3' && /272K/.test(e.meta.contextUsage.note || '')),
    true
  );
  assert.equal(
    progressEvents.some((e) => e.meta?.contextUsage?.usedTokens === 185000 && e.meta.contextUsage.contextWindow === 272000),
    true
  );
});

test('parseMasterShardPlan parses final slices JSON despite earlier js/html/css code fences and strips leaked ZCode thinking in worker shared plan', () => {
  const bt = '```';
  const filler = 'Let me design carefully.\n'.repeat(25);
  const rawZcodeMaster = [
    'Let me analyze this request carefully.',
    filler,
    '{"command":"ls -la"}',
    `${bt}text`,
    'taobao/',
    '└── index.html',
    bt,
    'Let me check JS contract:',
    `${bt}js`,
    'window.TB = {};',
    bt,
    'Now write the full plan.',
    '# 一、总体架构方案',
    '## 1.1 公共接口契约',
    `${bt}html`,
    '<div id="app"></div>',
    bt,
    `${bt}css`,
    '.tb-card { color: #111; }',
    bt,
    '## 1.2 冻结分片清单',
    `${bt}json`,
    JSON.stringify({
      slices: Array.from({ length: 8 }, (_, idx) => ({
        title: `分片 #${idx + 1} [dsh]：模块职责 ${idx + 1}`,
        files: [`js/mod${idx + 1}.js`, `css/mod${idx + 1}.css`],
        summary: `仅创建/修改 mod${idx + 1}`
      }))
    }, null, 2),
    bt
  ].join('\n');

  const slices = parseMasterShardPlan(rawZcodeMaster, { maxSlices: 8, workerPluginIds: ['dsh'] });
  assert.ok(Array.isArray(slices));
  assert.equal(slices.length, 8);
  assert.equal(slices[0].fromMasterPlan, true);
  assert.equal(slices[0].focus, '分片 #1 [dsh]：模块职责 1');
  assert.deepEqual(slices[0].files, ['js/mod1.js', 'css/mod1.css']);
  assert.deepEqual(slices[7].files, ['js/mod8.js', 'css/mod8.css']);

  const stripped = stripMasterThinkingPrefix(rawZcodeMaster);
  assert.equal(stripped.startsWith('# 一、总体架构方案'), true);
  assert.equal(stripped.includes('Let me analyze this request carefully.'), false);

  const workerPlan = buildCleanSharedPlanForWorkers(rawZcodeMaster, 14000, 2000);
  assert.equal(workerPlan.includes('## 1.1 公共接口契约'), true);
  assert.equal(workerPlan.includes('window.TB'), false);
  assert.equal(workerPlan.includes('"slices"'), false);
});

test('runAgentCli routes ZCode thinking_delta and thinking blocks to onReasoning and drops input_json_delta', async () => {
  const thinkingChunks = [];
  const deltaChunks = [];
  const toolsSeen = [];
  const mock = mockChild([
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'internal thought A ' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '最终规划正文。' } } },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'internal thought B' },
          { type: 'tool_use', name: 'Read', input: { path: 'README.md' } },
          { type: 'text', text: '' }
        ]
      }
    },
    { type: 'result', result: '最终规划正文。', usage: { input_tokens: 120, output_tokens: 30 } }
  ]);

  const res = await runAgentCli({
    pluginId: 'zcode',
    prompt: 'x',
    spawnImpl: mock.spawnImpl,
    onReasoning: (r) => thinkingChunks.push(r),
    onDelta: (d) => deltaChunks.push(d),
    onTool: (t) => toolsSeen.push(t)
  });

  assert.equal(res.content, '最终规划正文。');
  assert.equal(res.content.includes('internal thought'), false);
  assert.equal(res.content.includes('{"command":"ls"}'), false);
  assert.equal(thinkingChunks.join(''), 'internal thought A internal thought B');
  assert.equal(deltaChunks.join(''), '最终规划正文。');
  assert.equal(toolsSeen.some((t) => t.tool === 'Read'), true);
});

test('BranchDispatcher batch-resumes all interrupted concurrent subtasks in parallel with single consolidated review', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-resume-4x-'));
  const dbPath = path.join(tmpRoot, 'platform.db');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const db = new PlatformDatabase(dbPath);
  db.seedDefaults({ nodeId: 'node-batch-resume', nodeName: 'Batch Resume Test', wsUrl: 'wss://127.0.0.1:9443' });
  const ws = new WorkspaceService(wsDir, { registerExitHandler: false, createIfMissing: true });
  const sharedStore = new SharedContextStore(db);
  const guard = new CapabilityGuard({ db, workspace: ws, sharedContextStore: sharedStore, monitorService: null, configManager: { dataDir: tmpRoot }, emitEvent: () => {} });

  const regPlugin = (id, caps) => {
    db.upsertPlugin({
      id,
      name: id,
      version: '1.0.0',
      minHostVersion: '1.0.0',
      adapterType: 'cli',
      status: 'running',
      costTier: 'low',
      capabilities: caps,
      manifest: { id, name: id, version: '1.0.0', capabilities: caps },
      installPath: tmpRoot
    });
  };
  regPlugin('dsh', ['workspace.read', 'workspace.write', 'task.run']);
  regPlugin('zcode', ['workspace.read', 'workspace.write', 'review.run']);

  let dshCalls = 0;
  let inFlight = 0;
  let peakConcurrent = 0;
  let reviewCalls = 0;

  const instances = {
    dsh: {
      isAvailable: async () => true,
      runTask: async ({ prompt }) => {
        dshCalls += 1;
        inFlight += 1;
        if (inFlight > peakConcurrent) peakConcurrent = inFlight;
        await new Promise((r) => setTimeout(r, 60));
        inFlight -= 1;
        const m = prompt.match(/子任务 #(\d+)/);
        const rel = `shard-${m ? m[1] : dshCalls}.js`;
        ws.writeFile(rel, `export const shard = ${m ? m[1] : dshCalls};\n`, 'dsh');
        return {
          content: `已完成 ${rel}`,
          touchedFiles: [{ path: rel, action: 'created', pluginId: 'dsh' }],
          usage: { promptTokens: 10, completionTokens: 20, costUsd: 0 }
        };
      }
    },
    zcode: {
      isAvailable: async () => true,
      runTask: async () => {
        reviewCalls += 1;
        return {
          content: '协同集成核验完成，功能完整。\n\n验收结论：通过',
          touchedFiles: [],
          usage: { promptTokens: 12, completionTokens: 10, costUsd: 0 }
        };
      }
    }
  };

  const dispatcher = new BranchDispatcher({
    db,
    workspace: ws,
    sharedContextStore: sharedStore,
    pluginRuntime: { getActiveInstance: (pid) => instances[pid] || null },
    monitorService: null,
    configManager: { getTaskConcurrency: () => 4, getAgentModelConfig: () => null, dataDir: tmpRoot },
    permissionGuard: guard,
    emitEvent: () => {},
    nodeId: 'node-batch-resume'
  });

  try {
    const main = dispatcher.createSession({
      title: '4路并发中断测试 · 协同会话',
      goal: '测试主会话输入继续时并行恢复全部被打断的子任务',
      initialPluginId: 'zcode',
      workspacePath: wsDir
    });
    db.insertMessage({
      id: 'msg-orig-user',
      seq: dispatcher.nextSeq(),
      sessionId: main.id,
      pluginId: 'zcode',
      role: 'user',
      content: '请创建一个四模块项目'
    });

    const baseTs = Date.now() - 5000;
    const subIds = [];
    for (let i = 0; i < 4; i += 1) {
      const sid = `sess-sub-${i + 1}`;
      subIds.push(sid);
      db.createSession({
        id: sid,
        nodeId: 'node-batch-resume',
        title: `子任务 #${i + 1} · 模块 ${i + 1}`,
        goal: `负责子任务 #${i + 1}`,
        activePluginId: 'dsh',
        workspacePath: wsDir,
        sharedContext: {
          goal: `负责子任务 #${i + 1}`,
          sessionHierarchy: {
            role: 'subtask',
            parentSessionId: main.id,
            rootSessionId: main.id,
            taskId: 'task-orig-batch',
            sliceIndex: i,
            sliceTotal: 4,
            isConcurrent: true,
            executionStatus: 'cancelled',
            reviewStatus: 'cancelled',
            createdAt: baseTs + i * 10
          }
        }
      });
    }

    const res = await dispatcher.dispatchTask(main.id, {
      prompt: '继续',
      orchestration: { enabled: true, concurrency: 4, reviewerPluginId: 'zcode' }
    });

    assert.equal(res.resumedFromInterrupted, true);
    assert.equal(res.role, 'batch_subtasks');
    assert.equal(res.resumedSessions.length, 4);

    for (let i = 0; i < 150; i += 1) {
      const t = db.getTask(res.task.id);
      if (t && ['completed', 'failed', 'cancelled'].includes(t.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalTask = db.getTask(res.task.id);
    assert.equal(finalTask?.status, 'completed', finalTask?.errorMessage || 'expected batch task completed');
    assert.equal(dshCalls, 4);
    assert.equal(peakConcurrent >= 2, true, `expected peakConcurrent >= 2, got ${peakConcurrent}`);
    assert.equal(reviewCalls, 1);

    for (const sid of subIds) {
      const s = db.getSession(sid);
      assert.equal(s?.sessionHierarchy?.executionStatus, 'completed');
      assert.equal(s?.sessionHierarchy?.reviewStatus, 'passed');
    }

    const preview = dispatcher.previewRollbackLastTurn(main.id);
    assert.equal(preview.spawnedChildCount <= 1, true, `expected spawnedChildCount <= 1, got ${preview.spawnedChildCount}`);
  } finally {
    try { db.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('terminal-shell normalizes aliases, builds Windows spawn specs for PowerShell/CMD/Git Bash/WSL, persists in ConfigManager, and runs UTF-8 command', async () => {
  assert.deepEqual(VALID_TERMINAL_SHELLS, ['powershell', 'cmd', 'git_bash', 'wsl']);
  assert.equal(normalizeTerminalShell('pwsh'), 'powershell');
  assert.equal(normalizeTerminalShell('Command Prompt'), 'cmd');
  assert.equal(normalizeTerminalShell('git-bash'), 'git_bash');
  assert.equal(normalizeTerminalShell('wsl2'), 'wsl');
  assert.equal(normalizeTerminalShell('unknown', 'cmd'), 'cmd');
  assert.equal(toWslPath('D:\\Projects\\示例\\app'), '/mnt/d/Projects/示例/app');

  const fakeBins = new Set([
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Windows\\System32\\wsl.exe'
  ]);
  const mockFs = { existsSync: (p) => fakeBins.has(p) };
  const mockEnv = { SystemRoot: 'C:\\Windows', COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PATH: '' };

  const detected = detectAvailableTerminalShells({ env: mockEnv, fsImpl: mockFs, platform: 'win32' });
  assert.equal(detected.length, 4);
  assert.equal(detected.every((s) => s.available === true), true);

  const psSpec = buildShellSpawnSpec('powershell', 'echo hi', { cwd: 'H:\\proj', env: mockEnv, fsImpl: mockFs, platform: 'win32' });
  assert.equal(psSpec.resolvedShellId, 'powershell');
  assert.match(psSpec.args.join(' '), /UTF8Encoding/);

  const cmdSpec = buildShellSpawnSpec('cmd', 'echo hi', { cwd: 'H:\\proj', env: mockEnv, fsImpl: mockFs, platform: 'win32' });
  assert.equal(cmdSpec.resolvedShellId, 'cmd');
  assert.match(cmdSpec.args.join(' '), /chcp 65001/);

  const gitSpec = buildShellSpawnSpec('git_bash', 'echo hi', { cwd: 'H:\\proj', env: mockEnv, fsImpl: mockFs, platform: 'win32' });
  assert.equal(gitSpec.resolvedShellId, 'git_bash');
  assert.equal(gitSpec.envPatch.CHERE_INVOKING, '1');
  assert.deepEqual(gitSpec.args, ['-lc', 'echo hi']);

  const wslSpec = buildShellSpawnSpec('wsl', 'echo hi', { cwd: 'H:\\proj', env: mockEnv, fsImpl: mockFs, platform: 'win32' });
  assert.equal(wslSpec.resolvedShellId, 'wsl');
  assert.deepEqual(wslSpec.args, ['--cd', 'H:\\proj', '--', 'bash', '-lc', 'echo hi']);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'term-shell-test-'));
  const cfgDir = path.join(tmpRoot, 'cfg');
  const wsDir = path.join(tmpRoot, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    const cfg1 = new ConfigManager(cfgDir);
    assert.equal(cfg1.getTerminalShell(), 'powershell');
    assert.equal(cfg1.setTerminalShell('git_bash'), 'git_bash');
    const cfg2 = new ConfigManager(cfgDir);
    assert.equal(cfg2.getTerminalShell(), 'git_bash');

    const ws = new WorkspaceService(wsDir, {
      registerExitHandler: false,
      createIfMissing: true,
      getTerminalShell: () => cfg2.getTerminalShell()
    });
    const res = await ws.runSafeCommand('echo 终端测试OK', { terminalShell: 'cmd' });
    assert.equal(res.ok, true);
    assert.equal(res.shell, 'cmd');
    assert.match(res.stdout, /终端测试OK/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('modelProvider cards support many-to-many CLI binding, per-source credential resolution, and fallback on delete', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-provider-cards-'));
  try {
    const mgr = new ConfigManager(tmpDir);

    // 1. Create Card 1 bound to codex, dsh, antigravity
    const res1 = mgr.upsertModelProvider({
      name: 'DeepSeek 专属',
      apiProtocol: 'openai_chat',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-ds-card1-secret',
      discoveredModels: ['deepseek-chat', 'deepseek-reasoner'],
      targetClis: ['codex', 'dsh', 'antigravity']
    });
    const card1 = res1.provider;
    assert.ok(card1.id.startsWith('mp_'));
    assert.equal(card1.hasApiKey, true);
    assert.deepEqual(card1.targetClis, ['codex', 'dsh', 'antigravity']);

    for (const pid of ['codex', 'dsh', 'antigravity']) {
      const cfg = mgr.getAgentModelConfig(pid);
      assert.equal(cfg.baseUrl, 'https://api.deepseek.com');
      assert.equal(cfg.apiKey, 'sk-ds-card1-secret');
      assert.equal(cfg.apiProtocol, 'openai_chat');
      assert.equal(cfg.activeProviderId, card1.id);
      assert.equal(cfg.model, 'deepseek-chat');
      assert.deepEqual(cfg.availableModels, ['deepseek-chat', 'deepseek-reasoner']);
    }
    assert.equal(mgr.getAgentModelConfig('antigravity').authMode, 'third_party_api');
    assert.equal(mgr.getAgentModelConfig('zcode').availableModels.length, 0);

    // 2. Bind Card 2 with overlapping model name `deepseek-chat` to dsh only
    const res2 = mgr.upsertModelProvider({
      name: '中转站 Anthropic',
      apiProtocol: 'anthropic',
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-relay-card2-secret',
      discoveredModels: ['deepseek-chat', 'claude-sonnet-4'],
      targetClis: ['dsh']
    });
    const card2 = res2.provider;

    const dshBeforeSwitch = mgr.getAgentModelConfig('dsh');
    assert.equal(dshBeforeSwitch.modelSources.length, 2);
    assert.deepEqual(
      dshBeforeSwitch.modelSources.map((s) => s.providerId),
      [card1.id, card2.id]
    );
    assert.equal(dshBeforeSwitch.activeProviderId, card1.id);

    // Switch dsh specifically to Card 2's deepseek-chat
    mgr.updateAgentModelConfig('dsh', { model: 'deepseek-chat', providerId: card2.id });
    const dshSwitched = mgr.getAgentModelConfig('dsh');
    assert.equal(dshSwitched.activeProviderId, card2.id);
    assert.equal(dshSwitched.activeProviderName, '中转站 Anthropic');
    assert.equal(dshSwitched.baseUrl, 'https://relay.example.com');
    assert.equal(dshSwitched.apiKey, 'sk-relay-card2-secret');
    assert.equal(dshSwitched.apiProtocol, 'anthropic');

    // Verify codex stays on Card 1 untouched
    assert.equal(mgr.getAgentModelConfig('codex').activeProviderId, card1.id);
    assert.equal(mgr.getAgentModelConfig('codex').apiKey, 'sk-ds-card1-secret');

    // Editing Card 2 without supplying apiKey preserves original secret
    const upd2 = mgr.upsertModelProvider({
      id: card2.id,
      name: '中转站 Pro',
      baseUrl: 'https://relay.example.com',
      apiProtocol: 'anthropic',
      discoveredModels: ['deepseek-chat', 'claude-sonnet-4'],
      targetClis: ['dsh']
    });
    assert.equal(upd2.provider.name, '中转站 Pro');
    assert.equal(mgr.getAgentModelConfig('dsh').apiKey, 'sk-relay-card2-secret');

    // Reload from disk and verify persistence
    const mgrReloaded = new ConfigManager(tmpDir);
    assert.equal(mgrReloaded.getAgentModelConfig('dsh').activeProviderId, card2.id);
    assert.equal(mgrReloaded.getAgentModelConfig('dsh').apiKey, 'sk-relay-card2-secret');

    // 3. Delete Card 2 and verify graceful fallback to Card 1
    mgrReloaded.deleteModelProvider(card2.id);
    const dshFallback = mgrReloaded.getAgentModelConfig('dsh');
    assert.equal(dshFallback.activeProviderId, card1.id);
    assert.equal(dshFallback.baseUrl, 'https://api.deepseek.com');
    assert.equal(dshFallback.apiKey, 'sk-ds-card1-secret');
    assert.equal(dshFallback.model, 'deepseek-chat');

    // 4. Custom lowercase Provider ID, providerType='preset', and duplicate-ID rejection on create
    const customRes = mgrReloaded.upsertModelProvider({
      id: 'acme-gateway',
      mode: 'create',
      providerType: 'preset',
      name: 'Acme Gateway',
      apiProtocol: 'openai_responses',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'sk-acme',
      discoveredModels: ['gpt-5.2'],
      targetClis: ['zcode']
    });
    assert.equal(customRes.provider.id, 'acme-gateway');
    assert.equal(customRes.provider.providerType, 'preset');
    assert.equal(mgrReloaded.getAgentModelConfig('zcode').activeProviderId, 'acme-gateway');

    assert.throws(
      () =>
        mgrReloaded.upsertModelProvider({
          id: 'acme-gateway',
          mode: 'create',
          name: 'Dup',
          baseUrl: 'https://dup.example/v1'
        }),
      /已存在/
    );
    assert.throws(
      () =>
        mgrReloaded.upsertModelProvider({
          id: '1BadId!',
          mode: 'create',
          name: 'Invalid',
          baseUrl: 'https://inv.example/v1'
        }),
      /小写字母/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ConfigManager migrates legacy per-CLI agentModels once, deduplicates identical endpoints, and preserves specs and cliPath', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-agent-migration-'));
  try {
    const legacyConfig = {
      agentModels: {
        codex: {
          authMode: 'third_party_api',
          model: 'gpt-6.1-sol',
          apiProtocol: 'openai_responses',
          baseUrl: 'https://shared-relay.example.com/',
          apiKey: 'sk-shared-key',
          cliPath: 'C:\\tools\\codex.cmd',
          cliArgs: '--full-auto',
          discoveredModels: ['gpt-6.1-sol', 'gpt-6.1-mini'],
          modelSpecs: {
            'gpt-6.1-sol': {
              contextWindow: 200000,
              maxOutputTokens: 16384,
              inputTypes: ['text', 'image'],
              supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh']
            }
          }
        },
        dsh: {
          authMode: 'third_party_api',
          model: 'deepseek-v4.1-flash',
          apiProtocol: 'openai_responses',
          baseUrl: 'https://shared-relay.example.com',
          apiKey: 'sk-shared-key',
          discoveredModels: ['deepseek-v4.1-flash'],
          modelSpecs: {
            'deepseek-v4.1-flash': {
              contextWindow: 128000,
              maxOutputTokens: 8192,
              inputTypes: ['text'],
              supportedReasoningEfforts: ['off', 'medium', 'high']
            }
          }
        },
        zcode: {
          authMode: 'third_party_api',
          model: 'glm-5.3',
          apiProtocol: 'anthropic',
          baseUrl: 'https://open.bigmodel.cn/api/anthropic',
          apiKey: 'sk-zhipu-key',
          cliPath: 'claude',
          discoveredModels: ['glm-5.3'],
          modelSpecs: {
            'glm-5.3': {
              contextWindow: 1000000,
              maxOutputTokens: 32768,
              inputTypes: ['text', 'file'],
              supportedReasoningEfforts: ['off', 'high', 'ultra']
            }
          }
        }
      }
    };
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(legacyConfig, null, 2), 'utf8');

    const mgr = new ConfigManager(tmpDir);
    const providers = mgr.getSanitizedModelProviders();
    // codex + dsh share (normBase, apiKey, apiProtocol) -> merged into 1 card; zcode stays distinct -> 2 cards total
    assert.equal(providers.length, 2);
    assert.equal(mgr.get().modelProvidersMigrated, true);

    const sharedCard = providers.find((p) => p.targetClis.includes('codex') && p.targetClis.includes('dsh'));
    assert.ok(sharedCard);
    assert.deepEqual(sharedCard.discoveredModels, ['gpt-6.1-sol', 'gpt-6.1-mini', 'deepseek-v4.1-flash']);
    assert.equal(sharedCard.modelSpecs['gpt-6.1-sol']?.contextWindow, 200000);
    assert.equal(sharedCard.modelSpecs['deepseek-v4.1-flash']?.contextWindow, 128000);
    assert.deepEqual(sharedCard.modelSpecs['deepseek-v4.1-flash']?.supportedReasoningEfforts, ['off', 'medium', 'high']);

    const codexCfg = mgr.getAgentModelConfig('codex');
    assert.equal(codexCfg.activeProviderId, sharedCard.id);
    assert.equal(codexCfg.model, 'gpt-6.1-sol');
    assert.equal(codexCfg.apiKey, 'sk-shared-key');
    assert.equal(codexCfg.cliPath, 'C:\\tools\\codex.cmd');
    assert.equal(codexCfg.cliArgs, '--full-auto');
    assert.equal(codexCfg.ownBaseUrl, '');
    assert.equal(codexCfg.modelSpecs['gpt-6.1-sol']?.contextWindow, 200000);

    const zcodeCfg = mgr.getAgentModelConfig('zcode');
    assert.equal(zcodeCfg.model, 'glm-5.3');
    assert.equal(zcodeCfg.apiProtocol, 'anthropic');
    assert.equal(zcodeCfg.cliPath, 'claude');
    assert.equal(zcodeCfg.modelSpecs['glm-5.3']?.contextWindow, 1000000);

    // Updating cliPath on codex preserves activeProviderId and model
    mgr.updateAgentModelConfig('codex', { cliPath: 'D:\\bin\\codex.exe', cliArgs: '--quiet' });
    const codexAfterCliEdit = mgr.getAgentModelConfig('codex');
    assert.equal(codexAfterCliEdit.cliPath, 'D:\\bin\\codex.exe');
    assert.equal(codexAfterCliEdit.activeProviderId, sharedCard.id);
    assert.equal(codexAfterCliEdit.model, 'gpt-6.1-sol');

    // Deleting all cards must NOT re-trigger migration on reload
    for (const p of providers) {
      mgr.deleteModelProvider(p.id);
    }
    const mgrReloaded = new ConfigManager(tmpDir);
    assert.equal(mgrReloaded.getSanitizedModelProviders().length, 0);
    assert.equal(mgrReloaded.get().modelProvidersMigrated, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BranchDispatcher queues subsequent dispatches in the same session, supports cancelling queued task, and auto-dequeues after active finishes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-dispatch-'));
  const dbPath = path.join(tmpRoot, 'platform.db');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const db = new PlatformDatabase(dbPath);
  db.seedDefaults({ nodeId: 'node-queue', nodeName: 'Queue Test', wsUrl: 'wss://127.0.0.1:9443' });
  const ws = new WorkspaceService(wsDir, { registerExitHandler: false, createIfMissing: true });
  const sharedStore = new SharedContextStore(db);
  const guard = new CapabilityGuard({ db, workspace: ws, sharedContextStore: sharedStore, monitorService: null, configManager: { dataDir: tmpRoot }, emitEvent: () => {} });

  db.upsertPlugin({
    id: 'dsh',
    name: 'DSH',
    version: '1.0.0',
    minHostVersion: '1.0.0',
    adapterType: 'cli',
    status: 'running',
    costTier: 'low',
    capabilities: ['workspace.read', 'workspace.write', 'task.run'],
    manifest: { id: 'dsh', name: 'DSH', version: '1.0.0', capabilities: ['workspace.read', 'workspace.write', 'task.run'] },
    installPath: tmpRoot
  });

  let releaseFirst = null;
  const firstEntered = new Promise((resolve) => {
    var _markEntered = resolve;
    globalThis.__markQueueTestFirstEntered = _markEntered;
  });
  let secondCompleted = null;
  const secondDone = new Promise((resolve) => {
    secondCompleted = resolve;
  });

  const emitted = [];
  const executedPrompts = [];
  const dshInstance = {
    isAvailable: async () => true,
    runTask: async ({ rawPrompt }) => {
      executedPrompts.push(rawPrompt);
      if (rawPrompt.includes('第一个任务')) {
        globalThis.__markQueueTestFirstEntered?.();
        await new Promise((r) => {
          releaseFirst = r;
        });
        return { content: '第一个任务已完成', touchedFiles: [], usage: { promptTokens: 5, completionTokens: 5, costUsd: 0 } };
      }
      const res = { content: `已执行：${rawPrompt}`, touchedFiles: [], usage: { promptTokens: 5, completionTokens: 5, costUsd: 0 } };
      return res;
    }
  };

  const dispatcher = new BranchDispatcher({
    db,
    workspace: ws,
    sharedContextStore: sharedStore,
    pluginRuntime: { getActiveInstance: (pid) => (pid === 'dsh' ? dshInstance : null) },
    monitorService: null,
    configManager: { getTaskConcurrency: () => 4, getAgentModelConfig: () => null, dataDir: tmpRoot },
    permissionGuard: guard,
    emitEvent: (eventName, payload) => {
      emitted.push({ eventName, payload });
      if (eventName === EVENTS.TASK_COMPLETED && payload?.task?.prompt?.includes('第二个任务')) {
        secondCompleted?.();
      }
    },
    nodeId: 'node-queue'
  });

  try {
    const sess = dispatcher.createSession({
      title: '排队测试会话',
      goal: '验证模型思考期间连续发送任务能正确排队执行',
      initialPluginId: 'dsh',
      workspacePath: wsDir
    });

    // 1. Dispatch Task 1 and wait until it is actively running inside runTask
    const res1 = await dispatcher.dispatchTask(sess.id, {
      pluginId: 'dsh',
      prompt: '第一个任务：画一个自行车动画'
    });
    assert.equal(res1.queued, false);
    await firstEntered;

    // 2. While Task 1 is running/thinking, dispatch Task 2 and Task 3
    const res2 = await dispatcher.dispatchTask(sess.id, {
      pluginId: 'dsh',
      prompt: '第二个任务：优化样式'
    });
    const res3 = await dispatcher.dispatchTask(sess.id, {
      pluginId: 'dsh',
      prompt: '第三个任务：待取消'
    });

    assert.equal(res2.queued, true);
    assert.equal(res2.task.status, 'queued');
    assert.equal(res3.queued, true);
    assert.equal(res3.task.status, 'queued');
    assert.equal(executedPrompts.length, 1);

    const started2 = emitted.find((e) => e.eventName === EVENTS.TASK_STARTED && e.payload?.task?.id === res2.task.id);
    assert.equal(started2?.payload?.queued, true);
    assert.equal(started2?.payload?.queuePosition, 1);

    // 3. Cancel queued Task 3 while Task 1 keeps running
    const cancelRes3 = await dispatcher.cancelTask(res3.task.id);
    assert.equal(cancelRes3.cancelled, true);
    const cancelledEvt3 = emitted.find((e) => e.eventName === EVENTS.TASK_CANCELLED && e.payload?.task?.id === res3.task.id);
    assert.ok(cancelledEvt3);
    assert.equal(db.getTask(res1.task.id).status, 'running');

    // 4. Finish Task 1 and confirm Task 2 automatically dequeues and completes
    releaseFirst();
    await secondDone;

    assert.equal(executedPrompts.length, 2);
    assert.match(executedPrompts[1], /第二个任务/);

    const dequeuedStart2 = emitted.find(
      (e) =>
        e.eventName === EVENTS.TASK_STARTED &&
        e.payload?.task?.id === res2.task.id &&
        e.payload?.queued === false &&
        e.payload?.dequeued === true
    );
    assert.ok(dequeuedStart2);
    assert.equal(db.getTask(res1.task.id).status, 'completed');
    assert.equal(db.getTask(res2.task.id).status, 'completed');
    assert.equal(db.getTask(res3.task.id).status, 'cancelled');
  } finally {
    delete globalThis.__markQueueTestFirstEntered;
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
