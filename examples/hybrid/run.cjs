'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('../../app/server.cjs');
const root = path.resolve(__dirname, '../..');
const pw = require.resolve('@playwright/test/cli');
const engine = require('node:module').createRequire(require.resolve('@e2e-dev/web'))('playwright-core');
const chromeDir = path.dirname(engine.chromium.executablePath()).split(/[/\\]chromium-\d+[/\\]/)[0];
const build = engine.chromium.executablePath().match(/chromium-(\d+)/)?.[1];
const shellDir = path.join(chromeDir, 'chromium_headless_shell-' + build);
function browserPath() {
  const shell = fs.readdirSync(shellDir, { recursive: true }).find(p=> /(^|[/\\])chrome-headless-shell(\.exe)?$/.test(p));
  if (!shell) throw Error('Install the Chromium headless shell used by @e2e-dev/web first');
  return path.join(shellDir,shell);
}
const cli = path.join(root, 'node_modules/e2e/dist/cli/bin.js');
const faults = [
  ['coupon','C02','total',1300], ['shipping','C03','total',2300],
  ['decline','C09','status','完了'], ['duplicate','C01','count',2],
  ['cart','C01','cart',2], ['typo','C02','total',1300],
];
const controls = faults.map(([,id,key])=>['none',id,key]);
const inputs = [...faults, ...controls, ...faults, ...controls.slice(0,2)];
const record = ['C01','C02','C03','C09'].map(id=>['none',id]);
const plans = { playwright: inputs, code: inputs, live: inputs, replay: inputs,
  judge: [...faults,...controls], record };
function setup(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['checkout.spec.cjs','checkout.e2e.ts','e2e.config.ts','flow.cjs'])
    fs.copyFileSync(path.join(__dirname,name), path.join(dir,name));
  fs.copyFileSync(path.join(root,'cases.cjs'),path.join(dir,'cases.cjs'));
  const source = fs.readFileSync(path.join(root,'app/server.cjs'),'utf8');
  const target = 'name="code" data-testid="code"';
  if (source.split(target).length !== 2) throw Error('Coupon field changed');
  fs.writeFileSync(path.join(dir,'typo.cjs'),source.replace(target,'name="coupon" data-testid="code"'));
}
async function run(dir, mode, scenario, label) {
  const [bug,id,claim,actual] = scenario;
  const out = path.join(dir,label);
  fs.mkdirSync(out);
  const server = (bug === 'typo' ? require(path.join(dir, 'typo.cjs')).createServer : createServer)(
    {bug:bug==='typo'?'none':bug,latencyMs:0});
  const orders = [];
  server.prependListener('request',(req)=>{
    if(req.method==='POST' && req.url==='/order'){
      let body='';
      req.on('data',chunk=>{body+=chunk;});
      req.on('end',()=>orders.push(Object.fromEntries(new URLSearchParams(body))));
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const log = fs.openSync(path.join(out,'job.log'),'wx');
  const isPW = mode==='playwright';
  const env = { ...process.env, CHROMIUM_BIN:browserPath(), CI:'1', E2E_TELEMETRY_DISABLED:'1', BENCH_MODE:mode, CLAIM:claim||'', CASE_ID:id,
    SHOP_URL:'http://127.0.0.1:'+server.address().port, OBSERVED:path.join(out,'observed.json'),
    PLAYWRIGHT_JSON_OUTPUT_FILE:path.join(out,'report.json') };
  let code,signal;
  try {
    const args=isPW ? [pw,'test','checkout.spec.cjs','--reporter=json','--workers=1','--retries=0','--output',label+'/pw'] :
      [cli,'run','--output',label];
    const child=spawn(process.execPath,args,{cwd:dir,env,stdio:['ignore',log,log],timeout:115000});
    [code,signal]=await once(child,'close');
  } finally {fs.closeSync(log);server.close();server.closeAllConnections();}
  return {mode,bug,id,claim,actual,code,signal,orders,label};
}
async function batch(dir,mode,scenarios,tag) {
  const start = performance.now();
  let next=0;
  async function consume() {
    while(next<scenarios.length){
      const index=next++, waitMs=performance.now()-start;
      const result=await run(dir,mode,scenarios[index],tag+'-'+index);
      const elapsedMs=performance.now()-start;
      const row={index,...result,waitMs,elapsedMs};
      fs.appendFileSync(path.join(dir,tag+'.jsonl'),JSON.stringify(row)+'\n');
      console.log(tag,index,row.bug,row.id,row.code,Math.round(elapsedMs));
      if(!fs.existsSync(path.join(dir,row.label,'report.json'))) throw Error('Missing report '+row.label);
    }
  }
  await Promise.all([consume(),consume()]);
}
async function main(){
  const [name, ...modes]=process.argv.slice(2);
  if (!modes.length) modes.push('playwright','code','record','live','replay','judge');
  if(!/^[a-z0-9_-]+$/i.test(name||''))throw Error('Specify a fresh run name and modes');
  const dir=path.join(root,'artifacts/hybrid',name);
  if(fs.existsSync(dir)) throw Error('Destination already exists');
  for (const tag of modes) {
    const [mode,one]=tag.split(':');
    if(!/^[a-z]+(:[0-9]+)?$/.test(tag) || !Object.hasOwn(plans,mode) ||
       (one !== undefined && !plans[mode][Number(one)])) throw Error('Invalid batch: '+tag);
  }
  if (new Set(modes).size !== modes.length) throw Error('Duplicate batch');
  setup(dir);
  console.log('Browser:',browserPath());
  for (const tag of modes) {
    const [mode,one]=tag.split(':');
    await batch(dir,mode,one ? [plans[mode][Number(one)]] : plans[mode],tag.replace(':','_'));
  }
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={plans};
