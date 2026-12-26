'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { chromium, expect, request } = require('@playwright/test');
const { createServer } = require('../app/server.cjs');
const cases = require('../cases.cjs');

// A revision owns its server and its snapshot. No cookies or order state are
// shared between tests, including concurrent uses of the first snapshot.
async function snapshot(baseURL) {
  const api = await request.newContext({ baseURL, failOnStatusCode: true, timeout: 10000 });
  try {
    for (const route of ['/login', '/cart', '/address']) await api.post(route);
    const { key } = await (await api.post('/snapshot')).json();
    assert.ok(typeof key === 'string' && key.length);
    return key;
  } finally {
    await api.dispose();
  }
}

async function checkout(page, item, restore) {
  const id = item.id;
  const mode = restore ? 'restore' : 'ui';
  const by = name => page.getByTestId(name);
  const fail = (check, expected, actual) => ({
    id, mode, outcome: 'fail', matches: [{ id, check, expected, actual }],
  });
  async function number(name) {
    const text = await by(name).innerText();
    assert.match(text, /^\d+$/);
    return Number(text);
  }
  const navigation = await page.goto(restore ? '/checkout' : '/');
  assert.ok(navigation?.ok(), 'Failed to load checkout demo');
  if (!restore) {
    await by('login').click();
    await expect(by('cart')).toBeVisible();
    await by('cart').click();
    await expect(by('address')).toBeVisible();
    const quantity = await number('quantity');
    if (quantity !== 1) return fail('CHECK_CART', 1, quantity);
    await by('address').click();
  }
  await Promise.all([
    expect(by('checkout')).toBeVisible(),
    expect(by('member')).toHaveText('demo'),
    expect(by('qty')).toHaveValue('1'),
    expect(by('destination')).toHaveText('我孫子'),
    expect(by('count')).toHaveText('0'),
  ]);
  const quantity = await number('quantity');
  if (quantity !== 1) return fail('CHECK_CART', 1, quantity);

  await by('qty').selectOption(String(item.qty));
  await by('code').fill(item.code);
  await by('payment').selectOption(item.payment);
  await by('order').click();
  await expect(by('status')).toBeVisible();
  const [status, total, count] = await Promise.all([by('status').innerText(), number('total'), number('count')]);
  if (status !== item.status) return fail('CHECK_STATUS', item.status, status);
  if (total !== item.total) return fail('CHECK_TOTAL', item.total, total);
  if (count !== item.count) return fail('CHECK_COUNT', item.count, count);
  const state = await page.request.get('/state', { failOnStatusCode: true });
  const { orders } = await state.json();
  assert.ok(Array.isArray(orders));
  assert.equal(orders.length, item.count);
  for (const order of orders) assert.equal(order.total, item.total);
  return { id, mode, outcome: 'pass', matches: [] };
}

async function openBrowser() {
  const browser = await chromium.launch();
  const revisions = new Set();
  async function revision(bug) {
    const server = createServer({ bug, latencyMs: 0 });
    // There can be many seconds between the first check and its background
    // siblings. Never borrow an idle socket while the server is closing it.
    server.prependListener('request', (_, response) => response.setHeader('Connection', 'close'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    let keyPromise;
    async function check(id, restore) {
      const item = cases.find(c => c.id === id);
      assert.ok(item, 'Unknown checkout case');
      assert.ok(revisions.has(close), 'Revision is closed');
      const context = await browser.newContext({ baseURL });
      try {
        context.setDefaultTimeout(10000);
        async function restoreSession() {
          keyPromise ??= snapshot(baseURL);
          const key = await keyPromise;
          await context.request.post('/restore', { data: { key }, failOnStatusCode: true });
        }
        const [page] = await Promise.all([context.newPage(), restore && restoreSession()]);
        return await checkout(page, item, restore);
      } finally {
        await context.close();
      }
    }
    async function close() {
      if (!revisions.delete(close)) return;
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
    revisions.add(close);
    return { check, close };
  }
  return {
    version: browser.version(), revision,
    async close() {
      try { await Promise.all(Array.from(revisions, close => close())); }
      finally { await browser.close(); }
    },
  };
}

module.exports = { openBrowser };
