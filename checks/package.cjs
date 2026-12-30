'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pkg = require('../package.json');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'playwright-consumer-'));
const cwd = path.join(temp, 'app');
const command = Object.keys(pkg.bin)[0];
// A publish dry run still needs a real local tarball and install in the temporary project.
const localEnv = { ...process.env, npm_config_dry_run: 'false' };
const exec = (name, args, opts = {}) =>
  execFileSync(name, args, { cwd, encoding: 'utf8', timeout: 120000, env: localEnv, ...opts });

try {
  const [pack] = JSON.parse(exec('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp], { cwd: root }));
  assert.deepEqual(pack.files.map(f => f.path).sort(), [...pkg.files, 'LICENSE', 'README.md', 'package.json'].sort());
  assert.equal(pack.files.find(f => f.path === pkg.bin[command]).mode & 0o111, 0o111);
  fs.mkdirSync(path.join(cwd, 'e2e'), { recursive: true });
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  write('package.json', '{"name":"local-consumer","private":true}');
  write('playwright.config.ts', "require('node:fs').writeFileSync('executed', 'yes'); export default {testDir:'e2e'}");
  write('e2e/cart.spec.ts', "import { test } from '@playwright/test'; test('cart', async ({page}) => { await page.waitForTimeout(123) })");
  exec('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', path.join(temp, pack.filename)]);
  const modules = path.join(cwd, 'node_modules');
  assert.equal(fs.existsSync(path.join(modules, '@playwright/test')), false);
  assert.equal(fs.realpathSync(path.join(modules, '.bin', command)), path.join(modules, pkg.name, pkg.bin[command]));
  // Never allow npx to fetch a different package if the local binary is missing.
  const env = { ...localEnv, npm_config_offline: 'true', npm_config_yes: 'false' };
  const npx = (...args) => exec('npx', [command, ...args], { env });
  assert.equal(npx('--version').trim(), pkg.version);
  assert.match(npx(), /e2e\/cart\.spec\.ts:1:\d+  123 ms/);
  const output = JSON.parse(npx('--out', 'reports', '--json'));
  assert.equal(output.findings[0].rule, 'fixed-wait');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'reports', command + '.json'))), output);
  assert.match(fs.readFileSync(path.join(cwd, 'reports', command + '.html'), 'utf8'), /cart\.spec\.ts/);
  write('e2e/price.spec.ts', "import { test, expect } from '@playwright/test'; test('price', () => expect(2 * 100).toBe(200));");
  const preview = JSON.parse(npx('--layers', 'preview', '--json'));
  assert.equal(preview.layers.requests, 0);
  assert.equal(preview.layers.rows[0].layer, 'unit');
  write('e2e/order.e2e.ts', "import {test} from 'e2e'; test('order', async ({agent}) => agent.act('private step'));");
  const mixed = JSON.parse(npx('--no-report', '--json'));
  assert.equal(mixed.e2e.agentSteps[0].method, 'act');
  assert.doesNotMatch(JSON.stringify(mixed), /private step/);
  assert.ok(!fs.existsSync(path.join(modules, 'e2e')));
  assert.ok(!fs.existsSync(path.join(cwd, 'executed')));
  console.log('Verified %s, %d files, local npx %s, JSON and HTML', pack.filename, pack.files.length, command);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
