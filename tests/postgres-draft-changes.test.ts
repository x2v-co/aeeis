import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { backfillBatch, plaintextCounts } from '../src/content-backfill.js';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption } from '../src/content-encryption.js';
import { PostgresDraftChangeStore } from '../src/draft-changes.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const scope = { owner: 'alice', tenantId: 'team-a' };
const row = (id: string, at: string) => ({ id, runId: 'run_1', ...scope, draft: 0, source: 's', instruction: '短一点', text: '不该明文出现的稿', createdAt: at });
afterEach(() => configureContentEncryption(undefined));

describe('Postgres draft changes', () => {
  it.skipIf(!databaseUrl)('seals the words, seals older plain rows later, and keeps each person apart', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    const pool = new pg.Pool({ connectionString: db.url }), store = new PostgresDraftChangeStore(db.url);
    try {
      await store.init(); await store.init();
      const early = row('draft_change_a', '2026-12-22T00:00:00.000Z'), late = row('draft_change_b', '2026-12-22T01:00:00.000Z');
      await store.add(early);
      configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore()));
      await store.add(late);
      expect((await plaintextCounts(pool))['aeeis_draft_changes.state']).toBe(1);
      expect(await backfillBatch(pool)).toBe(1);
      const stored = await pool.query('SELECT state FROM aeeis_draft_changes');
      expect(JSON.stringify(stored.rows)).not.toContain('不该明文');
      expect(await store.list('run_1', scope)).toEqual([early, late]);
      expect(await store.list('run_1', { ...scope, owner: 'bob' })).toEqual([]);
      expect(await store.list('run_1', { ...scope, tenantId: 'team-b' })).toEqual([]);
      expect(await store.purgePerson(scope, 10)).toBe(2);
    } finally { await store.close(); await pool.end(); await db.close(); }
  });
});
