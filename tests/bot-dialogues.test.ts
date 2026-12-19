import { ModelAccountRefused } from '../src/runtime/model.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileConversationStore } from '../src/adapters/conversation-store.js';
import { botDialoguesMigration, FileBotDialogueStore } from '../src/bot-dialogues.js';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption, contentEncryption } from '../src/content-encryption.js';
import { TENANT_POLICIES } from '../src/adapters/postgres-pool.js';
import { dialogueFixture, dialogueScope as scope } from './support/bot-dialogues.js';

describe('Bot dialogue canonical dataflow', () => {
  it('007 SQL matches init, includes three RLS policies and documented rollback', async () => {
    expect(await readFile('src/adapters/migrations/007-bot-dialogues.sql', 'utf8')).toBe(botDialoguesMigration);
    expect(botDialoguesMigration.match(/WITH CHECK/g)).toHaveLength(3);
    expect(TENANT_POLICIES).toHaveLength(56);
    expect(botDialoguesMigration).toContain('DROP TABLE IF EXISTS aeeis_bot_dialogues');
  });
  it.each(['memory', 'file'])('%s: both views keep message/task/run identity and one Run for the same key', async kind => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-dialogue-'));
    const f = await dialogueFixture(kind === 'file' ? { file: directory } : {});
    try {
      const [a,b] = await Promise.all([f.ensure(), f.ensure()]); expect(a).toEqual(b);
      const body = { text: '核对公开资料', expectedRevision: a.revision, newTask: { title: '核对公开资料' }, intent: 'execute' };
      const key = randomUUID();
      const first = await f.request(`/rooms/${a.roomId}/dialogue/messages`, body, key);
      expect(first.statusCode, first.body).toBe(202);
      const replay = await f.request(`/conversations/${a.conversationId}/messages`, body, key);
      expect(replay.statusCode, replay.body).toBe(202);
      expect(replay.json().message.id).toBe(first.json().message.id); expect(replay.json().runId).toBe(first.json().runId);
      const home = (await f.request(`/conversations/${a.conversationId}`)).json();
      const studio = (await f.request(`/rooms/${a.roomId}/dialogue`)).json();
      expect(studio.messages).toEqual(home.messages); expect(studio.tasks[0].id).toBe(home.tasks[0].id); expect(studio.tasks[0].runId).toBe(home.tasks[0].runId); expect(studio.tasks[0].column).toBe('ready');
      expect(await f.runs.list(scope)).toHaveLength(1); expect(await f.events.history(a.roomId, scope.owner, scope.tenantId)).toEqual([]);
      await f.engine.advance(first.json().runId);
      const fresh = await f.runs.get(first.json().runId, scope), plan = fresh.plans.at(-1)!;
      const approved = await f.request(`/runs/${fresh.id}/approve`, { planHash: plan.hash, planVersion: plan.version });
      expect(approved.statusCode, approved.body).toBe(200); expect((await f.runs.get(fresh.id, scope)).status).toBe('running');
      expect((await f.request(`/runs/${fresh.id}/approve`, { planHash: plan.hash, planVersion: plan.version }, undefined, 'bob')).statusCode).toBe(404);
      if (kind === 'file') {
        await f.storage.close(); const reopened = new FileBotDialogueStore(join(directory, 'dialogues.json')); await reopened.init();
        expect(await reopened.list(scope)).toMatchObject([{ conversationId: a.conversationId, roomId: a.roomId, phase: 'ready' }]); await reopened.close();
      }
    } finally { await f.close(); await rm(directory, { recursive: true, force: true }); }
  });
  it('imports every Room page, aliases oldest first, retains reply/revise/retract and never executes', async () => {
    const f = await dialogueFixture();
    try {
      const first = await f.legacy('第一间', '2026-01-01T00:00:00.000Z'), second = await f.legacy('第二间', '2026-02-01T00:00:00.000Z');
      for (let i=0; i<55; i++) await f.domain.createRoom({ title: `无关频道 ${i}`, description: '群聊' }, undefined, scope.owner, scope.tenantId);
      for (let i=0; i<205; i++) await first.say(`历史 ${i}`);
      const original = await first.say('旧回答', 'canonical_response');
      const revised = await f.events.revise(first.room.id, original.id, { content: '修订回答', idempotencyKey: 'revise' }, scope.owner, scope.tenantId);
      await first.say('追问', 'message', undefined, [original.id]);
      await f.events.retract(first.room.id, revised.id, '撤回', 'retract', scope.owner, scope.tenantId);
      await second.say('第二间历史');
      const canonical = await f.ensure(); expect(canonical.roomId).toBe(first.room.id);
      const a = (await f.request(`/rooms/${first.room.id}/dialogue`)).json(), b = (await f.request(`/rooms/${second.room.id}/dialogue`)).json();
      expect(a.id).toBe(b.id); expect(a.roomId).toBe(b.roomId); expect(a.messages).toEqual(b.messages);
      expect(a.messages.some((m: any) => m.text === '旧回答' || m.text === '修订回答')).toBe(false);
      const retracted = a.messages.find((m: any) => m.text === '（已撤回）'); expect(retracted).toBeDefined();
      expect(a.messages.find((m: any) => m.text === '追问').replyTo).toBe(retracted.id);
      const earlier = (await f.request(`/conversations/${a.id}?before=${a.messages[0].id}`)).json(); expect(earlier.messages.length).toBeGreaterThan(0);
      const count = (await f.aggregates.get(a.id, scope)).messages.length;
      await f.ensure(); expect((await f.aggregates.get(a.id, scope)).messages).toHaveLength(count);
      expect(await f.runs.list()).toEqual([]); expect(f.calls).toEqual([]);
      expect((await f.request(`/rooms/${second.room.id}/session-events`, { goalId: second.goal.id, type: 'message', content: '旧写入', contextManifestId: second.manifest.id, idempotencyKey: 'blocked' })).statusCode).toBe(409);
      await expect(f.events.create(first.room.id, { type: 'message', content: '后台旧写入', contextManifestId: first.manifest.id, idempotencyKey: 'background' }, scope.owner, scope.tenantId)).rejects.toThrow(/统一/);
      expect((await f.request(`/rooms/${first.room.id}/members`, { principalId: 'bob', role: 'editor' })).statusCode).toBe(409);
    } finally { await f.close(); }
  });
  it('imports task/approval receipts as references and keeps the original task and Run', async () => {
    const f = await dialogueFixture();
    try {
      const home = await f.conversations.create({ agentId: f.bot.id, title: f.bot.name }, scope);
      const sent = await f.conversations.post(home.id, { text: '已有任务', expectedRevision: home.revision, newTask: { title: '已有任务' }, intent: 'execute' }, scope, 'existing-run', true);
      const old = await f.legacy();
      await f.events.create(old.room.id, { goalId: old.goal.id, type: 'task_update', content: '既有任务引用', contextManifestId: old.manifest.id, evidenceRefs: [home.id, sent.message.route.taskIds[0]!, sent.runId!], idempotencyKey: 'old-task-reference' }, scope.owner, scope.tenantId);
      const binding = await f.ensure(); expect(binding.conversationId).toBe(home.id);
      const view = (await f.request(`/rooms/${old.room.id}/dialogue`)).json(); expect(view.tasks).toHaveLength(1); expect(view.tasks[0].runId).toBe(sent.runId);
      const reference = view.messages.find((message: any) => message.source?.referenceOnly);
      expect(reference.source.evidenceRefs).toContain(sent.runId); expect(reference.role).toBe('notification'); expect(await f.runs.list(scope)).toHaveLength(1); expect(f.calls).toEqual([]);
    } finally { await f.close(); }
  });
  it('does not import group, human DM or risky historical audiences; isolates tenant/owner/roles', async () => {
    const f = await dialogueFixture();
    try {
      const shared = await f.domain.createRoom({ title: '群聊', description: '群聊' }, undefined, scope.owner, scope.tenantId);
      await f.domain.addRoomMember(shared.id, f.bot.id, 'agent', scope.owner, scope.tenantId);
      const legacy = await f.legacy();
      await f.domain.addRoomMember(legacy.room.id, 'bob', 'viewer', scope.owner, scope.tenantId);
      await f.domain.revokeRoomMember(legacy.room.id, 'bob', scope.owner, scope.tenantId);
      expect((await f.request(`/bots/${f.bot.id}/dialogue`, {})).statusCode).toBe(409);
      expect((await f.storage.list(scope))[0]?.phase).toBe('conflict');
      const inventory = (await f.request('/bot-dialogues')).json(); expect(inventory.items[0].conflictRoomIds).toEqual([legacy.room.id]); expect(inventory.items[0].conflict).toBe('audience'); expect((await f.aggregates.list(scope))[0]?.messages).toEqual([]);
      for (const identity of ['bob','elsewhere','viewer']) expect((await f.request(`/bots/${f.bot.id}/dialogue`, {}, undefined, identity)).statusCode).toBe(identity === 'viewer' ? 403 : 404);
      expect(await f.storage.list({ ...scope, owner: 'bob' })).toEqual([]); expect(await f.storage.list({ ...scope, tenantId: 'team-b' })).toEqual([]);
    } finally { await f.close(); }
  });
  it.each(['preparing', 'imported', 'alias', 'ready'])('recovers a crash at %s without duplicate messages or execution', async point => {
    const f = await dialogueFixture();
    try {
      await (await f.legacy('一', '2026-01-01T00:00:00.000Z')).say('历史一');
      const second = await f.legacy('二', '2026-02-01T00:00:00.000Z'); await second.say('历史二');
      let hit = false;
      const put = f.storage.put.bind(f.storage), op = f.storage.operation.bind(f.storage), alias = f.storage.alias.bind(f.storage);
      if (point === 'preparing' || point === 'ready') vi.spyOn(f.storage, 'put').mockImplementation(async value => { await put(value); if (!hit && value.phase === point) { hit = true; throw new Error('crash'); } });
      if (point === 'imported') vi.spyOn(f.storage, 'operation').mockImplementation(async value => { if (!hit && value.kind === 'import' && value.status === 'completed') { hit = true; throw new Error('crash'); } await op(value); });
      if (point === 'alias') vi.spyOn(f.storage, 'alias').mockImplementation(async value => { await alias(value); if (!hit) { hit = true; throw new Error('crash'); } });
      expect((await f.request(`/bots/${f.bot.id}/dialogue`, {})).statusCode).toBe(500); expect(hit).toBe(true);
      vi.restoreAllMocks();
      const binding = await f.ensure(); const view = (await f.request(`/rooms/${second.room.id}/dialogue`)).json();
      expect(view.roomId).toBe(binding.roomId); expect(view.messages.map((m: any) => m.text)).toEqual(['历史一','历史二']); expect(await f.runs.list()).toEqual([]);
    } finally { vi.restoreAllMocks(); await f.close(); }
  });
  it('seals imported text and preserves it across FileConversationStore reopen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-dialogue-seal-')), previous = contentEncryption();
    configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore()));
    const f = await dialogueFixture({ file: directory });
    try {
      const room = await f.legacy(); await room.say('加密历史正文'); const binding = await f.ensure();
      const raw = await readFile(join(directory, 'conversations', `${binding.conversationId}.json`), 'utf8'); expect(raw).not.toContain('加密历史正文');
      expect((await f.aggregates.get(binding.conversationId, scope)).messages[0]?.text).toBe('加密历史正文');
      await f.aggregates.close();
      const reopened = new FileConversationStore(join(directory, 'conversations')); await reopened.init();
      try { expect((await reopened.get(binding.conversationId, scope)).messages[0]?.text).toBe('加密历史正文'); } finally { await reopened.close(); }
    } finally { await f.close(); configureContentEncryption(previous); await rm(directory, { recursive: true, force: true }); }
  });
  it('resumes File migration checkpoints after closing and reopening every application store', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-dialogue-restart-'));
    let f = await dialogueFixture({ file: directory });
    try {
      const old = await f.legacy(); await old.say('重启前历史');
      const operation = f.storage.operation.bind(f.storage); let failed = false;
      const fault = vi.spyOn(f.storage, 'operation').mockImplementation(async value => {
        if (!failed && value.kind === 'import' && value.status === 'completed') { failed = true; throw new Error('crash after message'); }
        await operation(value);
      });
      expect((await f.request(`/bots/${f.bot.id}/dialogue`, {})).statusCode).toBe(500); fault.mockRestore();
      const botId = f.bot.id; await f.close();
      f = await dialogueFixture({ file: directory }); expect(f.bot.id).toBe(botId);
      const binding = await f.ensure(), view = (await f.request(`/rooms/${old.room.id}/dialogue`)).json();
      expect(view.id).toBe(binding.conversationId); expect(view.messages.map((m: any) => m.text)).toEqual(['重启前历史']); expect(await f.runs.list(scope)).toEqual([]);
      expect((await f.storage.operations(scope)).every(op => op.status === 'completed')).toBe(true);
      const body = { text: '重启后执行一次', expectedRevision: view.revision, newTask: { title: '重启后任务' }, intent: 'execute' };
      const first = await f.request(`/rooms/${binding.roomId}/dialogue/messages`, body, 'restart-key'); expect(first.statusCode, first.body).toBe(202);
      await f.close(); f = await dialogueFixture({ file: directory });
      const replay = await f.request(`/conversations/${binding.conversationId}/messages`, body, 'restart-key'); expect(replay.json().runId).toBe(first.json().runId); expect(await f.runs.list(scope)).toHaveLength(1);
    } finally { await f.close(); await rm(directory, { recursive: true, force: true }); }
  });
  it('discussion replies share the Conversation; execute and replay never open a second Run or auto-reply', async () => {
    const f = await dialogueFixture({ replies: true });
    try {
      const binding = await f.ensure();
      const body = { text: '讨论一下', expectedRevision: 0, unassigned: true, intent: 'discuss' };
      expect((await f.request(`/rooms/${binding.roomId}/dialogue/messages`, body, 'discussion')).statusCode).toBe(200); await f.app.aeeisBots?.drain();
      const view = (await f.request(`/conversations/${binding.conversationId}`)).json();
      expect(view.messages).toHaveLength(2); expect(view.messages[1].speaker).toEqual({ role: 'agent', id: f.bot.id }); expect(view.messages[1].replyTo).toBe(view.messages[0].id);
      const callCount = f.calls.length; await f.request(`/conversations/${binding.conversationId}/messages`, body, 'discussion'); await f.app.aeeisBots?.drain(); expect(f.calls).toHaveLength(callCount);
      const execute = { text: '请执行', expectedRevision: view.revision, newTask: { title: '执行任务' }, intent: 'execute' };
      await f.request(`/rooms/${binding.roomId}/dialogue/messages`, execute, 'execute'); await f.app.aeeisBots?.drain(); expect(f.calls).toHaveLength(callCount); expect(await f.runs.list(scope)).toHaveLength(1);
    } finally { await f.close(); }
  });
  it('a built-in starter Bot answers in its own plain chat, as its profile, with no team; other unbound chats stay silent', async () => {
    const f = await dialogueFixture({ replies: true });
    try {
      const chat = (await f.request('/conversations', { title: '纪要', agentId: 'demo.brief' })).json();
      const body = { text: '以后纪要都用三段式', expectedRevision: chat.revision, unassigned: true, intent: 'discuss' };
      expect((await f.request(`/conversations/${chat.id}/messages`, body, 'starter-note')).statusCode).toBe(200); await f.app.aeeisBots?.drain();
      const view = (await f.request(`/conversations/${chat.id}`)).json();
      expect(view.messages).toHaveLength(2);
      expect(view.messages[1]).toMatchObject({ speaker: { role: 'agent', id: 'demo.brief' }, replyTo: view.messages[0].id, intent: 'discuss' });
      const asked = f.calls.at(-1) as { input: { bot: { name: string; role: string }; team?: unknown } };
      expect(asked.input.bot).toMatchObject({ name: '纪要', role: '把讨论收成纪要' });
      expect(asked.input.team).toBeUndefined();
      // The same message again, an execution request, and a chat with an agent that is not a starter Bot: no reply.
      const before = f.calls.length;
      await f.service.respond(chat.id, view.messages[0].id, scope, (input, key) => f.engine.completeForBot({ system: '只讨论，不执行', input, idempotencyKey: key }, scope));
      const other = (await f.request('/conversations', { title: '外部', agentId: 'agent.outside' })).json();
      await f.request(`/conversations/${other.id}/messages`, { ...body, expectedRevision: other.revision }, 'other-note'); await f.app.aeeisBots?.drain();
      expect(f.calls).toHaveLength(before);
      expect((await f.request(`/conversations/${other.id}`)).json().messages).toHaveLength(1);
    } finally { await f.close(); }
  });
  it('says so in the conversation, once, when the model service refused the account; other failures stay quiet', async () => {
    const refused = await dialogueFixture({ replies: true, reply: async () => { throw new ModelAccountRefused('InvalidSubscription', 400); } });
    try {
      const binding = await refused.ensure();
      const body = { text: '你好', expectedRevision: 0, unassigned: true, intent: 'discuss' };
      expect((await refused.request(`/rooms/${binding.roomId}/dialogue/messages`, body, 'hello')).statusCode).toBe(200); await refused.app.aeeisBots?.drain();
      const view = (await refused.request(`/conversations/${binding.conversationId}`)).json();
      expect(view.messages).toHaveLength(2);
      expect(view.messages[1]).toMatchObject({ speaker: { role: 'agent', id: refused.bot.id }, replyTo: view.messages[0].id, intent: 'discuss' });
      expect(view.messages[1].text).toContain('InvalidSubscription');
      expect(view.messages[1].text).toContain('续订或更换密钥');
      // A sweep or a retry of the same message does not say it again.
      await refused.service.respond(binding.conversationId, view.messages[0].id, scope, (input, key) => refused.engine.completeForBot({ system: '只讨论，不执行', input, idempotencyKey: key }, scope));
      expect((await refused.request(`/conversations/${binding.conversationId}`)).json().messages).toHaveLength(2);
    } finally { await refused.close(); }
    const broken = await dialogueFixture({ replies: true, reply: async () => { throw new Error('provider said SECRET'); } });
    try {
      const binding = await broken.ensure();
      await broken.request(`/rooms/${binding.roomId}/dialogue/messages`, { text: '你好', expectedRevision: 0, unassigned: true, intent: 'discuss' }, 'hello'); await broken.app.aeeisBots?.drain();
      const view = (await broken.request(`/conversations/${binding.conversationId}`)).json();
      expect(view.messages).toHaveLength(1);
      expect(JSON.stringify(view)).not.toContain('SECRET');
    } finally { await broken.close(); }
  });
  it('records an unaddressed group message in the entry conversation although AEEIS is not a listed member', async () => {
    const f = await dialogueFixture();
    try {
      const group = await f.domain.createRoom({ title: '东云', description: '群聊' }, undefined, scope.owner, scope.tenantId);
      await f.domain.addRoomMember(group.id, f.bot.id, 'agent', scope.owner, scope.tenantId);
      const goal = await f.domain.createGoal({ title: '东云', roomId: group.id }, undefined, scope.owner, scope.tenantId);
      const manifest = await f.domain.createContextManifest(goal.id, { purpose: '投递', audienceMode: 'room' }, undefined, scope.owner, scope.tenantId);
      const event = await f.events.create(group.id, { type: 'message', content: '把对话导出成 Markdown 要做哪几件事？', goalId: goal.id, contextManifestId: manifest.id, idempotencyKey: 'unaddressed' }, scope.owner, scope.tenantId);
      const delivered = await f.request(`/rooms/${group.id}/session-events/${event.id}/deliver`, { botId: 'aeeis', kind: 'intake' });
      expect(delivered.statusCode, delivered.body).toBe(200);
      expect(delivered.json().conversation.agentId).toBe('aeeis');
      expect(delivered.json().message.route.status).toBe('general');
      expect(await f.runs.list()).toEqual([]);
      // The exception is AEEIS in a group: a private chat still needs AEEIS as its member.
      const direct = await f.domain.createRoom({ title: 'cto', description: '私聊' }, undefined, scope.owner, scope.tenantId);
      await f.domain.addRoomMember(direct.id, f.bot.id, 'agent', scope.owner, scope.tenantId);
      const goalTwo = await f.domain.createGoal({ title: 'cto', roomId: direct.id }, undefined, scope.owner, scope.tenantId);
      const manifestTwo = await f.domain.createContextManifest(goalTwo.id, { purpose: '投递', audienceMode: 'room' }, undefined, scope.owner, scope.tenantId);
      const privateEvent = await f.events.create(direct.id, { type: 'message', content: '只给 cto', goalId: goalTwo.id, contextManifestId: manifestTwo.id, idempotencyKey: 'private' }, scope.owner, scope.tenantId);
      const refused = await f.request(`/rooms/${direct.id}/session-events/${privateEvent.id}/deliver`, { botId: 'aeeis', kind: 'intake' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain('Bot is not in the message audience');
    } finally { await f.close(); }
  });
  it('deduplicates channel deliveries by source and saves artifact revisions without replacing Run evidence', async () => {
    const f = await dialogueFixture();
    try {
      const group = await f.domain.createRoom({ title: '频道', description: '群聊' }, undefined, scope.owner, scope.tenantId);
      await f.domain.addRoomMember(group.id, f.bot.id, 'agent', scope.owner, scope.tenantId);
      const goal = await f.domain.createGoal({ title: '频道', roomId: group.id }, undefined, scope.owner, scope.tenantId);
      const manifest = await f.domain.createContextManifest(goal.id, { purpose: '投递', audienceMode: 'room' }, undefined, scope.owner, scope.tenantId);
      const event = await f.events.create(group.id, { type: 'message', content: '请研究', goalId: goal.id, contextManifestId: manifest.id, idempotencyKey: 'source' }, scope.owner, scope.tenantId);
      const path = `/rooms/${group.id}/session-events/${event.id}/deliver`;
      const first = await f.request(path, { botId: f.bot.id, kind: 'handoff' }), second = await f.request(path, { botId: f.bot.id, kind: 'handoff' });
      expect(first.statusCode, first.body).toBe(200); expect(second.statusCode, second.body).toBe(200); expect(first.json().message.id).toBe(second.json().message.id); expect(await f.runs.list()).toEqual([]);
      const binding = await f.ensure();
      const draft = await f.request(`/rooms/${binding.roomId}/dialogue/artifacts`, { expectedRevision: first.json().conversation.revision, title: '草稿', content: '正文' }, 'draft'); expect(draft.statusCode, draft.body).toBe(200);
      const updated = await f.request(`/rooms/${binding.roomId}/dialogue/artifacts`, { expectedRevision: draft.json().revision, artifactId: draft.json().items[0].id, title: '草稿二', content: '新正文' }, 'draft-two'); expect(updated.json().items).toHaveLength(1); expect(updated.json().items[0].content).toBe('新正文');
      expect((await f.request(`/rooms/${binding.roomId}/dialogue/artifacts`, undefined, undefined, 'bob')).statusCode).toBe(404);
    } finally { await f.close(); }
  });
  it('hands a sent group line to a Bot once: reassigns an earlier intake, returns a send-time handoff, counts an AEEIS entry', async () => {
    const f = await dialogueFixture();
    try {
      const group = await f.domain.createRoom({ title: '东云', description: '群聊' }, undefined, scope.owner, scope.tenantId);
      await f.domain.addRoomMember(group.id, f.bot.id, 'agent', scope.owner, scope.tenantId);
      const goal = await f.domain.createGoal({ title: '东云', roomId: group.id }, undefined, scope.owner, scope.tenantId);
      const manifest = await f.domain.createContextManifest(goal.id, { purpose: '投递', audienceMode: 'room' }, undefined, scope.owner, scope.tenantId);
      const say = (content: string, key: string, actor?: { type: 'agent'; id: string }) => f.events.create(group.id, { type: 'message', content, goalId: goal.id, contextManifestId: manifest.id, idempotencyKey: key, ...(actor ? { actor } : {}) }, scope.owner, scope.tenantId);
      const deliver = (eventId: string, botId: string, kind: string) => f.request(`/rooms/${group.id}/session-events/${eventId}/deliver`, { botId, kind });
      const tasksOf = (body: any, eventId: string) => body.conversation.tasks.filter((task: any) => body.conversation.messages.some((m: any) => m.source?.externalEventId === eventId && (m.route.taskIds.includes(task.id) || m.effectiveTaskIds?.includes(task.id))));

      // Unaddressed when sent: it reached the Bot as an unassigned intake, so handing it over reassigns that message.
      const loose = await say('下周的发布清单谁来对一下？', 'loose');
      const intake = await deliver(loose.id, f.bot.id, 'intake');
      expect(intake.statusCode, intake.body).toBe(200);
      expect(intake.json().message.route.taskIds).toEqual([]);
      const handed = await deliver(loose.id, f.bot.id, 'handoff');
      expect(handed.statusCode, handed.body).toBe(200);
      const correction = handed.json().message;
      expect(correction.correctsMessageId).toBe(intake.json().message.id);
      expect(correction.route.taskIds).toHaveLength(1);
      expect(correction.speaker).toEqual({ role: 'user', id: scope.owner });
      expect(correction.source).toMatchObject({ kind: 'channel', channel: 'room', externalEventId: loose.id });
      const view = handed.json().conversation;
      expect(view.messages.filter((m: any) => m.source?.externalEventId === loose.id)).toHaveLength(2);
      const original = view.messages.find((m: any) => m.id === intake.json().message.id);
      expect(original.text).toBe('下周的发布清单谁来对一下？');
      expect(original.route.taskIds).toEqual([]);
      expect(original.effectiveTaskIds).toEqual(correction.route.taskIds);
      expect(tasksOf(handed.json(), loose.id).map((task: any) => task.title)).toEqual(['下周的发布清单谁来对一下？']);
      // The task keeps its group, so the Run it starts gets the group's memory and credentials (credential vault §7.2).
      expect(view.tasks.find((task: any) => task.title === '下周的发布清单谁来对一下？').roomId).toBe(group.id);
      // Pressing it again returns the same task and writes nothing.
      const again = await deliver(loose.id, f.bot.id, 'handoff');
      expect(again.json().message.id).toBe(correction.id);
      expect(again.json().conversation.messages).toHaveLength(view.messages.length);
      expect(again.json().conversation.tasks).toHaveLength(view.tasks.length);

      // Handed over when it was sent: the same task comes back.
      const pointed = await say('@阿研 看一下竞品定价', 'pointed');
      const atSend = await deliver(pointed.id, f.bot.id, 'handoff');
      const later = await deliver(pointed.id, f.bot.id, 'handoff');
      expect(later.json().message.id).toBe(atSend.json().message.id);
      expect(later.json().conversation.tasks).toHaveLength(atSend.json().conversation.tasks.length);

      // AEEIS: an entry discussion recorded when sent counts as handed over.
      const asked = await say('@AEEIS 帮我拆一下这周的事', 'asked');
      const entry = await deliver(asked.id, 'aeeis', 'entry');
      expect(entry.statusCode, entry.body).toBe(200);
      const toAeeis = await deliver(asked.id, 'aeeis', 'handoff');
      expect(toAeeis.statusCode, toAeeis.body).toBe(200);
      expect(toAeeis.json().message.id).toBe(entry.json().message.id);
      expect(toAeeis.json().conversation.tasks).toHaveLength(entry.json().conversation.tasks.length);

      // A Bot's reply can be handed over too; it keeps the Bot as the speaker.
      const reply = await say('我先列三个要点。', 'reply', { type: 'agent', id: f.bot.id });
      const fromReply = await deliver(reply.id, f.bot.id, 'handoff');
      expect(fromReply.statusCode, fromReply.body).toBe(200);
      expect(fromReply.json().message.speaker).toEqual({ role: 'agent', id: f.bot.id });
      expect(fromReply.json().message.route.taskIds).toHaveLength(1);

      // Only a Bot that received the line when it was sent; a Bot added afterwards, or one retired, cannot take it.
      const newcomer = await f.bots.create({ name: '阿审', mark: 'letter', color: '#176b45', background: '审稿', autonomy: 'quiet' }, scope);
      await f.domain.addRoomMember(group.id, newcomer.id, 'agent', scope.owner, scope.tenantId);
      const refused = await deliver(loose.id, newcomer.id, 'handoff');
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain('Bot is not in the message audience');
      const manifestTwo = await f.domain.createContextManifest(goal.id, { purpose: '投递', audienceMode: 'room' }, undefined, scope.owner, scope.tenantId);
      const heard = await f.events.create(group.id, { type: 'message', content: '阿审也听到了', goalId: goal.id, contextManifestId: manifestTwo.id, idempotencyKey: 'heard' }, scope.owner, scope.tenantId);
      await f.bots.remove(newcomer.id, scope);
      expect((await deliver(heard.id, newcomer.id, 'handoff')).statusCode).toBeGreaterThanOrEqual(400);
      // Recorded as discussion under the person who clicked; nothing runs.
      expect(await f.runs.list()).toEqual([]);
    } finally { await f.close(); }
  });
});
