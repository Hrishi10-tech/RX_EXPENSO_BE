import { one, Prisma } from '../db/client.js';
import type { Ctx } from './context.js';
import { istDate } from './time.js';

/** Trip reference, unique and printed on every export: EXP-2026-00123 (FR-TRIP-03). */
export async function nextTripRef(ctx: Ctx): Promise<string> {
  const year = Number(istDate(ctx.now).slice(0, 4));
  const r = await one<{ last: number }>(ctx.tx, Prisma.sql`insert into ref_counters (year, last) values (${year}, 1)
    on conflict (year) do update set last = ref_counters.last + 1 returning last`);
  const n = Number(r!.last);
  return `EXP-${year}-${String(n).padStart(5, '0')}`;
}
