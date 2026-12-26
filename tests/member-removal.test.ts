import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EvolutionEngine } from '../src/evolution.js';
import { FileEvolutionActivationStore } from '../src/evolution-activation.js';
import { FileEvolutionRepository } from '../src/rsi.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryConversationThreadIndex } from '../src/adapters/conversation-thread-index.js';
import { InMemoryTaskBoardStore } from '../src/adapters/task-board-store.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { InMemoryChatSummaryStore } from '../src/chat-summaries.js';
import { InMemoryBotDialogueStore } from '../src/bot-dialogues.js';
import { InMemoryChannelNoiseStore } from '../src/channel-noise.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { InMemorySessionEventRepository, SessionEventService } from '../src/session-events.js';
import { InMemoryOwnedBotStore } from '../src/owned-bots.js';
import { InMemoryOpenBotUsageStore } from '../src/open-bots.js';
import { InMemoryRoutineStore } from '../src/routines.js';
import { InMemoryDraftChangeStore } from '../src/draft-changes.js';
import { InMemoryRoutineMailStore } from '../src/routine-mail.js';
import { InMemoryReminderStore } from '../src/reminders.js';
import { InMemoryDeviceSessionRepository } from '../src/device-sessions.js';
import { InMemoryPushStore } from '../src/push.js';
import { InMemoryUiEventCountStore } from '../src/ui-event-counts.js';
import { InMemoryActionPolicyStore } from '../src/action-policy-store.js';
import { InMemoryWorkGrantStore } from '../src/work-grant-store.js';
import { InMemoryTaskDispatchRepository } from '../src/task-scheduler.js';
import { FileProjectionOutbox } from '../src/collaboration-projection.js';
import { FileCollaborationRepository } from '../src/collaboration-service.js';
import { InMemoryRsiProposalClaimStore } from '../src/rsi-proposal-claims.js';
import { InMemoryGlobalBudgetLedger } from '../src/global-budget.js';
import { InMemoryPersonUsageStore } from '../src/person-quota.js';
import { InMemoryMemoryProposalQueue } from '../src/memory-proposals.js';
import { InMemoryPersonalMemoryStore } from '../src/personal-memories.js';
import { GovernedBrain } from '../src/brain.js';
import { InMemoryMemberIndex, addressKey } from '../src/member-index.js';
import { InMemoryTenantMemberStore, MemberDirectory, REMOVED_MEMBER, TenantMembers } from '../src/tenant-members.js';
import { InMemoryMemberRemovalStore, JsonMemberRemovalStore, MemberRemovals, removalSteps, type MemberRemovalOptions, type RemovalTargets } from '../src/member-removal.js';
import { randomBytes } from 'node:crypto';
import { CredentialVault, InMemoryCredentialStore, vaultCipher } from '../src/credential-vault.js';
import { buildApp } from '../src/runtime/http.js';
import { TENANT_POLICIES } from '../src/adapters/postgres-pool.js';
import type { Conversation } from '../src/conversations.js';
import type { Principal } from '../src/security/principal.js';

// Stage 4c of docs/design/2026-11-30-add-users.md: removing a member. The deletion goes through every store and must
// leave every row of everybody else alone, including the same person id in another tenant.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });
function quiet() { for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined); }

const T = 'team-a', OTHER = 'team-b';
const carol: Principal = { id: 'carol', tenantId: T, roles: ['owner', 'admin'] };
const at = () => new Date().toISOString();
type Who = { owner: string; tenantId: string };
const A: Who = { owner: 'alice', tenantId: T }, B: Who = { owner: 'bob', tenantId: T }, A2: Who = { owner: 'alice', tenantId: OTHER };

function conversation(who: Who, text: string): Conversation {
  return { schemaVersion: 'conversation/1', id: `conv_${randomUUID()}`, owner: who.owner, tenantId: who.tenantId, title: 'AEEIS', revision: 0, createdAt: at(), updatedAt: at(), recentTaskIds: [], tasks: [],
    messages: [{ id: `message_${randomUUID()}`, keyHash: 'a'.repeat(64), requestHash: 'b'.repeat(64), role: 'user', text, createdAt: at(), route: { status: 'general', reason: 'unassigned', taskIds: [], candidateTaskIds: [], focusEffect: 'keep' } }] } as Conversation;
}

/** Every row object inside a store's own state that names a person in a tenant, by the fields the stores use. */
function rowsOf(store: unknown, who: Who): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Map) { for (const item of value.values()) visit(item); return; }
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const row = value as Record<string, unknown>;
    const person = row.owner ?? row.principalId ?? row.botOwner;
    if (typeof row.tenantId === 'string' && typeof person === 'string') {
      if (row.tenantId === who.tenantId && person === who.owner) found.push(JSON.stringify(row));
      return;
    }
    for (const child of Object.values(row)) visit(child);
  };
  visit(Object.fromEntries(Object.entries(store as object)));
  return found.sort();
}

