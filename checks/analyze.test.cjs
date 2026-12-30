'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { analyze } = require('../lib/analyze.cjs');

const step = (title, duration, steps = [], category = 'test.step') => ({ title, duration, steps, category });
const result = (steps, status = 'passed') => ({ status, duration: 50, steps });
const spec = (id, ...results) => ({ id, title: id, tests: [{ projectName: 'small', results }] });
const report = (...specs) => ({ stats: { duration: 82 }, suites: [{ suites: [{ specs }] }] });

test('alternate business names, nested steps, parallel elapsed time and no fixed waits', () => {
  const fixture = id => spec(id, result([
    step('Before Hooks', 5, [step('seed', 3)], 'hook'),
    step('open', 20, [step('zoom', 15)]),
    step('select', 10),
    step('export', 8)
  ]));
  const data = analyze(report(fixture('blue'), fixture('green')));
  assert.deepEqual(data.prefixes, [{ project: 'small', steps: ['open', 'select'], count: 2, durationMs: 60 }]);
  assert.equal(data.steps.find(s => s.title === 'open').durationMs, 10);
  assert.equal(data.steps.find(s => s.title === 'seed').count, 2);
  assert.equal(data.waits.count, 0);
  assert.equal(data.testMs, 100);
  assert.equal(data.wallMs, 82);
  assert.equal(data.setupMs, 10);
  assert.equal(data.bodyMs, 76);
  assert.doesNotMatch(JSON.stringify(data), /14400|14\.4|\b12\b|login|cart|address/);
});

test('one call site, two measured calls, API and wrapping step counted once', () => {
  const call = {
    ...step('Wait for timeout', 23, [], 'pw:api'),
    location: { file: '/Users/owner/project/wait.js', line: 3, column: 5 }
  };
  const fixture = id => spec(id, result([
    step('open', 34, [step('waitForTimeout(20)', 24, [call])]),
    step(id, 7)
  ]));
  const data = analyze(report(fixture('first'), fixture('second')));
  assert.deepEqual(data.waits, {
    count: 2, configuredMs: 40, measuredMs: 46,
    locations: [{ file: 'wait.js', line: 3, column: 5, ms: 20, count: 2, measuredMs: 46 }]
  });
  assert.equal(data.prefixes[0].durationMs, 22);
  assert.equal(data.bodyMs, 36);
  assert.equal(data.waitMs, 46);
});

test('JSON reporter does not record API steps or hooks, explicit labels still yield evidence', () => {
  const data = analyze(report(spec('one', result([{ title: 'start', duration: 3 }]))));
  assert.equal(data.waits.count, null);
  assert.equal(data.setupMs, null);
  assert.equal(data.waitMs, null);
  assert.equal(data.bodyMs, 3);
  const labeled = analyze(report(spec('one', result([{ title: 'waitForTimeout(23)' }]))));
  assert.equal(labeled.waits.count, 1);
  assert.equal(labeled.waits.configuredMs, 23);
  assert.equal(labeled.waits.measuredMs, null);
  assert.equal(labeled.waits.locations[0].file, null);
});

test('unknown categories and observed API waits with no configured duration', () => {
  const data = analyze(report(spec('one', result([
    step('unknown', 5, [], 'other'),
    step('page.waitForTimeout', 11, [], 'pw:api'),
    step('/* waitForTimeout(900) */', 5)
  ]))));
  assert.equal(data.waits.configuredMs, null);
  assert.equal(data.waits.measuredMs, 11);
  assert.equal(data.waits.count, 1);
  assert.equal(data.steps.length, 1);
});

test('partial execution, retry, failure chronology and skipped test', () => {
  const first = {
    ...result([step('open', 4)], 'failed'),
    startTime: '2026-01-01T00:00:00Z',
    error: { message: 'Failed /Users/owner/app/file.js token=abc\ntrace' }
  };
  const second = { ...first, startTime: '2026-01-01T00:00:10Z' };
  const data = analyze(report(
    spec('late', second),
    spec('early', first, result([step('open', 2), step('read', 8)])),
    spec('skip', result([], 'skipped'))
  ));
  assert.equal(data.tests, 3);
  assert.equal(data.attempts, 4);
  assert.equal(data.retries, 1);
  assert.equal(data.skipped, 1);
  assert.equal(data.firstFailure.title, 'early');
  assert.doesNotMatch(data.firstFailure.message, /Users|abc|trace/);
  assert.equal(data.slowest[0].durationMs, 100);
  assert.deepEqual(data.prefixes, []);
});

