import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/runtime/http.js';
import { InMemoryRoutineStore } from '../src/routines.js';
import { InMemoryUiEventCountStore } from '../src/ui-event-counts.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { AeeisService, CHANNEL_CANDIDATE_DAYS, CHANNEL_CANDIDATE_LIMIT } from '../src/application/aeeis-service.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { InMemoryOwnedBotStore } from '../src/owned-bots.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import { ChannelMemories } from '../src/channel-memory.js';
import { InMemoryPersonalMemoryStore, PersonalMemories } from '../src/personal-memories.js';
import { CHAT_QUIET_MS, InMemoryMemoryProposalQueue, MemoryProposer, type ChannelProposalPort } from '../src/memory-proposals.js';
import type { Conversation, ConversationMessage } from '../src/conversations.js';
import type { AgentRun } from '../src/runtime/contracts.js';

// Stage 5d-2 of docs/design/2026-12-04-channel-memory.md: Bots propose channel memory; nothing is read until an owner
// or an editor of the group confirms it.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });
const alice = { owner: 'alice', tenantId: 'team-a' };
const START = Date.parse('2026-12-05T08:00:00Z');
const at = (ms = 0) => new Date(START + ms).toISOString();

async function group() {
  const store = new InMemoryStore();
  const domain = new AeeisService(store, [], new InMemoryRoomMembershipRepository());
  const room = await domain.createRoom({ title: '发布协作', chat: 'group' }, at(), 'alice', 'team-a');
  await domain.addRoomMember(room.id, 'bob', 'editor', 'alice', 'team-a');
  await domain.addRoomMember(room.id, 'carol', 'viewer', 'alice', 'team-a');
  return { domain, room, store };
}
const items = (...texts: string[]) => texts.map(content => ({ content, kind: 'fact' as const }));

