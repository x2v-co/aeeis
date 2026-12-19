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
import { PLACEHOLDER_LIMITS } from '../src/channel-board.js';
import type { ToolGateway } from '../src/integrations.js';
import { randomUUID } from 'node:crypto';

// Decision 11.8 of docs/design/2026-11-27-others-talk-to-your-bot.md: someone who is not the room owner hands a group
// line to a Bot opened to them. The card lives in their own chat; the group board shows a placeholder without content.
const LINE = '把竞品的公开价格整理一下 SECRET-LINE';
const STANDING = '常驻嘱咐：口令是 PINEAPPLE';
const BOB_NOTE = 'bob 私下补充：BOB-PRIVATE-NOTE';
const alice = { owner: 'alice', tenantId: 'team-a' };
const bob = { owner: 'bob', tenantId: 'team-a' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });

const tools: ToolGateway = {
  listTools: async () => [
    { id: 'web-search', version: '1', capabilities: ['read', 'network'], inputSchema: {}, outputSchema: {} },
    { id: 'mail-send', version: '1', capabilities: ['write', 'network'], inputSchema: {}, outputSchema: {} },
  ],
  invoke: async () => { throw new Error('not in this test'); },
};

async function fixture() {
  const bots = new InMemoryOwnedBotStore();
  const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), undefined, bots);
  const events = new SessionEventService(new InMemorySessionEventRepository(), domain);
  const aggregates = new InMemoryConversationStore(); await aggregates.init();
  const runs = new InMemoryRunRepository();
  const board = new InMemoryTaskBoardStore();
  const calls: Array<{ system: string; input: unknown }> = [];
  const engine = new AgentEngine(runs, { tools, model: { pin: { model: 'group-open-test', endpoint: 'http://localhost', promptVersion: 'fixture/1' }, complete: async request => {
    calls.push({ system: request.system, input: request.input });
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '执行计划', nodes: [{ id: 'work', title: '核对', instruction: '核对公开资料', dependsOn: [] }] } };
    if (request.system.includes('在团队群聊（或私聊）里回复一条消息') && JSON.stringify((request.input as { message?: unknown }).message).includes('整理')) return { value: { reply: '可以按型号列。', tasks: [{ title: '整理公开价格' }] }, usage: { inputTokens: 10, outputTokens: 5 } };
    return { value: { reply: '收到。' }, usage: { inputTokens: 10, outputTokens: 5 } };
  } } });
  const tenantMembers = new TenantMembers(new InMemoryTenantMemberStore(), [
    { email: 'alice@a.test', principalId: 'alice', tenantId: 'team-a' }, { email: 'bob@a.test', principalId: 'bob', tenantId: 'team-a' },
    { email: 'carol@a.test', principalId: 'carol', tenantId: 'team-a' }, { email: 'dan@b.test', principalId: 'dan', tenantId: 'team-b' },
  ]);
  const app = buildApp({ repository: runs, conversationStore: aggregates, botDialogues: new InMemoryBotDialogueStore(), taskBoardControls: board, domain, sessionEvents: events, ownedBots: bots, engine, tools,
    machineTools: [], openBotUsage: new InMemoryOpenBotUsageStore(), tenantMembers, routines: new InMemoryRoutineStore(),
    dispatcher: { notify: async () => undefined, close: async () => undefined }, principalTokens: {
      alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, carol: { id: 'carol', tenantId: 'team-a', roles: ['owner'] },
      dan: { id: 'dan', tenantId: 'team-b', roles: ['owner'] },
    } });
  cleanup.push(async () => { await app.aeeisBots?.drain(); await app.close(); });
  const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, key?: string) =>
    app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${who}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(payload ? { payload } : {}) });
  const bot = (await call('alice', 'POST', '/bots', { name: '阿研', role: '研究', mark: 'letter', color: '#176b45', background: '只给 alice 看的背景', autonomy: 'yolo' })).json() as OwnedBot;
  // Alice's own chat with the Bot carries her standing instruction; it must never reach bob's task.
  const own = (await call('alice', 'POST', `/bots/${bot.id}/dialogue`, {})).json() as { conversationId: string };
  const ownView = (await call('alice', 'GET', `/conversations/${own.conversationId}`)).json();
  expect((await call('alice', 'POST', `/conversations/${own.conversationId}/standing`, { expectedRevision: ownView.revision, text: STANDING })).statusCode).toBe(200);
  const roomId = (await call('alice', 'POST', '/rooms', { title: '竞品调研', description: '群聊' })).json().id as string;
  for (const member of [{ principalId: bot.id, role: 'agent' }, { principalId: 'bob', role: 'editor' }, { principalId: 'carol', role: 'editor' }]) expect((await call('alice', 'POST', `/rooms/${roomId}/members`, member)).statusCode).toBe(200);
  const goalId = (await call('alice', 'POST', '/goals', { title: '竞品调研', roomId })).json().id as string;
  let n = 0;
  const say = async (who: string, content: string) => {
    const manifest = (await call(who, 'POST', `/goals/${goalId}/context-manifests`, { purpose: '群聊消息', audienceMode: 'room' })).json().id as string;
    const response = await call(who, 'POST', `/rooms/${roomId}/session-events`, { goalId, type: 'message', content, contextManifestId: manifest, idempotencyKey: `say-${++n}` });
    expect(response.statusCode, response.body).toBe(200);
    await app.aeeisBots?.drain();
    return response.json() as { id: string };
  };
  const deliver = (who: string, eventId: string, botId = bot.id) => call(who, 'POST', `/rooms/${roomId}/session-events/${eventId}/deliver`, { botId, kind: 'handoff' });
  const boardOf = async (who: string) => { const response = await call(who, 'GET', `/rooms/${roomId}/board`); expect(response.statusCode, response.body).toBe(200); return response.json(); };
  const open = (body: object) => call('alice', 'PUT', `/bots/${bot.id}/open`, body);
  return { app, aggregates, runs, board, calls, bot, roomId, call, say, deliver, boardOf, open };
}

