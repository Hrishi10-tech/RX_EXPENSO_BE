/**
 * General expenses (not part of a trip): the member endpoints used by the mobile app and the finance endpoints
 * for the console. Separate from the trip routes so the trip flow is unchanged.
 */
import express, { Router, type Request } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { config } from '../config.js';
import { db, schema } from '../db/client.js';
import { me, requireAuth, requireFinance } from '../lib/auth.js';
import { withTx } from '../lib/context.js';
import { notFound } from '../lib/errors.js';
import { parse, zDate, zDateTime, zId, zPaise } from '../lib/http.js';
import { contentDisposition, storage } from '../lib/storage.js';
import { managesUser } from '../modules/approvals/service.js';
import * as gen from '../modules/general/service.js';

const run = <T>(req: Request, fn: Parameters<typeof withTx<T>>[1]) => withTx(me(req), fn);
const id = (req: Request, k = 'id') => parse(zId, req.params[k]);
const deviceTime = (req: Request): Date | undefined => {
  const v = req.header('x-device-time');
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

const zFileMeta = z.object({
  clientId: z.string().max(64).nullish(), name: z.string().max(200).default('receipt.jpg'), mime: z.string().max(120),
  size: z.number().int().min(0).max(config.MAX_UPLOAD_MB * 1024 * 1024), capturedAt: zDateTime.nullish(),
});
const zGeneral = z.object({
  clientId: z.string().max(64).nullish(), spentAt: zDateTime, category: z.enum(gen.GENERAL_CATEGORIES),
  description: z.string().trim().min(1, 'Say what the expense was for.').max(200), amountPaise: zPaise,
  paymentMode: z.enum(['upi', 'cash', 'card']), remarks: z.string().max(1000).nullish(),
  attachments: z.array(zFileMeta).max(gen.MAX_GENERAL_FILES).default([]), confirmDuplicate: z.boolean().optional(),
});
const zGeneralCreate = zGeneral.superRefine((v, ctx) => {
  if (v.paymentMode !== 'cash' && !v.attachments.length) ctx.addIssue({ code: 'custom', path: ['attachments'], message: 'Attach at least one receipt.' });
});

/* ======================= member (mobile app) ======================= */
export const generalRouter = Router();
generalRouter.use(requireAuth);

generalRouter.get('/general-expenses/mine', async (req, res) => {
  const q = parse(z.object({ status: z.string().max(100).optional() }), req.query);
  res.json(await run(req, ctx => gen.myGenerals(ctx, q)));
});

generalRouter.post('/general-expenses', async (req, res) => {
  const b = parse(zGeneralCreate, req.body);
  const r = await run(req, ctx => gen.createGeneral(ctx, { ...b, deviceTime: deviceTime(req) }));
  res.status(r.idempotent ? 200 : 201).json({ ...r, expense: gen.generalDto(r.expense) });
});

generalRouter.get('/general-expenses/:id', async (req, res) => { res.json(await run(req, ctx => gen.generalView(ctx, id(req)))); });

generalRouter.patch('/general-expenses/:id', async (req, res) => {
  const b = parse(zGeneral.omit({ clientId: true, attachments: true, confirmDuplicate: true }).partial().extend({ version: z.number().int().optional() }), req.body);
  const gid = id(req);
  await run(req, ctx => gen.updateGeneral(ctx, gid, b));
  res.json(await run(req, ctx => gen.generalView(ctx, gid)));
});

generalRouter.delete('/general-expenses/:id', async (req, res) => {
  await run(req, ctx => gen.withdrawGeneral(ctx, id(req)));
  res.status(204).end();
});

generalRouter.post('/general-expenses/:id/attachments', async (req, res) => {
  const b = parse(zFileMeta, req.body);
  const f = await run(req, ctx => gen.addFile(ctx, id(req), b));
  res.status(201).json({ attachmentId: f.id, clientId: f.clientId, status: f.status, uploadPath: `/api/v1/general-files/${f.id}/content` });
});

generalRouter.post('/general-expenses/:id/replies', async (req, res) => {
  const b = parse(z.object({ clientId: z.string().max(64).nullish(), body: z.string().max(2000).default(''), attachments: z.array(zFileMeta).max(gen.MAX_GENERAL_FILES).default([]) }), req.body);
  const r = await run(req, ctx => gen.replyGeneral(ctx, id(req), b.body, b.attachments, b.clientId));
  res.status(r.idempotent ? 200 : 201).json(r);
});

/* receipt bytes: uploaded by the member, read by the member or finance */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024 } });
generalRouter.put('/general-files/:id/content',
  (req, res, next) => (req.is('multipart/form-data') ? upload.single('file')(req, res, next) : express.raw({ type: () => true, limit: `${config.MAX_UPLOAD_MB}mb` })(req, res, next)),
  async (req, res) => {
    const body = req.file ? req.file.buffer : (req.body as Buffer);
    const mime = req.file?.mimetype ?? req.header('content-type') ?? 'application/octet-stream';
    const f = await run(req, ctx => gen.uploadFile(ctx, id(req), Buffer.isBuffer(body) ? body : Buffer.alloc(0), mime.split(';')[0]));
    res.json({ id: f.id, status: f.status, mime: f.mime, size: f.sizeBytes, url: `/api/v1/general-files/${f.id}/content` });
  });

