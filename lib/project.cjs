'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { inspectSource } = require('./inspect-source.cjs');
const { inspectResults, isE2EReport } = require('./inspect-results.cjs');

const excluded = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'coverage', 'artifacts',
  'playwright-report', 'test-results', 'blob-report', '__snapshots__', 'target', 'storybook-static']);
const configuration = /^(?:playwright(?:\.[\w-]+)*|e2e)\.config\.[cm]?[jt]s$/i;
const testFile = /(?:^|[.-])(?:spec|test|e2e)\.[cm]?[jt]sx?$/i;
const e2eFile = /\.e2e\.[cm]?[jt]sx?$/i;
const clean = s => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');
const within = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
function read(file, maxMiB) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maxMiB * 1024 * 1024) throw Error('Not a regular file or over ' + maxMiB + ' MiB.');
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

function loadResults(file) {
  let report;
  try { report = JSON.parse(read(file, 64)); }
  catch { throw Error('Cannot read Playwright or e2e JSON. Check the path, JSON format and 64 MiB limit.'); }
  return inspectResults(report);
}

// e2e supports a smaller glob language than the Node matcher. Never
// interpret braces, character classes or extglobs as runner syntax.
function e2eSelector(config) {
  if (config.dynamic) return name => e2eFile.test(name);
  const globs = config.testGlobs;
  if (!globs) return name => name.startsWith('tests/') && name.endsWith('.e2e.ts');
  if (!path.matchesGlob || globs.some(g => g.length >= 512 || !/^!?[\w./?* -]+$/.test(g))) return;
  const includes = globs.filter(g => !g.startsWith('!'));
  const excludes = globs.filter(g => g.startsWith('!')).map(g => g.slice(1));
  return name => includes.some(g => path.matchesGlob(name, g)) && !excludes.some(g => path.matchesGlob(name, g));
}

