'use strict';
// Recovery points contain version manifests. Live business data is never restored
// from a historical folder; only plugin code is staged and exchanged.
const fs=require('node:fs'),fsp=fs.promises,path=require('node:path');
const S=require('./environment-store.cjs'),P=require('./plugin-resolver.cjs');
const F=require('./cache-cleanup.cjs');
const planFile=(root,id)=>path.join(root,'transactions',S.safeId(id),'plan.json');
const journalFile=(root,id)=>path.join(root,'transactions',S.safeId(id),'journal.json');
const record=(root,id,phase,extra={})=>S.write(journalFile(root,id),{phase,time:new Date().toISOString(),...extra});
const codeNames=['node_modules','package.json','pnpm-lock.yaml','pnpm-workspace.yaml'];
function policies(root){const p=path.join(root,'environments/plugin-policies.json');return S.exists(p)?S.json(p):{};}
async function removeCode(root,target){
 if(!await F.safe(root,target))throw Error('拒绝清理越界或联接目录');
 // S.walk rejects external links; remove only this verified temporary code tree.
 await S.walk(target,()=>{});
 await fsp.rm(target,{recursive:true,force:true});
}
function configHash(home) {
 const profile=path.join(home,'profiles/web');
 const hashes=['package.json','cordis.patch.yml','pnpm-lock.yaml','package-lock.json'].map(name=>{
  const file=path.join(profile,name);
  return S.exists(file)?S.digest(fs.readFileSync(file)):null;
 });
 return S.digest(JSON.stringify(hashes));
}
const excludeCache = rel => rel.split(/[\\/]/).some(n=>['.pnpm-store','.cache','.tmp','.portable-retired'].includes(n));
// If a plugin terminates the process before the loader can report, compare
// launches on the same copied profile. A broken host must not condemn plugins.
async function isolateStartupFailure(root,temp,runtime,expected,probe,progress) {
 async function start(subset) {
  const names=new Set(subset.map(p=>p.name));
  await P.applyPlugins(root,temp,expected.map(p=>({...p,action:names.has(p.name)?'keep':'suspend'})));
  try {await probe(runtime.root,temp,runtime.nodeExe,[...names]);return null;}
  catch(error){if(!error.startupFailure)throw error;return error;}
 }
 const baseline=await start([]);
 if(baseline)throw Error('关闭第三方插件后目标版本仍无法启动：'+baseline.message);
 let group=expected;
 let error=await start(group);
 if(!error)throw Error('启动失败未能复现，请重新分析');
 while(group.length>1) {
  progress('正在定位导致启动失败的插件（'+group.length+' 个候选）…');
  const mid=Math.ceil(group.length/2);
  const halves=[group.slice(0,mid),group.slice(mid)];
  let reduced=false;
  for(const half of halves) {
   const failure=await start(half);
   if(failure){group=half;error=failure;reduced=true;break;}
  }
  if(reduced)continue;
  for(const item of [...group]) {
   const rest=group.filter(p=>p!==item);
   const failure=await start(rest);
   if(failure){group=rest;error=failure;}
  }
  break;
 }
 const reason=group.length===1?error.message:'共同加载时启动失败（'+group.map(p=>p.name).join('、')+'）：'+error.message;
 return Object.fromEntries(group.map(p=>[p.name,reason]));
}
async function verifyPlan(root, home, runtime, plan, probe, progress) {
 const base=process.env.DSH_SWITCH_CACHE || path.join(root,'transactions',plan.id);
 await fsp.mkdir(base,{recursive:true});
 const temp=await fsp.mkdtemp(path.join(base,'probe-'));
 try {
  const profile=path.join(home,'profiles/web'), staged=path.join(temp,'profiles/web');
  if(S.exists(profile)) await S.copyTree(profile,staged,excludeCache);
  else await S.write(path.join(staged,'package.json'),{private:true,dependencies:{}});
  for(const item of plan.changes) if(item.action==='replace') {
   try {
    item.artifact=await P.artifact(root,item.name,item.targetVersion,progress);
   } catch(error) {
    item.reason='候选版本 '+item.targetVersion+' 无法使用：'+error.message;
    item.action='suspend';item.suspended=true;
    delete item.artifact;delete item.targetVersion;delete item.targetPeers;
   }
  }
  const recommended=S.json(path.join(root,'defaults/plugins.json')).plugins;
  const required=recommended.filter(p=>p.required).map(p=>p.name);
  for (;;) {
   await P.applyPlugins(root,temp,plan.changes);
   for(const item of recommended) {
    const folder=path.join(staged,'node_modules',item.name);
    if(S.exists(path.join(folder,'package.json'))) require('./portable-plugin-adapters.cjs').adaptPlugin(folder,runtime);
   }
   const expected=plan.changes.filter(p=>p.hasPluginSurface && p.enabled && ['keep','replace'].includes(p.action));
   progress('正在隔离目录试启动 '+runtime.version+'，检查 '+expected.length+' 个插件…');
   const requiredMissing=required.filter(n=>!expected.some(p=>p.name===n));
   if(requiredMissing.length)plan.blocked='必需插件无法启用：'+requiredMissing.join('、');
   let failed;
   try {
    try {failed=await probe(runtime.root,temp,runtime.nodeExe,expected.map(p=>p.name));}
    catch(error){
     if(!error.startupFailure || !expected.length)throw error;
     failed=await isolateStartupFailure(root,temp,runtime,expected,probe,progress);
    }
   } catch(error) {
    plan.blocked=[plan.blocked,'隔离试启动未完成：'+error.message].filter(Boolean).join('。');
    break;
   }
   if(!Object.keys(failed).length) {
    for(const p of expected){p.observedState='live';p.reason='已在目标版本中加载';}
    break;
   }
   for(const p of expected) if(Object.hasOwn(failed,p.name)) {
    p.action='suspend';p.suspended=true;p.observedState='failed';p.reason=failed[p.name];
    delete p.dependencyAction;
   }

  }
  plan.verified=!plan.blocked;
  plan.validation=plan.blocked || (plan.changes.some(p=>p.action==='suspend')?'确认切换后，将停用下方不支持的插件，保留其配置。':'已启用的插件均已在目标版本中启动。');
 } finally { await fsp.rm(temp,{recursive:true,force:true,maxRetries:6,retryDelay:200}); }
}
function sameDeployment(env,active,inv,home,policy) {
 return env.home===active.home && env.health==='healthy' && env.verifiedProfile===inv.fingerprint &&
   env.verifiedConfig===configHash(home) && JSON.stringify(env.verifiedPolicies)===JSON.stringify(policy);
}
async function switchIndex(root,state,env) {
 const previous=state.active;
 state.active=env.id;state.previous=previous;state.pending=null;state.revision++;
 state.trial={pointerOnly:true,previous,environment:env.id};
 await S.write(S.statePath(root),state);
 const resolved=S.resolve(root);
 return {...resolved,expectedPlugins:resolved.plugins};
}
module.exports=legacy=>{
 async function analyze(root,target,options={},progress=()=>{}){
  const state=S.readState(root);
  if(!state||state.trial)throw Error('请先完成当前环境验证或恢复');
  const active=S.manifest(root,state.active),home=S.inside(root,active.home);
  const inv=await P.inventory(home,active.plugins||[]),runtime=S.runtime(root,target);
  let wanted=options.deployment || null;
  let matching=null;
  if(options.probe && !options.snapshot) {
   const deployments=[];
   for(const entry of await fsp.readdir(path.join(root,'environments'),{withFileTypes:true})) {
    if(!entry.isDirectory()||!S.exists(path.join(root,'environments',entry.name,'manifest.json')))continue;
    const env=S.manifest(root,entry.name);
    if(env.runtime.directory===target.directory && ['healthy','existing'].includes(env.health))deployments.push(env);
   }
   deployments.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
   matching=(options.deployment?[options.deployment]:deployments).find(env=>sameDeployment(env,active,inv,home,policies(root)));
  }
  if(options.snapshot){
   wanted=S.json(path.join(root,'snapshots',S.safeId(options.snapshot),'manifest.json'));
   if(wanted.runtime.version!==target.version)throw Error('恢复点与目标版本不匹配');
   if(wanted.kind==='version-manifest' && S.digest(JSON.stringify({runtime:wanted.runtime,plugins:wanted.plugins}))!==wanted.manifestHash)throw Error('恢复点版本清单校验失败');
  }
  progress('正在准备目标版本的隔离试启动…');
  const changes=options.probe ? inv.plugins.map(p=>{
   const recorded=wanted?.plugins?.find(item=>item.name===p.name)?.version;
   const item={...p,ids:p.ids||[],action:'keep',suspended:false,reason:''};
   if(p.missing)return {...item,action:'suspend',suspended:true,reason:'安装目录缺失'};
   if(!p.hasPluginSurface)return item;
   if(!p.enabled)return {...item,action:'disabled'};
   if(recorded && recorded!==p.version && recorded!=='0.0.0-stage')
    return {...item,action:'replace',targetVersion:recorded,reason:'使用所选部署记录的插件版本'};
   return item;
  }) : await P.planPlugins(root,inv,runtime,{policies:policies(root),versions:wanted?.plugins},progress);
  const id=S.id();
  const plan={schemaVersion:2,id,base:state.active,target,fingerprint:inv.fingerprint,policies:policies(root),
   configHash:configHash(home),baseSnapshot:options.snapshot||null,mode:options.snapshot?'version-restore':'version-switch',restoreData:false,
   changes,phase:'analyzed',createdAt:new Date().toISOString(),
   dataNotice:'仅切换 DSH 与插件版本；当前会话、配置和凭据保留，不恢复历史文件。启动验证期间临时保留旧插件代码。',
   validation:'检查插件版本声明和制品，首次启动验证后台与界面。',configDifferences:[]};
  if(options.probe) {
   plan.runtimeTest=true;
   await verifyPlan(root,home,runtime,plan,options.probe,progress);
   if(matching && plan.verified && !changes.some(p=>p.action==='suspend'||p.action==='replace'||p.managedDisable))
    plan.deployment=matching.id;
  }
  await S.write(planFile(root,id),plan);await record(root,id,'analyzed');return plan;
 }
 async function prepare(root,id,progress=()=>{},fresh=false){
  const plan=S.json(planFile(root,id));
  if(plan.schemaVersion!==2)return legacy.prepare(root,id,progress,fresh);
  if(plan.blocked)throw Error(plan.blocked);
  const state=S.readState(root),env=S.manifest(root,state.active),inv=await P.inventory(S.inside(root,env.home),env.plugins||[]);
  if(state.active!==plan.base||state.trial||(plan.configHash && configHash(S.inside(root,env.home))!==plan.configHash)||inv.fingerprint!==plan.fingerprint||JSON.stringify(policies(root))!==JSON.stringify(plan.policies))throw Error('环境或插件已变化，请重新分析');
  for(const item of plan.changes)if(item.action==='replace') {
   item.artifact=await P.artifact(root,item.name,item.targetVersion,progress);
   const pkg=S.json(path.join(root,'artifacts/plugins',item.artifact.key,'node_modules',item.name,'package.json'));
   const verdict=P.compatibility(pkg,S.runtime(root,plan.target));
   if(!plan.runtimeTest && !verdict.ok)throw Error('下载插件的实际兼容声明未通过：'+item.name+'：'+verdict.reason);
  }
  plan.phase='prepared';await S.write(planFile(root,id),plan);
  state.pending=id;state.revision++;await S.write(S.statePath(root),state);await record(root,id,'prepared');
  return {id,version:plan.target.version,summary:legacy.summary(plan),plan};
 }
 async function point(root,env,inv){
  const id=S.id(),runtime=env.runtime;
  const plugins=inv.plugins.map(p=>({name:p.name,version:p.version,spec:p.spec,source:p.source,enabled:p.enabled,hasPluginSurface:p.hasPluginSurface,hash:p.hash}));
  const result={schemaVersion:2,kind:'version-manifest',id,environment:env.id,runtime,plugins,createdAt:new Date().toISOString()};
  result.manifestHash=S.digest(JSON.stringify({runtime,plugins}));
  await S.write(path.join(root,'snapshots',id,'manifest.json'),result);return result;
 }
 async function exchange(root,live,staged,backup,journal){
  await fsp.mkdir(backup,{recursive:true});
  const moved=[],placed=[];
  try{
   for(const name of codeNames){
    const from=path.join(live,name),old=path.join(backup,name),next=path.join(staged,name);
    if(S.exists(from)){await fsp.rename(from,old);moved.push(name);await journal(moved,placed);}
    if(S.exists(next)){await fsp.rename(next,from);placed.push(name);await journal(moved,placed);}
   }
  }catch(error){
   for(const name of placed.reverse())if(S.exists(path.join(live,name)))await fsp.rename(path.join(live,name),path.join(staged,name));
   for(const name of moved.reverse())if(S.exists(path.join(backup,name)))await fsp.rename(path.join(backup,name),path.join(live,name));
   throw error;
  }
 }
 async function activate(root,progress=()=>{}){
  const state=S.readState(root);
  if(state.trial?.codeOnly || state.trial?.pointerOnly) {
   const restored=await recover(root);
   return {...restored,warning:'上次切换未完成启动验证，已恢复上一版本。'};
  }
  if(state.trial)throw Error('上次切换未通过验证，请先恢复上一版本；当前数据保留');
  if(!state.pending)return S.resolve(root);
  const id=state.pending,plan=S.json(planFile(root,id));
  if(plan.schemaVersion!==2)return legacy.activate(root,progress);
  if(plan.base!==state.active||plan.phase!=='prepared')throw Error('切换计划已过期');
  const interrupted=S.exists(journalFile(root,id))?S.json(journalFile(root,id)):null;
  if(interrupted?.phase==='exchanging')throw Error('插件代码交换曾被中断，请先恢复上一版本');
  legacy.assertNoWriters(root);
  const active=S.manifest(root,state.active),home=S.inside(root,active.home),profile=path.join(home,'profiles/web');
  const inv=await P.inventory(home,active.plugins||[]);
  if(inv.fingerprint!==plan.fingerprint || (plan.configHash && plan.configHash!==configHash(home)) || JSON.stringify(policies(root))!==JSON.stringify(plan.policies)) {
   state.pending=null;state.revision++;
   await S.write(S.statePath(root),state);await record(root,id,'expired');
   return {...S.resolve(root),warning:'分析后插件、配置或策略已变化，已撤销切换并启动原版本。请重新分析。'};
  }
  if(plan.deployment){
   const destination=S.manifest(root,S.safeId(plan.deployment));
   if(destination.runtime.directory!==plan.target.directory || !sameDeployment(destination,active,inv,home,policies(root)))throw Error('已验证部署发生变化，请重新分析');
   if(state.active===destination.id){state.pending=null;state.revision++;await S.write(S.statePath(root),state);return S.resolve(root);}
   return switchIndex(root,state,destination);
  }
  const txn=path.join(root,'transactions',id),stageHome=path.join(txn,'stage'),staged=path.join(stageHome,'profiles/web'),backup=path.join(txn,'previous-code');
  let exchanged=false;
  try{
   for(const item of plan.changes) if(item.action==='replace')await P.cacheInstalled(root,profile,item);
   const recovery=await point(root,active,inv);
   progress('正在准备插件代码；保留当前配置和业务数据…');
   if(S.exists(profile))await S.copyTree(profile,staged,excludeCache);
   else {await fsp.mkdir(staged,{recursive:true});await S.write(path.join(staged,'package.json'),inv.manifest);}
   await P.applyPlugins(root,stageHome,plan.changes);
   const final=await P.inventory(stageHome,plan.changes);
   const newId=S.id(),env={schemaVersion:2,id:newId,parent:active.id,home:active.home,runtime:plan.target,
    createdAt:new Date().toISOString(),label:plan.mode,health:'pending',plugins:final.plugins,
    sourceSnapshot:recovery.id,transaction:id};
   await S.write(S.manifestPath(root,newId),env);
   legacy.assertNoWriters(root);
   if((plan.configHash && configHash(home)!==plan.configHash) || (await P.inventory(home,active.plugins||[])).fingerprint!==inv.fingerprint)throw Error('准备期间插件发生变化，已停止切换');
   // Journal each rename. A process crash is detected on the next boot and must
   // be recovered explicitly before launching either version.
   if(S.exists(path.join(profile,'cordis.patch.yml'))) await fsp.copyFile(path.join(profile,'cordis.patch.yml'),path.join(txn,'previous-patch.yml'));
   await record(root,id,'exchanging',{live:active.home,moved:[],placed:[]});
   await exchange(root,profile,staged,backup,(moved,placed)=>record(root,id,'exchanging',{live:active.home,moved:[...moved],placed:[...placed]}));
   exchanged=true;
   // Only activation controls change in the current YAML; all user config values survive.
   const patch=path.join(staged,'cordis.patch.yml');
   if(S.exists(patch))await fsp.copyFile(patch,path.join(profile,'cordis.patch.yml'));
   state.previous=active.id;state.active=newId;state.pending=null;
   state.trial={environment:newId,previous:active.id,transaction:id,codeOnly:true};state.revision++;
   await S.write(S.statePath(root),state);await record(root,id,'trial',{candidate:newId});
   return {...S.resolve(root),expectedPlugins:env.plugins.filter(p=>p.hasPluginSurface&&p.enabled&&!p.suspended).map(p=>p.name),summary:legacy.summary(plan)};
  }catch(error){
   if(exchanged)throw Error('切换提交未完成，请在版本管理恢复：'+error.message);
   state.pending=null;await S.write(S.statePath(root),state);await record(root,id,'failed',{message:error.message});
   return {...S.resolve(root),warning:'切换失败，原版本保留：'+error.message};
  }
 }
 async function healthy(root,id){
  const state=S.readState(root);
  if(state.trial?.pointerOnly) {
   if(state.active!==id)throw Error('过期健康确认');
   state.trial=null;state.revision++;await S.write(S.statePath(root),state);return {healthy:true};
  }
  if(!state.trial?.codeOnly)return legacy.healthy(root,id);
  if(state.active!==id)throw Error('过期健康确认');
  const env=S.manifest(root,id),txn=path.join(root,'transactions',state.trial.transaction);
  env.verifiedProfile=(await P.inventory(S.inside(root,env.home),env.plugins||[])).fingerprint;
  env.verifiedConfig=configHash(S.inside(root,env.home));env.verifiedPolicies=policies(root);
  env.health='healthy';env.healthyAt=new Date().toISOString();await S.write(S.manifestPath(root,id),env);
  // Clear trial only after health is persisted. Cleanup failure is reclaimable,
  // never a reason to roll back a healthy application.
  state.trial=null;state.revision++;await S.write(S.statePath(root),state);
  for(const name of ['previous-code','stage'])try{if(S.exists(path.join(txn,name)))await removeCode(root,path.join(txn,name));}catch{}
  await fsp.rm(path.join(txn,'previous-patch.yml'),{force:true}).catch(()=>{});
  await record(root,env.transaction,'healthy');return {healthy:true};
 }
 async function recover(root,targetId=null){
  const state=S.readState(root);
  if(state.pending && S.exists(journalFile(root,state.pending))) {
   const j=S.json(journalFile(root,state.pending));
   if(j.phase==='exchanging') {
    legacy.assertNoWriters(root);
    const txn=path.join(root,'transactions',state.pending),live=path.join(S.inside(root,j.live),'profiles/web'),stage=path.join(txn,'stage/profiles/web'),backup=path.join(txn,'previous-code'),failed=path.join(txn,'interrupted-'+S.id());
    await fsp.mkdir(failed,{recursive:true});
    for(const name of codeNames) {
     const dest=path.join(live,name),old=path.join(backup,name),next=path.join(stage,name);
     if(S.exists(old)) { if(S.exists(dest))await fsp.rename(dest,path.join(failed,name)); await fsp.rename(old,dest); }
     else if(!S.exists(next)&&S.exists(dest))await fsp.rename(dest,path.join(failed,name));
    }
    await P.restoreControls(live,path.join(txn,'previous-patch.yml'),S.json(planFile(root,state.pending)).changes);
    const key=state.pending;state.pending=null;state.revision++;await S.write(S.statePath(root),state);await record(root,key,'recovered-interrupted');
    if(S.exists(failed))await removeCode(root,failed);
    return {recovered:true,...S.resolve(root)};
   }
  }
  if(state.trial?.pointerOnly){
   legacy.assertNoWriters(root);
   const failed=state.active;
   state.active=state.trial.previous;state.previous=failed;state.trial=null;state.revision++;
   await S.write(S.statePath(root),state);return {recovered:true,...S.resolve(root)};
  }
  if(!state.trial?.codeOnly){
   if(state.trial)return legacy.recover(root,targetId);
   const destination=S.manifest(root,targetId||state.previous),plan=await analyze(root,destination.runtime);
   return prepare(root,plan.id); // metadata recovery assembles, it never reopens an old data tree.
  }
  legacy.assertNoWriters(root);
  const id=state.trial.transaction,active=S.manifest(root,state.active),home=S.inside(root,active.home),live=path.join(home,'profiles/web'),txn=path.join(root,'transactions',id);
  const backup=path.join(txn,'previous-code'),failed=path.join(txn,'failed-code');
  await fsp.mkdir(failed,{recursive:true});
  await exchange(root,live,backup,failed,()=>Promise.resolve());
  await P.restoreControls(live,path.join(txn,'previous-patch.yml'),S.json(planFile(root,id)).changes);
  const previous=state.trial.previous;
  state.active=previous;state.previous=active.id;state.trial=null;state.pending=null;state.revision++;
  await S.write(S.statePath(root),state);await record(root,id,'recovered');
  if(S.exists(failed))await removeCode(root,failed);
  return {recovered:true,...S.resolve(root)};
 }
 return {...legacy,legacy,analyze,verifyPlan,prepare,activate,healthy,recover,
  openEnvironment:async(root,id,probe,progress)=>{
   const env=S.manifest(root,S.safeId(id)),state=S.readState(root);
   if(state.trial || !['healthy','existing'].includes(env.health))throw Error('请先完成当前版本验证');
   legacy.assertNoWriters(root);
   const plan=await analyze(root,env.runtime,{deployment:env,probe},progress);
   return plan;
  }};
};
