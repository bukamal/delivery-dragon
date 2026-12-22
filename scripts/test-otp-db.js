import 'dotenv/config';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = new URL(process.env.DATABASE_URL || process.env.SUPABASE_DB_URL);
url.searchParams.delete('sslmode'); url.searchParams.delete('ssl');
const client = new pg.Client({connectionString:url.toString(),ssl:{rejectUnauthorized:false},connectionTimeoutMillis:10000});
const source=readFileSync(new URL('../src/index.js',import.meta.url),'utf8');
const start=source.indexOf('async function checkOtpRateLimit');
const end=source.indexOf('let botInitialized');
const ctx=vm.createContext({pool:client});
vm.runInContext(source.slice(start,end),ctx);
const key=`test:${Date.now()}`;
try {
  await client.connect();
  for(let i=1;i<=5;i++) assert.equal(await ctx.checkOtpRateLimit(key),true);
  assert.equal(await ctx.checkOtpRateLimit(key),false);
  assert.equal(await ctx.checkOtpRateLimit(`${key}:other`),true);
  await client.query('UPDATE otp_attempts SET window_start=now()-interval \'16 minutes\' WHERE key=$1',[key]);
  assert.equal(await ctx.checkOtpRateLimit(key),true);
  await ctx.clearOtpAttempts(key);
  assert.equal((await client.query('SELECT count(*) FROM otp_attempts WHERE key=$1',[key])).rows[0].count,'0');
  console.log('Shared OTP rate limit: 7 assertions passed');
} finally {
  await client.query('DELETE FROM otp_attempts WHERE key LIKE $1',[`${key}%`]).catch(()=>{});
  await client.end();
}
