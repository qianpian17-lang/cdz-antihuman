import fs from 'node:fs';
import path from 'node:path';
import { recoverDshUsage } from './native-usage.mjs';
const runDir=path.resolve(process.argv[2]);const resultFile=path.join(runDir,'result.json');
const result=JSON.parse(fs.readFileSync(resultFile,'utf8'));
const ledger=fs.readFileSync(path.join(runDir,'request-ledger.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
for(const row of result.results.filter(x=>x.runId)){
  const native=recoverDshUsage(runDir,{startedAt:row.startedAt,finishedAt:row.finishedAt||Infinity});
  if(!native.calls.length)continue;
  const provider=ledger.filter(x=>x.runId===row.runId&&x.pluginId!=='dsh');
  const evidence={mode:'native_usage_recovery',runId:row.runId,source:'isolated DSH persisted provider usage',dshCalls:native.calls.length,proxyDshRequests:ledger.filter(x=>x.runId===row.runId&&x.pluginId==='dsh').length,dsh:native,inputTokens:native.inputTokens+provider.reduce((n,x)=>n+(x.inputTokens||0),0),outputTokens:native.outputTokens+provider.reduce((n,x)=>n+(x.outputTokens||0),0),requestsWithoutUsage:provider.filter(x=>x.inputTokens==null||x.outputTokens==null).length,costUsd:null,costSource:'unknown',note:'DSH uses native usage in place of proxy DSH usage; the two sources are never added together. Unknown interrupted upstream work may still cost money.'};
  const file=path.join(runDir,row.runId+'-recovered-usage.json');fs.writeFileSync(file,JSON.stringify(evidence,null,2));
  row.recoveredUsage={evidenceFile:file,dshCalls:evidence.dshCalls,inputTokens:evidence.inputTokens,outputTokens:evidence.outputTokens,requestsWithoutUsage:evidence.requestsWithoutUsage,costUsd:null,costSource:'unknown'};
  console.log(JSON.stringify({runId:row.runId,...row.recoveredUsage}));
}
fs.writeFileSync(resultFile,JSON.stringify(result,null,2));
