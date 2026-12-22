import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { canUseRole, validatePricing, quoteDelivery, resolveCommission, settlement } from '../src/order-policy.js';

test('roles require both matching identity and approval', () => {
  for (const role of ['admin','shop','rider']) {
    for (const actual of ['customer','admin','shop','rider']) {
      for (const approved of [true,false]) {
        assert.equal(canUseRole({role:actual,is_approved:approved},role),actual===role&&approved);
      }
    }
    assert.equal(canUseRole(null,role),false);
  }
});
test('pricing rejects invalid and unbalanced configurations', () => {
  const valid = {price_per_km:2000,minimum_delivery_fee:7000,platform_fee:5000};
  assert.deepEqual(validatePricing(valid),valid);
  for (const platform_fee of [8000,-1,NaN,Infinity,'5000']) {
    assert.throws(()=>validatePricing({...valid,platform_fee}));
  }
  assert.equal(quoteDelivery(1,valid),7000);
  assert.equal(quoteDelivery(5,valid),10000);
  assert.throws(()=>quoteDelivery(-1,valid));
});
test('settlement preserves total and rejects commission above collected delivery fee', () => {
  for (const subtotal of [0,10000,150000]) {
    for (const fee of [5000,7000,20000]) {
      const s=settlement(subtotal,fee,5000);
      assert.equal(s.shopNet+s.riderFee+s.platformCommission,subtotal+fee);
      assert.ok(s.riderFee>=0);
    }
  }
  assert.throws(()=>settlement(10000,3000,5000));
  assert.throws(()=>settlement(-1,7000,5000));
});
test('legacy orders never pay out more commission than the collected delivery fee', () => {
  assert.equal(resolveCommission(null, 3000, 5000), 3000);
  assert.equal(resolveCommission(undefined, 10000, 5000), 5000);
  assert.equal(resolveCommission(0, 10000, 5000), 0);
  assert.equal(resolveCommission(4000, 7000, 5000), 4000);
  assert.throws(() => resolveCommission(null, -1, 5000));
  const c = resolveCommission(null, 3000, 5000);
  const r = settlement(12000, 3000, c);
  assert.equal(r.riderFee, 0);
  assert.equal(r.shopNet + r.riderFee + r.platformCommission, 15000);
});
test('actual role middleware rejects unapproved accounts before route execution', async () => {
  const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function requireRole('),source.indexOf("app.use('/api/admin'"));
  for (const approved of [true,false]) {
    let status,called=false;
    const ctx=vm.createContext({canUseRole,getDbUser:async()=>({id:1,role:'shop',is_approved:approved})});
    vm.runInContext(fn,ctx);
    const response={status(n){status=n;return this},json(){}};
    await ctx.requireRole('shop')({tgUser:{id:1}},response,()=>{called=true});
    assert.equal(called,approved);
    if(!approved) assert.equal(status,403);
  }
});
test('all mini app scripts parse and theme is linked', () => {
  const dir=new URL('../src/mini-app/',import.meta.url);
  for (const name of readdirSync(dir).filter(n=>n.endsWith('.html'))) {
    const html=readFileSync(new URL(name,dir),'utf8');
    assert.ok(html.includes('href="theme.css"'));
    for(const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1],{filename:name});
  }
});
