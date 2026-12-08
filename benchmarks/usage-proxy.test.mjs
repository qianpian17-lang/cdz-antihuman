import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUsageRecord,startUsageProxy } from './usage-proxy.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { recoverDshUsage } from './native-usage.mjs';

const event=value=>'data: '+JSON.stringify(value)+'\n\n';
test('usage present before an interrupted final frame remains measurable',()=>{
  const text=event({model:'actual',choices:[{finish_reason:'tool_calls'}],usage:{prompt_tokens:71,completion_tokens:9,prompt_tokens_details:{cached_tokens:50}}})+'data: {interrupted';
  const result=extractUsageRecord(text);
  assert.equal(result.inputTokens,71);assert.equal(result.outputTokens,9);assert.equal(result.cachedInputTokens,50);assert.equal(result.returnedModel,'actual');assert.equal(result.responseCompleted,true);
});
test('Anthropic streaming usage merges input and output counters',()=>{
  const text=event({type:'message_start',message:{model:'actual',usage:{input_tokens:30,output_tokens:0}}})+event({type:'message_delta',usage:{output_tokens:8}})+event({type:'message_stop'});
  const result=extractUsageRecord(text);assert.equal(result.inputTokens,30);assert.equal(result.outputTokens,8);assert.equal(result.responseCompleted,true);
});
test('cumulative Responses usage is taken once from the final response',()=>{
  const text=event({type:'response.in_progress',response:{usage:{input_tokens:20,output_tokens:2}}})+event({type:'response.completed',response:{model:'returned',usage:{input_tokens:20,output_tokens:7,output_tokens_details:{reasoning_tokens:4}}}});
  const result=extractUsageRecord(text);assert.equal(result.inputTokens,20);assert.equal(result.outputTokens,7);assert.equal(result.reasoningTokens,4);
});
test('missing usage is never inferred from response text',()=>{
  const result=extractUsageRecord(event({choices:[{finish_reason:'stop',delta:{content:'done'}}]}));assert.equal(result.inputTokens,undefined);assert.equal(result.usageSource,undefined);assert.equal(result.responseCompleted,true);
});
test('native DSH recovery includes cached billing tokens, deduplicates replay, and isolates projects by time',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-usage-'));
  const home=path.join(dir,'platform-data/cli-tools/agent-profiles/dsh/test');fs.mkdirSync(home,{recursive:true});
  const event=(id,time,usage)=>JSON.stringify({type:'assistant/message',time,data:{message:{id},usage}});
  const usage={inputTokens:10,cacheReadTokens:80000,cacheWriteTokens:5,outputTokens:12,reasoningTokens:7};
  try{
    const text=[event('previous-project',99,usage),event('one',101,usage),event('one',102,usage),event('next-project',201,usage)].join('\n');
    fs.writeFileSync(path.join(home,'session.v4.jsonl.zstd'),zlib.zstdCompressSync(Buffer.from(text)));
    const recovered=recoverDshUsage(dir,{startedAt:100,finishedAt:200});
    assert.equal(recovered.calls.length,1);assert.equal(recovered.inputTokens,80015);assert.equal(recovered.cachedInputTokens,80000);assert.equal(recovered.outputTokens,12);
    fs.writeFileSync(path.join(home,'broken-session.v4.jsonl.zstd'),'incomplete archive');
    const partial=recoverDshUsage(dir,{startedAt:100,finishedAt:200});assert.equal(partial.inputTokens,80015);assert.ok(partial.files.some(x=>x.partial===true));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('collector requests streaming usage and drains it after client completes a tool call',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'usage-proxy-'));let proxy;let requested;
  const upstream=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;requested=JSON.parse(raw);res.writeHead(200,{'content-type':'text/event-stream'});res.write(event({choices:[{finish_reason:'tool_calls'}]}));setTimeout(()=>res.end(event({choices:[],usage:{prompt_tokens:12,completion_tokens:4}})+'data: [DONE]\n\n'),100);});
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const configs=Object.fromEntries(['codex','dsh','zcode'].map(id=>[id,{baseUrl:'http://127.0.0.1:'+upstream.address().port,apiKey:'local-only',model:'fixture'}]));
  try{
    proxy=await startUsageProxy(dir,{providerConfigs:configs});const response=await fetch(proxy.agentModels.dsh.baseUrl+'/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'fixture',stream:true,messages:[]})});
    const reader=response.body.getReader();await reader.read();await reader.cancel();
    for(let i=0;i<50&&!proxy.ledger.length;i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(requested.stream_options.include_usage,true);assert.equal(proxy.ledger.length,1);assert.equal(proxy.ledger[0].inputTokens,12);assert.equal(proxy.ledger[0].outputTokens,4);assert.equal(proxy.ledger[0].costUsd,null);
  }finally{await proxy?.close();upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));fs.rmSync(dir,{recursive:true,force:true});}
});
