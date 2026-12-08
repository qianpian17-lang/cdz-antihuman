import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function dshCompactionConfig(contextWindow) {
  const capacity=Number.isFinite(contextWindow)&&contextWindow>0?contextWindow:200000;
  const thresholdTokens=Math.min(40000,Math.floor(capacity*0.2));
  return {thresholdRatio:thresholdTokens/capacity,retainTokens:Math.min(8192,Math.floor(thresholdTokens*0.2)),headroomTokens:Math.min(8192,Math.floor(capacity*0.05)),maxTokens:Math.min(16384,Math.floor(thresholdTokens*0.45)),compactionRetries:1};
}

const DSH_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeDshReasoningEffort(effort = 'medium') {
  const clean = String(effort || '').trim().toLowerCase();
  if (clean === 'ultra') return 'max';
  if (DSH_THINKING_LEVELS.has(clean)) return clean;
  return 'medium';
}

// Use each CLI's documented configuration interface. A separate directory per
// endpoint/model and concurrency slot prevents concurrent agents overwriting each other's settings or SQLite state.
export function prepareCliProvider({pluginId,cliToolsDir,baseUrl,apiKey,model,apiProtocol,reasoningEffort='medium',contextWindow,maxOutputTokens,slotKey=''}) {
  if(!['dsh','zcode'].includes(pluginId)||!cliToolsDir)return {env:{},model};
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify([baseUrl,model,apiProtocol,reasoningEffort,apiKey])).digest('hex').slice(0,20);
  const safeSlot=String(slotKey||'').trim().replace(/[^a-zA-Z0-9_-]/g,'');
  const dirName=safeSlot?`${fingerprint}-${safeSlot}`:fingerprint;
  const dir=path.join(cliToolsDir,'agent-profiles',pluginId,dirName);
  fs.mkdirSync(dir,{recursive:true});
  const base=String(baseUrl||'').replace(/\/+$/,'');
  const versioned=/\/v\d+(?:beta)?$/i.test(base)?base:base+'/v1';
  if(pluginId==='dsh'){
    const api={openai_chat:'openai-completions',openai_responses:'openai-responses',anthropic:'anthropic-messages'}[apiProtocol];
    if(!api)throw Object.assign(new Error('DSH CLI does not support the configured protocol; select a supported API engine explicitly'),{code:'CLI_CONFIG'});
    const dshEffort=normalizeDshReasoningEffort(reasoningEffort);
    const provider={api,baseURL:versioned,apiKeyEnv:'IDE_DSH_API_KEY',retryPolicy:{mode:'normal',maxRetries:3},models:[{id:model,contextWindow:contextWindow||200000,...(maxOutputTokens?{maxTokens:maxOutputTokens}:{}),reasoningEfforts:dshEffort==='off'?false:{[dshEffort]:dshEffort}}],...(dshEffort==='off'?{}:{reasoning:dshEffort}),timeoutMs:900000};
    fs.writeFileSync(path.join(dir,'cordis.patch.yml'),JSON.stringify([
      {id:'llm-pi-ai',config:{providers:{ide:provider}}},
      {id:'agent-default-model',config:{provider:'ide',model,...(dshEffort==='off'?{}:{reasoningEffort:dshEffort})}},
      {id:'llm-deepseek',disabled:true},{id:'llm-deepseek-account',disabled:true},
      {id:'compaction-basic',config:dshCompactionConfig(contextWindow)},
      {id:'session-title-llm',disabled:true}
    ],null,2));
    return {env:{DSH_HOME:dir,IDE_DSH_API_KEY:String(apiKey||''),DSH_TELEMETRY_MODE:'DISABLED'},model};
  }
  const type={openai_chat:'openai-chat-completions',openai_responses:'openai-responses',anthropic:'anthropic-messages'}[apiProtocol];
  if(!type)throw Object.assign(new Error('ZCode CLI does not support the configured protocol'),{code:'CLI_CONFIG'});
  const providerId='ide';
  const cfg={schemaVersion:1,config:{providerConfigRules:{providerRules:[{providerId,templateId:null,providerName:'IDE configured provider',enabled:true,config:{group:'standard-personal',access:{type:'api-key',apiKey:String(apiKey||'')},api:{type,baseUrl:versioned,headers:{}},personalModelIds:[model],modelOrder:[model],visibility:'visible'}}]},modelConfigRules:{providerModelRules:[{providerId,modelId:model,config:{enabled:true,properties:{contextWindow:contextWindow||200000,inputFormat:{supportsText:true},outputFormat:{supportsText:true},supportsToolCall:true},optionSpecs:{maxOutputTokens:{max:maxOutputTokens||32768,map:'{"max_tokens": maxOutputTokens}'},reasoningLevel:{values:[reasoningEffort],map:reasoningEffort==='off'?'{}':'{"reasoning_effort": reasoningLevel}'}}}}]},providerOrder:[providerId],defaultModelSelection:{providerId,modelId:model,options:{reasoningLevel:reasoningEffort}}}};
  cfg.config.modelConfigRules.manualProviderModelRules=[];
  const providerFile=path.join(dir,'provider_config.json');fs.writeFileSync(providerFile,JSON.stringify(cfg,null,2),{mode:0o600});
  const settings=path.join(dir,'setting.json');fs.writeFileSync(settings,JSON.stringify({storage:{dir,sessionDbPath:path.join(dir,'sessions.sqlite')},hooks:{enabled:false},mcp:{servers:{}},plugins:{enabled:false},network:{timeout:900000}}));
  return {env:{ZCODE_DATA_BASE_DIR:dir,ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:providerFile,ZCODE_CLI_SETTINGS_FILE:settings,ZCODE_CLI_CREDENTIALS_FILE:path.join(dir,'credentials.json'),ZCODE_SESSION_DB_PATH:path.join(dir,'sessions.sqlite'),ZCODE_MODEL_RETRY_MAX_RETRIES:'1'},model:providerId+'/'+model};
}
