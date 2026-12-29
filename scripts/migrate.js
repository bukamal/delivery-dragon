import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
  ssl: isLocal ? undefined : (process.env.DB_SSL_CA
    ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true }
    : { rejectUnauthorized: false })
});

const migrationsDir = path.resolve('supabase/migrations');
const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();

// Arbitrary constant key for pg advisory lock so two migrate runs never overlap
const LOCK_KEY = 7340211;

try {
  await client.connect();
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await client.query('ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');
  await client.query('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY');

  const { rows } = await client.query('SELECT filename, checksum FROM public.schema_migrations');
  const applied = new Map(rows.map(r => [r.filename, r.checksum]));
  const checksumOf = file => createHash('sha256').update(fs.readFileSync(path.join(migrationsDir, file))).digest('hex');
  for (const file of files) {
    if (applied.has(file) && applied.get(file) && applied.get(file) !== checksumOf(file)) {
      throw new Error(`Applied migration was modified: ${file}`);
    }
  }
  const pending = files.filter(f => !applied.has(f));

  if (pending.length === 0) {
    console.log('✅ No pending migrations');
  } else {
    // Note: on a database that predates this tracking table, all files are pending once.
    // That matches the previous behaviour (files are idempotent) and records them afterwards.
    await client.query('BEGIN');
    try {
      for (const file of pending) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        console.log(`▶️  Applying ${file} ...`);
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksumOf(file)]);
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    }
    console.log(`✅ Applied ${pending.length} migration(s) successfully`);
  }
} catch (error) {
  console.error('❌ Migration failed:', error.message);
  process.exitCode = 1;
} finally {
  try { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); } catch {}
  await client.end().catch(() => {});
}
