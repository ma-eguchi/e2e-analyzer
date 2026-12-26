'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { createQueue } = require('./agent-queue.cjs');
const { runJob } = require('./agent-job.cjs');
const { faults } = require('./measure.cjs');

const bugs = Object.keys(faults);
function fingerprint() {
  const hash = createHash('sha256');
  for (const file of ['package-lock.json', 'app/server.cjs', 'playwright.config.cjs', 'cases.cjs',
    'lib/test.cjs', 'lib/reporter.cjs', 'lib/measure.cjs', 'lib/triage.cjs', 'tests/checkout.spec.cjs',
    'lib/agents.cjs', 'lib/agent-job.cjs', 'lib/agent-queue.cjs'])
    hash.update(file).update(fs.readFileSync(path.resolve(__dirname, '..', file)));
  return hash.digest('hex');
}

function plan({ counts, rounds, control }) {
  const batches = [];
  function pair(agents, round, copies, reverse) {
    for (const mode of reverse ? ['doctor', 'normal'] : ['normal', 'doctor'])
      batches.push({ agents, round, copies, mode });
  }
  for (let r = 0; r < rounds; r++) {
    counts.forEach((n, i) => {
      // Cover every fault even with a single agent.
      const cycles = n === 1 ? bugs.length : 1;
      for (let j = 0; j < cycles; j++)
        pair(n, r * cycles + j, 2, (r + i + j) % 2);
    });
    if (control) pair(5, r, 1, r % 2);
  }
  return batches;
}

async function batch(settings, execute) {
  const { mode, agents, round, copies, slots, code, latencyMs } = settings;
  const jobs = [], requests = [];
  const start = performance.now();
  const time = () => performance.now() - start;
  const submit = createQueue({ slots, share: mode === 'doctor', execute: async input => {
    const job = { id: jobs.length + 1, ...input, start: time() };
    jobs.push(job);
    const result = await execute({id: job.id, bug: job.bug, latencyMs});
    Object.assign(job, result, { end: time() });
    return job;
  } });
  async function agent(agentId) {
    const bug = bugs[(agentId - 1 + round) % bugs.length];
    async function request(version, inject, copy) {
      const revision = 'agent-' + agentId + '/v' + version;
      // The workload is synthetic. Revision and environment identify a run, never its expected verdict.
      const key = JSON.stringify([code, revision, 'lean-smoke', latencyMs]);
      const row = { revision, copy, accepted: time() };
      requests.push(row);
      const job = await submit(key, { revision, bug: inject });
      Object.assign(row, { job: job.id, notified: time() });
    }
    await Promise.all(Array.from({length: copies}, (_, i) => request(1, bug, i + 1)));
    await request(2, 'none', 1);
  }
  await Promise.all(Array.from({length: agents}, (_, i) => agent(i + 1)));
  return { agents, round, mode, copies, jobs, requests, elapsedMs: time() };
}

async function main(args) {
  const { values } = parseArgs({args, options: {
    agents: {type:'string', default:'1,5,10,20'}, rounds: {type:'string', default:'1'},
    slots: {type:'string', default:'2'}, 'latency-ms': {type:'string', default:'0'},
    'no-control': {type:'boolean'}, out: {type:'string'},
  }});
  function integer(raw, min, max) {
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < min || n > max) throw Error('Expected an integer from '+min+' to '+max);
    return n;
  }
  const options = {
    counts: [...new Set(values.agents.split(',').map(v => integer(v, 1, 20)))],
    slots: integer(values.slots, 1, 8), rounds: integer(values.rounds, 1, 10),
    latencyMs: integer(values['latency-ms'], 0, 1000), control: !values['no-control'],
  };
  const dir = path.resolve(values.out || 'artifacts/agents-' + Date.now());
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  const code = fingerprint();
  const environment = {code, cpu: os.cpus()[0]?.model, cpus: os.cpus().length,
    os: [os.platform(),os.release(),os.arch()].join(' '), node: process.version,
    playwright: require('@playwright/test/package.json').version};
  const run = { schema:1, environment, options, batches:[] };
  const save = () => {
    fs.writeFileSync(path.join(dir,'run.tmp'), JSON.stringify(run, null, 2)+'\n');
    fs.renameSync(path.join(dir,'run.tmp'),path.join(dir,'run.json'));
  };
  console.log('Output',dir);
  save();
  const batches = plan(options);
  let stopped = false;
  function stop() { stopped = true; }
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
  try {
    for (const settings of batches) {
      const i = run.batches.length + 1;
      const result = await batch({...settings,...options,code}, async ({id,bug,latencyMs}) => {
        if (stopped) return {outcome:'infra',matches:[],browser:''};
        return runJob({dir:path.join(dir,'raw',String(i),String(id)),bug,latencyMs});
      });
      run.batches.push(result);
      save();
      console.log(i+'/'+batches.length, settings.mode, settings.agents, 'agents,', result.jobs.length,
        'jobs,', (result.elapsedMs/1000).toFixed(2)+'s');
      if (stopped || result.jobs.some(j=>j.outcome==='infra')) throw Error('Incomplete run. Inspect raw job logs in '+dir);
      if (fingerprint() !== code) throw Error('Benchmark inputs changed. Start a fresh run.');
    }
    require('./agent-report.cjs').report(dir);
  } finally {
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}
if (require.main === module) main(process.argv.slice(2)).catch(err => { console.error(err); process.exitCode = 1; });
module.exports = { batch, plan };
