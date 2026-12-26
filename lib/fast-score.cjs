'use strict';
const assert = require('node:assert/strict');
const cases = require('../cases.cjs');
const { faults } = require('./measure.cjs');
const { select } = require('./fast-impact.cjs');
const { smoke, changedLines } = require('./fast-run.cjs');

const deadline = 10_000;
function stats(values) {
  const sorted = [...values].sort((a,b)=>a-b);
  return { meanMs: values.reduce((a,b)=>a+b,0)/values.length,
    p95Ms: sorted[Math.ceil(sorted.length*0.95)-1], maxMs: sorted.at(-1),
    within10s: values.filter(ms=>ms<=deadline).length };
}

function score(r) {
  const { agents, slots, round, misleading, revisions, requests, readyMs, elapsedMs } = r;
  assert.ok(Number.isInteger(agents) && agents>0 && Number.isInteger(slots) && slots>0);
  assert.equal(requests.length,3*agents);
  assert.equal(revisions.length,2*agents);
  assert.ok(r.browser && readyMs>0 && readyMs<elapsedMs);
  const rows=[], events=[];
  for(let agent=1;agent<=agents;agent++) {
    const labels=Object.keys(faults);
    const bug=labels[(agent-1+round)%labels.length];
    const [id,check,expected,actual]=faults[bug];
    const hit = c=>c.outcome==='fail' && c.id===id && c.matches.some(m=>
      m.id===id && m.check===check && m.expected===expected && m.actual===actual);
    let initialNotice;
    for(const version of [1,2]) {
      const same=x=>x.agent===agent && x.version===version;
      const rev=revisions.find(same);
      assert.ok(rev,'Missing revision');
      const {checks,accepted,completed,first}=rev;
      const notices=requests.filter(same);
      assert.deepEqual(notices.map(n=>n.copy),version===1?[1,2]:[1]);
      assert.deepEqual(rev.changed,changedLines(misleading?'shipping':bug));
      assert.deepEqual(first,select(rev.changed));
      assert.deepEqual(checks.map(c=>c.id).sort(),cases.map(c=>c.id).sort());
      assert.equal(checks[0].id,first.id);
      assert.ok(completed<=elapsedMs);
      for(const c of checks) {
        assert.equal(c.mode,c.id==='C01'?'ui':'restore');
        assert.ok(c.started>=Math.max(accepted,readyMs) && c.ended>c.started && c.ended<=completed);
        assert.ok(['pass','fail'].includes(c.outcome) && Array.isArray(c.matches));
        assert.equal(c.outcome==='pass',c.matches.length===0);
        events.push([c.started,1],[c.ended,-1]);
      }
      for(const n of notices) {
        assert.equal(n.accepted,accepted);
        assert.equal(n.id,first.id);
        assert.equal(n.outcome,checks[0].outcome);
        assert.ok(n.notified>=checks[0].ended && n.notified<=completed);
      }
      const notified=Math.max(...notices.map(n=>n.notified));
      if(version===1){ assert.equal(accepted,0); initialNotice=notified; }
      else assert.ok(accepted>=initialNotice);
      const clean=checks.every(c=>c.outcome==='pass');
      const early=version===1?hit(checks[0]):checks[0].outcome==='pass';
      rows.push({agent,version,bug:version===1?bug:'none',first:first.id,
        notifiedMs:notified-accepted,early,full:version===1?checks.some(hit):clean,
        smokeMs:Math.max(...checks.filter(c=>smoke.includes(c.id)).map(c=>c.ended))-accepted,
        fullMs:completed-accepted, completeAt:completed});
    }
  }
  let active=0, peak=0;
  for(const [,delta] of events.sort((a,b)=>a[0]-b[0]||a[1]-b[1])) {
    active+=delta;
    peak=Math.max(peak,active);
  }
  assert.ok(peak<=slots && active===0,'Exceeded runner capacity');
  function group(version) {
    const set=rows.filter(s=>s.version===version);
    return { count:set.length, firstCorrect:set.filter(s=>s.early).length,
      correctWithin10s:set.filter(s=>s.early && s.notifiedMs<=deadline).length,
      finalCorrect:set.filter(s=>s.full).length,
      feedback:stats(set.map(s=>s.notifiedMs)), smoke:stats(set.map(s=>s.smokeMs)),
      all:stats(set.map(s=>s.fullMs)) };
  }
  return {round,readyMs,elapsedMs,peak,checks:events.length/2,
    initial:group(1),repair:group(2),rows};
}
module.exports = {score};
