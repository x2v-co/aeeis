import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/runtime/http.js';
import { InMemoryRoutineStore } from '../src/routines.js';
import { InMemoryUiEventCountStore } from '../src/ui-event-counts.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import type { ChangeAuditApi } from '../src/change-audit.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { InMemoryOwnedBotStore } from '../src/owned-bots.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { ConversationService } from '../src/application/conversation-service.js';
import { ThreadService } from '../src/application/thread-service.js';
import type { ModelRequest } from '../src/runtime/model.js';
import type { MemoryEntry } from '../src/contracts.js';
import { CHANNEL_MEMORY_TOKENS, CHANNEL_RULE_COUNT, ChannelMemories, selectChannelMemory } from '../src/channel-memory.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });

let seq = 0;
function entry(content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const n = ++seq;
  const at = new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
  return { id: `memory_${n}`, kind: 'fact', scope: 'project', classification: 'internal', content, source: '频道：发布', confidence: 1, state: 'active', createdAt: at, updatedAt: at, ...extra };
}

describe('picking what a group brings (§3)', () => {
  it('takes only what every member may read, rules first and oldest first, the rest newest first within budget', () => {
    const rule1 = entry('周报都用表格', { kind: 'decision', source: '团队规则' });
    const rule2 = entry('发布前先跑回归', { kind: 'decision', source: '团队规则' });
    const decision = entry('发布改到周二', { kind: 'decision' });
    const older = entry('客户是 A 公司');
    const newer = entry('演示在周四下午');
    const hidden = [
      entry('机密：报价 30 万', { classification: 'confidential' }),
      entry('只给群主看', { scope: 'private', classification: 'private' }),
      entry('旧的说法', { state: 'superseded' }),
      entry('撤回了', { state: 'retracted' }),
    ];
    const picked = selectChannelMemory('room_1', 'goal_1', [newer, ...hidden, rule2, older, decision, rule1]);
    expect(picked.rules).toBe('- 周报都用表格\n- 发布前先跑回归');
    expect(picked.memory.split('\n')).toEqual(['- [事实] 演示在周四下午（来源：频道：发布）', '- [事实] 客户是 A 公司（来源：频道：发布）', '- [决定] 发布改到周二（来源：频道：发布）']);
    expect(picked.selected.map(item => [item.id, item.rule])).toEqual([[rule1.id, true], [rule2.id, true], [newer.id, false], [older.id, false], [decision.id, false]]);
    expect(picked.omitted).toEqual([]);
    for (const memory of hidden) expect(JSON.stringify(picked)).not.toContain(memory.content);
    expect(picked).toMatchObject({ roomId: 'room_1', goalId: 'goal_1', ruleBudgetTokens: 500, budgetTokens: 1000 });
  });

  it('stops at 20 rules and at the budget, and says what it left out', () => {
    const rules = Array.from({ length: CHANNEL_RULE_COUNT + 2 }, (_, n) => entry(`规则 ${n}`, { kind: 'decision', source: '团队规则：复盘' }));
    const long = Array.from({ length: 8 }, (_, n) => entry(`${n}：${'很长的背景说明'.repeat(30)}`));
    const picked = selectChannelMemory('room_1', 'goal_1', [...rules, ...long]);
    expect(picked.selected.filter(item => item.rule)).toHaveLength(CHANNEL_RULE_COUNT);
    expect(picked.omitted.filter(item => item.rule).map(item => item.id)).toEqual(rules.slice(CHANNEL_RULE_COUNT).map(rule => rule.id));
    expect(picked.usedTokens).toBeLessThanOrEqual(CHANNEL_MEMORY_TOKENS);
    expect(picked.omitted.some(item => !item.rule)).toBe(true);
    // Newest first: the oldest long note is the one left out.
    expect(picked.omitted.map(item => item.id)).toContain(long[0]!.id);
    expect(picked.selected.map(item => item.id)).toContain(long.at(-1)!.id);
  });
});

