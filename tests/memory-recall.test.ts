import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest, ModelResponse } from '../src/runtime/model.js';
import { InMemoryMemoryUsageStore, JsonMemoryUsageStore, PostgresMemoryUsageStore } from '../src/memory-usage.js';
import { isolatedPostgres } from './support/postgres.js';
import {
  InMemoryPersonalMemoryStore, MEMORY_RECALL_CALLS_PER_TASK, PersonalMemories, matchMemories, recallRank, recallTerms, selectMemorySummary, type PersonalMemory,
} from '../src/personal-memories.js';

// Stage 5c-1 of docs/design/2026-12-02-memory.md §12: memory.recall in a Run, and when a memory was used.
const alice = { owner: 'alice', tenantId: 'team-a' };
const now = Date.parse('2026-12-04T08:00:00Z');
let seq = 0;
function row(extra: Partial<PersonalMemory>): PersonalMemory {
  const id = `mem_00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  return { schemaVersion: 1, tenantId: 'team-a', owner: 'alice', id, rootId: id, version: 1, scopeRef: 'person:alice', status: 'active', kind: 'fact', text: '一条记忆', priority: 'normal', audience: 'owner', sourceRefs: [], useCount: 0, proposedBy: { kind: 'person', id: 'alice' }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...extra };
}
function world(owned: string[] = ['bot-a']) {
  const store = new InMemoryPersonalMemoryStore();
  const usage = new InMemoryMemoryUsageStore();
  const memories = new PersonalMemories(store, { ownedBotIds: async scope => (scope.owner === 'alice' ? owned : []) }, () => now);
  memories.usage = usage;
  const put = async (rows: PersonalMemory[]) => {
    for (const ref of [...new Set(rows.map(item => item.scopeRef))]) await store.write('team-a', 'alice', ref, [], () => ({ upsert: rows.filter(item => item.scopeRef === ref), result: undefined }));
  };
  return { store, usage, memories, put };
}

describe('finding memories by words', () => {
  it('splits Chinese into neighbouring pairs and keeps Latin words whole', () => {
    expect(recallTerms('周报格式')).toEqual(['周报', '报格', '格式']);
    expect(recallTerms('npm test 用 vitest')).toEqual(['npm', 'test', '用', 'vitest']);
    expect(recallTerms('  ，。 ')).toEqual([]);
  });
  it('ranks by how many words matched, then in summary order', () => {
    const weekly = row({ text: '周报每周五发给团队' }), format = row({ text: '周报的格式先写结论', updatedAt: '2026-12-03T00:00:00.000Z' }), other = row({ text: '喜欢表格' });
    expect(matchMemories([weekly, format, other], '周报格式').map(item => item.text)).toEqual(['周报的格式先写结论', '周报每周五发给团队']);
    expect(matchMemories([weekly, other], '完全无关')).toEqual([]);
  });
});

describe('ranking by recall, not by being in a summary (§12.3, §12.9 decision 2)', () => {
  it('puts memories recall found in the last 90 days first, the most found first', () => {
    const newest = row({ text: 'A'.repeat(40), updatedAt: '2026-12-03T00:00:00.000Z' });
    const found = row({ text: 'B'.repeat(40), updatedAt: '2026-11-01T00:00:00.000Z' });
    const stale = row({ text: 'C'.repeat(40), updatedAt: '2026-11-02T00:00:00.000Z' });
    const usage = new Map([
      [found.id, { memoryId: found.id, recallCount: 2, lastRecalledAt: '2026-12-01T00:00:00.000Z' }],
      // Found long ago: no longer lifts it.
      [stale.id, { memoryId: stale.id, recallCount: 9, lastRecalledAt: '2026-08-01T00:00:00.000Z' }],
      // Only ever in a summary: does not count.
      [newest.id, { memoryId: newest.id, recallCount: 0, lastSelectedAt: '2026-12-03T00:00:00.000Z' }],
    ]);
    const picked = selectMemorySummary([newest, found, stale], [], 40, recallRank(usage, now));
    expect(picked.selected.map(item => item.id)).toEqual([found.id, newest.id]);
    expect(picked.omitted.map(item => item.id)).toEqual([stale.id]);
    // Without use, the newest confirmed come first as before.
    expect(selectMemorySummary([newest, found, stale], [], 40).selected.map(item => item.id)).toEqual([newest.id, stale.id]);
  });
});

describe('memory.recall in the memory service (§12.2)', () => {
  it('searches only the ids the Run could use, leaves out a retracted one, counts what is already in the summary, and records the hits', async () => {
    const w = world();
    const inSummary = row({ text: '周报每周五发' }), omitted = row({ text: '周报先写结论再写细节' }), later = row({ text: '周报抄送老板' });
    const retracted = row({ text: '周报用英文写', status: 'retracted' }), botOwn = row({ scopeRef: 'bot:bot-a', text: '这个 Bot 写周报用表格' });
    await w.put([inSummary, omitted, later, retracted, botOwn]);
    const found = await w.memories.recall(alice, { allowed: [inSummary.id, omitted.id, retracted.id, botOwn.id], inSummary: [inSummary.id], query: '周报', limit: 5 });
    expect(found.results.map(item => item.text).sort()).toEqual(['周报先写结论再写细节', '这个 Bot 写周报用表格'].sort());
    expect(found.results.find(item => item.text.startsWith('这个'))).toMatchObject({ from: 'bot', kind: 'fact' });
    expect(found.alreadyInSummary).toBe(1);
    // Not allowed (confirmed after the Run started): never returned.
    expect(JSON.stringify(found)).not.toContain('抄送老板');
    const page = await w.memories.page(alice, 'person:alice');
    expect(page.memories.find(item => item.id === omitted.id)).toMatchObject({ useCount: 1, lastRecalledAt: '2026-12-04T08:00:00.000Z' });
    expect(page.memories.find(item => item.id === inSummary.id)).toMatchObject({ useCount: 0 });
    expect(page.memories.find(item => item.id === inSummary.id)!.lastRecalledAt).toBeUndefined();
  });
  it('records what went into a summary without changing the memory, and an edit starts from zero', async () => {
    const w = world();
    const created = await w.memories.create(alice, { scope: 'person:alice', text: '周报每周五发' });
    await w.memories.recordSelected(alice, [created.id]);
    expect((await w.memories.page(alice, 'person:alice')).memories[0]).toMatchObject({ id: created.id, version: 1, lastSelectedAt: '2026-12-04T08:00:00.000Z', lastUsedAt: '2026-12-04T08:00:00.000Z', useCount: 0 });
    const revised = await w.memories.revise(alice, created.id, { text: '周报每周四发' });
    const fresh = (await w.memories.page(alice, 'person:alice')).memories.find(item => item.id === revised.id)!;
    expect(fresh.lastSelectedAt).toBeUndefined();
    expect(fresh.lastUsedAt).toBeUndefined();
  });
  it('keeps working when the usage store cannot be read', async () => {
    const w = world();
    vi.spyOn(w.usage, 'list').mockRejectedValue(new Error('usage down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await w.memories.create(alice, { scope: 'person:alice', text: '周报每周五发' });
      expect((await w.memories.page(alice, 'person:alice')).activeCount).toBe(1);
      expect((await w.memories.summary(alice)).selected).toHaveLength(1);
    } finally { errors.mockRestore(); }
  });
});

describe('the usage store', () => {
  it('keeps a JSON file across restarts and forgets one person on removal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-memory-usage-'));
    try {
      const path = join(directory, 'usage.json');
      const first = new JsonMemoryUsageStore(path); await first.init();
      await first.selected(alice, ['mem_a', 'mem_a'], '2026-12-04T08:00:00.000Z');
      await first.recalled(alice, ['mem_a'], '2026-12-04T09:00:00.000Z');
      await first.recalled({ owner: 'bob', tenantId: 'team-a' }, ['mem_b'], '2026-12-04T09:00:00.000Z');
      const reopened = new JsonMemoryUsageStore(path); await reopened.init();
      expect((await reopened.list(alice)).get('mem_a')).toEqual({ memoryId: 'mem_a', lastSelectedAt: '2026-12-04T08:00:00.000Z', lastRecalledAt: '2026-12-04T09:00:00.000Z', recallCount: 1 });
      expect(await reopened.purgePerson!({ owner: 'alice', tenantId: 'team-a' }, 100)).toBe(1);
      expect((await reopened.list(alice)).size).toBe(0);
      expect((await reopened.list({ owner: 'bob', tenantId: 'team-a' })).size).toBe(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });
describe('the usage table in PostgreSQL', () => {
  it.skipIf(!databaseUrl)('keeps the latest times, counts each recall, keeps people apart and forgets one person', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const first = new PostgresMemoryUsageStore(db.url), second = new PostgresMemoryUsageStore(db.url);
    cleanup.push(() => first.close(), () => second.close());
    await first.init(); await second.init();
    const bob = { owner: 'bob', tenantId: 'team-a' }, otherAlice = { owner: 'alice', tenantId: 'team-b' };
    await first.selected(alice, ['mem_a', 'mem_a'], '2026-12-04T08:00:00.000Z');
    await second.selected(alice, ['mem_a'], '2026-12-03T08:00:00.000Z');
    await Promise.all([first.recalled(alice, ['mem_a', 'mem_b'], '2026-12-04T09:00:00.000Z'), second.recalled(alice, ['mem_a'], '2026-12-04T07:00:00.000Z')]);
    await first.recalled(bob, ['mem_a'], '2026-12-04T09:00:00.000Z');
    await first.recalled(otherAlice, ['mem_a'], '2026-12-04T09:00:00.000Z');
    const uses = await second.list(alice);
    expect(uses.get('mem_a')).toEqual({ memoryId: 'mem_a', lastSelectedAt: '2026-12-04T08:00:00.000Z', lastRecalledAt: '2026-12-04T09:00:00.000Z', recallCount: 2 });
    expect(uses.get('mem_b')).toEqual({ memoryId: 'mem_b', lastRecalledAt: '2026-12-04T09:00:00.000Z', recallCount: 1 });
    await second.reviewed(alice, ['mem_b'], '2026-12-04T10:00:00.000Z');
    await first.reviewed(alice, ['mem_b'], '2026-12-01T10:00:00.000Z');
    expect((await first.list(alice)).get('mem_b')).toMatchObject({ reviewedAt: '2026-12-04T10:00:00.000Z', recallCount: 1 });
    expect(await first.purgePerson!(alice, 100)).toBe(2);
    expect((await first.list(alice)).size).toBe(0);
    expect((await first.list(bob)).size).toBe(1);
    expect((await first.list(otherAlice)).size).toBe(1);
  });
});

describe('memory.recall in a Run (§12.2, §12.8)', () => {
  const usage = { inputTokens: 13, outputTokens: 7 };
  const pin = { model: 'fixture-pinned-model', endpoint: 'http://localhost', promptVersion: 'test' };
  async function run(options: { memory: boolean; execute: (request: ModelRequest, count: number) => unknown }) {
    const w = world();
    // More than fits in 2000 tokens: the oldest are left out of the summary and only recall can find them.
    const filler = Array.from({ length: 30 }, (_, index) => row({ text: `日常记录第${index}条：${'这是一段用来占位的说明文字'.repeat(8)}`, updatedAt: `2026-12-02T00:00:${String(index).padStart(2, '0')}.000Z` }));
    // Longer than any gap the fillers leave, so it is left out.
    const hidden = row({ text: `主人的周报一律先写结论${'，并且附上每个数字的来源'.repeat(20)}`, updatedAt: '2026-10-01T00:00:00.000Z' });
    await w.put([...filler, hidden]);
    const repository = new InMemoryRunRepository();
    let count = 0;
    const executors: ModelRequest[] = [];
    const complete = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Write', nodes: [{ id: 'work', title: 'Work', instruction: 'Write the weekly report.', dependsOn: [] }] }, usage };
      if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Checked.' }, usage };
      executors.push(request);
      return { value: await options.execute(request, ++count), usage };
    });
    const engine = new AgentEngine(repository, { model: { pin, complete }, personalMemory: w.memories });
    const created = await engine.create({ goal: '写周报', maxModelCalls: 20, ...(options.memory ? { personalMemory: {} } : {}) } as never, 'alice', 'team-a');
    await engine.advance(created.id);
    const planned = await repository.get(created.id, alice);
    await engine.command(created.id, 'approve', { planHash: planned.plans[0]!.hash, planVersion: 1 }, alice);
    for (let index = 0; index < 30; index++) {
      const status = await engine.advance(created.id);
      if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(status)) break;
    }
    return { w, hidden, result: await repository.get(created.id, alice), executors };
  }
  // A Run with memory has its summary as a source, so the finish cites it, as a real executor would.
  const finish = (request: ModelRequest) => ({ type: 'finish', title: '周报', content: '周报：先写结论。', evidenceRefs: [...new Set(JSON.stringify(request.input).match(/source_[0-9a-f-]{36}/g) ?? [])].slice(0, 1) });

  it('finds a memory left out of the summary, as untrusted background, and records it', async () => {
    const f = await run({ memory: true, execute: (request, count) => (count === 1 ? { type: 'tool', tool: 'memory.recall', argument: '周报 结论', limit: 3 } : finish(request)) });
    expect(f.result.status, f.result.error).toBe('succeeded');
    expect(f.result.context.personalMemory!.omitted.map(item => item.id)).toContain(f.hidden.id);
    expect(f.executors[0]!.system).toContain('memory.recall');
    const observation = f.result.steps[0]!.observations.find(item => item.tool === 'memory.recall')!;
    expect(observation.result).toMatchObject({ untrusted: true, results: [{ memoryId: f.hidden.id, from: 'the owner\'s memory', kind: 'fact', text: f.hidden.text }] });
    // The second call saw the result.
    expect(JSON.stringify(f.executors[1]!.input)).toContain('主人的周报一律先写结论');
    expect(f.result.events.find(item => item.type === 'memory.recalled')!.data).toMatchObject({ taskId: 'work', count: 1 });
    // Not citable evidence.
    expect(f.result.artifacts[0]!.evidenceRefs).not.toContain(f.hidden.id);
    const uses = await f.w.usage.list(alice);
    expect(uses.get(f.hidden.id)).toMatchObject({ recallCount: 1 });
    // What went into the summary was recorded as selected.
    const selected = f.result.context.personalMemory!.selected.map(item => item.id);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every(id => uses.get(id)?.lastSelectedAt)).toBe(true);
  });

  it(`stops after ${MEMORY_RECALL_CALLS_PER_TASK} calls in a task, saying so, without reading`, async () => {
    const f = await run({ memory: true, execute: (request, count) => (count <= MEMORY_RECALL_CALLS_PER_TASK + 1 ? { type: 'tool', tool: 'memory.recall', argument: `日常 ${count}` } : finish(request)) });
    expect(f.result.status, f.result.error).toBe('succeeded');
    const calls = f.result.steps[0]!.observations.filter(item => item.tool === 'memory.recall');
    expect(calls).toHaveLength(MEMORY_RECALL_CALLS_PER_TASK + 1);
    expect(calls.at(-1)!.result).toMatchObject({ error: { recoverable: true, errorCode: 'memory_recall_limit' } });
  });

  it('is not offered in a Run without memory, and reads nothing if called anyway', async () => {
    const f = await run({ memory: false, execute: (request, count) => (count === 1 ? { type: 'tool', tool: 'memory.recall', argument: '周报' } : finish(request)) });
    expect(f.result.status, f.result.error).toBe('succeeded');
    expect(f.executors[0]!.system).not.toContain('memory.recall');
    expect(f.result.steps[0]!.observations.find(item => item.tool === 'memory.recall')!.result).toMatchObject({ error: { recoverable: true, errorCode: 'memory_unavailable' } });
    expect(JSON.stringify(f.result.steps)).not.toContain('主人的周报一律先写结论');
    expect((await f.w.usage.list(alice)).size).toBe(0);
  });
});
