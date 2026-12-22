import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pkg from 'pg';

const { Client } = pkg;
const connectionString = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;

if (!connectionString) {
  console.error('❌ DATABASE_URL / SUPABASE_DB_URL is not set');
  process.exit(1);
}

let normalizedUrl = connectionString;
try {
  const u = new URL(connectionString);
  u.searchParams.delete('sslmode');
  u.searchParams.delete('ssl');
  normalizedUrl = u.toString();
} catch {}
const isLocal = /localhost|127\.0\.0\.1/.test(connectionString);
const client = new Client({
  connectionString: normalizedUrl,
  ssl: isLocal ? undefined : { rejectUnauthorized: false }
});

const migrationsDir = path.resolve('supabase/migrations');
const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

try {
  await client.connect();
  await client.query('BEGIN');
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    console.log(`▶️  Applying ${file} ...`);
    await client.query(sql);
  }
  await client.query('COMMIT');
  console.log(`✅ Applied ${files.length} migration(s) successfully`);
} catch (error) {
  try { await client.query('ROLLBACK'); } catch {}
  console.error('❌ Migration failed:', error.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
