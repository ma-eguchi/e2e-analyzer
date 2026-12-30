'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspectSource } = require('../lib/inspect-source.cjs');

const config = source => inspectSource(source, 'playwright.config.ts', { config: true });
const rules = result => result.findings.map(f => f.rule);

test('reads TS config, projects and JSON output options without running user code', () => {
  const result = config(`
    import { defineConfig as make } from '@playwright/test';
    throw new Error("must never run");
    const base = { testDir: 'e2e' } as const;
    const outputFile = 'ci/results.json';
    const projects = [{ testDir: 'mobile' }, { testDir: "e2e" }];
    const metadata = { testDir: 'unrelated' };
    export default make({ ...base, projects, reporter: [
      ['junit', { outputFile: 'wrong.xml' }], ['json', { outputFile }]
    ] } satisfies PlaywrightTestConfig);
  `);
  assert.equal(result.playwright, true);
  assert.deepEqual(result.testDirs, ['e2e', 'mobile']);
  assert.deepEqual(result.reportFiles, ['ci/results.json']);
  assert.equal(result.dynamic, false);
});

test('projects without testDir use the config directory unless the config sets one', () => {
  for (const [source, expected] of [
    ["{ projects: [{ name: 'desktop' }, { name: 'mobile', testDir: 'mobile' }] }", ['mobile', '.']],
    ["{ testDir: 'e2e', projects: [{ name: 'desktop' }, { testDir: 'mobile' }] }", ['e2e', 'mobile']],
    ["{ ...base, projects: [{ name: 'desktop' }, { testDir: 'mobile' }] }", ['e2e', 'mobile']],
    ["{ projects: [{ ...mobile, name: 'a' }, { ...mobile, name: 'b' }] }", ['mobile']],
    ["{ projects: [{ name: 'desktop', ...unknown }, { testDir: 'mobile' }] }", ['mobile']],
  ]) {
    const { testDirs } = config("const base = { testDir: 'e2e' }; const mobile = { testDir: 'mobile' }; export default " + source);
    assert.deepEqual(testDirs, expected, source);
  }
});

test('CJS config reports patterns and dynamic paths as incomplete', () => {
  for (const code of ['testMatch: /spec/', 'testIgnore: "**/unit/**"', 'testDir: process.env.E2E', '...custom']) {
    const result = config(`
      const { defineConfig } = require('playwright/test');
      module.exports = defineConfig({ projects: [{testDir:'known'}], ${code} });
    `);
    assert.deepEqual(result.testDirs, ['known']);
    assert.equal(result.dynamic, true);
  }
  assert.ok(config('module.exports = load()').dynamic);
});

test('counts aliases and scoped fixtures, skipping conditional guards and shadowed parameters', () => {
  const result = inspectSource(`
    import { test as base } from '@playwright/test';
    const t = base.extend<{ x: string }>({});
    const identity = <T>(x: T) => x;
    for (const title of cases) {
      const scoped = t.extend({});
      scoped(title, async () => {});
    }
    scoped("unbound", cb);
    function unrelated(t) { t.only('shadowed', cb); }
    t.describe.serial.only("suite", () => {
      t.only('active', cb);
      t.skip('deferred', cb);
      t.fixme('later', {tag: '@x'}, async () => {});
      t.skip(cond, 'guard');
      t.skip(({ browserName }) => browserName === 'webkit', 'guard');
      t.fail(cond, 'guard');
      t.skip();
    });
    t.describe.configure({ mode: 'serial' });
  `, 'cart.spec.ts');
  assert.equal(result.declarations, 4);
  assert.deepEqual(rules(result), [
    'serial-suite', 'focused-test', 'focused-test', 'skipped-test', 'skipped-test', 'serial-suite',
  ]);
});

test('recognizes require, namespaced imports and local fixtures', () => {
  for (const [statement, binding] of [
    ["const { test: suite } = require('./fixtures')", 'suite'],
    ["import * as pw from 'playwright/test'", 'pw.test'],
    ["import { test } from '../lib/test.cjs'", 'test'],
    ["const setup = require('@playwright/test').test", 'setup'],
  ]) {
    const result = inspectSource(statement + '; ' + binding + '.only("case", fn);', 'suite.spec.js');
    assert.equal(result.playwright, true);
    assert.equal(result.declarations, 1);
    assert.deepEqual(rules(result), ['focused-test']);
  }
});

test('recognizes a local fixture that is renamed to test on import', () => {
  for (const statement of ["import { authTest as test } from './fixtures'", "const { authTest: test } = require('./fixtures')"]) {
    const result = inspectSource(statement + "; test.only('case', fn);", 'suite.spec.js');
    assert.equal(result.playwright, true);
    assert.equal(result.declarations, 1);
    assert.deepEqual(rules(result), ['focused-test']);
  }
  assert.equal(inspectSource("import { check as test } from 'other-runner'; test.only('case', fn);", 'a.spec.js').declarations, 0);
});

test('flags explicit alternative test runners only in files without Playwright', () => {
  for (const source of ['vitest', '@jest/globals', 'mocha', 'node:test']) {
    for (const statement of [`import { test } from '${source}';`, `const {test} = require('${source}');`]) {
      assert.equal(inspectSource(statement, 'unit.test.js').otherRunner, true);
      const mixed = inspectSource(statement + "import { expect } from '@playwright/test';", 'suite.spec.js');
      assert.equal(mixed.otherRunner, undefined);
    }
  }
});

test('findings contain rule IDs and one-based locations, never source text', () => {
  const result = inspectSource(`// page.waitForTimeout(12)
const code = "test.only('secret', fn)";
  page.waitForTimeout(1_000);
page?.waitForTimeout(delay);
await page.waitForLoadState('networkidle');
page.goto(url, { waitUntil: 'networkidle' });
await page.locator('secret').click({force:true});
await page.fill('input', value, {force: false});
page.on('click', () => {});
const jsx = <span>test.skip('secret', fn)</span>;`, 'cart.spec.tsx');
  assert.deepEqual(result.findings.slice(0,2), [
    { rule: 'fixed-wait', line: 3, column: 3, ms: 1000 },
    { rule: 'fixed-wait', line: 4, column: 1 },
  ]);
  assert.deepEqual(rules(result), ['fixed-wait','fixed-wait','network-idle','network-idle','forced-action']);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.throws(() => inspectSource('function (', 'invalid.spec.js'), SyntaxError);
});
