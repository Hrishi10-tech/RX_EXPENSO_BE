import { eq, inArray } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { db, schema } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { cleanupOldData } from '../src/jobs/cleanup.js';
import { as, login } from './helpers.js';

const { refreshTokens, otpCodes, notifications, deviceTokens } = schema;
const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600 * 1000);
let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => { S = await seed({ exports: false, quiet: true, tinyReceipts: true }); });

describe('nightly cleanup', () => {
  it('deletes only dead rows and keeps live sessions working', async () => {
    const live = await login('karthik', 'mobile', true);
    const uid = live.user.id;
    const tok = (tag: string, v: Partial<typeof refreshTokens.$inferInsert>) => ({ userId: uid, tokenHash: `cleanup-${tag}-${Math.random()}`, client: 'mobile', expiresAt: daysAgo(-30), ...v });
    const rt = await db.insert(refreshTokens).values([
      tok('oldRevoked', { revokedAt: daysAgo(8) }), tok('oldExpired', { expiresAt: daysAgo(10) }),
      tok('newRevoked', { revokedAt: daysAgo(2) }), tok('alive', {}),
    ]).returning({ id: refreshTokens.id });
    const otp = await db.insert(otpCodes).values([
      { userId: uid, codeHash: 'old', expiresAt: daysAgo(2) }, { userId: uid, codeHash: 'new', expiresAt: daysAgo(-0.01) },
    ]).returning({ id: otpCodes.id });
    const n = await db.insert(notifications).values([
      { userId: uid, type: 'x', title: 'old read', body: '', readAt: daysAgo(100) },
      { userId: uid, type: 'x', title: 'old unread', body: '', createdAt: daysAgo(200) },
      { userId: uid, type: 'x', title: 'recent read', body: '', readAt: daysAgo(5) },
    ]).returning({ id: notifications.id });
    const dv = await db.insert(deviceTokens).values([
      { userId: uid, platform: 'android', token: `old-${Math.random()}`, updatedAt: daysAgo(120) },
      { userId: uid, platform: 'android', token: `new-${Math.random()}`, updatedAt: daysAgo(1) },
    ]).returning({ id: deviceTokens.id });

    const r = await cleanupOldData();
    expect(r).not.toBeNull();

    const left = async (t: typeof refreshTokens | typeof otpCodes | typeof notifications | typeof deviceTokens, ids: { id: string }[]) =>
      (await db.select({ id: t.id }).from(t).where(inArray(t.id, ids.map(x => x.id)))).map(x => x.id);
    expect(await left(refreshTokens, rt)).toEqual(expect.arrayContaining([rt[2].id, rt[3].id]));
    expect(await left(refreshTokens, rt)).toHaveLength(2);
    expect(await left(otpCodes, otp)).toEqual([otp[1].id]);
    expect((await left(notifications, n)).sort()).toEqual([n[1].id, n[2].id].sort());
    expect(await left(deviceTokens, dv)).toEqual([dv[1].id]);

    // The real session is untouched: the user is still signed in and can refresh.
    expect((await as(live).get('/me')).status).toBe(200);
    expect((await db.select().from(refreshTokens).where(eq(refreshTokens.userId, uid))).some(x => !x.revokedAt)).toBe(true);
    void S;
  });
});
