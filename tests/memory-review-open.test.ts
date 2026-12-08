import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTaskBoardStore } from '../src/adapters/task-board-store.js';
import { InMemoryBotDialogueStore } from '../src/bot-dialogues.js';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryOwnedBotStore, type OwnedBot } from '../src/owned-bots.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { buildApp } from '../src/runtime/http.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { InMemoryRoutineStore } from '../src/routines.js';
import { InMemoryTenantMemberStore, TenantMembers } from '../src/tenant-members.js';
import { InMemoryOpenBotUsageStore } from '../src/open-bots.js';
import { InMemoryMemoryUsageStore } from '../src/memory-usage.js';
import { InMemoryPersonalMemoryStore, OPEN_MEMORY_TOKENS, PersonalMemories, type PersonalMemory } from '../src/personal-memories.js';
import { withoutPersonalMemory, withoutWorkingMemoryPayloads } from '../src/runtime/run-debug.js';
import type { AgentRun } from '../src/runtime/contracts.js';

// Stage 5c-2 of docs/design/2026-12-02-memory.md §12: review of memories not used for long, and 「开放时也可用」.
const alice = { owner: 'alice', tenantId: 'team-a' };
const bob = { owner: 'bob', tenantId: 'team-a' };
const DAY = 86_400_000;
const now = Date.parse('2026-12-04T08:00:00Z');
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function world(clock = { at: now }) {
  const store = new InMemoryPersonalMemoryStore();
  const usage = new InMemoryMemoryUsageStore();
  const memories = new PersonalMemories(store, { ownedBotIds: async scope => (scope.owner === 'alice' ? ['bot-a'] : []) }, () => clock.at);
  memories.usage = usage;
  return { store, usage, memories, clock };
}
const ago = (days: number) => now - days * DAY;

