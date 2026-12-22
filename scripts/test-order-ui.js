import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const readPage = name => readFileSync(new URL(`../src/mini-app/${name}`, import.meta.url), 'utf8');
function context(fetch) {
  const ctx = vm.createContext({ window: {}, fetch });
  vm.runInContext(readPage('config.js'), ctx);
  return ctx;
}

test('JSONB and legacy JSON responses preserve order items', () => {
  const ctx = context();
  const items = [{ id: 7, name: 'وجبة', price: 12000, quantity: 2 }];
  for (const input of [items, JSON.stringify(items)]) {
    const result = ctx.window.parseOrderItems(input);
    assert.equal(JSON.stringify(result), JSON.stringify(items));
  }
  for (const input of [null, undefined, '{}', 'broken JSON', [null]]) {
    assert.equal(ctx.window.parseOrderItems(input).length, 0);
  }
});

test('reorder accepts JSONB and does not overwrite cart on missing details', () => {
  const ctx = context();
  let cart, alerts = 0;
  Object.assign(ctx, {
    allOrders: [{ id: 1, shop_id: 4, shop_name: 'متجر', items: [{ id: 7, name: 'وجبة', price: 12, quantity: 2 }] }],
    localStorage: { setItem: (key, value) => { assert.equal(key, 'dragon_cart'); cart = value; } },
    location: {}, tg: { showAlert: () => alerts++ }
  });
  const page = readPage('my-orders.html');
  vm.runInContext(page.slice(page.indexOf('window.reorder ='), page.indexOf('window.openModal =')), ctx);
  ctx.window.reorder(1);
  assert.equal(JSON.parse(cart)[0].shopId, 4);
  assert.equal(JSON.parse(cart)[0].quantity, 2);
  assert.equal(ctx.location.href, 'cart.html');
  const saved = cart;
  ctx.window.reorder(999);
  assert.equal(cart, saved);
  assert.equal(alerts, 1);
});

test('API errors and invalid responses are not treated as success', async () => {
  const ctx = context(async () => ({ ok: false, json: async () => ({ error: 'لم يتم تأكيد الاستلام' }) }));
  await assert.rejects(ctx.window.requestJson('/test'), /لم يتم تأكيد الاستلام/);
  ctx.fetch = async () => ({ ok: false, json: async () => { throw Error('HTML response'); } });
  await assert.rejects(ctx.window.requestJson('/test'), /تعذر قراءة/);
});

test('rider actions report failure, suppress concurrent clicks, and permit retry', async () => {
  let resolveResponse, calls = 0, successes = 0;
  const alerts = [];
  const ctx = context(() => {
    calls++;
    return new Promise(resolve => { resolveResponse = resolve; });
  });
  Object.assign(ctx, { API: '', tg: { initData: 'test', showAlert: message => alerts.push(message) } });
  const page = readPage('rider-dashboard.html');
  vm.runInContext(page.slice(page.indexOf('const pendingOrders ='), page.indexOf('window.accept =')), ctx);
  const first = ctx.runOrderAction(1, 'complete-order', () => successes++);
  await ctx.runOrderAction('1', 'complete-order', () => successes++);
  assert.equal(calls, 1);
  resolveResponse({ ok: false, json: async () => ({ error: 'رفض العملية' }) });
  await first;
  assert.equal(successes, 0);
  assert.deepEqual(alerts, ['رفض العملية']);
  const retry = ctx.runOrderAction(1, 'complete-order', () => successes++);
  resolveResponse({ ok: true, json: async () => ({ success: true }) });
  await retry;
  assert.equal(successes, 1);
});

test('modified pages have valid inline JavaScript', () => {
  for (const page of ['my-orders.html', 'tracking.html', 'shop-dashboard.html', 'rider-dashboard.html']) {
    for (const match of readPage(page).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
      new vm.Script(match[1], { filename: page });
    }
  }
});
