import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { postJson, buildProtocolEndpoint } from '../pc-ide/src/core/llm-client.js';
import { appendJson, ROOT } from './platform-driver.mjs';

export function extractUsageRecord(text) {
  const records=[];
  try{records.push(JSON.parse(text));}catch{for(const line of text.split('\n')){if(line.startsWith('data:'))try{records.push(JSON.parse(line.slice(5).trim()));}catch{}}}
  let usage=null;let returnedModel;let completed=false;
  for(const record of records){
    const value=record.usage||record.response?.usage||record.message?.usage;
    if(value)usage={...(usage||{}),...value};
    returnedModel=record.model||record.response?.model||record.message?.model||returnedModel;
    if(record.choices?.some(x=>x.finish_reason)||['response.completed','message_stop'].includes(record.type))completed=true;
  }
  if(!usage)return {returnedModel,responseCompleted:completed};
  return {returnedModel,responseCompleted:completed,rawUsage:usage,inputTokens:usage.input_tokens??usage.prompt_tokens??null,outputTokens:usage.output_tokens??usage.completion_tokens??null,cachedInputTokens:usage.input_tokens_details?.cached_tokens??usage.prompt_tokens_details?.cached_tokens??null,reasoningTokens:usage.output_tokens_details?.reasoning_tokens??usage.completion_tokens_details?.reasoning_tokens??null,usageSource:'provider_response'};
}

// Only this process holds the original provider credentials. Isolated CLI
// configs receive a loopback URL and dummy key; no provider key is persisted.
export async function startUsageProxy(runDir,{providerConfigs}={}) {
  const source=providerConfigs?{agentModels:providerConfigs}:JSON.parse(fs.readFileSync(path.join(ROOT,'pc-ide/data/config.json'),'utf8'));
  const configs=Object.fromEntries(['codex','dsh','zcode'].map(id=>[id,source.agentModels[id]]));
  let sequence=0;const ledger=[];let context={};const active=new Set();const proxyId=crypto.randomUUID().slice(0,8);
  const server=http.createServer(async(req,res)=>{
    const requestId=proxyId+'-req-'+(++sequence);const start=Date.now();const id=req.url.split('/')[1];
    const cfg=configs[id];
    if(!cfg){res.writeHead(404);res.end();return;}
    if(req.method==='GET'&&/\/models(?:\?|$)/.test(req.url)){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'list',data:[{id:cfg.model,object:'model'}]}));return;}
    if(req.method!=='POST'){res.writeHead(405);res.end();return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    let body;try{body=JSON.parse(raw);}catch{res.writeHead(400);res.end();return;}
    const suffix=req.url.slice(id.length+1);
    const proto=suffix.includes('responses')?'responses':suffix.includes('messages')?'messages':'chat/completions';
    const usageRequestedByClient=body.stream_options?.include_usage===true;
    if(proto==='chat/completions'&&body.stream)body.stream_options={...body.stream_options,include_usage:true};
    const upstream=buildProtocolEndpoint(cfg.baseUrl,'/v1/'+proto,'/'+proto);
    const entry={...context,requestId,pluginId:id,stage:{codex:'planning',dsh:'implementation',zcode:'review'}[id],startedAt:start,configuredModel:cfg.model,requestedModel:body.model,path:proto,requestSha256:crypto.createHash('sha256').update(raw).digest('hex'),requestBytes:Buffer.byteLength(raw),stream:body.stream===true,usageRequestedByClient,usageRequestedByCollector:proto==='chat/completions'&&body.stream===true,usageSource:'unknown',costSource:'unknown',costUsd:null};
    appendJson(path.join(runDir,'request-starts.jsonl'),entry);console.log(JSON.stringify({event:'request_started',requestId,pluginId:id,stage:entry.stage,model:body.model}));
    const abort=new AbortController();
    active.add(abort);
    const timeout=setTimeout(()=>abort.abort(),900000);
    let responseText='';
    let drainTimer;
    res.on('close',()=>{if(!res.writableEnded){if(extractUsageRecord(responseText).responseCompleted)drainTimer=setTimeout(()=>abort.abort(),1500);else abort.abort();}});
    try {
      const upstreamResponse=await postJson(upstream,{headers:{'content-type':'application/json',Authorization:'Bearer '+cfg.apiKey,...(proto==='messages'?{'x-api-key':cfg.apiKey,'anthropic-version':'2023-06-01'}:{})},body,signal:abort.signal});
      entry.httpStatus=upstreamResponse.status;
      res.writeHead(upstreamResponse.status,{'content-type':upstreamResponse.headers.get('content-type')||'application/json'});
      if(upstreamResponse.body?.getReader){const reader=upstreamResponse.body.getReader();const decoder=new TextDecoder();while(true){const {done,value}=await reader.read();if(done)break;responseText+=decoder.decode(value,{stream:true});res.write(Buffer.from(value));}responseText+=decoder.decode();}
      else responseText=await upstreamResponse.text();
      if(!upstreamResponse.body?.getReader)res.write(responseText);
      res.end();
      entry.ok=upstreamResponse.ok;
      // Preserve raw usage events without copying response bodies or headers.
      if(!entry.ok)entry.errorBody=responseText.replaceAll(cfg.apiKey,'[redacted]').slice(0,1000);
    }catch(error){entry.ok=false;entry.error=String(error.message).replaceAll(cfg.apiKey,'[redacted]');if(!res.headersSent)res.writeHead(502);if(!res.writableEnded)res.end(JSON.stringify({error:'Upstream request failed'}));}
    finally{clearTimeout(timeout);clearTimeout(drainTimer);Object.assign(entry,extractUsageRecord(responseText));active.delete(abort);entry.finishedAt=Date.now();entry.latencyMs=entry.finishedAt-start;ledger.push(entry);appendJson(path.join(runDir,'request-ledger.jsonl'),entry);console.log(JSON.stringify({event:'request_finished',requestId,pluginId:id,ok:entry.ok,status:entry.httpStatus,inputTokens:entry.inputTokens??null,outputTokens:entry.outputTokens??null,latencyMs:entry.latencyMs}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const cliPaths={codex:path.join(ROOT,'pc-ide/data/cli-tools/codex/node_modules/@openai/codex/bin/codex.js'),dsh:path.join(ROOT,'pc-ide/data/cli-tools/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'),zcode:path.join(ROOT,'pc-ide/data/cli-tools/zcode/node_modules/zcode-app-cli/bin/zcode.js')};
  const agentModels=Object.fromEntries(Object.entries(configs).map(([id,cfg])=>[id,{...cfg,baseUrl:base+'/'+id,apiKey:'benchmark-loopback-key',cliPath:cliPaths[id],discoveredModels:[...new Set([...(cfg.discoveredModels||[]),cfg.model])]}]));
  const configuration=Object.fromEntries(Object.entries(configs).map(([id,cfg])=>[id,{model:cfg.model,apiProtocol:cfg.apiProtocol,reasoningEffort:cfg.reasoningEffort,channelHost:new URL(cfg.baseUrl).hostname,priceSource:'unknown'}]));
  return {ledger,agentModels,configuration,setContext(value){context={...value};},async close(){for(const abort of active)abort.abort();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
