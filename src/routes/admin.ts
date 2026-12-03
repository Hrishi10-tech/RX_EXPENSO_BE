/**
 * Administration endpoints (W10). Super admin and Admin share one access: they run people, departments and the audit log.
 * A manager can only look at their own team.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { me, requireAdmin, requireAuth, requireManage } from '../lib/auth.js';
import { withTx } from '../lib/context.js';
import { parse, zId } from '../lib/http.js';
import * as admin from '../modules/admin/service.js';
import { auditHandler } from './audit.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireManage);
const run = <T>(req: Request, fn: Parameters<typeof withTx<T>>[1]) => withTx(me(req), fn);

const zUser = z.object({
  name: z.string().trim().min(1, 'Enter the name.').max(120), email: z.email('Enter a valid email.'), employeeCode: z.string().trim().min(1, 'Enter the employee ID.').max(40),
  phone: z.string().trim().max(30).refine(v => v === '' || /^\+?[0-9][0-9 \-]{8,18}[0-9]$/.test(v), 'Enter a valid mobile number, for example +91 98765 43210.').nullish(), designation: z.string().trim().max(80).nullish(), departmentId: z.uuid({ error: 'Pick a department.' }), tier: z.enum(['staff', 'manager', 'super_admin']).optional(), managerId: z.uuid().nullish(), isFinance: z.boolean().optional(),
  password: z.string().min(8, 'Use at least 8 characters.').nullish(),
});

adminRouter.get('/users', async (req, res) => {
  const q = parse(z.object({ q: z.string().max(100).optional(), departmentId: zId.optional(), role: z.enum(['finance', 'admin']).optional(), status: z.enum(['active', 'inactive']).optional() }), req.query);
  res.json(await run(req, ctx => admin.listUsers(ctx, q)));
});
adminRouter.post('/users', requireAdmin, async (req, res) => { res.status(201).json(await run(req, ctx => admin.createUser(ctx, parse(zUser, req.body)))); });
adminRouter.patch('/users/:id', requireAdmin, async (req, res) => { res.json(await run(req, ctx => admin.updateUser(ctx, parse(zId, req.params.id), parse(zUser.partial(), req.body)))); });
adminRouter.get('/users/:id/deactivation-impact', requireAdmin, async (req, res) => { res.json(await run(req, ctx => admin.deactivationImpact(ctx, parse(zId, req.params.id)))); });
adminRouter.post('/users/:id/deactivate', requireAdmin, async (req, res) => {
  const b = parse(z.object({ reason: z.string().trim().max(500).nullish() }), req.body ?? {});
  res.json(await run(req, ctx => admin.deactivate(ctx, parse(zId, req.params.id), b.reason)));
});
adminRouter.post('/users/:id/app-link', requireAdmin, async (req, res) => {
  await run(req, ctx => admin.sendAppLink(ctx, parse(zId, req.params.id)));
  res.status(204).end();
});
adminRouter.get('/audit', requireAdmin, auditHandler('admin'));
adminRouter.post('/users/:id/reactivate', requireAdmin, async (req, res) => { res.json(await run(req, ctx => admin.reactivate(ctx, parse(zId, req.params.id)))); });

adminRouter.get('/departments', async (req, res) => { res.json(await run(req, ctx => admin.listDepartments(ctx))); });
adminRouter.post('/departments', requireAdmin, async (req, res) => {
  const b = parse(z.object({ name: z.string().trim().min(2).max(80) }), req.body);
  res.status(201).json(await run(req, ctx => admin.createDepartment(ctx, b.name)));
});
adminRouter.patch('/departments/:id', requireAdmin, async (req, res) => {
  const b = parse(z.object({ name: z.string().trim().min(2).max(80).optional(), archived: z.boolean().optional() }), req.body);
  res.json(await run(req, ctx => admin.updateDepartment(ctx, parse(zId, req.params.id), b)));
});
