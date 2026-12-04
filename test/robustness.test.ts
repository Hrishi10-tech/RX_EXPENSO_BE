import { beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import { api, as, login } from './helpers.js';

let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => { S = await seed({ exports: false, quiet: true, tinyReceipts: true }); });
const bad: string[] = [];
const note = (m: string, r: { status: number; body: unknown }) => { if (r.status >= 500) bad.push(`${m} -> ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`); };

describe('probe', () => {
  it('no 5xx on any GET for any role, with good and bad ids', async () => {
    const who = ['meera', 'vikram', 'farah', 'arjun', 'divya', 'lakshmi'];
    for (const w of who) {
      const s = as(await login(w, ['arjun','divya','lakshmi'].includes(w) ? 'mobile' : 'web'));
      const paths = ['/me', '/me/colleagues', '/trips', '/trips/mine', `/trips/${S.T.mt}`, `/trips/${S.T.mt}/timeline`, `/trips/${S.T.mt}/claim`, `/trips/${S.T.mt}/budgets/log`, `/trips/${S.T.mt}/candidates`,
        '/notifications', '/people', '/admin/users', '/admin/departments', '/admin/audit', '/general-expenses/mine', '/finance/dashboard', '/finance/claims', '/finance/claims?status=bogus', '/finance/exports', '/finance/general-expenses', '/finance/general-expenses?status=zzz', '/finance/trips', `/finance/trips/${S.T.mt}`, '/finance/audit', '/finance/audit?limit=-5', '/trips/not-a-uuid', '/expenses/not-a-uuid', '/general-expenses/not-a-uuid', '/finance/trips/not-a-uuid', '/admin/users/not-a-uuid', '/trips/00000000-0000-0000-0000-000000000000', '/admin/users?q=%27%20OR%201%3D1--', '/finance/claims?limit=999999', '/finance/claims?page=-1', '/trips?limit=abc'];
      for (const p of paths) { const r = await s.get(p); note(`${w} GET ${p}`, r); }
    }
    expect(bad).toEqual([]);
  });

  it('bad bodies never crash', async () => {
    const m = as(await login('meera', 'web')), a = as(await login('arjun', 'mobile')), f = as(await login('farah', 'web'));
    const junk = [{}, { amountPaise: -5 }, { amountPaise: 1e15, spentAt: 'x' }, { description: 'x'.repeat(100000) }, { amountPaise: 'abc', category: 5 }, null as unknown as object];
    for (const j of junk) {
      for (const [who, c] of [['arjun', a], ['meera', m], ['farah', f]] as const) {
        for (const p of ['/general-expenses', '/trips', `/trips/${S.T.mt}/expenses`, '/admin/users', '/admin/departments', '/expenses/verify-bulk', `/trips/${S.T.mt}/invites`, '/me/password', '/auth/login', '/notifications/read']) {
          note(`${who} POST ${p} ${JSON.stringify(j)?.slice(0, 40)}`, await c.post(p, j));
        }
        for (const p of ['/me/settings', `/trips/${S.T.mt}`, '/admin/users/00000000-0000-0000-0000-000000000000', '/admin/departments/00000000-0000-0000-0000-000000000000']) note(`${who} PATCH ${p}`, await c.patch(p, j));
        note(`${who} PUT budgets`, await c.put(`/trips/${S.T.mt}/budgets/pool`, j));
      }
    }
    note('malformed json', await api().post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{bad'));
    expect(bad).toEqual([]);
  });

  it('permissions: employee cannot reach console or admin, admin-only cannot read expenses, finance cannot create', async () => {
    const a = as(await login('lakshmi', 'mobile')), f = as(await login('farah', 'web')), m = as(await login('meera', 'web'));
    const probs: string[] = [];
    const want = async (c: ReturnType<typeof as>, method: 'get' | 'post' | 'patch', p: string, codes: number[], body?: object) => {
      const r = method === 'get' ? await c.get(p) : method === 'post' ? await c.post(p, body) : await c.patch(p, body);
      if (!codes.includes(r.status)) probs.push(`${method} ${p} -> ${r.status} wanted ${codes}`);
    };
    for (const p of ['/finance/dashboard', '/finance/claims', '/finance/general-expenses', '/finance/audit', '/finance/exports', '/admin/users', '/admin/audit']) await want(a, 'get', p, [403]);
    await want(a, 'post', '/admin/users', [403], { name: 'X', email: 'x@y.test' });
    await want(a, 'post', '/admin/departments', [403], { name: 'ZZ' });
    for (const p of ['/finance/dashboard', '/finance/claims', '/finance/general-expenses', `/finance/trips/${S.T.mt}`]) await want(f, 'get', p, [403]);
    await want(m, 'post', '/admin/departments', [403], { name: 'ZZ' });
    await want(m, 'get', '/admin/users', [403]);
    expect(probs).toEqual([]);
  });
});
