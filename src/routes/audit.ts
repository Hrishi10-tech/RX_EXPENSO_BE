/**
 * Audit log (W11, NFR-11, FR-ADM-04). Finance reads every entry; an administrator without the Finance role reads the
 * administration entries only (users, roles and departments), so no expense data reaches them.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { db, Prisma } from '../db/client.js';
import { me } from '../lib/auth.js';
import { parse, zDate, zId } from '../lib/http.js';
import { inr } from '../lib/money.js';

type AuditRow = NonNullable<Awaited<ReturnType<typeof db.auditLog.findFirst>>>;

const zQuery = z.object({
  tripId: zId.optional(), actorId: zId.optional(), memberId: zId.optional(), action: z.string().max(60).optional(), entity: z.string().max(30).optional(),
  client: z.enum(['web', 'mobile', 'system']).optional(), q: z.string().max(100).optional(), from: zDate.optional(), to: zDate.optional(),
  page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(500).default(100), format: z.enum(['json', 'csv']).default('json'),
});

export function auditHandler(scope: 'finance' | 'admin') {
  return async (req: Request, res: Response) => {
    const q = parse(zQuery, req.query);
    const u = me(req);
    const adminOnly = scope === 'admin' && !u.isFinance;
    const where: Prisma.AuditLogWhereInput[] = [
      q.tripId ? { tripId: q.tripId } : {}, q.actorId ? { actorId: q.actorId } : {},
      q.memberId ? { memberUserId: q.memberId } : {}, q.action ? { action: { startsWith: q.action, mode: 'insensitive' } } : {},
      q.entity ? { entity: q.entity } : {}, q.client ? { meta: { path: ['client'], equals: q.client } } : {},
      q.from ? { at: { gte: new Date(`${q.from}T00:00:00+05:30`) } } : {}, q.to ? { at: { lte: new Date(`${q.to}T23:59:59.999+05:30`) } } : {},
      adminOnly ? { entity: { in: ['user', 'department'] } } : {},
    ];
    if (q.q?.trim()) {
      const like = { contains: q.q.trim(), mode: 'insensitive' as const };
      where.push({ OR: [{ actorLabel: like }, { action: like }, { trip: { OR: [{ name: like }, { ref: like }] } }, { memberUser: { name: like } }] });
    }
    const cond: Prisma.AuditLogWhereInput = { AND: where };
    const limit = q.format === 'csv' ? 50000 : q.pageSize;
    const rows = await db.auditLog.findMany({
      where: cond, include: { trip: { select: { ref: true, name: true } } },
      orderBy: [{ at: 'desc' }, { id: 'desc' }], take: limit, skip: q.format === 'csv' ? 0 : (q.page - 1) * limit,
    });
    const total = q.format === 'csv' ? rows.length : await db.auditLog.count({ where: cond });
    const labels = await itemLabels(rows, new Map(rows.map(r => [r.id, r.trip?.name ?? ''])));
    const nameOf = labels.people;
    const items = rows.map(({ trip, ...a }) => ({
      id: a.id, at: a.at, actor: a.actorLabel, actorId: a.actorId, action: a.action, entity: a.entity, entityId: a.entityId,
      client: (a.meta as Record<string, unknown>)?.client ?? null, item: labels.item(a),
      tripId: a.tripId, tripRef: trip?.ref ?? null, tripName: trip?.name ?? null, memberUserId: a.memberUserId, member: a.memberUserId ? nameOf.get(a.memberUserId) ?? '' : '',
      before: a.before, after: a.after, meta: a.meta,
    }));
    if (q.format === 'csv') {
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = ['time,actor,source,action,item,entity,trip,member,before,after,meta', ...items.map(i => [i.at.toISOString(), i.actor, i.client ?? '', i.action, i.item, i.entity, i.tripRef ?? '', i.member, JSON.stringify(i.before ?? ''), JSON.stringify(i.after ?? ''), JSON.stringify(i.meta ?? '')].map(esc).join(','))];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="expenso-audit.csv"');
      res.send(lines.join('\n'));
      return;
    }
    res.json({ items, page: q.page, pageSize: q.pageSize, total, scope: adminOnly ? 'administration' : 'all' });
  };
}

/** A short label for what each entry is about: the expense, the budget, the person or the department. */
async function itemLabels(rows: AuditRow[], tripNames = new Map<number, string>()) {
  const expIds = [...new Set(rows.filter(r => r.entity === 'expense' && r.entityId).map(r => r.entityId!))];
  const userIds = [...new Set(rows.flatMap(r => [r.memberUserId, r.entity === 'user' ? r.entityId : null]).filter((x): x is string => !!x))];
  const deptIds = [...new Set(rows.filter(r => r.entity === 'department' && r.entityId).map(r => r.entityId!))];
  const geIds = [...new Set(rows.filter(r => r.entity === 'general_expense' && r.entityId).map(r => r.entityId!))];
  const gens = geIds.length ? (await db.generalExpense.findMany({ where: { id: { in: geIds } }, select: { id: true, description: true, amountPaise: true } })).map(g => ({ id: g.id, d: g.description, a: g.amountPaise })) : [];
  const exps = expIds.length ? (await db.expense.findMany({ where: { id: { in: expIds } }, select: { id: true, description: true, amountPaise: true } })).map(e => ({ id: e.id, d: e.description, a: e.amountPaise })) : [];
  const people = userIds.length ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const depts = deptIds.length ? await db.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } }) : [];
  const peopleMap = new Map(people.map(p => [p.id, p.name]));
  const str = (o: unknown, k: string) => (o && typeof o === 'object' && k in o ? String((o as Record<string, unknown>)[k] ?? '') : '');
  const item = (r: AuditRow): string => {
    const trip = tripNames.get(r.id) || '';
    const on = (what: string) => (trip ? `${what} · ${trip}` : what);
    const fmts = (o: unknown) => { const f = (o as { formats?: unknown })?.formats; return Array.isArray(f) ? f.join(', ').toUpperCase() : ''; };
    switch (r.entity) {
      case 'expense': { const e = exps.find(x => x.id === r.entityId); return e ? `${e.d} · ${inr(e.a)}` : str(r.after, 'description') || str(r.before, 'description') || 'Expense'; }
      case 'general_expense': { const g = gens.find(x => x.id === r.entityId); return g ? `${g.d} · ${inr(g.a)}` : str(r.after, 'description') || 'General expense'; }
      case 'budget': return r.memberUserId ? 'Individual budget' : 'Trip pool';
      case 'user': return (r.entityId && peopleMap.get(r.entityId)) || str(r.after, 'name') || 'User';
      case 'department': return depts.find(d => d.id === r.entityId)?.name ?? (str(r.after, 'name') || 'Department');
      case 'location': return str(r.after, 'city') || str(r.before, 'city') || 'Location';
      case 'attachment': return str(r.meta, 'name') || str(r.before, 'name') || 'File';
      case 'member': return on('Trip membership');
      case 'payment': { const a = Number(str(r.after, 'amountPaise')); return a ? `Payment · ${inr(a)}` : 'Payment'; }
      case 'claim': return on('Claim');
      case 'export': return fmts(r.meta) ? `Export · ${fmts(r.meta)}` : 'Export';
      case 'trip': return trip || str(r.after, 'name') || 'Trip';
      default: return r.entity;
    }
  };
  return { item, people: peopleMap };
}
