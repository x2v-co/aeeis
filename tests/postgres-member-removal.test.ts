import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresAeeisStore } from '../src/adapters/postgres-store.js';
import { PostgresConversationStore } from '../src/adapters/conversation-store.js';
import { PostgresConversationThreadIndex } from '../src/adapters/conversation-thread-index.js';
import { PostgresTaskBoardStore } from '../src/adapters/task-board-store.js';
import { PostgresBrainStore } from '../src/adapters/postgres-brain-store.js';
import { TENANT_POLICIES, applyRowLevelSecurity } from '../src/adapters/postgres-pool.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { PostgresActionPolicyStore } from '../src/action-policy-store.js';
import { PostgresBotDialogueStore } from '../src/bot-dialogues.js';
import { PostgresChannelNoiseStore } from '../src/channel-noise.js';
import { PostgresChatSummaryStore } from '../src/chat-summaries.js';
import { PostgresProjectionOutbox } from '../src/collaboration-projection.js';
import { PostgresCollaborationRepository } from '../src/collaboration-service.js';
import { PostgresCollaborationTriggerStore } from '../src/collaboration-triggers.js';
import { PostgresDeviceSessionRepository } from '../src/device-sessions.js';
import { PostgresGlobalBudgetLedger } from '../src/global-budget.js';
import { PostgresMemberIndex, addressKey } from '../src/member-index.js';
import { MemberRemovals, PostgresMemberRemovalStore, forgetInBrain, type RemovalTargets } from '../src/member-removal.js';
import { PostgresOpenBotUsageStore } from '../src/open-bots.js';
import { PostgresOwnedBotStore } from '../src/owned-bots.js';
import { PostgresPersonUsageStore } from '../src/person-quota.js';
import { PostgresCredentialStore, vaultCipher } from '../src/credential-vault.js';
import { PostgresMemoryProposalQueue } from '../src/memory-proposals.js';
import { PostgresMemoryUsageStore } from '../src/memory-usage.js';
import { PostgresPersonalMemoryStore } from '../src/personal-memories.js';
import { PostgresProjectSourceCheckpointStore } from '../src/adapters/postgres-project-source-checkpoints.js';
import { PostgresPushStore } from '../src/push.js';
import { PostgresReminderStore } from '../src/reminders.js';
import { PostgresRoomMembershipRepository } from '../src/room-membership.js';
import { PostgresRoutineStore } from '../src/routines.js';
import { PostgresDraftChangeStore } from '../src/draft-changes.js';
import { PostgresRoutineMailStore } from '../src/routine-mail.js';
import { EvolutionEngine } from '../src/evolution.js';
import { PostgresEvolutionActivationStore } from '../src/evolution-activation.js';
import { PostgresEvolutionRepository } from '../src/rsi.js';
import { PostgresRsiProposalClaimStore } from '../src/rsi-proposal-claims.js';
import { PostgresRunRepository } from '../src/runtime/repository.js';
import { PostgresSessionEventRepository, SessionEventService } from '../src/session-events.js';
import { PostgresTaskDispatchRepository } from '../src/task-scheduler.js';
import { MemberDirectory, PostgresTenantMemberStore, TenantMembers } from '../src/tenant-members.js';
import { PostgresUiEventCountStore } from '../src/ui-event-counts.js';
import { PostgresWorkGrantStore } from '../src/work-grant-store.js';
import type { Principal } from '../src/security/principal.js';
import { isolatedPostgres } from './support/postgres.js';

// Stage 4c in PostgreSQL: removing Alice deletes her rows in every table and leaves every row of Bob, and of the same
// person id in another tenant, exactly as it was. Row-level security only separates tenants; this proves the
// query conditions separate people.
const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); vi.restoreAllMocks(); });

