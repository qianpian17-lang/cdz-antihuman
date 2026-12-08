import fs from 'node:fs';
import path from 'node:path';
import { SPECS } from './contract-specs.mjs';
import { acceptProduct } from './product-acceptance.mjs';
import { hashFile } from './platform-driver.mjs';

const runDir=path.resolve(process.argv[2]);const id=process.argv[3];
const resultFile=path.join(runDir,'result.json');const result=JSON.parse(fs.readFileSync(resultFile,'utf8'));
const row=result.results.find(x=>x.runId===result.version+'-'+id+'-R');
if(!row)throw new Error('Unknown project');
const dir=path.join(runDir,'acceptance',id+'-recheck-'+Date.now());
const hashes={contractSha256:hashFile(path.join(import.meta.dirname,'contract-specs.mjs')),acceptorSha256:hashFile(path.join(import.meta.dirname,'product-acceptance.mjs')),nativeAcceptorSha256:hashFile(path.join(import.meta.dirname,'native-acceptance.mjs'))};
const startedAt=Date.now();
const acceptance=await acceptProduct(SPECS.find(x=>x.id===id),row.workspace,dir);
const evidence={mode:'external_acceptance_recheck_no_model_calls',startedAt,finishedAt:Date.now(),...hashes,...acceptance};
fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(evidence,null,2));
row.acceptanceRechecks??=[];row.acceptanceRechecks.push({dir,passed:acceptance.passed,checkCount:acceptance.checks.length,failedChecks:acceptance.checks.filter(x=>!x.pass),...hashes});
fs.writeFileSync(resultFile,JSON.stringify(result,null,2));
console.log(JSON.stringify({runId:row.runId,dir,passed:acceptance.passed,checks:acceptance.checks.length,failed:acceptance.checks.filter(x=>!x.pass)}));
