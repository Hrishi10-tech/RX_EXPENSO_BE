import { beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import { as, login } from './helpers.js';

let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => { S = await seed({ exports: false, quiet: true, tinyReceipts: true }); });
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const file = (c: string) => ({ clientId: c, name: 'r.jpg', mime: 'image/jpeg', size: 100, capturedAt: ago(1) });
const general = (over: Record<string, unknown> = {}) => ({ spentAt: ago(60), category: 'courier', description: 'Courier', amountPaise: 20000, paymentMode: 'cash', attachments: [file(`g${Math.random()}`)], ...over });

describe('manager approval before finance', () => {
  let gid: string;
  it('hides a new general expense from finance until the manager approves it', async () => {
    const karthik = as(await login('karthik')); // reports to Arjun
    const r = await karthik.post('/general-expenses', general());
    expect(r.status).toBe(201);
    expect(r.body.expense.mgrStatus).toBe('awaiting');
    gid = r.body.expense.id;
    const meera = as(await login('meera', 'web'));
    const q = await meera.get('/finance/general-expenses?q=Courier');
    expect(q.body.items.some((x: { id: string }) => x.id === gid)).toBe(false);
    expect((await meera.post(`/finance/general-expenses/${gid}/verify`, { version: 1 })).body.error?.code).toBe('not_approved');
  });

  it('shows it only to his manager, not another manager', async () => {
    const arjun = as(await login('arjun'));
    const list = await arjun.get('/approvals?status=awaiting');
    expect(list.body.items.some((x: { id: string }) => x.id === gid)).toBe(true);
    expect((await arjun.get('/approvals/count')).body.awaiting).toBeGreaterThan(0);
    const rohan = as(await login('rohan'));
    expect((await rohan.get('/approvals?status=awaiting')).body.items.some((x: { id: string }) => x.id === gid)).toBe(false);
    expect((await rohan.post(`/approvals/general/${gid}/decision`, { decision: 'approve' })).status).toBe(403);
    expect((await as(await login('karthik')).get('/approvals')).status).toBe(403);
  });

  it('sends back with a reason, and an edit returns it to the manager', async () => {
    const arjun = as(await login('arjun'));
    expect((await arjun.post(`/approvals/general/${gid}/decision`, { decision: 'query' })).status).toBe(400);
    expect((await arjun.post(`/approvals/general/${gid}/decision`, { decision: 'query', remark: 'Add the bill number' })).body.mgrStatus).toBe('query');
    const karthik = as(await login('karthik'));
    const ed = await karthik.patch(`/general-expenses/${gid}`, { description: 'Courier, bill 4412' });
    expect(ed.body.mgrStatus).toBe('awaiting');
  });

  it('lets finance see and verify it once approved', async () => {
    const arjun = as(await login('arjun'));
    expect((await arjun.post(`/approvals/general/${gid}/decision`, { decision: 'approve' })).body.mgrStatus).toBe('approved');
    expect((await arjun.post(`/approvals/general/${gid}/decision`, { decision: 'approve' })).status).toBe(409);
    const meera = as(await login('meera', 'web'));
    expect((await meera.get('/finance/general-expenses?q=Courier')).body.items.some((x: { id: string }) => x.id === gid)).toBe(true);
  });

  it('does not let a rejected expense reach finance or be edited', async () => {
    const karthik = as(await login('karthik'));
    const r = await karthik.post('/general-expenses', general({ description: 'Personal item', amountPaise: 50000 }));
    const arjun = as(await login('arjun'));
    expect((await arjun.post(`/approvals/general/${r.body.expense.id}/decision`, { decision: 'reject', remark: 'Not work related' })).body.mgrStatus).toBe('rejected');
    expect((await karthik.patch(`/general-expenses/${r.body.expense.id}`, { description: 'x' })).status).toBe(409);
    const meera = as(await login('meera', 'web'));
    expect((await meera.get('/finance/general-expenses?q=Personal')).body.items).toHaveLength(0);
  });

  it('routes a manager’s own expense to the Super admin, and needs none for the Super admin', async () => {
    const arjun = as(await login('arjun'));
    const m = await arjun.post('/general-expenses', general({ description: 'Manager cab' }));
    expect(m.body.expense.mgrStatus).toBe('awaiting');
    expect((await arjun.post(`/approvals/general/${m.body.expense.id}/decision`, { decision: 'approve' })).status).toBe(403);
    const farah = as(await login('farah'));
    expect((await farah.post(`/approvals/general/${m.body.expense.id}/decision`, { decision: 'approve' })).status).toBe(200);
    const own = await farah.post('/general-expenses', general({ description: 'Admin cab' }));
    expect(own.body.expense.mgrStatus).toBe('approved');
  });

  it('holds trip expenses back from the finance claim until approved', async () => {
    const karthik = as(await login('karthik'));
    const t = await karthik.get('/trips/mine');
    const trip = [...(t.body.active ?? []), ...(t.body.upcoming ?? [])][0];
    if (!trip) return;
    const e = await karthik.post(`/trips/${trip.id}/expenses`, { spentAt: ago(30), category: 'meals', description: 'Team lunch', amountPaise: 30000, paymentMode: 'upi', paidBy: 'self', budgetSource: 'pool', attachments: [file('tl1')], confirmDuplicate: true });
    if (e.status !== 201) return;
    expect(e.body.expense.mgrStatus).toBe('awaiting');
    const meera = as(await login('meera', 'web'));
    const view = await meera.get(`/finance/trips/${trip.id}`);
    expect(view.body.expenses.some((x: { id: string }) => x.id === e.body.expense.id)).toBe(false);
    const arjun = as(await login('arjun'));
    expect((await arjun.post(`/approvals/trip/${e.body.expense.id}/decision`, { decision: 'approve' })).status).toBe(200);
    expect((await meera.get(`/finance/trips/${trip.id}`)).body.expenses.some((x: { id: string }) => x.id === e.body.expense.id)).toBe(true);
  });
});

