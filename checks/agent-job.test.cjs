'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { jobResult } = require('../lib/agent-job.cjs');

function fixture(broken = []) {
  const specs = ['C01', 'C02', 'C03', 'C09'].map(title => {
    const failed = broken.includes(title);
    const row = { id: title, check: 'CHECK_CART', expected: 1, actual: 2, phase: 'case' };
    const result = {
      retry: 0, status: failed ? 'failed' : 'passed',
      errors: failed ? [{ message: 'Error: MISMATCH ' + JSON.stringify(row) }] : [],
    };
    return { title, tests: [{ projectName: 'lean', expectedStatus: 'passed', results: [result] }] };
  });
  return { suites: [{ specs }], errors: [], stats: { status: broken.length ? 'failed' : 'passed' } };
}

test('4件の正常対照と複数同時の検査不一致を故障ラベルなしで読み取る', () => {
  assert.deepEqual(jobResult(fixture(), 0, '145'), { outcome: 'pass', matches: [], browser: '145' });
  const ids = ['C01', 'C03'];
  assert.deepEqual(jobResult(fixture(ids), 1, '145'), {
    outcome: 'fail', browser: '145',
    matches: ids.map(id => ({ id, check: 'CHECK_CART', expected: 1, actual: 2 })),
  });
});

test('不完全な実行や他のエラーを含むとき、部分的な検出を採点に渡さない', () => {
  for (const change of [
    (rows) => rows.pop(),
    (rows) => { rows[3] = rows[0]; },
    (_, result) => { result.status = 'timedOut'; },
    (_, result) => { result.retry = 1; },
    (_, result) => { result.errors[0].message = 'ECONNRESET'; },
    (_, result) => { result.errors[0].message = result.errors[0].message.replace('C02', 'C09'); },
    (_, result) => { result.errors[0].message = result.errors[0].message.replace('case', 'setup'); },
    (_, result) => { result.errors.push({ message: 'timeout' }); },
    (_, result, r) => { r.errors.push({ message: 'runner error' }); },
  ]) {
    const report = fixture(['C01','C02']);
    const rows = report.suites[0].specs;
    change(rows, rows[1].tests[0].results[0], report);
    assert.deepEqual(jobResult(report, 1, '145'), { outcome: 'infra', matches: [], browser: '145' });
  }
  assert.equal(jobResult(fixture(), 1, '145').outcome, 'infra');
  assert.equal(jobResult(fixture(), 0, '').outcome, 'infra');
  assert.equal(jobResult(undefined, 0, '145').outcome, 'infra');
});
