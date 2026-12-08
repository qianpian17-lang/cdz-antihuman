import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import WebSocket from '../pc-ide/node_modules/ws/wrapper.mjs';
import { ACTIONS, ENVELOPE_TYPES, EVENTS, createRequest } from '../shared-protocol/protocol.js';

export { ACTIONS, EVENTS };
export const ROOT = path.resolve(import.meta.dirname, '..');
export const BATCH = path.join(ROOT, 'benchmark-runs', 'formal-2026-12-04');

export function appendJson(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive:true });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

export function threeAgentCatalog(destination, sourceRoot = ROOT) {
  fs.mkdirSync(destination, { recursive:true });
  const catalog = JSON.parse(fs.readFileSync(path.join(sourceRoot,'plugins/catalog.json'),'utf8')).filter(x => ['codex','dsh','zcode'].includes(x.id));
  fs.writeFileSync(path.join(destination,'catalog.json'),JSON.stringify(catalog,null,2));
  for (const entry of catalog) fs.cpSync(path.join(sourceRoot,'plugins',entry.sourceDir), path.join(destination,entry.sourceDir),{recursive:true});
  return destination;
}

export async function connectRpc(platform, eventFile) {
  const ws = new WebSocket('wss://127.0.0.1:' + platform.ports.httpsPort + '/ws',{rejectUnauthorized:false});
  const pending = new Map();
  const events = [];
  let sequence = 0;
  await new Promise((resolve,reject) => {
    const timeout=setTimeout(()=>reject(new Error('AUTH_TIMEOUT')),15000);
    ws.on('open',()=>ws.send(JSON.stringify({type:ENVELOPE_TYPES.AUTH,token:platform.configManager.get().accessToken,clientKind:'benchmark'})));
    ws.on('error',reject);
    ws.on('message',raw=>{
      const msg=JSON.parse(String(raw));
      if(msg.type===ENVELOPE_TYPES.AUTH_OK){clearTimeout(timeout);resolve();}
      else if(msg.type===ENVELOPE_TYPES.AUTH_ERR){clearTimeout(timeout);reject(new Error('AUTH_REJECTED'));}
      else if(msg.type===ENVELOPE_TYPES.EVENT){events.push(msg); if(eventFile) appendJson(eventFile,{at:Date.now(),...msg});}
      else if(msg.type===ENVELOPE_TYPES.RES && pending.has(msg.id)){
        const item=pending.get(msg.id); pending.delete(msg.id);clearTimeout(item.timer);
        msg.ok?item.resolve(msg.data):item.reject(new Error(msg.error?.message||'RPC_ERROR'));
      }
    });
  });
  return {
    events,
    rpc(action,payload={}) {return new Promise((resolve,reject)=>{
      const id='bench-'+(++sequence);const timer=setTimeout(()=>{pending.delete(id);reject(new Error('RPC_TIMEOUT:'+action));},30000);
      pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify(createRequest(id,action,payload)));
    });},
    async close(){ for(const item of pending.values()){clearTimeout(item.timer);item.reject(new Error('RPC_CLOSED'));} pending.clear(); if(ws.readyState===3)return; await new Promise(resolve=>{ws.once('close',resolve);ws.close();setTimeout(()=>{ws.terminate();resolve();},2000).unref();}); }
  };
}

export async function startIsolated(runDir,{version='O',agentModels,llm={},concurrency=1}={}){
  const sourceRoot=version==='B'?path.join(BATCH,'source-snapshot'):ROOT;
  const modulePath=path.join(sourceRoot,'pc-ide/src/index.js');
  if(version==='B'){
    const target=path.join(sourceRoot,'pc-ide/node_modules');
    if(!fs.existsSync(target)) fs.symlinkSync(path.join(ROOT,'pc-ide/node_modules'),target,'junction');
  }
  const {startPcIdePlatform}=await import(pathToFileURL(modulePath).href);
  const catalogDir=threeAgentCatalog(path.join(runDir,'catalog'),sourceRoot);
  fs.mkdirSync(path.join(runDir,'workspaces'),{recursive:true});
  let platform;
  let client;
  try {
    platform=await startPcIdePlatform({dataDir:path.join(runDir,'platform-data'),catalogDir,configOverrides:{host:'127.0.0.1',port:0,loopbackHttpPort:0,workspaceRoot:path.join(runDir,'workspaces'),executionPolicy:'auto',workspaceMode:'open',taskConcurrency:concurrency,llm:{demoMode:false,...llm},agentModels,relay:{enabled:false}}});
    client=await connectRpc(platform,path.join(runDir,'events.jsonl'));
    return {platform,client,async close(){try{await client.close();}finally{await platform.shutdown();}}};
  } catch(error) {
    try { await client?.close(); } catch {}
    try { await platform?.shutdown(); } catch {}
    throw error;
  }
}

export async function waitTask(client,taskId,{timeoutMs=120000,pollMs=100}={}){
  const start=Date.now();
  while(Date.now()-start<timeoutMs){const task=await client.rpc(ACTIONS.TASK_GET,{taskId});if(['completed','failed','cancelled'].includes(task?.status))return task;await new Promise(r=>setTimeout(r,pollMs));}
  await client.rpc(ACTIONS.TASK_CANCEL,{taskId});
  const task=await client.rpc(ACTIONS.TASK_GET,{taskId});return {...task,benchmarkTermination:'timeout'};
}

export function hashFile(file){return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
