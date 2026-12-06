'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const semver = require(path.join(ROOT, 'node/node_modules/npm/node_modules/semver'));
const STORE = path.join(ROOT, 'versions');
const configFile=process.env.npm_config_userconfig;
const configuredRegistry=configFile&&fs.existsSync(configFile)?fs.readFileSync(configFile,'utf8').match(/^\s*registry\s*=\s*(\S+)/m)?.[1]:null;
const REGISTRY = (process.env.npm_config_registry || configuredRegistry || 'https://registry.npmjs.org').replace(/\/+$/,'');
const PKG = '@deepseek-ai/dsh';
const environments = require('./environment-store.cjs');
const transactions = require('./switch-transaction.cjs');
const manifestPath = dir => path.join(dir, 'node_modules', PKG, 'package.json');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const emit = data => { if (!process.stdout.destroyed) process.stdout.write(JSON.stringify(data) + '\n'); };
process.stdout.on('error', () => {});

function releaseChannel(version) {
  const prerelease = semver.prerelease(version);
  if (!prerelease) return '正式版';
  const name = String(prerelease[0]).toLowerCase();
  if (name === 'alpha') return 'Alpha';
  if (name === 'beta') return 'Beta';
  if (name === 'rc') return 'RC';
  return '预发布 (' + prerelease.join('.') + ')';
}

function catalogue(metadata) {
  const recommended = metadata['dist-tags']?.latest;
  const versions = Object.entries(metadata.versions || {})
    .filter(([v, m]) => semver.valid(v) && !m.deprecated && m.dist?.tarball)
    .sort(([a], [b]) => semver.rcompare(a, b))
    .map(([version, m]) => ({
      version, published: metadata.time?.[version] || '',
      channel: releaseChannel(version), isLatest: version === recommended,
      compatible: !m.engines?.node || semver.satisfies(process.version, m.engines.node),
      node: m.engines?.node || '', integrity: m.dist.integrity || ''
    }));
  return { versions, recommended: versions.some(v => v.version === recommended) ? recommended : null };
}

function shellRelease(current, release) {
  const version = semver.valid(release.tag_name);
  if (!version || release.draft || release.prerelease) throw Error('发布版本信息无效');
  const name = 'DSH-Desktop-Shell-' + version + '-win-x64.zip';
  const asset = release.assets.find(a => a.name === name && a.state === 'uploaded');
  const url = 'https://github.com/NeyaCat/dsh-portable-desktop/releases/download/' + release.tag_name + '/' + name;
  return { version, newer: semver.gt(version,current),
    url: asset?.browser_download_url === url && /^sha256:[a-f0-9]{64}$/i.test(asset.digest) ? url : '',
    digest: asset?.digest || '' };
}

async function fetchCatalogue() {
  let response;
  try { response = await fetch(`${REGISTRY}/@deepseek-ai%2fdsh`, {
    signal: AbortSignal.timeout(25000), headers: { Accept: 'application/json' }
  });
    if (!response.ok) throw new Error(`官方版本源返回 HTTP ${response.status}`);
  } catch { response=await fetch('https://registry.npmmirror.com/@deepseek-ai%2fdsh',{signal:AbortSignal.timeout(25000),headers:{Accept:'application/json'}}); }
  if(!response.ok)throw new Error('版本源与镜像均不可用');
  return catalogue(await require('./download-progress.cjs').readMetadata(response, 'DSH 版本目录'));
}

async function atomicJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  const handle = await fsp.open(temp, 'wx');
  try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync(); }
  finally { await handle.close(); }
  // Same-volume rename means a launcher sees either complete old or complete new data.
  for (let attempt = 0; ; attempt++) {
    try { await fsp.rename(temp, file); break; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 30) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(30 * (attempt + 1), 300)));
    }
  }
}

function resolveRuntime(root = ROOT) {
  const store = path.join(root, 'versions');
  const base = { root, version: readJson(manifestPath(root)).version };
  const selection = path.join(store, 'next.json');
  if (!fs.existsSync(selection)) return base;
  try {
    const state = readJson(selection);
    if (state.directory === 'bundled' && state.version === base.version) return base;
    if (!/^[a-zA-Z0-9.+-]+$/.test(state.directory) || ['.', '..'].includes(state.directory)) throw new Error('目录格式错误');
    const dir = path.join(store, state.directory);
    const ready = readJson(path.join(dir, 'ready.json'));
    if (ready.version !== state.version || readJson(manifestPath(dir)).version !== state.version)
      throw new Error('安装版本校验失败');
    if (!fs.existsSync(path.join(dir, 'node_modules', PKG, 'lib/bin.js'))) throw new Error('入口文件缺失');
    return { root: dir, version: state.version };
  } catch (e) {
    return { ...base, warning: '待启用版本不可用，已回退内置版本：' + e.message };
  }
}