async function world(extra: Partial<MemberRemovalOptions> = {}) {
  quiet();
  const directory = await mkdtemp(join(tmpdir(), 'aeeis-removal-'));
  const memberStore = new InMemoryTenantMemberStore();
  const index = new InMemoryMemberIndex();
  for (const [tenantId, id, roles] of [[T, 'alice', []], [T, 'bob', []], [T, 'carol', ['admin']], [OTHER, 'alice', ['admin']]] as const) {
    await memberStore.update(tenantId, id, () => ({ tenantId, principalId: id, via: 'invite', status: 'active', roles: [...roles], displayName: `${id}@${tenantId}`, email: `${id}@${tenantId}.test`, sub: `${id}-${tenantId}-sub`, inviteId: `inv_${randomUUID()}`, updatedAt: at() }));
    await index.updateAccount(`${id}-${tenantId}-sub`, () => ({ tenantId, principalId: id, via: 'invite', status: 'active', roles: [...roles], updatedAt: at() }));
    await index.updateAddress(addressKey(`${id}@${tenantId}.test`), () => ({ tenantId, status: 'member', principalId: id, via: 'invite', updatedAt: at() }));
  }
  const aliceRecord = (await memberStore.get(T, 'alice'))!;
  await memberStore.updateInvite(T, aliceRecord.inviteId!, () => ({ tenantId: T, inviteId: aliceRecord.inviteId!, email: aliceRecord.email!, invitedBy: 'carol', invitedAt: at(), expiresAt: at(), status: 'joined', principalId: 'alice', updatedAt: at() }));
  // An invite Alice sent stays: it is the tenant's, about someone else.
  const sent = `inv_${randomUUID()}`;
  await memberStore.updateInvite(T, sent, () => ({ tenantId: T, inviteId: sent, email: 'erin@x.test', invitedBy: 'alice', invitedAt: at(), expiresAt: at(), status: 'pending', updatedAt: at() }));
  const members = new TenantMembers(memberStore, [], undefined, { cacheTtlMs: 0, index });

  const bots = new InMemoryOwnedBotStore();
  const memberships = new InMemoryRoomMembershipRepository();
  const domainStore = new InMemoryStore();
  const domain = new AeeisService(domainStore, [], memberships, new MemberDirectory(members), bots);
  const eventRepository = new InMemorySessionEventRepository();
  const events = new SessionEventService(eventRepository, domain);
  const stores = {
    runs: new InMemoryRunRepository(), conversations: new InMemoryConversationStore(), conversationThreads: new InMemoryConversationThreadIndex(),
    chatSummaries: new InMemoryChatSummaryStore(), botDialogues: new InMemoryBotDialogueStore(), taskBoard: new InMemoryTaskBoardStore(),
    roomMemberships: memberships, sessionEvents: eventRepository, channelNoise: new InMemoryChannelNoiseStore(), domain: domainStore, ownedBots: bots,
    openBotUsage: new InMemoryOpenBotUsageStore(), routines: new InMemoryRoutineStore(), routineMail: new InMemoryRoutineMailStore(), draftChanges: new InMemoryDraftChangeStore(), reminders: new InMemoryReminderStore(), deviceSessions: new InMemoryDeviceSessionRepository(),
    push: new InMemoryPushStore(), uiEvents: new InMemoryUiEventCountStore(), actionPolicies: new InMemoryActionPolicyStore(), workGrants: new InMemoryWorkGrantStore(),
    taskDispatches: new InMemoryTaskDispatchRepository(), projection: new FileProjectionOutbox(join(directory, 'projection')), collaboration: new FileCollaborationRepository(join(directory, 'collaboration')),
    rsiClaims: new InMemoryRsiProposalClaimStore(), globalBudget: new InMemoryGlobalBudgetLedger(), personUsage: new InMemoryPersonUsageStore(), personalMemories: new InMemoryPersonalMemoryStore(),
    memoryProposals: new InMemoryMemoryProposalQueue(), evolutionCandidates: new FileEvolutionRepository(join(directory, 'evolution')),
  };
  await stores.projection.init(); await stores.collaboration.init(); await stores.evolutionCandidates.init();
  const brain = new GovernedBrain();
  const removedFiles: string[] = [];
  const log: Array<Record<string, unknown>> = [];
  const targets: RemovalTargets = { ...stores, brain: { forget: async scope => brain.forgetPerson(scope) }, runFiles: async ids => { removedFiles.push(...ids); } };
  const jobs = new InMemoryMemberRemovalStore();
  const removals = new MemberRemovals({
    members, store: jobs, targets, batchSize: 2, log: line => log.push(line), backupDays: 14, ...extra,
    rooms: {
      owned: scope => domainStore.getRooms(scope),
      members: (roomId, tenantId) => memberships.list(roomId, tenantId),
      setStatus: async (roomId, status, scope) => { await domain.updateRoom(roomId, { status }, undefined, scope.owner, scope.tenantId); },
    },
  });
  cleanup.push(async () => { await stores.projection.close(); await stores.collaboration.close(); await stores.evolutionCandidates.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, members, memberStore, index, domain, domainStore, events, stores, brain, removals, jobs, log, removedFiles, targets };
}
type World = Awaited<ReturnType<typeof world>>;

/** The same things for each person: every store gets rows. */
async function seed(w: World, who: Who, peers: { group: string; botId: string }) {
  const s = w.stores, now = at(), id = (prefix: string) => `${prefix}_${randomUUID()}`;
  const run = { id: `run_${randomUUID()}`, owner: who.owner, tenantId: who.tenantId, status: 'succeeded', updatedAt: now, events: [], calls: [] };
  (s.runs as unknown as { runs: Map<string, unknown> }).runs.set(run.id, run);
  const threadId = id('thread');
  (s.runs as unknown as { threads: Map<string, unknown> }).threads.set(threadId, { id: threadId, owner: who.owner, tenantId: who.tenantId });
  await s.conversations.create(conversation(who, `${who.owner} 的私话`));
  await s.conversationThreads.link({ threadId: id('thread'), conversationId: id('conv'), taskId: id('task'), owner: who.owner, tenantId: who.tenantId });
  await s.chatSummaries.put({ chatId: id('chat'), owner: who.owner, tenantId: who.tenantId, kind: 'direct', backing: 'conversation', title: 't', preview: 'p', lastActivityAt: now, newCount: 0, sourceRevision: 1 } as never);
  await s.chatSummaries.markRead({ principalId: who.owner, tenantId: who.tenantId, chatId: id('chat'), readCount: 1, readAt: now });
  await s.botDialogues.put({ tenantId: who.tenantId, owner: who.owner, botId: peers.botId, conversationId: id('conv'), roomId: id('room'), phase: 'ready', version: 1, createdAt: now, updatedAt: now, state: { roomIds: [], revision: 0, highWater: {} } });
  await s.taskBoard.link({ tenantId: who.tenantId, owner: who.owner, roomId: peers.group, conversationId: id('conv'), taskId: id('task'), sourceId: id('src') });
  await s.channelNoise.put({ tenantId: who.tenantId, owner: who.owner, roomId: id('room') }, { mode: 'lively' });
  (s.openBotUsage as unknown as { rows: unknown[] }).rows.push({ tenantId: who.tenantId, id: id('use'), botId: peers.botId, botOwner: who.owner, requester: 'someone', kind: 'run', month: '2026-12', at: now, tokens: 5 });
  await s.draftChanges.add({ id: id('change'), runId: run.id, owner: who.owner, tenantId: who.tenantId, draft: 0, source: 'a', instruction: '短一点', text: '短的', createdAt: at() });
  await s.routineMail.turnOn({ routineId: id('routine'), owner: who.owner, tenantId: who.tenantId, since: at() });
  await s.routineMail.claim(id('mail'), { routineId: id('routine'), owner: who.owner, tenantId: who.tenantId, since: at() }, at());
  (s.routines as unknown as { routines: Map<string, unknown> }).routines.set(id('routine'), { id: id('routine'), owner: who.owner, tenantId: who.tenantId });
  (s.routines as unknown as { deliveryMap: Map<string, unknown> }).deliveryMap.set(id('delivery'), { routineId: 'r', deliveryId: id('d'), owner: who.owner, tenantId: who.tenantId });
  await s.reminders.create({ title: 'r', message: 'm', dueAt: new Date(Date.now() + 86_400_000).toISOString(), delivery: { channel: 'feishu', destination: 'x' } }, who);
  await s.deviceSessions.register({ owner: who.owner, tenantId: who.tenantId, label: 'phone', capabilities: ['read'] });
  await s.push.add(who, { channel: 'fcm', label: 'phone', token: `${who.owner}-${who.tenantId}-token-0123456789` });
  await s.push.setSeen(who, ['k']);
  await s.uiEvents.record(who, { name: 'ui.channel.open', roomId: 'room_x' });
  (s.actionPolicies as unknown as { policies: Map<string, unknown> }).policies.set(id('policy'), { owner: who.owner, tenantId: who.tenantId, allow: [], block: [], revision: 1 });
  (s.workGrants as unknown as { grants: Map<string, unknown> }).grants.set(id('grant'), { grantId: id('grant'), owner: who.owner, tenantId: who.tenantId });
  (s.taskDispatches as unknown as { records: Map<string, unknown> }).records.set(id('dispatch'), { id: id('dispatch'), owner: who.owner, tenantId: who.tenantId });
  await s.projection.enqueue({ channel: 'feishu', destination: 'x', aggregateType: 'room', aggregateId: id('room'), payload: {}, idempotencyKey: id('key'), owner: who.owner, tenantId: who.tenantId });
  const competition = id('competition').toLowerCase();
  const collaborationIndex = (s.collaboration as unknown as { index: { competitions: unknown[] } }).index;
  collaborationIndex.competitions.push({ id: competition, owner: who.owner, tenantId: who.tenantId, updatedAt: now, size: 2, mtimeMs: 1 });
  await mkdir(join(w.directory, 'collaboration', 'competitions'), { recursive: true }); await writeFile(join(w.directory, 'collaboration', 'competitions', `${competition}.json`), '{}');
  await s.rsiClaims.claim(id('signal'), who, 60_000);
  // Three each, more than one batch.
  for (let index = 0; index < 3; index += 1) await s.evolutionCandidates.create(new EvolutionEngine().propose({ ...who, target: 'prompt', baseVersion: 'prompt/1', proposedVersion: 'prompt/2', change: `${who.owner} 的报告里说`, reason: 'r', risk: 'low', sourceReceiptRefs: ['e'] }));
  await s.evolutionCandidates.list();
  (s.globalBudget as unknown as { state: { accounts: Record<string, unknown> } }).state.accounts[id('account')] = { accountKey: id('account'), owner: who.owner, tenantId: who.tenantId };
  await s.personUsage.countRun({ tenantId: who.tenantId, id: id('usage'), principalId: who.owner, day: '2026-12-02', at: now });
  (s.personalMemories as unknown as { rows: unknown[] }).rows.push({ tenantId: who.tenantId, owner: who.owner, scopeRef: `person:${who.owner}`, id: id('mem'), status: 'active' });
  await s.memoryProposals.addRun({ tenantId: who.tenantId, owner: who.owner, runId: id('run'), conversationId: id('chat') }, now);
  (w.brain as unknown as { claims: Map<string, unknown[]> }).claims.set(JSON.stringify([who.tenantId, who.owner, 's']), [{ id: id('claim'), owner: who.owner, tenantId: who.tenantId }]);
}

/** Alice owns a group with Bob in it, and a room of her own; Bob owns a group Alice speaks in. */
async function scene(w: World) {
  const aliceBot = await w.stores.ownedBots.create({ name: '小助', mark: (await import('../src/owned-bots.js')).OWNED_BOT_MARKS[0]!, color: (await import('../src/owned-bots.js')).OWNED_BOT_COLORS[0]!, background: '帮忙' }, A);
  const bobBot = await w.stores.ownedBots.create({ name: '小 B', mark: (await import('../src/owned-bots.js')).OWNED_BOT_MARKS[0]!, color: (await import('../src/owned-bots.js')).OWNED_BOT_COLORS[0]!, background: '帮忙' }, B);
  const group = await w.domain.createRoom({ title: 'Alice 的群', chat: 'group' }, undefined, 'alice', T);
  await w.domain.addRoomMember(group.id, 'bob', 'editor', 'alice', T);
  await w.domain.addRoomMember(group.id, 'carol', 'viewer', 'alice', T);
  await w.domain.addRoomMember(group.id, aliceBot.id, 'agent', 'alice', T);
  const groupGoal = await w.domain.createGoal({ title: '群目标', roomId: group.id }, undefined, 'alice', T);
  const groupManifest = await w.domain.createContextManifest(groupGoal.id, { purpose: '群里说话', audienceMode: 'room' }, undefined, 'alice', T);
  const aliceLine = await w.events.create(group.id, { type: 'message', content: 'Alice 在自己群里说', goalId: groupGoal.id, contextManifestId: groupManifest.id, idempotencyKey: 'a1' }, 'alice', T);
  const bobLine = await w.events.create(group.id, { type: 'message', content: 'Bob 在 Alice 的群里说', goalId: groupGoal.id, contextManifestId: groupManifest.id, idempotencyKey: 'b1' }, 'bob', T);
  const solo = await w.domain.createRoom({ title: 'Alice 自己的房间', chat: 'group' }, undefined, 'alice', T);
  await w.domain.addRoomMember(solo.id, aliceBot.id, 'agent', 'alice', T);
  const soloGoal = await w.domain.createGoal({ title: '自己的事', roomId: solo.id }, undefined, 'alice', T);
  await w.domain.createPlan({ goalId: soloGoal.id, nodes: [{ id: 'n', title: '做', instruction: '做', dependsOn: [] }] } as never, undefined, 'alice', T);
  const bobGroup = await w.domain.createRoom({ title: 'Bob 的群', chat: 'group' }, undefined, 'bob', T);
  await w.domain.addRoomMember(bobGroup.id, 'alice', 'editor', 'bob', T);
  await w.domain.addRoomMember(bobGroup.id, bobBot.id, 'agent', 'bob', T);
  const bobGoal = await w.domain.createGoal({ title: 'Bob 的目标', roomId: bobGroup.id }, undefined, 'bob', T);
  const bobManifest = await w.domain.createContextManifest(bobGoal.id, { purpose: '群里说话', audienceMode: 'room' }, undefined, 'bob', T);
  const aliceInBob = await w.events.create(bobGroup.id, { type: 'message', content: 'Alice 在 Bob 的群里说', goalId: bobGoal.id, contextManifestId: bobManifest.id, idempotencyKey: 'a2' }, 'alice', T);
  // A goal Alice started in Bob's group belongs to that group.
  const aliceGoalInBob = await w.domain.createGoal({ title: 'Alice 在 Bob 群里建的目标', roomId: bobGroup.id }, undefined, 'alice', T);
  // Bob's room in the other tenant, by the same principal id as Alice, to prove tenant filtering.
  await w.domain.createRoom({ title: '另一个租户的 alice', chat: 'group' }, undefined, 'alice', OTHER);
  await seed(w, A, { group: group.id, botId: aliceBot.id });
  await seed(w, B, { group: group.id, botId: bobBot.id });
  await seed(w, A2, { group: 'room_other', botId: 'bot_other' });
  return { aliceBot, bobBot, group, solo, soloGoal, bobGroup, groupGoal, groupManifest, aliceLine, bobLine, aliceInBob, aliceGoalInBob };
}

function snapshot(w: World) {
  const named = { ...w.stores, brain: w.brain } as Record<string, unknown>;
  // Channel settings are keyed by [tenant, owner, room] and carry no owner inside.
  const noise = (who: Who) => Object.entries((w.stores.channelNoise as unknown as { rows: Record<string, unknown> }).rows)
    .filter(([key]) => { const [tenantId, owner] = JSON.parse(key) as string[]; return tenantId === who.tenantId && owner === who.owner; }).map(entry => JSON.stringify(entry)).sort();
  const by = (who: Who) => Object.fromEntries(Object.entries(named).map(([name, store]) => [name, name === 'channelNoise' ? noise(who) : rowsOf(store, who)]));
  return { A: by(A), B: by(B), A2: by(A2) };
}

describe('removing a member (§5): the deletion', () => {
  it('deletes everything of Alice in every store, and leaves every row of Bob and of alice in another tenant untouched', async () => {
    const w = await world();
    const s = await scene(w);
    const before = snapshot(w);
    for (const [name, rows] of Object.entries(before.A)) expect(rows.length, `Alice has rows in ${name}`).toBeGreaterThan(0);
    for (const [name, rows] of Object.entries(before.B)) expect(rows.length, `Bob has rows in ${name}`).toBeGreaterThan(0);

    const { job } = await w.removals.remove(carol, 'alice', { immediately: true });
    expect(job.groups).toEqual([{ roomId: s.group.id, reopen: true }]);
    expect(await w.removals.pump()).toBe(1);
    const after = snapshot(w);

    // Bob's rows and the other tenant's alice: not one row changed, store by store.
    for (const name of Object.keys(before.B)) expect(after.B[name], `Bob's rows in ${name}`).toEqual(before.B[name]);
    for (const name of Object.keys(before.A2)) expect(after.A2[name], `the other tenant's alice in ${name}`).toEqual(before.A2[name]);
    // Alice's rows are gone, except what belongs to Bob's group (her lines are Bob's rows; her goal there stays).
    for (const [name, rows] of Object.entries(after.A)) {
      // Her goal in Bob's group, and the manifest her own (handed-over) group's messages are bound to, stay with those groups.
      if (name === 'domain') expect(rows.map(row => JSON.parse(row).id).sort(), 'only what belongs to the groups stays').toEqual([s.aliceGoalInBob.id, s.groupManifest.id].sort());
      else expect(rows, `Alice's rows in ${name}`).toEqual([]);
    }
    // Her line in Bob's group stays, in Bob's scope.
    expect((await w.stores.sessionEvents.get(s.aliceInBob.id))?.content).toBe('Alice 在 Bob 的群里说');
    // Her own room is gone with its goal and plan.
    expect(await w.domainStore.getRoom(s.solo.id)).toBeUndefined();
    expect(await w.domainStore.getPlans(s.soloGoal.id)).toEqual([]);
    // Run files went through the host.
    expect(w.removedFiles).toHaveLength(1);

    // The job row is the audit record: counts, no content. One log line says who removed whom and when.
    const done = (await w.jobs.get(T, 'alice'))!;
    expect(done).toMatchObject({ status: 'done', removedBy: 'carol', step: w.removals.steps.length });
    expect(JSON.stringify(done)).not.toMatch(/私话|说/);
    const audit = w.log.filter(line => line.protocol === 'aeeis-member-removal-audit/1');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenantId: T, principalId: 'alice', removedBy: 'carol' });
    expect(w.log.filter(line => line.event === 'step').map(line => line.step)).toEqual(w.removals.steps.map(step => step.key));

    // The member record is a tombstone: no address, no name; the sign-in rows are gone, other people's stay.
    const tombstone = await w.memberStore.get(T, 'alice');
    expect(tombstone).toMatchObject({ status: 'removed', removedBy: 'carol', removedBotIds: [s.aliceBot.id] });
    expect(tombstone).not.toHaveProperty('email');
    expect(tombstone).not.toHaveProperty('displayName');
    expect(await w.index.account(`alice-${T}-sub`)).toBeUndefined();
    expect(await w.index.address(addressKey(`alice@${T}.test`))).toBeUndefined();
    expect(await w.index.account(`alice-${OTHER}-sub`)).toMatchObject({ status: 'active' });
    expect(await w.index.account(`bob-${T}-sub`)).toMatchObject({ status: 'active' });
    const invites = await w.memberStore.listInvites(T);
    expect(invites.map(invite => invite.invitedBy)).toEqual(['alice']);
    expect(await w.members.label('alice', T)).toBe(REMOVED_MEMBER);
    expect((await w.members.list(carol)).map(member => member.principalId)).not.toContain('alice');
    expect(await w.members.active(A)).toBe(false);
  });

  it('deletes the improvement proposals and activated changes of Alice from disk, and keeps those of others in force', async () => {
    const w = await world();
    const directory = join(w.directory, 'evolution');
    const activation = new FileEvolutionActivationStore(directory);
    await activation.init(); cleanup.push(() => activation.close());
    w.targets.evolutionActivation = activation;
    const removals = new MemberRemovals({ members: w.members, store: w.jobs, targets: w.targets, batchSize: 2, log: () => undefined });
    const candidates: Record<string, string> = {};
    for (const [name, who] of [['A', A], ['B', B], ['A2', A2]] as const) {
      const candidate = new EvolutionEngine().propose({ ...who, target: 'prompt', baseVersion: 'prompt/1', proposedVersion: 'prompt/2', change: `秘密 ${name}`, reason: 'r', risk: 'low', sourceReceiptRefs: ['e'] });
      await w.stores.evolutionCandidates.create(candidate);
      await activation.activate({ ...who, target: 'prompt', candidateId: candidate.id, baseVersion: 'prompt/1', version: 'prompt/2', change: candidate.change, activationRef: `批准 ${name}` });
      candidates[name] = candidate.id;
    }
    // One Alice took back: its text and the reason she gave go too.
    await activation.revoke(candidates.A!, '撤回 A', A);
    const others = { list: [await activation.list(B), await activation.list(A2)], history: [await activation.history(B), await activation.history(A2)] };
    expect(others.list.map(items => items.length)).toEqual([1, 1]);

    await removals.remove(carol, 'alice', { immediately: true });
    expect(await removals.pump()).toBe(1);

    const files = await readdir(directory);
    expect(files.filter(file => file.startsWith('evo_')).sort()).toEqual([`${candidates.B}.json`, `${candidates.A2}.json`].sort());
    const state = await readFile(join(directory, 'activations.json'), 'utf8');
    for (const text of ['秘密 A"', '批准 A"', '撤回 A', candidates.A!]) expect(state).not.toContain(text);
    expect({ list: [await activation.list(B), await activation.list(A2)], history: [await activation.history(B), await activation.history(A2)] }).toEqual(others);
    await expect(w.stores.evolutionCandidates.get(candidates.A!)).rejects.toThrow('Unknown evolution candidate');
    expect((await w.jobs.get(T, 'alice'))!.counts.rsiClaims).toBe(2);
  });

  it('hands Alice\'s group to the administrator: archived, read by the others, her cards and chats gone', async () => {
    const w = await world();
    const s = await scene(w);
    await w.removals.remove(carol, 'alice');
    // During the grace period nothing moved, but the group is archived and Alice is out.
    expect((await w.domainStore.getRoom(s.group.id))).toMatchObject({ owner: 'alice', status: 'archived' });
    expect(await w.members.active(A)).toBe(false);
    await w.removals.remove(carol, 'alice', { immediately: true });
    await w.removals.pump();
    const room = await w.domain.getRoomForPrincipal(s.group.id, 'carol', T);
    expect(room).toMatchObject({ owner: 'carol', status: 'archived', memberRole: 'owner', canWrite: false });
    // Bob still reads the whole history, Alice's line included, and so does Carol.
    expect(await w.domain.getRoomForPrincipal(s.group.id, 'bob', T)).toMatchObject({ memberRole: 'editor', canWrite: false });
    const history = await w.events.history(s.group.id, 'bob', T);
    expect(history.map(event => event.content)).toEqual(['Alice 在自己群里说', 'Bob 在 Alice 的群里说']);
    expect(history.every(event => event.owner === 'carol')).toBe(true);
    expect((await w.events.history(s.group.id, 'carol', T))).toHaveLength(2);
    // Alice's Bot leaves the group; Bob and Carol stay members.
    expect((await w.stores.roomMemberships.list(s.group.id, T)).map(member => member.principalId).sort()).toEqual(['bob', 'carol']);
    expect(await w.domainStore.getGoal(s.groupGoal.id)).toMatchObject({ owner: 'carol' });
    // Alice's own card on that board is gone; Bob's stays.
    expect((await w.stores.taskBoard.inRoom(s.group.id, T)).map(card => card.owner)).toEqual(['bob']);
    // Nobody can write to the archived group.
    await expect(w.events.create(s.group.id, { type: 'message', content: '还能写吗', contextManifestId: 'ctx_x', idempotencyKey: 'late' }, 'bob', T)).rejects.toThrow();
  });

  it('carries on where it stopped after an interruption, without deleting anything twice or of anyone else', async () => {
    const w = await world();
    await scene(w);
    const before = snapshot(w);
    await w.removals.remove(carol, 'alice', { immediately: true });
    // Break the conversation store mid-way: the job stops there and keeps its place.
    const purge = w.stores.conversations.purgePerson.bind(w.stores.conversations);
    let fail = true;
    w.stores.conversations.purgePerson = async (scope, limit) => { if (fail) throw new Error('database went away'); return purge(scope, limit); };
    expect(await w.removals.pump()).toBe(0);
    const stopped = (await w.jobs.get(T, 'alice'))!;
    expect(stopped).toMatchObject({ status: 'running', lastError: expect.stringContaining('conversations') });
    const stepAtFailure = stopped.step;
    expect(w.removals.steps[stepAtFailure]!.key).toBe('conversations');
    expect(stopped.counts.runs).toBeGreaterThan(0);
    // Another pump while the lease holds does nothing.
    expect(await w.removals.pump()).toBe(0);
    // Once the lease runs out, the next pump picks it up from the same step.
    await w.jobs.put({ ...stopped, leaseUntil: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date(Date.parse(stopped.updatedAt) + 1).toISOString() }, stopped.updatedAt);
    fail = false;
    expect(await w.removals.pump()).toBe(1);
    const done = (await w.jobs.get(T, 'alice'))!;
    expect(done.status).toBe('done');
    expect(done.counts.runs).toBe(stopped.counts.runs);
    const after = snapshot(w);
    for (const name of Object.keys(before.B)) expect(after.B[name], name).toEqual(before.B[name]);
    expect(after.A.conversations).toEqual([]);
  });

  it('undo during the grace period brings the person back as suspended, with every row and the group reopened', async () => {
    const w = await world();
    const s = await scene(w);
    const before = snapshot(w);
    await w.removals.remove(carol, 'alice');
    expect((await w.members.find(carol, 'alice'))?.status).toBe('removing');
    expect((await w.removals.views(carol)).alice).toMatchObject({ status: 'waiting' });
    expect((await w.removals.views(carol)).alice?.due).toBeUndefined();
    // Not due for 30 days: the pump leaves it alone.
    expect(await w.removals.pump()).toBe(0);
    const member = await w.removals.undo(carol, 'alice');
    expect(member.status).toBe('suspended');
    expect(await w.domainStore.getRoom(s.group.id)).toMatchObject({ owner: 'alice', status: 'active' });
    expect((await w.jobs.get(T, 'alice'))?.status).toBe('cancelled');
    const after = snapshot(w);
    for (const who of ['A', 'B'] as const) for (const name of Object.keys(before[who])) {
      if (name === 'domain') continue; // the group's status and revision changed back and forth
      expect(after[who][name], `${who} ${name}`).toEqual(before[who][name]);
    }
    // Undoing twice, or after deleting began, is refused.
    await expect(w.removals.undo(carol, 'alice')).rejects.toThrow(/不在移出中/);
    // Removing again works, and restoring is now the ordinary 「恢复」.
    await w.removals.remove(carol, 'alice');
    await w.removals.remove(carol, 'alice', { immediately: true });
    // Due by the server's clock before the pump picks it up, so the page shows 正在删除 whatever the browser's clock says.
    expect((await w.removals.views(carol)).alice).toMatchObject({ status: 'waiting', due: true });
    await w.removals.pump();
    await expect(w.removals.undo(carol, 'alice')).rejects.toThrow(/不能撤回/);
  });

  it('deletes the credentials of rooms deleted with the person, and leaves those of a group handed on (credential vault §7.2)', async () => {
    const credentialStore = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
    let owner = 'alice';
    const vault = new CredentialVault(credentialStore, { ownedBotIds: async () => [], groupRoom: async () => ({ title: '群', owner, active: true, people: [], bots: [] }) });
    const w = await world({ credentials: vault });
    const value = { label: 'GitHub', origins: ['https://github.com'], username: 'team@example.com', password: 'Sup3r-Secret-Pa55' };
    const step = w.removals.steps.find(item => item.key === 'credentials')!;
    expect(step.by).toContain("owner_kind = 'channel'");
    const alone = await vault.createInRoom({ tenantId: T, owner }, 'room_alone', value);
    const handed = await vault.createInRoom({ tenantId: T, owner }, 'room_handed', value);
    await vault.create({ tenantId: T, owner }, value);
    const { removalSteps } = await import('../src/member-removal.js');
    const purge = removalSteps({ credentials: vault }).find(item => item.key === 'credentials')!;
    const job = { tenantId: T, principalId: 'alice', ownRoomIds: ['room_alone'] } as Parameters<typeof purge.run>[0];
    for (let n = 0; await purge.run(job, 10); n += 1) expect(n).toBeLessThan(6);
    expect(await credentialStore.get(T, alone.id)).toBeUndefined();
    expect(await credentialStore.list(T, 'user', 'alice')).toEqual([]);
    owner = 'carol';
    expect((await vault.listRoom({ tenantId: T, owner }, 'room_handed')).credentials.map(item => item.id)).toEqual([handed.id]);
  });

  it('freezes the person\'s saved logins at 「移出」, says how many, and 「撤回移出」 thaws them (credential vault §7)', async () => {
    const credentialStore = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
    const vault = new CredentialVault(credentialStore, { ownedBotIds: async scope => scope.owner === 'alice' ? ['bot-a'] : ['bot-b'] });
    const w = await world({ credentials: vault });
    const alices = { tenantId: T, owner: 'alice' };
    const github = await vault.create(alices, { label: 'GitHub', origins: ['https://github.com'], username: 'alice@example.com', password: 'Sup3r-Secret-Pa55' });
    const bobs = await vault.create({ tenantId: T, owner: 'bob' }, { label: 'Bob', origins: ['https://github.com'], username: 'bob@example.com', password: 'Sup3r-Secret-Pa55' });
    const run = { tenantId: T, runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice' };
    await vault.grant(alices, github.id, run, 'lasting');
    const version = (await credentialStore.get(T, github.id))!.version;
    const session = { origin: 'https://github.com', state: { cookies: [{ name: 's', value: 'COOKIE', domain: 'github.com', expires: -1 }], origins: [] }, savedAt: at() };
    await credentialStore.saveSession(T, github.id, version, session, { tenantId: T, credentialId: github.id, action: 'session_saved', actor: 'bot:bot-a', outcome: 'ok', at: at() });

    await w.removals.remove(carol, 'alice');
    expect((await credentialStore.get(T, github.id))?.status).toBe('frozen');
    expect(await vault.check(run, github.id)).toMatchObject({ ok: false, reason: '这条凭据已冻结' });
    expect(await credentialStore.loadSession(T, github.id, at())).toBeUndefined();
    expect((await credentialStore.grants(T, github.id)).every(grant => grant.revokedAt)).toBe(true);
    expect((await credentialStore.get(T, bobs.id))?.status).toBe('active');
    expect((await w.removals.views(carol)).alice?.frozenCredentials).toBe(1);
    // 「移出」 again (or 立即删除) finds them frozen already and changes nothing.
    await w.removals.remove(carol, 'alice', { immediately: true });
    expect((await credentialStore.uses(T, github.id, 20)).filter(use => use.reason === '主人被移出工作区，已冻结')).toHaveLength(1);

    await w.removals.undo(carol, 'alice');
    const thawed = await credentialStore.get(T, github.id);
    expect(thawed?.status).toBe('active');
    expect(thawed?.frozenFrom).toBeUndefined();
    // The withdrawn permission stays withdrawn: the first use after coming back asks again.
    expect(await vault.check(run, github.id)).toMatchObject({ ok: false, needsApproval: true });
    expect((await w.removals.views(carol)).alice).toBeUndefined();
  });

  it('refuses the last administrator, people on the configured list, yourself, and anyone but an administrator', async () => {
    const w = await world();
    const bob: Principal = { id: 'bob', tenantId: T, roles: ['owner'] };
    await expect(w.removals.remove(bob, 'alice')).rejects.toThrow(/只有管理员/);
    await expect(w.removals.remove(carol, 'carol')).rejects.toThrow(/不能移出自己/);
    await expect(w.removals.remove(carol, 'nobody')).rejects.toThrow(/没有这个人/);
    // Carol is the only administrator: seen from someone the tenant no longer counts as one, she is the last.
    const former: Principal = { id: 'bob', tenantId: T, roles: ['owner', 'admin'] };
    await expect(w.removals.remove(former, 'carol')).rejects.toThrow(/最后一位管理员/);
    const listed = new TenantMembers(new InMemoryTenantMemberStore(), [{ email: 'dan@a.test', principalId: 'dan', tenantId: T }], undefined, { cacheTtlMs: 0 });
    const removals = new MemberRemovals({ members: listed, store: new InMemoryMemberRemovalStore(), targets: {} });
    await expect(removals.remove(carol, 'dan')).rejects.toThrow(/配置的登录名单/);
    // Suspend and restore leave a person who is being removed alone.
    await w.removals.remove(carol, 'alice');
    await expect(w.members.setStatus(carol, 'alice', 'active')).rejects.toThrow(/正在移出/);
  });

  it('every step names its tables and columns, and every tenant table is either deleted, handed over, or kept on purpose', () => {
    const steps = removalSteps({});
    for (const step of steps) { expect(step.tables.length).toBeGreaterThan(0); expect(step.by.length).toBeGreaterThan(0); }
    const covered = new Set(steps.flatMap(step => step.tables.match(/aeeis_[a-z_]+/g) ?? []));
    const kept: Record<string, string> = {
      aeeis_tenant_members: 'becomes a tombstone without name or address (TenantMembers.finishRemoval)',
      aeeis_tenant_invites: 'the invite they joined with goes in finishRemoval; invites they sent are the tenant\'s',
      aeeis_tenant_settings: 'the tenant\'s own settings',
      aeeis_project_source_checkpoints: 'per tenant, not per person',
      aeeis_member_removals: 'the job row is the audit record',
      aeeis_knowledge_records: 'tenant knowledge, not per person',
    };
    for (const { table } of TENANT_POLICIES) expect(covered.has(table) || table in kept, table).toBe(true);
  });

  it('keeps job progress in a JSON file across a restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-removal-json-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'member-removals.json');
    const first = new JsonMemberRemovalStore(path);
    const job = { tenantId: T, principalId: 'alice', removedBy: 'carol', requestedAt: at(), purgeAfter: at(), status: 'running' as const, groups: [], step: 4, counts: { runs: 3 }, updatedAt: at() };
    expect(await first.put(job, undefined)).toBe(true);
    expect(await first.put(job, undefined)).toBe(false);
    await first.close();
    const second = new JsonMemberRemovalStore(path);
    expect(await second.get(T, 'alice')).toMatchObject({ step: 4, counts: { runs: 3 } });
    expect(await second.due(new Date(Date.now() + 1000).toISOString(), 10)).toHaveLength(1);
    expect(await readdir(directory)).toEqual(['member-removals.json']);
  });
});

