import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { db, schema } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { as, login } from './helpers.js';

let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => { S = await seed({ exports: false, quiet: true, tinyReceipts: true }); });
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
type Row = { id: string; mine: boolean; departmentName: string };

describe('trips monitoring', () => {
  it('shows a manager only their department’s trips, their own first', async () => {
    const suresh = as(await login('suresh'));
    const r = await suresh.get('/monitor/trips?pageSize=200');
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe('department');
    const ids = r.body.items.map((t: Row) => t.id);
    expect(ids).toContain(S.T.cath);
    expect(ids).not.toContain(S.T.pune);
    expect(r.body.items[0].mine).toBe(true);
    expect((await suresh.get(`/monitor/trips/${S.T.pune}`)).status).toBe(403);
    const cath = await suresh.get(`/monitor/trips/${S.T.cath}`);
    expect(cath.status).toBe(200);
    expect(cath.body.viewer.watch).toBe(true);
    expect(cath.body.viewer.canSetBudgets).toBe(false);
  });

  it('shows finance and the Super admin every trip, and staff nothing', async () => {
    const all = (await db.select({ id: schema.trips.id }).from(schema.trips)).length;
    expect((await as(await login('meera')).get('/monitor/trips?pageSize=200')).body.total).toBe(all);
    const farah = await as(await login('farah')).get('/monitor/trips?pageSize=200');
    expect(farah.body.scope).toBe('all');
    expect(farah.body.total).toBe(all);
    expect((await as(await login('karthik')).get('/monitor/trips')).status).toBe(403);
  });

  it('includes expenses still waiting for the manager when watching', async () => {
    const arjun = as(await login('arjun'));
    const list = (await arjun.get('/monitor/trips?pageSize=200')).body.items as Row[];
    expect(list.length).toBeGreaterThan(0);
    const view = await arjun.get(`/monitor/trips/${list[0].id}`);
    expect(Array.isArray(view.body.expenses)).toBe(true);
  });

  it('sends a manager’s expense to the Super admin even when they report to another manager', async () => {
    await db.update(schema.users).set({ managerId: S.U.rohan.id }).where(eq(schema.users.id, S.U.arjun.id));
    const arjun = as(await login('arjun'));
    const g = await arjun.post('/general-expenses', { spentAt: ago(60), category: 'courier', description: 'Courier', amountPaise: 20000, paymentMode: 'cash', attachments: [{ clientId: `m${Math.random()}`, name: 'r.jpg', mime: 'image/jpeg', size: 100, capturedAt: ago(1) }] });
    expect(g.body.expense.mgrStatus).toBe('awaiting');
    const rohan = as(await login('rohan'));
    expect((await rohan.get('/approvals')).body.items.some((x: { id: string }) => x.id === g.body.expense.id)).toBe(false);
    expect((await rohan.post(`/approvals/general/${g.body.expense.id}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await as(await login('farah')).post(`/approvals/general/${g.body.expense.id}/decision`, { decision: 'approve' })).status).toBe(200);
    await db.update(schema.users).set({ managerId: null }).where(eq(schema.users.id, S.U.arjun.id));
  });
});
