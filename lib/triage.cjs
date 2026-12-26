'use strict';

const { stripVTControlCharacters } = require('node:util');
const { specs } = require('./analyze.cjs');
const cases = require('../cases.cjs');
const catalog = new Map(cases.map(item => [item.id, item]));
const methods = ['slow', 'lean', 'fork'];
const checks = ['CHECK_TOTAL', 'CHECK_CART', 'CHECK_COUNT', 'CHECK_STATUS'];
const fields = ['id', 'project', 'check', 'expected', 'actual', 'phase'];
const unknown = (id = 'unknown', project = 'unknown') => ({
  id, project, check: 'unknown', expected: null, actual: null, phase: 'unknown',
});

// Wire format: never forward exception text, paths, arbitrary titles or notes.
function validateObservation(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      Object.keys(row).length !== fields.length || !fields.every(k => Object.hasOwn(row, k))) return false;
  const { id, project, check, expected, actual, phase } = row;
  if (!(id === 'unknown' || catalog.has(id)) || !(project === 'unknown' || methods.includes(project))) return false;
  if (check === 'unknown') return expected === null && actual === null && phase === 'unknown';
  if (!checks.includes(check) || !['case', 'setup'].includes(phase)) return false;
  return [expected, actual].every(v => check === 'CHECK_STATUS'
    ? ['完了', '失敗'].includes(v) : Number.isSafeInteger(v) && v >= 0);
}

function observation(title, name, result) {
  const id = catalog.has(title) ? title : 'unknown';
  const project = methods.includes(name) ? name : 'unknown';
  const fallback = unknown(id, project);
  if (result.status !== 'failed' || result.errors?.length > 1) return fallback;
  const message = result.error?.message ?? result.errors?.[0]?.message;
  if (typeof message !== 'string') return fallback;
  const first = stripVTControlCharacters(message).split(/\r?\n/, 1)[0];
  const match = /^(?:Error: )?MISMATCH (\{.*\})$/.exec(first);
  if (!match) return fallback;
  try {
    const detail = JSON.parse(match[1]);
    const row = { ...detail, project };
    // A shared beforeAll may report the setup case under a different test.
    if (!validateObservation(row) || (row.phase !== 'setup' && row.id !== id)) return fallback;
    return row;
  } catch {
    return fallback;
  }
}

function observations(report) {
  const rows = [];
  for (const spec of specs(report?.suites)) {
    for (const test of spec.tests) {
      for (const result of test.results) {
        if (result.status === 'passed' || result.status === 'skipped') continue;
        rows.push(observation(spec.title, test.projectName ?? test.projectId, result));
      }
    }
  }
  for (const _ of report.errors ?? []) rows.push(unknown());
  if (!rows.length && (report.stats?.unexpected > 0 || ['failed', 'timedout', 'interrupted'].includes(report.stats?.status)))
    rows.push(unknown());
  return rows;
}

// The no-code card cases have no payment surcharge. The two-item order
// ships free, so half of its total gives the unit price for this fixture.
const basePrice = qty => cases.find(c => c.payment === 'card' && !c.code && c.qty === qty)?.total;
const shipping = basePrice(1) - basePrice(2) / 2;
function totalCandidates(item, actual) {
  const candidates = [];
  // The declined-payment fixture may lack its own no-code counterpart.
  // Only use a peer whose quantity, code and quoted total also agree.
  const peers = cases.filter(c => c.qty === item.qty && c.code === item.code && c.total === item.total);
  const noCode = cases.find(c => !c.code && c.qty === item.qty && c.total === actual &&
    peers.some(peer => peer.payment === c.payment));
  if (item.code && noCode && actual > item.total)
    candidates.push({ cause: 'coupon', reason: '割引後の金額が同じ数量のコード未使用時の金額と一致' });
  if (item.qty === 2 && shipping > 0 && actual - item.total === shipping)
    candidates.push({ cause: 'shipping', reason: `送料無料の数量で通常の送料 ${shipping} 円分だけ超過` });
  return candidates;
}

function diagnoseOne(row) {
  const unresolved = { cause: 'unknown', reason: '購入デモの既知の故障に絞り込める証拠が不足' };
  if (!validateObservation(row)) return unresolved;
  const { check, id, expected, actual, phase } = row;
  const item = catalog.get(id);
  if (!item || expected === actual) return unresolved;
  if (check === 'CHECK_CART' && expected === 1 && actual === 2)
    return { cause: 'cart', reason: '購入前のカートに商品が1点の想定で2点ある' };
  if (phase !== 'case') return unresolved;
  if (check === 'CHECK_STATUS' && item.status === expected && expected === '失敗' && actual === '完了')
    return { cause: 'decline', reason: '決済拒否を想定した注文が完了した' };
  if (check === 'CHECK_COUNT' && item.count === expected && expected === 1 && actual === 2)
    return { cause: 'duplicate', reason: '購入後の注文が1件の想定で2件ある' };
  if (check === 'CHECK_TOTAL' && item.total === expected) {
    const candidates = totalCandidates(item, actual);
    if (candidates.length === 1) return candidates[0];
  }
  return unresolved;
}

function diagnose(rows) {
  // Negative controls within the same delivery and project. A charge on a
  // no-code order can also explain the delta observed on a discounted order.
  const conflicts = new Set();
  for (const row of rows) {
    if (!validateObservation(row) || row.check !== 'CHECK_TOTAL' || row.phase !== 'case') continue;
    const item = catalog.get(row.id);
    if (!item || item.total !== row.expected || row.actual <= row.expected) continue;
    const key = row.project + '/' + (row.actual - row.expected);
    if (!item.code) conflicts.add('coupon/' + key);
    if (item.qty === 1) conflicts.add('shipping/' + key);
  }
  return rows.map(row => {
    const finding = diagnoseOne(row);
    if (!['coupon', 'shipping'].includes(finding.cause)) return finding;
    const key = finding.cause + '/' + row.project + '/' + (row.actual - row.expected);
    return conflicts.has(key)
      ? { cause: 'unknown', reason: 'この原因が当てはまらない注文でも同額の超過を観測' }
      : finding;
  });
}

module.exports = { observations, validateObservation, diagnose };
