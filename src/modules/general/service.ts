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
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { schema } from '../../db/client.js';
import { audit } from '../../lib/audit.js';
import type { Ctx } from '../../lib/context.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { inr } from '../../lib/money.js';
import { notify, notifyFinance } from '../../lib/notify.js';
import { emitToFinance, emitToUserClient } from '../../lib/realtime.js';
import { storage } from '../../lib/storage.js';
import { istDate, minutes } from '../../lib/time.js';
import { firstName, userNames } from '../domain.js';
import { resubmitPatch, startApproval } from '../approvals/service.js';
import { extFor } from '../expenses/service.js';

const { generalExpenses: ge, generalExpenseFiles: files, generalExpenseMessages: msgs, users, departments } = schema;
type General = typeof ge.$inferSelect;
type FileRow = typeof files.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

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

const notDeleted = isNull(ge.deletedAt);
const uploadPath = (id: string) => `/api/v1/general-files/${id}/content`;
const uploadDto = (f: FileRow) => ({ attachmentId: f.id, clientId: f.clientId, status: f.status, uploadPath: uploadPath(f.id) });

/** Reference printed for finance: GEN-2026-00001. */
async function nextRef(ctx: Ctx) {
  const year = Number(istDate(ctx.now).slice(0, 4));
  const r = await ctx.tx.execute(sql`insert into general_ref_counters (year, last) values (${year}, 1)
    on conflict (year) do update set last = general_ref_counters.last + 1 returning last`);
  return `GEN-${year}-${String(Number((r.rows[0] as { last: number }).last)).padStart(5, '0')}`;
}

const changed = (ctx: Ctx, g: Pick<General, 'id' | 'userId'>, what: string) => ctx.after.push(() => {
  emitToUserClient(g.userId, 'mobile', 'general.changed', { id: g.id, what });
  emitToFinance('general.changed', { id: g.id, userId: g.userId, what });
});

async function getGeneral(ctx: Ctx, id: string, lock = false) {
  const q = ctx.tx.select().from(ge).where(and(eq(ge.id, id), notDeleted));
  const g = (lock ? await q.for('update') : await q)[0];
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
    const dup = (await ctx.tx.select().from(ge).where(and(eq(ge.userId, uid), eq(ge.clientId, input.clientId))))[0];
    if (dup) return { expense: dup, uploads: await uploadsFor(ctx, dup.id), idempotent: true };
  }
  validate(input, ctx.now, input.paymentMode !== 'cash');

  if (!input.confirmDuplicate) {
    const day = istDate(input.spentAt);
    const dups = await ctx.tx.select({ id: ge.id, ref: ge.ref, description: ge.description, spentAt: ge.spentAt, amountPaise: ge.amountPaise }).from(ge)
      .where(and(eq(ge.userId, uid), notDeleted, eq(ge.amountPaise, input.amountPaise), eq(ge.category, input.category),
        sql`(${ge.spentAt} at time zone 'Asia/Kolkata')::date = ${day}::date`));
    if (dups.length) throw conflict('possible_duplicate', 'This may already be claimed.', dups);
  }

  const mgrStart = ctx.actor.isAdmin ? 'approved' as const : 'awaiting' as const;
  const [g] = await ctx.tx.insert(ge).values({
    mgrStatus: mgrStart, mgrAt: mgrStart === 'approved' ? ctx.now : null,
    ref: await nextRef(ctx), clientId: input.clientId ?? null, userId: uid, spentAt: input.spentAt, category: input.category,
    description: input.description.trim(), amountPaise: input.amountPaise, paymentMode: input.paymentMode, remarks: input.remarks?.trim() || null,
    deviceTime: input.deviceTime ?? null, createdAt: ctx.now, updatedAt: ctx.now,
  }).returning();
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
    const prior = (await ctx.tx.select().from(files).where(and(eq(files.uploadedBy, ctx.actor.id!), eq(files.clientId, a.clientId))))[0];
    if (prior) return prior;
  }
  const [f] = await ctx.tx.insert(files).values({
    clientId: a.clientId ?? null, generalExpenseId, messageId: messageId ?? null, originalName: a.name, mime: a.mime, sizeBytes: a.size,
    capturedAt: a.capturedAt ?? null, status: 'pending', uploadedBy: ctx.actor.id!, createdAt: ctx.now,
  }).returning();
  return f;
}

