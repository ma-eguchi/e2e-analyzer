'use strict';

const { stripVTControlCharacters } = require('node:util');
const { win32 } = require('node:path');

// A missing observation is different from an observed duration of zero.
const ms = n => Number.isFinite(n) && n >= 0 ? n : null;
const add = (a = 0, b) => a === null || b === null ? null : a + b;
const subtract = (a, b) => a === null || b === null ? null : ms(a - b);

function label(value) {
  return stripVTControlCharacters(String(value ?? '')).split(/[\r\n]/)[0]
    .replace(/(?<![\w.])(?:[A-Za-z]:)?[\\/](?:[^\s\\/]+[\\/])+([^\s\\/]+)/g, '$1')
    .replace(/\S+@\S+\.\S+/g, '[email]')
    .replace(/\b(token|password|cookie|authorization)\s*[:=].*/ig, '$1=[redacted]')
    .slice(0, 240);
}

function* specs(suites) {
  if (!Array.isArray(suites)) throw new Error('Playwright JSON の suites が不正です');
  for (const suite of suites) {
    if (suite.specs !== undefined && !Array.isArray(suite.specs)) throw new Error('specs が不正です');
    yield* suite.specs ?? [];
    yield* specs(suite.suites ?? []);
  }
}

function count(map, key, metadata, durationMs) {
  const item = map.get(key) ?? { ...metadata, count: 0, durationMs: 0 };
  item.count++;
  item.durationMs = add(item.durationMs, durationMs);
  map.set(key, item);
}

const timeout = /^(?:page\.)?waitForTimeout(?:\(\s*(\d+(?:\.\d+)?)\s*\))?$|^Wait for timeout(?: (\d+)ms)?$/i;

function recordWait(step, match, state) {
  // A named test.step may enclose the API event. Prefer the actual call site.
  const call = step.steps?.find(s => s.category === 'pw:api' && timeout.test(s.title)) ?? step;
  const loc = call.location ?? step.location;
  const site = {
    file: loc?.file ? label(win32.isAbsolute(loc.file) ? win32.basename(loc.file) : loc.file) : null,
    line: ms(loc?.line),
    column: ms(loc?.column),
    ms: ms(Number(match[1] ?? match[2]))
  };
  const measured = ms(call.duration);
  count(state.sites, JSON.stringify(site), site, measured);
  state.configured = add(state.configured, site.ms);
  state.waitMs = add(state.waitMs, measured);
  state.calls++;
  return measured;
}

function inspect(steps, state, sequence, root = true) {
  if (!Array.isArray(steps)) throw new Error('steps が不正です');
  let waits = 0, accounted = 0;
  for (const step of steps) {
    const { category, title } = step;
    const duration = ms(step.duration);
    const business = (!category || category === 'test.step') && typeof title === 'string';
    const match = (business || category === 'pw:api') && timeout.exec(title);
    if (match) {
      const measured = recordWait(step, match, state);
      waits = add(waits, measured);
      accounted = add(accounted, measured);
      continue;
    }

    const nested = inspect(step.steps ?? [], state, sequence, false);
    waits = add(waits, nested.waits);
    const net = subtract(duration, nested.waits);
    if (business) {
      // Exclusive durations keep nested business steps and waits out of their parent.
      count(state.steps, title, { title: label(title) }, subtract(duration, nested.accounted));
      if (root) sequence.push({ title, durationMs: net });
    }
    accounted = add(accounted, business ? duration : nested.accounted);
    if (root && category === 'hook' && /^before/i.test(title)) {
      state.setup = add(state.setup, net);
    } else if (root && (business || category === 'pw:api' || category === 'expect')) {
      state.body = add(state.body, net);
    }
  }
  return { waits, accounted };
}

// Each test contributes to one group and one maximal common prefix.
// Reserve the last business step as the scenario's own assertion/action.
function prefixes(groups) {
  const result = [];
  for (const { project, sequences } of groups.values()) {
    if (sequences.length < 2) continue;
    const steps = [];
    let durationMs = 0;
    for (const [index, step] of sequences[0].entries()) {
      if (!sequences.every(s => s[index]?.title === step.title)) break;
      steps.push(label(step.title));
      for (const s of sequences) durationMs = add(durationMs, s[index].durationMs);
    }
    result.push({ project, steps, count: sequences.length, durationMs });
  }
  return result.sort((a, b) => b.durationMs - a.durationMs);
}

