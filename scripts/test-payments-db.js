// Uses temporary PostgreSQL tables only; no production orders or notifications.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = new URL(process.env.DATABASE_URL || process.env.SUPABASE_DB_URL);
url.searchParams.delete('sslmode'); url.searchParams.delete('ssl');
const client = new pg.Client({connectionString:url.toString(),ssl:{rejectUnauthorized:false},connectionTimeoutMillis:10000});
const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
const handlers=new Map();
const ctx=vm.createContext({app:{post:(path,handler)=>handlers.set(path,handler)},pool:client,
  getDbUser:async()=>({id:1,role:'admin',is_approved:true}),
  notifyShop:async()=>{},notifyCustomer:async()=>{},notifyRiderIfCancelled:async()=>{},logOrderEvent:async()=>{}});
for(const path of ['/api/admin/orders/:orderId/approve','/api/admin/orders/:orderId/reject','/api/orders/:orderId/cancel']) {
  const start=source.indexOf(`app.post('${path}'`);
  const end=source.indexOf('\napp.',start+1);
  vm.runInContext(source.slice(start,end),ctx);
}
async function call(path,id) {
  let status=200;
  const res={status(n){status=n;return this},json(){}};
  await handlers.get(path)({tgUser:{id:1},params:{orderId:id}},res);
  return status;
}
try {
  await client.connect();
  await client.query('BEGIN');
  await client.query('CREATE TEMP TABLE orders(id integer PRIMARY KEY, customer_id integer, status text, screenshot_file_id text) ON COMMIT DROP');
  await client.query(`INSERT INTO orders VALUES (1,1,'completed','receipt'),(2,1,'pending',NULL),(3,1,'pending','receipt'),(4,1,'pending','receipt')`);
  const approve='/api/admin/orders/:orderId/approve',reject='/api/admin/orders/:orderId/reject',cancel='/api/orders/:orderId/cancel';
  assert.equal(await call(approve,1),409);
  assert.equal(await call(reject,1),409);
  assert.equal(await call(cancel,1),400);
  assert.equal(await call(approve,2),409);
  assert.equal(await call(approve,3),200);
  assert.equal(await call(approve,3),409);
  assert.equal(await call(reject,3),409);
  assert.equal(await call(cancel,3),400);
  assert.equal(await call(cancel,4),200);
  assert.equal(await call(approve,4),409);
  assert.equal((await client.query('SELECT status FROM orders WHERE id=1')).rows[0].status,'completed');
  console.log('Payment transitions: 11 assertions passed on temporary tables');
} finally {
  await client.query('ROLLBACK').catch(()=>{});
  await client.end();
}
