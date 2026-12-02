import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRowLevelSecurity, createPostgresPool, withSystemScope, withTenantScope } from '../src/adapters/postgres-pool.js';
import { DailyQuotaExceeded, PostgresPersonUsageStore } from '../src/person-quota.js';
import { PostgresTenantMemberStore } from '../src/tenant-members.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });
const row = (id: string, extra: Partial<{ tenantId: string; principalId: string; day: string }> = {}) => ({ tenantId: 'team-a', id, principalId: 'alice', day: '2026-12-02', at: '2026-12-02T08:00:00.000Z', ...extra });

async function database() {
  const db = await isolatedPostgres(databaseUrl!);
  cleanup.push(() => db.close());
  return db;
}

describe('PostgreSQL person usage and tenant settings (stage 4b)', () => {
  it.skipIf(!databaseUrl)('reserves once per key, settles and releases, counts Runs once, and never lets concurrent reservations past a used-up day', async () => {
    const db = await database();
    const stores = [0, 1, 2, 3].map(() => new PostgresPersonUsageStore(db.url));
    cleanup.push(async () => { await Promise.all(stores.map(store => store.close())); });
    await Promise.all(stores.map(store => store.init()));
    const [a, b] = stores as [PostgresPersonUsageStore, PostgresPersonUsageStore];
    await a.reserve(row('model:1'), 100);
    await b.reserve(row('model:1'), 100);
    await a.settle(row('model:1'), 60);
    await b.settle(row('model:1'), 10);
    await a.release('team-a', 'model:1');
    await b.settle(row('model:2'), 40);
    await a.countRun(row('run:r1'));
    await b.countRun(row('run:r1'));
    await a.countRun(row('run:r2', { day: '2026-12-01' }));
    expect(await a.usage('team-a', '2026-12-01', '2026-12-02')).toEqual([
      { principalId: 'alice', day: '2026-12-01', tokens: 0, runs: 1 },
      { principalId: 'alice', day: '2026-12-02', tokens: 100, runs: 1 },
    ]);
    expect(await a.usage('team-a', '2026-12-02', '2026-12-02', 'bob')).toEqual([]);
    await expect(a.reserve(row('model:3'), 100)).rejects.toBeInstanceOf(DailyQuotaExceeded);
    // Another day, another person: their own.
    await a.reserve(row('model:4', { day: '2026-12-03' }), 100);
    await a.reserve(row('model:5', { principalId: 'bob' }), 100);

    // Concurrent reservations against a day that one settled call will use up: each takes its turn under the lock.
    await a.reserve(row('model:c0', { principalId: 'carol' }), 50);
    const results = await Promise.allSettled(stores.map((store, index) => store.reserve(row(`model:c${index + 1}`, { principalId: 'carol' }), 50)));
    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    await a.settle(row('model:c0', { principalId: 'carol' }), 50);
    const after = await Promise.allSettled(stores.map((store, index) => store.reserve(row(`model:d${index}`, { principalId: 'carol' }), 50)));
    expect(after.every(result => result.status === 'rejected')).toBe(true);
  });

  it.skipIf(!databaseUrl)('stores the tenant\'s default limit, and keeps both new tables to their tenant under row-level security', async () => {
    const db = await database();
    const admin = new pg.Pool({ connectionString: databaseUrl });
    const role = `aeeis_app_${randomBytes(6).toString('hex')}`, password = randomBytes(12).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    const appUrl = new URL(db.url); appUrl.username = role; appUrl.password = password;
    const previous = process.env.AEEIS_DATABASE_MIGRATION_URL;
    process.env.AEEIS_DATABASE_MIGRATION_URL = db.url;
    cleanup.push(async () => {
      if (previous === undefined) delete process.env.AEEIS_DATABASE_MIGRATION_URL; else process.env.AEEIS_DATABASE_MIGRATION_URL = previous;
      await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    });
    const usage = new PostgresPersonUsageStore(appUrl.toString());
    const members = new PostgresTenantMemberStore(appUrl.toString());
    cleanup.push(async () => { await usage.close(); await members.close(); });
    await usage.init(); await members.init();
    const owner = new pg.Pool({ connectionString: db.url }); cleanup.push(() => owner.end());
    expect((await applyRowLevelSecurity(owner, role)).secured).toEqual(expect.arrayContaining(['aeeis_person_usage', 'aeeis_tenant_settings']));

    await withTenantScope('team-a', () => members.updateSettings('team-a', () => ({ tenantId: 'team-a', dailyTokenLimit: 5000, updatedAt: '2026-12-02T00:00:00.000Z' })));
    expect(await withTenantScope('team-a', () => members.getSettings('team-a'))).toMatchObject({ dailyTokenLimit: 5000 });
    expect(await withTenantScope('team-b', () => members.getSettings('team-a'))).toBeUndefined();
    await expect(withTenantScope('team-b', () => members.updateSettings('team-a', () => ({ tenantId: 'team-a', updatedAt: '2026-12-02T00:00:00.000Z' })))).rejects.toThrow(/row-level security/);

    await withTenantScope('team-a', () => usage.settle(row('model:1'), 30));
    await withTenantScope('team-b', () => usage.settle(row('model:b', { tenantId: 'team-b' }), 7));
    expect(await withTenantScope('team-b', () => usage.usage('team-a', '2026-12-01', '2026-12-31'))).toEqual([]);
    await expect(withTenantScope('team-b', () => usage.countRun(row('run:forged')))).rejects.toThrow(/row-level security/);
    await withTenantScope('team-b', () => usage.release('team-a', 'model:1'));
    expect(await withTenantScope('team-a', () => usage.usage('team-a', '2026-12-01', '2026-12-31'))).toEqual([{ principalId: 'alice', day: '2026-12-02', tokens: 30, runs: 0 }]);
    const scoped = createPostgresPool(appUrl.toString()); cleanup.push(() => scoped.end());
    expect((await withSystemScope(() => scoped.query('SELECT id FROM aeeis_person_usage ORDER BY id'))).rows.map(item => item.id)).toEqual(['model:1', 'model:b']);
  });
});
