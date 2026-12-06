'use strict';
// Loaded as a Cordis plugin only inside the disposable test profile.
const fs = require('node:fs');
const path = require('node:path');
exports.apply = function observe(ctx) {
  const {names,marker} = JSON.parse(fs.readFileSync(path.join(__dirname,'probe.json'),'utf8'));
  let busy=false;
  async function report() {
    if(busy)return;
    busy=true;
    try {
      const rows=[];
      for(const entry of ctx.loader.entries()) {
        const moduleName=entry.options.name;
        if(typeof moduleName!=='string' || entry.disabled)continue;
        const name=names.find(n=>moduleName===n || moduleName.startsWith(n+'/'));
        if(!name)continue;
        const fiber=entry.fiber;
        let reason='';
        if(fiber?.state===3) {
          try { await fiber.await(); } catch(error) { reason=String(error?.message||error).split('\n')[0].slice(0,300); }
        }
        if(fiber?.state===0) {
          const missing=Object.keys(fiber.inject||{}).filter(s=>fiber.ctx.get(s)===undefined);
          if(missing.length)reason='等待服务 '+missing.join('、');
        }
        rows.push({name,moduleName,state:fiber?.state??null,reason});
      }
      process.stdout.write(marker+JSON.stringify(rows)+'\n');
    } finally { busy=false; }
  }
  const timer=setInterval(()=>report().catch(()=>{}),350);
  timer.unref();
  ctx.effect(()=>()=>clearInterval(timer));
};
