/**
 * Shared domain queries and rules used by every module: loading trips and members with locks,
 * the visibility rule for expenses (FR-ROLE-03/04), budget draw-down (FR-BUD-02) and claim status (FR-VER-06).
 */
import { lockRows, one, Prisma, type Q } from '../db/client.js';
import type { Ctx } from '../lib/context.js';
import { forbidden, notFound } from '../lib/errors.js';

type Row<T> = NonNullable<Awaited<T>>;
export type Trip = Row<ReturnType<Q['trip']['findFirst']>>;
export type Member = Row<ReturnType<Q['tripMember']['findFirst']>>;
export type Expense = Row<ReturnType<Q['expense']['findFirst']>>;
export type Budget = Row<ReturnType<Q['budget']['findFirst']>>;

export async function getTrip(q: Q, tripId: string, lock = false): Promise<Trip> {
  if (lock) await lockRows(q, 'trips', tripId);
  const t = await q.trip.findUnique({ where: { id: tripId } });
  if (!t) throw notFound('Trip');
  return t;
}

/** The owner first, then everyone else in the order they were invited. */
export async function getMembers(q: Q, tripId: string): Promise<Member[]> {
  const ms = await q.tripMember.findMany({ where: { tripId }, orderBy: [{ invitedAt: 'asc' }, { id: 'asc' }] });
  return [...ms.filter(m => m.role === 'owner'), ...ms.filter(m => m.role !== 'owner')];
}

export async function getMember(q: Q, tripId: string, userId: string, lock = false): Promise<Member | undefined> {
  if (lock) {
    const r = await one<{ id: string }>(q, Prisma.sql`select id from trip_members where trip_id = ${tripId}::uuid and user_id = ${userId}::uuid for update`);
    if (!r) return undefined;
  }
  return (await q.tripMember.findUnique({ where: { tripId_userId: { tripId, userId } } })) ?? undefined;
}

export const isAccepted = (m?: Member) => !!m && m.joinStatus === 'accepted';
export const isRunning = (m?: Member) => isAccepted(m) && !!m!.actualStart && !m!.actualEnd;
export const tripIsLive = (t: Trip) => t.status === 'scheduled' || t.status === 'active' || t.status === 'extended';

/** An accepted member (or finance) may see the trip's content; everyone else is refused (FR-ROLE-01/02). */
export async function requireMemberAccess(ctx: Ctx, tripId: string, lock = false) {
  const trip = await getTrip(ctx.tx, tripId, lock);
  const m = ctx.actor.id ? await getMember(ctx.tx, tripId, ctx.actor.id, lock) : undefined;
  if (!isAccepted(m)) throw forbidden('You are not a member of this trip.', 'not_member');
  return { trip, member: m! };
}

/** Expenses the viewer may see: everything on the trip pool, plus their own (FR-ROLE-03). */
export function visibleTo(viewerId: string): Prisma.ExpenseWhereInput {
  return { OR: [{ budgetSource: 'pool' }, { userId: viewerId }] };
}
/** The same rule for raw SQL, on an expenses table aliased as `e`. */
export const visibleToSql = (viewerId: string) => Prisma.sql`(e.budget_source = 'pool' or e.user_id = ${viewerId}::uuid)`;
export const notDeleted = { deletedAt: null } satisfies Prisma.ExpenseWhereInput;

/** Amount an expense (aliased `e`) draws from its budget: only office money (the trip's office account) does; own money is paid back separately and company bookings use none. */
export const drawSql = Prisma.sql`case when e.paid_by = 'office' and e.verification <> 'rejected' then coalesce(e.approved_paise, e.amount_paise) else 0 end`;

export async function activeBudgets(q: Q, tripId: string): Promise<Budget[]> {
  return q.budget.findMany({ where: { tripId, removedAt: null } });
}

export interface BudgetView {
  id: string;
  type: 'pool' | 'individual';
  memberUserId: string | null;
  allocatedPaise: number;
  spentPaise: number;
  remainingPaise: number;
  pct: number;
  state: 'ok' | 'warn' | 'over';
  setAt: Date;
}

