import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../../drizzle');

const host = process.env['SQL_HOST'];
const database = process.env['SQL_DB_NAME'];
const user = process.env['SQL_ADMIN_USER'] || process.env['SQL_USER'];
const password = process.env['SQL_ADMIN_PASSWORD'] || process.env['SQL_PASSWORD'];
const port = process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : undefined;
const useSsl = process.env['SQL_SSL'] === 'true';

if (!host || !database || !user || !password) {
  console.error(
    '[db:migrate] Missing required env vars. Set SQL_HOST, SQL_DB_NAME, SQL_ADMIN_USER (or SQL_USER), and SQL_ADMIN_PASSWORD (or SQL_PASSWORD).',
  );
  process.exit(1);
}

const pool = new Pool({
  host,
  port,
  database,
  user,
  password,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: 1,
  connectionTimeoutMillis: 15_000,
});

try {
  const db = drizzle(pool);
  console.log(`[db:migrate] Applying migrations from ${migrationsFolder}...`);
  await migrate(db, { migrationsFolder });
  console.log('[db:migrate] All database migrations applied successfully.');
} catch (err) {
  console.error('[db:migrate] Migration failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
