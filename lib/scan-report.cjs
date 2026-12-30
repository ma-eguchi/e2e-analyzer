'use strict';
const fs = require('node:fs');
const path = require('node:path');

const rules = {
  'focused-test': ['error', 'Remove .only before merging. It can exclude other tests.'],
  'fixed-wait': ['warning', 'Wait for a visible result or a specific response instead of sleeping.'],
  'forced-action': ['warning', 'Check why normal actionability checks fail before forcing the action.'],
  'network-idle': ['warning', 'Assert the expected page state. Background requests can delay network idle.'],
  'serial-suite': ['info', 'Check for shared state before running these tests in parallel.'],
  'skipped-test': ['info', 'Review the skipped coverage and track when to restore it.'],
};
function describe(scan, version) {
  const findings = scan.findings.map(item => {
    const [severity, advice] = rules[item.rule];
    return { ...item, severity, advice };
  });
  const totals = { error: 0, warning: 0, info: 0 };
  for (const f of findings) totals[f.severity]++;
  const { runtime: r } = scan;
  if (r) {
    totals.error += r.failed + r.runnerErrors + (r.interrupted ?? 0);
    if (r.runner === 'e2e' && r.status !== 'passed' &&
        !r.failed && !r.runnerErrors && !r.interrupted) totals.error++;
    totals.warning += r.flaky;
  }
  totals.warning += scan.warnings.length;
  return { schemaVersion: 1, version, ...scan, findings, totals };
}

const place = item => [item.file, item.line, item.column].filter(Boolean).join(':');
const ruleName = item => item.rule + (item.ms == null ? '' : ' (' + item.ms + ' ms)');
const seconds = n => n == null ? 'unknown' : (n / 1000).toFixed(2) + ' s';
const plural = (n, name) => n + " " + name + (n === 1 ? "" : "s");
const summary = d => `${plural(d.files, 'test file')} · ${plural(d.declarations, 'static test declaration')} · ${plural(d.configs.length, 'config')}`;
const totalLine = d => `${plural(d.totals.error, 'error')} · ${plural(d.totals.warning, 'warning')} · ${plural(d.totals.info, 'note')}`;
const runtimeLine = r => `${r.tests} tests · ${r.passed} expected · ${r.failed} unexpected · ${r.flaky} flaky · ${r.skipped} skipped · ${r.retries} retries · ${r.runnerErrors} runner errors · ${seconds(r.wallMs)} elapsed`;
const hint = 'No run measured. Pass --input results.json (Playwright JSON) or --input .e2e/report.json (e2e).';
const agentSummary = e => 'e2e · ' + plural(e.files, 'file') + ' · ' + plural(e.agentSteps.length, 'static agent call');
function usageLine(r) {
  const u = r.usage;
  return 'e2e · ' + r.status + ' · ' + r.interrupted + ' interrupted · ' +
    (u.modelCalls ?? 'unknown') + ' model calls · ' + (u.modelTokens ?? 'unknown') +
    ' tokens (' + u.tokenAccounting + ') · ' + (u.inputTokens ?? 'unknown') + ' input · ' +
    (u.outputTokens ?? 'unknown') + ' output · ' + (u.modelCachedTokens ?? 'unknown') +
    ' model cache tokens · ' + u.replayed + ' replayed · ' +
    u.stale + ' stale · ' + u.handedOff + ' handed off · ' + u.missed + ' cache misses';
}
const scope = 'Static counts describe source locations, not executions. Loops, projects and helpers can change the totals.';

const layerNotice = 'Advisory only. No tests are skipped or changed automatically.';
const noLayers = 'No supported assertions found in the scanned test source.';
const layerSummary = l => plural(l.rows.length, 'assertion') + ' · ' + (l.mode === 'preview'
  ? 'Offline preview · local rules only · no API calls'
  : 'OpenAI Decisions · ' + l.model + ' · ' + plural(l.requests, 'request'));
const decision = row => row.layer + (row.confidence == null ? '' : ' · confidence ' + row.confidence.toFixed(2));
const evidence = row => [row.matcher, ...row.signals].join(' · ');
const plain = text => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ');

function layerLines(l) {
  const lines = ['Test layers · ' + layerSummary(l), layerNotice];
  if (!l.rows.length) lines.push(noLayers);
  for (const row of l.rows.slice(0, 5)) {
    lines.push(`[${decision(row)}] ${place(row)}`, '  Evidence  ' + evidence(row),
      '  Why       ' + row.reason, '  Next      ' + row.task, '  Example   ' + row.example);
  }
  if (l.rows.length > 5) lines.push('  +' + (l.rows.length - 5) + ' more. Use --json or --out for all assertions.');
  return lines.map(plain);
}

