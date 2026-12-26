'use strict';

// One queue per trust boundary. Only share a pending job with the same immutable inputs.
function createQueue({ slots, share, execute }) {
  if (!Number.isSafeInteger(slots) || slots < 1) throw Error('Invalid runner count');
  const waiting = [], pending = new Map();
  let active = 0;
  async function run(job) {
    try { job.resolve(await execute(job.input)); }
    catch (error) { job.reject(error); }
    finally {
      if (share) pending.delete(job.key);
      active--;
      drain();
    }
  }
  function drain() {
    while (active < slots && waiting.length) {
      const job = waiting.shift();
      active++;
      run(job);
    }
  }
  return function submit(key, input) {
    if (typeof key !== 'string' || !key) throw Error('An immutable job key is required');
    if (share && pending.has(key)) return pending.get(key);
    const result = new Promise((resolve, reject) => waiting.push({key, input, resolve, reject}));
    if (share) pending.set(key, result);
    drain();
    return result;
  };
}
module.exports = { createQueue };
