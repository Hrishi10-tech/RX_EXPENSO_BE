import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { cleanupOldData } from '../src/jobs/cleanup.js';
import { as, login } from './helpers.js';

const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600 * 1000);
let S: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => { S = await seed({ exports: false, quiet: true, tinyReceipts: true }); });

describe('nightly cleanup', () => {
  it('deletes only dead rows and keeps live sessions working', async () => {
    const live = await login('karthik', 'mobile', true);
    const uid = live.user.id;
    const tok = (tag: string, v: { revokedAt?: Date; expiresAt?: Date }) => ({ userId: uid, tokenHash: `cleanup-${tag}-${Math.random()}`, client: 'mobile', expiresAt: daysAgo(-30), ...v });
    const rt = await db.refreshToken.createManyAndReturn({ data: [
      tok('oldRevoked', { revokedAt: daysAgo(8) }), tok('oldExpired', { expiresAt: daysAgo(10) }),
      tok('newRevoked', { revokedAt: daysAgo(2) }), tok('alive', {}),
    ], select: { id: true } });
    const otp = await db.otpCode.createManyAndReturn({ data: [
      { userId: uid, codeHash: 'old', expiresAt: daysAgo(2) }, { userId: uid, codeHash: 'new', expiresAt: daysAgo(-0.01) },
    ], select: { id: true } });
    const n = await db.notification.createManyAndReturn({ data: [
      { userId: uid, type: 'x', title: 'old read', body: '', readAt: daysAgo(100) },
      { userId: uid, type: 'x', title: 'old unread', body: '', createdAt: daysAgo(200) },
      { userId: uid, type: 'x', title: 'recent read', body: '', readAt: daysAgo(5) },
    ], select: { id: true } });
    const dv = await db.deviceToken.createManyAndReturn({ data: [
      { userId: uid, platform: 'android', token: `old-${Math.random()}`, updatedAt: daysAgo(120) },
      { userId: uid, platform: 'android', token: `new-${Math.random()}`, updatedAt: daysAgo(1) },
    ], select: { id: true } });

    const r = await cleanupOldData();
    expect(r).not.toBeNull();

    const ids = (xs: { id: string }[]) => ({ id: { in: xs.map(x => x.id) } });
    const left = (xs: { id: string }[]) => xs.map(x => x.id);
    const rtLeft = left(await db.refreshToken.findMany({ where: ids(rt), select: { id: true } }));
    expect(rtLeft).toEqual(expect.arrayContaining([rt[2].id, rt[3].id]));
    expect(rtLeft).toHaveLength(2);
    expect(left(await db.otpCode.findMany({ where: ids(otp), select: { id: true } }))).toEqual([otp[1].id]);
    expect(left(await db.notification.findMany({ where: ids(n), select: { id: true } })).sort()).toEqual([n[1].id, n[2].id].sort());
    expect(left(await db.deviceToken.findMany({ where: ids(dv), select: { id: true } }))).toEqual([dv[1].id]);

    // The real session is untouched: the user is still signed in and can refresh.
    expect((await as(live).get('/me')).status).toBe(200);
    expect((await db.refreshToken.findMany({ where: { userId: uid } })).some(x => !x.revokedAt)).toBe(true);
    void S;
  });
});
