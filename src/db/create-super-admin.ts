/**
 * Creates the first Super admin on an empty (or existing) database, so someone can sign in and add everyone else.
 *
 *   ADMIN_EMAIL=you@company.com ADMIN_NAME="Your Name" ADMIN_CODE=XE0001 ADMIN_PASSWORD='a-long-password' \
 *   node dist/db/create-super-admin.js        (or: npx tsx src/db/create-super-admin.ts)
 *
 * Run it once inside the deployed service (on Railway: `railway ssh --service expenso-api -- node dist/db/create-super-admin.js`).
 * It never touches demo data. If the email already exists, that person is made Super admin instead.
 */
import { eq, sql } from 'drizzle-orm';
import { db, pool, schema } from './client.js';
import { hashPassword } from '../modules/auth/service.js';

const { users, departments } = schema;
const need = (k: string) => { const v = process.env[k]?.trim(); if (!v) { console.error(`Set ${k}.`); process.exit(1); } return v; };

const email = need('ADMIN_EMAIL').toLowerCase(), name = need('ADMIN_NAME'), code = need('ADMIN_CODE'), password = need('ADMIN_PASSWORD');
if (password.length < 8) { console.error('Use a password of at least 8 characters.'); process.exit(1); }

let dept = (await db.select().from(departments).where(sql`lower(${departments.name}) = 'administration'`))[0];
if (!dept) [dept] = await db.insert(departments).values({ name: 'Administration' }).returning();

const existing = (await db.select().from(users).where(sql`lower(${users.email}) = ${email}`))[0];
const passwordHash = await hashPassword(password);
if (existing) {
  await db.update(users).set({ isAdmin: true, tier: 'super_admin', active: true, passwordHash, updatedAt: new Date() }).where(eq(users.id, existing.id));
  console.log(`${email} is now a Super admin (password reset).`);
} else {
  await db.insert(users).values({ employeeCode: code, name, email, departmentId: dept.id, isAdmin: true, tier: 'super_admin', passwordHash });
  console.log(`Super admin created: ${email}. Sign in on the website with that email and password.`);
}
await pool.end();