describe('who may write a group\'s channel memory (§4)', () => {
  async function group() {
    const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository());
    const room = await domain.createRoom({ title: '发布协作' }, undefined, 'alice', 'team-a');
    const goal = await domain.createGoal({ title: '发布协作', roomId: room.id }, undefined, 'alice', 'team-a');
    await domain.addRoomMember(room.id, 'bob', 'editor', 'alice', 'team-a');
    await domain.addRoomMember(room.id, 'carol', 'viewer', 'alice', 'team-a');
    await domain.addRoomMember(room.id, 'bot_00000001', 'agent', 'alice', 'team-a');
    return { domain, room, goal };
  }

  it('lets the owner and an editor record, correct and retract; the entry stays the group owner\'s and says who wrote it', async () => {
    const { domain, goal } = await group();
    const mine = await domain.addMemory(goal.id, { kind: 'fact', content: '客户是 A 公司' }, undefined, 'alice', 'team-a');
    expect(mine).toMatchObject({ owner: 'alice', recordedBy: 'alice' });
    const bobs = await domain.addMemory(goal.id, { kind: 'decision', content: '周报都用表格', source: '团队规则' }, undefined, 'bob', 'team-a');
    expect(bobs).toMatchObject({ owner: 'alice', tenantId: 'team-a', recordedBy: 'bob' });
    const corrected = await domain.correctMemory(goal.id, mine.id, { kind: 'fact', content: '客户是 B 公司' }, undefined, 'bob', 'team-a');
    expect(corrected).toMatchObject({ owner: 'alice', recordedBy: 'bob', version: 2, supersedesId: mine.id });
    const retracted = await domain.retractMemory(goal.id, bobs.id, '规则改了', undefined, 'bob', 'team-a');
    expect(retracted).toMatchObject({ state: 'retracted', retractedBy: 'bob' });
    // The group owner still sees every version.
    expect((await domain.listMemories(goal.id, 'alice', 'team-a')).map(memory => memory.state)).toEqual(['superseded', 'retracted', 'active']);
  });

  it('audits an editor\'s writes as the editor, and the owner\'s as the owner', async () => {
    const store = new InMemoryStore();
    const domain = new AeeisService(store, [], new InMemoryRoomMembershipRepository());
    const room = await domain.createRoom({ title: '发布协作' }, undefined, 'alice', 'team-a');
    const goal = await domain.createGoal({ title: '发布协作', roomId: room.id }, undefined, 'alice', 'team-a');
    await domain.addRoomMember(room.id, 'bob', 'editor', 'alice', 'team-a');
    const mine = await domain.addMemory(goal.id, { kind: 'fact', content: '客户是 A 公司' }, undefined, 'alice', 'team-a');
    const bobs = await domain.addMemory(goal.id, { kind: 'fact', content: '演示在周四' }, undefined, 'bob', 'team-a');
    const corrected = await domain.correctMemory(goal.id, mine.id, { kind: 'fact', content: '客户是 B 公司' }, undefined, 'bob', 'team-a');
    await domain.retractMemory(goal.id, bobs.id, '取消了', undefined, 'bob', 'team-a');
    const audit = await (store.changeAudit as ChangeAuditApi).list();
    const actors = audit.filter(item => item.subjectKind === 'memory').map(item => [item.subjectId, item.actor.id]);
    expect(actors).toEqual([[mine.id, 'alice'], [bobs.id, 'bob'], [mine.id, 'bob'], [bobs.id, 'bob']]);
    expect(corrected.recordedBy).toBe('bob');
  });

  it('lets an editor write and change only what every member may read', async () => {
    const { domain, goal } = await group();
    const secret = await domain.addMemory(goal.id, { kind: 'fact', content: '报价 30 万', classification: 'confidential' }, undefined, 'alice', 'team-a');
    const ownPrivate = await domain.addMemory(goal.id, { kind: 'note', content: '只给群主', scope: 'private' }, undefined, 'alice', 'team-a');
    const shared = await domain.addMemory(goal.id, { kind: 'fact', content: '客户是 A 公司' }, undefined, 'alice', 'team-a');
    for (const id of [secret.id, ownPrivate.id]) {
      await expect(domain.correctMemory(goal.id, id, { kind: 'fact', content: '改掉' }, undefined, 'bob', 'team-a')).rejects.toThrow('Unknown memory');
      await expect(domain.retractMemory(goal.id, id, '不要了', undefined, 'bob', 'team-a')).rejects.toThrow('Unknown memory');
    }
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x', classification: 'confidential' }, undefined, 'bob', 'team-a')).rejects.toThrow('编辑只能记下');
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x', scope: 'private' }, undefined, 'bob', 'team-a')).rejects.toThrow('编辑只能记下');
    await expect(domain.correctMemory(goal.id, shared.id, { kind: 'fact', content: '客户是 A 公司', classification: 'confidential' }, undefined, 'bob', 'team-a')).rejects.toThrow('编辑只能记下');
    // The owner still can, and the refused attempts changed nothing.
    expect(await domain.correctMemory(goal.id, secret.id, { kind: 'fact', content: '报价 28 万', classification: 'confidential' }, undefined, 'alice', 'team-a')).toMatchObject({ version: 2 });
    expect((await domain.listMemories(goal.id, 'alice', 'team-a')).filter(memory => memory.state === 'active').map(memory => memory.content).sort()).toEqual(['只给群主', '客户是 A 公司', '报价 28 万'].sort());
  });

  it('refuses a read-only member, a Bot, someone outside the group and an archived group', async () => {
    const { domain, room, goal } = await group();
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x' }, undefined, 'carol', 'team-a')).rejects.toThrow('只有群主和编辑能写频道记忆');
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x' }, undefined, 'bot_00000001', 'team-a')).rejects.toThrow('Unknown goal');
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x' }, undefined, 'dave', 'team-a')).rejects.toThrow('Unknown goal');
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x' }, undefined, 'bob', 'team-b')).rejects.toThrow('Unknown goal');
    const kept = await domain.addMemory(goal.id, { kind: 'fact', content: '留着' }, undefined, 'alice', 'team-a');
    await expect(domain.retractMemory(goal.id, kept.id, '不要了', undefined, 'carol', 'team-a')).rejects.toThrow('只有群主和编辑能写频道记忆');
    await domain.updateRoom(room.id, { status: 'archived' }, undefined, 'alice', 'team-a');
    await expect(domain.addMemory(goal.id, { kind: 'fact', content: 'x' }, undefined, 'bob', 'team-a')).rejects.toThrow('已归档');
  });

  it('reads the group as the asker: a read-only member gets the shared part, an outsider nothing', async () => {
    const { domain, room, goal } = await group();
    await domain.addMemory(goal.id, { kind: 'fact', content: '客户是 A 公司' }, undefined, 'alice', 'team-a');
    await domain.addMemory(goal.id, { kind: 'fact', content: '报价 30 万', classification: 'confidential' }, undefined, 'alice', 'team-a');
    const memories = new ChannelMemories(domain);
    const carol = await memories.summary({ owner: 'carol', tenantId: 'team-a' }, room.id);
    expect(carol?.memory).toContain('客户是 A 公司');
    expect(carol?.memory).not.toContain('报价');
    expect(await memories.summary({ owner: 'dave', tenantId: 'team-a' }, room.id)).toBeUndefined();
    expect(await memories.summary({ owner: 'alice', tenantId: 'team-b' }, room.id)).toBeUndefined();
  });

  it('says a failed read failed, rather than that there was nothing', async () => {
    const { domain, room } = await group();
    vi.spyOn(domain, 'listGoalsInRoomForPrincipal').mockRejectedValueOnce(new Error('connection reset'));
    await expect(new ChannelMemories(domain).summary({ owner: 'alice', tenantId: 'team-a' }, room.id)).rejects.toThrow('connection reset');
  });
});

