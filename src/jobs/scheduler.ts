/**
 * Server-side scheduler (NFR-14): automatic starts (FR-START-04), extension and 12-hourly reminders (FR-END-02/03),
 * invite reminders 24 hours before the start (FR-MEM-08). Runs on the server clock, so it works with every phone off.
 * An advisory lock makes sure only one server instance does the work on each tick.
 */
import { dateOnly, one, Prisma, rows } from '../db/client.js';
import { audit } from '../lib/audit.js';
import { SYSTEM, withTx, type Ctx } from '../lib/context.js';
import { log } from '../lib/logger.js';
import { notify, notifyFinance } from '../lib/notify.js';
import { tripChanged } from '../lib/realtime.js';
import { config } from '../config.js';
import { sendMail, webUrl } from '../lib/mailer.js';
import { inr } from '../lib/money.js';
import { hours, humanDuration, istDate, istLabel, istTime } from '../lib/time.js';
import { getMembers } from '../modules/domain.js';
import { claimsQueue, tripList } from '../modules/finance/views.js';
import { dailyCleanup } from './cleanup.js';

/** Members with their trip, as the join queries below return them. */
const withTrip = async (ctx: Ctx, where: Prisma.TripMemberWhereInput) =>
  (await ctx.tx.tripMember.findMany({ where, include: { trip: true } })).map(({ trip, ...m }) => ({ m, t: trip }));

export async function autoStart(ctx: Ctx) {
  const locked = await rows<{ id: string }>(ctx.tx, Prisma.sql`select tm.id from trip_members tm join trips t on t.id = tm.trip_id
    where tm.join_status = 'accepted' and tm.actual_start is null and t.status in ('scheduled','active','extended') and t.scheduled_start <= ${ctx.now}
    for update of tm`);
  const due = await withTrip(ctx, { id: { in: locked.map(r => r.id) } });
  const touched = new Set<string>();
  for (const { m, t } of due) {
    await ctx.tx.tripMember.update({ where: { id: m.id }, data: { actualStart: t.scheduledStart, startMethod: 'automatic', startReceivedAt: ctx.now, updatedAt: ctx.now } });
    await audit(ctx, { action: 'member.auto_start', entity: 'member', tripId: t.id, memberUserId: m.userId, after: { actualStart: t.scheduledStart }, meta: { method: 'automatic' } });
    await notify(ctx, [m.userId], { type: 'member.auto_started', tripId: t.id, title: `${t.name} started automatically`, body: `Started at ${istLabel(t.scheduledStart)}, the scheduled start. Log expenses as you go.`, data: { tripId: t.id } });
    touched.add(t.id);
  }
  for (const tripId of touched) {
    const t = (await ctx.tx.trip.findUnique({ where: { id: tripId } }))!;
    if (t.status === 'scheduled') await ctx.tx.trip.update({ where: { id: tripId }, data: { status: 'active', firstStartAt: t.firstStartAt ?? t.scheduledStart, updatedAt: ctx.now, version: { increment: 1 } } });
    ctx.after.push(() => tripChanged(tripId, 'auto_start'));
  }
  return due.length;
}

export async function markExtended(ctx: Ctx) {
  const locked = await rows<{ id: string }>(ctx.tx, Prisma.sql`select id from trips where status = 'active' and tentative_end <= ${ctx.now} for update`);
  const due = await ctx.tx.trip.findMany({ where: { id: { in: locked.map(r => r.id) } } });
  let n = 0;
  for (const t of due) {
    const ms = await getMembers(ctx.tx, t.id);
    const running = ms.filter(m => m.joinStatus === 'accepted' && m.actualStart && !m.actualEnd);
    if (!running.length) continue;
    await ctx.tx.trip.update({ where: { id: t.id }, data: { status: 'extended', extendedAt: ctx.now, updatedAt: ctx.now, version: { increment: 1 } } });
    await audit(ctx, { action: 'trip.extended', entity: 'trip', entityId: t.id, tripId: t.id, meta: { running: running.length } });
    for (const m of running) {
      await ctx.tx.tripMember.update({ where: { id: m.id }, data: { extensionPromptedAt: ctx.now, lastReminderAt: ctx.now } });
      await notify(ctx, [m.userId], { type: 'trip.planned_end', tripId: t.id, title: `${t.name}: planned end reached`, body: `The trip was planned to end ${istLabel(t.tentativeEnd)}. End it now, or keep going and we will remind you every 12 hours.`, data: { tripId: t.id } });
    }
    await notifyFinance(ctx, { type: 'trip.extended', tripId: t.id, title: `${t.ref} is extended`, body: `${t.name}: ${running.length} member${running.length > 1 ? 's' : ''} still running past the planned end.`, data: { tripId: t.id } });
    ctx.after.push(() => tripChanged(t.id, 'extended'));
    n++;
  }
  return n;
}

export async function extensionReminders(ctx: Ctx) {
  const cutoff = new Date(ctx.now.getTime() - hours(12));
  // coalesce(last_reminder_at, tentative_end) <= cutoff
  const due = await withTrip(ctx, {
    trip: { status: 'extended' }, joinStatus: 'accepted', actualStart: { not: null }, actualEnd: null,
    OR: [{ lastReminderAt: { lte: cutoff } }, { lastReminderAt: null, trip: { tentativeEnd: { lte: cutoff } } }],
  });
  for (const { m, t } of due) {
    await ctx.tx.tripMember.update({ where: { id: m.id }, data: { lastReminderAt: ctx.now } });
    await notify(ctx, [m.userId], { type: 'trip.extension_reminder', tripId: t.id, title: `Still on ${t.name}?`, body: `${humanDuration(ctx.now.getTime() - t.tentativeEnd.getTime())} past the planned end. End the trip when you are back.`, data: { tripId: t.id } });
    await audit(ctx, { action: 'member.reminded', entity: 'member', tripId: t.id, memberUserId: m.userId });
  }
  return due.length;
}

