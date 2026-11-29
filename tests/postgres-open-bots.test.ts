import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRowLevelSecurity, createPostgresPool, withSystemScope, withTenantScope } from '../src/adapters/postgres-pool.js';
import { PostgresOpenBotUsageStore, type OpenBotUsageRow } from '../src/open-bots.js';
import { OwnedBotNotFound, PostgresOwnedBotStore } from '../src/owned-bots.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });

const row = (extra: Partial<OpenBotUsageRow> = {}): OpenBotUsageRow => ({ tenantId: 'team-a', id: 'run_1', botId: 'bot_1', botOwner: 'alice', requester: 'bob', kind: 'run', month: '2026-11', at: '2026-11-29T08:00:00.000Z', tokens: 0, ...extra });

async function database() {
  const db = await isolatedPostgres(databaseUrl!);
  cleanup.push(() => db.close());
  return db;
}

describe('PostgreSQL open Bot usage (stage 3c)', () => {
  it.skipIf(!databaseUrl)('records once, never lowers tokens, counts Runs by person, Bot and month, and filters the owner view by owner', async () => {
    const db = await database();
    const first = new PostgresOpenBotUsageStore(db.url), second = new PostgresOpenBotUsageStore(db.url);
    cleanup.push(async () => { await first.close(); await second.close(); });
    await Promise.all([first.init(), second.init()]); await first.init();

    await first.record(row({ tokens: 5 }));
    // A repeat keeps the first row and its tokens.
    await second.record(row({ tokens: 99, at: '2026-11-29T09:00:00.000Z' }));
    await first.settle('team-a', 'run_1', 40);
    // Settling never lowers what was counted, and ignores nonsense.
    await second.settle('team-a', 'run_1', 10);
    await second.settle('team-a', 'run_1', -3);
    await second.settle('team-a', 'run_1', Number.NaN);
    // Settling a row in another tenant changes nothing here.
    await second.settle('team-b', 'run_1', 500);
    expect(await first.summary('team-a', 'bot_1', 'alice', '2026-11')).toEqual([{ requester: 'bob', lastAt: '2026-11-29T08:00:00.000Z', runs: 1, tokens: 40 }]);

    await first.record(row({ id: 'run_2', at: '2026-11-29T10:00:00.000Z' }));
    await first.record(row({ id: 'reply:1', kind: 'reply', tokens: 7, at: '2026-11-29T11:00:00.000Z' }));
    await first.record(row({ id: 'run_other_month', month: '2026-10', at: '2026-10-31T23:00:00.000Z' }));
    await first.record(row({ id: 'run_other_bot', botId: 'bot_2' }));
    await first.record(row({ id: 'run_carol', requester: 'carol', at: '2026-11-29T07:00:00.000Z' }));
    await first.record(row({ id: 'run_other_tenant', tenantId: 'team-b' }));
    // The same Bot id under another owner (a different installation's data, or a forged row) never shows in alice's view.
    await first.record(row({ id: 'run_forged', botOwner: 'mallory', requester: 'eve' }));

    expect(await second.runsThisMonth('team-a', 'bot_1', 'bob', '2026-11')).toBe(2);
    expect(await second.runsThisMonth('team-a', 'bot_1', 'bob', '2026-10')).toBe(1);
    expect(await second.runsThisMonth('team-a', 'bot_2', 'bob', '2026-11')).toBe(1);
    expect(await second.runsThisMonth('team-b', 'bot_1', 'bob', '2026-11')).toBe(1);
    expect(await second.runsThisMonth('team-a', 'bot_1', 'carol', '2026-11')).toBe(1);
    expect(await second.summary('team-a', 'bot_1', 'alice', '2026-11')).toEqual([
      { requester: 'bob', lastAt: '2026-11-29T11:00:00.000Z', runs: 2, tokens: 47 },
      { requester: 'carol', lastAt: '2026-11-29T07:00:00.000Z', runs: 1, tokens: 0 },
    ]);
    expect(await second.summary('team-a', 'bot_1', 'mallory', '2026-11')).toEqual([{ requester: 'eve', lastAt: '2026-11-29T08:00:00.000Z', runs: 1, tokens: 0 }]);
    expect(await second.summary('team-c', 'bot_1', 'alice', '2026-11')).toEqual([]);
  });

  it.skipIf(!databaseUrl)('reserves Runs atomically across processes, gives back what never started, and keeps one row per Run', async () => {
    const db = await database();
    const stores = Array.from({ length: 4 }, () => new PostgresOpenBotUsageStore(db.url));
    cleanup.push(async () => { for (const store of stores) await store.close(); });
    await Promise.all(stores.map(store => store.init()));
    await stores[0]!.record(row({ id: 'run_before' }));

    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % stores.length]!.reserve(row({ id: `reserve:${i}` }), 5)));
    expect(results.filter(Boolean)).toHaveLength(4);
    expect(await stores[1]!.runsThisMonth('team-a', 'bot_1', 'bob', '2026-11')).toBe(5);
    // Another person, Bot or month has its own count.
    expect(await stores[2]!.reserve(row({ id: 'reserve:carol', requester: 'carol' }), 5)).toBe(true);
    expect(await stores[2]!.reserve(row({ id: 'reserve:next-month', month: '2026-12' }), 5)).toBe(true);
    // Reserving the same id again is the same reservation.
    const kept = results.flatMap((ok, i) => ok ? [`reserve:${i}`] : []);
    expect(await stores[3]!.reserve(row({ id: kept[0]! }), 5)).toBe(true);
    expect(await stores[3]!.runsThisMonth('team-a', 'bot_1', 'bob', '2026-11')).toBe(5);

    await stores[0]!.release('team-a', kept[0]!);
    expect(await stores[1]!.reserve(row({ id: 'reserve:after-release' }), 5)).toBe(true);
    await stores[1]!.attach('team-a', kept[1]!, 'run_a');
    // Two requests that became the same Run leave one row.
    await stores[2]!.attach('team-a', 'reserve:after-release', 'run_a');
    // Attaching a reservation that is gone does nothing.
    await stores[2]!.attach('team-a', 'reserve:missing', 'run_b');
    expect(await stores[3]!.runsThisMonth('team-a', 'bot_1', 'bob', '2026-11')).toBe(4);
    await stores[3]!.settle('team-a', 'run_a', 12);
    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    expect((await raw.query("SELECT id, tokens FROM aeeis_open_bot_usage WHERE id IN ('run_a', $1)", [kept[1]])).rows).toEqual([{ id: 'run_a', tokens: '12' }]);
    await expect(stores[0]!.reserve(row({ id: 'reserve:reply', kind: 'reply' }), 5)).rejects.toThrow(/Only a Run/);
  });

  it.skipIf(!databaseUrl)('keeps each tenant\'s usage rows to that tenant under row-level security', async () => {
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
    const store = new PostgresOpenBotUsageStore(appUrl.toString());
    cleanup.push(() => store.close());
    await store.init();
    const owner = new pg.Pool({ connectionString: db.url }); cleanup.push(() => owner.end());
    expect((await applyRowLevelSecurity(owner, role)).secured).toContain('aeeis_open_bot_usage');

    await withTenantScope('team-a', () => store.record(row()));
    expect(await withTenantScope('team-a', () => store.reserve(row({ id: 'reserve:a' }), 5))).toBe(true);
    await withTenantScope('team-b', () => store.record(row({ tenantId: 'team-b', id: 'run_b' })));
    // A query that names another tenant sees nothing and cannot write there.
    expect(await withTenantScope('team-b', () => store.runsThisMonth('team-a', 'bot_1', 'bob', '2026-11'))).toBe(0);
    expect(await withTenantScope('team-b', () => store.summary('team-a', 'bot_1', 'alice', '2026-11'))).toEqual([]);
    await expect(withTenantScope('team-b', () => store.record(row({ id: 'run_forged' })))).rejects.toThrow(/row-level security/);
    await expect(withTenantScope('team-b', () => store.reserve(row({ id: 'reserve:forged' }), 5))).rejects.toThrow(/row-level security/);
    await withTenantScope('team-b', () => store.settle('team-a', 'run_1', 900));
    await withTenantScope('team-b', () => store.release('team-a', 'reserve:a'));
    expect(await withTenantScope('team-a', () => store.summary('team-a', 'bot_1', 'alice', '2026-11'))).toEqual([{ requester: 'bob', lastAt: '2026-11-29T08:00:00.000Z', runs: 2, tokens: 0 }]);
    const scoped = createPostgresPool(appUrl.toString()); cleanup.push(() => scoped.end());
    expect((await withTenantScope('team-b', () => scoped.query('SELECT id FROM aeeis_open_bot_usage'))).rows).toEqual([{ id: 'run_b' }]);
    await expect(withTenantScope('team-b', () => scoped.query("UPDATE aeeis_open_bot_usage SET tenant_id='team-a'"))).rejects.toThrow(/row-level security/);
    expect((await withSystemScope(() => scoped.query('SELECT id FROM aeeis_open_bot_usage ORDER BY id'))).rows.map(item => item.id)).toEqual(['reserve:a', 'run_1', 'run_b']);
  });
});

