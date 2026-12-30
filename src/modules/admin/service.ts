/** Administration (SRS §7.3): users, roles, departments. Every change is audited (FR-ADM-04). */
import { lockRows, one, Prisma, rows as rawRows, type Q } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import type { Ctx } from '../../lib/context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { notifyFinance } from '../../lib/notify.js';
import { disconnectUser } from '../../lib/realtime.js';
import { config } from '../../config.js';
import { sendMail } from '../../lib/mailer.js';
import { istDate } from '../../lib/time.js';
import { hashPassword, revokeAll } from '../auth/service.js';

type UserRow = NonNullable<Awaited<ReturnType<Q['user']['findFirst']>>>;
const LIVE = ['scheduled', 'active', 'extended'] as const;

export interface UserInput {
  name: string; email: string; employeeCode: string; phone?: string | null; designation?: string | null; departmentId: string;
  isFinance?: boolean; password?: string | null;
  tier?: Tier; managerId?: string | null;
}
type Tier = 'staff' | 'manager' | 'admin' | 'super_admin';

/**
 * Super admin and Admin share one access (isAdmin): they create departments, people and managers, and see the audit log.
 * Every department has managers; staff report to a manager of their own department. A manager only looks at their team.
 * Finance is a separate flag. isAdmin always follows the level, so the two never disagree.
 */
const isAdminTier = (t: Tier) => t === 'admin' || t === 'super_admin';

/** Staff report to a manager of the same department; nobody else has a boss. Finance people have none either: their own expenses go to the Super admin. */
async function checkBoss(ctx: Ctx, tier: Tier, departmentId: string, managerId: string | null | undefined, isFinance = false) {
  if (isFinance) return null;
  if (!managerId) {
    if (tier === 'staff') throw badRequest('validation', 'Pick the reporting manager for this staff member.', [{ field: 'managerId', message: 'Pick a reporting manager.' }]);
    return null;
  }
  if (tier !== 'staff') throw badRequest('validation', 'Only staff report to a manager.', [{ field: 'managerId', message: 'Only staff report to a manager.' }]);
  const b = await ctx.tx.user.findUnique({ where: { id: managerId } });
  if (!b || !b.active || b.departmentId !== departmentId || b.tier !== 'manager') {
    throw badRequest('validation', 'Pick a manager from the same department.', [{ field: 'managerId', message: 'Pick a manager in this department.' }]);
  }
  return b.id;
}

/** Someone who stops being a manager (or leaves, or moves) frees their team: they keep working, with no manager until one is picked. */
async function releaseTeam(ctx: Ctx, bossId: string) {
  await ctx.tx.user.updateMany({ where: { managerId: bossId }, data: { managerId: null, updatedAt: ctx.now } });
}

/** At least two people keep the Finance role, so nobody has to verify or pay their own claim (FR-VER-10, W10). */
async function keepTwoFinance(ctx: Ctx, losingId: string) {
  const c = await ctx.tx.user.count({ where: { isFinance: true, active: true, id: { not: losingId } } });
  if (c < 2) throw conflict('finance_minimum', 'At least two people need Finance so nobody approves their own claim.');
}

const safe = (u: UserRow) => {
  const { passwordHash: _p, failedLogins: _f, ...rest } = u;
  return { ...rest, hasPassword: !!u.passwordHash, signedInToApp: !!u.firstMobileLoginAt };
};

