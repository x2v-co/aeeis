import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption } from '../src/content-encryption.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InMemoryTaskBoardStore } from '../src/adapters/task-board-store.js';
import { InMemoryBotDialogueStore } from '../src/bot-dialogues.js';
import { FileConversationStore, InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { FileRunRepository, type RunRepository } from '../src/runtime/repository.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryOwnedBotStore, type OwnedBot } from '../src/owned-bots.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { buildApp } from '../src/runtime/http.js';
import { AgentEngine, Conflict } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';
import { InMemoryRoutineStore, RoutineService, signRoutineWebhook } from '../src/routines.js';
import { InMemoryTenantMemberStore, MemberDirectory, MEMBER_CACHE_TTL_MS, TenantMembers } from '../src/tenant-members.js';
import { InMemoryOpenBotUsageStore } from '../src/open-bots.js';
import { DEFAULT_DAILY_TOKEN_LIMIT, DailyQuotaExceeded, InMemoryPersonUsageStore, JsonPersonUsageStore, PersonQuota, SUSPENDED_NOTE, usageDay } from '../src/person-quota.js';
import { ReminderPump } from '../src/reminders.js';
import { PushPump } from '../src/push.js';
import { RsiAutomationPump, defaultRsiEvaluationSuite } from '../src/rsi-automation.js';
import { BotTeam } from '../src/bot-team.js';
import { InMemoryChannelIdentityResolver } from '../src/security/channel-identity.js';
import { GoogleSignIn, type GoogleSignInConfig } from '../src/security/google-signin.js';
import { InMemoryMemberIndex } from '../src/member-index.js';
import { fakeGoogle, type FakeGoogle } from './support/fake-google.js';

// Stage 4b of docs/design/2026-11-30-add-users.md: each person's daily model allowance, the member page's usage, and
// suspending someone: every way in refuses them, their Runs stop, and restoring brings everything back.
const pin = { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'fixture/1' };
const isPlanner = (request: ModelRequest) => request.system.includes('Plan a real deliverable');
const plan = { summary: '执行计划', nodes: [{ id: 'work', title: '核对', instruction: '核对公开资料', dependsOn: [] }] };
const alice = { owner: 'alice', tenantId: 'team-a' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** A planner that reports 600 tokens, and Bot replies that report 15. */
function model(calls: string[] = []): ModelAdapter {
  return { pin, complete: async request => {
    calls.push(request.system.slice(0, 40));
    if (isPlanner(request)) return { value: plan, usage: { inputTokens: 500, outputTokens: 100 } };
    return { value: { reply: '收到。' }, usage: { inputTokens: 10, outputTokens: 5 } };
  } };
}
function quiet() { for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined); }

describe('each person\'s daily model allowance (§6)', () => {
  it('reserves before each call, settles the reported tokens after, and refuses a used-up day with a clear message', async () => {
    quiet();
    const runs = new InMemoryRunRepository();
    const store = new InMemoryPersonUsageStore();
    let limit = DEFAULT_DAILY_TOKEN_LIMIT;
    const quota = new PersonQuota(store, { active: async () => true, dailyTokenLimit: async () => limit });
    const engine = new AgentEngine(runs, { model: model(), personQuota: quota });
    const first = await engine.create({ goal: '整理竞品价格' } as never, 'alice', 'team-a');
    await engine.advance(first.id);
    expect((await runs.get(first.id)).status).toBe('needs_approval');
    const today = usageDay(Date.now());
    expect(await store.usage('team-a', today, today)).toEqual([{ principalId: 'alice', day: today, tokens: 600, runs: 1 }]);

    // At the limit: the next call is refused before it goes out, with the reason on the Run.
    limit = 600;
    const second = await engine.create({ goal: '再整理一次' } as never, 'alice', 'team-a');
    await engine.advance(second.id);
    const refused = await runs.get(second.id);
    expect(refused.status).toBe('failed');
    expect(refused.error).toContain('今天的模型额度用完了');
    expect(refused.calls).toHaveLength(0);
    // Someone else's day is their own.
    const bob = await engine.create({ goal: 'bob 的事' } as never, 'bob', 'team-a');
    await engine.advance(bob.id);
    expect((await runs.get(bob.id)).status).toBe('needs_approval');

    // Raising the limit takes effect at the very next call.
    limit = 10_000;
    const third = await engine.create({ goal: '第三次' } as never, 'alice', 'team-a');
    await engine.advance(third.id);
    expect((await runs.get(third.id)).status).toBe('needs_approval');
    expect((await quota.usage('team-a')).get('alice')).toEqual({ today: { tokens: 1200, runs: 3 }, month: { tokens: 1200, runs: 3 } });
  });

  it('charges a Bot\'s own replies too, and refuses them past the limit', async () => {
    const store = new InMemoryPersonUsageStore();
    let limit = 100;
    const engine = new AgentEngine(new InMemoryRunRepository(), { model: model(), personQuota: new PersonQuota(store, { active: async () => true, dailyTokenLimit: async () => limit }) });
    expect(await engine.completeForBot({ system: 'reply', input: {}, idempotencyKey: 'k-1' }, alice)).toEqual({ reply: '收到。' });
    const today = usageDay(Date.now());
    expect((await store.usage('team-a', today, today))[0]).toMatchObject({ tokens: 15 });
    limit = 15;
    await expect(engine.completeForBot({ system: 'reply', input: {}, idempotencyKey: 'k-2' }, alice)).rejects.toThrow(/今天的模型额度用完了/);
  });

  it('the stores: one reservation per key, release only unsettled ones, settle without a reservation, and the JSON file survives a restart', async () => {
    const row = { tenantId: 't', id: 'model:a', principalId: 'p', day: '2026-12-02', at: '2026-12-02T01:00:00.000Z' };
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-person-usage-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'person-usage.json');
    const now = () => Date.parse('2026-12-02T12:00:00.000Z');
    for (const store of [new InMemoryPersonUsageStore(), new JsonPersonUsageStore(path, now)]) {
      await store.reserve(row, 100);
      await store.reserve(row, 100);
      await store.settle(row, 70);
      await store.release('t', 'model:a');
      await store.settle({ ...row, id: 'model:b' }, 40);
      await store.countRun({ ...row, id: 'run:r1' });
      await store.countRun({ ...row, id: 'run:r1' });
      expect(await store.usage('t', '2026-12-01', '2026-12-02')).toEqual([{ principalId: 'p', day: '2026-12-02', tokens: 110, runs: 1 }]);
      await expect(store.reserve({ ...row, id: 'model:c' }, 110)).rejects.toBeInstanceOf(DailyQuotaExceeded);
      await store.reserve({ ...row, id: 'model:d' }, 111);
      await store.release('t', 'model:d');
      expect(await store.usage('t', '2026-12-02', '2026-12-02', 'p')).toEqual([{ principalId: 'p', day: '2026-12-02', tokens: 110, runs: 1 }]);
      expect(await store.usage('other-tenant', '2026-12-01', '2026-12-02')).toEqual([]);
    }
    const reopened = new JsonPersonUsageStore(path, now);
    expect(await reopened.usage('t', '2026-12-02', '2026-12-02')).toEqual([{ principalId: 'p', day: '2026-12-02', tokens: 110, runs: 1 }]);
  });
});

