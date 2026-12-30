'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { version } = require('../package.json');
const { scan } = require('./project.cjs');
const { describe, terminal, save } = require('./scan-report.cjs');

const help = `E2E Analyzer ${version} · local Playwright and e2e diagnostics
Usage: e2e-analyzer [directory] [options]

  --input FILE       Analyze this Playwright or e2e JSON report in addition to source
  --no-report        Disable automatic report discovery
  --out DIR          Write e2e-analyzer.html and e2e-analyzer.json
  --layers MODE      preview (local rules) or openai (send matcher and signal labels to OpenAI)
  --json             Print the complete JSON summary to stdout
  --fail-on LEVEL    none (default), error, or warning
  -h, --help         Show help
  -v, --version      Show version

Paths are relative to the working directory. No tests or config code are run.
Exit: 0 completed, 1 findings at the selected threshold, 2 invalid input or usage.`;

async function diagnose(args) {
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    layers: { type: 'string' }, input: { type: 'string' }, out: { type: 'string' }, 'no-report': { type: 'boolean' },
    'fail-on': { type: 'string', default: 'none' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
  } });
  if (v.help || v.version) return console.log(v.help ? help : version);
  if (positionals.length > 1 || v.input === '' || v.out === '') throw Error('Check the paths. See --help.');
  if (v.input && v['no-report']) throw Error('--no-report cannot be combined with --input.');
  const level = v['fail-on'];
  if (!['none', 'warning', 'error'].includes(level)) throw Error('--fail-on must be none, warning or error.');
  let root;
  try {
    root = fs.realpathSync(positionals[0] ?? '.');
    if (!fs.statSync(root).isDirectory()) throw Error();
  } catch { throw Error('Expected an existing directory. Use --input for Playwright or e2e JSON.'); }
  const { assertions, ...data } = scan(root, {
    input: v.input && path.resolve(v.input), auto: !v['no-report'], layers: v.layers !== undefined,
  });
  const result = describe(data, version);
  if (v.layers !== undefined) result.layers = await require('./layers.cjs').analyzeLayers(assertions, v.layers);
  if (v.out) save(path.resolve(v.out), result);
  if (v.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(terminal(result));
    if (v.out) console.log('Saved ' + path.join(v.out, 'e2e-analyzer.html') + ' and e2e-analyzer.json');
  }
  const { error, warning } = result.totals;
  if ((level !== 'none' && error) || (level === 'warning' && warning)) process.exitCode = 1;
}

async function run(args) {
  try { await diagnose(args); }
  catch (err) {
    process.exitCode = 2;
    console.error('E2E Analyzer:', err.message);
  }
}
module.exports = { run };
