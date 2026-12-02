import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRowLevelSecurity, withTenantScope } from '../src/adapters/postgres-pool.js';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption } from '../src/content-encryption.js';
import { BOT_MEMORY_LIMIT, PersonalMemories, PostgresPersonalMemoryStore, type PersonalMemory } from '../src/personal-memories.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); configureContentEncryption(undefined); });
const alice = { owner: 'alice', tenantId: 'team-a' };
const bots = { ownedBotIds: async (scope: { owner: string }) => scope.owner === 'alice' ? ['bot-a'] : [] };
let seq = 0;
const row = (extra: Partial<PersonalMemory> = {}): PersonalMemory => {
  const id = `mem_00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  return { schemaVersion: 1, tenantId: 'team-a', owner: 'alice', id, rootId: id, version: 1, scopeRef: 'bot:bot-a', status: 'active', kind: 'fact', text: '填充', priority: 'normal', audience: 'owner', sourceRefs: [], useCount: 0, proposedBy: { kind: 'person', id: 'alice' }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...extra };
};

async function database() {
  const db = await isolatedPostgres(databaseUrl!);
  cleanup.push(() => db.close());
  return db;
}

describe('PostgreSQL personal memories (memory design stage 5a)', () => {
  it.skipIf(!databaseUrl)('holds the limit across processes, seals the text and keeps versions', async () => {
    configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore()));
    const db = await database();
    const stores = [0, 1, 2].map(() => new PostgresPersonalMemoryStore(db.url));
    cleanup.push(async () => { await Promise.all(stores.map(store => store.close())); });
    await Promise.all(stores.map(store => store.init()));
    await stores[0]!.write('team-a', 'alice', 'bot:bot-a', [], () => ({ upsert: Array.from({ length: BOT_MEMORY_LIMIT - 2 }, () => row()), result: undefined }));
    const services = stores.map(store => new PersonalMemories(store, bots));
    const results = await Promise.allSettled(services.flatMap(memories => [memories.create(alice, { scope: 'bot:bot-a', text: '并发一' }), memories.create(alice, { scope: 'bot:bot-a', text: '并发二' })]));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
    expect((await services[1]!.page(alice, 'bot:bot-a')).activeCount).toBe(BOT_MEMORY_LIMIT);

    const memories = services[0]!;
    const first = await memories.create(alice, { scope: 'person:alice', text: 'SECRET-PREFERENCE 喜欢先看结论' });
    const second = await memories.revise(alice, first.id, { text: 'SECRET-PREFERENCE 喜欢先看结论再看数据' });
    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    const stored = await raw.query<{ id: string; status: string; state: unknown }>("SELECT id, status, state FROM aeeis_personal_memories WHERE scope_ref='person:alice' ORDER BY updated_at, id");
    expect(stored.rows.map(item => item.status).sort()).toEqual(['active', 'superseded']);
    expect(JSON.stringify(stored.rows)).not.toContain('SECRET-PREFERENCE');
    expect((await memories.summary(alice)).content).toContain('再看数据');
    expect((await memories.page(alice, 'person:alice')).memories.map(item => item.id)).toEqual([second.id, first.id]);
  });

  it.skipIf(!databaseUrl)('keeps each tenant to its own rows under row-level security', async () => {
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
    const store = new PostgresPersonalMemoryStore(appUrl.toString());
    cleanup.push(() => store.close());
    await store.init();
    const owner = new pg.Pool({ connectionString: db.url }); cleanup.push(() => owner.end());
    expect((await applyRowLevelSecurity(owner, role)).secured).toContain('aeeis_personal_memories');
    const memories = new PersonalMemories(store, bots);
    const mine = await withTenantScope('team-a', () => memories.create(alice, { scope: 'person:alice', text: '只在 team-a' }));
    expect(await withTenantScope('team-b', () => store.list('team-a', 'alice', ['person:alice']))).toEqual([]);
    expect(await withTenantScope('team-b', () => store.get('team-a', 'alice', mine.id))).toBeUndefined();
    await expect(withTenantScope('team-b', () => store.write('team-a', 'alice', 'person:alice', [], () => ({ upsert: [row({ scopeRef: 'person:alice' })], result: undefined })))).rejects.toThrow(/row-level security/);
    expect((await withTenantScope('team-a', () => memories.page(alice, 'person:alice'))).activeCount).toBe(1);
  });
});