describe('a group\'s proposals wait for a person (§5)', () => {
  it('files candidates on the group\'s Goal that nothing reads until someone confirms them', async () => {
    const { domain, room } = await group();
    const made = await domain.proposeChannelMemories(room.id, alice, { botId: 'bot_pm', botName: 'x2v PM', runId: 'run_1', origins: ['web'], items: items('青松项目 12 月 9 日上线'), key: 'run:run_1' }, at());
    expect(made).toEqual([expect.objectContaining({ state: 'candidate', owner: 'alice', classification: 'internal', source: 'x2v PM提议', origins: ['web'],
      proposedBy: { kind: 'bot', botId: 'bot_pm', botName: 'x2v PM', runId: 'run_1', roomId: room.id }, expiresAt: at(CHANNEL_CANDIDATE_DAYS * 86_400_000) })]);
    const goalId = made[0]!.goalId!;
    // Not memory yet: not on the panel, not in a reply's or a Run's channel memory, not in a Goal context.
    expect(await domain.listMemories(goalId, 'alice', 'team-a')).toEqual([]);
    expect(await domain.listMemories(goalId, 'carol', 'team-a')).toEqual([]);
    expect((await new ChannelMemories(domain).summary(alice, room.id))?.selected).toEqual([]);
    expect((await domain.buildContextManifest(goalId, { purpose: 'x' }, at(), 'alice', 'team-a')).memoryRefs).toEqual([]);
    // Every member sees it waiting; owners and editors may decide.
    expect(await domain.listChannelCandidates(room.id, 'carol', 'team-a', at())).toMatchObject({ goalId, canDecide: false, candidates: [{ id: made[0]!.id }] });
    expect((await domain.listChannelCandidates(room.id, 'bob', 'team-a', at())).canDecide).toBe(true);
    await expect(domain.listChannelCandidates(room.id, 'dave', 'team-a', at())).rejects.toThrow();
    // A viewer cannot decide; an editor confirms it, perhaps changed, and it is theirs from then on.
    await expect(domain.confirmChannelCandidate(goalId, made[0]!.id, 'carol', 'team-a')).rejects.toThrow('只有群主和编辑能写频道记忆');
    const confirmed = await domain.confirmChannelCandidate(goalId, made[0]!.id, 'bob', 'team-a', { content: '青松项目 12 月 9 日（周二）上线' }, at(60_000));
    expect(confirmed).toMatchObject({ state: 'active', recordedBy: 'bob', content: '青松项目 12 月 9 日（周二）上线' });
    expect(confirmed).not.toHaveProperty('expiresAt');
    expect((await new ChannelMemories(domain).summary(alice, room.id))?.memory).toContain('12 月 9 日（周二）');
    expect((await domain.listChannelCandidates(room.id, 'carol', 'team-a', at())).candidates).toEqual([]);
    await expect(domain.confirmChannelCandidate(goalId, made[0]!.id, 'bob', 'team-a')).rejects.toThrow('Unknown proposal');
  });

  it('does not propose again what is remembered, waiting or turned down, nor past 20 waiting; old ones lapse', async () => {
    const { domain, room } = await group();
    const [first] = await domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('周会改到周二', '发布前先跑回归'), key: 'room:1' }, at());
    const goalId = first!.goalId!;
    const [, second] = (await domain.listChannelCandidates(room.id, 'alice', 'team-a', at())).candidates;
    await domain.dismissChannelCandidate(goalId, second!.id, 'bob', 'team-a', at());
    await domain.addMemory(goalId, { kind: 'fact', content: '客户是 A 公司' }, at(), 'alice', 'team-a');
    // The same words, give or take spacing and a full stop, come back from a later chat.
    const again = await domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('周会改到周二。', '发布前先跑 回归', '客户是A公司', '新的一条'), key: 'room:2' }, at());
    expect(again.map(item => item.content)).toEqual(['新的一条']);
    // A retry of the same proposal lands nothing twice.
    expect(await domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('新的一条'), key: 'room:2' }, at())).toEqual([]);
    const many = await domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items(...Array.from({ length: 25 }, (_, n) => `第 ${n} 条`)), key: 'room:3' }, at());
    expect((await domain.listChannelCandidates(room.id, 'alice', 'team-a', at())).candidates).toHaveLength(CHANNEL_CANDIDATE_LIMIT);
    expect(many.length).toBe(CHANNEL_CANDIDATE_LIMIT - 2);
    // Fourteen days on, they are gone and cannot be confirmed.
    const later = at(CHANNEL_CANDIDATE_DAYS * 86_400_000 + 1);
    expect((await domain.listChannelCandidates(room.id, 'alice', 'team-a', later)).candidates).toEqual([]);
    await expect(domain.confirmChannelCandidate(goalId, first!.id, 'alice', 'team-a', {}, later)).rejects.toThrow('放了太久');
  });

  it('does not propose again a Bot\'s words that a person changed, nor a version since corrected', async () => {
    const { domain, room, store } = await group();
    const [made] = await domain.proposeChannelMemories(room.id, alice, { botId: 'bot_pm', botName: 'x2v PM', runId: 'run_1', origins: [], items: items('青松项目 12 月 9 日上线'), key: 'run:run_1' }, at());
    const goalId = made!.goalId!;
    const confirmed = await domain.confirmChannelCandidate(goalId, made!.id, 'bob', 'team-a', { content: '青松项目 12 月 10 日上线' }, at());
    expect(confirmed.proposedContent).toBe('青松项目 12 月 9 日上线');
    // The audit names the Run the proposal came from.
    expect((await store.changeAudit.list()).at(-1)).toMatchObject({ actor: { kind: 'user', id: 'bob' }, reason: { runId: 'run_1', trigger: 'channel-memory.confirm' } });
    await domain.correctMemory(goalId, confirmed.id, { kind: 'fact', content: '青松项目 12 月 11 日上线' }, at(), 'alice', 'team-a');
    const again = await domain.proposeChannelMemories(room.id, alice, { botId: 'bot_pm', botName: 'x2v PM', runId: 'run_2', origins: [], items: items('青松项目 12 月 9 日上线', '青松项目 12 月 10 日上线', '青松项目 12 月 11 日上线'), key: 'run:run_2' }, at());
    expect(again).toEqual([]);
  });

  it('puts a group\'s proposals on one Goal even when two arrive at once', async () => {
    const { domain, room } = await group();
    const [left, right] = await Promise.all([
      domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('一'), key: 'room:a' }, at()),
      domain.proposeChannelMemories(room.id, alice, { botId: 'bot_pm', botName: 'x2v PM', runId: 'run_1', origins: [], items: items('二'), key: 'run:run_1' }, at()),
    ]);
    expect(left![0]!.goalId).toBe(right![0]!.goalId);
    expect((await domain.listChannelCandidates(room.id, 'alice', 'team-a', at())).candidates).toHaveLength(2);
  });

  it('proposes nothing for someone outside the group, a direct chat or an archived group', async () => {
    const { domain, room } = await group();
    expect(await domain.proposeChannelMemories(room.id, { owner: 'dave', tenantId: 'team-a' }, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('x'), key: 'k1' }, at())).toEqual([]);
    expect(await domain.proposeChannelMemories(room.id, { owner: 'alice', tenantId: 'team-b' }, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('x'), key: 'k2' }, at())).toEqual([]);
    const direct = await domain.createRoom({ title: '私聊', chat: 'direct' }, at(), 'alice', 'team-a');
    expect(await domain.proposeChannelMemories(direct.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('x'), key: 'k3' }, at())).toEqual([]);
    const current = await domain.getRoom(room.id, 'alice', 'team-a');
    await domain.updateRoom(room.id, { expectedRevision: current.revision, status: 'archived' }, at(), 'alice', 'team-a');
    expect(await domain.proposeChannelMemories(room.id, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: items('x'), key: 'k4' }, at())).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The proposer: a group's Run and a quiet group

