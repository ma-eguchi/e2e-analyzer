'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspectResults, isE2EReport } = require('../lib/inspect-results.cjs');

const report = (...results) => ({
  schemaVersion: 'report-1',
  run: { runner: { name: 'e2e' }, status: 'passed', durationMs: 140,
    usage: { modelTokens: 0 }, results, errors: [], serialGroups: [] },
});
const row = (status, ...attempts) => ({
  file: 'tests/cart.e2e.ts', source: { line: 3 }, targetId: 'web', selected: true,
  titlePath: ['private-text'], status, attempts,
});
const attempt = (status, durationMs, ...steps) => ({ status, durationMs, steps });
const step = (mode, calls, model) => ({
  kind: 'agent', cache: { mode, entry: 'private-text' }, metrics: { modelCalls: calls },
  model, label: 'private-text', turns: [{ reasoning: 'private-text' }],
});
const replay = step('self-finalized', 0);
const live = step('missed', 2, {
  inputTokens: 25, outputTokens: 7, cacheReadTokens: 20, tokenAccounting: 'provider', endpoint: 'private-text',
});
const takeOver = step('agent-concluded', 1, {
  inputTokens: 4, outputTokens: 5, tokenAccounting: 'adapter-upper-bound',
});

test('report-1 counts only selected rows, including retries, timeouts and interruptions', () => {
  const doc = report(
    row('flaky', attempt('failed', 40, live), attempt('passed', 60, takeOver)),
    row('passed', attempt('passed', 22, { kind: 'action' }, replay)),
    row('skipped'), { ...row('skipped'), selected: false },
    row('timed-out', attempt('timed-out', 15)),
    row('interrupted', attempt('interrupted', 10)),
  );
  doc.run.status = 'interrupted';
  doc.run.errors.push({ message: 'private-text' });
  doc.run.usage = { modelTokens: 41, modelCachedTokens: 20 };
  doc.run.carried = { results: [row('failed', attempt('failed', 1000, live))] };
  const result = inspectResults(doc);
  const { usage, slowest, groups, ...totals } = result;
  assert.deepEqual(totals, { runner: 'e2e', status: 'interrupted', tests: 5,
    passed: 1, failed: 1, skipped: 1, flaky: 1, interrupted: 1,
    attempts: 5, retries: 1, runnerErrors: 1, wallMs: 140 });
  assert.deepEqual(usage, { agentSteps: 3, modelCalls: 3, modelTokens: 41,
    modelCachedTokens: 20, inputTokens: 29, outputTokens: 12,
    replayed: 1, stale: 0, handedOff: 1, missed: 1, tokenAccounting: 'mixed' });
  assert.deepEqual(slowest[0], { file: 'tests/cart.e2e.ts', line: 3, project: 'web', durationMs: 100 });
  assert.deepEqual(groups, [{ symptom: 'Timeout', locations: ['tests/cart.e2e.ts:3'], count: 1 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-text/);
});

test('agent steps that ran without known billing data differ from pure replay', () => {
  const doc = report(row('passed', attempt('passed', 1, replay)));
  const cached = inspectResults(doc).usage;
  assert.equal(cached.modelCalls, 0);
  assert.equal(cached.modelTokens, 0);
  assert.equal(cached.tokenAccounting, 'none');
  doc.run.results = [row('failed', attempt('failed', 1, step('missed', 1)))];
  doc.run.status = 'blocked';
  const blocked = inspectResults(doc);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.usage.modelCalls, 1);
  assert.equal(blocked.usage.modelTokens, null);
  assert.equal(blocked.usage.inputTokens, null);
  assert.equal(blocked.usage.tokenAccounting, 'unknown');
});

test('serial attempts are attached once to each executed member', () => {
  const doc = report(
    { ...row('flaky'), serialGroupId: 'serial', testId: 'a' },
    { ...row('passed'), serialGroupId: 'serial', testId: 'b' },
  );
  doc.run.serialGroups = [{ id: 'serial', attempts: [
    { members: [
      { testId: 'a', ...attempt('failed', 20, live) },
      { testId: 'b', ...attempt('skipped', 0), skip: { cause: 'serial-predecessor-failed' } },
    ] },
    { members: [
      { testId: 'a', ...attempt('passed', 25, replay) },
      { testId: 'b', ...attempt('passed', 14) },
    ] },
  ] }];
  doc.run.usage.modelTokens = 32;
  const result = inspectResults(doc);
  assert.equal(result.attempts, 3);
  assert.equal(result.retries, 1);
  assert.equal(result.usage.agentSteps, 2);
  assert.equal(result.usage.modelTokens, 32);
  assert.equal(result.usage.tokenAccounting, 'provider');
  assert.deepEqual(result.slowest.map(r => r.durationMs), [45,14]);
});

test('group e2e errors by code and internal locator without exposing private content', () => {
  const failed = (code, locator, line) => row('failed', {
    ...attempt('failed', 3), error: { code, message: 'private-text',
      source: { file: '/private-text/step.e2e.ts', line }, details: { locator } },
  });
  const doc = report(failed('REPLAY_STALE', 'private-text', 18), failed('REPLAY_STALE', 'private-text', 22),
    failed('MODEL_PROVIDER_FAILED', 'private-text', 18), failed('private-text', undefined, 21));
  doc.run.status = 'failed';
  const result = inspectResults(doc);
  assert.deepEqual(result.groups[0], { symptom: 'REPLAY_STALE', count: 2,
    locations: ['step.e2e.ts:18', 'step.e2e.ts:22'] });
  assert.equal(result.groups.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private-text/);
});

test('reject malformed e2e attempts, references and usage without trusting arbitrary runner names', () => {
  assert.ok(isE2EReport(report()));
  assert.ok(!isE2EReport({ ...report(), schemaVersion: 'report-2' }));
  assert.ok(!isE2EReport({ ...report(), run: { runner: { name: 'other' } } }));
  const badUsage = report();
  badUsage.run.usage.modelTokens = -1;
  for (const invalid of [
    report(row('unknown')), report(row('passed', null)), report(row('passed', attempt('broken', 1))),
    report(row('passed', attempt('failed', -1))), report({ ...row('passed'), serialGroupId: 'none' }), badUsage,
  ]) assert.throws(() => inspectResults(invalid), /Invalid e2e JSON report/);
});

test('strict replay divergence stops without a handoff or a model call', () => {
  const stale = { ...step('agent-concluded', 0), error: { code: 'REPLAY_STALE' } };
  const doc = report(row('failed', { ...attempt('failed', 15000, stale), error: stale.error }));
  doc.run.status = 'error';
  const { usage } = inspectResults(doc);
  assert.equal(usage.stale, 1);
  assert.equal(usage.handedOff, 0);
  assert.equal(usage.modelCalls, 0);
  assert.equal(usage.modelTokens, 0);
});
