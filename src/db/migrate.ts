import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.js';
import { pool } from './client.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');

function prisma(...args: string[]) {
  execFileSync(process.execPath, [prismaCli, ...args], { cwd: root, stdio: 'inherit', env: { ...process.env, DATABASE_URL: config.DATABASE_URL } });
}

/**
 * Apply pending Prisma migrations. A database Drizzle built before the switch to Prisma already has everything
 * in 0_init, so it is marked applied (baselined) instead of being run again.
 */
export async function runMigrations() {
  const r = await pool.query<{ drizzle: boolean; prisma: boolean }>(
    `select to_regclass('drizzle.__drizzle_migrations') is not null as drizzle, to_regclass('public._prisma_migrations') is not null as prisma`,
  );
  if (r.rows[0]!.drizzle && !r.rows[0]!.prisma) prisma('migrate', 'resolve', '--applied', '0_init');
  prisma('migrate', 'deploy');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runMigrations().then(() => { console.log('migrations applied'); return pool.end(); }).catch(e => { console.error(e); process.exit(1); });
}
