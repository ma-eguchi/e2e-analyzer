const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Reporter = require('../lib/reporter.cjs');
const { analyze } = require('../lib/analyze.cjs');
const { inspectResults } = require('../lib/inspect-results.cjs');

test('リトライは同じテストの試行としてまとめ、環境変数なしでも出力する', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyzer-'));
  const saved = process.env.E2E_ANALYZER_REPORT;
  delete process.env.E2E_ANALYZER_REPORT;
  t.after(() => {
    fs.rmSync(dir, { recursive: true });
    if (saved !== undefined) process.env.E2E_ANALYZER_REPORT = saved;
  });
  const outputFile = path.join(dir, 'nested', 'report.json');
  const reporter = new Reporter({ outputFile });
  let ok = false;
  const location = { file: path.resolve('e2e/flaky.spec.ts'), line: 7, column: 1 };
  const flaky = { id: 'id-1', title: 'flaky', location, expectedStatus: 'passed', ok: () => ok, parent: { project: () => ({ name: 'web' }) } };
  const attempt = { duration: 5, startTime: new Date(0), steps: [], errors: [] };
  reporter.onTestEnd(flaky, { ...attempt, status: 'failed', retry: 0, errors: [{ message: 'boom' }] });
  ok = true;
  reporter.onTestEnd(flaky, { ...attempt, status: 'passed', retry: 1 });
  reporter.onEnd({ status: 'passed', startTime: new Date(0), duration: 10 });

  const report = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
  assert.equal(report.suites[0].specs.length, 1);
  assert.equal(report.suites[0].specs[0].ok, true);
  const { tests, attempts, retries } = analyze(report);
  assert.deepEqual({ tests, attempts, retries }, { tests: 1, attempts: 2, retries: 1 });
  const { flaky: count, slowest } = inspectResults(report);
  assert.equal(count, 1);
  assert.deepEqual(slowest, [{ file: 'e2e/flaky.spec.ts', line: 7, project: 'web', durationMs: 10 }]);
});

test('keeps the locator and the location that are needed to group failures', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyzer-'));
  const saved = process.env.E2E_ANALYZER_REPORT;
  delete process.env.E2E_ANALYZER_REPORT;
  t.after(() => {
    fs.rmSync(dir, { recursive: true });
    if (saved !== undefined) process.env.E2E_ANALYZER_REPORT = saved;
  });
  const outputFile = path.join(dir, 'report.json');
  const reporter = new Reporter({ outputFile });
  const locator = "Error: expect(locator).toBeVisible() failed\n\nLocator: getByTestId('total')\nExpected: visible\nReceived: SECRET\nTimeout: 300ms";
  const file = path.resolve('e2e/helper.ts');
  [[locator, 1], [locator, 2], ['Error: boom', 9], ['Error: boom', 9]].forEach(([message, line], i) => reporter.onTestEnd(
    { id: 'id-' + i, title: 'test ' + i, location: { file: path.resolve('e2e/a.spec.ts'), line: i + 1, column: 1 },
      expectedStatus: 'passed', ok: () => false, parent: { project: () => ({ name: 'web' }) } },
    { status: 'failed', retry: 0, duration: 5, startTime: new Date(0), steps: [], errors: [{ message, location: { file, line, column: 3 } }] }));
  reporter.onEnd({ status: 'failed', startTime: new Date(0), duration: 10 });

  const text = fs.readFileSync(outputFile, 'utf8');
  assert.doesNotMatch(text, /SECRET/);
  assert.ok(!text.includes(JSON.stringify(process.cwd()).slice(1, -1)));
  assert.deepEqual(inspectResults(JSON.parse(text)).groups, [
    { symptom: 'Assertion: toBeVisible', count: 2, locations: ['e2e/a.spec.ts:1', 'e2e/a.spec.ts:2'] },
    { symptom: 'Failure', count: 2, locations: ['e2e/a.spec.ts:3', 'e2e/a.spec.ts:4'] },
  ]);
});
