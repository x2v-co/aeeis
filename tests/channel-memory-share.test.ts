import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/runtime/http.js';
import { InMemoryRoutineStore } from '../src/routines.js';
import { InMemoryUiEventCountStore } from '../src/ui-event-counts.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { ChannelMemories } from '../src/channel-memory.js';
import { InMemoryPersonalMemoryStore, PersonalMemories } from '../src/personal-memories.js';

// Stage 5d-3 of docs/design/2026-12-04-channel-memory.md §6: 分享到群… copies one of my memories into a group where I
// am owner or editor. A copy, not a link; only my memory, never a Bot's; nothing goes the other way.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const alice = { owner: 'alice', tenantId: 'team-a' };

async function world() {
  const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository());
  const clock = { now: Date.parse('2026-12-05T08:00:00.000Z') };
  const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async () => ['bot-a'] }, () => clock.now);
  const app = buildApp({ repository: new InMemoryRunRepository(), dispatcher: { notify: async () => undefined, close: async () => undefined }, domain, conversationStore: new InMemoryConversationStore(),
    sessionEvents: new SessionEventService(new InMemorySessionEventRepository(), domain), routines: new InMemoryRoutineStore(), uiEvents: new InMemoryUiEventCountStore(), memories,
    principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, carol: { id: 'carol', tenantId: 'team-a', roles: ['owner'] } } });
  cleanup.push(() => app.close());
  const as = (who: string) => ({ authorization: `Bearer ${who}` });
  const room = async (owner: string, title: string, chat: 'group' | 'direct' = 'group') => (await app.inject({ method: 'POST', url: '/api/rooms', headers: as(owner), payload: { title, chat } })).json().id as string;
  const member = (roomId: string, owner: string, principalId: string, role: string) => app.inject({ method: 'POST', url: `/api/rooms/${roomId}/members`, headers: as(owner), payload: { principalId, role } });
  const remember = async (who: string, text: string, extra: Record<string, unknown> = {}) => (await app.inject({ method: 'POST', url: '/api/memories', headers: as(who), payload: { scope: `person:${who}`, text, ...extra } })).json() as { id: string };
  const share = (who: string, memoryId: string, roomId: string) => app.inject({ method: 'POST', url: `/api/memories/${memoryId}/share`, headers: as(who), payload: { roomId } });
  return { app, domain, memories, clock, as, room, member, remember, share };
}

