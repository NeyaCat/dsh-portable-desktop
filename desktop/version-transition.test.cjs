'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const S=require('./environment-store.cjs'),T=require('./switch-transaction.cjs'),P=require('./plugin-resolver.cjs');
async function setup(){
 const base=path.join(process.cwd(),'.test-tmp');await fs.mkdir(base,{recursive:true});const root=await fs.mkdtemp(path.join(base,'manifest-switch-'));
 for(const [dir,version]of[['bundled','1.0.0'],['v2','2.0.0']]){
  const at=dir==='bundled'?root:path.join(root,'versions',dir);
  await S.write(path.join(at,'node_modules/@deepseek-ai/dsh/package.json'),{version});
  await fs.mkdir(path.join(at,'node_modules/@deepseek-ai/dsh/lib'),{recursive:true});await fs.writeFile(path.join(at,'node_modules/@deepseek-ai/dsh/lib/bin.js'),'');
  if(dir!=='bundled')await S.write(path.join(at,'ready.json'),{version});
 }
 const home=path.join(root,'data');
 await S.write(path.join(home,'profiles/web/package.json'),{private:true,dependencies:{sample:'1.0.0'},dsh:{profile:{bundles:['sample']}}});
 await S.write(path.join(home,'profiles/web/node_modules/sample/package.json'),{name:'sample',version:'1.0.0',dsh:{bundle:{}}});
 await fs.writeFile(path.join(home,'profiles/web/node_modules/sample/index.js'),'// unchanged');
 await fs.writeFile(path.join(home,'profiles/web/cordis.patch.yml'),'- id: sample\n  name: sample\n  config:\n    custom: keep-me\n');
 await S.write(path.join(home,'sessions/test.json'),{message:'current'});
 await S.bootstrap(root,{root,version:'1.0.0',directory:'bundled'});
 return root;
}
async function offline(fn){const prior=global.fetch;global.fetch=async()=>{throw Error('offline-test')};try{return await fn();}finally{global.fetch=prior;}}
test('manifest recovery points contain versions only; code backup is removed after health',()=>offline(async()=>{
 const root=await setup(),home=path.join(root,'data'),before=await fs.readFile(path.join(home,'profiles/web/cordis.patch.yml'),'utf8');
 const p=await T.analyze(root,{version:'2.0.0',directory:'v2'});assert.equal(p.changes[0].action,'keep');
 await T.prepare(root,p.id);const next=await T.activate(root);
 assert.equal(next.version,'2.0.0');assert.equal(next.home,home);assert.equal(S.readState(root).trial.codeOnly,true);
 const snap=(await T.list(root)).snapshots[0];
 assert.equal(snap.kind,'version-manifest');assert.equal(snap.plugins[0].version,'1.0.0');
 assert.equal(S.exists(path.join(root,'snapshots',snap.id,'home')),false);
 assert.ok(S.exists(path.join(root,'transactions',p.id,'previous-code/node_modules')));
 assert.equal(await fs.readFile(path.join(home,'profiles/web/cordis.patch.yml'),'utf8'),before);
 await T.healthy(root,next.environmentId);
 assert.equal(S.exists(path.join(root,'transactions',p.id,'previous-code')),false);
 assert.equal(S.exists(path.join(root,'transactions',p.id,'stage')),false);
}));
test('restore preserves latest sessions/config and does not download identical compatible plugin versions',()=>offline(async()=>{
 const root=await setup(),home=path.join(root,'data');let p=await T.analyze(root,{version:'2.0.0',directory:'v2'});await T.prepare(root,p.id);
 let next=await T.activate(root);await T.healthy(root,next.environmentId);
 const snap=(await T.list(root)).snapshots[0];
 await fs.writeFile(path.join(home,'sessions/test.json'),'latest-session');
 await fs.writeFile(path.join(home,'profiles/web/cordis.patch.yml'),'- id: sample\n  name: sample\n  config:\n    custom: newest\n');
 p=await T.analyze(root,{version:'1.0.0',directory:'bundled'},{snapshot:snap.id});assert.equal(p.restoreData,false);assert.equal(p.changes[0].action,'keep');
 await T.prepare(root,p.id);next=await T.activate(root);
 assert.equal(next.version,'1.0.0');assert.equal(await fs.readFile(path.join(home,'sessions/test.json'),'utf8'),'latest-session');
 assert.match(await fs.readFile(path.join(home,'profiles/web/cordis.patch.yml'),'utf8'),/newest/);
}));
test('failed trial restores prior code while retaining current user configuration',()=>offline(async()=>{
 const root=await setup(),home=path.join(root,'data'),p=await T.analyze(root,{version:'2.0.0',directory:'v2'});await T.prepare(root,p.id);await T.activate(root);
 await fs.writeFile(path.join(home,'profiles/web/cordis.patch.yml'),'# configuration changed during trial\n');
 await fs.writeFile(path.join(home,'sessions/test.json'),'trial-session');
 const result=await T.recover(root);
 assert.equal(result.version,'1.0.0');assert.equal(S.readState(root).trial,null);
 assert.equal(await fs.readFile(path.join(home,'sessions/test.json'),'utf8'),'trial-session');
 assert.match(await fs.readFile(path.join(home,'profiles/web/cordis.patch.yml'),'utf8'),/changed during trial/);
}));
test('tampered version-manifest is rejected before preparation',()=>offline(async()=>{
 const root=await setup(),p=await T.analyze(root,{version:'2.0.0',directory:'v2'});await T.prepare(root,p.id);const result=await T.activate(root);await T.healthy(root,result.environmentId);
 const snap=(await T.list(root)).snapshots[0];snap.plugins[0].version='99.0.0';await S.write(path.join(root,'snapshots',snap.id,'manifest.json'),snap);
 await assert.rejects(T.analyze(root,{version:'1.0.0',directory:'bundled'},{snapshot:snap.id}),/校验失败/);
}));
test('metadata confirms newer compatible plugins and respects a pinned version',async()=>{
 const root=await setup(),original=global.fetch;
 global.fetch=async()=>({ok:true,json:async()=>({versions:{'1.1.0':{peerDependencies:{'@deepseek-ai/dsh':'*'},dist:{integrity:'sha512-test',tarball:'https://registry.npmjs.org/test'}}}})});
 try{
  const inv=await P.inventory(path.join(root,'data'));
  let changes=await P.planPlugins(root,inv,{root,version:'2.0.0'},{checkUpdates:true});assert.equal(changes[0].action,'replace');assert.equal(changes[0].targetVersion,'1.1.0');
  changes=await P.planPlugins(root,inv,{root,version:'2.0.0'},{checkUpdates:true,policies:{sample:{pinned:true}}});assert.equal(changes[0].action,'keep');
 }finally{global.fetch=original;}
});
test('partially exchanged plugin code is blocked at boot and explicitly recoverable',()=>offline(async()=>{
 const root=await setup(),p=await T.analyze(root,{version:'2.0.0',directory:'v2'});await T.prepare(root,p.id);
 const txn=path.join(root,'transactions',p.id),profile=path.join(root,'data/profiles/web');
 await fs.mkdir(path.join(txn,'previous-code'),{recursive:true});
 await fs.rename(path.join(profile,'node_modules'),path.join(txn,'previous-code/node_modules'));
 await S.write(path.join(txn,'journal.json'),{phase:'exchanging',live:'data',moved:['node_modules'],placed:[]});
 await assert.rejects(T.activate(root),/中断/);
 const recovered=await T.recover(root);assert.equal(recovered.version,'1.0.0');
 assert.ok(S.exists(path.join(profile,'node_modules/sample/package.json')));assert.equal(S.readState(root).pending,null);
}));

