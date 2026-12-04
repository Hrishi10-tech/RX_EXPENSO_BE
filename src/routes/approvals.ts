/** Manager approval endpoints: the approver's queue, one expense to review, and the decision. */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { me, requireAuth, requireManage } from '../lib/auth.js';
import { withTx } from '../lib/context.js';
import { forbidden } from '../lib/errors.js';
import { parse, zId } from '../lib/http.js';
import * as ap from '../modules/approvals/service.js';
import { generalView } from '../modules/general/service.js';
import { expenseView } from '../modules/trips/views.js';
import { db, schema } from '../db/client.js';
import { eq } from 'drizzle-orm';

export const approvalsRouter = Router();
approvalsRouter.use(requireAuth, requireManage);
const run = <T>(req: Request, fn: Parameters<typeof withTx<T>>[1]) => withTx(me(req), fn);
const kind = (req: Request) => parse(z.enum(['trip', 'general']), req.params.kind);

approvalsRouter.get('/', async (req, res) => {
  const q = parse(z.object({ status: z.enum(['awaiting', 'done']).default('awaiting') }), req.query);
  res.json(await run(req, ctx => ap.listApprovals(ctx, q.status)));
});
approvalsRouter.get('/count', async (req, res) => { res.json({ awaiting: await run(req, ctx => ap.awaitingCount(ctx)) }); });

approvalsRouter.get('/:kind/:id', async (req, res) => {
  const id = parse(zId, req.params.id);
  const k = kind(req);
  const owner = k === 'trip'
    ? (await db.select({ u: schema.expenses.userId }).from(schema.expenses).where(eq(schema.expenses.id, id)))[0]?.u
    : (await db.select({ u: schema.generalExpenses.userId }).from(schema.generalExpenses).where(eq(schema.generalExpenses.id, id)))[0]?.u;
  if (!owner || !(await ap.managesUser(me(req), owner))) throw forbidden('This expense is not yours to review.', 'not_your_approval');
  res.json(k === 'trip' ? await run(req, ctx => expenseView(ctx, id, true)) : await run(req, ctx => generalView(ctx, id, true)));
});

approvalsRouter.post('/:kind/:id/decision', async (req, res) => {
  const b = parse(z.object({ decision: z.enum(['approve', 'query', 'reject']), remark: z.string().max(500).nullish() }), req.body);
  res.json(await run(req, ctx => ap.decide(ctx, kind(req), parse(zId, req.params.id), b.decision, b.remark)));
});