/** Alice and Bob are invited-style members (suspendable); Carol is the tenant's administrator. */
async function fixture(options: { files?: boolean } = {}) {
  quiet();
  const bots = new InMemoryOwnedBotStore();
  const store = new InMemoryTenantMemberStore();
  const at = new Date().toISOString();
  for (const id of ['alice', 'bob']) await store.update('team-a', id, () => ({ tenantId: 'team-a', principalId: id, via: 'invite', status: 'active', roles: [], displayName: id, updatedAt: at }));
  await store.update('team-a', 'carol', () => ({ tenantId: 'team-a', principalId: 'carol', via: 'invite', status: 'active', roles: ['admin'], displayName: 'carol', updatedAt: at }));
  const tenantMembers = new TenantMembers(store, [], undefined, { cacheTtlMs: 0 });
  const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), new MemberDirectory(tenantMembers), bots);
  const events = new SessionEventService(new InMemorySessionEventRepository(), domain);
  let aggregates: InMemoryConversationStore | FileConversationStore, runs: RunRepository;
  if (options.files) {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-suspend-'));
    const files = new FileRunRepository(join(directory, 'runs')); await files.init();
    const conversations = new FileConversationStore(join(directory, 'conversations')); await conversations.init();
    cleanup.push(async () => { await conversations.close(); await files.close(); await rm(directory, { recursive: true, force: true }); });
    runs = files; aggregates = conversations;
  } else {
    aggregates = new InMemoryConversationStore(); await aggregates.init();
    runs = new InMemoryRunRepository();
  }
  const usage = new InMemoryPersonUsageStore();
  const personQuota = new PersonQuota(usage, tenantMembers);
  const engine = new AgentEngine(runs, { model: model(), personQuota });
  const released: string[] = [];
  vi.stubEnv('AEEIS_ROUTINE_WEBHOOKS_ENABLED', '1');
  const routines = new InMemoryRoutineStore();
  const app = buildApp({
    repository: runs, conversationStore: aggregates, botDialogues: new InMemoryBotDialogueStore(), taskBoardControls: new InMemoryTaskBoardStore(), domain, sessionEvents: events, ownedBots: bots, engine,
    machineTools: [], openBotUsage: new InMemoryOpenBotUsageStore(), tenantMembers, personQuota, routines,
    releaseMachines: async scope => { released.push(`${scope.tenantId}/${scope.owner}`); return 1; },
    dispatcher: { notify: async () => undefined, close: async () => undefined },
    channelIdentityResolver: new InMemoryChannelIdentityResolver([
      { schemaVersion: 'channel-identity/1', channel: 'feishu', externalSubjectId: 'ou_alice', tenantId: 'team-a', stableSubjectId: 'alice', subjectType: 'principal', status: 'active', verifiedAt: '2026-10-01T00:00:00.000Z', provenance: { source: 'manual', reference: 'test', verifiedAt: '2026-10-01T00:00:00.000Z' } },
    ]),
    principalTokens: {
      alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] },
      carol: { id: 'carol', tenantId: 'team-a', roles: ['owner', 'operator'] },
    },
  });
  cleanup.push(async () => { await app.aeeisBots?.drain(); await app.close(); });
  const call = async (who: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });
  const suspend = (who: string, status: 'active' | 'suspended') => call('carol', 'PUT', `/members/${who}/status`, { status });
  return { app, runs, engine, store, usage, tenantMembers, routines, released, call, suspend };
}

