/**
 * Manager approval: an expense reaches finance only after the staff member's reporting manager (or a Super admin)
 * approves it. A manager's own expenses, and those of staff with no manager, go to the Super admin; a Super admin's
 * own expenses need no approval.
 */
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, schema } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import type { Actor, Ctx } from '../../lib/context.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { notify, notifyFinance } from '../../lib/notify.js';
import { recomputeClaim } from '../domain.js';

const { users, expenses, generalExpenses: ge, trips, notifications } = schema;
export type MgrStatus = 'awaiting' | 'approved' | 'query' | 'rejected';
export type Kind = 'trip' | 'general';
const inr = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const first = (n: string) => n.split(' ')[0] ?? n;

/** Does this actor approve this person's expenses? Super admin: everyone's. Manager: only their own reports. */
export async function managesUser(actor: Pick<Actor, 'id' | 'isAdmin' | 'tier'>, ownerId: string, q: typeof db | Ctx['tx'] = db): Promise<boolean> {
  if (!actor.id || actor.id === ownerId) return false;
  if (actor.isAdmin) return true;
  if (actor.tier !== 'manager') return false;
  const o = (await q.select({ m: users.managerId, tier: users.tier }).from(users).where(eq(users.id, ownerId)))[0];
  // A manager's own expenses are approved by a Super admin, never by another manager.
  return o?.m === actor.id && o.tier === 'staff';
}

/** First state of a new expense, and who is told. */
export async function startApproval(ctx: Ctx, what: { kind: Kind; id: string; ref: string; amountPaise: number; description: string }) {
  const uid = ctx.actor.id!;
  if (ctx.actor.isAdmin) return { mgrStatus: 'approved' as const };
  const owner = (await ctx.tx.select({ m: users.managerId }).from(users).where(eq(users.id, uid)))[0];
  const mgr = owner?.m && ctx.actor.tier === 'staff' ? (await ctx.tx.select().from(users).where(and(eq(users.id, owner.m), eq(users.active, true))))[0] : undefined;
  const to = mgr ? [mgr.id] : (await ctx.tx.select({ id: users.id }).from(users).where(and(eq(users.isAdmin, true), eq(users.active, true)))).map(x => x.id);
  await notify(ctx, to, {
    type: 'approval.requested', title: `${first(ctx.actor.name)} sent an expense for approval`,
    body: `${what.ref} · ${inr(what.amountPaise)}: ${what.description}`, data: { kind: what.kind, expenseId: what.id, userId: uid },
  });
  return { mgrStatus: 'awaiting' as const };
}

/**
 * After a decision the approver's Alerts say so: the "sent an expense for approval" alerts for this expense are
 * marked read (for every approver who got one) and the decider gets a line confirming what they did.
 */
async function closeRequest(ctx: Ctx, expenseId: string, status: MgrStatus) {
  const asked = await ctx.tx.update(notifications).set({ readAt: ctx.now })
    .where(and(eq(notifications.type, 'approval.requested'), isNull(notifications.readAt), sql`${notifications.data}->>'expenseId' = ${expenseId}`))
    .returning({ title: notifications.title, body: notifications.body });
  const req = asked[0];
  const who = req?.title.split(' sent ')[0] ?? 'their';
  const verb = status === 'approved' ? 'approved' : status === 'query' ? 'sent back' : 'did not approve';
  await notify(ctx, [ctx.actor.id], {
    type: `approval.${status}`, title: `You ${verb} ${who === 'their' ? 'an' : `${who}’s`} expense`,
    body: req?.body ?? '', data: { expenseId },
  });
}

/** After approval the expense goes into the finance queue. */
async function toFinance(ctx: Ctx, kind: Kind, id: string, who: { name: string; userId: string }, ref: string, amountPaise: number, description: string) {
  await notifyFinance(ctx, kind === 'general'
    ? { type: 'general.submitted', title: `${first(who.name)} submitted a general expense`, body: `${ref} · ${inr(amountPaise)}: ${description}`, data: { generalExpenseId: id, userId: who.userId } }
    : { type: 'claim.ready', title: `${first(who.name)} has an approved expense`, body: `${ref} · ${inr(amountPaise)}: ${description}`, data: { expenseId: id, userId: who.userId } },
  [who.userId]);
}

export async function listApprovals(ctx: Ctx, status: 'awaiting' | 'done') {
  const a = ctx.actor;
  const scope = a.isAdmin ? sql`true` : sql`${users.managerId} = ${a.id} and ${users.tier} = 'staff'`;
  const tripRows = await ctx.tx.select({ e: expenses, u: users, t: trips }).from(expenses).innerJoin(users, eq(users.id, expenses.userId)).innerJoin(trips, eq(trips.id, expenses.tripId))
    .where(and(isNull(expenses.deletedAt), scope, sql`${users.id} <> ${a.id}`, status === 'awaiting' ? eq(expenses.mgrStatus, 'awaiting') : inArray(expenses.mgrStatus, ['approved', 'rejected', 'query'])))
    .orderBy(desc(expenses.createdAt)).limit(100);
  const genRows = await ctx.tx.select({ g: ge, u: users }).from(ge).innerJoin(users, eq(users.id, ge.userId))
    .where(and(isNull(ge.deletedAt), scope, sql`${users.id} <> ${a.id}`, status === 'awaiting' ? eq(ge.mgrStatus, 'awaiting') : inArray(ge.mgrStatus, ['approved', 'rejected', 'query'])))
    .orderBy(desc(ge.createdAt)).limit(100);
  const items = [
    ...tripRows.map(({ e, u, t }) => ({
      kind: 'trip' as const, id: e.id, ref: t.ref, title: e.description, subtitle: t.name, category: e.category, amountPaise: e.amountPaise, spentAt: e.spentAt,
      mgrStatus: e.mgrStatus, mgrRemark: e.mgrRemark, mgrAt: e.mgrAt, createdAt: e.createdAt, member: { id: u.id, name: u.name, employeeCode: u.employeeCode },
    })),
    ...genRows.map(({ g, u }) => ({
      kind: 'general' as const, id: g.id, ref: g.ref, title: g.description, subtitle: 'General expense', category: g.category, amountPaise: g.amountPaise, spentAt: g.spentAt,
      mgrStatus: g.mgrStatus, mgrRemark: g.mgrRemark, mgrAt: g.mgrAt, createdAt: g.createdAt, member: { id: u.id, name: u.name, employeeCode: u.employeeCode },
    })),
  ].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
  return { items, awaitingCount: status === 'awaiting' ? items.length : undefined };
}

