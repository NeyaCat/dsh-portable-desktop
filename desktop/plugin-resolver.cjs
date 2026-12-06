'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const S = require('./environment-store.cjs');
const proxy=process.env.HTTPS_PROXY||process.env.HTTP_PROXY||process.env.npm_config_https_proxy;
if(proxy){const {ProxyAgent,setGlobalDispatcher}=require(path.join(S.ROOT,'node/node_modules/npm/node_modules/undici'));setGlobalDispatcher(new ProxyAgent(proxy));}
const semver = require(path.join(S.ROOT, 'node/node_modules/npm/node_modules/semver'));
const yaml = require(path.join(S.ROOT, 'node_modules/yaml'));
function packageName(name) {
  if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) || name.includes('..')) throw Error('无效插件名称');
  return name;
}
function patchIds(folder) {
  const pkg = S.json(path.join(folder, 'package.json'));
  const file = pkg.dsh?.bundle?.patch;
  if (!file) return [];
  const document = yaml.parse(fs.readFileSync(S.inside(folder, file), 'utf8'),{logLevel:'silent'});
  const ids = [];
  function visit(rows) {
    if (!Array.isArray(rows)) return;
    for (const row of rows) { if (!row || typeof row !== 'object') continue; if (row.id) ids.push(row.id); visit(row.insert); }
  }
  visit(document); return ids;
}
async function inventory(home, previous = []) {
  const profile = path.join(home, 'profiles/web'), file = path.join(profile, 'package.json');
  if (!S.exists(file)) return { plugins: [], fingerprint: S.digest('empty'), profile, manifest: {private:true, dependencies:{}, dsh:{profile:{bundles:[]}}} };
  const manifest = S.json(file), plugins = [], rows = S.exists(path.join(profile,'cordis.patch.yml')) ? yaml.parse(fs.readFileSync(path.join(profile,'cordis.patch.yml'),'utf8'),{logLevel:'silent'}) : [];
  for (const [name, spec] of Object.entries(manifest.dependencies || {}).sort()) {
    packageName(name);
    const folder = path.join(profile, 'node_modules', name), packageFile = path.join(folder, 'package.json');
    if (!S.exists(packageFile)) { plugins.push({name, spec, missing:true, enabled:false}); continue; }
    const pkg = S.json(packageFile);
    const content = await S.treeHash(folder);
    const ids = patchIds(folder);
    const was = previous.find(p => p.name === name);
    const composed = (manifest.dsh?.profile?.bundles || []).includes(name);
    const userDisabled = Array.isArray(rows) && rows.some(row => row?.disabled === true && ids.includes(row.id));
    const managedDisable=was?.action==='suspend' || was?.managedDisable===true;
    const suspended = !!was?.suspended && !composed && (!userDisabled || managedDisable);
    plugins.push({name, spec, version:pkg.version, hash:content.hash, bytes:content.bytes, ids,
      enabled: suspended ? was.enabled : composed && !userDisabled, composed, userDisabled, suspended, managedDisable:suspended && managedDisable,
      peers:pkg.peerDependencies || {}, engines:pkg.engines || {}, dependencies:pkg.dependencies || {},
      hasPluginSurface:!!pkg.dsh, source:/^(github:|git\+|https?:.*\.git|[^@\s]+\/[^@\s]+#)/.test(spec) ? 'git' : 'npm'});
  }
  // Include loader selection and dependency pins; config values are finalized at snapshot time.
  const fingerprint = S.digest(JSON.stringify({plugins:plugins.map(p=>({name:p.name,spec:p.spec,version:p.version,hash:p.hash,enabled:p.enabled,composed:p.composed,missing:p.missing})), bundles:manifest.dsh?.profile?.bundles,
    disabled:(Array.isArray(rows)?rows:[]).filter(r=>r?.disabled!==undefined).map(r=>({id:r.id,disabled:r.disabled}))}));
  return { plugins, fingerprint, profile, manifest };
}
function compatibility(pkg, target) {
  if (pkg.engines?.node && !semver.satisfies(target.nodeVersion || process.version, pkg.engines.node)) return {ok:false, reason:'Node 要求不满足'};
  const hostVersion=target.version || S.json(path.join(target.root,'node_modules/@deepseek-ai/dsh/package.json')).version;
  if(Object.hasOwn(pkg.engines||{},'dsh')) {
    const range=pkg.engines.dsh;
    return typeof range==='string'&&!!range.trim()&&semver.satisfies(hostVersion,range,{includePrerelease:true})
      ?{ok:true,reason:'宿主 engines.dsh 声明通过；业务功能未验证'}:{ok:false,reason:'engines.dsh 要求 '+String(range)+'，目标为 '+hostVersion};
  }
  for (const [name, range] of Object.entries(pkg.peerDependencies || pkg.peers || {})) {
    if (!name.startsWith('@deepseek-ai/')) continue;
    if(name==='@deepseek-ai/dsh'||name.startsWith('@deepseek-ai/dsh-')) {
      const normalized=['workspace:^','workspace:~','workspace:*'].includes(range)?hostVersion:range;
      if(!semver.validRange(normalized)||!semver.satisfies(hostVersion,normalized,{includePrerelease:true}))return {ok:false,reason:name+' 要求 '+range+'，目标为 '+hostVersion};
      continue;
    }
    const peerPath = path.join(target.root,'node_modules',name,'package.json');
    if (!S.exists(peerPath)) {
      // Browser-only packages may not ship standalone manifests; an unconstrained
      // peer is not enough evidence to block, and still needs frontend validation.
      if (range === '*' || pkg.peerDependenciesMeta?.[name]?.optional) continue;
      return {ok:false, reason:'宿主未提供依赖 '+name};
    }
    const actual=S.json(peerPath).version;
    if (!semver.validRange(range) || !semver.satisfies(actual,range,{includePrerelease:range==='*'})) return {ok:false, reason:name+' 要求 '+range+'，目标为 '+actual};
  }
  return {ok:true, reason:'声明范围通过；业务功能未验证'};
}
async function metadata(root, name) {
  const file=path.join(root,'artifacts/metadata',S.digest(name)+'.json');
  if(S.exists(file) && Date.now()-fs.statSync(file).mtimeMs<86400000) return S.json(file).data;
  try {
    let response;
    try { response=await fetch('https://registry.npmjs.org/'+encodeURIComponent(name),{signal:AbortSignal.timeout(20000)}); if(!response.ok)throw Error('HTTP '+response.status); }
    catch { response=await fetch('https://registry.npmmirror.com/'+encodeURIComponent(name),{signal:AbortSignal.timeout(20000)}); }
    if(!response.ok) throw Error('HTTP '+response.status);
    const data=await require('./download-progress.cjs').readMetadata(response,name+' 版本资料'); await S.write(file,{fetchedAt:new Date().toISOString(),data}); return data;
  } catch(error) {
    if(S.exists(file)) return S.json(file).data;
    throw Error('无法取得 '+name+' 的版本资料（未将网络错误视为不兼容）');
  }
}
function runNode(root,args,cwd) {
  return new Promise((resolve,reject)=>{
    const child=require('./download-progress.cjs').spawnInstaller(args,{cwd,windowsHide:true,env:{...process.env,npm_config_userconfig:process.env.npm_config_userconfig||path.join(root,'data/profiles/web/.npmrc'),PATH:path.join(root,'node')+path.delimiter+process.env.PATH},stdio:['ignore','pipe','pipe']});
    let output=''; const receive=b=>{output=(output+b).slice(-6000);};child.stdout.on('data',receive);child.stderr.on('data',receive);
    const timer=setTimeout(()=>{const kill=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});kill.on('error',()=>child.kill());},600000);
    child.on('error',error=>{clearTimeout(timer);reject(error);}); child.on('close',code=>{
      clearTimeout(timer);
      const diagnostic=output.match(/\bERR_PNPM_[A-Z0-9_]+\b/)?.[0];
      if(code===0)resolve();else reject(Error('插件依赖安装失败（'+(diagnostic || '退出码 '+code)+'）'));
    });
  });
}
async function importLegacyStore(profile,store) {
  const old=path.join(profile,'.pnpm-store');
  if(!S.exists(old) || (await fs.promises.lstat(old)).isSymbolicLink())return;
  await fs.promises.mkdir(path.dirname(store),{recursive:true});
  if(!S.exists(store)) {
    try {await fs.promises.rename(old,store);return;}
    catch(error){if(!['EPERM','EBUSY','EEXIST','ENOTEMPTY','EXDEV'].includes(error.code))throw error;}
  }
  // Merge without overwriting newer indexes. The old store can be reclaimed
  // by cache cleanup after successful import.
  await S.walk(old,async(relative,st,link)=>{
    if(link)return;
    const target=S.inside(store,relative);
    if(st.isDirectory()){await fs.promises.mkdir(target,{recursive:true});return;}
    if(!st.isFile() || S.exists(target))return;
    const source=S.inside(old,relative);
    try {await fs.promises.link(source,target);}
    catch(error){
      if(error.code==='EEXIST')return;
      await fs.promises.copyFile(source,target,fs.constants.COPYFILE_EXCL);
    }
  },relative=>relative.split(path.sep).includes('projects'));
}
async function relocateInstaller(home, root) {
  const profile=path.join(home,'profiles/web');
  if(!S.exists(path.join(profile,'package.json')))return;
  const workspace=path.join(profile,'pnpm-workspace.yaml');
  const config=S.exists(workspace)?yaml.parseDocument(fs.readFileSync(workspace,'utf8')):new yaml.Document({packages:['.']});
  const store=root?path.join(root,'artifacts/pnpm-store'):path.join(profile,'.pnpm-store');
  if(root && config.get('storeDir')!==path.relative(profile,store))await importLegacyStore(profile,store);
  config.set('storeDir',path.relative(profile,store));config.set('autoInstallPeers',false);config.set('nodeLinker','hoisted');
  await fs.promises.writeFile(workspace,config.toString());
  const modules=path.join(profile,'node_modules/.modules.yaml');
  if(S.exists(modules)) {
    const meta=yaml.parseDocument(fs.readFileSync(modules,'utf8'));
    meta.set('storeDir',path.join(store,'v10'));
    meta.set('virtualStoreDir',path.join(profile,'node_modules/.pnpm'));
    await fs.promises.writeFile(modules,meta.toString());
  }
}
// Import an installed npm plugin before replacing it. Preserve the hoisted layout
// so two transitive versions keep the same resolution order as the live profile.
async function cacheInstalled(root,profile,item) {
  if(item.source!=='npm' || !semver.valid(item.version))return;
  const key=S.digest(item.name+'@'+item.version), parent=path.join(root,'artifacts/plugins');
  const destination=path.join(parent,key);
  if(S.exists(path.join(destination,'ready.json')))return;
  const modules=path.join(profile,'node_modules');
  const source=path.join(modules,packageName(item.name));
  const lockFile=path.join(profile,'pnpm-lock.yaml');
  const lock=S.exists(lockFile)?yaml.parse(await fs.promises.readFile(lockFile,'utf8')):null;
  if(!lock?.importers?.['.']?.dependencies?.[item.name])return;
  await fs.promises.mkdir(parent,{recursive:true});
  const stage=await fs.promises.mkdtemp(path.join(parent,'.import-'));
  const visited=new Set();
  async function collect(folder) {
    if(visited.has(folder))return;
    visited.add(folder);
    const dest=S.inside(stage,path.relative(profile,folder));
    if(!S.exists(dest))await S.copyTree(folder,dest);
    const pkg=S.json(path.join(folder,'package.json'));
    for(const name of Object.keys({...pkg.dependencies,...pkg.optionalDependencies,...pkg.peerDependencies})) {
      packageName(name);
      let at=folder;
      while(at===profile || at.startsWith(profile+path.sep)) {
        const candidate=path.join(at,'node_modules',name);
        if(S.exists(path.join(candidate,'package.json'))) {await collect(candidate);break;}
        at=path.dirname(at);
      }
    }
  }
  try {
    await collect(source);
    await fs.promises.copyFile(lockFile,path.join(stage,'pnpm-lock.yaml'));
    const info={name:item.name,version:item.version,...await S.treeHash(path.join(stage,'node_modules')),createdAt:new Date().toISOString()};
    await S.write(path.join(stage,'ready.json'),info);
    if(!S.exists(destination))await fs.promises.rename(stage,destination);
  } finally {await fs.promises.rm(stage,{recursive:true,force:true});}
}
async function artifact(root,name,version,progress) {
  const key=S.digest(name+'@'+version), destination=path.join(root,'artifacts/plugins',key);
  const session=process.env.DSH_SWITCH_CACHE;
  const folder=session ? path.join(session,key) : destination;
  const ready=path.join(destination,'ready.json');
  if(S.exists(ready)) {
    const info=S.json(ready);
    if((await S.treeHash(path.join(destination,'node_modules'))).hash===info.hash) return {key,...info};
    throw Error('缓存插件制品校验失败：'+name+'，请保留现场并重新下载到新制品目录');
  }
  // Old installers may have left a partial tree. Move it under session
  // cleanup while holding the transaction lock, before publishing a new one.
  if(session && S.exists(destination))
    await fs.promises.rename(destination,path.join(session,'partial-'+S.id()));
  await S.write(path.join(folder,'package.json'),{private:true,dependencies:{[name]:version}});
  progress('正在准备插件 '+name+' '+version+'…');
  const storeDir=path.join(root,'artifacts/pnpm-store');
  const pnpm=path.join(root,'desktop/plugin-tools/node_modules/pnpm/bin/pnpm.cjs');
  if(!S.exists(pnpm)) throw Error('缺少内置插件安装工具 pnpm');
  try { await runNode(root,[pnpm,'install','--prefer-offline','--store-dir',storeDir,'--config.auto-install-peers=false','--node-linker=hoisted','--ignore-scripts','--registry=https://registry.npmjs.org'],folder); }
  catch(error) { progress('直连下载失败，正在使用镜像重试 '+name+'…'); await runNode(root,[pnpm,'install','--prefer-offline','--store-dir',storeDir,'--config.auto-install-peers=false','--node-linker=hoisted','--ignore-scripts','--registry=https://registry.npmmirror.com'],folder); }
  progress('正在校验插件 '+name+' '+version+'…');
  const pkg=S.json(path.join(folder,'node_modules',name,'package.json'));
  if(pkg.version!==version) throw Error('插件版本校验失败');
  // Build scripts are deliberately not executed in the background with user credentials.
  const lock=yaml.parse(fs.readFileSync(path.join(folder,'pnpm-lock.yaml'),'utf8'));
  if(Object.values(lock.packages||{}).some(p=>p.requiresBuild) || pkg.scripts?.install || pkg.scripts?.postinstall || pkg.gypfile)
    throw Error('插件需要安装脚本，不能作为已验证制品自动启用：'+name);
  const info={name,version,...await S.treeHash(path.join(folder,'node_modules')),createdAt:new Date().toISOString()};
  await S.write(path.join(folder,'ready.json'),info);
  if(session) {
    await fs.promises.mkdir(path.dirname(destination),{recursive:true});
    await fs.promises.rename(folder,destination);
  }
  return {key,...info};
}
async function planPlugins(root, current, target, options={}, progress=()=>{}) {
  const changes=[];
  for(const plugin of current.plugins) {
    if(plugin.missing && options.reportMissing) {
      changes.push({...plugin,ids:[],action:'suspend',suspended:true,reason:'安装目录缺失，无法试启动；保留依赖声明和配置'});
      continue;
    }
    if(plugin.missing) throw Error('插件安装目录缺失：'+plugin.name+'。不能把文件缺失推断为用户卸载，请先修复或通过插件管理卸载。');
    if(!plugin.hasPluginSurface) {changes.push({...plugin,action:'keep',reason:'普通依赖随环境保留'});continue;}
    if(!plugin.enabled) {changes.push({...plugin,action:'disabled',reason:'保留用户禁用状态'});continue;}
    const verdict=compatibility(plugin,target);
    const desired=options.versions?.find(p=>p.name===plugin.name)?.version;
    function eligible(version) {
      if(!semver.valid(version) || version==='0.0.0-stage')return false;
      if(desired)return version===desired;
      return semver.gt(version,plugin.version) &&
        (!semver.prerelease(version) || !!semver.prerelease(plugin.version));
    }
    if(verdict.ok && !options.checkUpdates && (!desired || desired===plugin.version)) {changes.push({...plugin,action:'keep',suspended:false,reason:verdict.reason});continue;}
    let replacement=null, failure=verdict.reason, checkedUpdates=false;
    const policy=options.policies?.[plugin.name];
    if(plugin.source==='npm' && !policy?.pinned) {
      try {
        const cachedDir=path.join(root,'artifacts/plugins');
        const locals=[];
        if(S.exists(cachedDir)) for(const key of await fs.promises.readdir(cachedDir)) {
          const ready=path.join(cachedDir,key,'ready.json');
          if(!S.exists(ready))continue;
          const info=S.json(ready);
          if(info.name!==plugin.name || key!==S.digest(info.name+'@'+info.version) || !eligible(info.version))continue;
          const pkg=S.json(path.join(cachedDir,key,'node_modules',plugin.name,'package.json'));
          if(compatibility(pkg,target).ok)locals.push(pkg);
        }
        locals.sort((a,b)=>semver.rcompare(a.version,b.version));
        if(locals.length && (!verdict.ok || desired)) {
          const pkg=locals[0];
          changes.push({...plugin,action:'replace',targetVersion:pkg.version,targetPeers:pkg.peerDependencies||{},suspended:false,reason:'复用本地兼容插件'});
          continue;
        }
        progress('正在检查插件 '+plugin.name+' 的版本资料…');
        const meta=await metadata(root,plugin.name); checkedUpdates=true;
        const candidates=Object.entries(meta.versions||{}).filter(([v,m])=>eligible(v)&&!m.deprecated&&m.dist?.integrity&&m.dist?.tarball&&compatibility(m,target).ok)
          .sort(([a],[b])=>semver.rcompare(a,b));
        for(const [version,pkg] of candidates) {
          if(Object.keys(pkg.dependencies||{}).some(n=>n.startsWith('@deepseek-ai/'))) continue;
          replacement={version,peers:pkg.peerDependencies||{}}; break;
        }
      } catch(error) {failure=error.message;}
    }
    const recordedVersion=options.versions?.find(p=>p.name===plugin.name)?.version;
    if(recordedVersion && recordedVersion!==plugin.version && !replacement) {
      changes.push({...plugin,action:'suspend',suspended:true,reason:'恢复点指定插件版本不可用或不兼容；配置保留，未改装其他版本'});continue;
    }
    if(verdict.ok && (!replacement || replacement.version===plugin.version)) {
      changes.push({...plugin,action:'keep',suspended:false,reason:checkedUpdates?'已检查更新；复用兼容的相同插件版本':'版本兼容；未取得更新资料或已固定版本，保留当前插件'});continue;
    }
    if(replacement) {
      changes.push({...plugin,action:'replace',targetVersion:replacement.version,targetPeers:replacement.peers,reason:verdict.reason+'；找到声明兼容版本',suspended:false});
    } else changes.push({...plugin,action:'suspend',suspended:true,reason:failure+(policy?.pinned?'；已固定版本':'')});
  }
  return enforceGraph(changes);
}
function enforceGraph(changes) {
  for(const plugin of changes) if(plugin.dependencyAction) {
    plugin.action=plugin.dependencyAction;plugin.reason=plugin.dependencyReason;plugin.suspended=false;
    delete plugin.dependencyAction;delete plugin.dependencyReason;
  }
  // Re-evaluate after rollback defaults or an explicit fresh-configuration choice.
  for(let pass=0;pass<changes.length;pass++) {
    let changed=false;
    for(const plugin of changes) {
      if(!['keep','replace'].includes(plugin.action)||!plugin.hasPluginSurface)continue;
      for(const [name,range] of Object.entries(plugin.targetPeers||plugin.peers||{})) {
        const peer=changes.find(p=>p.name===name);if(!peer)continue;
        if(['suspend','disabled'].includes(peer.action)||!semver.satisfies(peer.targetVersion||peer.version,range,{includePrerelease:true})) {
          plugin.dependencyAction=plugin.action;plugin.dependencyReason=plugin.reason;
          plugin.action='suspend';plugin.suspended=true;plugin.reason='插件依赖冲突：'+name+' '+range;changed=true;break;
        }
      }
    }
    if(!changed)break;
  }
  return changes;
}

async function applyPlugins(root,home,changes) {
  const profile=path.join(home,'profiles/web'), file=path.join(profile,'package.json');
  const pkg=S.json(file), bundles=new Set(pkg.dsh?.profile?.bundles||[]);
  const lockFile=path.join(profile,'pnpm-lock.yaml');
  let lock=S.exists(lockFile)?yaml.parse(fs.readFileSync(lockFile,'utf8')):null;
  const patchFile=path.join(profile,'cordis.patch.yml');
  const patch=S.exists(patchFile)?yaml.parseDocument(fs.readFileSync(patchFile,'utf8')):new yaml.Document([]);
  for(const item of changes) {
    if(['suspend','disabled'].includes(item.action)) bundles.delete(item.name);
    else if(item.enabled) bundles.add(item.name);
    // A rollback can restore an older disabled flag. Reconcile only the control
    // field, preserving the snapshot's configuration and unknown YAML tags.
    if(yaml.isSeq(patch.contents)) for(const row of patch.contents.items) {
      if(!yaml.isMap(row) || (!item.ids.includes(row.get('id')) && row.get('name')!==item.name)) continue;
      if(!item.enabled || item.action==='suspend') row.set('disabled',true);
      else row.delete('disabled');
    }
    if(item.action!=='replace') continue;
    const source=path.join(root,'artifacts/plugins',item.artifact.key);
    const info=S.json(path.join(source,'ready.json'));
    if((await S.treeHash(path.join(source,'node_modules'))).hash!==info.hash) throw Error('插件制品在准备后被修改');
    const destination=path.join(profile,'node_modules',packageName(item.name));
    // Preserve the replaced tree inside the candidate, outside node resolution.
    if(S.exists(destination)) {
      const saved=path.join(home,'.portable-retired',S.digest(item.name)+'-'+S.id());
      await fs.promises.mkdir(path.dirname(saved),{recursive:true});await fs.promises.rename(destination,saved);
    }
    await S.copyTree(path.join(source,'node_modules',item.name),destination);
    // Nested dependency tree prevents a newer library from changing unrelated plugins.
    const local=path.join(destination,'node_modules');
    if(!S.exists(local)) await fs.promises.mkdir(local);
    for(const name of await fs.promises.readdir(path.join(source,'node_modules'))) {
      if(name.startsWith('.')) continue;
      if(name.startsWith('@')) {
        for(const child of await fs.promises.readdir(path.join(source,'node_modules',name))) {
          const full=name+'/'+child; if(full===item.name || S.exists(path.join(local,full))) continue;
          await S.copyTree(path.join(source,'node_modules',full),path.join(local,full));
        }
      } else if(name!==item.name && !S.exists(path.join(local,name))) await S.copyTree(path.join(source,'node_modules',name),path.join(local,name));
    }
    pkg.dependencies[item.name]=item.targetVersion;
    if(lock) {
      const next=yaml.parse(fs.readFileSync(path.join(source,'pnpm-lock.yaml'),'utf8'));
      lock.importers['.'].dependencies[item.name]=next.importers['.'].dependencies[item.name];
      Object.assign(lock.packages,next.packages);Object.assign(lock.snapshots,next.snapshots);
    }
  }
  pkg.dsh ??={};pkg.dsh.profile??={};pkg.dsh.profile.bundles=[...bundles];
  await S.write(file,pkg);
  if(yaml.isSeq(patch.contents)) await fs.promises.writeFile(patchFile,patch.toString());
  if(lock) await fs.promises.writeFile(lockFile,yaml.stringify(lock));
}
async function restoreControls(live, backup, changes) {
  const file=path.join(live,'cordis.patch.yml');
  if(!S.exists(file)||!S.exists(backup)) return;
  const prior=yaml.parse(fs.readFileSync(backup,'utf8'),{logLevel:'silent'});
  const current=yaml.parseDocument(fs.readFileSync(file,'utf8'));
  const ids=new Set(changes.flatMap(item=>item.ids||[]));
  if(!Array.isArray(prior)||!yaml.isSeq(current.contents))return;
  for(const row of current.contents.items) {
    if(!yaml.isMap(row)||(!ids.has(row.get('id'))&&!changes.some(p=>p.name===row.get('name'))))continue;
    const old=prior.find(r=>r?.id===row.get('id'));
    if(old && Object.hasOwn(old,'disabled'))row.set('disabled',old.disabled);
    else row.delete('disabled');
  }
  await fs.promises.writeFile(file,current.toString());
}
module.exports={cacheInstalled,restoreControls,inventory,compatibility,planPlugins,artifact,applyPlugins,packageName,relocateInstaller,enforceGraph};
