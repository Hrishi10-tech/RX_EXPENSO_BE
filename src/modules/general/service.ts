/**
 * General expenses: everyday work costs that are not part of a trip (a cab when the office cab is cancelled,
 * a working lunch, stationery). Any employee can claim them. Each one is its own claim, submitted at once:
 *
 *   submitted → (query ⇄ reply) → verified | rejected → reimbursed
 *
 * Finance verifies (in full or at a lower amount), queries or rejects, then records one payment for the approved
 * amount. Everything lives in its own tables, so trips, trip claims, budgets and trip exports are not affected.
 */
import crypto from 'node:crypto';
import sharp from 'sharp';
import { dateOnly, lockRows, one, Prisma, rows, type Q } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import type { Ctx } from '../../lib/context.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { inr } from '../../lib/money.js';
import { notify, notifyFinance } from '../../lib/notify.js';
import { emitToFinance, emitToUserClient } from '../../lib/realtime.js';
import { storage } from '../../lib/storage.js';
import { addDays, istDate, istDayStart, minutes } from '../../lib/time.js';
import { firstName, userNames } from '../domain.js';
import { resubmitPatch, startApproval } from '../approvals/service.js';
import { extFor } from '../expenses/service.js';

type Row<T> = NonNullable<Awaited<T>>;
type General = Row<ReturnType<Q['generalExpense']['findFirst']>>;
type FileRow = Row<ReturnType<Q['generalExpenseFile']['findFirst']>>;
type MsgRow = Row<ReturnType<Q['generalExpenseMessage']['findFirst']>>;

export const GENERAL_CATEGORIES = ['office_commute', 'local_travel', 'working_meal', 'stationery', 'internet_phone', 'parking_toll', 'team_event', 'courier', 'other'] as const;
export const GENERAL_CATEGORY_LABEL: Record<(typeof GENERAL_CATEGORIES)[number], string> = {
  office_commute: 'Office commute (cab cancelled)', local_travel: 'Local travel / cab', working_meal: 'Working or overtime meal',
  stationery: 'Printing & stationery', internet_phone: 'Internet & phone', parking_toll: 'Parking & toll', team_event: 'Team event',
  courier: 'Courier', other: 'Other',
};
export const GENERAL_STATUSES = ['submitted', 'query', 'verified', 'rejected', 'reimbursed'] as const;
export const MAX_GENERAL_FILES = 5;

export interface FileMeta { clientId?: string | null; name: string; mime: string; size: number; capturedAt?: Date | null }
export interface GeneralInput {
  clientId?: string | null;
  spentAt: Date;
  category: (typeof GENERAL_CATEGORIES)[number];
  description: string;
  amountPaise: number;
  paymentMode: 'upi' | 'cash' | 'card';
  remarks?: string | null;
  attachments: FileMeta[];
  confirmDuplicate?: boolean;
  deviceTime?: Date | null;
}
export type GeneralPatch = Partial<Pick<GeneralInput, 'spentAt' | 'category' | 'description' | 'amountPaise' | 'paymentMode' | 'remarks'>> & { version?: number };

const notDeleted = { deletedAt: null } satisfies Prisma.GeneralExpenseWhereInput;
const uploadPath = (id: string) => `/api/v1/general-files/${id}/content`;
const uploadDto = (f: FileRow) => ({ attachmentId: f.id, clientId: f.clientId, status: f.status, uploadPath: uploadPath(f.id) });

/** Reference printed for finance: GEN-2026-00001. */
async function nextRef(ctx: Ctx) {
  const year = Number(istDate(ctx.now).slice(0, 4));
  const r = await one<{ last: number }>(ctx.tx, Prisma.sql`insert into general_ref_counters (year, last) values (${year}, 1)
    on conflict (year) do update set last = general_ref_counters.last + 1 returning last`);
  return `GEN-${year}-${String(Number(r!.last)).padStart(5, '0')}`;
}

const changed = (ctx: Ctx, g: Pick<General, 'id' | 'userId'>, what: string) => ctx.after.push(() => {
  emitToUserClient(g.userId, 'mobile', 'general.changed', { id: g.id, what });
  emitToFinance('general.changed', { id: g.id, userId: g.userId, what });
});