test('stale prepared plan boots the prior runtime and clears pending',()=>offline(async()=>{
 const root=await setup(),p=await T.analyze(root,{version:'2.0.0',directory:'v2'});
 await T.prepare(root,p.id);
 await fs.appendFile(path.join(root,'data/profiles/web/node_modules/sample/index.js'),'// user changed the plugin');
 const result=await T.activate(root);
 assert.equal(result.version,'1.0.0');assert.match(result.warning,/撤销切换/);
 assert.equal(S.readState(root).pending,null);
}));
test('probe isolates changes, suspends the failed plugin and verifies the remaining set',()=>offline(async()=>{
 const root=await setup(),target={version:'2.0.0',directory:'v2'},calls=[];
 await S.write(path.join(root,'defaults/plugins.json'),{plugins:[]});
 const probe=async(dir,home,node,names)=>{
  assert.notEqual(home,path.join(root,'data'));calls.push(names);
  return names.includes('sample')?{sample:'broken'}:{};
 };
 const plan=await T.analyze(root,target,{probe});
 assert.deepEqual(calls,[['sample'],[]]);assert.equal(plan.changes[0].action,'suspend');
 assert.equal(plan.verified,true);assert.equal(S.readState(root).pending,null);
 assert.deepEqual(S.json(path.join(root,'data/profiles/web/package.json')).dsh.profile.bundles,['sample']);
}));
test('return to an identical verified deployment reuses its index and can roll back',()=>offline(async()=>{
 const root=await setup(),v2={version:'2.0.0',directory:'v2'};
 const first=await T.analyze(root,v2);await T.prepare(root,first.id);
 const two=await T.activate(root);await T.healthy(root,two.environmentId);
 const back=await T.analyze(root,{version:'1.0.0',directory:'bundled'});
 await T.prepare(root,back.id);const one=await T.activate(root);await T.healthy(root,one.environmentId);
 await S.write(path.join(root,'defaults/plugins.json'),{plugins:[]});
 const plan=await T.analyze(root,v2,{probe:async(dir,home,node,names)=>{assert.deepEqual(names,['sample']);return {};}});
 assert.equal(plan.deployment,two.environmentId);
 await T.prepare(root,plan.id);assert.equal((await T.activate(root)).environmentId,two.environmentId);
 assert.equal(S.readState(root).trial.pointerOnly,true);
 assert.equal((await T.activate(root)).environmentId,one.environmentId);
}));

