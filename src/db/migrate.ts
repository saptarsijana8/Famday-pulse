import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsFolder = path.resolve(__dirname, '../../drizzle');
const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');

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
  // Check if all journaled migrations are already applied (avoids needing DDL privileges for no-op runs).
  if (fs.existsSync(journalPath)) {
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
      entries?: Array<{ idx: number; when: number; tag: string }>;
    };
    const entries = journal.entries ?? [];
    if (entries.length > 0) {
      try {
        const applied = await pool.query<{ created_at: string }>(
          'SELECT created_at::text FROM "drizzle"."__drizzle_migrations"',
        );
        const appliedSet = new Set(applied.rows.map((r) => String(r.created_at)));
        const pending = entries.filter((e) => !appliedSet.has(String(e.when)));
        if (pending.length === 0) {
          console.log(
            `[db:migrate] Database schema is already up to date (${entries.length} migration(s) applied, 0 pending).`,
          );
          process.exitCode = 0;
          await pool.end();
          process.exit(0);
        }
      } catch {
        // Tracking table may not exist yet on a fresh DB — proceed to Drizzle migrate().
      }
    }
  }

  const db = drizzle(pool);
  console.log(`[db:migrate] Applying migrations from ${migrationsFolder}...`);
  await migrate(db, { migrationsFolder });
  console.log('[db:migrate] All database migrations applied successfully.');
} catch (err) {
  console.error('[db:migrate] Migration failed:', err instanceof Error ? err.message : err);
  if (!process.env['SQL_ADMIN_USER']) {
    console.error(
      '[db:migrate] Hint: Set SQL_ADMIN_USER and SQL_ADMIN_PASSWORD when applying new migrations.',
    );
  }
  process.exitCode = 1;
} finally {
  if (!pool.ended) await pool.end();
}
