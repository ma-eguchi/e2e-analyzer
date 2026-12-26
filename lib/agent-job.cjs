'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { observations } = require('./triage.cjs');

// Identical smoke suite for every request, including the no-fault control.
const ids = ['C01', 'C02', 'C03', 'C09'];
const infra = (browser = '') => ({ outcome: 'infra', matches: [], browser });

function jobResult(report, exitCode, browser) {
  const suite = report?.suites?.[0];
  if (!browser || !Array.isArray(report?.suites) || report.suites.length !== 1 || suite?.suites ||
      !Array.isArray(suite?.specs) || !Array.isArray(report.errors) || report.errors.length)
    return infra(browser);
  const pending = new Set(ids);
  let failures = 0;
  for (const spec of suite.specs) {
    const test = spec?.tests?.[0];
    const attempt = test?.results?.[0];
    if (!pending.delete(spec?.title) || !Array.isArray(spec.tests) || spec.tests.length !== 1 ||
        test?.projectName !== 'lean' || test.expectedStatus !== 'passed' ||
        !Array.isArray(test.results) || test.results.length !== 1 || attempt?.retry !== 0 ||
        !Array.isArray(attempt.errors)) return infra(browser);
    if (attempt.status === 'passed' && !attempt.errors.length) continue;
    if (attempt.status !== 'failed' || attempt.errors.length !== 1) return infra(browser);
    failures++;
  }
  if (pending.size || exitCode !== (failures ? 1 : 0) ||
      report.stats?.status !== (failures ? 'failed' : 'passed')) return infra(browser);
  const rows = observations(report);
  if (rows.length !== failures || rows.some(r => r.phase !== 'case' || r.expected === r.actual))
    return infra(browser);
  const matches = rows.map(({ id, check, expected, actual }) => ({ id, check, expected, actual }));
  return { outcome: failures ? 'fail' : 'pass', matches, browser };
}

async function runJob({ dir, bug, latencyMs }) {
  const report = path.join(dir, 'report.json');
  const args = [require.resolve('@playwright/test/cli'), 'test', 'checkout.spec.cjs',
    '--project=lean', '--workers=1', '--retries=0', '--grep', ' (' + ids.join('|') + ')$',
    '--output', path.join(dir, 'pw-output')];
  const detached = process.platform !== 'win32';
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  const log = fs.openSync(path.join(dir, 'job.log'), 'wx');
  let child, timer, stopped = false;
  function stop() {
    if (stopped || !child?.pid) return;
    stopped = true;
    try {
      if (detached) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
  try {
    child = spawn(process.execPath, args, {
      cwd: path.resolve(__dirname, '..'), detached, stdio: ['ignore', log, log],
      env: { ...process.env, BUG: bug, LATENCY_MS: String(latencyMs), DOCTOR_REPORT: report },
    });
    timer = setTimeout(stop, 120_000);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const [exitCode, signal] = await once(child, 'close');
    if (stopped || signal) throw Error(stopped ? 'Job interrupted or timed out' : signal);
    const browser = fs.readFileSync(report + '.version', 'utf8').trim();
    return jobResult(JSON.parse(fs.readFileSync(report, 'utf8')), exitCode, browser);
  } catch (err) {
    fs.writeSync(log, String(err.message) + '\n');
    return infra();
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    fs.closeSync(log);
  }
}

module.exports = { runJob, jobResult };