test('wildcard peers reach the smoke test on a prerelease host; older candidates are never automatic',async()=>{
 const root=await setup(),target={root,version:'2.0.0-alpha.4'};
 await S.write(path.join(root,'node_modules/@deepseek-ai/schemastery/package.json'),{version:'3.20.0-alpha.3'});
 assert.ok(P.compatibility({peers:{'@deepseek-ai/schemastery':'*'}},target).ok);
 const plugin={name:'sample',version:'1.11.1',enabled:true,hasPluginSurface:true,source:'npm',peers:{'@deepseek-ai/dsh':'1.x'}};
 const versions={};
 for(const version of ['0.0.0-stage','1.0.0']){
  versions[version]={dist:{integrity:'test',tarball:'test'}};
  const key=S.digest('sample@'+version),folder=path.join(root,'artifacts/plugins',key);
  await S.write(path.join(folder,'ready.json'),{name:'sample',version});
  await S.write(path.join(folder,'node_modules/sample/package.json'),{name:'sample',version});
 }
 await S.write(path.join(root,'artifacts/metadata',S.digest('sample')+'.json'),{data:{versions}});
 const [change]=await P.planPlugins(root,{plugins:[plugin]},target);
 assert.equal(change.action,'suspend');assert.equal(change.targetVersion,undefined);
});
test('current plugin versions start despite incompatible declarations and only observed failures are suspended',async()=>{
 const root=await setup(),target={version:'2.0.0',directory:'v2'},profile=path.join(root,'data/profiles/web');
 const manifest=S.json(path.join(profile,'package.json'));
 manifest.dependencies.broken='1.0.0';manifest.dsh.profile.bundles.push('broken');
 await S.write(path.join(profile,'package.json'),manifest);
 await S.write(path.join(profile,'node_modules/broken/package.json'),{name:'broken',version:'1.0.0',dsh:{},engines:{dsh:'1.x'}});
 await S.write(path.join(root,'artifacts/metadata',S.digest('broken')+'.json'),{data:{versions:{'2.0.0':{dist:{integrity:'test',tarball:'test'}}}}});
 await S.write(path.join(root,'defaults/plugins.json'),{plugins:[]});
 const calls=[];
 const probe=async(dir,home,node,names)=>{calls.push(names);return names.includes('broken')?{broken:'loader fixture error'}:{};};
 const plan=await T.analyze(root,target,{probe});
 assert.equal(plan.changes.find(p=>p.name==='broken').action,'suspend');
 assert.deepEqual(calls,[['broken','sample'],['sample']]);
 assert.equal(plan.changes.find(p=>p.name==='broken').reason,'loader fixture error');
 assert.equal(plan.changes.find(p=>p.name==='broken').targetVersion,undefined);
 assert.equal(plan.changes.find(p=>p.name==='sample').observedState,'live');
 assert.equal(S.readState(root).pending,null);
 await T.prepare(root,plan.id);assert.equal(S.readState(root).pending,plan.id);
});
test('a process exit is attributed only after successful control boot',async()=>{
 const root=await setup(),target={version:'2.0.0',directory:'v2'};
 await S.write(path.join(root,'defaults/plugins.json'),{plugins:[]});
 const exit=()=>{throw Object.assign(Error('exit 23'),{startupFailure:true});};
 const plan=await T.analyze(root,target,{probe:async(dir,home,node,names)=>names.length?exit():{}});
 assert.equal(plan.changes[0].observedState,'failed');
 assert.equal(plan.changes[0].reason,'exit 23');
 const host=await T.analyze(root,target,{probe:exit});
 assert.match(host.blocked,/关闭第三方插件后目标版本仍无法启动/);
 assert.equal(host.changes[0].observedState,undefined);
 assert.equal(S.readState(root).pending,null);
});
test('legacy profile store is adopted into a portable shared store',async()=>{
 const root=await setup(),home=path.join(root,'data'),profile=path.join(home,'profiles/web');
 const old=path.join(profile,'.pnpm-store/v10/files/test');
 await fs.mkdir(path.dirname(old),{recursive:true});await fs.writeFile(old,'cached dependency');
 await P.relocateInstaller(home,root);
 assert.equal(await fs.readFile(path.join(root,'artifacts/pnpm-store/v10/files/test'),'utf8'),'cached dependency');
 const yaml=require(path.join(S.ROOT,'node_modules/yaml'));
 const config=yaml.parse(await fs.readFile(path.join(profile,'pnpm-workspace.yaml'),'utf8'));
 assert.equal(path.resolve(profile,config.storeDir),path.join(root,'artifacts/pnpm-store'));
});
test('legacy installed plugin can be selected offline for a deployment downgrade',()=>offline(async()=>{
 const root=await setup(),home=path.join(root,'data'),profile=path.join(home,'profiles/web');
 const lock={importers:{'.':{dependencies:{sample:{specifier:'1.0.0',version:'1.0.0'}}}},packages:{},snapshots:{}};
 await S.write(path.join(profile,'pnpm-lock.yaml'),lock);
 const current=await P.inventory(home);
 await P.cacheInstalled(root,profile,current.plugins[0]);
 await S.write(path.join(profile,'node_modules/sample/package.json'),{name:'sample',version:'2.0.0',dsh:{bundle:{}}});
 const inv=await P.inventory(home);
 const changes=await P.planPlugins(root,inv,{root,version:'1.0.0'},{versions:[{name:'sample',version:'1.0.0'}]});
 assert.equal(changes[0].action,'replace');assert.equal(changes[0].targetVersion,'1.0.0');
 changes[0].artifact=await P.artifact(root,'sample','1.0.0',()=>{});
 await P.applyPlugins(root,home,changes);
 assert.equal(S.json(path.join(profile,'node_modules/sample/package.json')).version,'1.0.0');
}));
