'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const S = require('./environment-store.cjs');
const semver = require(path.join(S.ROOT, 'node/node_modules/npm/node_modules/semver'));

async function selectNode(root, range, progress) {
  if (!range || semver.satisfies(process.version, range)) return { nodeVersion: process.version };
  if (!semver.validRange(range)) throw Error('无法识别 Node 版本要求：' + range);
  const pool = path.join(root, 'runtimes/node');
  await fs.promises.mkdir(pool, {recursive:true});
  const executable = v => path.join(pool, v, 'node.exe');
  const available = (await fs.promises.readdir(pool)).filter(v => semver.valid(v) && fs.existsSync(executable(v)));
  let version = semver.maxSatisfying(available, range);
  if (!version) {
    const fetchNode = async file => {
      const r = await fetch('https://nodejs.org/dist/' + file, {signal:AbortSignal.timeout(180000)});
      if (!r.ok) throw Error('下载便携 Node 失败：HTTP ' + r.status);
      return r;
    };
    const releases = await (await fetchNode('index.json')).json();
    version = semver.maxSatisfying(releases.filter(r => r.files.includes('win-x64-exe')).map(r => r.version), range);
    if (!version) throw Error('未找到符合 ' + range + ' 的 Windows x64 Node');
    progress('正在安装共享 Node ' + version);
    const sums = await (await fetchNode(version + '/SHASUMS256.txt')).text();
    const expected = sums.match(/^([0-9a-f]{64})\s+win-x64\/node\.exe\r?$/m)?.[1];
    if (!expected) throw Error('未找到 Node 官方校验值');
    const temp = await fs.promises.mkdtemp(path.join(pool, '.install-'));
    try {
      const file = path.join(temp,'node.exe');
      const relative = version + '/win-x64/node.exe';
      const sources = ['https://nodejs.org/dist/','https://registry.npmmirror.com/-/binary/node/'];
      for (const [index,base] of sources.entries()) {
        const controller = new AbortController();
        let timer, received=0, lastReport=0;
        const reset = () => {
          clearTimeout(timer);
          timer=setTimeout(()=>controller.abort(Error('Node 下载长时间没有进度')),30000);
        };
        try {
          reset();
          const response=await fetch(base+relative,{signal:controller.signal});
          if(!response.ok)throw Error('Node 下载返回 HTTP '+response.status);
          const hash=crypto.createHash('sha256');
          await pipeline(response.body,async function* (source) {
            for await(const chunk of source) {
              reset();hash.update(chunk);received+=chunk.length;
              if(Date.now()-lastReport>1500) {
                progress('正在下载共享 Node '+version+' · '+(received/1048576).toFixed(1)+' MiB');
                lastReport=Date.now();
              }
              yield chunk;
            }
          },fs.createWriteStream(file));
          if(hash.digest('hex')!==expected)throw Error('Node 下载校验失败');
          break;
        } catch(error) {
          if(index===sources.length-1) throw error;
          progress('Node 官方下载未完成，正在尝试镜像并核对官方 SHA-256…');
        } finally {clearTimeout(timer);}
      }
      await fs.promises.rename(temp,path.dirname(executable(version)));
    } finally { await fs.promises.rm(temp,{recursive:true,force:true}); }
  }
  return {nodeVersion:version, nodeDirectory:path.relative(root,path.dirname(executable(version)))};
}
module.exports = {selectNode};
