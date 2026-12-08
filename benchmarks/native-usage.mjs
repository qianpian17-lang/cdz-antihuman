import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export function recoverDshUsage(runDir,{startedAt=0,finishedAt=Infinity}={}){
  const root=path.join(runDir,'platform-data','cli-tools','agent-profiles','dsh');
  if(!fs.existsSync(root))return {calls:[],files:[],inputTokens:0,outputTokens:0,cachedInputTokens:0};
  const calls=[];const files=[];const ids=new Set();
  for(const relative of fs.readdirSync(root,{recursive:true}).filter(x=>x.endsWith('session.v4.jsonl.zstd'))){
    const file=path.join(root,relative);files.push(path.relative(runDir,file));
    try{
      const text=zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
      for(const line of text.split('\n')){
        if(!line.trim())continue;const event=JSON.parse(line);
        if(event.type!=='assistant/message'||!event.data?.usage||event.time<startedAt||event.time>finishedAt)continue;
        const id=event.data.message?.id||relative+':'+event.seq;if(ids.has(id))continue;ids.add(id);
        const u=event.data.usage;const cached=u.cacheReadTokens||0;const writes=u.cacheWriteTokens||0;
        calls.push({id,at:event.time,step:event.data.step,inputTokens:(u.inputTokens||0)+cached+writes,uncachedInputTokens:u.inputTokens||0,cachedInputTokens:cached,cacheWriteTokens:writes,outputTokens:u.outputTokens||0,reasoningTokens:u.reasoningTokens??null,rawUsage:u,usageSource:'native_cli_provider_usage',costUsd:null});
      }
    }catch(error){files.push({file:path.relative(runDir,file),readError:error.message,partial:true});}
  }
  return {calls,files,inputTokens:calls.reduce((n,x)=>n+x.inputTokens,0),outputTokens:calls.reduce((n,x)=>n+x.outputTokens,0),cachedInputTokens:calls.reduce((n,x)=>n+x.cachedInputTokens,0)};
}