describe('「很久没用了」 (§12.4)', () => {
  it('marks a confirmed memory nobody used or kept for 90 days, never a pinned or a recent one', async () => {
    const clock = { at: ago(120) };
    const w = world(clock);
    const old = await w.memories.create(alice, { scope: 'person:alice', text: '旧的：周报用表格' });
    const pinned = await w.memories.create(alice, { scope: 'person:alice', text: '旧的但置顶：先写结论', pinned: true });
    const inSummary = await w.memories.create(alice, { scope: 'person:alice', text: '旧的但最近进过 Run' });
    const recalled = await w.memories.create(alice, { scope: 'bot:bot-a', text: 'Bot 旧的但最近被查到' });
    const botOld = await w.memories.create(alice, { scope: 'bot:bot-a', text: 'Bot 旧的做法' });
    clock.at = ago(40);
    const fresh = await w.memories.create(alice, { scope: 'person:alice', text: '40 天前才记的' });
    clock.at = now;
    await w.usage.selected(alice, [inSummary.id], new Date(ago(10)).toISOString());
    await w.usage.recalled(alice, [recalled.id], new Date(ago(89)).toISOString());
    // Used long ago only: still stale.
    await w.usage.selected(alice, [old.id], new Date(ago(100)).toISOString());
    const person = await w.memories.page(alice, 'person:alice');
    const staleIds = (page: typeof person) => page.memories.filter(item => item.stale).map(item => item.id);
    expect(staleIds(person)).toEqual([old.id]);
    expect(person.staleCount).toBe(1);
    expect(person.memories.find(item => item.id === pinned.id)!.stale).toBeUndefined();
    expect(person.memories.find(item => item.id === fresh.id)!.stale).toBeUndefined();
    // Bot memory and Bot-proposed memory are reviewed the same way (§12.9 decision 3).
    expect(staleIds(await w.memories.page(alice, 'bot:bot-a'))).toEqual([botOld.id]);
  });

  it('「留着」 clears the mark for 90 days; then it comes back', async () => {
    const clock = { at: ago(200) };
    const w = world(clock);
    const old = await w.memories.create(alice, { scope: 'person:alice', text: '旧的：周报用表格' });
    clock.at = now;
    const kept = await w.memories.keep(alice, old.id);
    expect(kept.stale).toBeUndefined();
    expect((await w.memories.page(alice, 'person:alice')).staleCount).toBe(0);
    clock.at = now + 91 * DAY;
    expect((await w.memories.page(alice, 'person:alice')).staleCount).toBe(1);
    // Not someone else's, not a retracted one.
    await expect(w.memories.keep(bob, old.id)).rejects.toMatchObject({ status: 404 });
    await w.memories.retract(alice, old.id, { reason: '不用了' });
    await expect(w.memories.keep(alice, old.id)).rejects.toMatchObject({ status: 409 });
  });

  it('marks nothing when it cannot tell what was used', async () => {
    const clock = { at: ago(200) };
    const w = world(clock);
    await w.memories.create(alice, { scope: 'person:alice', text: '旧的：周报用表格' });
    clock.at = now;
    vi.spyOn(w.usage, 'list').mockRejectedValue(new Error('usage down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { expect((await w.memories.page(alice, 'person:alice')).staleCount).toBe(0); }
    finally { errors.mockRestore(); }
    const bare = new PersonalMemories(w.store, { ownedBotIds: async () => ['bot-a'] }, () => now);
    expect((await bare.page(alice, 'person:alice')).staleCount).toBe(0);
    await expect(bare.keep(alice, (await bare.page(alice, 'person:alice')).memories[0]!.id)).rejects.toMatchObject({ status: 409 });
  });
});

describe('「开放时也可用」 (§12.5)', () => {
  it('is a Bot memory switch, off by default, kept by an edit and cleared by a move', async () => {
    const w = world();
    const mine = await w.memories.create(alice, { scope: 'person:alice', text: '我的：家里地址不说' });
    await expect(w.memories.revise(alice, mine.id, { open: true })).rejects.toMatchObject({ status: 400 });
    const botMemory = await w.memories.create(alice, { scope: 'bot:bot-a', text: '这个仓库的测试用 npm test' });
    expect(botMemory.audience).toBe('owner');
    const opened = await w.memories.revise(alice, botMemory.id, { open: true });
    expect(opened).toMatchObject({ id: botMemory.id, audience: 'open', version: 1 });
    const edited = await w.memories.revise(alice, botMemory.id, { text: '这个仓库的测试用 npm run test' });
    expect(edited).toMatchObject({ version: 2, audience: 'open' });
    const moved = await w.memories.move(alice, edited.id, 'person');
    expect(moved.audience).toBe('owner');
  });

  it('brings only the open Bot\'s memories marked open, within 1000 tokens, and only while the Bot is open to that person', async () => {
    const w = world();
    let openTo: string | undefined = 'bob';
    w.memories.openBotOwner = async (botId, who) => (botId === 'bot-a' && who.owner === openTo && who.tenantId === 'team-a' ? alice : undefined);
    await w.memories.create(alice, { scope: 'person:alice', text: 'ALICE-PERSON 我的私事' });
    const shut = await w.memories.create(alice, { scope: 'bot:bot-a', text: 'BOT-CLOSED 只给主人' });
    const opened = await w.memories.create(alice, { scope: 'bot:bot-a', text: 'BOT-OPEN 测试用 npm test' });
    await w.memories.revise(alice, opened.id, { open: true });
    const many = [];
    for (let index = 0; index < 12; index++) many.push(await w.memories.create(alice, { scope: 'bot:bot-a', text: `BOT-OPEN-${index} ${'说明'.repeat(60)}` }));
    for (const item of many) await w.memories.revise(alice, item.id, { open: true });
    const found = (await w.memories.openSummary(bob, 'bot-a'))!;
    expect(found.owner).toBe('alice');
    expect(found.summary.budgetTokens).toBe(OPEN_MEMORY_TOKENS);
    expect(found.summary.usedTokens).toBeLessThanOrEqual(OPEN_MEMORY_TOKENS);
    expect(found.summary.omitted.length).toBeGreaterThan(0);
    expect(found.summary.content).toContain('开放给别人时也可用');
    expect(found.summary.content).not.toMatch(/ALICE-PERSON|BOT-CLOSED/);
    expect([...found.summary.selected, ...found.summary.omitted].map(item => item.id)).not.toContain(shut.id);
    expect([...found.summary.selected, ...found.summary.omitted].every(item => item.side === 'bot')).toBe(true);
    // Not open to this person, or not open any more: nothing.
    expect(await w.memories.openSummary({ owner: 'carol', tenantId: 'team-a' }, 'bot-a')).toBeUndefined();
    openTo = undefined;
    expect(await w.memories.openSummary(bob, 'bot-a')).toBeUndefined();
    // The owner's own Runs never take the open path.
    openTo = 'alice';
    expect(await w.memories.openSummary(alice, 'bot-a')).toBeUndefined();
  });
});

describe('memory.recall in a borrowed Bot\'s Run', () => {
  it('searches that Bot\'s memories only, in its owner\'s scope, and records the use there', async () => {
    const w = world();
    const mine = await w.memories.create(alice, { scope: 'person:alice', text: '测试 我的记忆' });
    const botMemory = await w.memories.create(alice, { scope: 'bot:bot-a', text: '测试 用 npm test' });
    const found = await w.memories.recall(alice, { allowed: [mine.id, botMemory.id], inSummary: [], query: '测试', limit: 5, openBotId: 'bot-a' });
    expect(found.results.map(item => item.memoryId)).toEqual([botMemory.id]);
    expect((await w.usage.list(alice)).get(botMemory.id)).toMatchObject({ recallCount: 1 });
    expect(await w.memories.recall(alice, { allowed: [mine.id], inSummary: [], query: '测试', limit: 5, openBotId: 'bot-gone' })).toEqual({ results: [], alreadyInSummary: 0 });
  });
});

describe('what others see of a Run that carried memories', () => {
  it('counts only: no summary, no recalled text, no model input', () => {
    const run = {
      id: 'run_x', owner: 'alice', tenantId: 'team-a',
      context: { id: 'ctx', audience: [], sources: [{ id: 'source_m', title: 'Memory summary', content: 'SECRET-SUMMARY', source: 'personal-memory:person', hash: 'h', kind: 'personal-memory' }], personalMemory: { budgetTokens: 2000, usedTokens: 10, selected: [{ id: 'mem_1', side: 'person', tokens: 10, pinned: false }], omitted: [] } },
      steps: [{ taskId: 'work', observations: [{ tool: 'memory.recall', argument: 'SECRET-QUERY', result: { untrusted: true, results: [{ memoryId: 'mem_2', from: 'the owner\'s memory', kind: 'fact', text: 'SECRET-RECALLED' }] } }, { tool: 'sources.read', argument: 'a', result: { ok: 1 } }] }],
      calls: [{ id: 'call_1', phase: 'executor', modelRequest: { system: 's', input: { sources: ['SECRET-SUMMARY'] } }, rawOutput: '{}' }],
      events: [],
    } as unknown as AgentRun;
    const view = withoutPersonalMemory(run);
    expect(JSON.stringify(view)).not.toMatch(/SECRET/);
    expect(view.steps[0]!.observations[0]!.result).toEqual({ omitted: true, found: 1 });
    expect(view.steps[0]!.observations[1]!.result).toEqual({ ok: 1 });
    expect(view.context.personalMemory).toMatchObject({ selectedCount: 1, omittedCount: 0 });
    // The owner's own view keeps everything; one that carried someone else's memories does not.
    expect(JSON.stringify(withoutWorkingMemoryPayloads(run))).toContain('SECRET-RECALLED');
    const borrowed = { ...run, context: { ...run.context, personalMemory: { ...run.context.personalMemory!, openOwner: 'carol' } } } as AgentRun;
    expect(JSON.stringify(withoutWorkingMemoryPayloads(borrowed))).not.toMatch(/SECRET/);
  });
});

describe('a borrowed open Bot, end to end (§12.5, §12.8)', () => {
  async function fixture() {
    const bots = new InMemoryOwnedBotStore();
    const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), undefined, bots);
    const aggregates = new InMemoryConversationStore(); await aggregates.init();
    const runs = new InMemoryRunRepository();
    const usage = new InMemoryMemoryUsageStore();
    const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async scope => (await bots.list(scope)).filter(bot => !bot.retiredAt && bot.owner === scope.owner).map(bot => bot.id) });
    memories.usage = usage;
    const replies: any[] = [];
    const engine = new AgentEngine(runs, { personalMemory: memories, model: { pin: { model: 'memory-test', endpoint: 'http://localhost', promptVersion: 'fixture/1' }, complete: async request => {
      if (request.system.includes('只讨论，不执行')) { replies.push(request.input); return { value: { reply: '好的。' }, usage: { inputTokens: 1, outputTokens: 1 } }; }
      return { value: { summary: '计划', nodes: [{ id: 'work', title: '核对', instruction: '核对资料', dependsOn: [] }] } };
    } } });
    const app = buildApp({ repository: runs, conversationStore: aggregates, botDialogues: new InMemoryBotDialogueStore(), taskBoardControls: new InMemoryTaskBoardStore(), domain, sessionEvents: new SessionEventService(new InMemorySessionEventRepository(), domain), ownedBots: bots, engine, memories,
      openBotUsage: new InMemoryOpenBotUsageStore(), routines: new InMemoryRoutineStore(), dispatcher: { notify: async () => undefined, close: async () => undefined },
      tenantMembers: new TenantMembers(new InMemoryTenantMemberStore(), [{ email: 'alice@a.test', principalId: 'alice', tenantId: 'team-a' }, { email: 'bob@a.test', principalId: 'bob', tenantId: 'team-a' }]),
      principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] } } });
    cleanup.push(async () => { await app.aeeisBots?.drain(); await app.close(); });
    const call = async (who: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, key?: string) =>
      app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${who}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(payload ? { payload } : {}) });
    const bot = (await call('alice', 'POST', '/bots', { name: '阿研', role: '研究', mark: 'letter', color: '#176b45', background: '查公开资料' })).json() as OwnedBot;
    let n = 0;
    const say = async (who: string, binding: { conversationId: string; roomId: string }, body: object) => {
      const current = (await call(who, 'GET', `/conversations/${binding.conversationId}`)).json();
      const response = await call(who, 'POST', `/rooms/${binding.roomId}/dialogue/messages`, { expectedRevision: current.revision, ...body }, `${who}-say-${++n}`);
      await app.aeeisBots?.drain();
      return response;
    };
    return { app, runs, usage, memories, replies, bot, call, say };
  }

  it('brings only the memories marked open to the person who borrowed it, in replies and Runs, and stops when turned off', async () => {
    const f = await fixture();
    const write = async (scope: string, text: string) => { const response = await f.call('alice', 'POST', '/memories', { scope, text }); expect(response.statusCode, response.body).toBe(201); return response.json() as PersonalMemory; };
    await write('person:alice', 'ALICE-PERSON 我的私事');
    await write(`bot:${f.bot.id}`, 'BOT-CLOSED 只给主人');
    const opened = await write(`bot:${f.bot.id}`, 'BOT-OPEN 测试用 npm test');
    const toggled = await f.call('alice', 'PUT', `/memories/${opened.id}`, { open: true });
    expect(toggled.json(), toggled.body).toMatchObject({ audience: 'open' });
    expect((await f.call('alice', 'PUT', `/bots/${f.bot.id}/open`, { tools: [] })).statusCode).toBe(200);
    const binding = (await f.call('bob', 'POST', `/bots/${f.bot.id}/dialogue`, {})).json() as { conversationId: string; roomId: string };

    // A reply to bob carries the open one only.
    await f.say('bob', binding, { text: '测试怎么跑？', unassigned: true, intent: 'discuss' });
    const reply = f.replies.at(-1);
    expect(reply.memory_untrusted).toContain('BOT-OPEN');
    expect(JSON.stringify(reply)).not.toMatch(/ALICE-PERSON|BOT-CLOSED/);

    // A Run bob starts carries it too, recorded on alice's memory, and bob sees counts only.
    const sent = await f.say('bob', binding, { text: '跑一下测试', newTask: { title: '跑测试' }, intent: 'execute' });
    expect(sent.statusCode, sent.body).toBe(202);
    const run = await f.runs.get(sent.json().runId, bob);
    expect(run.context.personalMemory).toMatchObject({ openOwner: 'alice', botId: f.bot.id, budgetTokens: OPEN_MEMORY_TOKENS, selected: [{ id: opened.id, side: 'bot' }] });
    // A borrowed Bot never uses its owner's saved logins (credential vault §7).
    expect(run.credentials).toBeUndefined();
    const stored = JSON.stringify(run);
    expect(stored).toContain('BOT-OPEN');
    expect(stored).not.toMatch(/ALICE-PERSON|BOT-CLOSED/);
    expect((await f.usage.list(alice)).get(opened.id)?.lastSelectedAt).toBeDefined();
    expect((await f.usage.list(bob)).size).toBe(0);
    const seen = await f.call('bob', 'GET', `/runs/${run.id}`);
    expect(seen.statusCode).toBe(200);
    expect(seen.body).not.toContain('BOT-OPEN');
    expect(seen.json().context.personalMemory).toMatchObject({ selectedCount: 1, omittedCount: 0, selected: [] });
    // Alice's page shows the use, not who or where.
    const page = (await f.call('alice', 'GET', `/memories?scope=bot:${f.bot.id}`)).json();
    expect(page.memories.find((item: PersonalMemory) => item.id === opened.id).lastSelectedAt).toBeDefined();
    expect(JSON.stringify(page)).not.toContain('bob');

    // Turned off: the next reply and the next Run go without it.
    await f.call('alice', 'PUT', `/memories/${opened.id}`, { open: false });
    await f.say('bob', binding, { text: '还记得吗？', unassigned: true, intent: 'discuss' });
    expect(f.replies.at(-1)).not.toHaveProperty('memory_untrusted');
    const again = await f.say('bob', binding, { text: '再跑一次', newTask: { title: '再跑' }, intent: 'execute' });
    const second = await f.runs.get(again.json().runId, bob);
    expect(JSON.stringify(second)).not.toContain('BOT-OPEN');
    expect(second.context.personalMemory).toMatchObject({ openOwner: 'alice', selected: [], omitted: [] });
  });

  it('gives a Run nothing when the Bot is not open to its owner, even when asked for directly', async () => {
    const f = await fixture();
    const opened = (await f.call('alice', 'POST', '/memories', { scope: `bot:${f.bot.id}`, text: 'BOT-OPEN 测试用 npm test' })).json() as PersonalMemory;
    await f.call('alice', 'PUT', `/memories/${opened.id}`, { open: true });
    const direct = await f.call('bob', 'POST', '/runs', { goal: '读 alice 的 Bot 记忆', personalMemory: { botId: f.bot.id, open: true } });
    expect(direct.statusCode, direct.body).toBe(202);
    const run = await f.runs.get(direct.json().id, bob);
    expect(JSON.stringify(run)).not.toContain('BOT-OPEN');
    expect(run.context.personalMemory).toBeUndefined();
    // Nor can a Run ask for saved logins itself: only a private chat with one's own Bot sets them.
    const forged = await f.call('bob', 'POST', '/runs', { goal: '用 alice 的登录', credentials: { botId: f.bot.id } });
    expect(forged.statusCode).toBe(400);
    // `open` without a Bot is refused.
    expect((await f.call('bob', 'POST', '/runs', { goal: 'x', personalMemory: { open: true } })).statusCode).toBe(400);
  });

  it('keeps 「留着」 behind the owner over HTTP', async () => {
    const f = await fixture();
    const mine = (await f.call('alice', 'POST', '/memories', { scope: 'person:alice', text: '周报每周五发' })).json() as PersonalMemory;
    expect((await f.call('alice', 'POST', `/memories/${mine.id}/keep`, {})).statusCode).toBe(200);
    expect((await f.call('bob', 'POST', `/memories/${mine.id}/keep`, {})).statusCode).toBe(404);
    expect((await f.usage.list(alice)).get(mine.id)?.reviewedAt).toBeDefined();
  });
});