async function getGeneral(ctx: Ctx, id: string, lock = false) {
  if (lock) await lockRows(ctx.tx, 'general_expenses', id);
  const g = await ctx.tx.generalExpense.findFirst({ where: { id, ...notDeleted } });
  if (!g) throw notFound('Expense');
  return g;
}

async function ownForChange(ctx: Ctx, id: string) {
  const g = await getGeneral(ctx, id, true);
  if (g.userId !== ctx.actor.id) throw forbidden('You can change only your own expenses.', 'not_owner');
  if (g.mgrStatus === 'rejected') throw conflict('decided', 'Your manager did not approve this expense.');
  if (g.status !== 'submitted' && g.status !== 'query') throw conflict('decided', g.status === 'reimbursed' ? 'This expense is reimbursed and locked.' : 'Finance has already decided on this expense.');
  return g;
}

function validate(input: Pick<GeneralInput, 'description' | 'spentAt'> & { attachments?: FileMeta[] }, now: Date, needFiles: boolean) {
  const errs: Array<{ field: string; message: string }> = [];
  if (!input.description.trim()) errs.push({ field: 'description', message: 'Say what the expense was for.' });
  if (needFiles && !input.attachments?.length) errs.push({ field: 'attachments', message: 'Attach at least one receipt.' });
  if ((input.attachments?.length ?? 0) > MAX_GENERAL_FILES) errs.push({ field: 'attachments', message: `Up to ${MAX_GENERAL_FILES} files per expense.` });
  if (input.spentAt.getTime() > now.getTime() + minutes(5)) errs.push({ field: 'spentAt', message: 'The date and time cannot be in the future.' });
  if (errs.length) throw badRequest('validation', 'Some fields need attention.', errs);
}

/* ======================= member ======================= */

/** Submit a general expense; it goes to finance at once. A replayed clientId returns the first record (NFR-02). */
export async function createGeneral(ctx: Ctx, input: GeneralInput) {
  const uid = ctx.actor.id!;
  if (input.clientId) {
    const dup = await ctx.tx.generalExpense.findUnique({ where: { userId_clientId: { userId: uid, clientId: input.clientId } } });
    if (dup) return { expense: dup, uploads: await uploadsFor(ctx, dup.id), idempotent: true };
  }
  validate(input, ctx.now, input.paymentMode !== 'cash');

  if (!input.confirmDuplicate) {
    const day = istDate(input.spentAt);
    const dups = await ctx.tx.generalExpense.findMany({
      select: { id: true, ref: true, description: true, spentAt: true, amountPaise: true },
      where: { userId: uid, ...notDeleted, amountPaise: input.amountPaise, category: input.category, spentAt: { gte: istDayStart(day), lt: istDayStart(addDays(day, 1)) } },
    });
    if (dups.length) throw conflict('possible_duplicate', 'This may already be claimed.', dups);
  }

  const mgrStart = ctx.actor.isAdmin ? 'approved' as const : 'awaiting' as const;
  const g = await ctx.tx.generalExpense.create({ data: {
    mgrStatus: mgrStart, mgrAt: mgrStart === 'approved' ? ctx.now : null,
    ref: await nextRef(ctx), clientId: input.clientId ?? null, userId: uid, spentAt: input.spentAt, category: input.category,
    description: input.description.trim(), amountPaise: input.amountPaise, paymentMode: input.paymentMode, remarks: input.remarks?.trim() || null,
    deviceTime: input.deviceTime ?? null, createdAt: ctx.now, updatedAt: ctx.now,
  } });
  for (const a of input.attachments) await insertFile(ctx, g.id, a);
  await audit(ctx, { action: 'general.create', entity: 'general_expense', entityId: g.id, memberUserId: uid, after: g });
  if (mgrStart === 'awaiting') await startApproval(ctx, { kind: 'general', id: g.id, ref: g.ref, amountPaise: g.amountPaise, description: g.description });
  else await notifyFinance(ctx, {
    type: 'general.submitted', title: `${firstName(ctx.actor.name)} submitted a general expense`,
    body: `${g.ref} · ${GENERAL_CATEGORY_LABEL[g.category]} · ${inr(g.amountPaise)}: ${g.description}`, data: { generalExpenseId: g.id, userId: uid },
  }, [uid]);
  changed(ctx, g, 'create');
  return { expense: g, uploads: await uploadsFor(ctx, g.id), idempotent: false };
}