export async function budgetSpent(q: Q, b: Budget): Promise<number> {
  const cond = b.type === 'pool'
    ? Prisma.sql`e.trip_id = ${b.tripId}::uuid and e.budget_source = 'pool' and e.deleted_at is null`
    : Prisma.sql`e.trip_id = ${b.tripId}::uuid and e.budget_source = 'individual' and e.user_id = ${b.memberUserId!}::uuid and e.deleted_at is null`;
  const r = await one<{ s: number }>(q, Prisma.sql`select coalesce(sum(${drawSql}), 0) s from expenses e where ${cond}`);
  return Number(r?.s ?? 0);
}

/**
 * Budget state on exact amounts (FR-BUD-07): warn from 80 % used, over once spending passes the allocation.
 * The percentage is floored so 99.6 % never reads as 100 %.
 */
export function budgetLevel(spent: number, allocated: number): 0 | 80 | 100 {
  if (allocated <= 0) return spent > 0 ? 100 : 0;
  if (spent >= allocated) return 100;
  return spent * 100 >= allocated * 80 ? 80 : 0;
}
export async function budgetView(q: Q, b: Budget): Promise<BudgetView> {
  const spent = await budgetSpent(q, b);
  const p = b.amountPaise > 0 ? Math.floor((spent * 100) / b.amountPaise) : 0;
  return {
    id: b.id, type: b.type, memberUserId: b.memberUserId, allocatedPaise: b.amountPaise, spentPaise: spent,
    remainingPaise: b.amountPaise - spent, pct: p, state: spent > b.amountPaise ? 'over' : budgetLevel(spent, b.amountPaise) >= 80 ? 'warn' : 'ok', setAt: b.setAt,
  };
}

/** Which budgets a member holds on a trip, deciding the budget source rule of §6.2. */
export async function heldBudgets(q: Q, tripId: string, userId: string) {
  const bs = await activeBudgets(q, tripId);
  return { pool: bs.find(b => b.type === 'pool'), individual: bs.find(b => b.type === 'individual' && b.memberUserId === userId) };
}

export interface ClaimTotals {
  totalPaise: number; companyPaise: number; selfPaise: number; officePaise: number; rejectedPaise: number;
  reimbursablePaise: number; paidPaise: number; balancePaise: number;
  count: number; verified: number; query: number; rejected: number; pending: number;
  poolPaise: number; individualPaise: number; unbudgetedPaise: number; missingReceipts: number;
}

export async function claimTotals(q: Q, tripId: string, userId: string): Promise<ClaimTotals> {
  const x = (await one<{
    total: number; company: number; self: number; office: number; rejected: number; reimbursable: number; pool: number; individual: number; unbudgeted: number;
    count: number; verified: number; query: number; rejectedN: number; pending: number; missing: number;
  }>(q, Prisma.sql`select
    coalesce(sum(e.amount_paise), 0) total,
    coalesce(sum(case when e.paid_by = 'company' then e.amount_paise else 0 end), 0) company,
    coalesce(sum(case when e.paid_by = 'self' then e.amount_paise else 0 end), 0) self,
    coalesce(sum(case when e.paid_by = 'office' then e.amount_paise else 0 end), 0) office,
    coalesce(sum(case when e.verification = 'rejected' then e.amount_paise else 0 end), 0) rejected,
    coalesce(sum(case when e.paid_by = 'self' and e.verification = 'verified' then coalesce(e.approved_paise, e.amount_paise) else 0 end), 0) reimbursable,
    coalesce(sum(case when e.budget_source = 'pool' then e.amount_paise else 0 end), 0) pool,
    coalesce(sum(case when e.budget_source = 'individual' then e.amount_paise else 0 end), 0) individual,
    coalesce(sum(case when e.budget_source = 'unbudgeted' then e.amount_paise else 0 end), 0) unbudgeted,
    count(*) count,
    count(*) filter (where e.verification = 'verified') verified,
    count(*) filter (where e.verification = 'query') query,
    count(*) filter (where e.verification = 'rejected') "rejectedN",
    count(*) filter (where e.verification = 'pending') pending,
    count(*) filter (where e.paid_by in ('self','office') and e.payment_mode <> 'cash' and not exists (select 1 from attachments a where a.expense_id = e.id and a.kind = 'receipt' and a.deleted_at is null and a.status = 'uploaded')) missing
    from expenses e
    where e.trip_id = ${tripId}::uuid and e.user_id = ${userId}::uuid and e.deleted_at is null and e.mgr_status = 'approved'`))!;
  const paid = await one<{ s: number }>(q, Prisma.sql`select coalesce(sum(amount_paise), 0) s from payments where trip_id = ${tripId}::uuid and member_user_id = ${userId}::uuid`);
  const paidPaise = Number(paid?.s ?? 0);
  return {
    totalPaise: x.total, companyPaise: x.company, selfPaise: x.self, officePaise: x.office, rejectedPaise: x.rejected,
    reimbursablePaise: x.reimbursable, paidPaise, balancePaise: x.reimbursable - paidPaise,
    count: x.count, verified: x.verified, query: x.query, rejected: x.rejectedN, pending: x.pending,
    poolPaise: x.pool, individualPaise: x.individual, unbudgetedPaise: x.unbudgeted, missingReceipts: x.missing,
  };
}

