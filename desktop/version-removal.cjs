'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const S=require('./environment-store.cjs');
const {safe}=require('./cache-cleanup.cjs');
const semver=require(path.join(S.ROOT,'node/node_modules/npm/node_modules/semver'));
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const journalDir='transactions/.version-removal';

async function entries(root,rel) {
 const dir=S.inside(root,rel);
 if(!S.exists(dir))return [];
 if(!await safe(root,dir))throw Error('无法检查目录引用：'+rel);
 return (await fs.readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
}
async function read(root,rel) {
 const file=S.inside(root,rel);
 if(!await safe(root,file))throw Error('无法安全读取：'+rel);
 return S.json(file);
}
async function records(root,group,file) {
 const rows=[];
 for(const entry of await entries(root,group)){
  if(!uuid.test(entry.name))continue;
  const dir=group+'/'+entry.name;
  if(!S.exists(path.join(root,dir,file)))continue;
  rows.push({dir,id:entry.name,data:await read(root,dir+'/'+file)});
 }
 return rows;
}
function pluginKeys(rows,keys) {
 for(const p of rows||[]){
  const v=p.action==='replace' ? p.targetVersion : p.version;
  if(p.name && semver.valid(v))keys.add(S.digest(p.name+'@'+v));
  if(p.artifact?.key)keys.add(p.artifact.key);
 }
}
async function protectProfile(root,home,keys) {
 const profile=path.join(home,'profiles/web');
 if(!S.exists(path.join(root,profile,'package.json')))return;
 const pkg=await read(root,path.join(profile,'package.json'));
 for(const [name,spec] of Object.entries(pkg.dependencies||{})){
  require('./plugin-resolver.cjs').packageName(name);
  if(semver.valid(spec))keys.add(S.digest(name+'@'+spec));
  const manifest=path.join(profile,'node_modules',name,'package.json');
  if(S.exists(path.join(root,manifest)))pluginKeys([{name,version:(await read(root,manifest)).version}],keys);
 }
}
async function inspect(root,version) {
 if(!semver.valid(version))throw Error('无效版本号');
 const state=S.readState(root),active=S.manifest(root,state.active);
 if(state.trial)throw Error('请先完成当前版本的启动验证或恢复');
 const bundled=await read(root,'node_modules/@deepseek-ai/dsh/package.json');
 if(version===bundled.version || active.runtime.version===version)throw Error('当前版本或内置版本不能删除');
 const pending=state.pending && await read(root,'transactions/'+S.safeId(state.pending)+'/plan.json');
 if(pending?.target.version===version)throw Error('请先取消这个版本的待切换计划');
 if(S.exists(path.join(root,'versions/next.json')) && (await read(root,'versions/next.json')).version===version)
  throw Error('下次启动选定的版本不能删除');
 const paths=[],plugins=[],nodes=[],keptNodes=[],runtimeDirs=[],usedNodes=new Set(),otherRuntimes=['.'];
 const currentNode=S.runtime(root,active.runtime).nodeVersion;
 if(!semver.valid(currentNode))throw Error('无法确定当前环境的 Node 版本');
 for(const e of await entries(root,'versions')){
  const dir='versions/'+e.name;
  if(!S.exists(path.join(root,dir,'ready.json')))continue;
  const info=await read(root,dir+'/ready.json');
  if(!semver.valid(info.version))throw Error('无效的运行包记录：'+dir);
  if(info.version===version){
   if(!/^[a-zA-Z0-9.+-]+$/.test(e.name) || (await read(root,dir+'/node_modules/@deepseek-ai/dsh/package.json')).version!==version)throw Error('运行包身份无法核对：'+dir);
   paths.push(dir);runtimeDirs.push(e.name);
  } else {
   otherRuntimes.push(dir);
   if(info.nodeDirectory)usedNodes.add(path.resolve(root,info.nodeDirectory).toLowerCase());
  }
 }
 if(!runtimeDirs.length)throw Error('此版本没有已下载的运行包');
 const owned=new Set(),shared=new Set(),homes=new Set(['data']),removedEnvs=[],removedSnapshots=[];
 let plans=0;
 for(const [group,file] of [['environments','manifest.json'],['snapshots','manifest.json'],['transactions','plan.json']]){
  for(const row of await records(root,group,file)){
   const d=row.data,ref=d.runtime||d.target;
   if(!ref || !semver.valid(ref.version))throw Error('无法核对版本引用：'+row.dir);
   const removing=ref.version===version;
   pluginKeys(d.plugins||d.changes,removing?owned:shared);
   if(group==='environments' && d.home)homes.add(d.home);
   if(group==='snapshots')homes.add(row.dir+'/home');
   if(!removing)continue;
   if(group==='environments')removedEnvs.push(row.id);
   if(group==='snapshots')removedSnapshots.push(row.id);
   if(group==='transactions')plans++;
   const contents=await entries(root,row.dir);
   // Old-format records can contain unique sessions or configuration. Retire
   // only their index file; never recursively erase a home or a code backup.
   const metadataOnly=contents.every(e=>e.isFile() && (e.name===file || (group==='transactions' && e.name==='journal.json')));
   paths.push(metadataOnly?row.dir:row.dir+'/'+file);
  }
 }
 if(pending && (removedSnapshots.includes(pending.baseSnapshot)||removedEnvs.includes(pending.deployment)))
  throw Error('待切换计划仍引用此版本的恢复点或部署');
 for(const home of homes)await protectProfile(root,home,shared);
 for(const entry of await entries(root,'artifacts/plugins')){
  const key=entry.name;
  if(shared.has(key)||!/^[a-f0-9]{64}$/.test(key))continue;
  const dir='artifacts/plugins/'+key;
  if(!S.exists(path.join(root,dir,'ready.json')))continue;
  const info=await read(root,dir+'/ready.json');
  if(S.digest(info.name+'@'+info.version)!==key)throw Error('插件缓存身份无法核对');
  require('./plugin-resolver.cjs').packageName(info.name);
  async function bundledIn(dirs) {
   for(const runtime of dirs){
    const file=path.join(runtime,'node_modules',info.name,'package.json');
    if(S.exists(path.join(root,file)) && (await read(root,file)).version===info.version)return true;
   }
   return false;
  }
  if(!owned.has(key) && !await bundledIn(runtimeDirs.map(d=>'versions/'+d)))continue;
  if(await bundledIn(otherRuntimes))continue;
  plugins.push(info.name+'@'+info.version);paths.push(dir);
 }
 for(const e of await entries(root,'runtimes/node')){
  if(!semver.valid(e.name) || !e.isDirectory() || !await safe(root,path.join(root,'runtimes/node',e.name,'node.exe')))continue;
  const dir='runtimes/node/'+e.name;
  if(semver.lt(e.name,currentNode) && !usedNodes.has(path.resolve(root,dir).toLowerCase())){
   nodes.push(e.name);paths.push(dir);
  }else keptNodes.push(e.name);
 }
 return {version,paths,runtimeDirs,plugins,nodes,keptNodes,currentNode,removedEnvs,removedSnapshots,plans,
  previous:removedEnvs.includes(state.previous)?state.previous:null,revision:state.revision};
}
async function preview(root,version) {
 const plan=await inspect(root,version);
 return {...plan,token:S.digest(JSON.stringify(plan))};
}
function validItem(p) {
 const parts=p.split('/');
 if(parts[0]==='versions')return parts.length===2 && /^[a-zA-Z0-9.+-]+$/.test(parts[1]) && !['.','..'].includes(parts[1]);
 if(parts[0]==='artifacts')return parts.length===3 && parts[1]==='plugins' && /^[a-f0-9]{64}$/.test(parts[2]);
 if(parts[0]==='runtimes')return parts.length===3 && parts[1]==='node' && !!semver.valid(parts[2]);
 return ['transactions','environments','snapshots'].includes(parts[0]) && uuid.test(parts[1]) &&
  (parts.length===2 || (parts.length===3 && parts[2]===(parts[0]==='transactions'?'plan.json':'manifest.json')));
}
async function finish(root) {
 const dir=path.join(root,journalDir);
 if(!S.exists(dir))return;
 if(!await safe(root,dir))throw Error('删除事务目录异常');
 const file=path.join(dir,'journal.json');
 for(const entry of await fs.readdir(dir,{withFileTypes:true})){
  if(entry.isFile() && /^journal\.json\.[a-f0-9-]{36}\.tmp$/i.test(entry.name))await fs.unlink(path.join(dir,entry.name));
 }
 if(!S.exists(file)){await fs.rmdir(dir);return;}
 const j=await read(root,journalDir+'/journal.json');
 if(!Array.isArray(j.paths)||!j.paths.every(validItem))throw Error('删除事务路径异常');
 if(j.committed && j.previous){
  const state=S.readState(root);
  if(state.previous===j.previous){state.previous=null;state.revision++;await S.write(S.statePath(root),state);}
 }
 for(let i=j.paths.length-1;i>=0;i--){
  const staged=path.join(dir,String(i)),dest=S.inside(root,j.paths[i]);
  if(!S.exists(staged))continue;
  if(!await safe(root,staged))throw Error('删除事务条目异常');
  if(!j.committed){
   if(S.exists(dest)||!await safe(root,path.dirname(dest)))throw Error('无法还原删除事务：'+j.paths[i]);
   await fs.rename(staged,dest);
  }else if(['manifest.json','plan.json'].includes(path.basename(dest))){
   // Preserve provenance alongside retained historical user data.
   if(!await safe(root,path.dirname(dest)))throw Error('历史记录目录异常');
   await fs.rename(staged,path.join(path.dirname(dest),'removed-version-'+path.basename(dest)));
  }else await fs.rm(staged,{recursive:true,force:true,maxRetries:4,retryDelay:200});
 }
 await fs.unlink(file);await fs.rmdir(dir);
}
async function remove(root,version,token) {
 const plan=await preview(root,version);
 if(plan.token!==token)throw Error('版本引用已变化，请重新确认删除范围');
 const dir=path.join(root,journalDir),file=path.join(dir,'journal.json');
 await fs.mkdir(dir);
 const journal={paths:plan.paths,previous:plan.previous,committed:false};
 try{
  await S.write(file,journal);
  for(const [i,rel] of plan.paths.entries()){
   const source=S.inside(root,rel);
   if(!validItem(rel)||!await safe(root,source))throw Error('删除范围异常：'+rel);
   await fs.rename(source,path.join(dir,String(i)));
  }
  await S.write(file,{...journal,committed:true});
 }finally{await finish(root);}
 return {version};
}
module.exports={preview,remove,finish};