const T = 'team-a', OTHER = 'team-b';
type Who = { owner: string; tenantId: string; marker: string };
const A: Who = { owner: 'alice', tenantId: T, marker: 'alice-team-a' };
const B: Who = { owner: 'bob', tenantId: T, marker: 'bob-team-a' };
const A2: Who = { owner: 'alice', tenantId: OTHER, marker: 'alice-team-b' };
const carol: Principal = { id: 'carol', tenantId: T, roles: ['owner', 'admin'] };
/** Tables seeded by their own stores below, or tenant-wide (not anyone's). */
const SPECIAL = new Set(['aeeis_tenant_members', 'aeeis_tenant_invites', 'aeeis_tenant_settings', 'aeeis_member_removals', 'aeeis_project_source_checkpoints', 'aeeis_knowledge_records']);
/** Parents first, so children can point at them. */
const ORDER = ['aeeis_runs', 'aeeis_threads', 'aeeis_goals', 'aeeis_plans', 'aeeis_credentials'];

async function stores(url: string) {
  const all = {
    runs: new PostgresRunRepository(url), conversations: new PostgresConversationStore(url), conversationThreads: new PostgresConversationThreadIndex(url),
    chatSummaries: new PostgresChatSummaryStore(url), botDialogues: new PostgresBotDialogueStore(url), taskBoard: new PostgresTaskBoardStore(url),
    roomMemberships: new PostgresRoomMembershipRepository(url), sessionEvents: new PostgresSessionEventRepository(url), channelNoise: new PostgresChannelNoiseStore(url),
    domain: new PostgresAeeisStore(url), ownedBots: new PostgresOwnedBotStore(url), openBotUsage: new PostgresOpenBotUsageStore(url), routines: new PostgresRoutineStore(url), routineMail: new PostgresRoutineMailStore(url), draftChanges: new PostgresDraftChangeStore(url),
    reminders: new PostgresReminderStore(url), deviceSessions: new PostgresDeviceSessionRepository(url), push: new PostgresPushStore(url), uiEvents: new PostgresUiEventCountStore(url),
    actionPolicies: new PostgresActionPolicyStore(url), workGrants: new PostgresWorkGrantStore(url), taskDispatches: new PostgresTaskDispatchRepository(url),
    collaboration: new PostgresCollaborationRepository(url), collaborationTriggers: new PostgresCollaborationTriggerStore(url), projection: new PostgresProjectionOutbox(url),
    rsiClaims: new PostgresRsiProposalClaimStore(url), evolutionCandidates: new PostgresEvolutionRepository(url), evolutionActivation: new PostgresEvolutionActivationStore(url), globalBudget: new PostgresGlobalBudgetLedger(url), personUsage: new PostgresPersonUsageStore(url), personalMemories: new PostgresPersonalMemoryStore(url), memoryProposals: new PostgresMemoryProposalQueue(url),
    memoryUsage: new PostgresMemoryUsageStore(url), credentials: new PostgresCredentialStore(url, vaultCipher(randomBytes(32))),
  };
  const extra = { members: new PostgresTenantMemberStore(url), index: new PostgresMemberIndex(url), jobs: new PostgresMemberRemovalStore(url), brainStore: new PostgresBrainStore(url), checkpoints: new PostgresProjectSourceCheckpointStore(url) };
  for (const store of [...Object.values(all), ...Object.values(extra)]) await (store as { init(): Promise<void> }).init();
  cleanup.push(async () => { for (const store of [...Object.values(all), ...Object.values(extra)]) await (store as { close(): Promise<void> }).close().catch(() => undefined); });
  return { ...all, ...extra };
}

