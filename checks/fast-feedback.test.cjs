'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {setImmediate:tick}=require('node:timers/promises');
const {trial,changedLines}=require('../lib/fast-run.cjs');
const {score}=require('../lib/fast-score.cjs');
const {select,scheduler}=require('../lib/fast-impact.cjs');
const {faults}=require('../lib/measure.cjs');

async function launch() {
  return { version:'test', close:async()=>{}, revision:async bug=>({
    close:async()=>{},
    check:async (id,restore)=>{
      await tick();
      const [target,check,expected,actual]=faults[bug]||[];
      return {id,mode:restore?'restore':'ui',outcome:target===id?'fail':'pass',
        matches:target===id?[{id,check,expected,actual}]:[]};
    }
  })};
}

test('rank changed code, do not give the selector fault keys or expected verdicts',()=>{
  for(const bug of Object.keys(faults)) {
    const changes=changedLines(bug);
    assert.equal(changes.length,1);
    assert.ok(!changes[0].includes('bug'));
    assert.equal(select(changes).id,faults[bug][0]);
  }
  assert.equal(select([]).reason,'fallback');
  assert.equal(select(['const discount = 5','const accepted = true']).reason,'fallback');
});
test('repairs can overtake queued initial checks without starving them',async()=>{
  const schedule=scheduler(1), log=[];
  await Promise.all(['first','rest','first','smoke','fix','fix'].map(s=>
    schedule(s,async()=>{log.push(s); await tick();})));
  assert.deepEqual(log,['first','fix','first','fix','smoke','rest']);
});
test('20 duplicate requests join the original and each version completes all twelve cases',async()=>{
  const r=await trial({launch});
  const s=score(r);
  assert.equal(s.peak,2);
  assert.equal(s.checks,480);
  assert.equal(s.initial.finalCorrect,20);
  assert.equal(s.initial.firstCorrect,20);
  assert.equal(s.repair.finalCorrect,20);
  for(const change of [
    v=>v.revisions.pop(),
    v=>v.revisions[0].checks.pop(),
    v=>v.requests[0].notified=0,
    v=>v.slots=1,
    v=>v.revisions[0].checks[0].outcome='timeout'
  ]) {
    const copy=structuredClone(r);
    change(copy);
    assert.throws(()=>score(copy));
  }
  r.revisions[0].checks[0].matches[0].actual++;
  assert.equal(score(r).initial.finalCorrect,19);
});
test('a wrong hint is a miss at first and the background finds the fault',async()=>{
  const s=score(await trial({launch,agents:1,misleading:true}));
  assert.equal(s.initial.firstCorrect,0);
  assert.equal(s.initial.correctWithin10s,0);
  assert.equal(s.initial.finalCorrect,1);
  assert.equal(s.repair.finalCorrect,1);
});