describe('removing a member (§5): the page', () => {
  it('previews the groups and their holder, needs a second confirmation for 「立即删除」, and names what stays 「已移出的成员」', async () => {
    const w = await world();
    const s = await scene(w);
    const app = buildApp({
      repository: w.stores.runs, conversationStore: w.stores.conversations, domain: w.domain, sessionEvents: w.events, ownedBots: w.stores.ownedBots,
      openBotUsage: w.stores.openBotUsage, tenantMembers: w.members, memberRemovals: w.removals, machineTools: [], botDialogues: w.stores.botDialogues, taskBoardControls: w.stores.taskBoard,
      principalTokens: { alice: { id: 'alice', tenantId: T, roles: ['owner'] }, bob: { id: 'bob', tenantId: T, roles: ['owner'] }, carol: { id: 'carol', tenantId: T, roles: ['owner', 'operator'] } },
    });
    cleanup.push(() => app.close());
    const call = (who: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url: `/api${url}`, headers: { host: '127.0.0.1:4323', authorization: `Bearer ${who}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) }, ...(payload === undefined ? {} : { payload: payload as object }) });

    expect((await call('bob', 'GET', '/members/alice/removal')).statusCode).toBe(403);
    const preview = await call('carol', 'GET', '/members/alice/removal');
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ groups: [{ id: s.group.id, title: 'Alice 的群', members: 3 }], holder: { principalId: 'carol', name: 'carol@team-a' }, graceDays: 30, backupDays: 14 });
    // 「立即删除」 without the second confirmation is refused, and nothing happened.
    expect((await call('carol', 'POST', '/members/alice/removal', { immediately: true })).statusCode).toBe(400);
    expect((await call('alice', 'GET', '/status')).statusCode).toBe(200);
    // 「移出」: Alice is out at once, 移出中.
    const removed = await call('carol', 'POST', '/members/alice/removal', {});
    expect(removed.statusCode, removed.body).toBe(202);
    expect(removed.json()).toMatchObject({ member: { status: 'removing' }, removal: { status: 'waiting', groups: 1 } });
    expect((await call('alice', 'GET', '/status')).statusCode).toBe(401);
    const page = (await call('carol', 'GET', '/members')).json();
    expect(page.canRemove).toBe(true);
    expect(page.removals.alice).toMatchObject({ status: 'waiting', groups: 1 });
    expect(page.members.find((member: { principalId: string }) => member.principalId === 'alice')).toMatchObject({ status: 'removing' });
    // Bob sees no removal details.
    expect((await call('bob', 'GET', '/members')).json().removals).toEqual({});
    // 撤回, then 立即删除 with the confirmation.
    expect((await call('carol', 'DELETE', '/members/alice/removal')).json()).toMatchObject({ member: { status: 'suspended' } });
    const now = await call('carol', 'POST', '/members/alice/removal', { immediately: true, confirm: '删除' });
    expect(now.statusCode, now.body).toBe(202);
    await w.removals.pump();
    const after = (await call('bob', 'GET', '/members')).json();
    expect(after.members.map((member: { principalId: string }) => member.principalId)).not.toContain('alice');
    expect(after.removedPeople).toEqual([{ principalId: 'alice', botIds: [s.aliceBot.id] }]);
    // Bob's view of his group: Alice's line is still there, and her name reads 「已移出的成员」.
    const members = (await call('bob', 'GET', `/rooms/${s.bobGroup.id}/members`)).json() as Array<{ principalId: string }>;
    expect(members.map(member => member.principalId)).not.toContain('alice');
    const bobsLines = await w.events.history(s.bobGroup.id, 'bob', T);
    expect(bobsLines.map(event => event.actorId)).toContain('alice');
    expect(await w.members.label('alice', T)).toBe('已移出的成员');
  });
});

describe('removing a member (§5): a deletion that keeps failing', () => {
  /** Lets the lease run out, as five minutes would. */
  async function expireLease(w: World) {
    const job = (await w.jobs.get(T, 'alice'))!;
    await w.jobs.put({ ...job, leaseUntil: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date(Date.parse(job.updatedAt) + 1).toISOString() }, job.updatedAt);
  }

  it('stops after five failures in a row, shows the error to administrators, and 「重试删除」 carries on from the same step', async () => {
    const w = await world();
    await scene(w);
    const before = snapshot(w);
    await w.removals.remove(carol, 'alice', { immediately: true });
    const purge = w.stores.conversations.purgePerson.bind(w.stores.conversations);
    let fail = true;
    w.stores.conversations.purgePerson = async (scope, limit) => { if (fail) throw new Error('database went away'); return purge(scope, limit); };

    expect(await w.removals.pump()).toBe(0);
    for (let attempt = 2; attempt <= 4; attempt += 1) { await expireLease(w); expect(await w.removals.pump()).toBe(0); }
    expect(await w.jobs.get(T, 'alice')).toMatchObject({ status: 'running', failures: 4 });
    // While it still retries, the page says so and names the step and the error.
    expect((await w.removals.views(carol)).alice).toMatchObject({ status: 'running', step: 'conversations', failures: 4, error: expect.stringContaining('database went away') });

    await expireLease(w);
    expect(await w.removals.pump()).toBe(0);
    const stalled = (await w.jobs.get(T, 'alice'))!;
    expect(stalled).toMatchObject({ status: 'stalled', failures: 5, lastError: expect.stringContaining('conversations') });
    expect(w.log.some(line => line.event === 'stalled')).toBe(true);
    // A stalled job is not picked up again, however long it waits.
    await w.jobs.put({ ...stalled, leaseUntil: new Date(Date.now() - 1000).toISOString(), updatedAt: new Date(Date.parse(stalled.updatedAt) + 1).toISOString() }, stalled.updatedAt);
    expect(await w.removals.pump()).toBe(0);
    expect((await w.jobs.get(T, 'alice'))!.status).toBe('stalled');
    expect((await w.removals.views(carol)).alice).toMatchObject({ status: 'stalled', step: 'conversations', failures: 5, error: expect.stringContaining('database went away') });
    expect(await w.removals.views({ id: 'bob', tenantId: T, roles: ['owner'] })).toEqual({});
    // It cannot be taken back or started again: deleting has begun.
    await expect(w.removals.undo(carol, 'alice')).rejects.toMatchObject({ status: 409 });
    await expect(w.removals.remove(carol, 'alice')).rejects.toMatchObject({ status: 409 });
    // Only an administrator can retry, and only a stalled job.
    await expect(w.removals.retry({ id: 'bob', tenantId: T, roles: ['owner'] }, 'alice')).rejects.toMatchObject({ status: 403 });

    fail = false;
    expect(await w.removals.retry(carol, 'alice')).toMatchObject({ status: 'running', step: 'conversations' });
    expect(await w.jobs.get(T, 'alice')).toMatchObject({ status: 'running', failures: 0 });
    await expect(w.removals.retry(carol, 'alice')).rejects.toMatchObject({ status: 409 });
    expect(await w.removals.pump()).toBe(1);
    const done = (await w.jobs.get(T, 'alice'))!;
    expect(done.status).toBe('done');
    expect(done).not.toHaveProperty('failures');
    expect(done).not.toHaveProperty('lastError');
    const after = snapshot(w);
    for (const name of Object.keys(before.B)) expect(after.B[name], name).toEqual(before.B[name]);
    expect(after.A.conversations).toEqual([]);
  });

  it('counts only failures in a row: a batch that goes through starts the count again', async () => {
    const w = await world();
    await scene(w);
    await w.removals.remove(carol, 'alice', { immediately: true });
    const purge = w.stores.conversations.purgePerson.bind(w.stores.conversations);
    let failures = 4;
    w.stores.conversations.purgePerson = async (scope, limit) => { if (failures > 0) { failures -= 1; throw new Error('flaky'); } return purge(scope, limit); };
    expect(await w.removals.pump()).toBe(0);
    for (let attempt = 2; attempt <= 4; attempt += 1) { await expireLease(w); expect(await w.removals.pump()).toBe(0); }
    expect(await w.jobs.get(T, 'alice')).toMatchObject({ status: 'running', failures: 4 });
    // The fifth try goes through, so the job finishes instead of stalling.
    await expireLease(w);
    expect(await w.removals.pump()).toBe(1);
    expect((await w.jobs.get(T, 'alice'))!.status).toBe('done');
  });
});

describe('removing a member (§5): what goes wrong half way (review of #278)', () => {
  it('writes the job before touching the person: a failed write leaves Alice active and her group open, and 「移出」 again works', async () => {
    const w = await world();
    const s = await scene(w);
    const put = w.jobs.put.bind(w.jobs);
    let fail = true;
    w.jobs.put = async (job, expected) => { if (fail) { fail = false; throw new Error('database went away'); } return put(job, expected); };
    await expect(w.removals.remove(carol, 'alice')).rejects.toThrow(/database went away/);
    expect((await w.members.find(carol, 'alice'))?.status).toBe('active');
    expect((await w.domainStore.getRoom(s.group.id))?.status).toBe('active');
    await w.removals.remove(carol, 'alice');
    expect((await w.members.find(carol, 'alice'))?.status).toBe('removing');
    expect((await w.jobs.get(T, 'alice'))?.groups).toEqual([{ roomId: s.group.id, reopen: true }]);
  });

  it('finishes a removal whose later steps failed, and never deletes for someone who is not 移出中', async () => {
    const w = await world();
    const s = await scene(w);
    const begin = w.members.beginRemoval.bind(w.members);
    w.members.beginRemoval = async () => { throw new Error('member store went away'); };
    await expect(w.removals.remove(carol, 'alice', { immediately: true })).rejects.toThrow(/member store/);
    // The job is there, but Alice is not 移出中: the pump cancels it and deletes nothing.
    const before = snapshot(w);
    expect(await w.removals.pump()).toBe(0);
    expect((await w.jobs.get(T, 'alice'))?.status).toBe('cancelled');
    expect(snapshot(w)).toEqual(before);
    w.members.beginRemoval = begin;
    // 「移出」 again: a new job, and the group still reopens on undo.
    await w.removals.remove(carol, 'alice');
    expect((await w.domainStore.getRoom(s.group.id))?.status).toBe('archived');
    await w.removals.undo(carol, 'alice');
    expect((await w.domainStore.getRoom(s.group.id))?.status).toBe('active');
  });

  it('repairs a person left 移出中 without a live job: undo brings them back and reopens the group the old job archived', async () => {
    const w = await world();
    const s = await scene(w);
    await w.removals.remove(carol, 'alice');
    // The old order could leave this: the job cancelled, the person still 移出中, the group archived.
    const job = (await w.jobs.get(T, 'alice'))!;
    await w.jobs.put({ ...job, status: 'cancelled', updatedAt: new Date(Date.parse(job.updatedAt) + 1).toISOString() }, job.updatedAt);
    // 「移出」 again keeps the old answer for the group, though it now reads as archived.
    await w.removals.remove(carol, 'alice');
    expect((await w.jobs.get(T, 'alice'))?.groups).toEqual([{ roomId: s.group.id, reopen: true }]);
    const again = (await w.jobs.get(T, 'alice'))!;
    await w.jobs.put({ ...again, status: 'cancelled', updatedAt: new Date(Date.parse(again.updatedAt) + 1).toISOString() }, again.updatedAt);
    expect((await w.removals.undo(carol, 'alice')).status).toBe('suspended');
    expect((await w.domainStore.getRoom(s.group.id))?.status).toBe('active');
  });

  it('a failed undo leaves the removal in place, and undo again finishes it', async () => {
    const w = await world();
    const s = await scene(w);
    await w.removals.remove(carol, 'alice');
    const undoRemoval = w.members.undoRemoval.bind(w.members);
    w.members.undoRemoval = async () => { throw new Error('member store went away'); };
    await expect(w.removals.undo(carol, 'alice')).rejects.toThrow(/member store/);
    expect((await w.jobs.get(T, 'alice'))?.status).toBe('waiting');
    expect((await w.members.find(carol, 'alice'))?.status).toBe('removing');
    w.members.undoRemoval = undoRemoval;
    expect((await w.removals.undo(carol, 'alice')).status).toBe('suspended');
    expect((await w.jobs.get(T, 'alice'))?.status).toBe('cancelled');
    expect((await w.domainStore.getRoom(s.group.id))?.status).toBe('active');
  });

  it('hands the groups to another active administrator when the one who removed Alice is no longer one', async () => {
    const w = await world();
    const s = await scene(w);
    await w.memberStore.update(T, 'dave', () => ({ tenantId: T, principalId: 'dave', via: 'invite', status: 'active', roles: ['admin'], updatedAt: at() }));
    await w.removals.remove(carol, 'alice', { immediately: true });
    await w.memberStore.update(T, 'carol', current => ({ ...current!, status: 'suspended' }));
    expect(await w.removals.pump()).toBe(1);
    expect(await w.domainStore.getRoom(s.group.id)).toMatchObject({ owner: 'dave' });
    expect(await w.jobs.get(T, 'alice')).toMatchObject({ removedBy: 'carol', holder: 'dave' });
    expect(w.log.find(line => line.protocol === 'aeeis-member-removal-audit/1')).toMatchObject({ removedBy: 'carol', holder: 'dave' });
  });

  it('drops the person\'s Brain claims without wiping a pending change, and falls back to a private copy on a conflict', async () => {
    const { forgetInBrain } = await import('../src/member-removal.js');
    const { BrainConflict } = await import('../src/brain.js');
    const claim = (owner: string) => ({ owner, tenantId: T, scope: 'project' as const, scopeRef: 'p', classification: 'internal' as const, kind: 'fact' as const, content: `${owner} 的事`, sourceRefs: [], confidence: 1 });
    const actor = (id: string) => ({ id, tenantId: T, roles: ['owner' as const] });
    const shared = new GovernedBrain();
    shared.addClaim(claim('alice'), actor('alice'));
    let stored = GovernedBrain.fromState(shared.state());
    let conflicts = 0;
    const store = {
      init: async () => undefined, close: async () => undefined, load: async () => GovernedBrain.fromState(stored.state()),
      save: async (brain: GovernedBrain) => { if (conflicts > 0) { conflicts -= 1; throw new BrainConflict('changed'); } stored = GovernedBrain.fromState(brain.state()); },
    };
    // A request changed the shared Brain and has not saved yet: the removal's save takes the change along.
    shared.addClaim(claim('bob'), actor('bob'));
    expect(await forgetInBrain(shared, store, A)).toBeGreaterThan(0);
    for (const brain of [stored, shared]) expect(brain.state().claims.map(item => item.owner)).toEqual(['bob']);
    // Another process wrote first: the removal cleans a private copy; the shared instance is not reloaded, so a
    // change pending in it is still there for its own save, which fails visibly instead of silently.
    stored.addClaim(claim('alice'), actor('alice'));
    shared.addClaim(claim('carol'), actor('carol'));
    conflicts = 1;
    expect(await forgetInBrain(shared, store, A)).toBeGreaterThan(0);
    expect(stored.state().claims.map(item => item.owner).sort()).toEqual(['bob']);
    expect(shared.state().claims.map(item => item.owner).sort()).toEqual(['bob', 'carol']);
    // A store that always conflicts gives up after a few tries instead of looping.
    conflicts = 100;
    stored.addClaim(claim('alice'), actor('alice'));
    await expect(forgetInBrain(shared, store, A)).rejects.toThrow(BrainConflict);
  });
});