type Column = { column_name: string; data_type: string; is_nullable: string; is_generated: string; is_identity: string; column_default: string | null };
/** One plain row per table for a person: identifying columns are the person's, every id carries their marker. */
async function seedRaw(pool: pg.Pool, who: Who, parents: Record<string, string>) {
  const tables = TENANT_POLICIES.map(policy => policy.table).filter(table => !SPECIAL.has(table));
  tables.sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  for (const table of tables) {
    const columns = (await pool.query<Column>('SELECT column_name, data_type, is_nullable, is_generated, is_identity, column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 ORDER BY ordinal_position', [table])).rows;
    if (!columns.length) continue;
    const id = `${who.marker}-${table}-${randomUUID()}`;
    if (table === 'aeeis_runs') parents.run = id;
    if (table === 'aeeis_threads') parents.thread = id;
    if (table === 'aeeis_goals') parents.goal = id;
    if (table === 'aeeis_plans') parents.plan = id;
    if (table === 'aeeis_credentials') parents.credential = id;
    const names: string[] = [], values: unknown[] = [];
    for (const column of columns) {
      if (column.is_generated === 'ALWAYS' || column.is_identity === 'YES' || column.column_default?.startsWith('nextval(')) continue;
      const name = column.column_name;
      let value: unknown;
      if (name === 'tenant_id') value = who.tenantId;
      else if (['owner', 'principal_id', 'bot_owner'].includes(name)) value = who.owner;
      else if (name === 'requester') value = 'someone';
      // A personal credential is the person's by owner_id; its sessions, grants and uses point at it.
      else if (name === 'owner_id' && table === 'aeeis_credentials') value = who.owner;
      else if (name === 'owner_kind' && table === 'aeeis_credentials') value = 'user';
      else if (name === 'version' && table === 'aeeis_credentials') value = 1;
      else if (name === 'credential_id') value = parents.credential;
      else if (name === 'run_id' || name === 'parent_run_id') value = table === 'aeeis_runs' || name === 'parent_run_id' ? null : parents.run;
      else if (name === 'thread_id') value = table === 'aeeis_runs' ? null : parents.thread;
      else if (name === 'goal_id' && table === 'aeeis_plans') value = parents.goal;
      else if (name === 'plan_id' && table === 'aeeis_receipts') value = parents.plan;
      else if (column.is_nullable === 'YES' && name !== 'goal_id') value = null;
      else if (name === 'phase') value = 'ready';
      else if (name === 'category') value = 'general';
      else if (table === 'aeeis_bot_dialogue_operations' && name === 'kind') value = 'ensure';
      else if (table === 'aeeis_bot_dialogue_operations' && name === 'status') value = 'pending';
      else if (name === 'kind' && table === 'aeeis_open_bot_usage') value = 'run';
      else if (/hash$/.test(name)) value = randomBytes(32).toString('hex');
      else if (name === 'state' && table === 'aeeis_thread_followups') value = 'reserved';
      else if (column.data_type === 'jsonb') value = name === 'keys' ? '[]' : JSON.stringify({ id, owner: who.owner, tenantId: who.tenantId, marker: who.marker });
      else if (column.data_type === 'ARRAY') value = '{}';
      else if (column.data_type.startsWith('timestamp')) value = new Date().toISOString();
      else if (column.data_type === 'date') value = '2026-12-02';
      else if (['integer', 'bigint', 'smallint', 'numeric'].includes(column.data_type)) value = name === 'id' ? 1 : 0;
      else value = `${id}${name === 'id' ? '' : `-${name}`}`;
      names.push(name); values.push(value);
    }
    if (table === 'aeeis_runs') { const state = JSON.parse(values[names.indexOf('state')] as string); values[names.indexOf('state')] = JSON.stringify({ ...state, id }); values[names.indexOf('id')] = id; }
    await pool.query(`INSERT INTO ${table}(${names.join(',')}) VALUES(${names.map((_, index) => `$${index + 1}`).join(',')})`, values);
  }
  // Bob's Bot used by Alice: the owner's usage count stays, with her as the requester.
  if (who === B) await pool.query("INSERT INTO aeeis_open_bot_usage(tenant_id,id,bot_id,bot_owner,requester,kind,month,at,tokens) VALUES($1,$2,'bot_b','bob','alice','run','2026-12',now(),7)", [T, `${B.marker}-usage-by-alice`]);
}