async function insertFile(ctx: Ctx, generalExpenseId: string, a: FileMeta, messageId?: string | null) {
  if (a.clientId) {
    const prior = await ctx.tx.generalExpenseFile.findUnique({ where: { uploadedBy_clientId: { uploadedBy: ctx.actor.id!, clientId: a.clientId } } });
    if (prior) return prior;
  }
  return ctx.tx.generalExpenseFile.create({ data: {
    clientId: a.clientId ?? null, generalExpenseId, messageId: messageId ?? null, originalName: a.name, mime: a.mime, sizeBytes: a.size,
    capturedAt: a.capturedAt ?? null, status: 'pending', uploadedBy: ctx.actor.id!, createdAt: ctx.now,
  } });
}

async function uploadsFor(ctx: Ctx, id: string) {
  const fs = await ctx.tx.generalExpenseFile.findMany({ where: { generalExpenseId: id, deletedAt: null } });
  return fs.map(uploadDto);
}

/** Edit an own expense until finance decides on it. Every edit bumps the version finance decides against. */
export async function updateGeneral(ctx: Ctx, id: string, patch: GeneralPatch) {
  const g = await ownForChange(ctx, id);
  if (patch.version != null && patch.version !== g.version) throw conflict('stale_version', 'This expense changed since you opened it.', { currentVersion: g.version });
  const next = {
    spentAt: patch.spentAt ?? g.spentAt, category: patch.category ?? g.category, description: patch.description?.trim() ?? g.description,
    amountPaise: patch.amountPaise ?? g.amountPaise, paymentMode: patch.paymentMode ?? g.paymentMode,
    remarks: patch.remarks === undefined ? g.remarks : patch.remarks?.trim() || null,
  };
  validate({ description: next.description, spentAt: next.spentAt }, ctx.now, false);
  const resubmit = g.mgrStatus === 'query';
  const u = await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { ...next, ...(resubmit ? resubmitPatch() : {}), updatedAt: ctx.now, version: { increment: 1 } } });
  if (resubmit) await startApproval(ctx, { kind: 'general', id: u.id, ref: u.ref, amountPaise: u.amountPaise, description: u.description });
  await audit(ctx, { action: 'general.update', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: g, after: u });
  changed(ctx, u, 'update');
  return u;
}

/** Withdraw an own expense before finance decides; nothing is hard-deleted. */
export async function withdrawGeneral(ctx: Ctx, id: string) {
  const g = await ownForChange(ctx, id);
  await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { deletedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
  await audit(ctx, { action: 'general.withdraw', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: g });
  changed(ctx, g, 'withdraw');
}

/** Add a receipt placeholder to an own expense; the bytes follow with uploadFile. */
export async function addFile(ctx: Ctx, id: string, meta: FileMeta) {
  const g = await ownForChange(ctx, id);
  const n = await ctx.tx.generalExpenseFile.count({ where: { generalExpenseId: g.id, messageId: null, deletedAt: null } });
  if (n >= MAX_GENERAL_FILES) throw conflict('too_many_files', `Up to ${MAX_GENERAL_FILES} files per expense.`);
  const f = await insertFile(ctx, g.id, meta);
  await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { updatedAt: ctx.now, version: { increment: 1 } } });
  changed(ctx, g, 'file');
  return f;
}

