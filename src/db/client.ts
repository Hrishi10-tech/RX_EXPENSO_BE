import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { config } from '../config.js';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });

/*
 * Every response reads money as a JS number of paise (all our money fits comfortably in 2^53) and calendar dates
 * (locations, payments, digests) as 'YYYY-MM-DD' strings, the same shapes the API has always returned.
 * Prisma hands back BigInt and Date for those columns, so these result fields convert them on the way out.
 */
const num = <K extends string>(k: K) => ({ needs: { [k]: true } as { [P in K]: true }, compute: (r: Record<K, bigint>) => Number(r[k]) });
const numOrNull = <K extends string>(k: K) => ({ needs: { [k]: true } as { [P in K]: true }, compute: (r: Record<K, bigint | null>) => (r[k] == null ? null : Number(r[k])) });
const day = <K extends string>(k: K) => ({ needs: { [k]: true } as { [P in K]: true }, compute: (r: Record<K, Date>) => r[k].toISOString().slice(0, 10) });
const dayOrNull = <K extends string>(k: K) => ({ needs: { [k]: true } as { [P in K]: true }, compute: (r: Record<K, Date | null>) => (r[k] ? r[k].toISOString().slice(0, 10) : null) });

function createClient() {
  return new PrismaClient({
    adapter: new PrismaPg(pool),
    // Exports and the seed run long transactions; the defaults (2 s wait, 5 s run) are for web requests.
    transactionOptions: { maxWait: 10_000, timeout: 120_000 },
  }).$extends({
    result: {
      auditLog: { id: num('id') },
      budget: { amountPaise: num('amountPaise') },
      budgetChange: { oldPaise: numOrNull('oldPaise'), newPaise: numOrNull('newPaise') },
      expense: { amountPaise: num('amountPaise'), approvedPaise: numOrNull('approvedPaise') },
      generalExpense: { amountPaise: num('amountPaise'), approvedPaise: numOrNull('approvedPaise'), paidPaise: numOrNull('paidPaise'), paidOn: dayOrNull('paidOn') },
      payment: { amountPaise: num('amountPaise'), paidOn: day('paidOn') },
      location: { arrivalDate: day('arrivalDate'), departureDate: day('departureDate') },
      export: { dateFrom: dayOrNull('dateFrom'), dateTo: dayOrNull('dateTo') },
      userSettings: { lastDigestOn: dayOrNull('lastDigestOn') },
    },
  });
}

export const db = createClient();
export type DB = typeof db;
export type Tx = Omit<DB, '$connect' | '$disconnect' | '$on' | '$transaction' | '$extends'>;
export type Q = DB | Tx;
export { Prisma };

/** A calendar date ('YYYY-MM-DD') as Prisma wants it for a @db.Date column. */
export const dateOnly = (d: string) => new Date(`${d}T00:00:00.000Z`);

/** Turn BigInt and Decimal values from raw SQL into plain numbers, recursively, leaving everything else as is. */
function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Prisma.Decimal) return v.toNumber();
  if (v instanceof Date || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(plain);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
}

/**
 * Raw SQL with numbers as numbers: count(*), sum(...) and bigint columns come back as JS numbers.
 * Select date columns as `col::text` when the caller wants the 'YYYY-MM-DD' string.
 */
export async function rows<T>(q: Q, query: Prisma.Sql): Promise<T[]> {
  return plain(await q.$queryRaw<unknown[]>(query)) as T[];
}
export async function one<T>(q: Q, query: Prisma.Sql): Promise<T | undefined> {
  return (await rows<T>(q, query))[0];
}

/** Row locks Prisma's query API can't express: SELECT ... FOR UPDATE on the given ids, inside the current transaction. */
export async function lockRows(q: Q, table: string, ids: string | string[]) {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length) return;
  await q.$executeRaw`SELECT 1 FROM ${Prisma.raw(`"${table}"`)} WHERE id = ANY(${list}::uuid[]) FOR UPDATE`;
}