describe('分享到群… (§6)', () => {
  it('copies my memory into a group I own or edit, written by me, and the copy stays when I change or retract mine', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    await w.member(roomId, 'alice', 'bob', 'editor');
    await w.member(roomId, 'alice', 'carol', 'viewer');
    const mine = await w.remember('bob', '青松项目的发布由 bob 负责');
    // An editor shares into the group.
    const shared = await w.share('bob', mine.id, roomId);
    expect(shared.statusCode, shared.body).toBe(201);
    expect(shared.json()).toMatchObject({ state: 'active', kind: 'fact', classification: 'internal', scope: 'project', content: '青松项目的发布由 bob 负责', recordedBy: 'bob', source: 'bob分享的', sharedFrom: mine.id, owner: 'alice' });
    // Everyone in the group reads it, in replies and Runs.
    expect((await new ChannelMemories(w.domain).summary({ owner: 'carol', tenantId: 'team-a' }, roomId))?.memory).toContain('发布由 bob 负责');
    // A copy: changing and then retracting mine leaves the group's.
    await w.app.inject({ method: 'PUT', url: `/api/memories/${mine.id}`, headers: w.as('bob'), payload: { text: '青松项目的发布改由 carol 负责' } });
    const page = (await w.app.inject({ method: 'GET', url: '/api/memories', headers: w.as('bob') })).json() as { memories: Array<{ id: string; status: string }> };
    const current = page.memories.find(item => item.status === 'active')!;
    await w.app.inject({ method: 'POST', url: `/api/memories/${current.id}/retract`, headers: w.as('bob'), payload: { reason: '不用了' } });
    const summary = await new ChannelMemories(w.domain).summary(alice, roomId);
    expect(summary?.memory).toContain('发布由 bob 负责');
    expect(summary?.memory).not.toContain('carol 负责');
    // The same words again: the group already has them.
    const again = await w.remember('bob', '青松项目的发布由 bob 负责。');
    expect((await w.share('bob', again.id, roomId)).statusCode).toBe(409);
  });

  it('lets me change the words for the group, mine unchanged, but never into a secret', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    const mine = await w.remember('alice', '青松项目的发布由我负责');
    expect((await w.share('alice', mine.id, roomId)).statusCode).toBe(201);
    const other = await w.room('alice', '另一个群');
    const edited = await w.app.inject({ method: 'POST', url: `/api/memories/${mine.id}/share`, headers: w.as('alice'), payload: { roomId: other, content: '青松项目的发布由 alice 负责' } });
    expect(edited.json()).toMatchObject({ content: '青松项目的发布由 alice 负责', sharedFrom: mine.id });
    expect((await w.memories.page(alice, 'person:alice')).memories.find(item => item.id === mine.id)?.text).toBe('青松项目的发布由我负责');
    const secret = await w.app.inject({ method: 'POST', url: `/api/memories/${mine.id}/share`, headers: w.as('alice'), payload: { roomId: await w.room('alice', '第三个群'), content: 'api key 是 sk-abcdefghijklmnopqrstuvwxyz123456' } });
    expect(secret.statusCode).toBe(400);
    expect(secret.json().error).toContain('不能记进频道记忆');
  });

  it('shares a practice as a note', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    const mine = await w.remember('alice', '发布前先跑一遍回归', { kind: 'practice' });
    expect((await w.share('alice', mine.id, roomId)).json()).toMatchObject({ kind: 'note', source: 'alice分享的' });
  });

  it('refuses a group I only read, a group I am not in, a direct chat and an archived group', async () => {
    const w = await world();
    const readOnly = await w.room('alice', '只读的群');
    await w.member(readOnly, 'alice', 'carol', 'viewer');
    const notMine = await w.room('alice', '别人的群');
    const direct = await w.room('carol', '私聊', 'direct');
    const archived = await w.room('carol', '归档的群');
    const current = await w.domain.getRoom(archived, 'carol', 'team-a');
    await w.domain.updateRoom(archived, { expectedRevision: current.revision, status: 'archived' }, new Date().toISOString(), 'carol', 'team-a');
    const mine = await w.remember('carol', 'carol 周五不在');
    expect((await w.share('carol', mine.id, readOnly)).statusCode).toBe(409);
    expect((await w.share('carol', mine.id, notMine)).statusCode).toBe(404);
    expect((await w.share('carol', mine.id, direct)).statusCode).toBe(409);
    expect((await w.share('carol', mine.id, archived)).statusCode).toBe(409);
    for (const roomId of [readOnly, notMine]) expect((await new ChannelMemories(w.domain).summary(alice, roomId))?.memory ?? '').not.toContain('周五不在');
  });

  it('shares only my own live memory: not a Bot\'s, not someone else\'s, not an expired or retracted one', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    const bots = (await w.app.inject({ method: 'POST', url: '/api/memories', headers: w.as('alice'), payload: { scope: 'bot:bot-a', text: '阿研：引用要带链接' } })).json() as { id: string };
    const bobs = await w.remember('bob', 'bob 的私事');
    const expired = await w.remember('alice', '这周三出差', { validUntil: '2026-12-05' });
    const retracted = await w.remember('alice', '一条撤回的');
    await w.app.inject({ method: 'POST', url: `/api/memories/${retracted.id}/retract`, headers: w.as('alice'), payload: { reason: '不要了' } });
    w.clock.now = Date.parse('2026-12-06T08:00:00.000Z');
    const bot = await w.share('alice', bots.id, roomId);
    expect(bot.statusCode).toBe(409);
    expect(bot.json().error).toContain('只能分享我的记忆');
    expect((await w.share('alice', bobs.id, roomId)).statusCode).toBe(404);
    expect((await w.share('alice', expired.id, roomId)).json().error).toContain('过期');
    expect((await w.share('alice', retracted.id, roomId)).statusCode).toBe(409);
    expect((await w.app.inject({ method: 'POST', url: `/api/memories/${bobs.id}/share`, headers: w.as('alice'), payload: { roomId, extra: 1 } })).statusCode).toBe(400);
    expect((await new ChannelMemories(w.domain).summary(alice, roomId))?.memory ?? '').toBe('');
  });

  it('refuses a side thread, and lists every group I may share into however many rooms I am in', async () => {
    const w = await world();
    const side = (await w.app.inject({ method: 'POST', url: '/api/rooms', headers: w.as('alice'), payload: { title: '阿研 ↔ 阿写', description: '侧线程' } })).json().id as string;
    const mine = await w.remember('alice', 'alice 周五不在');
    expect((await w.share('alice', side, side)).statusCode).toBe(404);
    expect((await w.share('alice', mine.id, side)).statusCode).toBe(409);
    const oldest = await w.room('alice', '最早的群');
    const viewerOnly = await w.room('bob', 'bob 的群');
    await w.member(viewerOnly, 'bob', 'alice', 'viewer');
    for (let index = 0; index < 105; index += 1) await w.room('alice', `私聊 ${index}`, 'direct');
    const targets = (await w.app.inject({ method: 'GET', url: '/api/memories/share-targets', headers: w.as('alice') })).json() as { groups: Array<{ id: string; title: string }> };
    expect(targets.groups.map(group => group.id)).toEqual([oldest]);
  });

  it('lets only one of two shares of the same words land at once', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    const mine = await w.remember('alice', '青松项目的发布由 alice 负责');
    const answers = await Promise.all([w.share('alice', mine.id, roomId), w.share('alice', mine.id, roomId)]);
    expect(answers.map(answer => answer.statusCode).sort()).toEqual([201, 409]);
  });

  it('puts away a Bot proposal of the same words, whether it is shared first or confirmed after', async () => {
    const w = await world();
    const roomId = await w.room('alice', '发布协作');
    const propose = (content: string, key: string) => w.domain.proposeChannelMemories(roomId, alice, { botId: 'bot-a', botName: '阿研', origins: [], items: [{ content, kind: 'fact' }], key });
    const [waiting] = await propose('青松项目的发布由 alice 负责', 'first');
    const mine = await w.remember('alice', '青松项目的发布由 alice 负责。');
    expect((await w.share('alice', mine.id, roomId)).statusCode).toBe(201);
    expect((await w.domain.listChannelCandidates(roomId, 'alice', 'team-a')).candidates).toEqual([]);
    expect((await w.domain.listMemories(waiting!.goalId, 'alice', 'team-a')).find(item => item.id === waiting!.id)?.state).toBe('retracted');
    // A proposal confirmed after someone already wrote its words is put away instead of remembered twice.
    const [later] = await propose('发布前先跑一遍回归', 'second');
    await w.domain.addMemory(later!.goalId, { kind: 'note', content: '发布前先跑一遍回归', scope: 'project', classification: 'internal', source: 'alice' }, undefined, 'alice', 'team-a');
    await expect(w.domain.confirmChannelCandidate(later!.goalId, later!.id, 'alice', 'team-a')).rejects.toThrow('已经记着');
    const active = (await w.domain.listMemories(later!.goalId, 'alice', 'team-a')).filter(item => (item.state ?? 'active') === 'active' && item.content.includes('回归'));
    expect(active).toHaveLength(1);
    expect((await w.domain.listChannelCandidates(roomId, 'alice', 'team-a')).candidates).toEqual([]);
  });
});