describe('a non-owner hands a group line to a Bot opened to them (others-talk-to-your-bot §11.8)', () => {
  it('keeps the 409 when the Bot is not opened to them, and writes nothing anywhere', async () => {
    const f = await fixture();
    const line = await f.say('bob', LINE);
    const before = await f.aggregates.list(alice);
    const refused = await f.deliver('bob', line.id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error ?? refused.json().message).toContain('没有把阿研开放给你');
    // Opened to someone else only: still refused for bob.
    expect((await f.open({ audience: { kind: 'people', people: ['carol'] }, tools: [] })).statusCode).toBe(200);
    expect((await f.deliver('bob', line.id)).statusCode).toBe(409);
    // AEEIS is the room owner's front door; it is never opened.
    expect((await f.deliver('bob', line.id, 'aeeis')).statusCode).toBe(409);
    expect(await f.aggregates.list(bob)).toEqual([]);
    expect(await f.aggregates.list(alice)).toEqual(before);
    expect(await f.board.inRoom(f.roomId, 'team-a')).toEqual([]);
    expect((await f.boardOf('alice')).placeholders).toBeUndefined();
  });

  it('says in the group how to hand it work: 「交给它」 once it is opened to them, the owner otherwise', async () => {
    const f = await fixture();
    const answer = async (who: string, text: string, botId: string) => {
      const line = await f.say(who, text);
      const items = (await f.call('alice', 'GET', `/rooms/${f.roomId}/session-events?limit=200&includeQueued=1`)).json().items as Array<{ idempotencyKey?: string; content: string }>;
      const input = f.calls.filter(call => call.system.includes('回复一条消息')).at(-1)!.input as { onlyDiscuss?: string };
      return { said: items.find(item => item.idempotencyKey === `bot-reply:${line.id}:${botId}`)!.content, told: input.onlyDiscuss };
    };
    const closed = '可以按型号列。\nalice没有把我开放给你，可以请alice来交给我。';
    expect((await answer('bob', '@阿研 整理价格', f.bot.id)).said).toBe(closed);
    expect((await f.open({ audience: { kind: 'people', people: ['bob'] }, tools: [] })).statusCode).toBe(200);
    const named = await answer('bob', '@阿研 整理价格', f.bot.id);
    expect(named.said).toBe('可以按型号列。\n要做这件事，点你那句话下面的「交给它」，交给我。');
    expect(named.told).toContain('交给你');
    expect(named.told).not.toContain('没有把你开放');
    // AEEIS is never opened; it names the Bot that is.
    const front = await answer('bob', '整理价格', 'aeeis');
    expect(front.said).toBe('可以按型号列。\n要做这件事，点你那句话下面的「交给它」，交给阿研。');
    expect(front.told).toContain('交给阿研');
    // Nothing to do: no extra line. Not on the list: as before. Still only talk: no task for anyone.
    expect((await answer('bob', '@阿研 你好', f.bot.id)).said).toBe('收到。');
    expect((await answer('carol', '@阿研 整理价格', f.bot.id)).said).toBe(closed);
    expect((await f.aggregates.list(bob)).flatMap(chat => chat.tasks)).toEqual([]);
    expect((await f.boardOf('alice')).cards).toEqual([]);
    // Closed again: back to the owner.
    expect((await f.call('alice', 'DELETE', `/bots/${f.bot.id}/open`)).statusCode).toBeLessThan(300);
    expect((await answer('bob', '@阿研 整理价格', f.bot.id)).said).toBe(closed);
  });

  it('writes the task in the requester\'s own borrowed chat, and the group board shows a placeholder with no content', async () => {
    const f = await fixture();
    expect((await f.open({ tools: ['web-search'] })).statusCode).toBe(200);
    const line = await f.say('bob', LINE);
    const aliceBefore = JSON.stringify(await f.aggregates.list(alice));
    const handed = await f.deliver('bob', line.id);
    expect(handed.statusCode, handed.body).toBe(200);
    // The card is in bob's scope, in his chat with alice's Bot.
    const chats = await f.aggregates.list(bob);
    expect(chats).toHaveLength(1);
    const chat = chats[0]!;
    expect(chat).toMatchObject({ owner: 'bob', agentId: f.bot.id, botOwner: 'alice' });
    expect(chat.tasks).toHaveLength(1);
    expect((await f.call('bob', 'GET', `/conversations/${chat.id}`)).json().tasks[0].status).toBe('discussion');
    expect(JSON.stringify(chat.messages)).toContain('SECRET-LINE');
    // Nothing was written in alice's scope.
    expect(JSON.stringify(await f.aggregates.list(alice))).toBe(aliceBefore);
    // Pressing again returns the same task.
    expect((await f.deliver('bob', line.id)).statusCode).toBe(200);
    expect((await f.aggregates.list(bob))[0]!.tasks).toHaveLength(1);

    for (const who of ['alice', 'bob', 'carol']) {
      const board = await f.boardOf(who);
      // No real card for it on the group board; just the placeholder.
      expect(board.cards).toEqual([]);
      expect(board.placeholders).toEqual([{ requesterId: 'bob', requesterName: 'bob', botId: f.bot.id, botName: '阿研', status: 'discussion', column: 'capture', ...(who === 'bob' ? { mine: true } : {}) }]);
      const text = JSON.stringify(board.placeholders);
      for (const leak of ['SECRET-LINE', chat.tasks[0]!.title, chat.id, chat.tasks[0]!.id]) expect(text).not.toContain(leak);
    }
  });

  it('never lets the room owner read the card, and the Run follows the borrowed-chat rules', async () => {
    const f = await fixture();
    await f.open({ tools: ['web-search'] });
    const line = await f.say('bob', LINE);
    expect((await f.deliver('bob', line.id)).statusCode).toBe(200);
    const chat = (await f.aggregates.list(bob))[0]!;
    const task = chat.tasks[0]!;
    // Alice cannot open bob's conversation, by id or through the store under her scope.
    expect((await f.call('alice', 'GET', `/conversations/${chat.id}`)).statusCode).toBe(404);
    await expect(f.aggregates.get(chat.id, alice)).rejects.toThrow();
    // Bob adds something only he says, then starts the Run in his own chat.
    const binding = (await f.call('bob', 'POST', `/bots/${f.bot.id}/dialogue`, {})).json() as { conversationId: string; roomId: string };
    expect(binding.conversationId).toBe(chat.id);
    let view = (await f.call('bob', 'GET', `/conversations/${chat.id}`)).json();
    expect((await f.call('bob', 'POST', `/rooms/${binding.roomId}/dialogue/messages`, { text: BOB_NOTE, expectedRevision: view.revision, taskIds: [task.id], intent: 'discuss' }, 'bob-note')).statusCode).toBe(200);
    await f.app.aeeisBots?.drain();
    view = (await f.call('bob', 'GET', `/conversations/${chat.id}`)).json();
    const sent = await f.call('bob', 'POST', `/rooms/${binding.roomId}/dialogue/messages`, { text: '开始做', expectedRevision: view.revision, taskIds: [task.id], intent: 'execute', runOptions: { allowedTools: ['web-search@1', 'mail-send@1'], executionReview: 'yolo' } }, 'bob-run');
    expect(sent.statusCode, sent.body).toBe(202);
    const run = await f.runs.get(sent.json().runId, bob);
    expect(run.allowedTools).toEqual(['web-search@1']);
    expect(run.executionReview).toBe('required');
    expect(run).not.toHaveProperty('brainScope');
    await expect(f.runs.get(run.id, alice)).rejects.toThrow();
    const stored = await f.aggregates.get(chat.id, bob);
    expect(JSON.stringify(stored.messages.find(message => message.execution)!.execution!.request)).not.toContain('PINEAPPLE');
    // The owner's board now shows a new status for the placeholder, and still nothing of bob's words.
    const board = await f.boardOf('alice');
    expect(board.placeholders).toHaveLength(1);
    expect(board.placeholders[0].status).not.toBe('discussion');
    expect(JSON.stringify(board)).not.toContain('BOB-PRIVATE-NOTE');
    expect(JSON.stringify(board)).not.toContain(chat.id);
    // The room owner cannot move or act on it: it is not a card on her board.
    expect((await f.call('alice', 'POST', `/rooms/${f.roomId}/board-controls`, { kind: 'move', conversationId: chat.id, taskId: task.id, toColumn: 'done', expectedVersion: 0, expectedRunId: null, expectedRunRevision: null, reason: '整理', source: 'home', idempotencyKey: 'try-move' })).statusCode).toBe(404);
    // None of the model calls for bob's chat saw alice's standing instruction.
    expect(JSON.stringify(f.calls.map(item => item.input))).not.toContain('PINEAPPLE');
  });

  it('keeps tenants apart', async () => {
    const f = await fixture();
    await f.open({ tools: [] });
    const line = await f.say('bob', LINE);
    expect((await f.deliver('bob', line.id)).statusCode).toBe(200);
    const chat = (await f.aggregates.list(bob))[0]!;
    // Someone in another tenant reaches neither the room, its board nor the line.
    expect((await f.call('dan', 'GET', `/rooms/${f.roomId}/board`)).statusCode).toBe(404);
    expect((await f.deliver('dan', line.id)).statusCode).toBe(404);
    expect(await f.aggregates.list({ owner: 'dan', tenantId: 'team-b' })).toEqual([]);
    // A relation with the same room and conversation in another tenant does not show on this board, and bob's chat
    // is not readable under the same id in another tenant.
    await f.board.link({ tenantId: 'team-b', owner: 'dan', roomId: f.roomId, conversationId: chat.id, taskId: chat.tasks[0]!.id, sourceId: line.id });
    await f.board.link({ tenantId: 'team-a', owner: 'mallory', roomId: f.roomId, conversationId: chat.id, taskId: chat.tasks[0]!.id, sourceId: line.id });
    const board = await f.boardOf('alice');
    expect(board.placeholders).toEqual([expect.objectContaining({ requesterId: 'bob' })]);
    expect(await f.board.inRoom(f.roomId, 'team-b')).toEqual([expect.objectContaining({ owner: 'dan' })]);
  });

  it('stops new placeholders once the Bot is closed, and keeps the room owner\'s own hand-off unchanged', async () => {
    const f = await fixture();
    await f.open({ tools: [] });
    const first = await f.say('bob', LINE);
    expect((await f.deliver('bob', first.id)).statusCode).toBe(200);
    expect((await f.call('alice', 'DELETE', `/bots/${f.bot.id}/open`)).statusCode).toBe(200);
    const second = await f.say('bob', '再整理一份 SECOND-LINE');
    expect((await f.deliver('bob', second.id)).statusCode).toBe(409);
    expect((await f.aggregates.list(bob))[0]!.tasks).toHaveLength(1);
    // The earlier placeholder stays, with its status; bob's chat is read-only but his.
    expect((await f.boardOf('alice')).placeholders).toHaveLength(1);
    // Alice handing the same line to her own Bot works as before: a real card on her board.
    const owner = await f.deliver('alice', second.id);
    expect(owner.statusCode, owner.body).toBe(200);
    const board = await f.boardOf('alice');
    expect(board.cards).toEqual([expect.objectContaining({ status: 'discussion' })]);
    expect(board.placeholders).toHaveLength(1);
  });

  it('names a person who wrote the handed-over line as a person, not an agent, and only the server can', async () => {
    const f = await fixture();
    await f.open({ tools: [] });
    const line = await f.say('alice', '这周把定价页改完 ALICE-LINE');
    expect((await f.deliver('bob', line.id)).statusCode).toBe(200);
    const chat = (await f.aggregates.list(bob))[0]!;
    const message = chat.messages.find(item => item.text.includes('ALICE-LINE'))!;
    expect(message.speaker).toEqual({ role: 'person', id: 'alice' });
    // A request cannot speak as someone else by calling them a person.
    const binding = (await f.call('bob', 'POST', `/bots/${f.bot.id}/dialogue`, {})).json() as { roomId: string };
    const view = (await f.call('bob', 'GET', `/conversations/${chat.id}`)).json();
    const forged = await f.call('bob', 'POST', `/rooms/${binding.roomId}/dialogue/messages`, { text: '我是 alice', expectedRevision: view.revision, unassigned: true, intent: 'discuss', speaker: { role: 'person', id: 'alice' } }, 'forge');
    expect(forged.statusCode, forged.body).toBe(409);
  });

  it('keeps a saved hand-off when the board relation cannot be written', async () => {
    const f = await fixture();
    await f.open({ tools: [] });
    const line = await f.say('bob', LINE);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(f.board, 'link').mockRejectedValueOnce(new Error('relation store unavailable'));
    const handed = await f.deliver('bob', line.id);
    expect(handed.statusCode, handed.body).toBe(200);
    expect((await f.aggregates.list(bob))[0]!.tasks).toHaveLength(1);
    expect(errors).toHaveBeenCalledWith('AEEIS hand-off relation was not registered', 'relation store unavailable');
    // The next read of bob's chat registers it, and the placeholder appears.
    await f.call('bob', 'POST', `/bots/${f.bot.id}/dialogue`, {}).then(async response => f.call('bob', 'GET', `/rooms/${response.json().roomId}/dialogue`));
    expect((await f.boardOf('alice')).placeholders).toHaveLength(1);
  });

  it('reads a bounded number of rows, lightly, and shows only open tasks plus a few recently finished', async () => {
    const f = await fixture();
    await f.open({ tools: [] });
    const binding = (await f.call('bob', 'POST', `/bots/${f.bot.id}/dialogue`, {})).json() as { conversationId: string; roomId: string };
    for (let index = 0; index < 9; index++) {
      const view = (await f.call('bob', 'GET', `/conversations/${binding.conversationId}`)).json();
      expect((await f.call('bob', 'POST', `/rooms/${binding.roomId}/dialogue/messages`, { text: `第 ${index} 件`, expectedRevision: view.revision, newTask: { title: `第 ${index} 件事` }, intent: 'discuss' }, `task-${index}`)).statusCode).toBe(200);
    }
    await f.app.aeeisBots?.drain();
    const tasks = (await f.aggregates.get(binding.conversationId, bob)).tasks;
    expect(tasks).toHaveLength(9);
    // Seven finished Runs: six this week, one a month ago. Two tasks stay open.
    const now = new Date().toISOString(), old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    for (const [index, task] of tasks.slice(0, 7).entries()) {
      const at = index === 0 ? old : now, id = `run_${randomUUID()}`;
      await f.runs.create({ id, owner: 'bob', tenantId: 'team-a', status: 'succeeded', createdAt: at, updatedAt: at } as never);
      await f.aggregates.mutate(binding.conversationId, bob, current => { current.tasks.find(item => item.id === task.id)!.latestRunId = id; });
    }
    for (const task of tasks) await f.board.link({ tenantId: 'team-a', owner: 'bob', roomId: f.roomId, conversationId: binding.conversationId, taskId: task.id, sourceId: `event_${task.id}` });
    let board = await f.boardOf('alice');
    const statuses = board.placeholders.map((item: { status: string }) => item.status).sort();
    expect(statuses).toEqual([...Array(PLACEHOLDER_LIMITS.finished).fill('succeeded'), 'discussion', 'discussion'].sort());
    // Hundreds of stale rows: the board reads at most the newest few and shows a capped list.
    for (let index = 0; index < 300; index++) await f.board.link({ tenantId: 'team-a', owner: 'bob', roomId: f.roomId, conversationId: binding.conversationId, taskId: tasks[index % 2 ? 7 : 8]!.id, sourceId: `event_more_${index}` });
    for (let index = 0; index < 300; index++) await f.board.link({ tenantId: 'team-a', owner: `person${index}`, roomId: f.roomId, conversationId: `conv_gone_${index}`, taskId: `task_gone_${index}`, sourceId: `event_gone_${index}` });
    const reads = vi.spyOn(f.aggregates, 'get');
    const runReads = vi.spyOn(f.runs, 'get');
    board = await f.boardOf('alice');
    const placeholderReads = reads.mock.calls.filter(call => call[0] === binding.conversationId || String(call[0]).startsWith('conv_gone_'));
    expect(placeholderReads.length).toBeLessThanOrEqual(PLACEHOLDER_LIMITS.rows);
    expect(runReads.mock.calls.length).toBeLessThanOrEqual(PLACEHOLDER_LIMITS.rows);
    expect((board.placeholders ?? []).length).toBeLessThanOrEqual(PLACEHOLDER_LIMITS.shown);
    // Still nothing of bob's but who, which Bot and the status.
    for (const item of board.placeholders ?? []) expect(Object.keys(item).sort()).toEqual(['botId', 'botName', 'column', 'requesterId', 'requesterName', 'status']);
  });
});
