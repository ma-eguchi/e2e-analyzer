'use strict';
const cases = require('../cases.cjs');

// Rank the checkout examples from changed statements, not from the test oracle.
// Unrecognized or ambiguous edits keep the ordinary smoke test first.
function select(changed) {
  const rules = [
    [/\bdiscount\s*=/, 'discount', c => c.code === 'SAVE200'],
    [/\bshipping\s*=/, 'delivery', c => c.qty > 1],
    [/\baccepted\s*=/, 'payment', c => c.payment === 'decline'],
    [/\.orders\.push\(/, 'order', c => c.count === 1],
    [/\bsession\.quantity\s*=/, 'basket', c => c.qty === 1],
  ];
  const matches = rules.filter(([pattern])=>changed.some(line=>pattern.test(line)));
  if (matches.length !== 1) return {id:cases[0].id, reason:'fallback'};
  const [,reason,predicate] = matches[0];
  return {id:cases.find(predicate).id,reason};
}

function scheduler(slots) {
  const queues = { first:[], fix:[], smoke:[], rest:[] };
  let active=0, lastFix=false;
  if (!Number.isInteger(slots) || slots < 1) throw Error('Invalid slot count');
  function drain() {
    while(active < slots) {
      // A repair can overtake pending checks, but cannot starve the first wave.
      const next = (!lastFix && queues.fix.shift()) || queues.first.shift() ||
        queues.fix.shift() || queues.smoke.shift() || queues.rest.shift();
      if (!next) return;
      lastFix = next.kind === 'fix';
      active++;
      Promise.resolve().then(next.work).then(next.resolve,next.reject).finally(()=>{
        active--;
        drain();
      });
    }
  }
  return (kind,work)=>new Promise((resolve,reject)=>{
    queues[kind].push({kind,work,resolve,reject});
    drain();
  });
}

module.exports = {select,scheduler};