/**
 * Claim status (FR-VER-06, FR-END-07): Open while running; Ready once ended; Verified when every expense is
 * Verified or Rejected with no open query; Part paid after a payment leaving a balance; Reimbursed when paid in full.
 * A claim reopened after payment (FR-VER-09) waits at Verified until finance pays or closes it again.
 */
export async function recomputeClaim(ctx: Ctx, tripId: string, userId: string): Promise<Member['claimStatus']> {
  const m = await getMember(ctx.tx, tripId, userId, true);
  if (!m) return 'open';
  const t = await claimTotals(ctx.tx, tripId, userId);
  let status: Member['claimStatus'];
  if (!m.actualEnd) status = t.paidPaise > 0 ? 'part_paid' : 'open';
  else {
    const settled = t.pending === 0 && t.query === 0;
    const lastPay = await ctx.tx.payment.aggregate({ where: { tripId, memberUserId: userId }, _max: { recordedAt: true } });
    const reopenedSincePay = !!m.reopenedAt && (!lastPay._max.recordedAt || lastPay._max.recordedAt < m.reopenedAt);
    if (settled && t.paidPaise > 0 && t.balancePaise <= 0 && !reopenedSincePay) status = 'reimbursed';
    else if (t.paidPaise > 0 && t.balancePaise > 0) status = 'part_paid';
    else if (settled) status = 'verified';
    else status = 'ready';
  }
  if (status !== m.claimStatus) {
    await ctx.tx.tripMember.update({ where: { id: m.id }, data: { claimStatus: status, claimStatusAt: ctx.now, updatedAt: ctx.now } });
  }
  return status;
}

export const claimLocked = (m: Member) => m.claimStatus === 'reimbursed';

/** Close the trip when every accepted member has ended (FR-END-04); expire unanswered requests (FR-MEM-05). */
export async function maybeCloseTrip(ctx: Ctx, tripId: string): Promise<boolean> {
  const trip = await getTrip(ctx.tx, tripId, true);
  if (!(trip.status === 'active' || trip.status === 'extended')) return false;
  const ms = await getMembers(ctx.tx, tripId);
  const accepted = ms.filter(isAccepted);
  if (!accepted.length || accepted.some(m => !m.actualEnd)) return false;
  await ctx.tx.trip.update({ where: { id: tripId }, data: { status: 'closed', closedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
  await ctx.tx.tripMember.updateMany({ where: { tripId, joinStatus: 'invited' }, data: { joinStatus: 'expired', updatedAt: ctx.now } });
  return true;
}

export async function userNames(q: Q, ids: string[]): Promise<Map<string, { name: string; employeeCode: string }>> {
  const uniq = [...new Set(ids)].filter(Boolean);
  if (!uniq.length) return new Map();
  const rows = await q.user.findMany({ where: { id: { in: uniq } }, select: { id: true, name: true, employeeCode: true } });
  return new Map(rows.map(r => [r.id, { name: r.name, employeeCode: r.employeeCode }]));
}

export const firstName = (n: string) => n.split(' ')[0];

/** Members other than the given one who should hear about trip events. */
export function otherAccepted(ms: Member[], exceptUserId?: string | null) {
  return ms.filter(m => isAccepted(m) && m.userId !== exceptUserId).map(m => m.userId);
}
export const acceptedIds = (ms: Member[]) => ms.filter(isAccepted).map(m => m.userId);