async function acquireLock(root = ROOT) {
  await fsp.mkdir(path.join(root, 'versions'), { recursive: true });
  const id = crypto.createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24);
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error('另一个版本安装任务正在进行，请稍后再试。')));
    server.listen('\\\\.\\pipe\\dsh-version-' + id, resolve);
  });
  return server; // Windows releases the pipe automatically even after a crash.
}

function run(args, cwd, env, log, timeout = 20 * 60 * 1000, executable = process.execPath) {
  return new Promise((resolve, reject) => {
    const options = { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
    const child = ['npm-cli.js','pnpm.cjs'].includes(path.basename(args[0]))
      ? require('./download-progress.cjs').spawnInstaller(args, options, executable) : spawn(executable, args, options);
    let output = '';
    const receive = data => { output = (output + data.toString()).slice(-128000); log?.write(data); };
    child.stdout.on('data', receive); child.stderr.on('data', receive);
    const timer = setTimeout(() => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('error', () => child.kill());
    }, timeout);
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve(output) : reject(new Error(`安装/校验进程退出码 ${code}。请查看 versions/install.log。`));
    });
  });
}

async function validate(dir, version, log, executable = process.execPath) {
  if (readJson(manifestPath(dir)).version !== version) throw new Error('下载后的包版本不匹配');
  const cli = path.join(dir, 'node_modules', PKG, 'lib/bin.js');
  // Validation must not load or migrate the live user's home.
  const env = { ...process.env, DSH_HOME: path.join(dir, '.validation-home'), NO_COLOR: '1' };
  const reported = await run([cli, '--version'], dir, env, log, 60000, executable);
  if (!reported.includes(version)) throw new Error('运行版本校验失败');
  const help = await run([cli, 'web', '--help'], dir, env, log, 90000, executable);
  if (!help.includes('--no-open') || !help.includes('--port'))
    throw new Error('该历史版本不支持此便携窗口所需的启动参数，未切换。');
  await run([cli, '--profile', 'web', '--dump-default-config'], dir, env, log, 90000, executable);
  await smokeRuntime(dir, env.DSH_HOME, executable);
}

// Windows can retain directory handles briefly after process teardown or while
// antivirus/indexing scans a fresh dependency tree. Keep the old selection intact
// until promotion succeeds; never copy over or delete an installed runtime.
async function promoteDirectory(source, target, options = {}) {
  const rename = options.rename || fsp.rename;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const retries = options.retries ?? 30;
  for (let attempt = 0; ; attempt++) {
    try { await rename(source, target); return; }
    catch (error) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      if (attempt >= retries) {
        throw new Error('版本已下载，但安装目录仍被占用（' + error.code + '）。当前版本未改变；请稍后重试，将复用下载文件。', { cause: error });
      }
      if (attempt === 0) await options.onBusy?.();
      await sleep(Math.min(100 * (attempt + 1), 500));
    }
  }
}

