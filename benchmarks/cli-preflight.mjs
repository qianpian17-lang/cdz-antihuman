import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { runAgentCli } from '../pc-ide/src/core/agent-cli-runner.js';
import { runCodexCli } from '../pc-ide/src/core/codex-cli-runner.js';
import { ROOT,BATCH,appendJson } from './platform-driver.mjs';
const dir=path.join(BATCH,'cli-preflight-'+Date.now());fs.mkdirSync(dir,{recursive:true});
const requests=[];const results=[];
const server=http.createServer(async(req,res)=>{
  let raw='';for await(const b of req)raw+=b;
  if(req.method==='GET'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'list',data:[]}));return;}
  const body=JSON.parse(raw);const item={model:body.model,path:req.url,stream:body.stream,at:Date.now(),requestBytes:Buffer.byteLength(raw)};requests.push(item);appendJson(path.join(dir,'requests.jsonl'),item);
  if(req.url.includes('/responses')){
    const message={id:'msg_local',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'CLI_PREFLIGHT_OK',annotations:[]}]};
    const response={id:'resp_local',object:'response',created_at:Math.floor(Date.now()/1000),status:'completed',model:body.model,output:[message],usage:{input_tokens:11,output_tokens:3,total_tokens:14}};
    if(body.stream){
      res.writeHead(200,{'content-type':'text/event-stream'});
      const events=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...message,status:'in_progress',content:[]}},{type:'response.content_part.added',item_id:message.id,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},{type:'response.output_text.delta',item_id:message.id,output_index:0,content_index:0,delta:'CLI_PREFLIGHT_OK'},{type:'response.output_text.done',item_id:message.id,output_index:0,content_index:0,text:'CLI_PREFLIGHT_OK'},{type:'response.output_item.done',output_index:0,item:message},{type:'response.completed',response}];
      events.forEach((event,sequence_number)=>res.write('event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number})+'\n\n'));res.end();
    }else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(response));}
  }else if(body.stream){
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const data of [{id:'local',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta:{role:'assistant',content:'CLI_PREFLIGHT_OK'},finish_reason:null}]},{id:'local',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:3,total_tokens:14}}])res.write('data: '+JSON.stringify(data)+'\n\n');
    res.end('data: [DONE]\n\n');
  }else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'local',object:'chat.completion',model:body.model,choices:[{index:0,message:{role:'assistant',content:'CLI_PREFLIGHT_OK'},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:3,total_tokens:14}}));}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
try{for(const id of ['codex','dsh','zcode']){
  const command=path.join(ROOT,'pc-ide/data/cli-tools',id,'node_modules',id==='codex'?'@openai/codex/bin/codex.js':id==='dsh'?'@deepseek-ai/dsh/lib/bin.js':'zcode-app-cli/bin/zcode.js');
  const events=[];const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),90000);
  try{const runner=id==='codex'?runCodexCli:runAgentCli;const result=await runner({pluginId:id,command,cliToolsDir:path.join(dir,'cli-tools'),workspaceDir:dir,prompt:'Reply with CLI_PREFLIGHT_OK. Do not use tools.',model:'preflight-model',apiProtocol:id==='codex'?'openai_responses':'openai_chat',reasoningEffort:'off',sandboxMode:id==='zcode'?null:'read-only',allowSubAgents:false,baseUrl:'http://127.0.0.1:'+server.address().port,apiKey:'local-only-no-real-provider-key',signal:abort.signal,onTool:e=>events.push(e),onProgress:(pct,msg)=>console.log(JSON.stringify({id,pct,msg}))});results.push({id,passed:result.content.includes('CLI_PREFLIGHT_OK'),result,events});}
  catch(error){results.push({id,passed:false,error:error.message,code:error.code,events});}finally{clearTimeout(timer);}
  console.log(JSON.stringify(results.at(-1)));
}}finally{server.closeAllConnections();await new Promise(r=>server.close(r));fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({mode:'real_cli_local_mock_no_model_cost',results,requests},null,2));console.log(JSON.stringify({dir,passed:results.every(x=>x.passed)}));}
if(results.some(x=>!x.passed))process.exitCode=1;
