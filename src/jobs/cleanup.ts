/**
 * Nightly clean-up of rows that can never be used again, so these tables stop growing forever.
 * Live sessions, unread alerts and every business record (expenses, trips, payments, audit log) are never touched.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { istDate, istTime } from '../lib/time.js';

const DAY = 24 * 3600 * 1000;
/** Ended sign-ins stay this long, so "who signed in from where" can still be checked for a week. */
export const KEEP_ENDED_SESSIONS_DAYS = 7;
export const KEEP_OTP_DAYS = 1;
export const KEEP_READ_ALERTS_DAYS = 90;
/** A phone that hasn't refreshed its push address in this long is gone (reinstalled, replaced, signed out). */
export const KEEP_IDLE_DEVICE_DAYS = 90;
/** Runs once a day, at or after this hour (IST), when the app is quiet. */
export const CLEANUP_HOUR_IST = 2;

export async function cleanupOldData(now = new Date()) {
  const before = (days: number) => new Date(now.getTime() - days * DAY);
  return db.transaction(async tx => {
    // One server does it, even when several run.
    const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(724502) as ok`);
    if (!(lock.rows[0] as { ok: boolean }).ok) return null;
    const count = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).rowCount ?? 0;
    const sessions = await count(sql`delete from refresh_tokens where coalesce(revoked_at, expires_at) < ${before(KEEP_ENDED_SESSIONS_DAYS)}`);
    const otps = await count(sql`delete from otp_codes where expires_at < ${before(KEEP_OTP_DAYS)}`);
    const alerts = await count(sql`delete from notifications where read_at is not null and read_at < ${before(KEEP_READ_ALERTS_DAYS)}`);
    const devices = await count(sql`delete from device_tokens where updated_at < ${before(KEEP_IDLE_DEVICE_DAYS)}`);
    return { sessions, otps, alerts, devices };
  });
}

let lastRunOn: string | null = null;
/** Called on every scheduler tick; does the work once per IST day, from CLEANUP_HOUR_IST. */
export async function dailyCleanup(now = new Date()) {
  const today = istDate(now);
  if (lastRunOn === today || Number(istTime(now).slice(0, 2)) < CLEANUP_HOUR_IST) return null;
  const r = await cleanupOldData(now);
  if (r) lastRunOn = today;
  return r;
}
