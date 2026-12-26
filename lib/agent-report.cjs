'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { plan } = require('./agents.cjs');
const { faults } = require('./measure.cjs');

const sum = values => values.reduce((a, b) => a+b, 0);
const mean = values => sum(values) / values.length;
function distribution(values) {
  const ordered = [...values].sort((a,b) => a-b);
  const percentile = p => ordered[Math.ceil(p * ordered.length) - 1];
  return { meanMs: mean(values), p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}
function detected(job) {
  const [id, check, expected, actual] = faults[job.bug];
  return job.outcome === 'fail' && job.matches.some(m => m.id === id && m.check === check &&
    m.expected === expected && m.actual === actual);
}

function audit(batch, slots) {
  const { jobs, requests, agents, copies, mode, elapsedMs, round } = batch;
  assert.equal(jobs.length, agents * (mode === 'doctor' ? 2 : copies + 1), 'Job count');
  assert.equal(requests.length, agents * (copies + 1), 'Request count');
  const occupied = [];
  for (const [i, job] of jobs.entries()) {
    assert.equal(job.id, i + 1);
    assert.ok(job.start >= (jobs[i-1]?.start ?? 0) && job.end > job.start && job.end <= elapsedMs, 'Job timing');
    assert.ok(['fail','pass'].includes(job.outcome) && job.browser, 'Incomplete job');
    assert.ok(Array.isArray(job.matches) && ((job.matches.length === 0) === (job.outcome === 'pass')));
    const lane = occupied.findIndex(end => end <= job.start);
    occupied[lane < 0 ? occupied.length : lane] = job.end;
    assert.ok(occupied.length <= slots, 'Runner capacity exceeded');
    const clients = requests.filter(r => r.job === job.id);
    assert.ok(clients.length && Math.min(...clients.map(r => r.accepted)) <= job.start);
    for (const r of clients) {
      assert.equal(r.revision, job.revision, 'Wrong revision');
      assert.ok(r.accepted >= 0 && r.accepted < job.end && r.notified >= job.end && r.notified <= elapsedMs, 'Request timing');
    }
  }
  const scores = [];
  for (let a = 1; a <= agents; a++) {
    const initial = requests.filter(r => r.revision === 'agent-'+a+'/v1');
    const fixes = requests.filter(r => r.revision === 'agent-'+a+'/v2');
    assert.deepEqual(initial.map(r=>r.copy),Array.from({length:copies},(_,i)=>i+1));
    assert.equal(fixes.length, 1);
    const [fix] = fixes;
    assert.equal(fix.copy,1);
    assert.ok(initial.every(r=>r.notified <= fix.accepted), 'Fix submitted before feedback');
    const runs = [...new Set(initial.map(r=>jobs[r.job-1]))];
    assert.equal(runs.length,mode === 'doctor' ? 1 : copies);
    const labels = Object.keys(faults);
    const bug = labels[(a-1+round)%labels.length];
    assert.ok(runs.every(j=>j.bug===bug));
    const clean = jobs[fix.job-1];
    assert.equal(clean.bug,'none');
    scores.push({bug, hit: runs.some(detected), consistent: runs.every(detected), falsePositive:clean.outcome !== 'pass',
      cycle:fix.notified - initial[0].accepted});
  }
  return scores;
}

function summarize(run) {
  assert.equal(run.schema,1);
  const {counts,slots,rounds,latencyMs,control} = run.options;
  assert.ok(Array.isArray(counts) && counts.length && counts.length <= 20 &&
    counts.every(n=>Number.isInteger(n) && n>=1 && n<=20) && new Set(counts).size === counts.length);
  assert.ok(Number.isInteger(slots) && slots>=1 && slots<=8);
  assert.ok(Number.isInteger(rounds) && rounds>=1 && rounds<=10);
  assert.ok(Number.isInteger(latencyMs) && latencyMs>=0 && latencyMs<=1000);
  assert.equal(typeof control, 'boolean');
  const expected = plan(run.options);
  assert.ok(expected.length > 0);
  assert.equal(run.batches.length,expected.length,'Incomplete comparison');
  const groups = new Map(), browsers = new Set();
  run.batches.forEach((b,i) => {
    const { agents, copies, mode, round } = b;
    assert.deepEqual({agents,copies,mode,round},expected[i], 'Unpaired workload');
    const scores = audit(b, run.options.slots);
    const key = [agents,copies,mode].join('/');
    if (!groups.has(key)) groups.set(key,{agents,copies,mode,runs:[],scores:[],wait:[],queue:[]});
    const g = groups.get(key);
    g.runs.push(b);
    g.scores.push(...scores);
    for (const j of b.jobs) browsers.add(j.browser);
    for (const r of b.requests) {
      g.wait.push(r.notified - r.accepted);
      g.queue.push(Math.max(0,b.jobs[r.job-1].start - r.accepted));
    }
  });
  assert.equal(browsers.size,1,'Mixed browsers');
  const rows = [];
  for (const {agents,copies,mode,runs,scores,wait,queue} of groups.values()) {
    const jobs = runs.flatMap(b=>b.jobs), unique = scores.length * 2;
    const perFault = {};
    for (const s of scores) {
      const f = perFault[s.bug] ??= {detected:0, injected:0};
      f.injected++;
      if (s.hit) f.detected++;
    }
    const totalMs = sum(jobs.map(j=>j.end - j.start));
    rows.push({
      agents,copies,mode,batches:runs.length,requests:wait.length,jobs:jobs.length,unique,
      inputDuplicateRate:(wait.length - unique)/wait.length,
      duplicateRate:(jobs.length - unique)/jobs.length, shared:wait.length - jobs.length,
      wait:distribution(wait),queue:distribution(queue),cycle:distribution(scores.map(s=>s.cycle)),
      totalMs, meanRunnerMs:totalMs/runs.length, meanElapsedMs:mean(runs.map(b=>b.elapsedMs)),
      detected:scores.filter(s=>s.hit).length, injected:scores.length, inconsistent:scores.filter(s=>s.hit && !s.consistent).length,
      falsePositive:scores.filter(s=>s.falsePositive).length, controls:scores.length, perFault,
    });
  }
  rows.sort((a,b)=>b.copies-a.copies || a.agents-b.agents || b.mode.localeCompare(a.mode));
  return {environment:{...run.environment,browser:[...browsers][0]}, options:run.options,rows};
}

function report(dir) {
  const run = JSON.parse(fs.readFileSync(path.join(dir,'run.json'),'utf8'));
  const result = summarize(run);
  const { html, chart } = require('./agent-view.cjs');
  fs.writeFileSync(path.join(dir,'summary.json'), JSON.stringify(result,null,2)+'\n');
  fs.writeFileSync(path.join(dir,'index.html'),html(result,run.batches));
  fs.writeFileSync(path.join(dir,'comparison.svg'),chart(result));
  console.table(result.rows.map(r=>({
    agents:r.agents,copies:r.copies,mode:r.mode,jobs:r.jobs,wait_s:(r.wait.meanMs/1000).toFixed(2),
    runner_s:(r.meanRunnerMs/1000).toFixed(2),duplicate_pct:(100*r.duplicateRate).toFixed(1),
    detected:r.detected+'/'+r.injected, falsePositives:r.falsePositive,
  })));
  if (result.rows.some(r=>r.detected !== r.injected || r.falsePositive || r.inconsistent))
    throw Error('At least one unexpected verdict. See summary.json');
}
if (require.main === module) report(process.argv[2] || '.');
module.exports = { audit, summarize, report };