describe('suspending someone (§4)', () => {
  it('signs them out on every request, stops their Runs and machines, and restoring brings them back', async () => {
    const f = await fixture();
    expect((await f.call('alice', 'GET', '/status')).statusCode).toBe(200);
    // One Run waiting for approval, one still queued, one finished.
    const waiting = await f.engine.create({ goal: '等批准的事' } as never, 'alice', 'team-a');
    await f.engine.advance(waiting.id);
    expect((await f.runs.get(waiting.id)).status).toBe('needs_approval');
    const queued = await f.engine.create({ goal: '排队的事' } as never, 'alice', 'team-a');
    const done = await f.engine.create({ goal: '做完的事' } as never, 'alice', 'team-a');
    await f.runs.mutate(done.id, run => { run.status = 'succeeded'; });

    // Only an administrator suspends.
    expect((await f.call('bob', 'PUT', '/members/alice/status', { status: 'suspended' })).statusCode).toBe(403);
    const suspended = await f.suspend('alice', 'suspended');
    expect(suspended.statusCode, suspended.body).toBe(200);
    expect(suspended.json()).toMatchObject({ member: { principalId: 'alice', status: 'suspended' }, cancelledRuns: 2, releasedMachines: 1 });
    expect(f.released).toEqual(['team-a/alice']);
    for (const id of [waiting.id, queued.id]) {
      const run = await f.runs.get(id);
      expect(run).toMatchObject({ status: 'cancelled', error: SUSPENDED_NOTE });
      expect(run.events.map(item => item.type)).toEqual(expect.arrayContaining(['run.cancelled', 'run.member_suspended']));
    }
    expect((await f.runs.get(done.id)).status).toBe('succeeded');

    // AEEIS_PRINCIPAL_TOKENS: the token still matches, but the person reads as signed out.
    expect((await f.call('alice', 'GET', '/status')).statusCode).toBe(401);
    expect((await f.call('alice', 'GET', '/members')).statusCode).toBe(401);
    // Nothing starts for them from inside either.
    await expect(f.engine.create({ goal: '后台的事' } as never, 'alice', 'team-a')).rejects.toThrow(SUSPENDED_NOTE);
    await expect(f.engine.completeForBot({ system: 'reply', input: {}, idempotencyKey: 'bot-1' }, alice)).rejects.toThrow(SUSPENDED_NOTE);
    expect((await f.call('carol', 'GET', '/members')).json().members.find((m: { principalId: string }) => m.principalId === 'alice')).toMatchObject({ status: 'suspended' });

    const restored = await f.suspend('alice', 'active');
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({ member: { status: 'active' }, cancelledRuns: 0 });
    expect((await f.call('alice', 'GET', '/status')).statusCode).toBe(200);
    // Nothing was lost: the cancelled Runs are still hers to read.
    expect((await f.call('alice', 'GET', `/runs/${waiting.id}`)).json()).toMatchObject({ status: 'cancelled' });
  });

  it('refuses to suspend yourself, someone on the configured list, or someone outside the tenant', async () => {
    const f = await fixture();
    expect((await f.suspend('carol', 'suspended')).json().error).toContain('不能停用自己');
    expect((await f.suspend('nobody', 'suspended')).statusCode).toBe(404);
    const listed = new TenantMembers(new InMemoryTenantMemberStore(), [{ email: 'dan@a.test', principalId: 'dan', tenantId: 'team-a' }], undefined, { cacheTtlMs: 0 });
    const admin = { id: 'carol', tenantId: 'team-a', roles: ['owner' as const, 'admin' as const] };
    await expect(listed.setStatus(admin, 'dan', 'suspended')).rejects.toThrow(/配置的登录名单/);
    expect(await listed.active({ owner: 'dan', tenantId: 'team-a' })).toBe(true);
  });

  it('keeps a tenant\'s last administrator', async () => {
    const store = new InMemoryTenantMemberStore();
    const at = new Date().toISOString();
    await store.update('t', 'ann', () => ({ tenantId: 't', principalId: 'ann', via: 'invite', status: 'active', roles: ['admin'], updatedAt: at }));
    await store.update('t', 'ben', () => ({ tenantId: 't', principalId: 'ben', via: 'invite', status: 'active', roles: ['admin'], updatedAt: at }));
    const members = new TenantMembers(store, [], undefined, { cacheTtlMs: 0 });
    const ann = { id: 'ann', tenantId: 't', roles: ['owner' as const, 'admin' as const] };
    // Ben may go while Ann stays; with Ben gone, Ann is the last one and nobody can take her out.
    await members.setStatus(ann, 'ben', 'suspended');
    // Seen from someone the tenant does not count as an active administrator (Ben, as he was): Ann is the last.
    const ben = { id: 'ben', tenantId: 't', roles: ['owner' as const, 'admin' as const] };
    await expect(members.setStatus(ben, 'ann', 'suspended')).rejects.toThrow(/最后一位管理员/);
  });

  it('caches the status for a few seconds and a suspension in this process takes effect at once', async () => {
    const store = new InMemoryTenantMemberStore();
    await store.update('t', 'p', () => ({ tenantId: 't', principalId: 'p', via: 'invite', status: 'active', roles: [], updatedAt: new Date().toISOString() }));
    await store.update('t', 'admin', () => ({ tenantId: 't', principalId: 'admin', via: 'invite', status: 'active', roles: ['admin'], updatedAt: new Date().toISOString() }));
    const members = new TenantMembers(store, []);
    expect(MEMBER_CACHE_TTL_MS).toBe(5_000);
    expect(await members.active({ owner: 'p', tenantId: 't' })).toBe(true);
    // Written behind the member list's back (another process): the cached answer holds for a few seconds.
    await store.update('t', 'p', current => ({ ...current!, status: 'suspended' }));
    expect(await members.active({ owner: 'p', tenantId: 't' })).toBe(true);
    await store.update('t', 'p', current => ({ ...current!, status: 'active' }));
    await members.setStatus({ id: 'admin', tenantId: 't', roles: ['owner', 'admin'] }, 'p', 'suspended');
    expect(await members.active({ owner: 'p', tenantId: 't' })).toBe(false);
    // Machines and agents are not members: they stay in.
    expect(await members.active({ owner: 'metrics-bot', tenantId: 't' })).toBe(true);
  });

  it('closes the Bots they opened to others and makes the groups they own read-only, until they are back', async () => {
    const f = await fixture();
    const bot = (await f.call('alice', 'POST', '/bots', { name: '阿研', role: '研究', mark: 'letter', color: '#176b45', background: '背景', autonomy: 'reply' })).json() as OwnedBot;
    expect((await f.call('alice', 'PUT', `/bots/${bot.id}/open`, { tools: [] })).statusCode).toBe(200);
    expect((await f.call('bob', 'GET', '/open-bots')).json().items).toHaveLength(1);
    const roomId = (await f.call('alice', 'POST', '/rooms', { title: '竞品调研', description: '群聊' })).json().id as string;
    expect((await f.call('alice', 'POST', `/rooms/${roomId}/members`, { principalId: 'bob', role: 'editor' })).statusCode).toBe(200);
    const goalId = (await f.call('alice', 'POST', '/goals', { title: '竞品调研', roomId })).json().id as string;
    let n = 0;
    const say = async (who: string, content: string) => {
      const manifest = (await f.call(who, 'POST', `/goals/${goalId}/context-manifests`, { purpose: '群聊消息', audienceMode: 'room' })).json().id as string;
      return f.call(who, 'POST', `/rooms/${roomId}/session-events`, { goalId, type: 'message', content, contextManifestId: manifest, idempotencyKey: `say-${++n}` });
    };
    expect((await say('bob', '大家好')).statusCode).toBe(200);

    await f.suspend('alice', 'suspended');
    expect((await f.call('bob', 'GET', '/open-bots')).json().items).toEqual([]);
    const room = (await f.call('bob', 'GET', `/rooms/${roomId}`)).json();
    expect(room).toMatchObject({ ownerSuspended: true });
    expect(room.ownerSuspendedNote).toContain('群主已停用');
    // The room list says so too, so the page shows it however the group opens (a restored tab included).
    expect((await f.call('bob', 'GET', '/rooms')).json().find((item: { id: string }) => item.id === roomId)).toMatchObject({ ownerSuspended: true });
    const refused = await say('bob', '还在吗');
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain('群主已停用');
    // Still readable.
    expect((await f.call('bob', 'GET', `/rooms/${roomId}/session-events?limit=10`)).statusCode).toBe(200);
    // Bob cannot be added to anything of hers either, and nobody can add a suspended person to a group.
    const bobRoom = (await f.call('bob', 'POST', '/rooms', { title: 'bob 的群', description: '群聊' })).json().id as string;
    expect((await f.call('bob', 'POST', `/rooms/${bobRoom}/members`, { principalId: 'alice', role: 'editor' })).statusCode).not.toBe(200);

    await f.suspend('alice', 'active');
    expect((await f.call('bob', 'GET', '/open-bots')).json().items).toHaveLength(1);
    expect((await f.call('bob', 'GET', `/rooms/${roomId}`)).json().ownerSuspended).toBeUndefined();
    expect((await f.call('bob', 'GET', '/rooms')).json().find((item: { id: string }) => item.id === roomId).ownerSuspended).toBeUndefined();
    expect((await say('bob', '回来了')).statusCode).toBe(200);
  });

  it('refuses and records a webhook delivery, and lets schedules pass without firing', async () => {
    let now = '2026-12-02T00:59:00.000Z';
    let active = true;
    const store = new InMemoryRoutineStore();
    const start = vi.fn(async () => ({ conversationId: 'c', taskId: 't', runId: 'r' }));
    // Webhook secrets are sealed, so the store needs the content cipher.
    configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore()));
    cleanup.push(async () => configureContentEncryption(undefined));
    const service = new RoutineService(store, start, { now: () => now, runActive: async () => false, webhooksEnabled: true, ownerActive: async () => active });
    const { routine, webhookSecret } = await service.create({ agentId: 'bot_writer', name: '新工单', prompt: '读一下新工单', trigger: { kind: 'webhook' }, webhookEnabled: true }, alice);
    active = false;
    const body = '{"ticket":1}', timestamp = String(Math.floor(Date.parse(now) / 1000)), delivery = 'delivery-1';
    await expect(service.receiveWebhook(routine.id, body, { 'x-aeeis-timestamp': timestamp, 'x-aeeis-delivery': delivery, 'x-aeeis-signature': signRoutineWebhook(webhookSecret!, timestamp, delivery, body) })).rejects.toThrow(SUSPENDED_NOTE);
    expect((await store.deliveries(routine.id, alice, 5))[0]).toMatchObject({ state: 'failed', error: expect.stringContaining(SUSPENDED_NOTE) });
    expect(start).not.toHaveBeenCalled();
    active = true;

    // A schedule that comes due while its owner is suspended moves on and owes nothing.
    active = false;
    const { routine: daily } = await service.create({ agentId: 'bot_writer', name: '早报', prompt: '写早报', trigger: { kind: 'schedule', calendar: { frequency: 'daily', timeZone: 'Asia/Singapore', time: '09:00' } } }, alice);
    now = '2026-12-02T01:01:00.000Z';
    await service.pump();
    expect(start).not.toHaveBeenCalled();
    expect((await store.get(daily.id, alice)).nextDueAt).toBe('2026-12-03T01:00:00.000Z');
    expect((await store.get(daily.id, alice)).pendingDueAt).toBeUndefined();
    active = true;
    await service.pump();
    expect(start).not.toHaveBeenCalled();
  });

  it('turns away a channel message for a suspended owner and writes nothing', async () => {
    vi.stubEnv('AEEIS_ROUTINE_WEBHOOKS_ENABLED', '1');
    quiet();
    const store = new InMemoryTenantMemberStore();
    await store.update('team-a', 'alice', () => ({ tenantId: 'team-a', principalId: 'alice', via: 'invite', status: 'suspended', roles: [], updatedAt: new Date().toISOString() }));
    const tenantMembers = new TenantMembers(store, [], undefined, { cacheTtlMs: 0 });
    const conversations = new InMemoryConversationStore(); await conversations.init();
    const bots = new InMemoryOwnedBotStore();
    await bots.create({ id: 'bot_writer01', name: '写手', background: '整理', mark: 'letter', color: '#171717' }, alice);
    const app = buildApp({
      repository: new InMemoryRunRepository(), conversationStore: conversations, ownedBots: bots, tenantMembers,
      channelIdentityResolver: new InMemoryChannelIdentityResolver([{ schemaVersion: 'channel-identity/1', channel: 'feishu', externalSubjectId: 'ou_alice', tenantId: 'team-a', stableSubjectId: 'alice', subjectType: 'principal', status: 'active', verifiedAt: '2026-10-01T00:00:00.000Z', provenance: { source: 'manual', reference: 'test', verifiedAt: '2026-10-01T00:00:00.000Z' } }]),
      feishuLife: { routes: [{ chatId: 'oc_writer', agentId: 'bot_writer01', title: '写手', owner: 'alice', tenantId: 'team-a' }], encryptKey: 'encrypt-key-123' },
      principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } },
    });
    cleanup.push(() => app.close());
    const body = JSON.stringify({ header: { event_type: 'im.message.receive_v1', event_id: 'evt_1' }, event: { message: { chat_id: 'oc_writer', message_id: 'om_1', content: JSON.stringify({ text: '提纲' }) }, sender: { sender_id: { open_id: 'ou_alice' } } } });
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
    const headers = { host: '127.0.0.1:4323', 'content-type': 'application/json', 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': createHash('sha256').update(`${timestamp}\n${nonce}\nencrypt-key-123\n${body}`).digest('hex') };
    const response = await app.inject({ method: 'POST', url: '/webhooks/feishu/events', headers, payload: body });
    expect(response.json()).toEqual({ status: 'ignored', reason: 'owner_suspended' });
    expect(await conversations.list(alice)).toEqual([]);
  });

  it('ends an open event stream within the cache time', async () => {
    const f = await fixture({ files: true });
    const run = await f.engine.create({ goal: '看进度' } as never, 'alice', 'team-a');
    const streaming = f.app.inject({ method: 'GET', url: `/api/runs/${run.id}/events/stream?waitMs=5000&heartbeatMs=100`, headers: { authorization: 'Bearer alice' } });
    await new Promise(resolve => setTimeout(resolve, 200));
    await f.store.update('team-a', 'alice', current => ({ ...current!, status: 'suspended' }));
    const response = await streaming;
    expect(response.body).toContain('event: signed_out');
    expect(response.body).not.toContain('event: timeout');
  });
});