async function uploadsFor(ctx: Ctx, id: string) {
  const rows = await ctx.tx.select().from(files).where(and(eq(files.generalExpenseId, id), isNull(files.deletedAt)));
  return rows.map(uploadDto);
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
  const [u] = await ctx.tx.update(ge).set({ ...next, ...(resubmit ? resubmitPatch() : {}), updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id)).returning();
  if (resubmit) await startApproval(ctx, { kind: 'general', id: u.id, ref: u.ref, amountPaise: u.amountPaise, description: u.description });
  await audit(ctx, { action: 'general.update', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: g, after: u });
  changed(ctx, u, 'update');
  return u;
}

/** Withdraw an own expense before finance decides; nothing is hard-deleted. */
export async function withdrawGeneral(ctx: Ctx, id: string) {
  const g = await ownForChange(ctx, id);
  await ctx.tx.update(ge).set({ deletedAt: ctx.now, updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id));
  await audit(ctx, { action: 'general.withdraw', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: g });
  changed(ctx, g, 'withdraw');
}

/** Add a receipt placeholder to an own expense; the bytes follow with uploadFile. */
export async function addFile(ctx: Ctx, id: string, meta: FileMeta) {
  const g = await ownForChange(ctx, id);
  const n = await ctx.tx.select({ c: sql<number>`count(*)` }).from(files).where(and(eq(files.generalExpenseId, g.id), isNull(files.messageId), isNull(files.deletedAt)));
  if (Number(n[0].c) >= MAX_GENERAL_FILES) throw conflict('too_many_files', `Up to ${MAX_GENERAL_FILES} files per expense.`);
  const f = await insertFile(ctx, g.id, meta);
  await ctx.tx.update(ge).set({ updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id));
  changed(ctx, g, 'file');
  return f;
}

export async function uploadFile(ctx: Ctx, fileId: string, body: Buffer, mime: string) {
  const f = (await ctx.tx.select().from(files).where(and(eq(files.id, fileId), isNull(files.deletedAt))).for('update'))[0];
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
  const [u] = await ctx.tx.update(files).set({ storageKey: key, mime: realMime, sizeBytes: body.length, width, height, sha256: crypto.createHash('sha256').update(body).digest('hex'), status: 'uploaded', uploadedAt: ctx.now })
    .where(eq(files.id, f.id)).returning();
  const g = (await ctx.tx.select().from(ge).where(eq(ge.id, f.generalExpenseId)))[0];
  await ctx.tx.update(ge).set({ updatedAt: ctx.now }).where(eq(ge.id, f.generalExpenseId));
  if (g) changed(ctx, g, 'file');
  return u;
}

export async function deleteFile(ctx: Ctx, fileId: string) {
  const f = (await ctx.tx.select().from(files).where(and(eq(files.id, fileId), isNull(files.deletedAt))))[0];
  if (!f) throw notFound('File');
  if (f.messageId) throw forbidden('Files sent with a reply stay with the conversation.');
  const g = await ownForChange(ctx, f.generalExpenseId);
  const n = await ctx.tx.select({ c: sql<number>`count(*)` }).from(files).where(and(eq(files.generalExpenseId, g.id), isNull(files.messageId), isNull(files.deletedAt)));
  if (g.paymentMode !== 'cash' && Number(n[0].c) <= 1) throw conflict('last_receipt', 'An expense needs at least one receipt. Add another before deleting this one.');
  await ctx.tx.update(files).set({ deletedAt: ctx.now }).where(eq(files.id, f.id));
  await ctx.tx.update(ge).set({ updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id));
  await audit(ctx, { action: 'general.file_delete', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, meta: { fileId: f.id } });
  changed(ctx, g, 'file');
}

