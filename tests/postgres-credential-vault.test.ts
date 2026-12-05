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
});