function terminal(d) {
  const lines = ['E2E Analyzer ' + d.version, summary(d), totalLine(d), ''];
  if (d.e2e) {
    lines.push(agentSummary(d.e2e));
    for (const a of d.e2e.agentSteps.slice(0, 5)) lines.push('  agent.' + a.method + '  ' + place(a));
  }
  for (const [id, [severity, advice]] of Object.entries(rules)) {
    const matches = d.findings.filter(f => f.rule === id);
    if (!matches.length) continue;
    lines.push(`[${severity}] ${id} × ${matches.length}  ${advice}`);
    for (const item of matches.slice(0, 5))
      lines.push('  ' + place(item) + (item.ms == null ? '' : '  ' + item.ms + ' ms'));
    if (matches.length > 5) lines.push('  +' + (matches.length - 5) + ' more. Use --json or --out for all locations.');
  }
  if (d.files && !d.findings.length) lines.push('No static rule matches.');
  for (const w of d.warnings) lines.push('[warning] ' + w.file + '  ' + w.reason);
  lines.push(scope, '');
  const r = d.runtime;
  if (!r) lines.push(hint);
  else {
    lines.push('Recorded run · ' + d.report, runtimeLine(r));
    if (r.usage) lines.push(usageLine(r));
    for (const g of r.groups.slice(0, 5)) lines.push('  ' + g.symptom + ' × ' + g.count + '  ' + g.locations[0]);
    if (r.groups.length > 5) lines.push('  More groups in --json or --out.');
    if (r.slowest.length) lines.push('Slowest tests (including retries)');
    for (const t of r.slowest) lines.push('  ' + seconds(t.durationMs) + '  ' + place(t) + '  ' + t.project);
  }
  if (d.layers) lines.push('', ...layerLines(d.layers));
  return lines.join('\n');
}

const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');
function table(headers, rows) {
  if (!rows.length) return '';
  return `<div class="scroll"><table><thead><tr>${headers.map(h => '<th>' + esc(h) + '</th>').join('')}</tr></thead>
    <tbody>${rows.map(row => '<tr>' + row.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('')}</tbody></table></div>`;
}
function layerSection(l) {
  if (!l) return '';
  return `<section><h2>Test layers</h2><p>${esc(layerSummary(l))}</p><small>${layerNotice}</small>
${l.rows.length ? l.rows.map(row => `
<article><h3>${esc(decision(row))}</h3>
<p><code>${esc(place(row))}</code><br><small>Evidence · ${esc(evidence(row))}</small></p>
<p>${esc(row.reason)}</p><p><b>Next step</b> · ${esc(row.task)}</p>
<p><b>Example</b><br><code style="white-space:pre-wrap">${esc(row.example)}</code></p></article>`).join('')
    : '<p>' + noLayers + '</p>'}</section>`;
}
function html(d) {
  const r = d.runtime;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>E2E Analyzer | Playwright and e2e diagnostics</title><style>
*{box-sizing:border-box}body{margin:0;background:#f1f5f4;color:#173448;font:16px/1.6 system-ui,sans-serif}
main{max-width:1080px;margin:auto;padding:32px clamp(14px,4vw,50px)}header{border-bottom:2px solid;padding:0 0 12px;font-weight:750}
h1{font-size:clamp(26px,5vw,38px);letter-spacing:-.03em;line-height:1.2}h2{margin-top:0;font-size:21px}
section{background:white;border:1px solid #d5e2df;border-radius:12px;padding:clamp(14px,3vw,28px);margin:18px 0}
p{overflow-wrap:anywhere}strong{display:block;background:#daefe9;color:#075847;padding:12px;border-radius:8px}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left;font-size:14px}
th{white-space:nowrap;background:#edf3f2}th,td{padding:10px;border-bottom:1px solid #dbe4e2;vertical-align:top}
td{overflow-wrap:anywhere;min-width:85px}td:last-child{min-width:190px}small{color:#486474}
</style></head><body><main><header>E2E Analyzer　v${esc(d.version)}</header>
<h1>Playwright and e2e diagnostics</h1><strong>${totalLine(d)}</strong>
<section><h2>Source scan</h2><p>${summary(d)}</p><small>${scope}</small>
${d.e2e ? '<h3>'+esc(agentSummary(d.e2e))+'</h3>'+table(['Agent method','Location'],d.e2e.agentSteps.map(a=>['agent.'+a.method,place(a)])) : ''}
${d.configs.length ? '<p>Config files · ' + d.configs.map(esc).join(', ') + '</p>' : ''}
${table(['Scope warning','Details'],d.warnings.map(w=>[w.file,w.reason]))}</section>
<section><h2>Recorded run</h2>${!r ? '<p>'+hint+'</p>' : `<p>${esc(d.report)}</p><p>${runtimeLine(r)}</p>
${r.usage ? '<p>'+esc(usageLine(r))+'</p>' : ''}
${r.groups.length ? '<h3>Failure symptoms</h3><p>Similar symptoms can have different causes.</p>' : ''}
${table(['Symptom','Tests','Locations'],r.groups.map(g=>[g.symptom,g.count,g.locations.join(', ')]))}
${r.slowest.length ? '<h3>Slowest tests including retries</h3>' : ''}
${table(['Duration','Project','Location'],r.slowest.map(t=>[seconds(t.durationMs),t.project,place(t)]))}`}</section>
<section><h2>Static findings · ${d.findings.length}</h2>
${table(['Level','Rule','Location','Suggested check'],d.findings.map(f=>[f.severity,ruleName(f),place(f),f.advice])) ||
  (d.files ? 'No static rule matches.' : 'No source files analyzed.')}</section>${layerSection(d.layers)}</main></body></html>`;
}

function save(dir, data) {
  let parent = dir;
  while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  if (fs.realpathSync(parent) !== parent) throw Error('Output path must not traverse symbolic links.');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.realpathSync(dir) !== dir) throw Error('Output path must not traverse symbolic links.');
  const output = [['e2e-analyzer.json', JSON.stringify(data, null, 2) + '\n'], ['e2e-analyzer.html', html(data)]];
  for (const [name] of output) {
    const stat = fs.lstatSync(path.join(dir,name), { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Refusing to write through a link or special file.');
  }
  for (const [name, content] of output) fs.writeFileSync(path.join(dir,name), content);
}
module.exports = { describe, terminal, html, save };