export async function listUsers(ctx: Ctx, f: { q?: string; departmentId?: string; role?: string; status?: string }) {
  // Admins (Super admin and Admin): everyone. A manager: only their own team.
  const scope: Prisma.UserWhereInput = ctx.actor.isAdmin ? {} : { managerId: ctx.actor.id ?? '' };
  const q = f.q?.trim();
  const rows = await ctx.tx.user.findMany({
    where: {
      AND: [
        scope,
        q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { employeeCode: { contains: q, mode: 'insensitive' } }] } : {},
        f.departmentId ? { departmentId: f.departmentId } : {},
        f.role === 'finance' ? { isFinance: true } : f.role === 'admin' ? { isAdmin: true } : {},
        f.status === 'active' ? { active: true } : f.status === 'inactive' ? { active: false } : {},
      ],
    },
    include: { department: true }, orderBy: { name: 'asc' },
  });
  const running = await rawRows<{ userId: string; c: number }>(ctx.tx, Prisma.sql`select tm.user_id "userId", count(*) c from trip_members tm join trips t on t.id = tm.trip_id
    where tm.join_status = 'accepted' and t.status in ('scheduled', 'active', 'extended') group by tm.user_id`);
  const lastSeen = (await ctx.tx.refreshToken.groupBy({ by: ['userId', 'client'], _max: { lastUsedAt: true } })).map(l => ({ userId: l.userId, client: l.client, at: l._max.lastUsedAt }));
  const bossIds = [...new Set(rows.map(r => r.managerId).filter((x): x is string => !!x))];
  const bosses = bossIds.length ? await ctx.tx.user.findMany({ where: { id: { in: bossIds } }, select: { id: true, name: true } }) : [];
  const teamSize = (await ctx.tx.user.groupBy({ by: ['managerId'], where: { active: true, managerId: { not: null } }, _count: { _all: true } })).map(t => ({ m: t.managerId, c: t._count._all }));
  return rows.map(({ department: d, ...u }) => ({
    ...safe(u), departmentName: d.name, managerName: bosses.find(b => b.id === u.managerId)?.name ?? null, teamSize: Number(teamSize.find(t => t.m === u.id)?.c ?? 0), liveTrips: Number(running.find(r => r.userId === u.id)?.c ?? 0),
    lastMobile: lastSeen.find(l => l.userId === u.id && l.client === 'mobile')?.at ?? null, lastWeb: lastSeen.find(l => l.userId === u.id && l.client === 'web')?.at ?? null,
  }));
}

async function checkUnique(ctx: Ctx, email: string, code: string, exceptId?: string) {
  const clash = await rawRows<{ id: string; email: string; code: string }>(ctx.tx, Prisma.sql`select id, email, employee_code code from users
    where (lower(email) = ${email.toLowerCase()} or employee_code = ${code}) and ${exceptId ? Prisma.sql`id <> ${exceptId}::uuid` : Prisma.sql`true`}`);
  if (clash.length) throw conflict('duplicate_user', clash[0].email.toLowerCase() === email.toLowerCase() ? 'Someone already uses that email.' : 'That employee ID is taken.');
}

export async function createUser(ctx: Ctx, input: UserInput) {
  const tier: Tier = input.tier ?? 'staff';
  await checkUnique(ctx, input.email, input.employeeCode);
  const dept = await ctx.tx.department.findFirst({ where: { id: input.departmentId, archivedAt: null } });
  if (!dept) throw badRequest('validation', 'Pick a department.', [{ field: 'departmentId', message: 'Unknown department.' }]);
  const u = await ctx.tx.user.create({ data: {
    name: input.name.trim(), email: input.email.trim().toLowerCase(), employeeCode: input.employeeCode.trim(), phone: input.phone?.trim() || null, designation: input.designation?.trim() || null,
    departmentId: input.departmentId, isFinance: !!input.isFinance, isAdmin: isAdminTier(tier), tier, managerId: await checkBoss(ctx, tier, input.departmentId, input.managerId, !!input.isFinance),
    passwordHash: input.password ? await hashPassword(input.password) : null, createdAt: ctx.now, updatedAt: ctx.now,
  } });
  await audit(ctx, { action: 'user.create', entity: 'user', entityId: u.id, after: safe(u) });
  return safe(u);
}

