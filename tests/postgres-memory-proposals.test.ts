import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRowLevelSecurity } from '../src/adapters/postgres-pool.js';
import { CHAT_QUIET_MS, PostgresMemoryProposalQueue } from '../src/memory-proposals.js';
import { isolatedPostgres } from './support/postgres.js';

// Stage 5b: the proposal queue in PostgreSQL. Two processes never take the same item, a chat touched while its
// proposal runs waits again, and the rows hold ids and times only.
const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });
const START = Date.parse('2026-12-03T08:00:00Z');
const at = (ms: number) => new Date(START + ms).toISOString();

describe('PostgreSQL memory proposal queue (memory design stage 5b)', () => {
  it.skipIf(!databaseUrl)('queues a Run once, leases each item to one process, and keeps a touched chat waiting', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const queues = [new PostgresMemoryProposalQueue(db.url), new PostgresMemoryProposalQueue(db.url)];
    cleanup.push(async () => { await Promise.all(queues.map(queue => queue.close())); });
    await Promise.all(queues.map(queue => queue.init()));
    const [one, two] = queues as [PostgresMemoryProposalQueue, PostgresMemoryProposalQueue];
    await one.addRun({ tenantId: 'team-a', owner: 'alice', runId: 'run-1', conversationId: 'chat-a' }, at(0));
    await two.addRun({ tenantId: 'team-a', owner: 'alice', runId: 'run-1', conversationId: 'chat-a' }, at(0));
    await one.touchChat({ tenantId: 'team-a', owner: 'alice', conversationId: 'chat-a', messageId: 'm1' }, at(0));
    const [first, second] = await Promise.all([one.claim(at(1), 5), two.claim(at(1), 5)]);
    expect([...first!, ...second!].map(entry => entry.key)).toEqual(['run:run-1']);
    await one.finish([...first!, ...second!][0]!, undefined, at(2));
    expect(await one.claim(at(CHAT_QUIET_MS + 1), 5)).toEqual([expect.objectContaining({ key: 'chat:chat-a', upTo: 'm1', state: 'running' })]);
    const [chat] = await two.claim(at(CHAT_QUIET_MS * 3), 5);
    expect(chat).toBeDefined();
    await one.touchChat({ tenantId: 'team-a', owner: 'alice', conversationId: 'chat-a', messageId: 'm2' }, at(CHAT_QUIET_MS * 3));
    await two.finish(chat!, 'm1', at(CHAT_QUIET_MS * 3));
    expect(await one.claim(at(CHAT_QUIET_MS * 5), 5)).toEqual([expect.objectContaining({ key: 'chat:chat-a', upTo: 'm2', doneUpTo: 'm1' })]);

    // Tenant row-level security applies, and the table holds ids and times only.
    const pool = new pg.Pool({ connectionString: db.url });
    cleanup.push(() => pool.end());
    expect((await applyRowLevelSecurity(pool)).secured).toContain('aeeis_memory_proposals');
    const columns = (await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name='aeeis_memory_proposals' ORDER BY column_name")).rows.map(row => row.column_name);
    expect(columns).toEqual(['conversation_id', 'done_up_to', 'due_at', 'key', 'lease_until', 'owner', 'run_id', 'state', 'tenant_id', 'up_to', 'updated_at']);
  });
});