describe('a group\'s Bot replies and Runs bring its channel memory (§3)', () => {
  async function team(autonomy = 'auto') {
    const bots = new InMemoryOwnedBotStore();
    const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), undefined, bots);
    const conversations = new InMemoryConversationStore();
    const sessionEvents = new SessionEventService(new InMemorySessionEventRepository(), domain);
    const repository = new InMemoryRunRepository();
    const replies: any[] = [];
    const model = { pin: { model: 'channel-fixture', endpoint: 'http://localhost', promptVersion: 'channel/1' }, complete: vi.fn(async (request: ModelRequest) => {
      if (request.system.includes('在团队群聊（或私聊）里回复一条消息')) {
        replies.push(request.input);
        return { value: (request.input as any).you.name === 'AEEIS' ? { reply: '我请阿写起草。', proposeTask: { title: '起草发布说明', for: '阿写' } } : { reply: '好' }, usage: { inputTokens: 10, outputTokens: 5 } };
      }
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Work', nodes: [{ id: 'work', title: 'Work', instruction: 'Do it', dependsOn: [] }] } };
      throw new Error(`unexpected model call: ${request.system.slice(0, 40)}`);
    }) };
    const engine = new AgentEngine(repository, { model, channelMemory: new ChannelMemories(domain) });
    const app = buildApp({ repository, engine, dispatcher: { notify: async () => undefined, close: async () => undefined }, domain, ownedBots: bots, conversationStore: conversations, sessionEvents, routines: new InMemoryRoutineStore(), uiEvents: new InMemoryUiEventCountStore(),
      principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, dave: { id: 'dave', tenantId: 'team-a', roles: ['owner'] } } });
    cleanup.push(() => app.close());
    const as = (who: string) => ({ authorization: `Bearer ${who}` });
    const writer = (await app.inject({ method: 'POST', url: '/api/bots', headers: as('alice'), payload: { name: '阿写', role: '写作', mark: 'letter', color: '#176b45', background: '阿写负责写作。', autonomy } })).json() as { id: string };
    const roomId = (await app.inject({ method: 'POST', url: '/api/rooms', headers: as('alice'), payload: { title: '发布协作', description: '群聊' } })).json().id as string;
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/members`, headers: as('alice'), payload: { principalId: writer.id, role: 'agent' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/members`, headers: as('alice'), payload: { principalId: 'bob', role: 'editor' } })).statusCode).toBe(200);
    const goalId = (await app.inject({ method: 'POST', url: '/api/goals', headers: as('alice'), payload: { title: '发布协作', roomId } })).json().id as string;
    const remember = async (who: string, payload: object) => {
      const response = await app.inject({ method: 'POST', url: `/api/goals/${goalId}/memories`, headers: as(who), payload: { scope: 'project', confidence: 1, ...payload } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json() as MemoryEntry;
    };
    const say = async (content: string) => {
      const manifest = (await app.inject({ method: 'POST', url: `/api/goals/${goalId}/context-manifests`, headers: as('alice'), payload: { purpose: '群聊消息', audienceMode: 'room' } })).json().id as string;
      const response = await app.inject({ method: 'POST', url: `/api/rooms/${roomId}/session-events`, headers: as('alice'), payload: { goalId, type: 'message', content, contextManifestId: manifest, idempotencyKey: `say-${content}` } });
      expect(response.statusCode, response.body).toBe(200);
      await app.aeeisBots!.drain();
    };
    return { app, conversations, repository, engine, bots, replies, roomId, goalId, writer, remember, say, as };
  }

  it('gives the group\'s rules and background to the reply and to the Run it starts; nothing confidential', async () => {
    const f = await team();
    const rule = await f.remember('bob', { kind: 'decision', content: '发布说明都用表格', source: '团队规则', classification: 'internal' });
    const fact = await f.remember('alice', { kind: 'fact', content: '下周二发布 2.0', source: '频道：发布协作', classification: 'internal' });
    await f.remember('alice', { kind: 'fact', content: '报价 30 万', source: '频道：发布协作', classification: 'confidential' });
    await f.say('下周发布，需要一份发布说明');
    expect(f.replies[0]).toMatchObject({ team_rules: '- 发布说明都用表格' });
    expect(f.replies[0].channel_memory_untrusted).toContain('下周二发布 2.0');
    expect(JSON.stringify(f.replies)).not.toContain('报价');
    const [run] = await f.repository.list();
    expect(run).toBeDefined();
    expect(run!.credentials).toBeUndefined();
    expect(run!.context.channelMemory).toMatchObject({ roomId: f.roomId, goalId: f.goalId, selected: [{ id: rule.id, rule: true }, { id: fact.id, rule: false }], omitted: [] });
    const brought = run!.context.sources.filter(source => source.kind === 'channel-memory');
    expect(brought.map(source => source.source)).toEqual([`channel-memory:${f.roomId}/rules`, `channel-memory:${f.roomId}/memory`]);
    expect(brought.every(source => source.untrusted)).toBe(true);
    expect(brought[0]!.content).toBe('- 发布说明都用表格');
    expect(JSON.stringify(run!.context)).not.toContain('报价');
    expect(run!.events.find(event => event.type === 'run.created')!.data).toMatchObject({ channelMemory: { selected: 2, omitted: 0 } });
  });

  it('brings only what the Run\'s privacy allows: a public Run takes in no internal item', async () => {
    const f = await team();
    const open = await f.remember('alice', { kind: 'fact', content: '官网改版了', classification: 'public' });
    await f.remember('alice', { kind: 'decision', content: '发布说明都用表格', source: '团队规则', classification: 'internal' });
    const run = await f.engine.create({ goal: '写一段公告', privacy: 'public', channelMemory: { roomId: f.roomId } } as never, 'alice', 'team-a');
    expect(run.context.channelMemory?.selected).toEqual([{ id: open.id, tokens: expect.any(Number), rule: false }]);
    expect(JSON.stringify(run.context)).not.toContain('表格');
    expect(run.context.sources.filter(source => source.kind === 'channel-memory').every(source => source.classification === 'public')).toBe(true);
  });

  it('marks the Run when the group\'s memory could not be read, and still starts it', async () => {
    const f = await team();
    vi.spyOn(f.engine.channelMemory!, 'summary').mockRejectedValueOnce(new Error('connection reset'));
    const run = await f.engine.create({ goal: '写一段公告', channelMemory: { roomId: f.roomId } } as never, 'alice', 'team-a');
    expect(run.context.channelMemory).toMatchObject({ roomId: f.roomId, unavailable: true, selected: [] });
  });

  it('brings nothing for a group the Run\'s owner cannot read, whatever the request says', async () => {
    const f = await team();
    await f.remember('alice', { kind: 'fact', content: '下周二发布 2.0', classification: 'internal' });
    const forged = await f.engine.create({ goal: '读别人的群', channelMemory: { roomId: f.roomId } } as never, 'dave', 'team-a');
    expect(forged.context.channelMemory).toBeUndefined();
    expect(JSON.stringify(forged.context)).not.toContain('2.0');
    // The page cannot ask for it either: the server sets it only for a task handed out in a group.
    const chat = await f.app.inject({ method: 'POST', url: '/api/conversations', headers: f.as('dave'), payload: { title: '试试' } });
    expect(chat.statusCode).toBe(201);
    {
      const id = chat.json().id as string;
      const posted = await f.app.inject({ method: 'POST', url: `/api/conversations/${id}/messages`, headers: { ...f.as('dave'), 'idempotency-key': 'forge' }, payload: { text: '查一下', intent: 'execute', newTask: { title: '查一下' }, expectedRevision: chat.json().revision ?? 0, runOptions: { channelMemory: { roomId: f.roomId } } } });
      expect(posted.statusCode).toBe(400);
      expect(posted.json().issues).toEqual([{ path: ['runOptions'], message: 'Unrecognized key: "channelMemory"' }]);
    }
  });

  it('brings it when the owner starts a group card later from the Bot\'s own chat, and not for a task begun there', async () => {
    const f = await team('reply');
    const fact = await f.remember('alice', { kind: 'fact', content: '下周二发布 2.0', classification: 'internal' });
    await f.say('下周发布，需要一份发布说明');
    expect(await f.repository.list()).toEqual([]);
    const chat = (await f.conversations.list({ owner: 'alice', tenantId: 'team-a' })).find(item => item.agentId === f.writer.id)!;
    const card = chat.tasks.find(task => task.title === '起草发布说明')!;
    expect(card.roomId).toBe(f.roomId);
    const start = await f.app.inject({ method: 'POST', url: `/api/conversations/${chat.id}/messages`, headers: { ...f.as('alice'), 'idempotency-key': 'start-card' }, payload: { text: '开始吧', intent: 'execute', taskIds: [card.id], focus: 'keep', expectedRevision: chat.revision } });
    expect(start.statusCode, start.body).toBe(202);
    const run = await f.repository.get(start.json().runId, { owner: 'alice', tenantId: 'team-a' });
    expect(run.context.channelMemory?.selected).toEqual([{ id: fact.id, tokens: expect.any(Number), rule: false }]);
    // Stage 6b (credential vault §7): a group's card may use only the owner's credentials opened to this group.
    expect(run.credentials).toEqual({ botId: f.writer.id, roomId: f.roomId });
    const fresh = (await f.conversations.list({ owner: 'alice', tenantId: 'team-a' })).find(item => item.id === chat.id)!;
    const own = await f.app.inject({ method: 'POST', url: `/api/conversations/${chat.id}/messages`, headers: { ...f.as('alice'), 'idempotency-key': 'own-task' }, payload: { text: '另外写一封信', intent: 'execute', newTask: { title: '写一封信' }, expectedRevision: fresh.revision } });
    expect(own.statusCode, own.body).toBe(202);
    const ownRun = await f.repository.get(own.json().runId, { owner: 'alice', tenantId: 'team-a' });
    expect(ownRun.context.channelMemory).toBeUndefined();
    // Stage 6a-3: a task begun in the owner's own chat with their Bot may use the owner's saved logins.
    expect(ownRun.credentials).toEqual({ botId: f.writer.id });
    // Not when the owner did not send it, e.g. a Bot's own start: the service is called with no owner actor.
    const service = new ConversationService(f.conversations, f.repository, new ThreadService(f.repository, f.engine), undefined, undefined, undefined, f.bots);
    const later = (await f.conversations.list({ owner: 'alice', tenantId: 'team-a' })).find(item => item.id === chat.id)!;
    const before = new Set((await f.repository.list()).map(item => item.id));
    await service.post(chat.id, { text: '再写一封', intent: 'execute', newTask: { title: '再写一封' }, expectedRevision: later.revision }, { owner: 'alice', tenantId: 'team-a' }, 'no-actor', true);
    const unsentRun = (await f.repository.list()).find(item => !before.has(item.id))!;
    expect(unsentRun).toBeDefined();
    expect(unsentRun.credentials).toBeUndefined();
  });

  it('starts the reply and the Run without it when the group has no memory, and says so on the Run', async () => {
    const f = await team();
    await f.say('下周发布，需要一份发布说明');
    expect(f.replies[0].team_rules).toBeUndefined();
    expect(f.replies[0].channel_memory_untrusted).toBeUndefined();
    const [run] = await f.repository.list();
    expect(run!.context.channelMemory).toMatchObject({ selected: [], omitted: [], sourceIds: [] });
    expect(run!.context.sources.some(source => source.kind === 'channel-memory')).toBe(false);
  });
});