export async function uploadFile(ctx: Ctx, fileId: string, body: Buffer, mime: string) {
  await lockRows(ctx.tx, 'general_expense_files', fileId);
  const f = await ctx.tx.generalExpenseFile.findFirst({ where: { id: fileId, deletedAt: null } });
  if (!f) throw notFound('File');
  if (f.uploadedBy !== ctx.actor.id) throw forbidden('Only the person who added this file can upload it.', 'not_owner');
  if (!body.length) throw badRequest('empty_file', 'The file is empty.');
  const realMime = mime && mime !== 'application/octet-stream' ? mime : f.mime;
  let width: number | null = null, height: number | null = null;
  if (realMime.startsWith('image/')) {
    try { const m = await sharp(body).metadata(); width = m.width ?? null; height = m.height ?? null; } catch { throw badRequest('bad_image', 'The image could not be read.'); }
  }
  const key = `general/${f.generalExpenseId}/${f.id}.${extFor(realMime, f.originalName)}`;
  await storage.put(key, body, realMime);
  const u = await ctx.tx.generalExpenseFile.update({ where: { id: f.id }, data: { storageKey: key, mime: realMime, sizeBytes: body.length, width, height, sha256: crypto.createHash('sha256').update(body).digest('hex'), status: 'uploaded', uploadedAt: ctx.now } });
  const g = await ctx.tx.generalExpense.findUnique({ where: { id: f.generalExpenseId } });
  await ctx.tx.generalExpense.updateMany({ where: { id: f.generalExpenseId }, data: { updatedAt: ctx.now } });
  if (g) changed(ctx, g, 'file');
  return u;
}

export async function deleteFile(ctx: Ctx, fileId: string) {
  const f = await ctx.tx.generalExpenseFile.findFirst({ where: { id: fileId, deletedAt: null } });
  if (!f) throw notFound('File');
  if (f.messageId) throw forbidden('Files sent with a reply stay with the conversation.');
  const g = await ownForChange(ctx, f.generalExpenseId);
  const n = await ctx.tx.generalExpenseFile.count({ where: { generalExpenseId: g.id, messageId: null, deletedAt: null } });
  if (g.paymentMode !== 'cash' && n <= 1) throw conflict('last_receipt', 'An expense needs at least one receipt. Add another before deleting this one.');
  await ctx.tx.generalExpenseFile.update({ where: { id: f.id }, data: { deletedAt: ctx.now } });
  await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { updatedAt: ctx.now, version: { increment: 1 } } });
  await audit(ctx, { action: 'general.file_delete', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, meta: { fileId: f.id } });
  changed(ctx, g, 'file');
}

/** Answer finance's question (with optional new files), or ask about a rejection or lower amount. */
export async function replyGeneral(ctx: Ctx, id: string, body: string, attachments: FileMeta[] = [], clientId?: string | null) {
  const g = await getGeneral(ctx, id);
  if (g.userId !== ctx.actor.id) throw forbidden('Only the person who submitted the expense can reply.', 'not_owner');
  if (clientId) {
    const prior = await ctx.tx.generalExpenseMessage.findUnique({ where: { authorId_clientId: { authorId: g.userId, clientId } } });
    if (prior) {
      const ups = await ctx.tx.generalExpenseFile.findMany({ where: { messageId: prior.id, deletedAt: null } });
      return { message: prior, uploads: ups.map(uploadDto), idempotent: true };
    }
  }
  const lowered = g.status === 'verified' && g.approvedPaise != null && g.approvedPaise !== g.amountPaise;
  const kind = g.status === 'query' ? 'reply' as const : (g.status === 'rejected' || lowered) ? 'dispute' as const : null;
  if (!kind) throw conflict('no_open_query', 'There is no open question on this expense.');
  if (kind === 'dispute' && attachments.length) throw badRequest('validation', 'Attach files to an open query only.', [{ field: 'attachments', message: 'Not after a decision.' }]);
  if (!body.trim() && !attachments.length) throw badRequest('validation', 'Write a reply or attach a file.', [{ field: 'body', message: 'Required.' }]);
  const m = await ctx.tx.generalExpenseMessage.create({ data: { clientId: clientId ?? null, generalExpenseId: g.id, authorId: g.userId, side: 'member', kind, body: body.trim(), createdAt: ctx.now } });
  const ups = [];
  for (const a of attachments) ups.push(await insertFile(ctx, g.id, a, m.id));
  await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { updatedAt: ctx.now, version: { increment: 1 } } });
  await audit(ctx, { action: kind === 'reply' ? 'general.reply' : 'general.dispute', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, meta: { files: attachments.length } });
  await notifyFinance(ctx, {
    type: kind === 'reply' ? 'general.reply' : 'general.disputed',
    title: kind === 'reply' ? `${firstName(ctx.actor.name)} replied to your query` : `${firstName(ctx.actor.name)} asks about a ${g.status === 'rejected' ? 'rejected' : 'lowered'} expense`,
    body: `${g.ref} · ${g.description} · ${inr(g.amountPaise)}${body.trim() ? `: ${body.trim()}` : ''}`, data: { generalExpenseId: g.id, userId: g.userId },
  }, [g.userId]);
  changed(ctx, g, 'reply');
  return { message: m, uploads: ups.map(uploadDto), idempotent: false };
}