/** FR-ADM-03: a department change applies to new join requests only; trips keep their department. */
export async function updateUser(ctx: Ctx, id: string, patch: Partial<UserInput>) {
  await lockRows(ctx.tx, 'users', id);
  const u = await ctx.tx.user.findUnique({ where: { id } });
  if (!u) throw notFound('User');
  const tier: Tier = patch.tier ?? u.tier;
  const deptId = patch.departmentId ?? u.departmentId;
  // A boss from another department, or one who is no longer senior enough, is dropped when the person moves or changes level.
  if (patch.isFinance === false && u.isFinance && u.active) await keepTwoFinance(ctx, id);
  const finance = patch.isFinance ?? u.isFinance;
  const keepBoss = patch.managerId === undefined && deptId === u.departmentId && tier === u.tier && finance === u.isFinance;
  const managerId = finance ? null : keepBoss ? u.managerId : await checkBoss(ctx, tier, deptId, patch.managerId ?? null);
  if (patch.email || patch.employeeCode) await checkUnique(ctx, patch.email ?? u.email, patch.employeeCode ?? u.employeeCode, id);
  if (patch.departmentId) {
    const dept = await ctx.tx.department.findFirst({ where: { id: patch.departmentId, archivedAt: null } });
    if (!dept) throw badRequest('validation', 'Pick a department.', [{ field: 'departmentId', message: 'Unknown department.' }]);
  }
  if (id === ctx.actor.id && u.isAdmin && !isAdminTier(tier)) throw conflict('self_admin', 'You cannot remove your own administrator role.');
  const next = {
    name: patch.name?.trim() ?? u.name, email: patch.email?.trim().toLowerCase() ?? u.email, employeeCode: patch.employeeCode?.trim() ?? u.employeeCode,
    phone: patch.phone === undefined ? u.phone : patch.phone?.trim() || null, departmentId: patch.departmentId ?? u.departmentId,
    designation: patch.designation === undefined ? u.designation : patch.designation?.trim() || null,
    isFinance: patch.isFinance ?? u.isFinance, isAdmin: isAdminTier(tier), tier, managerId,
    ...(patch.password ? { passwordHash: await hashPassword(patch.password) } : {}),
  };
  const n = await ctx.tx.user.update({ where: { id }, data: { ...next, updatedAt: ctx.now } });
  if ((u.tier === 'manager' && tier !== 'manager') || u.departmentId !== deptId) await releaseTeam(ctx, id);
  const { passwordHash: _a, ...before } = u;
  const { passwordHash: _b, ...after } = n;
  await audit(ctx, { action: u.departmentId !== n.departmentId ? 'user.department' : (u.isFinance !== n.isFinance || u.isAdmin !== n.isAdmin || u.tier !== n.tier) ? 'user.roles' : 'user.update', entity: 'user', entityId: id, before, after, meta: patch.password ? { passwordReset: true } : {} });
  return safe(n);
}

/** What deactivating someone touches, listed before confirming (W10·b). */
export async function deactivationImpact(ctx: Ctx, id: string) {
  const owned = await ctx.tx.trip.findMany({ where: { ownerId: id, status: { in: [...LIVE] } }, select: { id: true, ref: true, name: true, status: true } });
  const running = (await ctx.tx.tripMember.findMany({
    where: { userId: id, joinStatus: 'accepted', actualStart: { not: null }, actualEnd: null }, select: { trip: { select: { id: true, ref: true, name: true } } },
  })).map(m => m.trip);
  const claims = await ctx.tx.tripMember.count({ where: { userId: id, joinStatus: 'accepted', claimStatus: { in: ['open', 'ready', 'verified', 'part_paid'] } } });
  return { ownedLiveTrips: owned, runningTrips: running, openClaims: claims };
}

/** FR-ROLE-08: access ends at once; trips, expenses and claims stay for finance. */
export async function deactivate(ctx: Ctx, id: string, reason?: string | null) {
  if (id === ctx.actor.id) throw conflict('self_deactivate', 'You cannot deactivate your own account.');
  const u = await ctx.tx.user.findUnique({ where: { id } });
  if (!u) throw notFound('User');
  if (!u.active) return safe(u);
  if (u.isFinance) await keepTwoFinance(ctx, id);
  const impact = await deactivationImpact(ctx, id);
  const n = await ctx.tx.user.update({ where: { id }, data: { active: false, deactivatedAt: ctx.now, updatedAt: ctx.now } });
  await releaseTeam(ctx, id);
  await ctx.tx.tripMember.updateMany({ where: { userId: id, joinStatus: 'invited' }, data: { joinStatus: 'withdrawn', updatedAt: ctx.now } });
  await audit(ctx, { action: 'user.deactivate', entity: 'user', entityId: id, before: { active: true }, after: { active: false }, meta: { reason: reason?.trim() || null, ownedLiveTrips: impact.ownedLiveTrips.map(t => t.ref) } });
  for (const t of impact.ownedLiveTrips) {
    await notifyFinance(ctx, { type: 'trip.owner_inactive', tripId: t.id, title: `${t.ref} needs a new owner`, body: `${u.name}'s account was deactivated. Assign a new owner from the trip page.`, data: { tripId: t.id } });
  }
  ctx.after.push(async () => { await revokeAll(id); disconnectUser(id); });
  return { ...safe(n), impact };
}

