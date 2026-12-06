'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path');
const S=require('./environment-store.cjs'),R=require('./version-removal.cjs');
async function setup(t){
 const base=path.join(process.cwd(),'.test-tmp');await fs.mkdir(base,{recursive:true});
 const root=await fs.mkdtemp(path.join(base,'remove-version-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
 const put=(p,v)=>S.write(path.join(root,p),v);
 const active=S.id(),old=S.id(),snap=S.id(),plan=S.id();
 await put('environments/state.json',{active,previous:old,pending:null,trial:null,revision:1});
 const runtime={version:'1.0.0',directory:'old-a'};
 await put('environments/'+active+'/manifest.json',{runtime:{version:'2.0.0',directory:'current'},home:'data',plugins:[]});
 await put('environments/'+old+'/manifest.json',{runtime,home:'data',plugins:[{name:'private-plugin',version:'1.0.0'},{name:'shared-plugin',version:'2.0.0'}]});
 await put('snapshots/'+snap+'/manifest.json',{runtime,plugins:[]});
 await put('snapshots/'+snap+'/home/sessions/test.json',{user:'preserved'});
 await put('transactions/'+plan+'/plan.json',{target:runtime,changes:[]});
 await put('node_modules/@deepseek-ai/dsh/package.json',{version:'0.9.0'});
 for(const [dir,version,nodeVersion] of [['old-a','1.0.0','v18.0.0'],['old-b','1.0.0','v28.0.0'],['current','2.0.0','v24.0.0'],['other','3.0.0','v20.0.0']]){
  await put('versions/'+dir+'/ready.json',{version,nodeDirectory:'runtimes/node/'+nodeVersion,nodeVersion});
  await put('versions/'+dir+'/node_modules/@deepseek-ai/dsh/package.json',{version});
  await put('versions/'+dir+'/node_modules/@deepseek-ai/dsh/lib/bin.js',{});
  await put('runtimes/node/'+nodeVersion+'/node.exe',{});
 }
 for(const [name,version] of [['private-plugin','1.0.0'],['shared-plugin','2.0.0']]){
  await put('artifacts/plugins/'+S.digest(name+'@'+version)+'/ready.json',{name,version});
 }
 await put('data/profiles/web/package.json',{dependencies:{'shared-plugin':'^2.0.0'}});
 await put('data/profiles/web/node_modules/shared-plugin/package.json',{version:'2.0.0'});
 return {root,old,snap,plan,put};
}
test('entire version removal preserves live/shared packages, higher Node and legacy user data',async t=>{
 const {root,old,snap,plan}=await setup(t);
 const p=await R.preview(root,'1.0.0');
 assert.deepEqual(p.runtimeDirs,['old-a','old-b']);assert.deepEqual(p.nodes,['v18.0.0']);assert.deepEqual(p.plugins,['private-plugin@1.0.0']);
 await R.remove(root,p.version,p.token);
 for(const rel of ['versions/old-a','versions/old-b','environments/'+old,'transactions/'+plan,'runtimes/node/v18.0.0','artifacts/plugins/'+S.digest('private-plugin@1.0.0')])assert.ok(!S.exists(path.join(root,rel)),rel);
 for(const rel of ['versions/current','versions/other','runtimes/node/v28.0.0','runtimes/node/v20.0.0','runtimes/node/v24.0.0','artifacts/plugins/'+S.digest('shared-plugin@2.0.0'),'snapshots/'+snap+'/home/sessions/test.json','snapshots/'+snap+'/removed-version-manifest.json'])assert.ok(S.exists(path.join(root,rel)),rel);
 assert.equal(S.readState(root).previous,null);
});
test('protected selections and changed plugin references invalidate deletion',async t=>{
 const {root,plan,put}=await setup(t);
 for(const v of ['2.0.0','0.9.0','../data'])await assert.rejects(R.preview(root,v));
 const p=await R.preview(root,'1.0.0');
 await put('data/profiles/web/package.json',{dependencies:{'private-plugin':'1.0.0','shared-plugin':'2.0.0'}});
 await assert.rejects(R.remove(root,p.version,p.token),/重新确认/);
 const state=S.readState(root);state.pending=plan;await S.write(S.statePath(root),state);
 await assert.rejects(R.preview(root,p.version),/待切换/);assert.ok(S.exists(path.join(root,'versions/old-a')));
});
test('interrupted staging restores, committed staging completes on retry',async t=>{
 const {root,old}=await setup(t),dir=path.join(root,'transactions/.version-removal'),src=path.join(root,'versions/old-a');
 for(const committed of [false,true]){
  await S.write(path.join(dir,'journal.json'),{paths:['versions/old-a'],previous:old,committed});
  await fs.rename(src,path.join(dir,'0'));await R.finish(root);
  assert.equal(S.exists(src),!committed);
  assert.equal(S.readState(root).previous,committed?null:old);
 }
});
