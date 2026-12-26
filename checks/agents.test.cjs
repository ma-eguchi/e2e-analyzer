'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { createQueue } = require('../lib/agent-queue.cjs');
const { batch, plan } = require('../lib/agents.cjs');
const { faults } = require('../lib/measure.cjs');
const { summarize } = require('../lib/agent-report.cjs');
const { html } = require('../lib/agent-view.cjs');

test('pending work can be joined, but a completed result is never cached', async () => {
  const started = [];
  const submit = createQueue({slots:1,share:true,execute:async name => {
    started.push(name);
    await tick();
    if (name==='rejected') throw Error(name);
    return name;
  }});
  const a = submit('v1','first'), b = submit('v2','queued');
  assert.equal(submit('v1','second'),a);
  assert.equal(submit('v2','third'),b);
  assert.deepEqual(started,['first']);
  assert.deepEqual(await Promise.all([a,b]),['first','queued']);
  assert.equal(await submit('v1','fresh'),'fresh');
  const rejected = submit('v3','rejected');
  assert.equal(rejected,submit('v3','also rejected'));
  await assert.rejects(rejected,/rejected/);
  assert.equal(await submit('v3','retry'),'retry');
  assert.throws(()=>submit('', 'missing'));
  assert.throws(()=>createQueue({slots:0}));
});

function verdict(bug) {
  if (bug==='none') return {outcome:'pass',matches:[],browser:'mock'};
  const [id,check,expected,actual] = faults[bug];
  return {outcome:'fail',matches:[{id,check,expected,actual}],browser:'mock'};
}
async function fixture(counts, control=false) {
  const options = {counts,control,rounds:1,slots:2,latencyMs:0};
  const run = {schema:1,environment:{cpu:'<script>'},options,batches:[]};
  for (const b of plan(options)) {
    let active=0;
    const result=await batch({...b,...options,code:'test'},async ({bug})=>{
      assert.ok(++active<=2);
      await tick();
      active--;
      return verdict(bug);
    });
    run.batches.push(result);
  }
  return run;
}
test('paired agent loads keep fault identities, revisions, notifications and zero-duplicate controls',async()=>{
  const run=await fixture([1,5,10,20],true);
  assert.equal(run.batches.length,18);
  const summary=summarize(run);
  assert.equal(summary.rows.reduce((s,r)=>s+r.jobs,0),220);
  for (const r of summary.rows) {
    assert.equal(r.detected,r.injected);
    assert.equal(r.injected,Math.max(r.agents,5));
    assert.equal(r.falsePositive,0);
    assert.equal(r.inconsistent,0);
    assert.equal(Object.keys(r.perFault).length,5);
    assert.equal(r.duplicateRate,r.mode==='normal' && r.copies===2?1/3:0);
    assert.equal(r.shared,r.mode==='doctor' && r.copies===2?r.injected:0);
  }
  const page=html(summary,run.batches);
  assert.doesNotMatch(page,/<script>/);
  assert.match(page,/&lt;script&gt;/);
});
test('detection checks the full mismatch and counts one injected revision only once',async()=>{
  const run=await fixture([5]);
  const jobs=run.batches[0].jobs;
  jobs.find(j=>j.bug==='coupon').matches[0].actual++;
  for(const j of jobs.filter(j=>j.bug==='shipping')) j.matches[0].check='CHECK_COUNT';
  Object.assign(jobs.find(j=>j.bug==='none'),verdict('duplicate'));
  const [row]=summarize(run).rows;
  assert.deepEqual([row.detected,row.injected,row.inconsistent,row.falsePositive],[4,5,1,1]);
});
test('rejects missing jobs, unmatched controls, wrong revisions, timing errors and infrastructure failures',async()=>{
  const source=await fixture([5]);
  for(const change of [
    r=>r.batches.pop(),
    r=>r.batches[0].requests.pop(),
    r=>r.batches[1].jobs.pop(),
    r=>r.batches[0].jobs[0].outcome='infra',
    r=>r.batches[0].jobs[0].bug='none',
    r=>r.batches[1].requests[1].job=2,
    r=>r.batches[0].jobs[0].browser='changed',
    r=>r.batches[0].requests[0].notified=0,
    r=>r.options.slots=1,
  ]) {
    const run=structuredClone(source);
    change(run);
    assert.throws(()=>summarize(run));
  }
});
test('request latency, queue wait and runner usage use different clocks and denominators',async()=>{
  const run=await fixture([2]);
  const b=run.batches[1];
  const times=[[0,25],[0,40],[30,65],[42,70]];
  b.jobs.forEach((j,i)=>{[j.start,j.end]=times[i]});
  for(const r of b.requests) {
    const job=b.jobs[r.job-1];
    r.accepted=r.revision.endsWith('v2') ? (r.job===3?25:40) : 0;
    r.notified=job.end;
  }
  b.elapsedMs=70;
  const doctor=summarize(run).rows[1];
  assert.equal(doctor.wait.meanMs,(40*2+25*2+40+30)/6);
  assert.equal(doctor.wait.p95Ms,40);
  assert.equal(doctor.queue.meanMs,7/6);
  assert.equal(doctor.totalMs,128);
  assert.equal(doctor.meanElapsedMs,70);
});
