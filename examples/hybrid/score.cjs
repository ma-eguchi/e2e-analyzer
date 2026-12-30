'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { inspectResults } = require('../../lib/inspect-results.cjs');
const { plans } = require('./run.cjs');
const cases = require('../../cases.cjs');
const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function verdict(row, seen, report) {
  const { mode, id, claim, actual, orders, code, bug } = row;
  const item = cases.find(c=>c.id===id);
  const expected = { cart:1, total:item.total, count:item.count, status:item.status };
  const pw = mode==='playwright';
  const faulty = bug!=='none';
  const result = pw ? report.suites[0].specs[0].tests[0].results[0] : report.run.results[0].attempts[0];
  const error = result?.error;
  const passed = code===0 && result?.status==='passed';
  const failed = code===1 && result?.status==='failed';
  const target = faulty ? actual : expected[claim];
  const cartJudge = mode==='judge' && claim==='cart';
  const submitted = orders.length===1 && orders[0].payment===item.payment && orders[0].qty===String(item.qty)
    && orders[0][bug==='typo'?'coupon':'code']===item.code && (bug!=='typo'||!Object.hasOwn(orders[0],'code'));
  // A replay mismatch is a warning, not evidence for a specific defect.
  if (mode==='replay' && code===2 && result.status==='failed' && error?.code==='REPLAY_STALE') return 'stale';
  if (cartJudge ? orders.length!==0 : !submitted) return passed ? 'wrong-path-pass' : 'blocked';
  if (mode==='judge') {
    const judgment = result.steps.find(s=>s.kind==='agent' && s.api==='agent.assert');
    if (seen?.[claim] !== target || !judgment) return 'blocked';
    if (passed && judgment.status==='passed') return faulty ? 'miss' : 'clean';
    if (failed && judgment.error?.code==='ASSERTION_FAILED') return faulty ? 'detected' : 'false-positive';
    return 'blocked';
  }
  if(!seen || !Object.keys(expected).every(k=>seen[k]!=null)) return 'blocked';
  if (passed) {
    if (faulty) return 'miss';
    return Object.keys(expected).every(k=>seen[k]===expected[k]) ? 'clean':'wrong-path-pass';
  }
  const match=error?.message?.match(/^(?:Error: )?MISMATCH (\{[^\n]+\})$/);
  if(!failed || !match) return 'blocked';
  const m=JSON.parse(match[1]);
  if (m.id!==id || m.expected!==expected[m.key] || seen[m.key]!==m.actual || m.expected===m.actual) return 'blocked';
  if (!faulty) return 'false-positive';
  return m.key===claim && seen[claim]===actual ? 'detected' : 'other-failure';
}

function readBatch(dir,mode) {
  const rows=fs.readFileSync(path.join(dir, mode+'.jsonl'),'utf8').trim().split('\n').map(s=>JSON.parse(s)).sort((a,b)=>a.index-b.index);
  assert.equal(rows.length,plans[mode].length);
  return rows.map((row,i)=>{
    assert.equal(row.index,i);
    assert.equal(row.label,mode+'-'+i);
    assert.equal(row.mode,mode);
    const [bug,id,claim,actual] = plans[mode][i];
    assert.deepEqual([row.bug,row.id,row.claim,row.actual],[bug,id,claim,actual]);
    assert(row.waitMs>=0 && row.elapsedMs>row.waitMs && !row.signal);
    const folder=path.join(dir,row.label);
    const report=load(path.join(folder,'report.json'));
    const file=path.join(folder,'observed.json');
    const seen=fs.existsSync(file)?load(file):null;
    const runtime=inspectResults(report);
    assert.equal(runtime.tests,1);
    assert.equal(runtime.attempts,1);
    if(mode==='playwright') assert.equal(report.suites[0].specs[0].title,id);
    else assert.equal(report.run.results[0].testId,'checkout.e2e.ts::'+id);
    const outcome=verdict(row,seen,report);
    return { ...row, seen, outcome, error: report.run?.results[0]?.attempts[0]?.error?.code,
      usage: runtime.usage || { modelTokens:0, modelCalls:0, inputTokens:0, outputTokens:0, replayed:0 } };
  });
}
function summarize(rows) {
  const sum = fn => rows.reduce((n,r)=>n+fn(r),0);
  const mean = fn => +(sum(fn)/rows.length/1000).toFixed(3);
  const count = label=>rows.filter(r=>r.outcome===label).length;
  const usage = key=>rows.some(r=>r.usage[key]==null) ? null : sum(r=>r.usage[key]);
  const cached = rows.some(r=>r.usage.modelTokens !== 0 && r.usage.modelCachedTokens == null)
    ? null : sum(r=>r.usage.modelCachedTokens ?? 0);
  const faults=rows.filter(r=>r.bug!=='none');
  const latency=rows.map(r=>r.elapsedMs).sort((a,b)=>a-b);
  return {n: rows.length, faults: faults.length, detected:count('detected'), missed:count('miss'),
    stale:count('stale'), clean:count('clean'), falsePositives:count('false-positive'),
    wrongPathPass:count('wrong-path-pass'), blocked:count('blocked'), otherFailure:count('other-failure'),
    faultPasses:faults.filter(r=>r.code===0).length,
    faultyAlerts:faults.filter(r=>r.outcome==='detected'||r.outcome==='stale').length,
    controlFailures:rows.filter(r=>r.bug==='none'&&r.code!==0).length,
    queuedSeconds:mean(r=>r.waitMs), serviceSeconds:mean(r=>r.elapsedMs-r.waitMs),
    cumulativeSeconds:+(sum(r=>r.elapsedMs-r.waitMs)/1000).toFixed(3),
    meanSeconds:mean(r=>r.elapsedMs), p95Seconds:+(latency[Math.ceil(.95*rows.length)-1]/1000).toFixed(3),
    maxSeconds:+(latency.at(-1)/1000).toFixed(3),
    cached, cacheMisses:usage('missed'), handoffs:usage('handedOff'),
    calls:usage('modelCalls'), tokens:usage('modelTokens'), input:usage('inputTokens'),
    output:usage('outputTokens'), replayed:usage('replayed')};
}
// Export only known labels, measured numbers and verdicts, never prompts, URLs or raw failures.
function measurements(batches) {
  const lines=['mode,index,bug,case,check,exit,outcome,queueMs,responseMs,calls,input,output,tokens,modelCachedTokens,replayed,handoffs,cacheMisses'];
  for (const rows of Object.values(batches)) for (const r of rows) {
    const u=r.usage;
    lines.push([r.mode,r.index,r.bug,r.id,r.claim,r.code,r.outcome,r.waitMs.toFixed(3),r.elapsedMs.toFixed(3),
      u.modelCalls,u.inputTokens,u.outputTokens,u.modelTokens,u.modelCachedTokens,u.replayed,u.handedOff,u.missed].join(','));
  }
  return lines.join('\n')+'\n';
}
if(require.main===module){
  const dir=path.resolve(process.argv[2]);
  const modes=process.argv.slice(3);
  const batches={}, summary={};
  for(const mode of modes.length?modes:Object.keys(plans)){
    assert(Object.hasOwn(plans,mode));
    batches[mode]=readBatch(dir,mode);
    summary[mode]=summarize(batches[mode]);
  }
  console.log(JSON.stringify(summary,null,2));
  if(!modes.length) {
    fs.writeFileSync(path.join(dir,'analysis.json'),JSON.stringify({summary,batches},null,2)+'\n');
    fs.writeFileSync(path.join(dir,'measurements.csv'),measurements(batches));
  }
}
module.exports={verdict,readBatch,summarize};