function message(extra: Partial<ConversationMessage>): ConversationMessage {
  return { id: 'message_1', keyHash: 'k', requestHash: 'k', role: 'user', text: '起草上线通知', createdAt: at(), route: { status: 'general', reason: 'unassigned', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' }, ...extra };
}
async function world(reply: unknown, lines: Array<{ id: string; person: boolean; text: string }> = []) {
  const { domain, room } = await group();
  const clock = { now: START };
  const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async () => ['bot-a'] }, () => clock.now);
  const calls: Array<{ input: Record<string, unknown>; key: string; scope: { owner: string } }> = [];
  const seenMarkers: Array<string | undefined> = [];
  const channel: ChannelProposalPort = {
    propose: async (roomId, payer, input) => (await domain.proposeChannelMemories(roomId, payer, input, new Date(clock.now).toISOString())).length,
    waiting: async (roomId, scope) => (await domain.listChannelCandidates(roomId, scope.owner, scope.tenantId, new Date(clock.now).toISOString())).candidates.length,
    existing: async () => '- [事实] 客户是 A 公司',
    lines: async (_roomId, _scope, afterId) => { seenMarkers.push(afterId); return lines.slice(afterId ? lines.findIndex(line => line.id === afterId) + 1 : 0); },
  };
  const chat: Conversation = { schemaVersion: 'conversation/1', id: 'chat-a', owner: 'alice', tenantId: 'team-a', title: 'c', agentId: 'bot-a', revision: 1, createdAt: '', updatedAt: '', recentTaskIds: [], tasks: [],
    messages: [message({ execution: { taskId: 't', runId: 'run-1', request: {} as never, state: 'completed' } })] };
  const run = (extra: Partial<AgentRun> = {}) => ({ id: 'run-1', owner: 'alice', tenantId: 'team-a', status: 'succeeded', privacy: 'internal', updatedAt: at(), artifacts: [{ title: '通知', content: '青松 12 月 9 日上线' }],
    toolReceipts: [{ provider: 'remote-toolkit', operation: 'web-search' }], context: { id: 'ctx', audience: ['alice'], sources: [], channelMemory: { roomId: room.id, goalId: 'goal_x', ruleBudgetTokens: 500, budgetTokens: 1000, ruleTokens: 0, usedTokens: 0, selected: [], omitted: [], sourceIds: [] } }, ...extra }) as unknown as AgentRun;
  const stored = { run: run() };
  const proposer = new MemoryProposer({
    queue: new InMemoryMemoryProposalQueue(), memories, channel,
    conversations: { get: async () => chat },
    runs: { get: async () => stored.run },
    complete: async (input, key, scope) => { calls.push({ input: input as Record<string, unknown>, key, scope }); return reply; },
    active: async () => true,
    botProfile: async () => ({ name: 'x2v PM' }),
    log: () => undefined,
    now: () => clock.now,
  });
  return { domain, room, memories, proposer, calls, clock, run, stored, seenMarkers };
}