/** Every row of every AEEIS table, as JSON text, so a changed column shows. */
async function dump(pool: pg.Pool): Promise<Record<string, string[]>> {
  const tables = (await pool.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() AND tablename LIKE 'aeeis\\_%' ORDER BY 1")).rows.map(row => row.name);
  const out: Record<string, string[]> = {};
  for (const table of tables) out[table] = (await pool.query<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM ${table} t`)).rows.map(row => row.row).sort();
  return out;
}
/** Whose a row is: the marker it carries, else its tenant and person columns. */
function whose(row: string): string | undefined {
  for (const who of [A, B, A2]) if (row.includes(who.marker)) return who.marker;
  const value = JSON.parse(row) as Record<string, unknown>;
  const person = value.owner ?? value.principal_id ?? value.bot_owner;
  return typeof value.tenant_id === 'string' && typeof person === 'string' ? `${person}-${value.tenant_id}` : undefined;
}

describe('removing a member in PostgreSQL (stage 4c)', () => {
  it.skipIf(!databaseUrl)('deletes Alice\'s rows table by table and leaves every row of Bob and of the other tenant\'s alice as it was', async () => {
    for (const level of ['error', 'warn', 'info', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const s = await stores(db.url);
    const pool = new pg.Pool({ connectionString: db.url });
    cleanup.push(() => pool.end());
    await applyRowLevelSecurity(pool);

    // Members, their sign-in rows and invites, through their own stores.
    const at = new Date().toISOString();
    for (const [tenantId, id, roles] of [[T, 'alice', []], [T, 'bob', []], [T, 'carol', ['admin']], [OTHER, 'alice', ['admin']]] as const) {
      const inviteId = `inv_${randomUUID()}`;
      await s.members.update(tenantId, id, () => ({ tenantId, principalId: id, via: 'invite', status: 'active', roles: [...roles], email: `${id}@${tenantId}.test`, sub: `${id}-${tenantId}-sub`, inviteId, updatedAt: at }));
      await s.members.updateInvite(tenantId, inviteId, () => ({ tenantId, inviteId, email: `${id}@${tenantId}.test`, invitedBy: 'carol', invitedAt: at, expiresAt: at, status: 'joined', principalId: id, updatedAt: at }));
      await s.index.updateAccount(`${id}-${tenantId}-sub`, () => ({ tenantId, principalId: id, via: 'invite', status: 'active', roles: [...roles], updatedAt: at }));
      await s.index.updateAddress(addressKey(`${id}@${tenantId}.test`), () => ({ tenantId, status: 'member', principalId: id, via: 'invite', updatedAt: at }));
    }
    const members = new TenantMembers(s.members, [], undefined, { cacheTtlMs: 0, index: s.index });
    const parents = { [A.marker]: {}, [B.marker]: {}, [A2.marker]: {} } as Record<string, Record<string, string>>;
    for (const who of [A, B, A2]) await seedRaw(pool, who, parents[who.marker]!);
    // Brain: one row for the installation, claims of all three.
    const brain = await s.brainStore.load();
    for (const who of [A, B, A2]) brain.addClaim({ owner: who.owner, tenantId: who.tenantId, scope: 'project', scopeRef: 'p', classification: 'internal', kind: 'fact', content: `${who.marker} claim`, sourceRefs: [], confidence: 1 }, { id: who.owner, tenantId: who.tenantId, roles: ['owner'] });
    await s.brainStore.save(brain);

    // RSI: proposals and claims on installation-wide tables, and one state row that holds everybody's activated changes.
    for (const who of [A, B, A2]) {
      const scope = { owner: who.owner, tenantId: who.tenantId };
      await s.rsiClaims.claim(`${who.marker}-signal`, scope, 60_000);
      for (let index = 0; index < 2; index += 1) {
        const candidate = new EvolutionEngine().propose({ ...scope, target: 'prompt', baseVersion: 'prompt/1', proposedVersion: 'prompt/2', change: `${who.marker} change`, reason: 'r', risk: 'low', sourceReceiptRefs: ['e'] });
        await s.evolutionCandidates.create(candidate);
        if (!index) await s.evolutionActivation.activate({ ...scope, target: 'prompt', candidateId: candidate.id, baseVersion: 'prompt/1', version: 'prompt/2', change: candidate.change, activationRef: `${who.marker} approved` });
      }
    }
    const activated = async (who: Who) => ({ list: await s.evolutionActivation.list(who), history: await s.evolutionActivation.history(who) });
    const othersActivated = [await activated(B), await activated(A2)];
    expect(othersActivated.map(item => item.list.length)).toEqual([1, 1]);

    const before = await dump(pool);
    for (const table of ['aeeis_rsi_proposal_claims', 'aeeis_evolution_candidates']) for (const who of [A, B, A2]) expect(before[table]!.some(row => whose(row) === who.marker), `${who.marker} has a row in ${table}`).toBe(true);
    for (const { table } of TENANT_POLICIES) if (!SPECIAL.has(table)) {
      expect(before[table]!.some(row => whose(row) === A.marker), `Alice has a row in ${table}`).toBe(true);
      expect(before[table]!.some(row => whose(row) === B.marker), `Bob has a row in ${table}`).toBe(true);
    }

    const domain = new AeeisService(s.domain, [], s.roomMemberships, new MemberDirectory(members), s.ownedBots);
    const forgotten: string[] = [];
    const targets: RemovalTargets = { ...s, brain: { forget: async scope => { const removed = brain.forgetPerson(scope); await s.brainStore.save(brain); return removed; } }, runFiles: async ids => { forgotten.push(...ids); } };
    const removals = new MemberRemovals({ members, store: s.jobs, targets, batchSize: 1, log: () => undefined,
      rooms: { owned: scope => s.domain.getRooms(scope), members: (roomId, tenantId) => s.roomMemberships.list(roomId, tenantId), setStatus: async (roomId, status, scope) => { await domain.updateRoom(roomId, { status }, undefined, scope.owner, scope.tenantId); } } });
    await removals.remove(carol, 'alice', { immediately: true });
    expect(await removals.pump()).toBe(1);
    expect(forgotten).toEqual([parents[A.marker]!.run]);
    const after = await dump(pool);

    for (const [table, rows] of Object.entries(before)) {
      if (table === 'aeeis_evolution_activation') continue; // One row for everyone, edited: checked below.
      for (const who of [B, A2]) expect(after[table]!.filter(row => whose(row) === who.marker), `${who.marker} in ${table}`).toEqual(rows.filter(row => whose(row) === who.marker));
      const left = after[table]!.filter(row => whose(row) === A.marker);
      if (table === 'aeeis_tenant_members') expect(left.map(row => JSON.parse(row).state.status)).toEqual(['removed']);
      else if (table === 'aeeis_member_removals') expect(left.map(row => JSON.parse(row).status)).toEqual(['done']);
      else if (table === 'aeeis_brain_state') {
        // One row for the installation, edited: Alice's claims and access log lines are gone. Its change log is
        // append-only and hash-chained, so the snapshot taken when she wrote the claim is still in it (deferred, see
        // the design's 4c notes); the same goes for its mirror in aeeis_change_audit.
        const brainState = JSON.parse(left[0]!).state as { claims: Array<{ owner: string; tenantId: string }>; audit: Array<{ owner: string; tenantId: string }>; changes: unknown[] };
        expect(brainState.claims.filter(item => item.owner === 'alice' && item.tenantId === T)).toEqual([]);
        expect(brainState.audit.filter(item => item.owner === 'alice' && item.tenantId === T)).toEqual([]);
      } else if (table === 'aeeis_change_audit') expect(left.length).toBeGreaterThan(0);
      else expect(left, `Alice's rows left in ${table}`).toEqual([]);
    }
    expect(after.aeeis_evolution_activation).toHaveLength(1);
    expect(after.aeeis_evolution_activation![0]).not.toContain(A.marker);
    expect([await activated(B), await activated(A2)]).toEqual(othersActivated);
    // Alice's use of Bob's Bot stays in Bob's count.
    expect(after.aeeis_open_bot_usage!.filter(row => row.includes('usage-by-alice'))).toHaveLength(1);
    // The invite she joined with is gone; the other invites are not.
    const invites = after.aeeis_tenant_invites!.map(row => JSON.parse(row) as { tenant_id: string; state: { principalId: string } }).map(row => `${row.state.principalId}-${row.tenant_id}`).sort();
    expect(invites).toEqual(['alice-team-b', 'bob-team-a', 'carol-team-a']);
    // Brain: the one state row was edited, not deleted; Alice's claim in team-a is gone, the others stay.
    const claims = (await s.brainStore.load()).state().claims.map(item => `${item.owner}-${item.tenantId}`).sort();
    expect(claims).toEqual(['alice-team-b', 'bob-team-a']);
    // Sign-in rows: Alice's in team-a are gone; the other tenant's alice and Bob still sign in.
    expect(await s.index.account(`alice-${T}-sub`)).toBeUndefined();
    expect(await s.index.account(`alice-${OTHER}-sub`)).toMatchObject({ status: 'active' });
    expect(await s.index.account(`bob-${T}-sub`)).toMatchObject({ status: 'active' });
  }, 120_000);

  it.skipIf(!databaseUrl)('hands a group to the administrator with its messages readable, and keeps Bob\'s line in it', async () => {
    for (const level of ['error', 'warn', 'info', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const s = await stores(db.url);
    const at = new Date().toISOString();
    for (const [id, roles] of [['alice', []], ['bob', []], ['carol', ['admin']]] as const) await s.members.update(T, id, () => ({ tenantId: T, principalId: id, via: 'invite', status: 'active', roles: [...roles], updatedAt: at }));
    const members = new TenantMembers(s.members, [], undefined, { cacheTtlMs: 0, index: s.index });
    const domain = new AeeisService(s.domain, [], s.roomMemberships, new MemberDirectory(members), s.ownedBots);
    const events = new SessionEventService(s.sessionEvents, domain);
    const group = await domain.createRoom({ title: 'Alice 的群', chat: 'group' }, undefined, 'alice', T);
    await domain.addRoomMember(group.id, 'bob', 'editor', 'alice', T);
    await domain.addRoomMember(group.id, 'carol', 'viewer', 'alice', T);
    const goal = await domain.createGoal({ title: '群目标', roomId: group.id }, undefined, 'alice', T);
    await s.domain.saveMemory({ id: `memory_${randomUUID()}`, goalId: goal.id, owner: 'alice', tenantId: T, kind: 'fact', scope: 'project', content: '群记忆', source: 'test', confidence: 1, version: 1, state: 'active', createdAt: at, updatedAt: at });
    const manifest = await domain.createContextManifest(goal.id, { purpose: '说话', audienceMode: 'room' }, undefined, 'alice', T);
    await events.create(group.id, { type: 'message', content: 'Alice 说', goalId: goal.id, contextManifestId: manifest.id, idempotencyKey: 'a' }, 'alice', T);
    await events.create(group.id, { type: 'message', content: 'Bob 说', goalId: goal.id, contextManifestId: manifest.id, idempotencyKey: 'b' }, 'bob', T);
    const removals = new MemberRemovals({ members, store: s.jobs, targets: { ...s }, log: () => undefined,
      rooms: { owned: scope => s.domain.getRooms(scope), members: (roomId, tenantId) => s.roomMemberships.list(roomId, tenantId), setStatus: async (roomId, status, scope) => { await domain.updateRoom(roomId, { status }, undefined, scope.owner, scope.tenantId); } } });
    await removals.remove(carol, 'alice', { immediately: true });
    expect(await removals.pump()).toBe(1);
    expect(await domain.getRoomForPrincipal(group.id, 'carol', T)).toMatchObject({ owner: 'carol', status: 'archived', memberRole: 'owner' });
    for (const reader of ['bob', 'carol']) expect((await events.history(group.id, reader, T)).map(event => event.content), reader).toEqual(['Alice 说', 'Bob 说']);
    expect((await s.domain.getMemories(goal.id)).map(memory => memory.owner)).toEqual(['carol']);
    expect((await s.domain.getGoal(goal.id))?.owner).toBe('carol');
  }, 60_000);

  it.skipIf(!databaseUrl)('drops Alice\'s Brain claims without losing another request\'s change, in one process and across two', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const first = new PostgresBrainStore(db.url), second = new PostgresBrainStore(db.url);
    await first.init(); await second.init();
    cleanup.push(async () => { await first.close(); await second.close(); });
    const claim = (owner: string) => ({ owner, tenantId: T, scope: 'project' as const, scopeRef: 'p', classification: 'internal' as const, kind: 'fact' as const, content: `${owner} 的事`, sourceRefs: [], confidence: 1 });
    const actor = (id: string) => ({ id, tenantId: T, roles: ['owner' as const] });
    const owners = async () => (await second.load()).state().claims.map(item => item.owner).sort();
    const shared = await first.load();
    shared.addClaim(claim('alice'), actor('alice'));
    await first.save(shared);
    // Same process: a request added Bob's claim to the shared Brain and is still awaiting its save.
    shared.addClaim(claim('bob'), actor('bob'));
    const pendingSave = first.save(shared);
    expect(await forgetInBrain(shared, first, { tenantId: T, owner: 'alice' })).toBeGreaterThan(0);
    await pendingSave;
    expect(await owners()).toEqual(['bob']);

    // Another process wrote in between: Alice's claim (written there) is removed through a private copy, and a change
    // pending in this process's stale shared Brain is refused visibly on its own save, not reported as saved.
    const other = await second.load();
    other.addClaim(claim('alice'), actor('alice'));
    await second.save(other);
    shared.addClaim(claim('carol'), actor('carol'));
    expect(await forgetInBrain(shared, first, { tenantId: T, owner: 'alice' })).toBeGreaterThan(0);
    expect(await owners()).toEqual(['bob']);
    await expect(first.save(shared)).rejects.toThrow(/changed concurrently/);
  });

  it.skipIf(!databaseUrl)('stops with an error, instead of reporting done, when one of Alice\'s Runs has someone else\'s Run under it', async () => {
    const db = await isolatedPostgres(databaseUrl!);
    cleanup.push(() => db.close());
    const runs = new PostgresRunRepository(db.url); await runs.init();
    cleanup.push(() => runs.close());
    const pool = new pg.Pool({ connectionString: db.url });
    cleanup.push(() => pool.end());
    const now = new Date().toISOString();
    await pool.query("INSERT INTO aeeis_threads(id,owner,tenant_id,title,created_at) VALUES('thread_a','alice',$1,'t',now())", [T]);
    const insert = (id: string, owner: string, parent: string | null, sequence: number) => pool.query('INSERT INTO aeeis_runs(id,revision,state,updated_at,thread_id,parent_run_id,thread_sequence) VALUES($1,0,$2,$3,$4,$5,$6)',
      [id, { id, owner, tenantId: T }, now, 'thread_a', parent, sequence]);
    await insert('run_alice_root', 'alice', null, 1);
    await insert('run_alice_own_child', 'alice', 'run_alice_root', 2);
    await insert('run_bob_child', 'bob', 'run_alice_root', 3);
    const scope = { tenantId: T, owner: 'alice' };
    // Her own leaf goes; her root stays because Bob's Run hangs off it, and the step says so instead of returning 0.
    expect(await runs.purgePerson(scope, 10)).toBe(1);
    await expect(runs.purgePerson(scope, 10)).rejects.toThrow(/1 of this person's Runs cannot be deleted \(1 have another person's Run under them\)/);
    expect((await pool.query('SELECT id, parent_run_id FROM aeeis_runs ORDER BY id')).rows).toEqual([{ id: 'run_alice_root', parent_run_id: null }, { id: 'run_bob_child', parent_run_id: 'run_alice_root' }]);
  });
});
