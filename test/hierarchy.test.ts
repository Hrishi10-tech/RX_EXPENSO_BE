import { beforeAll, describe, expect, it } from 'vitest';
import { seed } from '../src/db/seed.js';
import { as, login } from './helpers.js';

beforeAll(async () => { await seed({ exports: false, quiet: true, tinyReceipts: true }); });
type Row = { id: string; name: string; tier: string; managerId: string | null; managerName: string | null; departmentName: string; isAdmin: boolean };
const list = async (c: ReturnType<typeof as>) => (await c.get('/admin/users')).body as Row[];

describe('levels: Super admin, managers per department, staff under managers', () => {
  it('shows an admin everyone, a manager only their own team, and staff nothing', async () => {
    const farah = as(await login('farah', 'web'));
    expect((await list(farah)).length).toBeGreaterThan(15);
    const arjun = as(await login('arjun', 'mobile'));
    expect((await list(arjun)).map(u => u.name).sort()).toEqual(['Karthik Iyer', 'Priya Nair']);
    const lakshmi = as(await login('lakshmi', 'mobile'));
    expect((await lakshmi.get('/admin/users')).status).toBe(403);
    expect((await arjun.get('/admin/departments')).body.map((d: { name: string }) => d.name)).toEqual(['Sales']);
    expect((await arjun.get('/me')).body.tier).toBe('manager');
  });

  it('keeps a manager read-only, with no departments, audit log or Finance', async () => {
    const arjun = as(await login('arjun', 'mobile'));
    const team = (await list(arjun))[0];
    expect((await arjun.patch(`/admin/users/${team.id}`, { designation: 'x' })).status).toBe(403);
    expect((await arjun.post('/admin/users', { name: 'Z', email: 'z@xelements.test', employeeCode: 'XZ1', departmentId: team.id })).status).toBe(403);
    expect((await arjun.post('/admin/departments', { name: 'Legal Ops' })).status).toBe(403);
    expect((await arjun.get('/admin/audit')).status).toBe(403);
    expect((await arjun.get('/finance/dashboard')).status).toBe(403);
  });

  it('lets a Super admin make another Super admin, managers and staff, and refuses a separate Admin level', async () => {
    const farah = as(await login('farah', 'web'));
    const sales = (await farah.get('/admin/departments')).body.find((d: { name: string }) => d.name === 'Sales').id;
    const mk = (n: number, extra: object) => farah.post('/admin/users', { name: `New ${n}`, email: `new${n}@xelements.test`, employeeCode: `XN${n}`, departmentId: sales, ...extra });
    expect((await mk(1, { tier: 'admin' })).status).toBe(400);   // there is no separate Admin level
    expect((await mk(2, { tier: 'super_admin' })).body.isAdmin).toBe(true);
    const mgr = await mk(3, { tier: 'manager' });
    expect(mgr.body.isAdmin).toBe(false);
    const st = await mk(4, { tier: 'staff', managerId: mgr.body.id });
    expect(st.body.managerId).toBe(mgr.body.id);
    expect((await farah.post('/admin/departments', { name: 'Legal Ops' })).status).toBe(201);
  });

  it('gives a second Super admin the same pages and rights', async () => {
    const farah = as(await login('farah', 'web'));
    const sales = (await farah.get('/admin/departments')).body[0].id;
    await farah.post('/admin/users', { name: 'Second Admin', email: 'second.admin@xelements.test', employeeCode: 'XA1', departmentId: sales, tier: 'super_admin', password: 'Expenso@2026' });
    const r = await (await import('./helpers.js')).api().post('/api/v1/auth/login').send({ email: 'second.admin@xelements.test', password: 'Expenso@2026', client: 'web' });
    expect(r.status).toBe(200);
    const admin = as({ token: r.body.accessToken, refreshToken: r.body.refreshToken, user: r.body.user });
    expect((await admin.get('/admin/users')).status).toBe(200);
    expect((await admin.get('/admin/audit')).status).toBe(200);
    expect((await admin.post('/admin/departments', { name: 'Ops Two' })).status).toBe(201);
    expect((await admin.get('/finance/dashboard')).status).toBe(403);       // like the Super admin, no expense data without Finance
  });

  it('applies the reporting rules: staff report to a manager of their own department', async () => {
    const farah = as(await login('farah', 'web'));
    const all = await list(farah);
    const arjun = all.find(u => u.name === 'Arjun Mehta')!, suresh = all.find(u => u.name === 'Suresh Babu')!, karthik = all.find(u => u.name === 'Karthik Iyer')!, lakshmi = all.find(u => u.name === 'Lakshmi Menon')!;
    expect((await farah.patch(`/admin/users/${karthik.id}`, { managerId: suresh.id })).status).toBe(400);  // another department's manager
    expect((await farah.patch(`/admin/users/${karthik.id}`, { managerId: lakshmi.id })).status).toBe(400); // not a manager
    expect((await farah.patch(`/admin/users/${arjun.id}`, { managerId: suresh.id })).status).toBe(400);    // a manager has no boss
    const me = all.find(u => u.name === 'Farah Siddiqui')!;
    expect((await farah.patch(`/admin/users/${me.id}`, { tier: 'manager' })).status).toBe(409);            // not your own admin level
  });

  it('frees a manager’s team when the manager is deactivated', async () => {
    const farah = as(await login('farah', 'web'));
    const a = (await list(farah)).find(u => u.name === 'Arjun Mehta')!;
    expect((await farah.post(`/admin/users/${a.id}/deactivate`, {})).status).toBe(200);
    const after = await list(farah);
    expect(after.filter(u => ['Karthik Iyer', 'Priya Nair'].includes(u.name)).every(u => u.managerId === null)).toBe(true);
  });
});
