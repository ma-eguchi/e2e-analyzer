'use strict';
const fs = require('node:fs');
const cases = require('./cases.cjs');

async function runCheckout({ open, by, tap, visible, act, judge }) {
  const item = cases.find(c => c.id === process.env.CASE_ID);
  const mode = process.env.BENCH_MODE;
  const observed = {};
  const save = () => fs.writeFileSync(process.env.OBSERVED, JSON.stringify(observed));
  const number = async key => {
    const text = await by(key).textContent();
    if (!/^\d+$/.test(text)) throw Error('Invalid field: ' + key);
    return Number(text);
  };
  await open();
  for (const key of ['login','cart','address']) await tap(by(key));
  await visible(by('checkout'));
  observed.cart = await number('quantity');
  save();
  if (mode === 'judge' && process.env.CLAIM === 'cart') {
    return judge('The cart contains exactly 1 bag of coffee (珈琲豆 1 袋).');
  }
  await by('qty').selectOption(String(item.qty));
  await by('payment').selectOption({ value: item.payment });
  if (['live', 'replay', 'record'].includes(mode)) {
    const coupon = item.code ? 'Enter SAVE200 in 割引コード, then ' : '';
    await act(coupon + 'tap 注文確定 once. Do not change quantity or payment. Stop when the result appears, even on a declined payment.');
  } else {
    if (item.code) await by('code').fill(item.code);
    await tap(by('order'));
  }
  await visible(by('status'));
  observed.status = await by('status').textContent();
  observed.total = await number('total');
  observed.count = await number('count');
  save();
  if (mode === 'judge') {
    const claims = {
      status: 'The payment status reads ' + item.status + '.',
      total: 'The displayed order total is exactly ' + item.total + ' yen.',
      count: 'The displayed order count is exactly ' + item.count + '.',
    };
    return judge(claims[process.env.CLAIM]);
  }
  for (const [key, expected] of Object.entries({ cart: 1, status: item.status, total: item.total, count: item.count })) {
    if (observed[key] !== expected) throw Error('MISMATCH ' + JSON.stringify({ id: item.id, key, expected, actual: observed[key] }));
  }
}
module.exports = { runCheckout };
