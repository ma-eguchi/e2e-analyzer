'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const pkg = require('../package.json');
const { scan } = require('../lib/project.cjs');
const command = Object.keys(pkg.bin)[0];
const cli = path.resolve(__dirname, '..', pkg.bin[command]);
const spec = "import { test } from '@playwright/test';\ntest('item', async ({page}) => page.waitForTimeout(500));";
const report = JSON.stringify({ suites: [{ specs: [{ file: 'a.spec.ts', line: 8, tests: [
  { status: 'unexpected', results: [{status: 'failed', duration: 31, error: {message: 'PRIVATE'}}] }
] }] }], stats: {duration: 52} });

function project(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pw-scan-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const file = name => path.join(root, name);
  function write(name, contents) {
    fs.mkdirSync(path.dirname(file(name)), {recursive: true});
    fs.writeFileSync(file(name), contents);
  }
  function run(...args) {
    return spawnSync(process.execPath, [cli, ...args], {cwd: root, encoding: 'utf8'});
  }
  return { root, file, write, run };
}

test('respects local testDir, ignores other runners, symlinks and generated directories', t => {
  const {root, write, file, run} = project(t);
  write('playwright.config.ts', "require('fs').writeFileSync('ran',''); export default {testDir:'e2e'}");
  write('e2e/a.spec.ts', spec);
  write('e2e/unit.test.ts', "import {test} from 'vitest'; test('unit', ()=>{})");
  for (const dir of ['unit','e2e/.cache','e2e/test-results','e2e/node_modules']) write(dir+'/b.spec.ts', spec);
  fs.symlinkSync(file('unit'), file('e2e/link'));
  fs.symlinkSync(file('unit/b.spec.ts'), file('e2e/b.spec.ts'));
  const before = fs.readdirSync(root);
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.files, 1);
  assert.equal(data.declarations, 1);
  assert.equal(data.findings[0].file, 'e2e/a.spec.ts');
  assert.deepEqual(fs.readdirSync(root), before);
});

test('handles auto-detection, disambiguation and explicit report selection', t => {
  const {root, write, run} = project(t);
  write('playwright.config.js', "module.exports = {reporter:[['json', {outputFile:'ci/run.json'}]]}");
  write('a.spec.ts', spec);
  write('ci/run.json', report);
  assert.equal(scan(root).report, 'ci/run.json');
  assert.equal(run('--fail-on', 'error').status, 1);
  assert.equal(run('--fail-on', 'error', '--no-report').status, 0);
  assert.equal(run('--fail-on', 'warning', '--no-report').status, 1);
  write('results.json', report);
  const data = scan(root);
  assert.equal(data.runtime, null);
  assert.match(data.warnings[0].reason, /Multiple/);
  const result = run('--json', '--input', 'results.json');
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).runtime.failed, 1);
  assert.doesNotMatch(result.stdout, /PRIVATE/);
});

test('scans the config directory for a project that does not set testDir', t => {
  const {write, run} = project(t);
  write('playwright.config.ts', "export default {projects:[{name:'desktop'},{name:'mobile',testDir:'mobile'}]}");
  write('mobile/a.spec.ts', spec);
  write('e2e/b.spec.ts', spec.replace("test('item'", "test.only('item'"));
  const result = run('--json', '--no-report', '--fail-on', 'error');
  assert.equal(result.status, 1, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.files, 2);
  assert.equal(data.findings.find(f => f.rule === 'focused-test').file, 'e2e/b.spec.ts');
});

test('report-only diagnosis, invalid reports, and usage errors have distinct outcomes', t => {
  const {write, run} = project(t);
  assert.equal(run().status, 2);
  write('broken.json','{}');
  write('run.json', report);
  for (const args of [['--input','broken.json'], ['--input','run.json','--no-report'], ['--fail-on','info'], ['--oops']])
    assert.equal(run(...args).status, 2);
  assert.match(run('--input','run.json').stdout, /1 unexpected/);
  write('broken.spec.ts', '@');
  write('playwright.config.ts', 'export default {}');
  write('ok.spec.ts', spec.replace("test('item'", "test.only('item'"));
  const result = run('--json', '--fail-on', 'error');
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).warnings[0].file, 'broken.spec.ts');
});

test('escapes HTML and refuses outputs through links before creating directories', t => {
  const {write, file, run} = project(t);
  write('<script>.spec.ts', spec);
  assert.equal(run('--out','reports').status, 0);
  const html = fs.readFileSync(file('reports/'+command+'.html'), 'utf8');
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  fs.symlinkSync(file('reports'), file('link'));
  assert.equal(run('--out','link/deep').status, 2);
  assert.ok(!fs.existsSync(file('reports/deep')));
  fs.mkdirSync(file('blocked'));
  fs.symlinkSync(file('<script>.spec.ts'), file('blocked/'+command+'.html'));
  assert.equal(run('--out','blocked').status, 2);
  assert.equal(fs.readFileSync(file('<script>.spec.ts'),'utf8'), spec);
  assert.ok(!fs.existsSync(file('blocked/'+command+'.json')));
});
