import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialVault, PostgresCredentialStore, vaultCipher } from '../src/credential-vault.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });
const alice = { owner: 'alice', tenantId: 'team-a' };
const PASSWORD = 'PG-Secret-Value-123';

describe('PostgreSQL credential vault (credential vault design §3, §4)', () => {
  it.skipIf(!databaseUrl)('seals records and values with the vault key, and revokes in the same write', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const master = randomBytes(32);
    const keys = PostgresCredentialStore.keyStore(db.url);
    cleanup.push(() => keys.close());
    const store = new PostgresCredentialStore(db.url, vaultCipher(master, keys.keys));
    cleanup.push(() => store.close());
    await store.init();
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'] });
    const created = await vault.create(alice, { label: 'SECRET-LABEL GitHub', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD });
    const run = { tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice' };
    await vault.grant(alice, created.id, run, 'lasting');
    expect(await vault.check(run, created.id)).toEqual({ ok: true, via: 'lasting' });

    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    const rows = JSON.stringify((await raw.query('SELECT * FROM aeeis_credentials')).rows);
    for (const plain of [PASSWORD, 'alice@example.com', 'SECRET-LABEL']) expect(rows).not.toContain(plain);
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_vault_keys')).rows[0].n).toBe(1);

    // A second process with the same key reads it; one with another key cannot.
    const other = new PostgresCredentialStore(db.url, vaultCipher(randomBytes(32), keys.keys));
    cleanup.push(() => other.close());
    await expect(other.get('team-a', created.id)).rejects.toThrow();
    const same = new PostgresCredentialStore(db.url, vaultCipher(master, keys.keys));
    cleanup.push(() => same.close());
    expect((await same.secret('team-a', created.id))?.secret.password).toBe(PASSWORD);

    await vault.update(alice, created.id, { origins: ['https://gitlab.com'] });
    expect((await vault.grants(alice, created.id)).every(grant => grant.revokedAt)).toBe(true);
    expect(await vault.check(run, created.id)).toMatchObject({ ok: false, needsApproval: true });
    await vault.remove(alice, created.id);
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_grants')).rows[0].n).toBe(0);
    expect((await store.uses('team-a', created.id, 10)).map(use => use.action)).toEqual(['delete', 'update', 'grant', 'create']);
  });

  it.skipIf(!databaseUrl)('drops saved logins on a password change, purges uses of deleted credentials, and rewraps vault keys', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const oldMaster = randomBytes(32), newMaster = randomBytes(32);
    const keys = PostgresCredentialStore.keyStore(db.url);
    cleanup.push(() => keys.close());
    const store = new PostgresCredentialStore(db.url, vaultCipher(oldMaster, keys.keys));
    cleanup.push(() => store.close());
    await store.init();
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'] });
    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    const kept = await vault.create(alice, { label: 'GitHub', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD });
    const saveLogin = () => raw.query("INSERT INTO aeeis_credential_sessions(tenant_id, credential_id, origin, sealed_state, created_at) VALUES('team-a',$1,'https://github.com','x',now()) ON CONFLICT DO NOTHING", [kept.id]);
    const sessions = async () => (await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_sessions')).rows[0].n as number;
    await saveLogin();
    await vault.update(alice, kept.id, { label: '改个名字' });
    expect(await sessions()).toBe(1);
    await vault.update(alice, kept.id, { password: 'Changed-Pa55word' });
    expect(await sessions()).toBe(0);

    // A credential deleted before the removal: its uses carry the owner and go too.
    const gone = await vault.create(alice, { label: '旧的', origins: ['https://gitlab.com'], username: 'alice@example.com', password: PASSWORD });
    await vault.remove(alice, gone.id);
    expect(await vault.purgePerson(alice, 10)).toBe(1);
    expect(await vault.purgePerson(alice, 10)).toBe(2);
    expect(await vault.purgePerson(alice, 10)).toBe(0);
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_uses')).rows[0].n).toBe(0);

    // Rotation: rewrap with the new master, after which the new master alone opens what the old one sealed.
    const sealed = await vault.create(alice, { label: '轮换', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD });
    expect(await vaultCipher(newMaster, keys.keys, [oldMaster]).rewrap()).toMatchObject({ rewrapped: 1 });
    const rotated = new PostgresCredentialStore(db.url, vaultCipher(newMaster, keys.keys));
    cleanup.push(() => rotated.close());
    expect((await rotated.secret('team-a', sealed.id))?.secret.password).toBe(PASSWORD);
  });

  it.skipIf(!databaseUrl)('seals saved logins under the version, and counts password fills across Runs under the lock (§5.2, §5.4)', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const keys = PostgresCredentialStore.keyStore(db.url);
    cleanup.push(() => keys.close());
    const store = new PostgresCredentialStore(db.url, vaultCipher(randomBytes(32), keys.keys));
    cleanup.push(() => store.close());
    await store.init();
    let clock = Date.parse('2026-12-07T10:00:00Z');
    let told = 0;
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'], now: () => new Date(clock), notifyOwner: async () => { told += 1; } });
    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    const created = await vault.create(alice, { label: 'GitHub', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD, policy: { approval: 'auto' } });
    const run = (runId: string) => ({ tenantId: 'team-a', runId, botId: 'bot-a', botOwner: 'alice', requester: 'alice' });
    const session = { origin: 'https://github.com', state: { cookies: [{ name: 's', value: 'COOKIE-AT-REST', domain: 'github.com', expires: -1 }], origins: [] }, savedAt: new Date(clock).toISOString() };

    expect(await vault.saveSessionForHost(run('run-1'), created.id, 1, session)).toEqual({ ok: true });
    expect(JSON.stringify((await raw.query('SELECT * FROM aeeis_credential_sessions')).rows)).not.toContain('COOKIE-AT-REST');
    expect(await vault.openForHost(run('run-2'), created.id)).toMatchObject({ ok: true, session: { state: { cookies: [{ value: 'COOKIE-AT-REST' }] } } });
    // A login sealed under the old password's version never opens under the new one, even if its row came back.
    const old = (await raw.query('SELECT * FROM aeeis_credential_sessions')).rows[0];
    await vault.update(alice, created.id, { password: 'Changed-Pa55word' });
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_sessions')).rows[0].n).toBe(0);
    await raw.query('INSERT INTO aeeis_credential_sessions(tenant_id, credential_id, origin, sealed_state, created_at, expires_at) VALUES($1,$2,$3,$4,$5,$6)', [old.tenant_id, old.credential_id, old.origin, old.sealed_state, old.created_at, old.expires_at]);
    expect(await store.loadSession('team-a', created.id, new Date(clock).toISOString())).toBeUndefined();
    const PASSWORD2 = 'Changed-Pa55word';

    // Ten Runs at once: exactly five password fills get through, and the owner hears of the refusals exactly once.
    const results = await Promise.all(Array.from({ length: 10 }, (_, n) => vault.fillForHost(run(`run-${n}`), created.id, 'password', 'https://github.com/login')));
    expect(results.filter(result => result.ok)).toHaveLength(5);
    expect(results.filter(result => !result.ok && result.limited)).toHaveLength(5);
    expect(told).toBe(1);
    const counted = await raw.query("SELECT state->>'action' AS action, count(*)::int AS n FROM aeeis_credential_uses WHERE state->>'field' = 'password' GROUP BY 1 ORDER BY 1");
    expect(counted.rows).toEqual([{ action: 'fill', n: 5 }, { action: 'fill_denied', n: 5 }]);
    clock += 61 * 60_000;
    expect(await vault.fillForHost(run('run-later'), created.id, 'password', 'https://github.com/login')).toEqual({ ok: true, value: PASSWORD2 });

    await vault.remove(alice, created.id);
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_sessions')).rows[0].n).toBe(0);
  });

  it.skipIf(!databaseUrl)('keeps a group’s credentials apart from a person’s, and deletes them with the group (§7.2)', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const keys = PostgresCredentialStore.keyStore(db.url);
    cleanup.push(() => keys.close());
    const store = new PostgresCredentialStore(db.url, vaultCipher(randomBytes(32), keys.keys));
    cleanup.push(() => store.close());
    await store.init();
    // The group and a person share an id on purpose: the owner's kind keeps them apart.
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'], groupRoom: async () => ({ title: '群', owner: 'alice', active: true, people: [], bots: [{ id: 'bot-a', name: 'A' }] }) });
    const value = { label: 'GitHub', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD };
    const own = await vault.create(alice, value);
    const shared = await vault.createInRoom(alice, 'alice', value);
    const gone = await vault.createInRoom(alice, 'room-2', value);
    await vault.remove(alice, gone.id);
    expect((await vault.list(alice)).map(item => item.id)).toEqual([own.id]);
    expect((await vault.listRoom(alice, 'alice')).credentials.map(item => item.id)).toEqual([shared.id]);
    expect(await store.roomsWithCredentials('team-a')).toEqual(['alice']);
    const run = { tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice', roomId: 'alice' };
    await vault.grant(alice, shared.id, run, 'lasting');
    expect(await vault.check(run, shared.id)).toEqual({ ok: true, via: 'lasting' });
    // §7.3: what a Bot signs up for in the group is the group's too, and goes with it.
    const joined = await vault.signUpForHost(run, { label: '群号', username: 'bot@example.org', origin: 'https://signup.example.com/join' });
    if (!joined.ok) throw new Error(joined.reason);
    expect(await vault.signedUpForHost(run, joined.credential.id, { origin: 'https://signup.example.com/home' })).toMatchObject({ ok: true });
    expect(await vault.check({ ...run, runId: 'run-2' }, joined.credential.id)).toEqual({ ok: true, via: 'lasting' });
    expect((await vault.list(alice)).map(item => item.id)).toEqual([own.id]);
    expect((await vault.listRoom(alice, 'alice')).credentials).toHaveLength(2);
    expect(await vault.purgeRooms('team-b', ['alice', 'room-2'], 10)).toBe(0);
    expect(await vault.purgeRooms('team-a', [], 10)).toBe(0);
    let steps = 0;
    while (await vault.purgeRooms('team-a', ['alice', 'room-2', 'room-none'], 10)) if (++steps > 5) throw new Error('never done');
    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    expect((await raw.query("SELECT count(*)::int AS n FROM aeeis_credential_uses WHERE owner_kind='channel'")).rows[0].n).toBe(0);
    expect((await raw.query('SELECT count(*)::int AS n FROM aeeis_credential_grants')).rows[0].n).toBe(0);
    expect((await vault.list(alice)).map(item => item.id)).toEqual([own.id]);
  });
});