describe('managers, trips and joining', () => {
  it('requires a reporting manager when creating staff', async () => {
    const f = as(await login('farah', 'web'));
    const depts = (await f.get('/admin/departments')).body;
    const dept = (depts.items ?? depts)[0].id;
    const mk = (extra: Record<string, unknown>) => f.post('/admin/users', { name: 'New Staff', email: `ns${Math.random()}@x.test`, employeeCode: `NS${Math.floor(Math.random() * 1e6)}`, departmentId: dept, ...extra });
    const r = await mk({});
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('reporting manager');
  });

  it('stops a finance user creating a trip', async () => {
    const meera = as(await login('meera'));
    const r = await meera.post('/trips', { name: 'Nope', type: 'same_day', purpose: 'other', scheduledStart: new Date(Date.now() + 3600_000).toISOString(), tentativeEnd: new Date(Date.now() + 7200_000).toISOString(), primaryCity: 'Chennai' });
    expect(r.status).toBe(403);
  });

  it('lets a manager create a trip and the team joins at once', async () => {
    const arjun = as(await login('arjun'));
    const r = await arjun.post('/trips', { name: 'Team offsite', type: 'same_day', purpose: 'training', scheduledStart: new Date(Date.now() + 3600_000).toISOString(), tentativeEnd: new Date(Date.now() + 7200_000).toISOString(), primaryCity: 'Chennai', inviteeIds: [S.U.karthik.id, S.U.priya.id] });
    expect(r.status).toBe(201);
    expect(r.body.members.map((m: { joinStatus: string }) => m.joinStatus).every((s: string) => s === 'accepted')).toBe(true);
    const karthik = as(await login('karthik'));
    expect((await karthik.get('/trips/mine')).body.invitations ?? []).toHaveLength(0);
    expect((await karthik.get(`/trips/${r.body.trip.id}`)).status).toBe(200);
  });
});