describe('PostgreSQL owned Bot open settings (stage 3c)', () => {
  it.skipIf(!databaseUrl)('lists a tenant\'s live Bots and lets only the owner open or close one', async () => {
    const db = await database();
    const first = new PostgresOwnedBotStore(db.url), second = new PostgresOwnedBotStore(db.url);
    cleanup.push(async () => { await first.close(); await second.close(); });
    await Promise.all([first.init(), second.init()]);
    const input = (name: string) => ({ name, role: '研究', mark: 'letter' as const, color: '#176b45', background: `${name}的背景` });
    const alice = { owner: 'alice', tenantId: 'team-a' };
    const research = await first.create(input('阿研'), alice, '2026-11-29T08:00:00.000Z');
    const writer = await first.create(input('阿写'), { owner: 'bob', tenantId: 'team-a' }, '2026-11-29T08:01:00.000Z');
    const retired = await second.create(input('旧的'), alice, '2026-11-29T08:02:00.000Z');
    const elsewhere = await second.create(input('别家'), { owner: 'alice', tenantId: 'team-b' }, '2026-11-29T08:03:00.000Z');
    await first.remove(retired.id, alice);

    expect((await second.listTenant('team-a')).map(bot => bot.id)).toEqual([research.id, writer.id]);
    expect((await second.listTenant('team-b')).map(bot => bot.id)).toEqual([elsewhere.id]);
    expect(await second.listTenant('team-c')).toEqual([]);

    const settings = { audience: { kind: 'tenant' as const }, tools: ['web-search'], monthlyRunLimit: 7 };
    const opened = await second.setOpen(research.id, settings, alice, '2026-11-29T09:00:00.000Z');
    expect(opened.open).toEqual({ ...settings, updatedAt: '2026-11-29T09:00:00.000Z' });
    expect((await first.get(research.id))?.open).toEqual(opened.open);
    expect((await first.listTenant('team-a')).find(bot => bot.id === research.id)?.open).toEqual(opened.open);
    // Someone else in the tenant, the same person in another tenant, and a retired Bot are all "no such Bot".
    await expect(first.setOpen(research.id, settings, { owner: 'bob', tenantId: 'team-a' })).rejects.toThrow(OwnedBotNotFound);
    await expect(first.setOpen(research.id, settings, { owner: 'alice', tenantId: 'team-b' })).rejects.toThrow(OwnedBotNotFound);
    await expect(first.setOpen(retired.id, settings, alice)).rejects.toThrow(OwnedBotNotFound);
    await expect(first.setOpen('bot_missing', settings, alice)).rejects.toThrow(OwnedBotNotFound);
    expect((await second.get(research.id))?.open).toEqual(opened.open);
    expect((await second.get(writer.id))?.open).toBeUndefined();

    // Editing the Bot keeps the settings; closing removes them.
    await first.update(research.id, input('阿研二号'), alice);
    expect((await second.get(research.id))).toMatchObject({ name: '阿研二号', open: opened.open });
    const closed = await second.setOpen(research.id, undefined, alice);
    expect(closed).not.toHaveProperty('open');
    expect(await first.get(research.id)).not.toHaveProperty('open');
  });
});