// Register immediately after spawn: observing taskkill's exit alone is not
// proof that the target has exited and closed its inherited output handles.
function observeClose(child) {
  return new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function stopValidation(child, closed) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') await new Promise((resolve, reject) => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
      killer.once('close', code => { if(code && child.exitCode===null) child.kill(); resolve(); });
      killer.once('error', error => { try { child.kill(); resolve(); } catch { reject(error); } });
    });
    else child.kill();
  }
  let timer;
  try {
    await Promise.race([closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('验证进程尚未完全退出，未切换版本。请稍后重试。')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function smokeRuntime(dir, home = path.join(dir, '.validation-home'), executable = process.execPath, expected = []) {
  const cli = path.join(dir, 'node_modules', PKG, 'lib/bin.js');
  await fsp.mkdir(home, {recursive:true});
  const temp=path.join(home,'.tmp'), osHome=path.join(home,'os-home');
  await Promise.all([fsp.mkdir(temp,{recursive:true}),fsp.mkdir(osHome,{recursive:true})]);
  const nonce=crypto.randomUUID();
  const marker='DSH_PLUGIN_PROBE_'+nonce+' ';
  const profile=path.join(home,'profiles/web'), manifestFile=path.join(profile,'package.json');
  const observer='dsh-probe-'+nonce, folder=path.join(profile,'node_modules',observer);
  let original;
  if(expected.length) {
    original=await fsp.readFile(manifestFile);
    const manifest=readJson(manifestFile);
    await fsp.mkdir(folder,{recursive:true});
    await fsp.copyFile(path.join(__dirname,'probe-loader.cjs'),path.join(folder,'index.cjs'));
    await atomicJson(path.join(folder,'package.json'),{name:observer,version:'1.0.0',main:'index.cjs',dsh:{bundle:{patch:'./cordis.patch.yml'}}});
    await atomicJson(path.join(folder,'probe.json'),{names:expected,marker});
    await fsp.writeFile(path.join(folder,'cordis.patch.yml'),'- insert:\n    - id: '+observer+'\n      name: '+observer+'\n');
    manifest.dependencies??={};manifest.dependencies[observer]='1.0.0';
    manifest.dsh.profile.bundles.push(observer);
    await atomicJson(manifestFile,manifest);
  }
  const child = spawn(executable, [cli, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TMP:temp,TEMP:temp,TMPDIR:temp,HOME:osHome,USERPROFILE:osHome,APPDATA:osHome,LOCALAPPDATA:osHome,
      NODE_USE_ENV_PROXY:'1', NODE_PATH:path.join(dir,'node_modules'), PATH:path.dirname(executable)+path.delimiter+process.env.PATH, DSH_HOME: home, NO_COLOR: '1' }
  });
  const closed = observeClose(child);
  try {
    let observed=null;
    const details=new Map();
    function owner(moduleName) {
      return expected.find(n=>moduleName===n || moduleName.startsWith(n+'/'));
    }
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('目标版本启动超时'),{startupFailure:true})), 120000);
      const readLines = stream => {
        let failedPackage;
        const lines=require('node:readline').createInterface({input:stream,crlfDelay:Infinity});
        lines.on('line',line=>{
          const pos=line.indexOf(marker);
          if(pos>=0) {
            try { observed=JSON.parse(line.slice(pos+marker.length)); } catch {}
            return;
          }
          if(failedPackage && line.trim())details.set(failedPackage,line.trim().slice(0,300));
          const pkg=line.match(/^\s*Package: (\S+)$/);
          failedPackage=pkg && owner(pkg[1]);
          const diagnostic=line.match(/^\s*[\w@./:-]+ \(([^)]+)\): (.+)/);
          if(diagnostic && owner(diagnostic[1]))details.set(owner(diagnostic[1]),diagnostic[2].slice(0,300));
          const match=line.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S*)/);
          if(match){clearTimeout(timer);resolve(match[1]);}
        });
      };
      readLines(child.stdout);readLines(child.stderr);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(Object.assign(new Error('目标 Web 服务退出（退出码 '+code+'）'),{startupFailure:true,pluginErrors:Object.fromEntries(details)}));
      });
    });
    // The launch URL exchanges its token for a cookie and redirects. Node fetch
    // has no browser cookie jar, so explicitly retain that local session cookie.
    const {Agent,fetch:directFetch} = require(path.join(ROOT,'node/node_modules/npm/node_modules/undici'));
    const agent = new Agent();
    const localFetch = (url, options) => directFetch(url, {...options,dispatcher:agent});
    try {
      let cookie = '';
      let response = await localFetch(url, { signal: AbortSignal.timeout(20000), redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const target = new URL(response.headers.get('location'), url);
        if (target.origin !== new URL(url).origin) throw new Error('启动校验出现非本地重定向。');
        cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
        response = await localFetch(target, { signal: AbortSignal.timeout(20000), headers: { Cookie: cookie }, redirect: 'manual' });
      }
      if (!response.ok || !(await response.text()).toLowerCase().includes('<html'))
        throw new Error('新版本页面验证失败 (HTTP ' + response.status + ', ' + response.headers.get('content-type') + ')。');
      if (expected.length) {
        for(let attempt=0;attempt<20;attempt++) {
          if(child.exitCode!==null)throw Object.assign(Error('目标进程在加载时退出 ('+child.exitCode+')'),{startupFailure:true,pluginErrors:Object.fromEntries(details)});
          if(observed) {
            const failures={};
            for(const name of expected) {
              const rows=observed.filter(row=>row.name===name);
              const bad=rows.find(row=>row.state!==2);
              if(!rows.length)failures[name]=details.get(name)||'加载器未注册此插件的入口';
              else if(bad)failures[name]=bad.reason||details.get(name)||bad.moduleName+'：'+({0:'等待依赖服务',1:'仍在加载',3:'启动失败',4:'已停止',5:'卸载中'}[bad.state]||'入口未能导入');
            }
            if(attempt===19 || (!Object.keys(failures).length && attempt>=2))return failures;
          }
          await new Promise(r=>setTimeout(r,500));
        }
        throw Error('无法读取目标版本加载器的实测结果');
      }
      return {};
    } finally { await agent.close(); }
  } catch(error) {
    if(Object.keys(error.pluginErrors||{}).length)return error.pluginErrors;
    throw error;
  } finally {
    try { await stopValidation(child, closed); } finally {
      if(original) {
        await fsp.writeFile(manifestFile,original);
        await fsp.rm(folder,{recursive:true,force:true,maxRetries:3});
      }
    }
  }
}