/** Answer finance's question (with optional new files), or ask about a rejection or lower amount. */
export async function replyGeneral(ctx: Ctx, id: string, body: string, attachments: FileMeta[] = [], clientId?: string | null) {
  const g = await getGeneral(ctx, id);
  if (g.userId !== ctx.actor.id) throw forbidden('Only the person who submitted the expense can reply.', 'not_owner');
  if (clientId) {
    const prior = (await ctx.tx.select().from(msgs).where(and(eq(msgs.authorId, g.userId), eq(msgs.clientId, clientId))))[0];
    if (prior) {
      const ups = await ctx.tx.select().from(files).where(and(eq(files.messageId, prior.id), isNull(files.deletedAt)));
      return { message: prior, uploads: ups.map(uploadDto), idempotent: true };
    }
  }
  const lowered = g.status === 'verified' && g.approvedPaise != null && g.approvedPaise !== g.amountPaise;
  const kind = g.status === 'query' ? 'reply' as const : (g.status === 'rejected' || lowered) ? 'dispute' as const : null;
  if (!kind) throw conflict('no_open_query', 'There is no open question on this expense.');
  if (kind === 'dispute' && attachments.length) throw badRequest('validation', 'Attach files to an open query only.', [{ field: 'attachments', message: 'Not after a decision.' }]);
  if (!body.trim() && !attachments.length) throw badRequest('validation', 'Write a reply or attach a file.', [{ field: 'body', message: 'Required.' }]);
  const [m] = await ctx.tx.insert(msgs).values({ clientId: clientId ?? null, generalExpenseId: g.id, authorId: g.userId, side: 'member', kind, body: body.trim(), createdAt: ctx.now }).returning();
  const ups = [];
  for (const a of attachments) ups.push(await insertFile(ctx, g.id, a, m.id));
  await ctx.tx.update(ge).set({ updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id));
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
  const rows = await ctx.tx.select({ id: files.generalExpenseId, c: sql<number>`count(*)`, p: sql<number>`count(*) filter (where ${files.status} = 'pending')` })
    .from(files).where(and(inArray(files.generalExpenseId, ids), isNull(files.messageId), isNull(files.deletedAt))).groupBy(files.generalExpenseId);
  for (const r of rows) out.set(r.id, { fileCount: Number(r.c), pendingFiles: Number(r.p) });
  return out;
}

function summarize(rows: General[]) {
  const s = { count: rows.length, claimedPaise: 0, awaitingPaise: 0, toBePaidPaise: 0, reimbursedPaise: 0 };
  for (const g of rows) {
    s.claimedPaise += g.amountPaise;
    if (g.status === 'submitted' || g.status === 'query') s.awaitingPaise += g.amountPaise;
    if (g.status === 'verified') s.toBePaidPaise += g.approvedPaise ?? g.amountPaise;
    if (g.status === 'reimbursed') s.reimbursedPaise += g.paidPaise ?? 0;
  }
  return s;
}

/** The member's own general expenses, newest first, with totals. */
export async function myGenerals(ctx: Ctx, f: { status?: string } = {}) {
  const rows = await ctx.tx.select().from(ge).where(and(eq(ge.userId, ctx.actor.id!), notDeleted,
    f.status ? inArray(ge.status, f.status.split(',').filter((s): s is General['status'] => (GENERAL_STATUSES as readonly string[]).includes(s))) : sql`true`))
    .orderBy(desc(ge.spentAt), desc(ge.createdAt));
  const counts = await fileCounts(ctx, rows.map(r => r.id));
  return { items: rows.map(g => generalDto(g, counts.get(g.id) ?? { fileCount: 0, pendingFiles: 0 })), summary: summarize(rows) };
}

