import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import {
  canUseRole, validatePricing, quoteDelivery,
  calculateCharges, settleQuoted, resolveCommission, settlement
} from '../src/order-policy.js';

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

test('pricing validates commissions, caps, and rider minimum', () => {
  const valid = {price_per_km:2000,minimum_delivery_fee:7000,shop_commission_rate:7,rider_commission_rate:10,max_shop_commission:15000,min_rider_fee:2000};
  assert.deepEqual(validatePricing(valid),valid);
  assert.equal(quoteDelivery(1,valid),7000);
  assert.equal(quoteDelivery(5,valid),10000);
  assert.throws(()=>quoteDelivery(-1,valid));
  for (const patch of [
    {shop_commission_rate:-1},{shop_commission_rate:101},{shop_commission_rate:'5'},
    {rider_commission_rate:-1},{rider_commission_rate:101},{rider_commission_rate:NaN},
    {max_shop_commission:-1},{min_rider_fee:-1},{min_rider_fee:7001},
    {price_per_km:-1},{minimum_delivery_fee:Infinity}
  ]) assert.throws(()=>validatePricing({...valid,...patch}));
});

test('percentage charges preserve totals, caps, and rider minimum', () => {
  const p={price_per_km:2000,minimum_delivery_fee:30000,shop_commission_rate:7,rider_commission_rate:10,max_shop_commission:15000,min_rider_fee:20000};
  const c=calculateCharges(100000,30000,p);
  assert.deepEqual(c,{shopCommission:7000,riderCommission:3000,platformCommission:10000,shopNet:93000,riderFee:27000});
  assert.equal(c.shopNet+c.riderFee+c.platformCommission,130000);

  const capped=calculateCharges(500000,30000,p);
  assert.equal(capped.shopCommission,15000);
  assert.equal(capped.platformCommission,18000);
  assert.equal(capped.shopNet+capped.riderFee+capped.platformCommission,530000);

  const highRate={...p,rider_commission_rate:50};
  const floored=calculateCharges(10000,30000,highRate);
  assert.equal(floored.riderFee,20000);
  assert.equal(floored.riderCommission,10000);

  for (let i=0;i<2000;i++){
    const subtotal=Math.floor(Math.random()*500000);
    const fee=Math.ceil(Math.max(Math.random()*80*p.price_per_km,p.minimum_delivery_fee));
    const res=calculateCharges(subtotal,fee,p);
    assert.ok(res.shopNet>=0 && res.riderFee>=p.min_rider_fee && res.platformCommission>=0);
    assert.equal(Number((res.shopNet+res.riderFee+res.platformCommission).toFixed(2)), Number((subtotal+fee).toFixed(2)));
  }
  assert.throws(()=>calculateCharges(-1,30000,p));
  assert.throws(()=>calculateCharges(1000,1000,p), /الحد الأدنى لربح السائق/);
});

test('quoted settlement validates stored commissions and preserves totals', () => {
  const s=settleQuoted(100000,30000,7000,3000);
  assert.deepEqual(s,{shopCommission:7000,riderCommission:3000,platformCommission:10000,shopNet:93000,riderFee:27000});
  assert.equal(s.shopNet+s.riderFee+s.platformCommission,130000);
  assert.throws(()=>settleQuoted(10000,30000,11000,3000));
  assert.throws(()=>settleQuoted(10000,30000,1000,31000));
  assert.throws(()=>settleQuoted(-1,30000,0,0));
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