function analyze(report) {
  const state = { sites: new Map(), steps: new Map(), configured: 0, waitMs: 0, calls: 0 };
  const groups = new Map(), seen = new Set(), slowest = [], failures = [];
  let tests = 0, attempts = 0, retries = 0, skipped = 0, testMs = 0, complete = true;
  for (const spec of specs(report?.suites)) {
    if (!Array.isArray(spec.tests) || !spec.tests.length) throw new Error('tests がありません');
    for (const test of spec.tests) {
      const { results } = test;
      if (!Array.isArray(results)) throw new Error('results がありません');
      const project = label(test.projectName ?? test.projectId);
      const title = label(spec.title);
      const key = JSON.stringify([test.projectId ?? project, spec.id]);
      if (spec.id && seen.has(key)) throw new Error('同一プロジェクト内で spec ID が重複しています');
      seen.add(key);
      tests++;
      attempts += results.length;
      retries += Math.max(0, results.length - 1);
      if (!results.length || results.at(-1).status === 'skipped') skipped++;
      let durationMs = 0;
      for (const result of results) {
        if (!result.status) throw new Error('試行の status がありません');
        if (result.status === 'skipped') continue;
        durationMs = add(durationMs, ms(result.duration));
        testMs = add(testMs, ms(result.duration));
        if (result.status !== 'passed') {
          const message = label(result.error?.message ?? result.errors?.[0]?.message ?? result.status);
          failures.push({ title, project, message, time: Date.parse(result.startTime) + result.duration });
        }
        if (!result.steps?.some(s => s.category)) complete = false;
        const sequence = [];
        inspect(result.steps ?? [], state, sequence);
        if (result !== results.at(-1)) continue;
        slowest.push({ title, project, durationMs });
        sequence.pop();
        if (!sequence.length) continue;
        const groupId = JSON.stringify([project, sequence[0].title]);
        const group = groups.get(groupId) ?? { project, sequences: [] };
        group.sequences.push(sequence);
        groups.set(groupId, group);
      }
    }
  }
  if (!tests) throw new Error('対象のテストがありません');
  if (!slowest.length) complete = false;
  const first = failures.sort((a, b) => a.time - b.time)[0];
  let firstFailure = first ? { title: first.title, project: first.project, message: first.message } : null;
  if (!firstFailure && report.errors?.length) {
    firstFailure = { title: 'Playwright', project: '', message: label(report.errors[0].message ?? report.errors[0].value) };
  }
  const candidates = prefixes(groups);
  const waits = {
    count: complete || state.calls ? state.calls : null,
    configuredMs: complete || state.calls ? state.configured : null,
    measuredMs: complete || state.calls ? state.waitMs : null,
    locations: Array.from(state.sites.values(), ({ durationMs, ...site }) => ({ ...site, measuredMs: durationMs }))
  };
  const findings = [];
  if (waits.count) findings.push({
    evidence: `固定待ちを ${waits.count} 回観測`,
    recommendation: '画面の表示や応答を条件に待つ',
    risk: '通信が遅い場合や描画の途中でも状態を正しく判定できるか確認する'
  });
  for (const candidate of candidates) findings.push({
    evidence: `${candidate.steps.join(' → ')} が ${candidate.count} 件で共通`,
    recommendation: '処理と入力の一致を確認し、準備状態を再利用できるか検討する',
    risk: '名前の一致だけでは省略できない。状態の独立性と通し操作での検出能力を確認する'
  });
  slowest.sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1));
  if (slowest[0]?.durationMs != null) findings.push({
    evidence: `最長のテストは ${slowest[0].title}（試行合計 ${slowest[0].durationMs} ms）`,
    recommendation: '時間のかかった操作や再試行を調べる',
    risk: '並列実行時はテスト時間の合計と経過時間が異なる'
  });
  return {
    tests, attempts, skipped, retries, wallMs: ms(report.stats?.duration), testMs,
    setupMs: state.setup ?? null, bodyMs: state.body ?? null,
    waitMs: waits.measuredMs, waits, steps: [...state.steps.values()],
    prefixes: candidates, slowest: slowest.slice(0, 5), firstFailure, findings
  };
}

module.exports = { analyze, specs, label };
