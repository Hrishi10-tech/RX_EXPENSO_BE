import crypto from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { config } from '../../config.js';
import { db, one, Prisma, type DB } from '../../db/client.js';
import { actorFromUser, newOpaqueToken, REFRESH_TTL_MS, sha256, signAccess, type Client } from '../../lib/auth.js';
import { AppError, forbidden, unauthorized } from '../../lib/errors.js';
import { log } from '../../lib/logger.js';
import { sendMail } from '../../lib/mailer.js';
import { minutes } from '../../lib/time.js';

const MAX_ATTEMPTS = 5;
const LOCK_MS = minutes(15);

export const hashPassword = (p: string) => hash(p, { memoryCost: 19456, timeCost: 2, parallelism: 1 });

type UserRow = NonNullable<Awaited<ReturnType<DB['user']['findFirst']>>>;

async function findByEmail(email: string) {
  // lower() equality rather than Prisma's insensitive mode, which compares with ILIKE (an _ in the address would match any character).
  const r = await one<{ id: string }>(db, Prisma.sql`select id from users where lower(email) = ${email.trim().toLowerCase()} limit 1`);
  return r ? (await db.user.findUnique({ where: { id: r.id } })) ?? undefined : undefined;
}

export async function supportContact() {
  if (config.SUPPORT_CONTACT_NAME || config.SUPPORT_CONTACT_EMAIL) return { name: config.SUPPORT_CONTACT_NAME ?? null, email: config.SUPPORT_CONTACT_EMAIL ?? null };
  const a = await db.user.findFirst({ where: { isAdmin: true, active: true }, select: { name: true, email: true }, orderBy: { name: 'asc' } });
  return a ? { name: a.name, email: a.email } : null;
}
export async function deactivatedError(message = 'This account is no longer active. Trips and claims you logged stay with finance.') {
  return new AppError(401, 'deactivated', message, { contact: await supportContact() });
}

function assertCanSignIn(u: UserRow | undefined, client: Client, now: Date): asserts u is UserRow {
  if (!u) throw new AppError(401, 'invalid_credentials', 'Email or password doesn’t match.');
  if (u.lockedUntil && u.lockedUntil > now) throw new AppError(423, 'locked', 'Too many wrong attempts. Try again later or use a one-time code.', { lockedUntil: u.lockedUntil });
  if (client === 'web' && !u.isFinance && !u.isAdmin) throw forbidden('This is the finance console. Employees use the Expenso mobile app.', 'web_role_required');
}

export async function issueTokens(u: UserRow, client: Client, deviceLabel: string | null, now = new Date()) {
  const refresh = newOpaqueToken();
  await db.refreshToken.create({ data: { userId: u.id, tokenHash: sha256(refresh), client, deviceLabel, createdAt: now, lastUsedAt: now, expiresAt: new Date(now.getTime() + REFRESH_TTL_MS[client]) } });
  const patch: Partial<UserRow> = { lastSeenAt: now, failedLogins: 0, lockedUntil: null };
  if (client === 'mobile' && !u.firstMobileLoginAt) patch.firstMobileLoginAt = now; // FR-MEM-01: invitable once signed in
  await db.user.update({ where: { id: u.id }, data: patch });
  return { accessToken: signAccess(u.id, client), refreshToken: refresh, expiresIn: client === 'web' ? 600 : 900, user: await profile({ ...u, ...patch }) };
}

export async function profile(u: UserRow) {
  const dept = await db.department.findUnique({ where: { id: u.departmentId } });
  const settings = await db.userSettings.findUnique({ where: { userId: u.id } });
  const mgr = u.managerId ? await db.user.findUnique({ where: { id: u.managerId }, select: { id: true, name: true, email: true, designation: true } }) : null;
  return {
    manager: mgr ? { id: mgr.id, name: mgr.name, email: mgr.email, designation: mgr.designation } : null,
    id: u.id, name: u.name, email: u.email, phone: u.phone, employeeCode: u.employeeCode, designation: u.designation, departmentId: u.departmentId, departmentName: dept?.name ?? '',
    roles: ['employee', ...(u.isFinance ? ['finance'] : []), ...(u.isAdmin ? ['admin'] : [])], isFinance: u.isFinance, isAdmin: u.isAdmin, tier: u.tier,
    settings: { dailyDigest: settings?.dailyDigest ?? false, theme: settings?.theme ?? 'system', notificationPrefs: settings?.notificationPrefs ?? {} },
  };
}