test('the first failure follows the expected status of each test', () => {
  const marked = (id, status, startTime) => {
    const fixture = spec(id, { ...result([], status), startTime, errors: status === 'failed' ? [{ message: 'known bug' }] : [] });
    fixture.tests[0].expectedStatus = 'failed';
    return fixture;
  };
  const known = marked('known', 'failed', '2026-01-01T00:00:00Z');
  assert.equal(analyze(report(known)).firstFailure, null);
  const fixed = marked('fixed', 'passed', '2026-01-01T00:00:10Z');
  assert.deepEqual(analyze(report(known, fixed)).firstFailure, { title: 'fixed', project: 'small', message: 'Unexpected pass' });
});

test('the first failure names the call that was waiting when the test timed out', () => {
  const timedOut = { ...result([], 'timedOut'), startTime: '2026-01-01T00:00:00Z', errors: [
    { message: 'Test timeout of 3000ms exceeded.' },
    { message: 'Error: locator.click: Test timeout of 3000ms exceeded.\nCall log:\n  - waiting for getByRole(\'button\')' },
  ] };
  assert.equal(analyze(report(spec('a', timedOut))).firstFailure.message, 'Error: locator.click: Test timeout of 3000ms exceeded.');
});

test('reject missing or duplicate data, allow a spec to run in two projects', () => {
  const example = spec('a', result([]));
  assert.throws(() => analyze({}), /suites/);
  assert.throws(() => analyze(report()), /対象/);
  assert.throws(() => analyze(report({ tests: [{}] })), /results/);
  assert.throws(() => analyze(report(example, example)), /重複/);
  example.tests.push({ ...example.tests[0], projectName: 'another' });
  assert.equal(analyze(report(example)).tests, 2);
});

test('global runner failure and incomplete step timing are not treated as success or zero', () => {
  const fixture = report(spec('a', result([
    step('Before Hooks', 4, [], 'hook'), step('open', undefined), step('save', 2)
  ])));
  fixture.errors = [{ message: 'worker crashed' }];
  const data = analyze(fixture);
  assert.equal(data.firstFailure.message, 'worker crashed');
  assert.equal(data.bodyMs, null);
});

test('retain relative paths and skip events from unrelated categories', () => {
  const fixture = report(spec('a', result([
    step('waitForTimeout(15)', 15, [], 'fixture'),
    { ...step('waitForTimeout(20)', 21), location: { file: 'src/team/name.js', line: 4 } }
  ])));
  const { waits } = analyze(fixture);
  assert.equal(waits.count, 1);
  assert.equal(waits.locations[0].file, 'src/team/name.js');
});

test('one early-diverging test does not shorten the shared prefix of the others', () => {
  const flow = (id, ...titles) => spec(id, result([...titles, id].map(title => step(title, 10))));
  const shared = ['login', 'cart', 'address'];
  const main = ['a', 'b', 'c'].map(id => flow(id, ...shared));
  assert.deepEqual(analyze(report(...main, flow('x', 'login', 'profile'))).prefixes,
    [{ project: 'small', steps: shared, count: 3, durationMs: 90 }]);
  // Two branches are reported separately, without counting login twice.
  const other = ['d', 'e'].map(id => flow(id, 'login', 'history'));
  assert.deepEqual(analyze(report(...main, ...other)).prefixes.map(p => [p.steps.length, p.count, p.durationMs]),
    [[3, 3, 90], [2, 2, 40]]);
});

test('report beforeEach shared by plain tests without test.step, but not beforeAll', () => {
  const hook = (title, line, steps) => ({ ...step(title, 70, steps, 'hook'), location: { file: 'tests/a.spec.js', line, column: 1 } });
  const wait = step('Wait for timeout', 20, [], 'pw:api');
  const fixture = step('Fixture "page"', 40, [step('Launch browser', 35, [], 'pw:api')], 'fixture');
  const plain = id => spec(id, result([
    step('Before Hooks', 140, [hook('beforeAll hook', 2, []), hook('beforeEach hook', 3, [fixture, wait])], 'hook'),
    step('Click', 5, [], 'pw:api')
  ]));
  const data = analyze(report(plain('one'), plain('two')));
  assert.deepEqual(data.sharedHooks, [{ project: 'small', file: 'tests/a.spec.js', line: 3, column: 1, count: 2, durationMs: 20 }]);
  assert.equal(data.waits.count, 2);
  assert.match(data.findings[1].evidence, /a\.spec\.js:3 の前処理を 2 件/);
  assert.deepEqual(analyze(report(plain('one'))).sharedHooks, []);
});
