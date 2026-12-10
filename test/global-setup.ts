/** Once per run: a clean schema in the test database, migrated to the latest version. */
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://expenso:expenso@localhost:5432/expenso_test';
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  await pool.query('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;');
  await pool.end();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], { cwd: root, stdio: 'inherit', env: { ...process.env, DATABASE_URL: url } });
}
