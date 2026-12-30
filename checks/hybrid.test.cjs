'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verdict, summarize } = require('../examples/hybrid/score.cjs');
const { plans } = require('../examples/hybrid/run.cjs');

const coupon = { mode: 'live', id: 'C02', claim: 'total', bug: 'coupon', actual: 1300,
  code: 1, orders: [{ qty: '1', payment: 'card', code: 'SAVE200' }] };
const seen = { cart: 1, total: 1300, count: 1, status: '完了' };
const mismatch = { code: 'ERROR', message: 'MISMATCH {"id":"C02","key":"total","expected":1100,"actual":1300}' };
function report(error, api = 'agent.act') {
  const status = error ? 'failed' : 'passed';
  const steps = [{ kind: 'agent', api, status, error }];
  return { run: { results: [{ attempts: [{ status, error, steps }] }] } };
}

test('four identical queues include every fault twice and eight controls', () => {
  for (const name of ['code', 'live', 'replay']) assert.deepEqual(plans[name], plans.playwright);
  assert.equal(plans.playwright.length, 20);
  for (const bug of ['coupon','shipping','cart','typo','decline','duplicate','none'])
    assert.equal(plans.playwright.filter(([b]) => b === bug).length, bug === 'none' ? 8 : 2);
});

test('require the submitted order, observed value and the exact failure signature', () => {
  assert.equal(verdict(coupon, seen, report(mismatch)), 'detected');
  assert.equal(verdict(coupon, { ...seen, total: 1100 }, report(mismatch)), 'blocked');
  assert.equal(verdict({ ...coupon, orders: [] }, seen, report(mismatch)), 'blocked');
  assert.equal(verdict(coupon, seen, report({ code: 'MODEL_PROVIDER_FAILED' })), 'blocked');
  assert.equal(verdict({ ...coupon, mode: 'replay', code: 2 }, null, report({ code: 'REPLAY_STALE' })), 'stale');
  assert.equal(verdict({ ...coupon, code: 0 }, seen, report()), 'miss');
  assert.equal(verdict({ ...coupon, code: 0, orders: [] }, seen, report()), 'wrong-path-pass');
});

test('AI judgment needs the matching DOM observation and a completed assertion', () => {
  const row = { ...coupon, mode: 'judge' };
  const failure = report({ code: 'ASSERTION_FAILED' }, 'agent.assert');
  assert.equal(verdict(row, seen, failure), 'detected');
  assert.equal(verdict(row, null, failure), 'blocked');
  assert.equal(verdict(row, seen, report({ code: 'ACTION_FAILED' }, 'agent.assert')), 'blocked');
  assert.equal(verdict({ ...row, code: 0 }, seen, report(null, 'agent.assert')), 'miss');
  const control = { ...row, bug: 'none' };
  const clean = { ...seen, total: 1100 };
  assert.equal(verdict(control, clean, failure), 'false-positive');
  assert.equal(verdict({ ...control, code: 0 }, clean, report(null, 'agent.assert')), 'clean');
});

test('p95 includes queue time, incomplete token usage stays unknown', () => {
  const rows = plans.live.map(([bug], i) => ({ bug, outcome: 'blocked', code: 1,
    elapsedMs: 1000*(i+1), waitMs: 1000*i, usage: { modelTokens: i ? 100 : null } }));
  const totals = summarize(rows);
  assert.equal(totals.p95Seconds, 19);
  assert.equal(totals.queuedSeconds, 9.5);
  assert.equal(totals.tokens, null);
  assert.equal(totals.detected, 0);
  assert.equal(totals.controlFailures, 8);
});