export async function inviteReminders(ctx: Ctx) {
  const due = await withTrip(ctx, {
    joinStatus: 'invited', inviteRemindedAt: null,
    trip: { status: 'scheduled', scheduledStart: { gt: ctx.now, lte: new Date(ctx.now.getTime() + hours(24)) } },
  });
  for (const { m, t } of due) {
    await ctx.tx.tripMember.update({ where: { id: m.id }, data: { inviteRemindedAt: ctx.now } });
    const owner = await ctx.tx.user.findUnique({ where: { id: t.ownerId }, select: { name: true } });
    await notify(ctx, [m.userId], { type: 'join.reminder', tripId: t.id, title: `Answer ${owner?.name ?? 'the'}'s request`, body: `${t.name} starts ${istLabel(t.scheduledStart)}.`, data: { tripId: t.id } });
  }
  return due.length;
}

/**
 * FR-NOT-05: once a day, from DIGEST_HOUR_IST, finance users who opted in get an email with the claims ready for
 * verification, the Extended trips and (unless they turned it off) the trips over budget.
 */
export async function dailyDigests(ctx: Ctx) {
  if (Number(istTime(ctx.now).slice(0, 2)) < config.DIGEST_HOUR_IST) return 0;
  const today = istDate(ctx.now);
  const locked = await rows<{ id: string }>(ctx.tx, Prisma.sql`select s.user_id id from user_settings s join users u on u.id = s.user_id
    where s.daily_digest and u.is_finance and u.active and (s.last_digest_on is null or s.last_digest_on < ${today}::date)
    for update of s`);
  const due = (await ctx.tx.userSettings.findMany({ where: { userId: { in: locked.map(r => r.id) } }, include: { user: true } }))
    .map(({ user, ...s }) => ({ u: user, s }));
  if (!due.length) return 0;
  const ready = await claimsQueue(ctx, { status: 'ready' });
  const extended = await tripList(ctx, { status: ['extended'], pageSize: 50 });
  const over = await tripList(ctx, { status: ['active', 'extended', 'closed'], budget: 'over', pageSize: 50 });
  const base = webUrl();
  for (const { u, s } of due) {
    const mine = ready.filter(c => c.userId !== u.id);
    const prefs = (s.notificationPrefs ?? {}) as Record<string, unknown>;
    const lines = [`Good morning ${u.name.split(' ')[0]},`, '', `Expenso for ${istLabel(ctx.now, false)}:`, ''];
    lines.push(`Claims ready for verification: ${mine.length}`);
    for (const c of mine.slice(0, 10)) lines.push(`  · ${c.name}, ${c.tripName} (${c.ref}): ${inr(c.totals.totalPaise)}, waiting ${humanDuration(c.waitingMs)}`);
    lines.push('', `Extended trips: ${extended.items.length}`);
    const f = (t: object, k: string) => String((t as Record<string, unknown>)[k] ?? '');
    for (const t of extended.items.slice(0, 10)) lines.push(`  · ${f(t, 'name')} (${f(t, 'ref')}), owner ${f(t, 'ownerName')}`);
    if (prefs.digestOverBudget !== false) {
      lines.push('', `Trips over budget: ${over.items.length}`);
      for (const t of over.items.slice(0, 10)) {
        const p = t.pool as { allocatedPaise: number; spentPaise: number } | null;
        lines.push(`  · ${f(t, 'name')} (${f(t, 'ref')})${p ? `: ${inr(p.spentPaise)} of ${inr(p.allocatedPaise)}` : ''}`);
      }
    }
    lines.push('', `Open the console: ${base}`, '', 'You get this email because the daily digest is on in your Expenso settings.');
    await ctx.tx.userSettings.update({ where: { userId: u.id }, data: { lastDigestOn: dateOnly(today) } });
    ctx.after.push(() => sendMail({ to: u.email, subject: `Expenso daily digest: ${mine.length} claim${mine.length === 1 ? '' : 's'} ready, ${extended.items.length} extended`, text: lines.join('\n') }));
  }
  return due.length;
}

export async function runScheduledWork(now = new Date()) {
  return withTx(SYSTEM, async ctx => {
    const lock = await one<{ ok: boolean }>(ctx.tx, Prisma.sql`select pg_try_advisory_xact_lock(724501) as ok`);
    if (!lock?.ok) return { skipped: true };
    const autoStarted = await autoStart(ctx);
    const extended = await markExtended(ctx);
    const reminded = await extensionReminders(ctx);
    const invitesReminded = await inviteReminders(ctx);
    const digests = await dailyDigests(ctx);
    return { autoStarted, extended, reminded, invitesReminded, digests };
  }, now);
}

let timer: NodeJS.Timeout | null = null;
export function startScheduler(intervalSeconds: number) {
  const tick = async () => {
    try {
      const r = await runScheduledWork();
      if ('autoStarted' in r && (r.autoStarted || r.extended || r.reminded || r.invitesReminded || r.digests)) log.info(r, 'scheduler tick');
    } catch (e) { log.error({ err: e }, 'scheduler tick failed'); }
    try {
      const c = await dailyCleanup();
      if (c) log.info(c, 'nightly cleanup');
    } catch (e) { log.error({ err: e }, 'nightly cleanup failed'); }
  };
  void tick();
  timer = setInterval(tick, intervalSeconds * 1000);
}
export function stopScheduler() { if (timer) clearInterval(timer); }
