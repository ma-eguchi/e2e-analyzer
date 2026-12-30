'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { inspectSource } = require('../lib/inspect-source.cjs');
const { scan } = require('../lib/project.cjs');

function project(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'e2e-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, contents) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  return { root, write };
}

const checkout = `import { test as run, expect } from 'e2e';
run('PRIVATE', async ({ agent, app, screen }) => {
  await app.open('/PRIVATE');
  await agent.act("PRIVATE");
  await expect(screen.getByTestId('total')).toHaveText('PRIVATE');
});`;
const report = JSON.stringify({ schemaVersion: 'report-1', run: {
  runner: { name: 'e2e' }, status: 'passed', durationMs: 100, errors: [], serialGroups: [],
  results: [{ testId: 'one', file: 'tests/a.e2e.ts', targetId: 'web', status: 'passed',
    attempts: [{ status: 'passed', durationMs: 12, steps: [] }] }],
} });

test('e2e finds static agent calls, aliases and parameterized sites without keeping prompts', () => {
  const source = inspectSource(`import { test, describe as group } from '@e2e-dev/web';
    import { expect } from 'e2e';
    group.only('PRIVATE', () => {
      test.for([1, 2])('case %s', async (n, { agent: bot, screen }) => {
        // bot.act("PRIVATE")
        await bot.act('PRIVATE');
        await bot.assert('PRIVATE');
        await bot.waitFor('PRIVATE');
        await bot['extract']('PRIVATE', {schema});
        await screen.getByText('PRIVATE').waitFor();
        await expect(screen.getByText('PRIVATE')).toBeVisible();
      });
      test.skipIf(true)('later', async () => {});
      test.todo('PRIVATE');
      test.setup('login', { sessions: ['PRIVATE'] }, async () => {});
    });`, 'tests/pay.e2e.ts', { layers: true });
  assert.equal(source.playwright, false);
  assert.equal(source.e2e, true);
  assert.equal(source.declarations, 4);
  assert.deepEqual(source.findings.map(f => f.rule), ['focused-test', 'skipped-test']);
  assert.deepEqual(source.agentSteps.map(s => s.method), ['act', 'assert', 'waitFor', 'extract']);
  assert.ok(source.assertions[0].signals.includes('parameterized'));
  assert.doesNotMatch(JSON.stringify(source), /PRIVATE/);
});

test('e2e and Playwright configs scope their own runners without evaluating either file', t => {
  const {root, write} = project(t);
  write('playwright.config.ts', "export default { testDir: './pw' }");
  write('e2e.config.ts', "throw Error('PRIVATE'); export default { targets: [] } satisfies E2EConfig");
  const pw = "import {test} from '@playwright/test'; test('PW', async ({page}) => page.waitForTimeout(5))";
  write('pw/kept.spec.ts', pw);
  write('tests/dropped.spec.ts', pw);
  write('tests/cart.e2e.ts', checkout);
  write('pw/dropped.e2e.ts', checkout);
  write('tests/wrong.e2e.ts', "import { test } from 'vitest'; test.only('unit', fn)");
  const result = scan(root, { layers: true });
  assert.deepEqual(result.configs, ['e2e.config.ts', 'playwright.config.ts']);
  assert.equal(result.files, 2);
  assert.equal(result.declarations, 2);
  assert.deepEqual(result.e2e, { files: 1, declarations: 1,
    agentSteps: [{file: 'tests/cart.e2e.ts', method: 'act', line: 4, column: 9}] });
  assert.deepEqual(result.findings.map(f => f.rule), ['fixed-wait']);
  assert.equal(result.assertions[0].matcher, 'toHaveText');
  assert.ok(result.assertions[0].signals.includes('navigation'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('a Playwright spec using the e2e suffix still follows testDir and is not marked as AI', t => {
  const { root, write } = project(t);
  write('playwright.config.ts', "export default {testDir: 'tests'}");
  write('e2e.config.ts', 'export default {}');
  write('tests/cart.e2e.ts', "import { test } from '@playwright/test'; test('pw', async ({agent}) => agent.act())");
  write('tests/login.e2e.ts', "import { test } from 'e2e'; test('login', async ({app}) => app.open())");
  const result = scan(root);
  assert.equal(result.files, 2);
  assert.deepEqual(result.e2e, { files: 1, declarations: 1, agentSteps: [] });
});

test('e2e supports direct imports, package-backed fixtures, and report-only scans', t => {
  const { root, write } = project(t);
  write('.e2e/report.json', report);
  assert.equal(scan(root).runtime.runner, 'e2e');
  write('tests/a.e2e.ts', checkout);
  assert.equal(scan(root, { auto: false }).e2e.files, 1);
  assert.equal(scan(root, { auto: false }).runtime, null);
  write('package.json', JSON.stringify({ devDependencies: { e2e: '0.26.1' } }));
  write('tests/b.e2e.ts', checkout.replace("from 'e2e'", "from './fixtures'"));
  assert.equal(scan(root).e2e.files, 2);
  write('results.json', JSON.stringify({suites: [], errors: [{}]}));
  assert.match(scan(root).warnings[0].reason, /Multiple/);
  assert.equal(scan(root, {input: path.join(root, '.e2e/report.json')}).runtime.passed, 1);
});

test('e2e honors literal include/exclude globs and output directories in nested projects', {
  skip: !path.matchesGlob,
}, t => {
  const { root, write } = project(t);
  write('ui/e2e.config.mts', `import { defineConfig as config } from 'e2e';
    const files = ['suite/**/*.ts', '!suite/wip/**'] as const;
    export default config({ tests: files, output: 'artifacts/run' });`);
  write('ui/suite/testcase.ts', checkout);
  write('ui/suite/wip/excluded.e2e.ts', checkout);
  write('ui/tests/excluded.e2e.ts', checkout);
  write('ui/artifacts/run/report.json', report);
  const result = scan(root);
  assert.equal(result.e2e.files, 1);
  assert.equal(result.report, 'ui/artifacts/run/report.json');
  assert.equal(result.e2e.agentSteps[0].file, 'ui/suite/testcase.ts');
});
