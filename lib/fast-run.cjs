'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cases = require('../cases.cjs');
const {faults} = require('./measure.cjs');
const {select, scheduler} = require('./fast-impact.cjs');

const source = fs.readFileSync(path.join(__dirname,'../app/server.cjs'),'utf8');
const smoke = ['C01','C02','C03','C09'];
// Materialize the switch values as constants to model the two source versions.
// The ranker receives just the changed statements, never a flag name or verdict.
function changedLines(bug) {
  const render = value => source.replace(/bug (!==|===) '(\w+)'/g,
    (_, op, name)=>String(op === '===' ? name === value : name !== value)).split('\n');
  const before=render('none'),after=render(bug);
  return after.filter((line,i)=>line!==before[i]);
}

async function trial({agents=20, round=0, slots=2, misleading=false, launch, notify=()=>{}}={}) {
  const schedule = scheduler(slots);
  const pending = new Map(), revisions=[], requests=[];
  const start=performance.now();
  const time=()=>performance.now()-start;
  const browser = await (launch || require('./fast-browser.cjs').openBrowser)();
  const readyMs=time();
  const backgrounds=[];
  function submit(agent, version, target, changed, accepted) {
    // The queue is scoped to this trial, source, test suite and trust boundary.
    const key=JSON.stringify([agent,version,changed]);
    if (pending.has(key)) return pending.get(key);
    const first=select(changed);
    const record={agent,version,accepted,changed,first,checks:[]};
    revisions.push(record);
    let app;
    function check(id, kind) {
      return schedule(kind,async()=>{
        const started=time();
        app ??= await browser.revision(target);
        const result=await app.check(id,id!=='C01');
        const row={...result,kind,started,ended:time()};
        record.checks.push(row);
        return row;
      });
    }
    const feedback=check(first.id,version===1?'first':'fix');
    pending.set(key,feedback);
    const full=feedback.then(async()=>{
      await Promise.all(cases.filter(item=>item.id!==first.id)
        .map(item=>check(item.id,smoke.includes(item.id)?'smoke':'rest')));
      record.completed=time();
      await app.close();
      pending.delete(key);
    });
    // Observe early errors as well as failures that occur after notifications.
    full.catch(()=>{});
    backgrounds.push(full);
    return feedback;
  }
  async function client(agent) {
    const labels=Object.keys(faults);
    const bug=labels[(agent-1+round)%labels.length];
    const changed=changedLines(misleading?'shipping':bug);
    async function ask(version,copy) {
      const accepted=version===1?0:time();
      const promise=submit(agent,version,version===1?bug:'none',changed,accepted);
      const request={agent,version,copy,accepted};
      requests.push(request);
      const result=await promise;
      Object.assign(request,{id:result.id,outcome:result.outcome});
      notify({...request,provisional:true,matches:result.matches});
      request.notified=time();
    }
    await Promise.all([ask(1,1),ask(1,2)]);
    await ask(2,1);
  }
  try {
    await Promise.all(Array.from({length:agents},(_,i)=>client(i+1)));
    await Promise.all(backgrounds);
    return {agents,round,slots,misleading,readyMs,elapsedMs:time(),browser:browser.version,requests,revisions};
  } finally {await browser.close();}
}
module.exports = {trial,changedLines,smoke};
