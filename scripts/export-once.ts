/** Dev helper: build one export of a seeded trip as Meera (finance). Usage: npx tsx scripts/export-once.ts <scope> <trip ref> [member key] */
import { db, pool } from '../src/db/client.js';
import { withTx } from '../src/lib/context.js';
import * as xs from '../src/modules/exports/service.js';

const [scope = 'trip_and_each', ref, who] = process.argv.slice(2);
const trip = await db.trip.findUnique({ where: { ref } });
if (!trip) throw new Error(`No trip ${ref}`);
const meera = (await db.user.findFirst({ where: { email: 'meera@xelements.test' } }))!;
const member = who ? await db.user.findFirst({ where: { email: `${who}@xelements.test` } }) : null;
const actor = { id: meera.id, name: meera.name, isFinance: true, isAdmin: false, tier: meera.tier, departmentId: meera.departmentId, client: 'web' as const };
const x = await withTx(actor, ctx => xs.requestExport(ctx, trip.id, { scope: scope as xs.ExportRequest['scope'], memberUserId: member?.id, formats: ['pdf', 'xlsx', 'zip'] }, 'web'));
await xs.runQueuedExports();
const r = await xs.getExport(x.id);
console.log(r.status, r.error ?? '', JSON.stringify((r.files as unknown as Array<{ name: string; key: string; size: number }>).map(f => ({ name: f.name, key: f.key, size: f.size }))));
await pool.end();
