import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FileConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryRoutineStore, type Routine } from '../src/routines.js';
import { buildApp } from '../src/runtime/http.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const hour = 3_600_000, ago = (hours: number) => new Date(Date.now() - hours * hour).toISOString();
const routine = (id: string, name: string, extra: Partial<Routine> = {}): Routine => ({
  schemaVersion: 'routine/1', id: `routine_${id.repeat(8)}-0000-4000-8000-000000000000`, owner: 'alice', tenantId: 'team-a', agentId: 'aeeis', name, prompt: '写', trigger: { kind: 'schedule', calendar: { frequency: 'daily', timeZone: 'Asia/Singapore', time: '09:00' } },
  executionReview: 'yolo', status: 'active', webhookEnabled: false, nextDueAt: new Date(Date.now() + hour).toISOString(), revision: 0, createdAt: ago(99), updatedAt: ago(99), ...extra,
});

it('lists a stuck routine for its owner and pushes it once under one key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aeeis-routine-problems-'));
  const store = new FileConversationStore(directory); await store.init();
  const routines = new InMemoryRoutineStore();
  const app = buildApp({ repository: new InMemoryRunRepository(), conversationStore: store, routines,
    principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] } } });
  cleanup.push(async () => { await app.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  const late = routine('a', '每日出稿', { pendingDueAt: ago(50), pendingMissed: 1, lastRunId: 'run_old' }), lost = routine('b', '情报简报'), fine = routine('c', '周报');
  for (const item of [late, lost, fine]) await routines.create(item);
  await routines.addDelivery({ schemaVersion: 'routine-delivery/1', routineId: lost.id, deliveryId: 'schedule:one', owner: 'alice', tenantId: 'team-a', kind: 'schedule', scheduledFor: ago(3), receivedAt: ago(3), state: 'failed', attempts: 5, error: 'registry unreachable' });

  const listed = async (who: string) => (await app.inject({ method: 'GET', url: '/api/routines', headers: { authorization: `Bearer ${who}` } })).json().routines as Array<{ name: string; problem?: { kind: string } }>;
  expect(Object.fromEntries((await listed('alice')).map(item => [item.name, item.problem?.kind]))).toEqual({ 每日出稿: 'late', 情报简报: 'start_failed', 周报: undefined });
  expect(await listed('bob')).toEqual([]);

  const push = async (owner: string) => (await app.aeeisPushMessages!({ owner, tenantId: 'team-a' })).filter(message => message.kind === 'routine');
  const messages = await push('alice');
  expect(messages.map(({ title, body, url }) => ({ title, body, url })).sort((a, b) => a.title.localeCompare(b.title))).toEqual([
    { title: '例程没有按时开始：每日出稿', body: '上一次还没做完，已经错过 2 次。打开看看它停在哪里。', url: '/runs/run_old' },
    { title: '例程这次没能开始：情报简报', body: '试了 5 次都没有开始：registry unreachable', url: '/' },
  ].sort((a, b) => a.title.localeCompare(b.title)));
  expect((await push('alice')).map(message => message.key)).toEqual(messages.map(message => message.key));
  expect(await push('bob')).toEqual([]);
});
