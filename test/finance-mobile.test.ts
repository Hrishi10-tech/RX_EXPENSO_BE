import { beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import { api, approve, as, login } from './helpers.js';

let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => {
  S = await seed({ exports: false, quiet: true, tinyReceipts: true });
});
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe('finance in the mobile app', () => {
  it('lets a finance user work from the mobile app with the same finance API, and nobody else', async () => {
    const meera = as(await login('meera', 'mobile'));
    expect((await meera.get('/finance/dashboard')).status).toBe(200);
    expect((await meera.get('/finance/claims?status=open')).status).toBe(200);
    const trip = await meera.get(`/finance/trips/${S.T.mt}`);
    expect(trip.status).toBe(200);
    // Finance sees every member's expenses on the trip, private ones included.
    const owners = new Set(trip.body.expenses.map((e: { userId: string }) => e.userId));
    expect(owners.size).toBeGreaterThan(1);
    expect(trip.body.expenses.some((e: { budgetSource: string }) => e.budgetSource !== 'pool')).toBe(true);

    const arjun = as(await login('arjun', 'mobile'));
    expect((await arjun.get('/finance/dashboard')).status).toBe(403);
    expect((await arjun.get(`/finance/trips/${S.T.mt}`)).status).toBe(403);
  });

  it('shows finance alerts in a finance user’s mobile app, and not in an employee’s', async () => {
    const lakshmi = as(await login('lakshmi', 'mobile'));
    const r = await lakshmi.post('/general-expenses', {
      spentAt: ago(30), category: 'office_commute', description: 'Cab, office cab cancelled', amountPaise: 31000, paymentMode: 'upi',
      attachments: [{ name: 'r.jpg', mime: 'image/jpeg', size: 10 }],
    });
    expect(r.status).toBe(201);
    await approve('general', r.body.expense.id);
    const meera = as(await login('meera', 'mobile'));
    const n = await meera.get('/notifications');
    expect(n.body.items.some((x: { type: string; data: { generalExpenseId?: string } }) => x.type === 'general.submitted' && x.data.generalExpenseId === r.body.expense.id)).toBe(true);

    const mine = await lakshmi.get('/notifications');
    expect(mine.body.items.every((x: { channel: string }) => x.channel !== 'web')).toBe(true);

    // marking all read on the phone covers the finance alerts too
    expect((await meera.post('/notifications/read', { all: true })).status).toBe(204);
    expect((await meera.get('/notifications')).body.unread).toBe(0);
  });

  it('keeps the own-claim rule on the phone too', async () => {
    const vikram = as(await login('vikram', 'mobile'));
    const meera = as(await login('meera', 'mobile'));
    const c = await vikram.post('/general-expenses', {
      spentAt: ago(20), category: 'courier', description: 'Courier', amountPaise: 9000, paymentMode: 'cash',
      attachments: [{ name: 'c.jpg', mime: 'image/jpeg', size: 10 }],
    });
    await approve('general', c.body.expense.id);
    const v = await vikram.get(`/finance/general-expenses/${c.body.expense.id}`);
    expect((await vikram.post(`/finance/general-expenses/${c.body.expense.id}/reject`, { version: v.body.version, remark: 'x' })).body.error.code).toBe('own_claim');
    expect((await meera.post(`/finance/general-expenses/${c.body.expense.id}/reject`, { version: v.body.version, remark: 'Not needed' })).status).toBe(200);
  });

  it('counts general expenses waiting on the finance dashboard, so the main page shows them', async () => {
    const meera = as(await login('meera', 'web'));
    const before = (await meera.get('/finance/dashboard')).body.kpis;
    expect(typeof before.generalToCheck).toBe('number');
    const lakshmi = as(await login('lakshmi', 'mobile'));
    const r = await lakshmi.post('/general-expenses', {
      spentAt: ago(15), category: 'stationery', description: 'Printer paper', amountPaise: 5000, paymentMode: 'cash',
      attachments: [{ name: 'p.jpg', mime: 'image/jpeg', size: 10 }],
    });
    expect(r.status).toBe(201);
    await approve('general', r.body.expense.id);
    const after = (await meera.get('/finance/dashboard')).body.kpis;
    expect(after.generalToCheck).toBe(before.generalToCheck + 1);
    expect(after.generalToPay).toBe(before.generalToPay);
  });
});

describe('my claims', () => {
  it('lists my trip claims with what is claimed and paid, and nobody else’s', async () => {
    const arjun = as(await login('arjun', 'mobile'));
    const r = await arjun.get('/me/claims');
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBeGreaterThan(0);
    for (const i of r.body.items) {
      expect(typeof i.totalPaise).toBe('number');
      expect(typeof i.paidPaise).toBe('number');
      expect(i.expenseCount).toBeGreaterThan(0);
    }
    expect(r.body.summary.paidPaise).toBe(r.body.items.reduce((a: number, i: { paidPaise: number }) => a + i.paidPaise, 0));
    const tripIds = new Set(r.body.items.map((i: { tripId: string }) => i.tripId));
    expect(tripIds.size).toBe(r.body.items.length);
    expect((await api().get('/api/v1/me/claims')).status).toBe(401);
  });
});