export async function reactivate(ctx: Ctx, id: string) {
  const u = await ctx.tx.user.findUnique({ where: { id } });
  if (!u) throw notFound('User');
  const n = await ctx.tx.user.update({ where: { id }, data: { active: true, deactivatedAt: null, updatedAt: ctx.now } });
  await audit(ctx, { action: 'user.reactivate', entity: 'user', entityId: id, before: { active: u.active }, after: { active: true } });
  return safe(n);
}

export async function listDepartments(ctx: Ctx) {
  // Admins see every department; a manager sees their own.
  const rows = (await ctx.tx.department.findMany({ orderBy: { name: 'asc' } })).filter(d => ctx.actor.isAdmin || d.id === ctx.actor.departmentId);
  const counts = (await ctx.tx.user.groupBy({ by: ['departmentId'], where: { active: true }, _count: { _all: true } })).map(c => ({ d: c.departmentId, c: c._count._all }));
  const live = (await ctx.tx.trip.groupBy({ by: ['departmentId'], where: { status: { in: [...LIVE] } }, _count: { _all: true } })).map(c => ({ d: c.departmentId, c: c._count._all }));
  const yearStart = istDate(ctx.now).slice(0, 4) + '-01-01';
  const year = await rawRows<{ d: string; c: number }>(ctx.tx, Prisma.sql`select department_id d, count(*) c from trips
    where (created_at at time zone 'Asia/Kolkata')::date >= ${yearStart}::date group by department_id`);
  return rows.map(r => ({
    ...r, userCount: Number(counts.find(c => c.d === r.id)?.c ?? 0), liveTrips: Number(live.find(c => c.d === r.id)?.c ?? 0),
    tripsThisYear: Number(year.find(c => c.d === r.id)?.c ?? 0),
  }));
}

/** W10 "Send app link": email the install link and sign-in steps to someone who has not signed in to the app yet. */
export async function sendAppLink(ctx: Ctx, id: string) {
  const u = await ctx.tx.user.findUnique({ where: { id } });
  if (!u) throw notFound('User');
  if (!u.active) throw conflict('inactive', 'This account is deactivated.');
  if (u.firstMobileLoginAt) throw conflict('already_signed_in', `${u.name} has already signed in to the app.`);
  await audit(ctx, { action: 'user.app_link', entity: 'user', entityId: id, meta: { email: u.email } });
  ctx.after.push(() => sendMail({
    to: u.email, subject: 'Get the Expenso app',
    text: `Hello ${u.name.split(' ')[0]},\n\nExpenso is how Xelements records trip expenses. Install the app from ${config.APP_DOWNLOAD_URL} and sign in with ${u.email}; ` +
      `you can ask for a one-time code on the sign-in screen.\n\nOnce you have signed in, colleagues can add you to their trips.\n\n${ctx.actor.name}`,
  }));
}

export async function createDepartment(ctx: Ctx, name: string) {
  const clash = await one<{ id: string }>(ctx.tx, Prisma.sql`select id from departments where lower(name) = ${name.trim().toLowerCase()} limit 1`);
  if (clash) throw conflict('duplicate_department', 'A department with that name exists.');
  const d = await ctx.tx.department.create({ data: { name: name.trim(), createdAt: ctx.now, updatedAt: ctx.now } });
  await audit(ctx, { action: 'department.create', entity: 'department', entityId: d.id, after: d });
  return d;
}

export async function updateDepartment(ctx: Ctx, id: string, patch: { name?: string; archived?: boolean }) {
  const d = await ctx.tx.department.findUnique({ where: { id } });
  if (!d) throw notFound('Department');
  if (patch.archived) {
    const n = await ctx.tx.user.count({ where: { departmentId: id, active: true } });
    if (n > 0) throw conflict('department_in_use', 'Move its active people to another department first.');
  }
  if (patch.name) {
    const clash = await one<{ id: string }>(ctx.tx, Prisma.sql`select id from departments where lower(name) = ${patch.name.trim().toLowerCase()} and id <> ${id}::uuid limit 1`);
    if (clash) throw conflict('duplicate_department', 'A department with that name exists.');
  }
  const n = await ctx.tx.department.update({ where: { id }, data: { name: patch.name?.trim() ?? d.name, archivedAt: patch.archived === undefined ? d.archivedAt : patch.archived ? ctx.now : null, updatedAt: ctx.now } });
  await audit(ctx, { action: 'department.update', entity: 'department', entityId: id, before: d, after: n });
  return n;
}
