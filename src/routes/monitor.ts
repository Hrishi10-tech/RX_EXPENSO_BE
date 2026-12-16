/**
 * Trips monitoring: managers watch their department's trips, finance and Super admins every trip.
 * Read-only: deciding stays in approvals (managers) and the finance console (finance).
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { me, requireAuth } from '../lib/auth.js';
import { withTx, type Ctx } from '../lib/context.js';
import { forbidden } from '../lib/errors.js';
import { parse, zDate, zId } from '../lib/http.js';
import * as fv from '../modules/finance/views.js';
import { timeline } from '../modules/trips/timeline.js';

export const monitorRouter = Router();
const canWatch = (req: Request, _res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u?.isAdmin && !u?.isFinance && u?.tier !== 'manager') throw forbidden('Managers, finance and administrators only.', 'watch_only');
  next();
};
monitorRouter.use(requireAuth, canWatch);
const run = <T>(req: Request, fn: Parameters<typeof withTx<T>>[1]) => withTx(me(req), fn);
const id = (req: Request) => parse(zId, req.params.id);
const seesAll = (ctx: Ctx) => ctx.actor.isAdmin || ctx.actor.isFinance;
const scopeOf = (ctx: Ctx) => (seesAll(ctx) ? undefined : { userId: ctx.actor.id!, departmentId: ctx.actor.departmentId });

/** A manager may open only a trip that their own list shows. */
async function check(ctx: Ctx, tripId: string) {
  if (seesAll(ctx)) return;
  const r = await fv.tripList(ctx, { watchFor: scopeOf(ctx), q: undefined, pageSize: 1, ids: [tripId] });
  if (!r.total) throw forbidden('This trip is outside your department.', 'not_your_department');
}

monitorRouter.get('/trips', async (req, res) => {
  const q = parse(z.object({
    status: z.string().optional(), departmentId: zId.optional(), from: zDate.optional(), to: zDate.optional(),
    q: z.string().max(100).optional(), page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(200).optional(),
  }), req.query);
  res.json(await run(req, async ctx => ({
    scope: seesAll(ctx) ? 'all' : 'department',
    ...(await fv.tripList(ctx, { ...q, status: q.status ? q.status.split(',').filter(Boolean) : undefined, watchFor: scopeOf(ctx), mineFirst: true })),
  })));
});

monitorRouter.get('/trips/:id', async (req, res) => {
  res.json(await run(req, async ctx => { await check(ctx, id(req)); return fv.financeTrip(ctx, id(req), true); }));
});

monitorRouter.get('/trips/:id/timeline', async (req, res) => {
  res.json(await run(req, async ctx => { await check(ctx, id(req)); return timeline(ctx, id(req), true); }));
});
