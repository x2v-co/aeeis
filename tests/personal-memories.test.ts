import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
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
import { sharedRunView, withoutPersonalMemory } from '../src/runtime/run-debug.js';
import { brainBundleSchema } from '../src/brain.js';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption } from '../src/content-encryption.js';
import {
  BOT_MEMORY_LIMIT, InMemoryPersonalMemoryStore, JsonPersonalMemoryStore, MEMORY_SUMMARY_TITLE, MemoryProblem, PERSON_MEMORY_LIMIT, PersonalMemories,
  estimateTokens, memorySecretKind, rememberedText, selectMemorySummary, type PersonalMemory,
} from '../src/personal-memories.js';

// Stage 5a of docs/design/2026-12-02-memory.md: 我的记忆 and each Bot's own memory, written by hand or by saying
// 「记住：……」, a 2000-token summary in every Run of the owner's own chats, and nothing of it anywhere else.
const alice = { owner: 'alice', tenantId: 'team-a' };
const bob = { owner: 'bob', tenantId: 'team-a' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); configureContentEncryption(undefined); });

const bots = (owned: Record<string, string[]>) => ({ ownedBotIds: async (scope: { owner: string }) => owned[scope.owner] ?? [] });
function service(owned: Record<string, string[]> = { alice: ['bot-a', 'bot-b'] }, now = () => Date.parse('2026-12-02T08:00:00Z')) {
  const store = new InMemoryPersonalMemoryStore();
  return { store, memories: new PersonalMemories(store, bots(owned), now) };
}
let seq = 0;
function row(extra: Partial<PersonalMemory>): PersonalMemory {
  const id = `mem_00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  return { schemaVersion: 1, tenantId: 'team-a', owner: 'alice', id, rootId: id, version: 1, scopeRef: 'person:alice', status: 'active', kind: 'fact', text: '一条记忆', priority: 'normal', audience: 'owner', sourceRefs: [], useCount: 0, proposedBy: { kind: 'person', id: 'alice' }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...extra };
}

describe('writing memories by hand (§4, §6)', () => {
  it('keeps each person to their own scope and their own live Bots', async () => {
    const { memories } = service({ alice: ['bot-a'], bob: ['bot-z'] });
    const mine = await memories.create(alice, { scope: 'person:alice', text: 'alice 的周报每周五下午发', kind: 'practice', pinned: true });
    expect(mine).toMatchObject({ scopeRef: 'person:alice', status: 'active', kind: 'practice', priority: 'pinned', version: 1, proposedBy: { kind: 'person', id: 'alice' } });
    expect(mine).not.toHaveProperty('tenantId');
    await expect(memories.page(bob, 'person:alice')).rejects.toMatchObject({ status: 403 });
    await expect(memories.create(bob, { scope: 'bot:bot-a', text: 'bob 想写进 alice 的 Bot' })).rejects.toMatchObject({ status: 404 });
    await expect(memories.revise(bob, mine.id, { text: '改掉' })).rejects.toMatchObject({ status: 404 });
    await expect(memories.retract(bob, mine.id, { reason: '不要' })).rejects.toMatchObject({ status: 404 });
    // Another tenant with the same person id sees nothing.
    expect((await memories.page({ owner: 'alice', tenantId: 'team-b' }, 'person:alice')).memories).toEqual([]);
    // Only my memory can be marked for some Bots, and only for my own.
    await expect(memories.create(alice, { scope: 'person:alice', text: '只给别人的 Bot', bots: ['bot-z'] })).rejects.toThrow('只能选你自己的 Bot');
    await expect(memories.create(alice, { scope: 'bot:bot-a', text: 'Bot 记忆不分 Bot', bots: ['bot-a'] })).rejects.toThrow(MemoryProblem);
  });

  it('revises into a new version, keeps the old one as history and asks for a reason to retract', async () => {
    const { memories } = service();
    const first = await memories.create(alice, { scope: 'bot:bot-a', text: '这个仓库的测试用 npm test', kind: 'practice' });
    const pinnedOnly = await memories.revise(alice, first.id, { pinned: true, validUntil: '2026-12-31' });
    expect(pinnedOnly).toMatchObject({ id: first.id, version: 1, priority: 'pinned', validUntil: '2026-12-31' });
    const second = await memories.revise(alice, first.id, { text: '这个仓库的测试用 npm run test:serial' });
    expect(second).toMatchObject({ rootId: first.id, version: 2, priority: 'pinned', validUntil: '2026-12-31', text: '这个仓库的测试用 npm run test:serial' });
    await expect(memories.revise(alice, first.id, { text: '再改旧的' })).rejects.toMatchObject({ status: 409 });
    await expect(memories.retract(alice, second.id, { reason: '' })).rejects.toThrow();
    const gone = await memories.retract(alice, second.id, { reason: '改用 make test 了' });
    expect(gone).toMatchObject({ status: 'retracted', retractReason: '改用 make test 了' });
    const page = await memories.page(alice, 'bot:bot-a');
    expect(page.activeCount).toBe(0);
    expect(page.memories.map(item => [item.version, item.status])).toEqual([[2, 'retracted'], [1, 'superseded']]);
    expect((await memories.summary(alice, { botId: 'bot-a' })).selected).toEqual([]);
  });

  it('refuses anything that looks like a key, a password or an ID number, and keeps nothing of it', async () => {
    const { memories, store } = service();
    for (const text of ['我的 OpenAI key 是 sk-proj-abcdefghijklmnop1234', 'token: ghp_abcdefghijklmnopqrstuvwxyz0123', 'password=hunter2hunter2', '服务器密码是 Tr0ub4dor&3', '身份证 110101199003071234', '-----BEGIN RSA PRIVATE KEY-----']) {
      expect(memorySecretKind(text), text).toBeDefined();
      await expect(memories.create(alice, { scope: 'person:alice', text }), text).rejects.toMatchObject({ status: 400 });
    }
    const first = await memories.create(alice, { scope: 'person:alice', text: '喜欢先看结论再看过程' });
    await expect(memories.revise(alice, first.id, { text: 'api_key: abcdef123456' })).rejects.toMatchObject({ status: 400 });
    expect(memorySecretKind('周报每周五发；测试 token 预算是 2000')).toBeUndefined();
    expect((await store.list('team-a', 'alice', ['person:alice'])).map(item => item.text)).toEqual(['喜欢先看结论再看过程']);
  });

  it('stops at 2000 active memories a person and 1000 a Bot, counting only active ones', async () => {
    const { memories, store } = service();
    await store.write('team-a', 'alice', 'bot:bot-a', [], () => ({ upsert: Array.from({ length: BOT_MEMORY_LIMIT }, () => row({ scopeRef: 'bot:bot-a' })), result: undefined }));
    await expect(memories.create(alice, { scope: 'bot:bot-a', text: '第 1001 条' })).rejects.toThrow('已经有 1000 条记忆');
    const [oldest] = (await memories.page(alice, 'bot:bot-a')).memories;
    await memories.retract(alice, oldest!.id, { reason: '整理' });
    expect((await memories.create(alice, { scope: 'bot:bot-a', text: '撤回一条后能记新的' })).status).toBe('active');
    await expect(memories.create(alice, { scope: 'bot:bot-a', text: '又满了' })).rejects.toMatchObject({ status: 409 });
    // My memory has its own, larger limit.
    await store.write('team-a', 'alice', 'person:alice', [], () => ({ upsert: Array.from({ length: PERSON_MEMORY_LIMIT - 1 }, () => row({})), result: undefined }));
    await memories.create(alice, { scope: 'person:alice', text: '第 2000 条' });
    await expect(memories.create(alice, { scope: 'person:alice', text: '第 2001 条' })).rejects.toThrow('你已经有 2000 条记忆');
  });

  it('serializes concurrent writes to one scope so the limit holds', async () => {
    const { memories, store } = service();
    await store.write('team-a', 'alice', 'bot:bot-b', [], () => ({ upsert: Array.from({ length: BOT_MEMORY_LIMIT - 2 }, () => row({ scopeRef: 'bot:bot-b' })), result: undefined }));
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => memories.create(alice, { scope: 'bot:bot-b', text: `并发 ${index}` })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
    expect((await memories.page(alice, 'bot:bot-b')).activeCount).toBe(BOT_MEMORY_LIMIT);
  });

  it('exports every scope as aeeis-brain-bundle/1, with history', async () => {
    const { memories } = service({ alice: ['bot-a'] });
    const fact = await memories.create(alice, { scope: 'person:alice', text: 'alice 住在上海', kind: 'fact' });
    await memories.revise(alice, fact.id, { text: 'alice 住在杭州' });
    await memories.create(alice, { scope: 'bot:bot-a', text: '部署前先跑 npm run verify', kind: 'practice' });
    await memories.create(bob, { scope: 'person:bob', text: 'bob 的事不在 alice 的导出里' });
    const exported = await memories.export(alice);
    expect(exported.schemaVersion).toBe('aeeis-memory-export/1');
    expect(exported.bundles.map(bundle => bundle.scopeRef)).toEqual(['person:alice', 'bot:bot-a']);
    for (const bundle of exported.bundles) expect(() => brainBundleSchema.parse(bundle)).not.toThrow();
    expect(exported.bundles[0]!.claims.map(claim => [claim.version, claim.state, claim.content])).toEqual([[1, 'retracted', 'alice 住在上海'], [2, 'active', 'alice 住在杭州']]);
    expect(exported.bundles[1]!.claims[0]).toMatchObject({ kind: 'note', content: '部署前先跑 npm run verify' });
    expect(Object.values(exported.details).map(item => item.status)).toEqual(['superseded', 'active', 'active']);
    expect(JSON.stringify(exported)).not.toContain('bob');
  });

  it('keeps a JSON file and reads it back after a restart', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'aeeis-memories-')), 'personal-memories.json');
    const first = new PersonalMemories(new JsonPersonalMemoryStore(path), bots({ alice: ['bot-a'] }));
    const saved = await first.create(alice, { scope: 'bot:bot-a', text: '周会在周一上午' });
    const again = new PersonalMemories(new JsonPersonalMemoryStore(path), bots({ alice: ['bot-a'] }));
    expect((await again.page(alice, 'bot:bot-a')).memories.map(item => item.id)).toEqual([saved.id]);
  });

  it('seals the text with the tenant key when content encryption is on', async () => {
    configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore()));
    const { sealPersonalMemory } = await import('../src/personal-memories.js');
    const sealed = await sealPersonalMemory(row({ text: '只给 alice 看的偏好' }));
    expect(JSON.stringify(sealed)).not.toContain('只给 alice 看的偏好');
  });
});

describe('the memory summary of a Run (§5, §11.2, §11.5)', () => {
  it('reads my memory in all my Bots unless marked for some, and only this Bot\'s own memory', async () => {
    const { memories } = service();
    await memories.create(alice, { scope: 'person:alice', text: 'alice 喜欢先看结论' });
    await memories.create(alice, { scope: 'person:alice', text: '只给阿研：引用要带链接', bots: ['bot-a'] });
    await memories.create(alice, { scope: 'person:alice', text: '已经过期的出差安排', validUntil: '2026-12-01' });
    await memories.create(alice, { scope: 'bot:bot-a', text: '阿研：发布日是周三' });
    await memories.create(alice, { scope: 'bot:bot-b', text: '阿写：发布日是周四' });
    const texts = async (botId?: string) => (await memories.summary(alice, botId ? { botId } : {})).content;
    expect(await texts('bot-a')).toContain('只给阿研');
    expect(await texts('bot-a')).toContain('发布日是周三');
    expect(await texts('bot-a')).not.toContain('周四');
    expect(await texts('bot-b')).toContain('发布日是周四');
    expect(await texts('bot-b')).not.toContain('周三');
    expect(await texts('bot-b')).not.toContain('只给阿研');
    expect(await texts()).toContain('alice 喜欢先看结论');
    expect(await texts()).not.toContain('只给阿研');
    expect(await texts('bot-a')).not.toContain('出差');
    // A Bot that is not alice's reads none of its memory, whatever id is asked for.
    expect(await texts('bot-z')).not.toContain('发布日');
    expect((await memories.summary(bob, { botId: 'bot-a' })).selected).toEqual([]);
  });

  it('cuts by priority, not by position: pinned ones stay, each side has half and lends what it leaves', () => {
    const long = (label: string) => `${label}：${'很长的一段背景'.repeat(40)}`;
    const person = [row({ text: long('旧的普通'), updatedAt: '2026-11-01T00:00:00.000Z' }), row({ text: long('新的普通'), updatedAt: '2026-12-01T00:00:00.000Z' }), row({ text: long('置顶'), priority: 'pinned', updatedAt: '2026-10-01T00:00:00.000Z' }), row({ text: long('再一条'), updatedAt: '2026-11-15T00:00:00.000Z' })];
    const each = estimateTokens(long('置顶'));
    expect(each).toBeGreaterThan(250);
    expect(each).toBeLessThan(400);
    const onlyMine = selectMemorySummary(person, []);
    expect(onlyMine.usedTokens).toBeLessThanOrEqual(2000);
    // With no Bot memory my side may use the whole budget, in priority order.
    expect(onlyMine.content.indexOf('置顶')).toBeLessThan(onlyMine.content.indexOf('新的普通'));
    expect(onlyMine.selected.map(item => item.pinned)).toContain(true);
    // A full Bot side: each keeps its half; the pinned one is always in.
    const botSide = [row({ scopeRef: 'bot:bot-a', text: long('Bot 一') }), row({ scopeRef: 'bot:bot-a', text: long('Bot 二') }), row({ scopeRef: 'bot:bot-a', text: long('Bot 三') }), row({ scopeRef: 'bot:bot-a', text: long('Bot 四') })];
    const both = selectMemorySummary(person, botSide);
    expect(both.usedTokens).toBeLessThanOrEqual(2000);
    expect(both.selected.filter(item => item.side === 'person').length).toBeGreaterThanOrEqual(2);
    expect(both.selected.filter(item => item.side === 'bot').length).toBeGreaterThanOrEqual(2);
    expect(both.content).toContain('置顶');
    expect(both.content).not.toContain('旧的普通');
    expect(both.omitted.length + both.selected.length).toBe(8);
    expect(both.omitted.some(item => item.side === 'person')).toBe(true);
    // A short one after a long one that did not fit still goes in; nothing is cut in the middle.
    const withShort = selectMemorySummary([...person, row({ text: '短的', updatedAt: '2026-09-01T00:00:00.000Z' })], botSide);
    expect(withShort.content).toContain('短的');
    for (const line of withShort.content.split('\n').slice(1)) expect(line.endsWith('很长的一段背景') || line.endsWith('短的')).toBe(true);
  });
});

describe('「记住」 in a chat, the Run, and who sees what (§10)', () => {
  async function fixture() {
    const owned = new InMemoryOwnedBotStore();
    const memberships = new InMemoryRoomMembershipRepository();
    const domain = new AeeisService(new InMemoryStore(), [], memberships, undefined, owned);
    const events = new SessionEventService(new InMemorySessionEventRepository(), domain);
    const aggregates = new InMemoryConversationStore(); await aggregates.init();
    const runs = new InMemoryRunRepository();
    const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async scope => (await owned.list(scope)).filter(bot => !bot.retiredAt).map(bot => bot.id) });
    const prompts: string[] = [];
    const replies: any[] = [];
    const engine = new AgentEngine(runs, { personalMemory: memories, model: { pin: { model: 'memory-test', endpoint: 'http://localhost', promptVersion: 'fixture/1' }, complete: async request => {
      prompts.push(JSON.stringify(request.input));
      if (request.system.includes('只讨论，不执行')) replies.push(request.input);
      if (request.system.includes('只讨论，不执行')) return { value: { reply: '好的。' }, usage: { inputTokens: 10, outputTokens: 5 } };
      return { value: { summary: '执行计划', nodes: [{ id: 'work', title: '核对', instruction: '核对资料', dependsOn: [] }] } };
    } } });
    const tenantMembers = new TenantMembers(new InMemoryTenantMemberStore(), [{ email: 'alice@a.test', principalId: 'alice', tenantId: 'team-a' }, { email: 'bob@a.test', principalId: 'bob', tenantId: 'team-a' }]);
    const app = buildApp({ repository: runs, conversationStore: aggregates, botDialogues: new InMemoryBotDialogueStore(), taskBoardControls: new InMemoryTaskBoardStore(), domain, sessionEvents: events, ownedBots: owned, engine,
      openBotUsage: new InMemoryOpenBotUsageStore(), tenantMembers, routines: new InMemoryRoutineStore(), memories,
      dispatcher: { notify: async () => undefined, close: async () => undefined }, principalTokens: {
        alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, viewer: { id: 'alice', tenantId: 'team-a', roles: ['agent'] },
      } });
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
    const chat = async (who: string) => (await call(who, 'POST', `/bots/${bot.id}/dialogue`, {})).json() as { conversationId: string; roomId: string };
    return { app, runs, engine, memories, prompts, replies, bot, call, say, chat };
  }

  it('remembers what the owner says, brings it into the next Run and leaves the running one as it was', async () => {
    const f = await fixture();
    const own = await f.chat('alice');
    const before = await f.say('alice', own, { text: '先查一下', newTask: { title: '先查' }, intent: 'execute' });
    expect(before.statusCode, before.body).toBe(202);
    const running = await f.runs.get(before.json().runId, alice);
    expect(running.context.personalMemory).toMatchObject({ selected: [], omitted: [], usedTokens: 0, botId: f.bot.id });

    const said = await f.say('alice', own, { text: '记住：周报每周五发', unassigned: true, intent: 'discuss' });
    expect(said.statusCode, said.body).toBe(200);
    expect(said.json().remembered).toMatchObject({ whose: 'bot', memory: { text: '周报每周五发', scopeRef: `bot:${f.bot.id}` } });
    // One message, one memory, in this Bot's memory.
    expect((await f.memories.page(alice, `bot:${f.bot.id}`)).activeCount).toBe(1);
    await f.call('alice', 'POST', '/memories', { scope: 'person:alice', text: 'alice 喜欢表格', pinned: true });

    const next = await f.say('alice', own, { text: '写周报', newTask: { title: '周报' }, intent: 'execute' });
    const run = await f.runs.get(next.json().runId, alice);
    const source = run.context.sources.find(item => item.kind === 'personal-memory')!;
    expect(source).toMatchObject({ title: MEMORY_SUMMARY_TITLE, untrusted: true });
    expect(source.content).toContain('周报每周五发');
    expect(source.content).toContain('alice 喜欢表格');
    expect(run.context.personalMemory!.selected.map(item => item.side).sort()).toEqual(['bot', 'person']);
    expect(run.events.find(event => event.type === 'run.created')!.data).toMatchObject({ personalMemory: { selected: 2, omitted: 0 } });
    // The Run that was already going did not change.
    expect((await f.runs.get(running.id, alice)).context.sources.some(item => item.kind === 'personal-memory')).toBe(false);
    await f.engine.advance(run.id);
    expect(f.prompts.some(prompt => prompt.includes('周报每周五发'))).toBe(true);

    // A secret is refused, and the message is not sent either.
    const refused = await f.say('alice', own, { text: '记住：数据库密码是 hunter2hunter2', unassigned: true, intent: 'discuss' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toContain('密钥或密码');
    const view = (await f.call('alice', 'GET', `/conversations/${own.conversationId}`)).json();
    expect(JSON.stringify(view.messages)).not.toContain('hunter2');
  });

  it('brings nothing of the owner\'s memory to someone else\'s chat with an opened Bot, and shows others counts only', async () => {
    const f = await fixture();
    await f.call('alice', 'POST', '/memories', { scope: 'person:alice', text: 'ALICE-PRIVATE 住在杭州' });
    await f.call('alice', 'POST', '/memories', { scope: `bot:${f.bot.id}`, text: 'BOT-PRIVATE 客户名单在 A 盘' });
    expect((await f.call('alice', 'PUT', `/bots/${f.bot.id}/open`, { tools: [] })).statusCode).toBe(200);
    const borrowed = await f.chat('bob');
    const sent = await f.say('bob', borrowed, { text: '查一下', newTask: { title: '查资料' }, intent: 'execute' });
    expect(sent.statusCode, sent.body).toBe(202);
    const theirs = await f.runs.get(sent.json().runId, bob);
    // Stage 5c-2: only memories alice marked 「开放时也可用」 come, and none is.
    expect(theirs.context.personalMemory).toMatchObject({ openOwner: 'alice', selected: [], omitted: [] });
    expect(JSON.stringify(theirs)).not.toMatch(/PRIVATE/);
    // Bob's ordinary chat replies carry none of alice's memory either.
    await f.say('bob', borrowed, { text: '你知道什么', unassigned: true, intent: 'discuss' });
    expect(f.replies.at(-1)).toBeDefined();
    expect(f.replies.at(-1)).not.toHaveProperty('memory_untrusted');
    expect(JSON.stringify(f.replies)).not.toMatch(/PRIVATE/);
    // Bob saying 「记住」 to alice's Bot writes nothing anywhere.
    const remembered = await f.say('bob', borrowed, { text: '记住：BOB-NOTE', unassigned: true, intent: 'discuss' });
    expect(remembered.json()).not.toHaveProperty('remembered');
    expect(JSON.stringify(await f.memories.export(alice))).not.toContain('BOB-NOTE');
    expect(JSON.stringify(await f.memories.export(bob))).not.toContain('BOB-NOTE');
    // Bob cannot read or write alice's memory through the API.
    expect((await f.call('bob', 'GET', '/memories?scope=person:alice')).statusCode).toBe(403);
    expect((await f.call('bob', 'GET', `/memories?scope=bot:${f.bot.id}`)).statusCode).toBe(404);
    expect((await f.call('viewer', 'GET', '/memories')).statusCode).toBe(403);
    // Bob cannot ask for alice's memory in a Run of his own either: a Run reads its owner's memory only.
    const direct = await f.engine.create({ goal: '读 alice 的记忆', personalMemory: { botId: f.bot.id } } as never, 'bob', 'team-a');
    expect(JSON.stringify(direct)).not.toMatch(/PRIVATE/);

    // Alice's own Run, as anyone else is shown it: how many, never which or what.
    const own = await f.chat('alice');
    const mine = await f.runs.get((await f.say('alice', own, { text: '做事', newTask: { title: '做事' }, intent: 'execute' })).json().runId, alice);
    expect(JSON.stringify(mine)).toContain('ALICE-PRIVATE');
    for (const view of [withoutPersonalMemory(mine), sharedRunView(mine)]) {
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE/);
      expect(view.context.personalMemory).toMatchObject({ selected: [], omitted: [], selectedCount: 2, omittedCount: 0 });
      expect(JSON.stringify(view.context.personalMemory)).not.toContain('mem_');
    }
  });

  it('lists, revises, retracts and exports over HTTP', async () => {
    const f = await fixture();
    const created = await f.call('alice', 'POST', '/memories', { scope: 'person:alice', text: '会议纪要用中文', kind: 'preference', bots: [f.bot.id] });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    expect((await f.call('alice', 'GET', '/memories')).json()).toMatchObject({ scope: 'person:alice', limit: 2000, activeCount: 1 });
    expect((await f.call('alice', 'GET', `/memories?scope=bot:${f.bot.id}`)).json()).toMatchObject({ limit: 1000, activeCount: 0 });
    const revised = await f.call('alice', 'PUT', `/memories/${id}`, { text: '会议纪要用中文，附英文摘要', bots: null });
    expect(revised.json()).toMatchObject({ version: 2 });
    expect(revised.json()).not.toHaveProperty('bots');
    expect((await f.call('alice', 'POST', `/memories/${revised.json().id}/retract`, {})).statusCode).toBe(400);
    expect((await f.call('alice', 'POST', `/memories/${revised.json().id}/retract`, { reason: '不需要了' })).json().status).toBe('retracted');
    expect((await f.call('alice', 'POST', '/memories', { scope: 'person:alice', text: 'x'.repeat(501) })).statusCode).toBe(400);
    const exported = await f.call('alice', 'GET', '/memories/export');
    expect(exported.headers['content-disposition']).toContain('aeeis-memories.json');
    expect(exported.json().bundles[0].claims).toHaveLength(2);
  });
});

describe('「记住」 parsing', () => {
  it('takes the words after 记住： and nothing else', () => {
    expect(rememberedText('记住：周报每周五发')).toBe('周报每周五发');
    expect(rememberedText('请记住: 下周开始用新仓库')).toBe('下周开始用新仓库');
    expect(rememberedText('你记住了吗')).toBeUndefined();
    expect(rememberedText('记住：')).toBeUndefined();
  });
});


describe('review fixes: replies, retired Bots, retries, moving, an unreadable store', () => {
  it('answers ordinary chat in the owner\'s own chat from memory', async () => {
    const f = await (async () => {
      const owned = new InMemoryOwnedBotStore();
      const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), undefined, owned);
      const aggregates = new InMemoryConversationStore(); await aggregates.init();
      const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async scope => (await owned.list(scope)).map(bot => bot.id) });
      const replies: any[] = [];
      const engine = new AgentEngine(new InMemoryRunRepository(), { personalMemory: memories, model: { pin: { model: 'memory-test', endpoint: 'http://localhost', promptVersion: 'fixture/1' }, complete: async request => {
        if (request.system.includes('只讨论，不执行')) { replies.push(request.input); return { value: { reply: '周五。' }, usage: { inputTokens: 1, outputTokens: 1 } }; }
        return { value: { summary: '计划', nodes: [{ id: 'work', title: '核对', instruction: '核对资料', dependsOn: [] }] } };
      } } });
      const app = buildApp({ repository: new InMemoryRunRepository(), conversationStore: aggregates, botDialogues: new InMemoryBotDialogueStore(), taskBoardControls: new InMemoryTaskBoardStore(), domain, sessionEvents: new SessionEventService(new InMemorySessionEventRepository(), domain), ownedBots: owned, engine, memories,
        tenantMembers: new TenantMembers(new InMemoryTenantMemberStore(), []), routines: new InMemoryRoutineStore(), dispatcher: { notify: async () => undefined, close: async () => undefined },
        principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } } });
      cleanup.push(async () => { await app.aeeisBots?.drain(); await app.close(); });
      return { app, replies };
    })();
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, key?: string) => f.app.inject({ method, url: `/api${url}`, headers: { authorization: 'Bearer alice', ...(key ? { 'idempotency-key': key } : {}) }, ...(payload ? { payload } : {}) });
    const bot = (await call('POST', '/bots', { name: '阿研', role: '研究', mark: 'letter', color: '#176b45', background: '查公开资料' })).json() as OwnedBot;
    const own = (await call('POST', `/bots/${bot.id}/dialogue`, {})).json() as { conversationId: string; roomId: string };
    const say = async (text: string, key: string) => {
      const current = (await call('GET', `/conversations/${own.conversationId}`)).json();
      const response = await call('POST', `/rooms/${own.roomId}/dialogue/messages`, { expectedRevision: current.revision, text, unassigned: true, intent: 'discuss' }, key);
      await f.app.aeeisBots?.drain();
      return response;
    };
    await say('记住：周报每周五发', 'k1');
    await say('周报哪天发？', 'k2');
    expect(f.replies.at(-1).memory_untrusted).toContain('周报每周五发');
  });

  it('keeps a retired Bot\'s memory in the export, and out of summaries and writes', async () => {
    const live = { alice: ['bot-a'] as string[] };
    const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async scope => live[scope.owner as 'alice'] ?? [] });
    await memories.create(alice, { scope: 'bot:bot-a', text: '退役前记下的做法' });
    live.alice = [];
    expect((await memories.export(alice)).bundles.map(bundle => bundle.scopeRef)).toEqual(['person:alice', 'bot:bot-a']);
    expect((await memories.summary(alice, { botId: 'bot-a' })).content).toBe('');
    await expect(memories.create(alice, { scope: 'bot:bot-a', text: '再记一条' })).rejects.toMatchObject({ status: 404 });
    await expect(memories.create(alice, { scope: 'person:alice', text: '只给退役的', bots: ['bot-a'] })).rejects.toMatchObject({ status: 400 });
  });

  it('makes one memory for one chat message, even on concurrent retries, and never says a retracted one was just saved', async () => {
    const { memories } = service();
    const [first, second] = await Promise.all([0, 1].map(() => memories.rememberFromChat(alice, 'bot-a', '周会改到周二', 'conversation:c1/message:m1')));
    expect(first!.memory.id).toBe(second!.memory.id);
    expect([first!.earlier, second!.earlier].filter(Boolean)).toEqual(['active']);
    expect((await memories.page(alice, 'bot:bot-a')).activeCount).toBe(1);
    await memories.retract(alice, first!.memory.id, { reason: '说错了' });
    const retried = await memories.rememberFromChat(alice, 'bot-a', '周会改到周二', 'conversation:c1/message:m1');
    expect(retried.earlier).toBe('retracted');
    expect((await memories.page(alice, 'bot:bot-a')).activeCount).toBe(0);
  });

  it('moves a memory between my memory and my Bot, keeping history and the limit', async () => {
    const { memories, store } = service({ alice: ['bot-a'], bob: [] });
    const said = await memories.rememberFromChat(alice, 'bot-a', 'alice 不喝咖啡', 'conversation:c1/message:m2');
    expect(said).toMatchObject({ whose: 'bot', botId: 'bot-a' });
    const moved = await memories.move(alice, said.memory.id, 'person');
    expect(moved).toMatchObject({ scopeRef: 'person:alice', version: 2, rootId: said.memory.id, text: 'alice 不喝咖啡' });
    expect((await memories.page(alice, 'bot:bot-a')).memories.map(item => item.status)).toEqual(['superseded']);
    expect((await memories.summary(alice, { botId: 'bot-a' })).content).toContain('不喝咖啡');
    await expect(memories.move(bob, moved.id, 'person')).rejects.toMatchObject({ status: 404 });
    await expect(memories.move(alice, moved.id, 'bot:bot-z')).rejects.toMatchObject({ status: 404 });
    await store.write('team-a', 'alice', 'bot:bot-a', [], () => ({ upsert: Array.from({ length: BOT_MEMORY_LIMIT }, () => row({ scopeRef: 'bot:bot-a' })), result: undefined }));
    await expect(memories.move(alice, moved.id, 'bot:bot-a')).rejects.toMatchObject({ status: 409 });
    expect((await memories.page(alice, 'person:alice')).memories[0]).toMatchObject({ id: moved.id, status: 'active' });
  });

  it('starts the Run without memory when the memory store cannot be read', async () => {
    const runs = new InMemoryRunRepository();
    const engine = new AgentEngine(runs, { personalMemory: { summary: async () => { throw new Error('store down'); } }, model: { pin: { model: 'memory-test', endpoint: 'http://localhost', promptVersion: 'fixture/1' }, complete: async () => ({ value: { summary: '计划', nodes: [{ id: 'work', title: '核对', instruction: '核对资料', dependsOn: [] }] } }) } });
    const errors: unknown[] = [];
    const original = console.error; console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      const run = await engine.create({ goal: '照常开始', personalMemory: {} } as never, 'alice', 'team-a');
      expect(run.context.personalMemory).toMatchObject({ unavailable: true, selected: [], omitted: [], usedTokens: 0 });
      expect(run.context.sources.some(source => source.kind === 'personal-memory')).toBe(false);
      expect(run.events.find(event => event.type === 'run.created')!.data).toMatchObject({ personalMemory: { unavailable: true } });
    } finally { console.error = original; }
    expect(errors.length).toBe(1);
  });
});
