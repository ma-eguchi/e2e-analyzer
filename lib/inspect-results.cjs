'use strict';

const { stripVTControlCharacters } = require('node:util');

const outcomes = new Map([
  ['expected', 'passed'], ['unexpected', 'failed'], ['flaky', 'flaky'], ['skipped', 'skipped'],
]);
const statuses = new Set(['passed', 'failed', 'skipped', 'timedOut', 'interrupted']);
const duration = value => Number.isFinite(value) && value >= 0 ? value : null;
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : 0;

function requireField(condition, name) {
  if (!condition) throw new Error('Invalid Playwright JSON report: ' + name);
}

// Keep identifiers useful without copying arbitrary reporter text or absolute paths.
function safeLabel(value) {
  return typeof value === 'string' && /^[\p{L}\p{N} _().-]{1,100}$/u.test(value) &&
    !/token|password|secret|cookie|authorization|[a-z0-9_-]{36,}/i.test(value);
}

// A file name locates the failing test, so words such as "password" must not hide it.
const safeSegment = value => /^[^:\p{C}\p{Zl}\p{Zp}]{1,255}$/u.test(value) && value !== '.' && value !== '..';

function safeFile(value) {
  if (typeof value !== 'string' || /:\/\/|[?#\x00-\x1f\x7f]/.test(value)) return 'unknown';
  const parts = value.replaceAll('\\', '/').split('/');
  const base = parts.at(-1);
  if (!safeSegment(base) || !/\.[cm]?[jt]sx?$/i.test(base)) return 'unknown';
  return parts.every(safeSegment) ? parts.join('/') : base;
}

function* entries(suites, parentFile) {
  requireField(Array.isArray(suites), 'suites must be an array');
  for (const suite of suites) {
    requireField(suite && (suite.specs !== undefined || suite.suites !== undefined), 'missing suite entries');
    const file = suite.file ?? parentFile;
    if (suite.specs !== undefined) {
      requireField(Array.isArray(suite.specs), 'specs must be an array');
      for (const spec of suite.specs) {
        requireField(Array.isArray(spec?.tests) && spec.tests.length, 'missing tests');
        for (const test of spec.tests) yield { test, file: spec.file ?? file, line: positive(spec.line) };
      }
    }
    if (suite.suites !== undefined) yield* entries(suite.suites, file);
  }
}

// Prefer the reporter's outcome. Older/custom reporters may only give attempts.
function outcome(test, expected, attempts) {
  if (test.status !== undefined) {
    requireField(outcomes.has(test.status), 'unknown test outcome');
    return outcomes.get(test.status);
  }
  if (!attempts.length) return 'skipped';
  if (attempts.every(r => r.status === expected)) return 'passed';
  if (attempts.some(r => r.status === expected)) return 'flaky';
  return 'failed';
}

const matchers = new Set([
  'toBe', 'toEqual', 'toContain', 'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled',
  'toBeChecked', 'toHaveText', 'toHaveCount', 'toHaveValue', 'toHaveURL', 'toContainText',
  'toHaveAttribute', 'toHaveTitle', 'toHaveScreenshot', 'toMatchSnapshot', 'toBeTruthy',
]);
const operations = new Set([
  'locator.click', 'locator.fill', 'locator.waitFor', 'locator.press', 'locator.innerText',
  'page.goto', 'page.waitForResponse', 'page.waitForFunction', 'page.waitForURL', 'page.waitForSelector',
  'page.waitForLoadState', 'page.click', 'page.fill', 'browserType.launch',
]);

function symptomOf(message, status) {
  if (status === 'passed') return 'Unexpected pass';
  const matcher = /\bexpect\([^\n]*?\)\.(?:not\.)?(\w+)\(/.exec(message)?.[1];
  if (matchers.has(matcher)) return 'Assertion: ' + matcher;
  if (/strict mode violation/i.test(message)) return 'Strict locator violation';
  if (/net::ERR_|ECONNREFUSED|ENOTFOUND/.test(message)) return 'Network error';
  if (/Target page, context or browser has been closed/.test(message)) return 'Page or browser closed';
  const operation = /\b((?:page|locator|browserType)\.\w+):/.exec(message)?.[1];
  const kind = status === 'timedOut' || /timeout|timed out/i.test(message) ? 'Timeout' : 'Failure';
  return operations.has(operation) ? kind + ': ' + operation : kind;
}

const e2eSymptoms = new Set([
  'ASSERTION_FAILED', 'ASSERTION_INCONCLUSIVE', 'ACTION_FAILED', 'ACTION_MAY_HAVE_COMMITTED',
  'LOCATOR_NOT_FOUND', 'MODEL_OUTPUT_INVALID', 'MODEL_PROVIDER_FAILED', 'MODEL_UNAVAILABLE',
  'REPLAY_STALE', 'STEP_BUDGET_EXHAUSTED', 'STEP_NO_CONCLUSION', 'STEP_TIMEOUT',
  'OPERATION_TIMEOUT', 'UNEXPECTED_PASS', 'NOT_ACTIONABLE', 'TEST_SETUP_FAILED',
]);

// Messages in the errors list can end with an excerpt of the test source. Drop those lines,
// because the assertions next to the failing line do not describe the failure.
const sourceExcerpt = /^[> ] *\d* \|.*$/gm;

function messageOf(error) {
  const raw = error?.message ?? error;
  return typeof raw === 'string' ? stripVTControlCharacters(raw.slice(0, 8192)).replace(sourceExcerpt, '') : '';
}

// When a test times out, Playwright first records an error that only states the time limit.
// The call that was still waiting is recorded in a later error. An assertion that failed by
// itself has a Timeout line, which an interrupted assertion does not have.
const timeLimit = /^(?:Test timeout|"\w+" hook timeout) of \d+ms exceeded/;
const interruptedCall = /^(?:\w*Error: )?[\w.]+: Test timeout of \d+ms exceeded/;
const interruptedAssertion = /^(?:\w*Error: )?expect\((?:locator|page)\)\.[^\n]* failed(?![^]*\nTimeout:)/m;

function primaryError(result) {
  const first = result?.error ?? result?.errors?.[0];
  if (!timeLimit.test(messageOf(first))) return first;
  return [interruptedCall, interruptedAssertion]
    .map(pattern => result.errors?.find(error => pattern.test(messageOf(error)))).find(Boolean) ?? first;
}

function recordFailure(groups, result, location, e2e = false) {
  const error = primaryError(result);
  const message = messageOf(error);
  const symptom = e2e && e2eSymptoms.has(error?.code) ? error.code : symptomOf(message, result?.status);
  // Raw locator and stack strings stay in the in-memory key only.
  const locator = e2e ? error?.details?.locator :
    /(?:^|\n)\s*(?:Locator:\s*|-\s*waiting for )((?:getBy\w+|locator)\([^\n]+)/i.exec(message)?.[1];
  const site = e2e ? error?.source : result?.errorLocation ?? error?.location;
  const frame = typeof error?.stack === 'string' && error.stack.match(/^\s*at .*?[\\/]([^\\/\n]+:\d+):\d+\)?$/m);
  const origin = typeof site?.file === 'string' && positive(site.line) ? [site.file, site.line] : frame?.[1];
  const evidence = (typeof locator === 'string' && locator) || origin;
  const key = evidence ? JSON.stringify([symptom, evidence]) : Symbol();
  if (!groups.has(key)) groups.set(key, { symptom, count: 0, locations: new Set() });
  const group = groups.get(key);
  group.count++;
  group.locations.add(location);
}

function emptySummary(wallMs, runnerErrors) {
  return {
    tests: 0, attempts: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, retries: 0,
    wallMs: duration(wallMs), runnerErrors, slowest: [], groups: [],
  };
}

function finish(summary, groups) {
  summary.slowest = summary.slowest.sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
  summary.groups = Array.from(groups.values(), g => ({ ...g, locations: [...g.locations] }))
    .sort((a, b) => b.count - a.count);
  return summary;
}

function isE2EReport(report) {
  return report?.schemaVersion === 'report-1' && report.run?.runner?.name === 'e2e';
}

function valid(condition, field) {
  if (!condition) throw new Error('Invalid e2e JSON report: ' + field);
}

function counter(n) {
  valid(Number.isSafeInteger(n) && n >= 0, 'invalid usage counter');
  return n;
}

// Read individual calls across retries. Prompt-cache reads are part of the
// input tokens, and are unrelated to replaying a recorded UI action.
function agentUsage(steps, totals) {
  const usage = {
    agentSteps: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0,
    modelTokens: totals?.modelTokens == null ? null : counter(totals.modelTokens),
    modelCachedTokens: totals?.modelCachedTokens == null ? null : counter(totals.modelCachedTokens),
    replayed: 0, stale: 0, handedOff: 0, missed: 0,
  };
  const accounting = new Set();
  let incomplete = false;
  for (const step of steps) {
    valid(typeof step?.kind === 'string', 'invalid step');
    if (step.kind !== 'agent') continue;
    usage.agentSteps++;
    switch (step.cache?.mode) {
      case 'self-finalized': usage.replayed++; break;
      case 'agent-concluded':
        // e2e 0.26 also uses this mode when strict replay stops before the model.
        if (step.error?.code === 'REPLAY_STALE') usage.stale++;
        else usage.handedOff++;
        break;
      case 'missed': usage.missed++; break;
    }
    const model = step.model;
    const calls = step.metrics?.modelCalls ?? model?.calls;
    if (calls == null) usage.modelCalls = null;
    else if (usage.modelCalls !== null) usage.modelCalls += counter(calls);
    if (!model) {
      if (calls !== 0) incomplete = true;
      continue;
    }
    usage.inputTokens += counter(model.inputTokens);
    usage.outputTokens += counter(model.outputTokens);
    if (calls !== 0) accounting.add(['provider', 'adapter-upper-bound'].includes(model.tokenAccounting)
      ? model.tokenAccounting : 'unknown');
  }
  const split = usage.inputTokens + usage.outputTokens;
  if (incomplete || split !== (usage.modelTokens ?? split)) {
    usage.inputTokens = usage.outputTokens = null;
    if (!usage.modelTokens) usage.modelTokens = null;
    usage.tokenAccounting = 'unknown';
  } else {
    usage.modelTokens ??= split;
    usage.tokenAccounting = accounting.size > 1 ? 'mixed' : [...accounting][0] ?? 'none';
  }
  return usage;
}

// report-1 stores serial members on their group, leaving each result's
// attempts empty. A skipped predecessor can prevent a member running at all.
function serialMembers(groups) {
  const byGroup = new Map();
  for (const group of groups) {
    valid(typeof group?.id === 'string' && !byGroup.has(group.id) && Array.isArray(group.attempts), 'serial group');
    const tests = new Map();
    byGroup.set(group.id, tests);
    for (const attempt of group.attempts) {
      valid(Array.isArray(attempt?.members), 'serial members');
      for (const member of attempt.members) {
        valid(typeof member?.testId === 'string', 'serial member id');
        if (!tests.has(member.testId)) tests.set(member.testId, []);
        if (member.status !== 'skipped' || ['explicit', 'fixme', 'todo'].includes(member.skip?.cause))
          tests.get(member.testId).push(member);
      }
    }
  }
  return byGroup;
}

function inspectE2E(run) {
  valid(['passed', 'failed', 'blocked', 'error', 'interrupted'].includes(run.status), 'run status');
  valid(Array.isArray(run.results) && Array.isArray(run.errors) && Array.isArray(run.serialGroups), 'run arrays');
  const summary = { ...emptySummary(run.durationMs, run.errors.length), runner: 'e2e', status: run.status, interrupted: 0 };
  const groups = new Map(), serial = serialMembers(run.serialGroups), steps = [];
  for (const result of run.results) {
    valid(Array.isArray(result?.attempts), 'attempts');
    if (result.selected === false) continue;
    const status = result.status === 'timed-out' ? 'failed' : result.status;
    valid(['passed', 'flaky', 'failed', 'skipped', 'interrupted'].includes(status), 'test status');
    let attempts = result.attempts;
    if (result.serialGroupId !== undefined) {
      const members = serial.get(result.serialGroupId);
      valid(members && typeof result.testId === 'string' && !attempts.length, 'serial member reference');
      attempts = members.get(result.testId) ?? [];
    }
    summary.tests++;
    summary[status]++;
    summary.attempts += attempts.length;
    summary.retries += Math.max(0, attempts.length - 1);
    let durationMs = 0;
    for (const attempt of attempts) {
      valid(['passed','failed','timed-out','interrupted','skipped'].includes(attempt?.status), 'attempt status');
      valid(Array.isArray(attempt.steps) && duration(attempt.durationMs) !== null, 'attempt data');
      durationMs += attempt.durationMs;
      for (const step of attempt.steps) steps.push(step);
    }
    const file = safeFile(result.file);
    const line = positive(result.source?.line);
    const project = safeLabel(result.targetId) ? result.targetId : 'unknown';
    if (status === 'failed') {
      const last = attempts.findLast(a => a.status === 'failed' || a.status === 'timed-out');
      const site = last?.error?.source;
      const location = site?.file && positive(site.line) ? safeFile(site.file) + ':' + site.line :
        line ? file + ':' + line : file;
      recordFailure(groups, { error: last?.error, status: result.status === 'timed-out' ? 'timedOut' : 'failed' }, location, true);
    }
    if (attempts.length && status !== 'skipped') summary.slowest.push({ file, line, project, durationMs });
  }
  summary.usage = agentUsage(steps, run.usage);
  return finish(summary, groups);
}

function inspectResults(report) {
  if (isE2EReport(report)) return inspectE2E(report.run);
  requireField(report?.errors === undefined || Array.isArray(report.errors), 'errors must be an array');
  const groups = new Map();
  const summary = emptySummary(report?.stats?.duration, report?.errors?.length ?? 0);
  for (const { test, file: source, line } of entries(report?.suites)) {
    requireField(Array.isArray(test?.results), 'results must be an array');
    const expected = test.expectedStatus ?? 'passed';
    requireField(statuses.has(expected), 'unknown expected status');
    const attempts = test.results.filter(r => {
      requireField(statuses.has(r?.status), 'unknown attempt status');
      return r.status !== 'skipped' && r.status !== 'interrupted';
    });
    const status = outcome(test, expected, attempts);
    summary.tests++;
    summary[status]++;
    summary.attempts += test.results.length;
    summary.retries += Math.max(0, test.results.length - 1);
    const file = safeFile(source);
    const name = test.projectName || test.projectId;
    const project = safeLabel(name) ? name : 'unknown';
    if (status === 'failed') {
      const last = attempts.findLast(r => r.status !== expected);
      recordFailure(groups, last, line ? file + ':' + line : file);
    }
    if (status !== 'skipped' && attempts.length && attempts.every(r => duration(r.duration) !== null)) {
      const durationMs = attempts.reduce((total, r) => total + r.duration, 0);
      summary.slowest.push({ file, line, project, durationMs });
    }
  }
  requireField(summary.tests || summary.runnerErrors, 'no tests or runner errors');
  return finish(summary, groups);
}

module.exports = { inspectResults, isE2EReport, primaryError };