/** One expense with its receipts and conversation; members see only their own, finance sees all. */
export async function generalView(ctx: Ctx, id: string, asFinance = false) {
  const g = await getGeneral(ctx, id);
  if (!asFinance && g.userId !== ctx.actor.id) throw notFound('Expense');
  const fs = await ctx.tx.select().from(files).where(and(eq(files.generalExpenseId, g.id), isNull(files.deletedAt))).orderBy(asc(files.createdAt));
  const ms = await ctx.tx.select().from(msgs).where(eq(msgs.generalExpenseId, g.id)).orderBy(asc(msgs.createdAt));
  const names = await userNames(ctx.tx, [g.userId, ...ms.map(m => m.authorId), g.verifiedBy ?? '', g.paidBy ?? ''].filter(Boolean));
  const member = (await ctx.tx.select({ u: users, d: departments }).from(users).innerJoin(departments, eq(departments.id, users.departmentId)).where(eq(users.id, g.userId)))[0];
  const receipts = fs.filter(f => !f.messageId);
  return {
    ...generalDto(g, { fileCount: receipts.length, pendingFiles: receipts.filter(f => f.status === 'pending').length }),
    member: { id: g.userId, name: member?.u.name ?? '', employeeCode: member?.u.employeeCode ?? '', designation: member?.u.designation ?? null, departmentName: member?.d.name ?? '' },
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
  const like = f.q?.trim() ? `%${f.q.trim()}%` : null;
  const where = and(notDeleted, eq(ge.mgrStatus, 'approved'),
    statuses.length ? inArray(ge.status, statuses) : sql`true`,
    cats.length ? inArray(ge.category, cats) : sql`true`,
    f.userId ? eq(ge.userId, f.userId) : sql`true`,
    f.departmentId ? eq(users.departmentId, f.departmentId) : sql`true`,
    f.from ? gte(sql`(${ge.spentAt} at time zone 'Asia/Kolkata')::date`, sql`${f.from}::date`) : sql`true`,
    f.to ? lte(sql`(${ge.spentAt} at time zone 'Asia/Kolkata')::date`, sql`${f.to}::date`) : sql`true`,
    like ? or(ilike(ge.ref, like), ilike(ge.description, like), ilike(users.name, like), ilike(users.employeeCode, like)) : sql`true`);
  const rows = await ctx.tx.select({ g: ge, u: users, d: departments }).from(ge).innerJoin(users, eq(users.id, ge.userId)).innerJoin(departments, eq(departments.id, users.departmentId))
    .where(where).orderBy(sql`case ${ge.status} when 'submitted' then 0 when 'query' then 1 when 'verified' then 2 else 3 end`, desc(ge.createdAt));
  const pageSize = f.pageSize ?? 50, page = f.page ?? 1;
  const slice = rows.slice((page - 1) * pageSize, page * pageSize);
  const counts = await fileCounts(ctx, slice.map(r => r.g.id));
  return {
    items: slice.map(r => ({ ...generalDto(r.g, counts.get(r.g.id) ?? { fileCount: 0, pendingFiles: 0 }), member: { id: r.u.id, name: r.u.name, employeeCode: r.u.employeeCode, departmentName: r.d.name } })),
    total: rows.length, page, pageSize, summary: summarize(rows.map(r => r.g)),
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
  const fs = await ctx.tx.select().from(files).where(and(eq(files.generalExpenseId, g.id), isNull(files.messageId), isNull(files.deletedAt)));
  if (fs.some(f => f.status !== 'uploaded')) throw conflict('receipt_pending', 'A receipt is still on the member’s phone. Query or reject instead, or wait for it.');
  if (!fs.length && g.paymentMode !== 'cash') throw conflict('receipt_missing', 'This expense has no receipt.');
  let approved: number | null = null;
  if (approvedPaise != null && approvedPaise !== g.amountPaise) {
    if (approvedPaise <= 0 || approvedPaise > g.amountPaise) throw badRequest('validation', 'The approved amount must be between ₹0.01 and the amount claimed.', [{ field: 'approvedPaise', message: 'Out of range.' }]);
    if (!reason?.trim()) throw badRequest('validation', 'Give a reason for the lower amount.', [{ field: 'reason', message: 'Required.' }]);
    approved = approvedPaise;
  }
  const [u] = await ctx.tx.update(ge).set({ status: 'verified', approvedPaise: approved, approvalReason: approved ? reason!.trim() : null, verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: sql`${ge.version} + 1` })
    .where(eq(ge.id, g.id)).returning();
  if (approved) await ctx.tx.insert(msgs).values({ generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'note', body: `Approved at ${inr(approved)} of ${inr(g.amountPaise)}. ${reason!.trim()}`, createdAt: ctx.now });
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
  const [u] = await ctx.tx.update(ge).set({ status: 'query', financeRemark: remark.trim(), verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id)).returning();
  await ctx.tx.insert(msgs).values({ generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'query', body: remark.trim(), createdAt: ctx.now });
  await audit(ctx, { action: 'general.query', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: { status: g.status }, after: { status: 'query' }, meta: { remark: remark.trim() } });
  await notify(ctx, [g.userId], { type: 'general.query', title: 'Finance has a question', body: `${g.description} · ${inr(g.amountPaise)}: ${remark.trim()}`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'query');
  return u;
}

export async function rejectGeneral(ctx: Ctx, id: string, version: number, remark: string) {
  if (!remark?.trim()) throw badRequest('validation', 'Give the reason for rejecting.', [{ field: 'remark', message: 'Required.' }]);
  const g = await forDecision(ctx, id, version);
  const [u] = await ctx.tx.update(ge).set({ status: 'rejected', approvedPaise: null, financeRemark: remark.trim(), verifiedBy: ctx.actor.id, verifiedAt: ctx.now, updatedAt: ctx.now, version: sql`${ge.version} + 1` }).where(eq(ge.id, g.id)).returning();
  await ctx.tx.insert(msgs).values({ generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'reject', body: remark.trim(), createdAt: ctx.now });
  await audit(ctx, { action: 'general.reject', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, before: { status: g.status }, after: { status: 'rejected' }, meta: { remark: remark.trim() } });
  await notify(ctx, [g.userId], { type: 'general.rejected', title: 'Expense rejected', body: `${g.description} · ${inr(g.amountPaise)}: ${remark.trim()}`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'reject');
  return u;
}

/** A note to the member without changing the decision. */
export async function financeNote(ctx: Ctx, id: string, body: string) {
  if (!body?.trim()) throw badRequest('validation', 'Write the message.', [{ field: 'body', message: 'Required.' }]);
  const g = await getGeneral(ctx, id);
  const [m] = await ctx.tx.insert(msgs).values({ generalExpenseId: g.id, authorId: ctx.actor.id!, side: 'finance', kind: 'note', body: body.trim(), createdAt: ctx.now }).returning();
  await ctx.tx.update(ge).set({ updatedAt: ctx.now }).where(eq(ge.id, g.id));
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
  const [u] = await ctx.tx.update(ge).set({
    status: 'reimbursed', paidPaise: p.amountPaise, paidOn: p.paidOn, payMode: p.mode, payReference: p.reference?.trim() || null, payNote: p.note?.trim() || null,
    paidBy: ctx.actor.id, paidAt: ctx.now, updatedAt: ctx.now, version: sql`${ge.version} + 1`,
  }).where(eq(ge.id, g.id)).returning();
  await audit(ctx, { action: 'general.pay', entity: 'general_expense', entityId: g.id, memberUserId: g.userId, after: { amountPaise: p.amountPaise, paidOn: p.paidOn, mode: p.mode, reference: p.reference ?? null } });
  const modeLabel = { bank_transfer: 'company account transfer', upi: 'UPI', cash: 'cash', payroll: 'salary (payroll)' }[p.mode];
  await notify(ctx, [g.userId], { type: 'general.paid', title: 'Your expense is reimbursed', body: `${inr(p.amountPaise)} by ${modeLabel}${p.reference ? `, ref ${p.reference}` : ''} for ${g.description}.`, data: { generalExpenseId: g.id } });
  changed(ctx, g, 'pay');
  return u;
}
