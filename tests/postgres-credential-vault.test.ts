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
    expect((await store.uses('team-a', created.id, 10)).map(use => use.action)).toEqual(['delete', 'use_denied', 'update', 'grant', 'create']);
  });
});