/* ======================= views ======================= */

function fileDto(f: FileRow) {
  return {
    id: f.id, clientId: f.clientId, kind: 'receipt', name: f.originalName, mime: f.mime, size: f.sizeBytes, width: f.width, height: f.height,
    status: f.status, capturedAt: f.capturedAt, uploadedAt: f.uploadedAt, messageId: f.messageId, url: f.status === 'uploaded' ? uploadPath(f.id) : null,
  };
}

export function generalDto(g: General, extra: { fileCount?: number; pendingFiles?: number } = {}) {
  return {
    id: g.id, ref: g.ref, clientId: g.clientId, userId: g.userId, spentAt: g.spentAt, category: g.category, categoryLabel: GENERAL_CATEGORY_LABEL[g.category],
    description: g.description, amountPaise: g.amountPaise, paymentMode: g.paymentMode, remarks: g.remarks, status: g.status,
    approvedPaise: g.approvedPaise, payablePaise: g.status === 'verified' || g.status === 'reimbursed' ? (g.approvedPaise ?? g.amountPaise) : g.status === 'rejected' ? 0 : null,
    mgrStatus: g.mgrStatus, mgrRemark: g.mgrRemark, approvalReason: g.approvalReason, financeRemark: g.financeRemark, verifiedAt: g.verifiedAt,
    payment: g.paidAt ? { amountPaise: g.paidPaise, paidOn: g.paidOn, mode: g.payMode, reference: g.payReference, note: g.payNote, recordedAt: g.paidAt } : null,
    version: g.version, createdAt: g.createdAt, updatedAt: g.updatedAt,
    editable: (g.status === 'submitted' || g.status === 'query') && g.mgrStatus !== 'rejected',
    ...extra,
  };
}

async function fileCounts(ctx: Ctx, ids: string[]) {
  const out = new Map<string, { fileCount: number; pendingFiles: number }>();
  if (!ids.length) return out;
  const rs = await rows<{ id: string; c: number; p: number }>(ctx.tx, Prisma.sql`select general_expense_id as id, count(*) as c, count(*) filter (where status = 'pending') as p
    from general_expense_files where general_expense_id = ANY(${ids}::uuid[]) and message_id is null and deleted_at is null group by general_expense_id`);
  for (const r of rs) out.set(r.id, { fileCount: Number(r.c), pendingFiles: Number(r.p) });
  return out;
}

function summarize(gs: General[]) {
  const s = { count: gs.length, claimedPaise: 0, awaitingPaise: 0, toBePaidPaise: 0, reimbursedPaise: 0 };
  for (const g of gs) {
    s.claimedPaise += g.amountPaise;
    if (g.status === 'submitted' || g.status === 'query') s.awaitingPaise += g.amountPaise;
    if (g.status === 'verified') s.toBePaidPaise += g.approvedPaise ?? g.amountPaise;
    if (g.status === 'reimbursed') s.reimbursedPaise += g.paidPaise ?? 0;
  }
  return s;
}

/** The member's own general expenses, newest first, with totals. */
export async function myGenerals(ctx: Ctx, f: { status?: string } = {}) {
  const gs = await ctx.tx.generalExpense.findMany({
    where: { userId: ctx.actor.id!, ...notDeleted,
      ...(f.status ? { status: { in: f.status.split(',').filter((s): s is General['status'] => (GENERAL_STATUSES as readonly string[]).includes(s)) } } : {}) },
    orderBy: [{ spentAt: 'desc' }, { createdAt: 'desc' }],
  });
  const counts = await fileCounts(ctx, gs.map(r => r.id));
  return { items: gs.map(g => generalDto(g, counts.get(g.id) ?? { fileCount: 0, pendingFiles: 0 })), summary: summarize(gs) };
}