describe('background entries check before they start (§4)', () => {
  const off = async () => false;
  it('reminders are not claimed for a suspended person', async () => {
    const claimDue = vi.fn(async () => []);
    const pump = new ReminderPump({ listScopes: async () => [alice], claimDue } as never, {} as never, { ownerActive: off });
    expect(await pump.pump()).toEqual({ claimed: 0, projected: 0, failed: 0 });
    expect(claimDue).not.toHaveBeenCalled();
  });
  it('push sends nothing to a suspended person\'s devices', async () => {
    const collect = vi.fn(async () => []);
    const pump = new PushPump({ scopes: async () => [alice] } as never, {}, collect);
    pump.ownerActive = off;
    await pump.tick();
    expect(collect).not.toHaveBeenCalled();
  });
  it('RSI automation skips a suspended owner\'s candidates', async () => {
    const evaluateSuite = vi.fn();
    const rsi = { list: async () => [{ id: 'cand_1', owner: 'alice', tenantId: 'team-a', status: 'proposed', baseVersion: '1', proposedVersion: '2' }], evaluateSuite };
    const pump = new RsiAutomationPump(rsi as never, {} as never, { enabled: true, autoApproveLowRisk: false, autoRollout: false, autoActivate: false, intervalMs: 1000, maxCandidatesPerPass: 5, suite: defaultRsiEvaluationSuite, suiteVersion: 't', ownerActive: off });
    expect(await pump.pump()).toMatchObject({ inspected: 1, skipped: 1, evaluated: 0 });
    expect(evaluateSuite).not.toHaveBeenCalled();
  });
  it('a suspended owner\'s Bots do not reply in groups, sweep, hand off or reassign', async () => {
    const getRoomForPrincipal = vi.fn(), complete = vi.fn(), openHandoffs = vi.fn(async () => []);
    const team = new BotTeam({ domain: { getRoomForPrincipal }, conversations: { openHandoffs }, complete, ownerActive: off } as never);
    await team.respond({ owner: 'alice', tenantId: 'team-a', roomId: 'room_1' } as never);
    await team.sweep({ id: 'room_1', status: 'active', chat: 'group' } as never, alice);
    await team.sweepDirect(alice);
    await team.negotiateDirect('c', 't', alice);
    expect(await team.reassignFailures({ id: 'room_1', status: 'active', chat: 'group' } as never, alice)).toBe(0);
    expect(getRoomForPrincipal).not.toHaveBeenCalled();
    expect(openHandoffs).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('the member page: usage and limits (§6)', () => {
  it('administrators see everyone\'s tokens and Runs, members only their own, and limits change at once', async () => {
    const f = await fixture();
    const run = await f.engine.create({ goal: '整理' } as never, 'alice', 'team-a');
    await f.engine.advance(run.id);
    const admin = (await f.call('carol', 'GET', '/members')).json();
    expect(admin).toMatchObject({ canManage: true, defaultDailyTokenLimit: DEFAULT_DAILY_TOKEN_LIMIT });
    expect(admin.usage.alice).toEqual({ today: { tokens: 600, runs: 1 }, month: { tokens: 600, runs: 1 }, dailyTokenLimit: DEFAULT_DAILY_TOKEN_LIMIT });
    expect(Object.keys(admin.usage).sort()).toEqual(['alice', 'bob', 'carol']);
    expect(JSON.stringify(admin)).not.toContain('整理');
    const bob = (await f.call('bob', 'GET', '/members')).json();
    expect(bob.canManage).toBe(false);
    expect(Object.keys(bob.usage)).toEqual(['bob']);

    expect((await f.call('bob', 'PUT', '/members/alice/limit', { dailyTokenLimit: 100 })).statusCode).toBe(403);
    expect((await f.call('bob', 'PUT', '/members-limit', { dailyTokenLimit: 100 })).statusCode).toBe(403);
    expect((await f.call('carol', 'PUT', '/members/alice/limit', { dailyTokenLimit: 0 })).statusCode).toBe(400);
    const limited = await f.call('carol', 'PUT', '/members/alice/limit', { dailyTokenLimit: 600 });
    expect(limited.json()).toMatchObject({ principalId: 'alice', dailyTokenLimit: 600 });
    const refused = await f.engine.create({ goal: '再来' } as never, 'alice', 'team-a');
    await f.engine.advance(refused.id);
    expect((await f.runs.get(refused.id)).error).toContain('今天的模型额度用完了');
    // Bob's limit is the tenant default; lowering it applies to him, and Alice's own limit still wins for her.
    expect((await f.call('carol', 'PUT', '/members-limit', { dailyTokenLimit: 5_000 })).json()).toEqual({ defaultDailyTokenLimit: 5_000 });
    expect(await f.tenantMembers.dailyTokenLimit('team-a', 'bob')).toBe(5_000);
    expect(await f.tenantMembers.dailyTokenLimit('team-a', 'alice')).toBe(600);
    // Alice sees her own limit; Bob does not see hers.
    expect((await f.call('alice', 'GET', '/members')).json().usage.alice.dailyTokenLimit).toBe(600);
    expect((await f.call('bob', 'GET', '/members')).json().members.find((m: { principalId: string }) => m.principalId === 'alice').dailyTokenLimit).toBeUndefined();
    await f.call('carol', 'PUT', '/members/alice/limit', { dailyTokenLimit: null });
    const again = await f.engine.create({ goal: '又来' } as never, 'alice', 'team-a');
    await f.engine.advance(again.id);
    expect((await f.runs.get(again.id)).status).toBe('needs_approval');
    expect(Conflict).toBeDefined();
  });
});

describe('Google sessions (§4, §9)', () => {
  let google: FakeGoogle | undefined;
  afterEach(async () => { await google?.close(); google = undefined; });
  it('a suspended member\'s cookie reads as signed out at the next request, and works again after restoring', async () => {
    google = await fakeGoogle();
    const users: GoogleSignInConfig['users'] = { 'owner@x2v.co': { id: 'owner', tenantId: 'local', roles: ['owner', 'operator'] } };
    const signIn = new GoogleSignIn(google.config({ users }));
    const members = new TenantMembers(new InMemoryTenantMemberStore(), signIn.listedUsers(), undefined, { index: new InMemoryMemberIndex(), cacheTtlMs: 5_000 });
    await members.syncListed();
    const app = buildApp({ repository: new InMemoryRunRepository(), googleSignIn: signIn, tenantMembers: members, authMode: 'google-principal-scoped' });
    cleanup.push(() => app.close());
    const owner = (await google.signIn(app, { sub: '1001', email: 'owner@x2v.co', hd: 'x2v.co' })).cookie!;
    const call = (cookie: string, method: 'GET' | 'PUT', url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
    expect((await call(owner, 'POST' as never, '/members/invites', { email: 'dana@gmail.com' })).statusCode).toBe(201);
    const dana = (await google.signIn(app, { sub: '2001', email: 'dana@gmail.com' })).cookie!;
    expect((await call(dana, 'GET', '/status')).statusCode).toBe(200);
    // Configured people are managed by configuration.
    expect((await call(owner, 'PUT', '/members/owner/status', { status: 'suspended' })).statusCode).toBe(409);
    // The cache is 5 seconds, but a suspension in this process clears it: the very next request is signed out.
    expect((await call(owner, 'PUT', '/members/google:2001/status', { status: 'suspended' })).statusCode).toBe(200);
    expect((await call(dana, 'GET', '/status')).statusCode).toBe(401);
    expect((await google.signIn(app, { sub: '2001', email: 'dana@gmail.com' })).status).toBe(403);
    expect((await call(owner, 'PUT', '/members/google:2001/status', { status: 'active' })).statusCode).toBe(200);
    expect((await call(dana, 'GET', '/status')).statusCode).toBe(200);
  });
});