/** Counts for the menu badge. */
export async function awaitingCount(ctx: Ctx) {
  const a = ctx.actor;
  if (!a.isAdmin && a.tier !== 'manager') return 0;
  const scope = a.isAdmin ? sql`true` : sql`u.manager_id = ${a.id} and u.tier = 'staff'`;
  const r = await ctx.tx.execute(sql`select
    (select count(*) from expenses e join users u on u.id = e.user_id where e.mgr_status = 'awaiting' and e.deleted_at is null and u.id <> ${a.id} and ${scope}) +
    (select count(*) from general_expenses g join users u on u.id = g.user_id where g.mgr_status = 'awaiting' and g.deleted_at is null and u.id <> ${a.id} and ${scope}) n`);
  return Number((r.rows[0] as { n: unknown }).n);
}

export async function decide(ctx: Ctx, kind: Kind, id: string, decision: 'approve' | 'query' | 'reject', remark?: string | null) {
  if (decision !== 'approve' && !remark?.trim()) throw badRequest('validation', 'Say why, so the staff member knows what to fix.', [{ field: 'remark', message: 'A reason is required.' }]);
  const status: MgrStatus = decision === 'approve' ? 'approved' : decision === 'query' ? 'query' : 'rejected';
  const patch = { mgrStatus: status, mgrBy: ctx.actor.id, mgrAt: ctx.now, mgrRemark: remark?.trim() || null, updatedAt: ctx.now };
  const lines: Record<MgrStatus, string> = { approved: 'approved', query: 'sent back', rejected: 'did not approve', awaiting: '' };
  if (kind === 'trip') {
    const e = (await ctx.tx.select().from(expenses).where(and(eq(expenses.id, id), isNull(expenses.deletedAt))).for('update'))[0];
    if (!e) throw notFound('Expense');
    if (!(await managesUser(ctx.actor, e.userId, ctx.tx))) throw forbidden('This expense is not yours to approve.', 'not_your_approval');
    if (e.mgrStatus !== 'awaiting') throw conflict('already_decided', 'This expense was already decided.', { mgrStatus: e.mgrStatus });
    await ctx.tx.update(expenses).set(patch).where(eq(expenses.id, id));
    await audit(ctx, { action: `expense.manager_${decision}`, entity: 'expense', entityId: id, tripId: e.tripId, memberUserId: e.userId, meta: { remark: patch.mgrRemark } });
    await recomputeClaim(ctx, e.tripId, e.userId);
    const who = (await ctx.tx.select().from(users).where(eq(users.id, e.userId)))[0]!;
    const t = (await ctx.tx.select().from(trips).where(eq(trips.id, e.tripId)))[0]!;
    await notify(ctx, [e.userId], { type: `expense.manager_${decision}`, tripId: e.tripId, title: `${first(ctx.actor.name)} ${lines[status]} your expense`, body: `${e.description} · ${inr(e.amountPaise)}${patch.mgrRemark ? `: ${patch.mgrRemark}` : ''}`, data: { tripId: e.tripId, expenseId: id } });
    if (status === 'approved') await toFinance(ctx, 'trip', id, { name: who.name, userId: who.id }, t.ref, e.amountPaise, e.description);
  } else {
    const g = (await ctx.tx.select().from(ge).where(and(eq(ge.id, id), isNull(ge.deletedAt))).for('update'))[0];
    if (!g) throw notFound('Expense');
    if (!(await managesUser(ctx.actor, g.userId, ctx.tx))) throw forbidden('This expense is not yours to approve.', 'not_your_approval');
    if (g.mgrStatus !== 'awaiting') throw conflict('already_decided', 'This expense was already decided.', { mgrStatus: g.mgrStatus });
    await ctx.tx.update(ge).set(patch).where(eq(ge.id, id));
    await audit(ctx, { action: `general.manager_${decision}`, entity: 'general_expense', entityId: id, memberUserId: g.userId, meta: { remark: patch.mgrRemark } });
    const who = (await ctx.tx.select().from(users).where(eq(users.id, g.userId)))[0]!;
    await notify(ctx, [g.userId], { type: `general.manager_${decision}`, title: `${first(ctx.actor.name)} ${lines[status]} your expense`, body: `${g.description} · ${inr(g.amountPaise)}${patch.mgrRemark ? `: ${patch.mgrRemark}` : ''}`, data: { expenseId: id } });
    if (status === 'approved') await toFinance(ctx, 'general', id, { name: who.name, userId: who.id }, g.ref, g.amountPaise, g.description);
  }
  await closeRequest(ctx, id, status);
  return { id, kind, mgrStatus: status };
}

/** A member edits an expense the manager sent back: it returns to the manager. */
export function resubmitPatch() { return { mgrStatus: 'awaiting' as const, mgrBy: null, mgrAt: null }; }