function localRuntimes(root = ROOT) {
  const result = new Map(), store = path.join(root, 'versions');
  const directories = ['bundled', ...(fs.existsSync(store) ? fs.readdirSync(store) : [])];
  for (const directory of directories) {
    if (directory.startsWith('.')) continue;
    try {
      const dir = directory === 'bundled' ? root : path.join(store, directory);
      const version = readJson(manifestPath(dir)).version;
      environments.runtime(root, {version, directory});
      if (!result.has(version)) result.set(version, directory);
    } catch { /* Skip incomplete installations. */ }
  }
  return result;
}

async function install(version, stageOnly = false) {
  if (!semver.valid(version)) throw new Error('无效版本号');
  const lock = await acquireLock();
  let log;
  try {
    await require('./version-removal.cjs').finish(ROOT);
    const status = async (phase, message) => {
      await atomicJson(path.join(STORE, 'status.json'), { version, phase, message, pid: process.pid, time: new Date().toISOString() });
      emit({ progress: message });
    };
    let directory = localRuntimes().get(version);
    if (!directory) {
      await status('checking', '本地无此版本，正在核实发行信息…');
      const entry = (await fetchCatalogue()).versions.find(v => v.version === version);
      if (!entry) throw Error('未找到可安装的发行版本');
      const node = await require('./node-pool.cjs').selectNode(ROOT, entry.node, message => emit({progress:message}));
      const executable = node.nodeDirectory ? path.join(ROOT,node.nodeDirectory,'node.exe') : process.execPath;
      // Recover only a previous fully validated staging tree. Revalidate it
      // before publication; partial npm installs are not candidates for reuse.
      let id, staging;
      for (const item of await fsp.readdir(STORE, { withFileTypes: true })) {
        const match = /^\.staging-([0-9a-f-]{36})$/.exec(item.name);
        if (!item.isDirectory() || !match) continue;
        const candidate = path.join(STORE, item.name);
        try {
          const ready = readJson(path.join(candidate, 'ready.json'));
          if (ready.version === version && ready.integrity === entry.integrity &&
              readJson(manifestPath(candidate)).version === version) {
            id = match[1]; staging = candidate; break;
          }
        } catch {}
      }
      log = fs.createWriteStream(path.join(STORE, 'install.log'), { flags: 'a' });
      log.write(`\n${new Date().toISOString()} Installing ${version}\n`);
      if (staging) {
        await status('validating', `复用已下载的 ${version}，重新验证后完成切换…`);
      } else {
        id = crypto.randomUUID(); staging = path.join(process.env.DSH_SWITCH_CACHE || STORE, '.staging-' + id);
        await fsp.mkdir(staging);
        await atomicJson(path.join(staging, 'package.json'), {
          private: true, name: 'dsh-portable-version', version: '1.0.0', dependencies: { [PKG]: version }
        });
        await status('installing', `正在后台下载并安装 ${version}，当前版本不受影响…`);
        const env = { ...process.env, PATH: path.join(ROOT, 'node') + path.delimiter + process.env.PATH,
          npm_config_cache: path.join(process.env.DSH_SWITCH_CACHE || STORE, '.npm-cache'), npm_config_registry: REGISTRY,
          DSH_HOME: path.join(staging, '.validation-home'), NO_COLOR: '1' };
        env.PATH = path.dirname(executable) + path.delimiter + env.PATH;
        await run([path.join(ROOT,'desktop/plugin-tools/node_modules/pnpm/bin/pnpm.cjs'),'install','--prod','--prefer-offline',
          '--node-linker=hoisted','--store-dir',path.join(ROOT,'artifacts/pnpm-store'),'--registry='+REGISTRY],staging,env,log,undefined,executable);
      }
      await status('validating', '安装完成，正在校验版本和启动参数…');
      await validate(staging, version, log, executable);
      directory = version + '-' + id;
      await atomicJson(path.join(staging, 'ready.json'), { version, ...node, integrity: entry.integrity, validatedAt: new Date().toISOString() });
      const destination = path.resolve(STORE, directory);
      await fsp.rm(path.join(staging,'.validation-home'),{recursive:true,force:true});
      if (![STORE, process.env.DSH_SWITCH_CACHE].includes(path.dirname(path.resolve(staging))) || path.dirname(destination) !== STORE)
        throw new Error('安装目录不在便携版本目录内，已停止切换。');
      await promoteDirectory(staging, destination, {
        onBusy: () => status('finalizing', '验证已通过，正在等待 Windows 释放安装目录，完成后自动切换…')
      });
    }
    if (!stageOnly) await atomicJson(path.join(STORE, 'next.json'), { version, directory, selectedAt: new Date().toISOString() });
    await status('ready', stageOnly ? '安装验证通过，未更改下次启动版本。' : `${version} 已就绪，下次启动生效。`);
    return { version, directory, stagedOnly: stageOnly };
  } catch (error) {
    await atomicJson(path.join(STORE, 'status.json'), { version, phase: 'failed', message: error.message, time: new Date().toISOString() });
    throw error;
  } finally {
    log?.end();
    lock.close();
  }
}

