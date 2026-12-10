/**
 * Creates the first Super admin on an empty (or existing) database, so someone can sign in and add everyone else.
 *
 *   ADMIN_EMAIL=you@company.com ADMIN_NAME="Your Name" ADMIN_CODE=XE0001 ADMIN_PASSWORD='a-long-password' \
 *   node dist/db/create-super-admin.js        (or: npx tsx src/db/create-super-admin.ts)
 *
 * Run it once inside the deployed service (on Railway: `railway ssh --service expenso-api -- node dist/db/create-super-admin.js`).
 * It never touches demo data. If the email already exists, that person is made Super admin instead.
 */
import { db, one, pool, Prisma } from './client.js';
import { hashPassword } from '../modules/auth/service.js';

const need = (k: string) => { const v = process.env[k]?.trim(); if (!v) { console.error(`Set ${k}.`); process.exit(1); } return v; };

const email = need('ADMIN_EMAIL').toLowerCase(), name = need('ADMIN_NAME'), code = need('ADMIN_CODE'), password = need('ADMIN_PASSWORD');
if (password.length < 8) { console.error('Use a password of at least 8 characters.'); process.exit(1); }

let dept = await one<{ id: string }>(db, Prisma.sql`select id from departments where lower(name) = 'administration' limit 1`);
if (!dept) dept = await db.department.create({ data: { name: 'Administration' } });

const existing = await one<{ id: string }>(db, Prisma.sql`select id from users where lower(email) = ${email} limit 1`);
const passwordHash = await hashPassword(password);
if (existing) {
  await db.user.update({ where: { id: existing.id }, data: { isAdmin: true, tier: 'super_admin', active: true, passwordHash, updatedAt: new Date() } });
  console.log(`${email} is now a Super admin (password reset).`);
} else {
  await db.user.create({ data: { employeeCode: code, name, email, departmentId: dept.id, isAdmin: true, tier: 'super_admin', passwordHash } });
  console.log(`Super admin created: ${email}. Sign in on the website with that email and password.`);
}
await db.$disconnect();
await pool.end();