generalRouter.get('/general-files/:id/content', async (req, res) => {
  const fid = id(req);
  const u = me(req);
  const f = (await db.select().from(schema.generalExpenseFiles).where(and(eq(schema.generalExpenseFiles.id, fid), isNull(schema.generalExpenseFiles.deletedAt))))[0];
  if (!f) throw notFound('File');
  if (!u.isFinance) {
    const g = (await db.select().from(schema.generalExpenses).where(eq(schema.generalExpenses.id, f.generalExpenseId)))[0];
    if (!g || (g.userId !== u.id && !(await managesUser(u, g.userId)))) throw notFound('File');
  }
  if (f.status !== 'uploaded' || !f.storageKey) { res.status(409).json({ error: { code: 'not_uploaded', message: 'The file is still on the member’s phone.' } }); return; }
  let body = await storage.get(f.storageKey);
  let mime = f.mime;
  const w = Number(req.query.w ?? 0);
  if (w > 0 && f.mime.startsWith('image/')) { body = await sharp(body).rotate().resize({ width: Math.min(w, 1600), withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer(); mime = 'image/jpeg'; }
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (req.query.download) res.setHeader('Content-Disposition', contentDisposition(f.originalName));
  res.send(body);
});

generalRouter.delete('/general-files/:id', async (req, res) => {
  await run(req, ctx => gen.deleteFile(ctx, id(req)));
  res.status(204).end();
});

/* ======================= finance (web console) ======================= */
export const financeGeneralRouter = Router();
financeGeneralRouter.use(requireAuth, requireFinance);

financeGeneralRouter.get('/', async (req, res) => {
  const q = parse(z.object({
    status: z.string().max(100).optional(), q: z.string().max(100).optional(), departmentId: zId.optional(), userId: zId.optional(),
    category: z.string().max(200).optional(), from: zDate.optional(), to: zDate.optional(),
    page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(200).optional(),
  }), req.query);
  res.json(await run(req, ctx => gen.financeList(ctx, q)));
});

financeGeneralRouter.get('/:id', async (req, res) => { res.json(await run(req, ctx => gen.generalView(ctx, id(req), true))); });

financeGeneralRouter.post('/:id/verify', async (req, res) => {
  const b = parse(z.object({ version: z.number().int(), approvedPaise: zPaise.nullish(), reason: z.string().max(500).nullish() }), req.body);
  await run(req, ctx => gen.verifyGeneral(ctx, id(req), b.version, b.approvedPaise, b.reason));
  res.json(await run(req, ctx => gen.generalView(ctx, id(req), true)));
});

financeGeneralRouter.post('/:id/query', async (req, res) => {
  const b = parse(z.object({ version: z.number().int(), remark: z.string().max(1000) }), req.body);
  await run(req, ctx => gen.queryGeneral(ctx, id(req), b.version, b.remark));
  res.json(await run(req, ctx => gen.generalView(ctx, id(req), true)));
});

financeGeneralRouter.post('/:id/reject', async (req, res) => {
  const b = parse(z.object({ version: z.number().int(), remark: z.string().max(1000) }), req.body);
  await run(req, ctx => gen.rejectGeneral(ctx, id(req), b.version, b.remark));
  res.json(await run(req, ctx => gen.generalView(ctx, id(req), true)));
});

financeGeneralRouter.post('/:id/messages', async (req, res) => {
  const b = parse(z.object({ body: z.string().max(2000) }), req.body);
  await run(req, ctx => gen.financeNote(ctx, id(req), b.body));
  res.json(await run(req, ctx => gen.generalView(ctx, id(req), true)));
});

financeGeneralRouter.post('/:id/payment', async (req, res) => {
  const b = parse(z.object({ amountPaise: zPaise, paidOn: zDate, mode: z.enum(['bank_transfer', 'upi', 'cash', 'payroll']), reference: z.string().max(120).nullish(), note: z.string().max(500).nullish() }), req.body);
  await run(req, ctx => gen.payGeneral(ctx, id(req), b));
  res.json(await run(req, ctx => gen.generalView(ctx, id(req), true)));
});