/** One expense with its receipts and conversation; members see only their own, finance sees all. */
export async function generalView(ctx: Ctx, id: string, asFinance = false) {
  const g = await getGeneral(ctx, id);
  if (!asFinance && g.userId !== ctx.actor.id) throw notFound('Expense');
  const fs = await ctx.tx.generalExpenseFile.findMany({ where: { generalExpenseId: g.id, deletedAt: null }, orderBy: { createdAt: 'asc' } });
  const ms = await ctx.tx.generalExpenseMessage.findMany({ where: { generalExpenseId: g.id }, orderBy: { createdAt: 'asc' } });
  const names = await userNames(ctx.tx, [g.userId, ...ms.map(m => m.authorId), g.verifiedBy ?? '', g.paidBy ?? ''].filter(Boolean));
  const member = await ctx.tx.user.findUnique({ where: { id: g.userId }, select: { name: true, employeeCode: true, designation: true, department: { select: { name: true } } } });
  const receipts = fs.filter(f => !f.messageId);
  return {
    ...generalDto(g, { fileCount: receipts.length, pendingFiles: receipts.filter(f => f.status === 'pending').length }),
    member: { id: g.userId, name: member?.name ?? '', employeeCode: member?.employeeCode ?? '', designation: member?.designation ?? null, departmentName: member?.department.name ?? '' },
    attachments: fs.map(fileDto),
    messages: ms.map((m: MsgRow) => ({ id: m.id, side: m.side, kind: m.kind, body: m.body, authorId: m.authorId, authorName: names.get(m.authorId)?.name ?? '', createdAt: m.createdAt, attachments: fs.filter(f => f.messageId === m.id).map(fileDto) })),
    verifiedByName: g.verifiedBy ? names.get(g.verifiedBy)?.name ?? null : null,
    paidByName: g.paidBy ? names.get(g.paidBy)?.name ?? null : null,
  };
}

/* ======================= finance ======================= */

export interface FinanceListFilter { status?: string; q?: string; departmentId?: string; userId?: string; category?: string; from?: string; to?: string; page?: number; pageSize?: number }

/** Finance queue of general expenses with filters; the summary covers every match, not just the page. */
export async function financeList(ctx: Ctx, f: FinanceListFilter) {
  const statuses = f.status ? f.status.split(',').filter((s): s is General['status'] => (GENERAL_STATUSES as readonly string[]).includes(s)) : [];
  const cats = f.category ? f.category.split(',').filter((s): s is General['category'] => (GENERAL_CATEGORIES as readonly string[]).includes(s)) : [];
  const like = f.q?.trim() ? { contains: f.q.trim(), mode: 'insensitive' as const } : null;
  const where: Prisma.GeneralExpenseWhereInput = {
    ...notDeleted, mgrStatus: 'approved',
    ...(statuses.length ? { status: { in: statuses } } : {}),
    ...(cats.length ? { category: { in: cats } } : {}),
    ...(f.userId ? { userId: f.userId } : {}),
    ...(f.departmentId ? { user: { departmentId: f.departmentId } } : {}),
    // from/to are IST calendar days: from the start of `from` up to the end of `to`.
    ...(f.from || f.to ? { spentAt: { ...(f.from ? { gte: istDayStart(f.from) } : {}), ...(f.to ? { lt: istDayStart(addDays(f.to, 1)) } : {}) } } : {}),
    ...(like ? { OR: [{ ref: like }, { description: like }, { user: { name: like } }, { user: { employeeCode: like } }] } : {}),
  };
  const rank: Record<string, number> = { submitted: 0, query: 1, verified: 2 };
  const gs = (await ctx.tx.generalExpense.findMany({
    where, include: { user: { select: { id: true, name: true, employeeCode: true, department: { select: { name: true } } } } }, orderBy: { createdAt: 'desc' },
  })).sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3)); // sort is stable: newest first within each status
  const pageSize = f.pageSize ?? 50, page = f.page ?? 1;
  const slice = gs.slice((page - 1) * pageSize, page * pageSize);
  const counts = await fileCounts(ctx, slice.map(r => r.id));
  return {
    items: slice.map(({ user: u, ...g }) => ({ ...generalDto(g, counts.get(g.id) ?? { fileCount: 0, pendingFiles: 0 }), member: { id: u.id, name: u.name, employeeCode: u.employeeCode, departmentName: u.department.name } })),
    total: gs.length, page, pageSize, summary: summarize(gs),
  };
}

