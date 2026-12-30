import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import { approve, as, login } from './helpers.js';

let S: Awaited<ReturnType<typeof seed>>;
let jpeg: Buffer;
beforeAll(async () => {
  S = await seed({ exports: false, quiet: true, tinyReceipts: true });
  jpeg = await sharp({ create: { width: 120, height: 160, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
});
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const receipt = (clientId?: string) => ({ clientId, name: 'IMG_cab.jpg', mime: 'image/jpeg', size: 2048, capturedAt: minutesAgo(1) });
const cab = (over: Record<string, unknown> = {}) => ({
  spentAt: minutesAgo(90), category: 'office_commute', description: 'Own cab, office cab cancelled', amountPaise: 38000, paymentMode: 'upi', attachments: [receipt()], ...over,
});
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const path = (p: string) => p.replace('/api/v1', '');

describe('general expenses: any employee, no trip', () => {
  it('takes a cash general expense without a receipt, but not a UPI one', async () => {
    const lakshmi = as(await login('lakshmi'));
    expect((await lakshmi.post('/general-expenses', cab({ paymentMode: 'cash', attachments: [], description: 'Auto, cash only', amountPaise: 12300, spentAt: minutesAgo(400) }))).status).toBe(201);
    expect((await lakshmi.post('/general-expenses', cab({ paymentMode: 'upi', attachments: [], description: 'Cab, UPI', amountPaise: 12400, spentAt: minutesAgo(420) }))).status).toBe(400);
  });

  it('lets an employee who is on no trip submit one at once, and finance hears about it', async () => {
    const lakshmi = as(await login('lakshmi'));
    const r = await lakshmi.post('/general-expenses', cab({ clientId: 'gen-1', attachments: [receipt('gen-1-a')] }));
    expect(r.status).toBe(201);
    expect(r.body.expense.status).toBe('submitted');
    expect(r.body.expense.ref).toMatch(/^GEN-\d{4}-\d{5}$/);
    expect(r.body.uploads).toHaveLength(1);
    expect(r.body.uploads[0].uploadPath).toMatch(/^\/api\/v1\/general-files\/.+\/content$/);

    // an offline retry returns the same record
    const again = await lakshmi.post('/general-expenses', cab({ clientId: 'gen-1', attachments: [receipt('gen-1-a')] }));
    expect(again.status).toBe(200);
    expect(again.body.idempotent).toBe(true);
    expect(again.body.expense.id).toBe(r.body.expense.id);

    await approve('general', r.body.expense.id);
    const meera = as(await login('meera', 'web'));
    const n = await meera.get('/notifications');
    expect(n.body.items.some((x: { type: string; data: { generalExpenseId?: string } }) => x.type === 'general.submitted' && x.data.generalExpenseId === r.body.expense.id)).toBe(true);
  });

  it('requires a receipt and reports every problem at once', async () => {
    const lakshmi = as(await login('lakshmi'));
    const r = await lakshmi.post('/general-expenses', cab({ description: ' ', attachments: [], spentAt: new Date(Date.now() + 3600_000).toISOString() }));
    expect(r.status).toBe(400);
    const fields = r.body.error.details.map((d: { field: string }) => d.field).sort();
    expect(fields).toEqual(expect.arrayContaining(['attachments', 'description']));
  });

  it('refuses company-paid and trip categories', async () => {
    const lakshmi = as(await login('lakshmi'));
    expect((await lakshmi.post('/general-expenses', cab({ paymentMode: 'company' }))).status).toBe(400);
    expect((await lakshmi.post('/general-expenses', cab({ category: 'airfare' }))).status).toBe(400);
  });

  it('warns about a possible duplicate and saves when confirmed', async () => {
    const farhan = as(await login('farhan'));
    const body = cab({ spentAt: minutesAgo(200), amountPaise: 22000 });
    expect((await farhan.post('/general-expenses', body)).status).toBe(201);
    const dup = await farhan.post('/general-expenses', body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('possible_duplicate');
    expect((await farhan.post('/general-expenses', { ...body, confirmDuplicate: true })).status).toBe(201);
  });

  it('keeps each member’s expenses private, and receipts readable by the owner and finance only', async () => {
    const joseph = as(await login('joseph'));
    const r = await joseph.post('/general-expenses', cab({ description: 'Parking at hospital', category: 'parking_toll', amountPaise: 6000 }));
    const up = await joseph.raw('put', path(r.body.uploads[0].uploadPath)).set('Content-Type', 'image/jpeg').send(jpeg);
    expect(up.status).toBe(200);
    expect(up.body.status).toBe('uploaded');

    const deepa = as(await login('deepa'));
    expect((await deepa.get(`/general-expenses/${r.body.expense.id}`)).status).toBe(404);
    expect((await deepa.get(path(r.body.uploads[0].uploadPath))).status).toBe(404);
    expect((await deepa.get('/general-expenses/mine')).body.items.some((g: { id: string }) => g.id === r.body.expense.id)).toBe(false);

    expect((await joseph.get(path(r.body.uploads[0].uploadPath))).status).toBe(200);
    const meera = as(await login('meera', 'web'));
    expect((await meera.get(path(r.body.uploads[0].uploadPath))).status).toBe(200);
  });

  it('lets the member edit or withdraw until finance decides', async () => {
    const imran = as(await login('imran'));
    const r = await imran.post('/general-expenses', cab({ description: 'Lunch with team', category: 'working_meal', amountPaise: 45000 }));
    const id = r.body.expense.id;
    const e = await imran.patch(`/general-expenses/${id}`, { amountPaise: 40000 });
    expect(e.status).toBe(200);
    expect(e.body.amountPaise).toBe(40000);
    expect(e.body.version).toBe(2);

    const w = await imran.post('/general-expenses', cab({ description: 'Duplicate by mistake', amountPaise: 1234 }));
    expect((await imran.del(`/general-expenses/${w.body.expense.id}`)).status).toBe(204);
    expect((await imran.get('/general-expenses/mine')).body.items.some((g: { id: string }) => g.id === w.body.expense.id)).toBe(false);
  });
});

describe('general expenses: finance verifies and reimburses', () => {
  it('runs the whole flow: query, reply with a file, lower approval, payment, locked', async () => {
    const sneha = as(await login('sneha'));
    const c = await sneha.post('/general-expenses', cab({ description: 'Late-night cab home', category: 'local_travel', amountPaise: 52000 }));
    const id = c.body.expense.id;
    await approve('general', id);
    const meera = as(await login('meera', 'web'));

    // a receipt still on the phone blocks verification
    let v = (await meera.get(`/finance/general-expenses/${id}`)).body;
    const pending = await meera.post(`/finance/general-expenses/${id}/verify`, { version: v.version });
    expect(pending.status).toBe(409);
    expect(pending.body.error.code).toBe('receipt_pending');
    await sneha.raw('put', path(c.body.uploads[0].uploadPath)).set('Content-Type', 'image/jpeg').send(jpeg);

    // the queue lists it with the member and department
    const list = await meera.get('/finance/general-expenses?status=submitted');
    expect(list.status).toBe(200);
    const row = list.body.items.find((g: { id: string }) => g.id === id);
    expect(row.member.name).toBe('Sneha Pillai');
    expect(row.member.departmentName).toBe('Sales');
    expect(list.body.summary.awaitingPaise).toBeGreaterThanOrEqual(52000);

    // query → member replies with a new file
    v = (await meera.get(`/finance/general-expenses/${id}`)).body;
    const q = await meera.post(`/finance/general-expenses/${id}/query`, { version: v.version, remark: 'Please attach the ride map.' });
    expect(q.status).toBe(200);
    expect(q.body.status).toBe('query');
    const note = (await sneha.get('/notifications')).body.items.find((x: { type: string }) => x.type === 'general.query');
    expect(note.data.generalExpenseId).toBe(id);
    const rep = await sneha.post(`/general-expenses/${id}/replies`, { clientId: 'rep-1', body: 'Map attached', attachments: [receipt('rep-1-a')] });
    expect(rep.status).toBe(201);
    await sneha.raw('put', path(rep.body.uploads[0].uploadPath)).set('Content-Type', 'image/jpeg').send(jpeg);

    // a stale version is refused
    const stale = await meera.post(`/finance/general-expenses/${id}/verify`, { version: v.version });
    expect(stale.body.error.code).toBe('stale_version');

    // lower approval needs a reason
    v = (await meera.get(`/finance/general-expenses/${id}`)).body;
    expect((await meera.post(`/finance/general-expenses/${id}/verify`, { version: v.version, approvedPaise: 45000 })).status).toBe(400);
    const ok = await meera.post(`/finance/general-expenses/${id}/verify`, { version: v.version, approvedPaise: 45000, reason: 'Night cab limit ₹450' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('verified');
    expect(ok.body.payablePaise).toBe(45000);
    expect(ok.body.messages.map((m: { kind: string }) => m.kind)).toEqual(['query', 'reply', 'note']);

    // the member can no longer edit, but can ask about the lower amount
    expect((await sneha.patch(`/general-expenses/${id}`, { amountPaise: 1 })).body.error.code).toBe('decided');
    expect((await sneha.post(`/general-expenses/${id}/replies`, { body: 'The surge was at 1 am' })).status).toBe(201);

    // payment must be the approved amount; then reimbursed and locked
    expect((await meera.post(`/finance/general-expenses/${id}/payment`, { amountPaise: 52000, paidOn: today(), mode: 'upi' })).status).toBe(400);
    const pay = await meera.post(`/finance/general-expenses/${id}/payment`, { amountPaise: 45000, paidOn: today(), mode: 'upi', reference: 'UPI-889' });
    expect(pay.status).toBe(200);
    expect(pay.body.status).toBe('reimbursed');
    expect(pay.body.payment.reference).toBe('UPI-889');
    expect((await meera.post(`/finance/general-expenses/${id}/payment`, { amountPaise: 45000, paidOn: today(), mode: 'upi' })).body.error.code).toBe('claim_locked');

    const mine = await sneha.get('/general-expenses/mine');
    const g = mine.body.items.find((x: { id: string }) => x.id === id);
    expect(g.status).toBe('reimbursed');
    expect(mine.body.summary.reimbursedPaise).toBe(45000);
    expect((await sneha.get('/notifications')).body.items.some((x: { type: string }) => x.type === 'general.paid')).toBe(true);
  });

  it('rejects with a reason and cannot pay a rejected expense', async () => {
    const suresh = as(await login('suresh'));
    const c = await suresh.post('/general-expenses', cab({ description: 'Personal shopping', category: 'other', amountPaise: 99000 }));
    await suresh.raw('put', path(c.body.uploads[0].uploadPath)).set('Content-Type', 'image/jpeg').send(jpeg);
    await approve('general', c.body.expense.id);
    const vikram = as(await login('vikram', 'web'));
    const v = (await vikram.get(`/finance/general-expenses/${c.body.expense.id}`)).body;
    expect((await vikram.post(`/finance/general-expenses/${c.body.expense.id}/reject`, { version: v.version, remark: '' })).status).toBe(400);
    const r = await vikram.post(`/finance/general-expenses/${c.body.expense.id}/reject`, { version: v.version, remark: 'Not a work expense.' });
    expect(r.body.status).toBe('rejected');
    expect(r.body.payablePaise).toBe(0);
    expect((await vikram.post(`/finance/general-expenses/${c.body.expense.id}/payment`, { amountPaise: 99000, paidOn: today(), mode: 'cash' })).body.error.code).toBe('claim_not_verified');
  });

  it('stops finance deciding their own expense, and members using finance endpoints', async () => {
    const meeraM = as(await login('meera'));
    const c = await meeraM.post('/general-expenses', cab({ description: 'Courier to auditor', category: 'courier', amountPaise: 15000 }));
    expect(c.status).toBe(201);
    await meeraM.raw('put', path(c.body.uploads[0].uploadPath)).set('Content-Type', 'image/jpeg').send(jpeg);
    await approve('general', c.body.expense.id);
    const meera = as(await login('meera', 'web'));
    const v = (await meera.get(`/finance/general-expenses/${c.body.expense.id}`)).body;
    const own = await meera.post(`/finance/general-expenses/${c.body.expense.id}/verify`, { version: v.version });
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('own_claim');
    const vikram = as(await login('vikram', 'web'));
    expect((await vikram.post(`/finance/general-expenses/${c.body.expense.id}/verify`, { version: v.version })).status).toBe(200);

    const arjun = as(await login('arjun'));
    expect((await arjun.get('/finance/general-expenses')).status).toBe(403);
  });

  it('leaves trips untouched: a general expense never appears on a trip', async () => {
    const arjun = as(await login('arjun'));
    const before = (await arjun.get(`/trips/${S.T.mt}`)).body.expenses.length;
    expect((await arjun.post('/general-expenses', cab({ description: 'Stationery for office', category: 'stationery', amountPaise: 8000 }))).status).toBe(201);
    expect((await arjun.get(`/trips/${S.T.mt}`)).body.expenses.length).toBe(before);
  });
});