async function main() {
  const progress = message => emit({ progress: message });
  const initialize = async initial => environments.bootstrap(ROOT, initial || resolveRuntime());
  const exclusive = async (fn, initial) => {
    let lock;
    for(let attempt=0;;attempt++) {
      try { lock=await acquireLock();break; }
      catch(error) {
        if(!['boot','healthy','environments'].includes(process.argv[2]) || attempt>=30)throw error;
        await new Promise(resolve=>setTimeout(resolve,150));
      }
    }
    try { await require('./version-removal.cjs').finish(ROOT);await initialize(initial);return await fn(); } finally { lock.close(); }
  };
  switch (process.argv[2]) {
    case 'shell-release': {
      const current = process.argv[3];
      if (!semver.valid(current)) throw Error('无法识别当前桌面软件版本');
      const response = await fetch('https://api.github.com/repos/NeyaCat/dsh-portable-desktop/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DSH-Portable-Desktop' },
        signal: AbortSignal.timeout(25000)
      });
      if (!response.ok) throw Error('GitHub Releases 返回 HTTP ' + response.status);
      return shellRelease(current, await response.json());
    }
    case 'local-catalog': return {versions:[...localRuntimes()].map(([version,directory])=>({version,compatible:true,local:true,removable:directory!=='bundled',channel:releaseChannel(version)})),selected:environments.resolve(ROOT,true)||resolveRuntime()};
    case 'catalog': {
      const local = localRuntimes();
      let data;
      try { data = await fetchCatalogue(); } catch(error) { if (!local.size) throw error; data={versions:[],recommended:null}; }
      for(const row of data.versions) { row.local=local.has(row.version); row.removable=row.local && local.get(row.version)!=='bundled'; row.compatible=true; }
      for(const version of local.keys()) if(!data.versions.some(row=>row.version===version))
        data.versions.push({version,local:true,removable:local.get(version)!=='bundled',compatible:true,channel:releaseChannel(version)});
      const selected = environments.resolve(ROOT, true) || resolveRuntime();
      const running = process.argv[3] || selected.version;
      return { ...data, selected, updateAvailable: !!data.recommended && !!semver.valid(running) && semver.gt(data.recommended, running) };
    }
    case 'resolve': return environments.resolve(ROOT, true) || resolveRuntime();
    case 'required-status': {
      const active=environments.resolve(ROOT) || {...resolveRuntime(),home:path.join(ROOT,'data')};
      return require('./first-run.cjs').requiredState(ROOT,active.home,active);
    }
    case 'boot': {
      const state=environments.readState(ROOT);
      const initial=state?null:await require('./first-run.cjs').initialRuntime(ROOT,resolveRuntime(),{catalogue:async()=>{const data=await fetchCatalogue();return {...data,versions:data.versions.map(row=>({...row,compatible:true}))};},install},progress);
      // A long download must not prevent launching the already healthy environment.
      if(state && !state.pending && !state.trial) {
        const active=environments.resolve(ROOT);
        await require('./plugin-resolver.cjs').relocateInstaller(active.home,ROOT);return active;
      }
      return exclusive(async () => {
      const state=environments.readState(ROOT);
      if(state.pending && !state.trial) {
        const folder=path.join(ROOT,'transactions',environments.safeId(state.pending));
        const pending=readJson(path.join(folder,'plan.json'));
        if(pending.schemaVersion===2 && !pending.verified && !pending.deployment && readJson(path.join(folder,'journal.json')).phase==='prepared') {
          await transactions.cancel(ROOT);
          const current=environments.resolve(ROOT);
          await require('./plugin-resolver.cjs').relocateInstaller(current.home,ROOT);
          return {...current,warning:'旧外壳准备的计划尚未试启动，已继续使用原版本。请在版本管理重新分析。'};
        }
      }
      const active=await transactions.activate(ROOT,progress);
      await require('./plugin-resolver.cjs').relocateInstaller(active.home,ROOT);
      return active;
      },initial);
    }
    case 'environments': return exclusive(() => transactions.list(ROOT));
    case 'prepare': return exclusive(() => transactions.prepare(ROOT, process.argv[3], progress,process.argv[4]==='fresh'));
    case 'healthy': return exclusive(() => transactions.healthy(ROOT, process.argv[3]));
    case 'recover': return exclusive(() => {
      const state=environments.readState(ROOT);
      if(!state.trial && !state.pending && state.previous) return transactions.openEnvironment(ROOT,state.previous,smokeRuntime,progress);
      return transactions.recover(ROOT);
    });
    case 'open-environment': return exclusive(() => transactions.openEnvironment(ROOT,process.argv[3],smokeRuntime,progress));
    case 'cancel': return exclusive(() => transactions.cancel(ROOT));
    case 'remove-preview': return exclusive(() => require('./version-removal.cjs').preview(ROOT,process.argv[3]));
    case 'remove-version': return exclusive(() => require('./version-removal.cjs').remove(ROOT,process.argv[3],process.argv[4]));
    case 'cleanup-preview': return exclusive(() => require('./environment-cleanup.cjs').preview(ROOT));
    case 'cleanup': return exclusive(() => require('./environment-cleanup.cjs').clean(ROOT,process.argv[3]));
    case 'pin': return exclusive(() => transactions.setPolicy(ROOT,process.argv[3],process.argv[4]==='true'));
    case 'restore': return exclusive(async () => {
      const snapshot=readJson(path.join(ROOT,'snapshots',environments.safeId(process.argv[3]),'manifest.json'));
      return transactions.analyze(ROOT,snapshot.runtime,{snapshot:snapshot.id,mode:process.argv[4],probe:smokeRuntime},progress);
    });
    case 'install': {
      const target=await install(process.argv[3],true);
      if(process.argv.includes('--stage-only')) return target;
      return exclusive(() => transactions.analyze(ROOT,{version:target.version,directory:target.directory},{probe:smokeRuntime},progress));
    }
    default: throw new Error('Unknown updater command');
  }
}
module.exports = { localRuntimes, shellRelease, catalogue, atomicJson, resolveRuntime, acquireLock, smokeRuntime, promoteDirectory, observeClose, stopValidation };
async function start() {
  if (process.env.DSH_SWITCH_CACHE) {
    // The window releases this gate only after assigning the worker to its job.
    let signal = '';
    for await (const chunk of process.stdin) signal += chunk;
    if (signal.trim() !== 'start') throw Error('版本管理窗口已关闭');
  }
  return main();
}
if (require.main === module) start().then(result => emit({ result })).catch(error => { emit({ error: error.message }); process.exitCode = 1; });