async function forDecision(ctx: Ctx, id: string, version: number) {
  const g = await getGeneral(ctx, id, true);
  if (g.mgrStatus !== 'approved') throw conflict('not_approved', 'The manager has not approved this expense yet.');
  if (g.userId === ctx.actor.id) throw forbidden('This is your own claim. Another finance user must decide it.', 'own_claim');
  if (g.status === 'reimbursed') throw conflict('claim_locked', 'This expense is reimbursed and locked.');
  if (g.version !== version) throw conflict('stale_version', 'The member changed this expense while you were reviewing it. Review the new version.', { currentVersion: g.version, updatedAt: g.updatedAt });
  return g;
}

/** Approve in full, or at a lower amount with a reason. A verified expense is ready to be paid. */
export async function verifyGeneral(ctx: Ctx, id: string, version: number, approvedPaise?: number | null, reason?: string | null) {
  const g = await forDecision(ctx, id, version);
  const fs = await ctx.tx.generalExpenseFile.findMany({ where: { generalExpenseId: g.id, messageId: null, deletedAt: null } });
  if (fs.some(f => f.status !== 'uploaded')) throw conflict('receipt_pending', 'A receipt is still on the member’s phone. Query or reject instead, or wait for it.');
  if (!fs.length && g.paymentMode !== 'cash') throw conflict('receipt_missing', 'This expense has no receipt.');
  let approved: number | null = null;
  if (approvedPaise != null && approvedPaise !== g.amountPaise) {
    if (approvedPaise <= 0 || approvedPaise > g.amountPaise) throw badRequest('validation', 'The approved amount must be between ₹0.01 and the amount claimed.', [{ field: 'approvedPaise', message: 'Out of range.' }]);
    if (!reason?.trim()) throw badRequest('validation', 'Give a reason for the lower amount.', [{ field: 'reason', message: 'Required.' }]);
    approved = approvedPaise;
  }
  const u = await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { status: 'verified', approvedPaise: approved, approvalReason: approved ? reason!.trim() : null, verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
  if (approved) await ctx.tx.generalExpenseMessage.create({ data: { generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'note', body: `Approved at ${inr(approved)} of ${inr(g.amountPaise)}. ${reason!.trim()}`, createdAt: ctx.now } });
  await audit(ctx, { action: 'general.verify', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: { status: g.status, approvedPaise: g.approvedPaise }, after: { status: 'verified', approvedPaise: approved }, meta: { reason: reason ?? null } });
  await notify(ctx, [g.userId], approved
    ? { type: 'general.lowered', title: 'Expense verified at a lower amount', body: `${g.description}: ${inr(approved)} of ${inr(g.amountPaise)} approved. ${reason!.trim()}`, data: { generalExpenseId: g.id } }
    : { type: 'general.verified', title: 'Expense verified', body: `${g.description} · ${inr(g.amountPaise)} is approved and will be reimbursed.`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'verify');
  return u;
}

export async function queryGeneral(ctx: Ctx, id: string, version: number, remark: string) {
  if (!remark?.trim()) throw badRequest('validation', 'Write the question for the member.', [{ field: 'remark', message: 'Required.' }]);
  const g = await forDecision(ctx, id, version);
  const u = await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { status: 'query', financeRemark: remark.trim(), verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
  await ctx.tx.generalExpenseMessage.create({ data: { generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'query', body: remark.trim(), createdAt: ctx.now } });
  await audit(ctx, { action: 'general.query', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: { status: g.status }, after: { status: 'query' }, meta: { remark: remark.trim() } });
  await notify(ctx, [g.userId], { type: 'general.query', title: 'Finance has a question', body: `${g.description} · ${inr(g.amountPaise)}: ${remark.trim()}`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'query');
  return u;
}

export async function rejectGeneral(ctx: Ctx, id: string, version: number, remark: string) {
  if (!remark?.trim()) throw badRequest('validation', 'Give the reason for rejecting.', [{ field: 'remark', message: 'Required.' }]);
  const g = await forDecision(ctx, id, version);
  const u = await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { status: 'rejected', approvedPaise: null, financeRemark: remark.trim(), verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
  await ctx.tx.generalExpenseMessage.create({ data: { generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'reject', body: remark.trim(), createdAt: ctx.now } });
  await audit(ctx, { action: 'general.reject', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: { status: g.status }, after: { status: 'rejected' }, meta: { remark: remark.trim() } });
  await notify(ctx, [g.userId], { type: 'general.rejected', title: 'Expense rejected', body: `${g.description} · ${inr(g.amountPaise)}: ${remark.trim()}`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'reject');
  return u;
}

/** A note to the member without changing the decision. */
export async function financeNote(ctx: Ctx, id: string, body: string) {
  if (!body?.trim()) throw badRequest('validation', 'Write the message.', [{ field: 'body', message: 'Required.' }]);
  const g = await getGeneral(ctx, id);
  const m = await ctx.tx.generalExpenseMessage.create({ data: { generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'note', body: body.trim(), createdAt: ctx.now } });
  await ctx.tx.generalExpense.update({ where: { id: g.id }, data: { updatedAt: ctx.now } });
  await audit(ctx, { action: 'general.note', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, meta: { body: body.trim() } });
  await notify(ctx, [g.userId], { type: 'general.message', title: 'Message from finance', body: `${g.description}: ${body.trim()}`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'message');
  return m;
}

export interface GeneralPayment { amountPaise: number; paidOn: string; mode: 'bank_transfer' | 'upi' | 'cash' | 'payroll'; reference?: string | null; note?: string | null }

/** Pay a verified expense in full (the approved amount). The expense is then Reimbursed and locked. */
export async function payGeneral(ctx: Ctx, id: string, p: GeneralPayment) {
  const g = await getGeneral(ctx, id, true);
  if (g.mgrStatus !== 'approved') throw conflict('not_approved', 'The manager has not approved this expense yet.');
  if (g.userId === ctx.actor.id) throw forbidden('This is your own claim. Another finance user must record it.', 'own_claim');
  if (g.status === 'reimbursed') throw conflict('claim_locked', 'This expense is already reimbursed.');
  if (g.status !== 'verified') throw conflict('claim_not_verified', 'Verify the expense before recording a payment.');
  const due = g.approvedPaise ?? g.amountPaise;
  if (p.amountPaise !== due) throw badRequest('validation', `Pay the approved amount, ${inr(due)}.`, [{ field: 'amountPaise', message: `Must be ${inr(due)}.` }]);
  if (p.paidOn > istDate(ctx.now)) throw badRequest('validation', 'The payment date cannot be in the future.', [{ field: 'paidOn', message: 'In the future.' }]);
  const u = await ctx.tx.generalExpense.update({ where: { id: g.id }, data: {
    status: 'reimbursed', paidPaise: p.amountPaise, paidOn: dateOnly(p.paidOn), payMode: p.mode, payReference: p.reference?.trim() || null, payNote: p.note?.trim() || null,
    paidBy: ctx.actor.id, paidAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 },
  } });
  await audit(ctx, { action: 'general.pay', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, after: { amountPaise: p.amountPaise, paidOn: p.paidOn, mode: p.mode, reference: p.reference ?? null } });
  const modeLabel = { bank_transfer: 'company account transfer', upi: 'UPI', cash: 'cash', payroll: 'salary (payroll)' }[p.mode];
  await notify(ctx, [g.userId], { type: 'general.paid', title: 'Your expense is reimbursed', body: `${inr(p.amountPaise)} by ${modeLabel}${p.reference ? `, ref ${p.reference}` : ''} for ${g.description}.`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'pay');
  return u;
}