function scan(root, { input, auto = true, layers = false } = {}) {
  const configs = [], candidates = [], manifests = [], warnings = [], findings = [];
  const assertions = [];
  const reportPaths = new Set(), packages = [];
  const e2eScopes = [], e2ePackages = [];
  const e2e = { files: 0, declarations: 0, agentSteps: [] };
  const rel = file => clean(relative(root, file));
  const warn = (file, reason) => warnings.push({ file: rel(file) || '.', reason });
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { warn(dir, 'Could not list directory.'); return; }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith('.') || entry.isSymbolicLink()) continue;
      const file = path.join(dir, name);
      if (entry.isDirectory()) {
        if (!excluded.has(name) && !name.endsWith('-snapshots')) walk(file);
      } else if (entry.isFile()) {
        if (configuration.test(name)) configs.push(file);
        else if (/\.[cm]?[jt]sx?$/i.test(name)) candidates.push(file);
        else if (name === 'package.json') manifests.push(file);
      }
    }
  }
  walk(root);

  // Config strings and reporter filenames are untrusted data, never modules.
  function inside(base, value) {
    if (!value || path.isAbsolute(value) || value.includes('\0')) return;
    const file = path.resolve(base, value);
    if (within(root, file)) return file;
  }
  const scopes = [];
  for (const file of configs.sort()) {
    const base = path.dirname(file);
    const isE2E = /^e2e\./i.test(path.basename(file));
    let dirs = [];
    let matches;
    try {
      const config = inspectSource(read(file, 2), rel(file), { config: true });
      dirs = config.testDirs.map(d => inside(base, d)).filter(Boolean);
      if (dirs.length !== config.testDirs.length) warn(file, 'Ignored a non-local testDir.');
      if (config.dynamic) warn(file, 'Custom patterns or dynamic settings. File selection is approximate.');
      for (const name of config.reportFiles) {
        const candidate = inside(base, name);
        if (candidate) reportPaths.add(candidate);
      }
      if (isE2E) {
        matches = e2eSelector(config);
        if (!matches) warn(file, 'Unsupported e2e globs. Falling back to *.e2e.* files.');
      }
      if (!config.testDirs.length) dirs.push(base);
    } catch {
      warn(file, 'Could not parse config. Falling back to test filename conventions.');
      dirs = [base];
    }
    if (isE2E) {
      e2eScopes.push({ base, matches: matches ?? (name => e2eFile.test(name)) });
      reportPaths.add(path.join(base, '.e2e', 'report.json'));
    } else scopes.push({ base, dirs });
  }
  for (const file of manifests) {
    try {
      const pkg = JSON.parse(read(file, 2));
      const deps = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies];
      if (deps.some(d => d?.['@playwright/test'] || d?.playwright)) packages.push(path.dirname(file));
      if (deps.some(d => d?.e2e || d?.['@e2e-dev/web'])) e2ePackages.push(path.dirname(file));
    } catch { /* A manifest is only a fallback signal. */ }
  }

  let declarations = 0, files = 0;
  const filesToCheck = e2eScopes.length ? candidates : candidates.filter(file => testFile.test(file));
  for (const file of filesToCheck.sort()) {
    const e2eParents = e2eScopes.filter(s => within(s.base, file));
    const e2eConfigured = e2eParents.some(s => s.matches(relative(s.base, file)));
    const e2eLikely = e2eConfigured || (!e2eParents.length && e2eFile.test(file) && e2ePackages.some(dir => within(dir, file)));
    if (!testFile.test(file) && !e2eConfigured) continue;
    const hasPlaywrightConfig = scopes.some(s => within(s.base, file));
    const configured = scopes.some(s => s.dirs.some(dir => within(dir, file)));
    const outsidePlaywright = hasPlaywrightConfig && !configured;
    if (outsidePlaywright && !e2eConfigured && !e2eFile.test(file)) continue;
    const probable = configured || packages.some(dir => within(dir, file));
    let result;
    try { result = inspectSource(read(file, 2), rel(file), { layers, e2e: e2eLikely }); }
    catch {
      if (probable || e2eLikely) warn(file, 'Skipped unreadable, oversized (>2 MiB) or unparseable test source.');
      continue;
    }
    if (result.otherRunner || (!result.playwright && !result.e2e && (!probable || !result.declarations))) continue;
    if (result.e2e ? e2eParents.length && !e2eConfigured : outsidePlaywright) continue;
    if (!result.declarations && !result.findings.length) continue;
    if (result.e2e) {
      e2e.files++;
      e2e.declarations += result.declarations;
      for (const step of result.agentSteps) e2e.agentSteps.push({ file: rel(file), ...step });
    }
    files++;
    declarations += result.declarations;
    for (const item of result.findings) findings.push({ file: rel(file), ...item });
    if (layers) for (const item of result.assertions) assertions.push(item);
  }

  let runtime = null, report = null;
  if (input) {
    runtime = loadResults(input);
    report = within(root, input) ? rel(input) : clean(path.basename(input));
  } else if (auto) {
    for (const name of ['playwright-report/results.json','test-results/results.json','playwright-report.json',
      'playwright-results.json','test-results.json','results.json','report.json','.e2e/report.json']) reportPaths.add(path.join(root, name));
    const found = [];
    for (const file of reportPaths) {
      try {
        // Do not traverse symlinked directories, including directories in reporter config.
        if (!file.endsWith('.json') || fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) continue;
        const json = JSON.parse(read(file, 64));
        if (!Array.isArray(json?.suites) && !isE2EReport(json)) continue;
        found.push({ file, data: inspectResults(json) });
      } catch (err) {
        if (err.code !== 'ENOENT' && !['results.json','report.json'].includes(relative(root,file)))
          warn(file, 'Skipped unreadable or invalid Playwright or e2e report.');
      }
    }
    if (found.length === 1) {
      report = rel(found[0].file);
      runtime = found[0].data;
    } else if (found.length > 1) {
      warn(root, 'Multiple JSON reports found. Select one with --input.');
    }
  }
  if (!runtime && !files) {
    if (configs.length) throw Error('Config found but no readable test declarations. Check testDir, test globs and filenames or use --input.');
    throw Error('No Playwright or e2e tests or report found. Run in a test repository or pass --input results.json.');
  }
  return { configs: configs.map(rel), files, declarations, findings, warnings, report, runtime,
    ...(e2e.files ? { e2e } : {}),
    ...(layers ? { assertions } : {}) };
}

module.exports = { scan };
