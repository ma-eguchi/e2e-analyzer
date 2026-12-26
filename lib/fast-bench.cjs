'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseArgs}=require('node:util');
const assert=require('node:assert/strict');
const { trial }=require('./fast-run.cjs');
const { score }=require('./fast-score.cjs');

async function main(args) {
  const {values}=parseArgs({args,options:{ out:{type:'string'}, rounds:{type:'string',default:'3'} }});
  assert.match(values.rounds,/^[1-5]$/);
  const dir=path.resolve(values.out||'artifacts/feedback-'+Date.now());
  fs.mkdirSync(path.dirname(dir),{recursive:true});
  fs.mkdirSync(dir);
  function save(file,data) {
    fs.writeFileSync(path.join(dir,file+'.json'),JSON.stringify(data,null,2)+'\n');
  }
  const environment={cpu:os.cpus()[0].model,cpus:os.cpus().length,os:os.platform(),
    node:process.version,playwright:require('@playwright/test/package.json').version};
  const rounds=[];
  console.log('Output',dir);
  for(let round=0;round<Number(values.rounds);round++) {
    const run=await trial({round,notify:event=>console.log('feedback',round+1,JSON.stringify(event))});
    save('run-'+round,run);
    const summary=score(run);
    rounds.push(summary);
    console.log('20 agents, round',round+1,'browser',run.browser,JSON.stringify(summary.initial),JSON.stringify(summary.repair));
  }
  // Route a real coupon defect to a shipping check. The remaining tests must catch it.
  const control=await trial({agents:1,misleading:true});
  save('control',control);
  const counterexample=score(control);
  const all=rounds.every(r=>r.initial.correctWithin10s===20 && r.repair.correctWithin10s===20);
  save('summary',{environment,rounds,counterexample,all});
  console.log('All agents received correct initial and repair feedback within 10 s:',all);
  for(const r of rounds) {
    assert.equal(r.initial.finalCorrect,20,'Undetected defect');
    assert.equal(r.repair.finalCorrect,20,'False positive');
  }
  assert.equal(counterexample.initial.firstCorrect,0);
  assert.equal(counterexample.initial.finalCorrect,1);
  assert.equal(counterexample.repair.finalCorrect,1);
}

main(process.argv.slice(2)).catch(err=>{console.error(err);process.exitCode=1;});