describe('the proposer brings the group in (§5)', () => {
  it('lets a group\'s Run propose for the group as well, three in all, and says the Run read a web page', async () => {
    const w = await world({ memories: [
      { text: '青松项目 12 月 9 日上线', kind: 'fact', scope: 'channel' },
      { text: '这个 Bot 起草通知先列要点', kind: 'practice', scope: 'bot' },
      { text: '群里的密码是 hunter22secret', kind: 'fact', scope: 'channel' },
      { text: '第四条不要', kind: 'decision', scope: 'channel' },
    ] });
    await w.proposer.runEnded(w.run(), 'chat-a');
    await w.proposer.pump();
    expect(w.calls[0]).toMatchObject({ scope: alice, input: { allowed: { person: true, bot: true, channel: true }, existing_channel_untrusted: '- [事实] 客户是 A 公司' } });
    const waiting = (await w.domain.listChannelCandidates(w.room.id, 'alice', 'team-a', at())).candidates;
    // The secret is dropped and the fourth is past the three.
    expect(waiting.map(item => [item.content, item.origins, item.proposedBy?.runId, item.proposedBy?.botName])).toEqual([['青松项目 12 月 9 日上线', ['web'], 'run-1', 'x2v PM']]);
    expect((await w.memories.candidates(alice)).map(item => item.text)).toEqual(['这个 Bot 起草通知先列要点']);
  });

  it('keeps a confidential or private group Run\'s result off the group, where every member would see it', async () => {
    for (const privacy of ['confidential', 'private'] as const) {
      const w = await world({ memories: [{ text: '客户 X 的报价是 300 万', kind: 'fact', scope: 'channel' }] });
      w.stored.run = w.run({ privacy });
      await w.proposer.runEnded(w.stored.run, 'chat-a');
      await w.proposer.pump();
      expect(w.calls[0]!.input.allowed).toEqual({ person: true, bot: true });
      expect((await w.domain.listChannelCandidates(w.room.id, 'alice', 'team-a', at())).candidates).toEqual([]);
    }
  });

  it('keeps 5b as it was for a Run that was not handed out in a group', async () => {
    const w = await world({ memories: [{ text: '青松项目 12 月 9 日上线', kind: 'fact', scope: 'channel' }] });
    w.stored.run = w.run({ context: { id: 'ctx', audience: ['alice'], sources: [] } as never });
    await w.proposer.runEnded(w.stored.run, 'chat-a');
    await w.proposer.pump();
    expect(w.calls[0]!.input.allowed).toEqual({ person: true, bot: true });
    expect(w.calls[0]!.input).not.toHaveProperty('existing_channel_untrusted');
    expect((await w.domain.listChannelCandidates(w.room.id, 'alice', 'team-a', at())).candidates).toEqual([]);
  });

  it('proposes for a group once it has been quiet ten minutes after two lines from people, paid by the group owner', async () => {
    const lines = [{ id: 'e1', person: true, text: '下周起周会改到周二' }, { id: 'e2', person: false, text: '好的' }];
    const w = await world({ memories: [{ text: '周会从下周起改到周二', kind: 'decision', scope: 'channel' }, { text: 'alice 喜欢周二', kind: 'preference', scope: 'person' }] }, lines);
    await w.proposer.roomTouched(alice, w.room.id, 'e2');
    w.clock.now += CHAT_QUIET_MS;
    await w.proposer.pump();
    // One person's line is not enough yet.
    expect(w.calls).toEqual([]);
    lines.push({ id: 'e3', person: true, text: '对，周二上午十点' });
    await w.proposer.roomTouched(alice, w.room.id, 'e3');
    await w.proposer.pump();
    expect(w.calls).toEqual([]);
    w.clock.now += CHAT_QUIET_MS;
    await w.proposer.pump();
    expect(w.calls).toHaveLength(1);
    // Each pass reads only what came after the last one, by the marker it left (the port keeps older lines out).
    expect(w.seenMarkers).toEqual([undefined, undefined]);
    expect(w.calls[0]).toMatchObject({ scope: alice, key: `memory-proposal:room:${w.room.id}:e3`, input: { said_by: 'group', allowed: { person: false, bot: false, channel: true } } });
    expect((w.calls[0]!.input.transcript_untrusted as unknown[])).toHaveLength(3);
    const waiting = (await w.domain.listChannelCandidates(w.room.id, 'alice', 'team-a', new Date(w.clock.now).toISOString())).candidates;
    expect(waiting.map(item => [item.content, item.kind, item.proposedBy?.botId])).toEqual([['周会从下周起改到周二', 'decision', 'aeeis']]);
    // Nobody's personal memory comes of a group's chat.
    expect(await w.memories.candidates(alice)).toEqual([]);
    // Quiet again with nothing new: no second call.
    await w.proposer.roomTouched(alice, w.room.id, 'e3');
    w.clock.now += CHAT_QUIET_MS;
    await w.proposer.pump();
    expect(w.calls).toHaveLength(1);
    expect(w.seenMarkers.at(-1)).toBe('e3');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// End to end: the group's line queues a proposal; the cards and the buttons

describe('a group\'s cards (§5)', () => {
  it('queues a quiet group, shows every member the card, and lets an editor confirm it into the next reply', async () => {
    const bots = new InMemoryOwnedBotStore();
    const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), undefined, bots);
    const sessionEvents = new SessionEventService(new InMemorySessionEventRepository(), domain);
    const repository = new InMemoryRunRepository();
    const queue = new InMemoryMemoryProposalQueue();
    const replies: any[] = [];
    const model = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'p/1' }, complete: vi.fn(async (request: ModelRequest) => {
      if (request.system.includes('在团队群聊（或私聊）里回复一条消息')) { replies.push(request.input); return { value: { reply: '好' }, usage: { inputTokens: 1, outputTokens: 1 } }; }
      if (request.system.includes('值得长期记住')) return { value: { memories: [{ text: '周会从下周起改到周二', kind: 'decision', scope: 'channel' }] }, usage: { inputTokens: 1, outputTokens: 1 } };
      throw new Error(`unexpected model call: ${request.system.slice(0, 40)}`);
    }) };
    const engine = new AgentEngine(repository, { model, channelMemory: new ChannelMemories(domain) });
    const app = buildApp({ repository, engine, dispatcher: { notify: async () => undefined, close: async () => undefined }, domain, ownedBots: bots, conversationStore: new InMemoryConversationStore(), sessionEvents,
      routines: new InMemoryRoutineStore(), uiEvents: new InMemoryUiEventCountStore(), memories: new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async () => [] }), memoryProposals: queue,
      principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, carol: { id: 'carol', tenantId: 'team-a', roles: ['owner'] } } });
    cleanup.push(() => app.close());
    const as = (who: string) => ({ authorization: `Bearer ${who}` });
    const roomId = (await app.inject({ method: 'POST', url: '/api/rooms', headers: as('alice'), payload: { title: '发布协作', chat: 'group' } })).json().id as string;
    await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/members`, headers: as('alice'), payload: { principalId: 'bob', role: 'editor' } });
    await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/members`, headers: as('alice'), payload: { principalId: 'carol', role: 'viewer' } });
    const goalId = (await app.inject({ method: 'POST', url: '/api/goals', headers: as('alice'), payload: { title: '发布协作', roomId } })).json().id as string;
    for (const content of ['下周起周会改到周二', '对，周二上午十点']) {
      const manifest = (await app.inject({ method: 'POST', url: `/api/goals/${goalId}/context-manifests`, headers: as('alice'), payload: { purpose: '群聊消息', audienceMode: 'room' } })).json().id as string;
      const said = await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/session-events`, headers: as('alice'), payload: { goalId, type: 'message', content, contextManifestId: manifest, idempotencyKey: `say-${content}` } });
      expect(said.statusCode, said.body).toBe(200);
      await app.aeeisBots!.drain();
    }
    // The group's line queued it as a quiet group, paid by its owner (after the request returned).
    const due = await vi.waitFor(async () => { const found = await queue.claim(new Date(Date.now() + CHAT_QUIET_MS + 1000).toISOString(), 5); expect(found).toHaveLength(1); return found; });
    expect(due.map(entry => [entry.key, entry.owner])).toEqual([[`room:${roomId}`, 'alice']]);
    await queue.finish(due[0]!, undefined, new Date().toISOString());
    // The proposal itself, as the pump would make it.
    const made = await domain.proposeChannelMemories(roomId, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: [{ content: '周会从下周起改到周二', kind: 'decision' }], key: 'room:e2e' });
    const viewer = await app.inject({ method: 'GET', url: `/api/rooms/${roomId}/memory-candidates`, headers: as('carol') });
    expect(viewer.json()).toMatchObject({ goalId, canDecide: false, candidates: [{ id: made[0]!.id, content: '周会从下周起改到周二' }] });
    expect((await app.inject({ method: 'POST', url: `/api/goals/${goalId}/memories/${made[0]!.id}/confirm`, headers: as('carol'), payload: {} })).statusCode).toBe(409);
    const confirmed = await app.inject({ method: 'POST', url: `/api/goals/${goalId}/memories/${made[0]!.id}/confirm`, headers: as('bob'), payload: { content: '周会从下周起改到周二上午十点' } });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({ state: 'active', recordedBy: 'bob' });
    // The next reply in the group brings it.
    const manifest = (await app.inject({ method: 'POST', url: `/api/goals/${goalId}/context-manifests`, headers: as('alice'), payload: { purpose: '群聊消息', audienceMode: 'room' } })).json().id as string;
    await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/session-events`, headers: as('alice'), payload: { goalId, type: 'message', content: '周会几点？', contextManifestId: manifest, idempotencyKey: 'say-3' } });
    await app.aeeisBots!.drain();
    expect(replies.at(-1).channel_memory_untrusted).toContain('周二上午十点');
    expect(replies.slice(0, 2).every(input => !String(input.channel_memory_untrusted ?? '').includes('周会'))).toBe(true);
    // Turned down: gone from the cards.
    const [other] = await domain.proposeChannelMemories(roomId, alice, { botId: 'aeeis', botName: 'AEEIS', origins: [], items: [{ content: '另一条', kind: 'note' }], key: 'room:e2e-2' });
    expect((await app.inject({ method: 'POST', url: `/api/goals/${goalId}/memories/${other!.id}/dismiss`, headers: as('bob'), payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/rooms/${roomId}/memory-candidates`, headers: as('alice') })).json().candidates).toEqual([]);
  });
});