/** Password sign-in; five wrong passwords lock password sign-in for 15 minutes (M01·b). */
export async function login(email: string, password: string, client: Client, deviceLabel: string | null) {
  const now = new Date();
  const u = await findByEmail(email);
  if (u && !u.active) throw await deactivatedError();
  assertCanSignIn(u, client, now);
  const ok = !!u.passwordHash && (await verify(u.passwordHash, password).catch(() => false));
  if (!ok) {
    const failed = u.failedLogins + 1;
    const locked = failed >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCK_MS) : null;
    await db.user.update({ where: { id: u.id }, data: { failedLogins: locked ? 0 : failed, lockedUntil: locked } });
    if (locked) throw new AppError(423, 'locked', 'Too many wrong attempts. Password sign-in is locked for 15 minutes. You can still use a one-time code.', { lockedUntil: locked });
    throw new AppError(401, 'invalid_credentials', 'Email or password doesn’t match.', { attemptsLeft: MAX_ATTEMPTS - failed });
  }
  return issueTokens(u, client, deviceLabel, now);
}

/** Emails a 6-digit code valid for 10 minutes (M01·a). The answer never reveals whether the email exists. */
export async function requestOtp(email: string) {
  const u = await findByEmail(email);
  if (!u || !u.active) return { sent: true };
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await db.otpCode.create({ data: { userId: u.id, codeHash: sha256(`${u.id}:${code}`), expiresAt: new Date(Date.now() + minutes(10)) } });
  await sendMail({
    to: u.email, subject: `Your Expenso sign-in code: ${code}`,
    text: `Hello ${u.name.split(' ')[0]},\n\nYour Expenso sign-in code is ${code}. It works for 10 minutes.\n\nIf you did not ask for it, you can ignore this email.`,
  });
  log.info({ email: u.email }, 'one-time code issued');
  return config.DEV_ECHO_OTP ? { sent: true, devCode: code } : { sent: true };
}

export async function verifyOtp(email: string, code: string, client: Client, deviceLabel: string | null) {
  const now = new Date();
  const u = await findByEmail(email);
  if (!u) throw new AppError(401, 'invalid_code', 'That code is not right or has expired.');
  if (!u.active) throw await deactivatedError();
  if (client === 'web' && !u.isFinance && !u.isAdmin) throw forbidden('This is the finance console. Employees use the Expenso mobile app.', 'web_role_required');
  const row = await db.otpCode.findFirst({ where: { userId: u.id, usedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' } });
  if (!row || row.attempts >= MAX_ATTEMPTS) throw new AppError(401, 'invalid_code', 'That code is not right or has expired. Ask for a new one.');
  if (row.codeHash !== sha256(`${u.id}:${code}`)) {
    await db.otpCode.update({ where: { id: row.id }, data: { attempts: row.attempts + 1 } });
    throw new AppError(401, 'invalid_code', 'That code is not right.', { attemptsLeft: MAX_ATTEMPTS - row.attempts - 1 });
  }
  await db.otpCode.update({ where: { id: row.id }, data: { usedAt: now } });
  return issueTokens(u, client, deviceLabel, now);
}

/** Rotate the refresh token. Web sessions slide by 30 minutes, so 30 idle minutes sign finance out (W01·b). */
export async function refresh(token: string) {
  const now = new Date();
  const row = await db.refreshToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.revokedAt || row.expiresAt < now) throw new AppError(401, 'session_ended', 'Your session ended. Sign in again.');
  const u = await db.user.findUnique({ where: { id: row.userId } });
  if (!u?.active) throw await deactivatedError();
  const client = row.client as Client;
  await db.refreshToken.update({ where: { id: row.id }, data: { revokedAt: now, lastUsedAt: now } });
  return issueTokens(u, client, row.deviceLabel, now);
}

export async function logout(token: string) {
  await db.refreshToken.updateMany({ where: { tokenHash: sha256(token), revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function revokeAll(userId: string) {
  await db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function changePassword(userId: string, current: string, next: string) {
  const u = await db.user.findUnique({ where: { id: userId } });
  if (!u) throw unauthorized();
  if (u.passwordHash && !(await verify(u.passwordHash, current).catch(() => false))) throw new AppError(400, 'invalid_credentials', 'The current password is not right.');
  await db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(next), updatedAt: new Date() } });
}

export { actorFromUser };
