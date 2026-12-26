import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { createPostgresPool, withSystemScope, withTenantScope } from './adapters/postgres-pool.js';
import type { Room } from './contracts.js';
import { BrainConflict, type BrainPersistence, type GovernedBrain } from './brain.js';
import { ChangeAuditConflict } from './change-audit.js';
import type { PersonPurge, PersonScope, RoomHandover, RoomHandoverTarget } from './person-purge.js';
import type { RoomMember } from './room-membership.js';
import type { Principal } from './security/principal.js';
import { MemberProblem, REMOVAL_GRACE_MS, isTenantAdmin, type MemberView, type TenantMembers } from './tenant-members.js';

/**
 * Stage 4c of the add-users design: removing a member (移出).
 *
 * 「移出」 first works like a suspension: the person is signed out at their next request, their Runs are cancelled
 * and their Bot computers released, and the groups they own (a room with at least one other person in it) are
 * archived. The member is 移出中 for 30 days, while an administrator can take it back (they become suspended), or
 * choose 「立即删除」. When the grace period ends a background job deletes everything in the person's scope, store by
 * store, a batch at a time. The job row is durable: it records the step it is on and how many rows each step
 * deleted, so a stopped job carries on where it was. Each step is logged; the finished row is the audit record (who
 * removed whom, and when; counts only, never content).
 *
 * The first step hands the archived groups to the administrator who removed the person: the room, its messages and
 * board, and the person's goals in it move to the administrator's scope, so the group's other members keep reading
 * its history. The person's own chats with Bots in those groups, and their own cards on the group board, are in the
 * person's scope and are deleted with everything else.
 */
const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
const jobSchema = z.object({
  tenantId: identity,
  principalId: identity,
  /** The administrator who chose 「移出」. */
  removedBy: identity,
  /** Who the groups were handed to: `removedBy` if they were still an active administrator when deleting started,
   * else another active administrator of the tenant. Set when deleting starts. */
  holder: identity.optional(),
  requestedAt: z.string(),
  /** When deleting may start: 30 days after 「移出」, or at once after 「立即删除」. */
  purgeAfter: z.string(),
  /** `stalled`: deleting failed `MAX_REMOVAL_FAILURES` times in a row at the same step. It is not retried on its own;
   * an administrator sees the error on the 成员 page and chooses 「重试删除」. */
  status: z.enum(['waiting', 'running', 'stalled', 'done', 'cancelled']),
  /** The groups archived at 「移出」. `reopen`: it was active, so taking the removal back opens it again. */
  groups: z.array(z.object({ roomId: z.string().min(1).max(200), reopen: z.boolean() }).strict()).max(1000),
  /** Taken when deleting starts: the person's Bots (their room memberships go too) and their other rooms. */
  botIds: z.array(identity).max(1000).optional(),
  ownRoomIds: z.array(z.string().min(1).max(200)).max(10_000).optional(),
  /** Index into the step list of the step in progress. */
  step: z.number().int().min(0),
  /** Rows deleted (or moved, for the handover) per step. Numbers only. */
  counts: z.record(z.string(), z.number().int().nonnegative()),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  /** A running job is held by one process until this time; another may take it over after. */
  leaseUntil: z.string().optional(),
  /** The last failure's message, without content: the step name and the error class. */
  lastError: z.string().max(500).optional(),
  /** Failures in a row since the last batch that went through. */
  failures: z.number().int().nonnegative().optional(),
  updatedAt: z.string(),
}).strict();
export type RemovalJob = z.infer<typeof jobSchema>;
/** After this many failures in a row the job stops retrying (every lease, about 5 minutes) and waits for an administrator. */
export const MAX_REMOVAL_FAILURES = 5;

export interface MemberRemovalStore {
  init?(): Promise<void>;
  close?(): Promise<void>;
  get(tenantId: string, principalId: string): Promise<RemovalJob | undefined>;
  list(tenantId: string): Promise<RemovalJob[]>;
  /** Writes the job when the stored one still has `expectedUpdatedAt` (undefined: when there is none). */
  put(job: RemovalJob, expectedUpdatedAt: string | undefined): Promise<boolean>;
  /** Across tenants: waiting jobs whose grace period is over, and running jobs whose holder stopped. */
  due(now: string, limit: number): Promise<RemovalJob[]>;
}

const isDue = (job: RemovalJob, now: string) => (job.status === 'waiting' && job.purgeAfter <= now) || (job.status === 'running' && (!job.leaseUntil || job.leaseUntil <= now));
const sameJob = (job: RemovalJob, tenantId: string, principalId: string) => job.tenantId === tenantId && job.principalId === principalId;

export class InMemoryMemberRemovalStore implements MemberRemovalStore {
  protected jobs: RemovalJob[] = [];
  async get(tenantId: string, principalId: string): Promise<RemovalJob | undefined> { const job = this.jobs.find(item => sameJob(item, tenantId, principalId)); return job ? structuredClone(job) : undefined; }
  async list(tenantId: string): Promise<RemovalJob[]> { return structuredClone(this.jobs.filter(job => job.tenantId === tenantId)); }
  async put(job: RemovalJob, expectedUpdatedAt: string | undefined): Promise<boolean> {
    const next = jobSchema.parse(job);
    const current = this.jobs.find(item => sameJob(item, next.tenantId, next.principalId));
    if (current?.updatedAt !== expectedUpdatedAt) return false;
    await this.persist([...this.jobs.filter(item => !sameJob(item, next.tenantId, next.principalId)), next]);
    return true;
  }
  async due(now: string, limit: number): Promise<RemovalJob[]> { return structuredClone(this.jobs.filter(job => isDue(job, now)).slice(0, limit)); }
  protected async persist(jobs: RemovalJob[]): Promise<void> { this.jobs = jobs; }
}

/** One process owns the file (no DATABASE_URL). */
export class JsonMemberRemovalStore extends InMemoryMemberRemovalStore {
  private loaded: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) { super(); }
  async init(): Promise<void> {
    this.loaded ??= (async () => {
      try { this.jobs = z.array(jobSchema).parse((JSON.parse(await readFile(this.path, 'utf8')) as { jobs?: unknown }).jobs ?? []); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { this.loaded = undefined; throw error; } }
    })();
    await this.loaded;
  }
  override async get(tenantId: string, principalId: string) { await this.init(); return super.get(tenantId, principalId); }
  override async list(tenantId: string) { await this.init(); return super.list(tenantId); }
  override async due(now: string, limit: number) { await this.init(); return super.due(now, limit); }
  override put(job: RemovalJob, expectedUpdatedAt: string | undefined): Promise<boolean> {
    const next = this.queue.then(async () => { await this.init(); return super.put(job, expectedUpdatedAt); });
    this.queue = next.catch(() => undefined);
    return next;
  }
  async close(): Promise<void> { await this.queue; }
  protected override async persist(jobs: RemovalJob[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify({ jobs })}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path);
      this.jobs = jobs;
    } finally { await unlink(temp).catch(() => undefined); }
  }
}

/** `aeeis_member_removals`: ids, times and counts only, so not sealed. Tenant row-level security applies. */
export class PostgresMemberRemovalStore implements MemberRemovalStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'member-removals', async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS aeeis_member_removals (tenant_id text NOT NULL, principal_id text NOT NULL, status text NOT NULL,
        purge_after timestamptz NOT NULL, lease_until timestamptz, state jsonb NOT NULL, updated_at text NOT NULL, PRIMARY KEY (tenant_id, principal_id))`);
      await client.query('CREATE INDEX IF NOT EXISTS aeeis_member_removals_due_idx ON aeeis_member_removals(status, purge_after)');
    });
  }
  async get(tenantId: string, principalId: string): Promise<RemovalJob | undefined> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_member_removals WHERE tenant_id=$1 AND principal_id=$2', [tenantId, principalId]);
    return result.rows[0] ? jobSchema.parse(result.rows[0].state) : undefined;
  }
  async list(tenantId: string): Promise<RemovalJob[]> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_member_removals WHERE tenant_id=$1 ORDER BY principal_id', [tenantId]);
    return result.rows.map(row => jobSchema.parse(row.state));
  }
  async put(job: RemovalJob, expectedUpdatedAt: string | undefined): Promise<boolean> {
    const next = jobSchema.parse(job);
    const values = [next.tenantId, next.principalId, next.status, next.purgeAfter, next.leaseUntil ?? null, next, next.updatedAt];
    const result = expectedUpdatedAt === undefined
      ? await this.pool.query('INSERT INTO aeeis_member_removals(tenant_id, principal_id, status, purge_after, lease_until, state, updated_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', values)
      : await this.pool.query('UPDATE aeeis_member_removals SET status=$3, purge_after=$4, lease_until=$5, state=$6, updated_at=$7 WHERE tenant_id=$1 AND principal_id=$2 AND updated_at=$8', [...values, expectedUpdatedAt]);
    return (result.rowCount ?? 0) > 0;
  }
  async due(now: string, limit: number): Promise<RemovalJob[]> {
    const result = await withSystemScope(() => this.pool.query<{ state: unknown }>(`SELECT state FROM aeeis_member_removals
      WHERE (status='waiting' AND purge_after <= $1) OR (status='running' AND (lease_until IS NULL OR lease_until <= $1)) ORDER BY purge_after LIMIT $2`, [now, limit]));
    return result.rows.map(row => jobSchema.parse(row.state));
  }
  async close(): Promise<void> { await this.pool.end(); }
}

/** Every store the deletion goes through. A store that is not configured holds nothing to delete. */
export interface RemovalTargets {
  /** Groups: the domain store (rooms, goals, plans, receipts, Goal memory, manifests, projection intents). */
  domain?: Partial<PersonPurge & RoomHandoverTarget>;
  sessionEvents?: Partial<PersonPurge & RoomHandoverTarget>;
  channelNoise?: Partial<PersonPurge & RoomHandoverTarget>;
  chatSummaries?: Partial<PersonPurge & RoomHandoverTarget>;
  taskBoard?: Partial<PersonPurge & RoomHandoverTarget>;
  roomMemberships?: { purgeMembers?(tenantId: string, principalIds: readonly string[], limit: number): Promise<number>; purgeRooms?(tenantId: string, roomIds: readonly string[], limit: number): Promise<number> };
  runs?: { purgePerson?(scope: PersonScope, limit: number, forget?: (runIds: string[]) => Promise<void>): Promise<number> };
  conversations?: Partial<PersonPurge>;
  conversationThreads?: Partial<PersonPurge>;
  botDialogues?: Partial<PersonPurge>;
  ownedBots?: Partial<PersonPurge> & { botIds?(scope: PersonScope): Promise<string[]> };
  openBotUsage?: Partial<PersonPurge>;
  routines?: Partial<PersonPurge>;
  routineMail?: Partial<PersonPurge>;
  draftChanges?: Partial<PersonPurge>;
  reminders?: Partial<PersonPurge>;
  deviceSessions?: Partial<PersonPurge>;
  push?: Partial<PersonPurge>;
  uiEvents?: Partial<PersonPurge>;
  actionPolicies?: Partial<PersonPurge>;
  workGrants?: Partial<PersonPurge>;
  taskDispatches?: Partial<PersonPurge>;
  collaboration?: Partial<PersonPurge>;
  collaborationTriggers?: Partial<PersonPurge>;
  projection?: Partial<PersonPurge>;
  rsiClaims?: Partial<PersonPurge>;
  /** Improvement proposals: their text and reasons can quote the person's Runs. */
  evolutionCandidates?: Partial<PersonPurge>;
  /** The changes the person activated, with their text. */
  evolutionActivation?: Partial<PersonPurge>;
  globalBudget?: Partial<PersonPurge>;
  personUsage?: Partial<PersonPurge>;
  personalMemories?: Partial<PersonPurge>;
  /** Stage 5b: the queue of Runs and chats a Bot may still propose memories for. */
  memoryProposals?: Partial<PersonPurge>;
  /** Stage 5c: when memories were used (ids and times). */
  memoryUsage?: Partial<PersonPurge>;
  /** Credential vault: the person's own credentials, their saved logins, grants and uses; and those of the rooms deleted with them. */
  credentials?: Partial<PersonPurge> & { purgeRooms?(tenantId: string, roomIds: readonly string[], limit: number): Promise<number> };
  /** Brain is one row for the whole installation: claims leave through the state's own compare-and-swap save. */
  brain?: { forget(scope: PersonScope): Promise<number> };
  brainEmbeddings?: Partial<PersonPurge>;
  /** Files a Run left on this host (exported artifacts, screenshots, saved sites). */
  runFiles?: (runIds: string[]) => Promise<void>;
}

/**
 * The Brain step: one state row for the whole installation, saved with compare-and-swap.
 *
 * First the shared instance (the one HTTP requests use) drops the person's claims and saves. A request that changed
 * the shared Brain but has not saved yet loses nothing: its change goes out with this save, and its own save then
 * succeeds too. If another process wrote first (a conflict), the shared instance is never reloaded under anyone:
 * a private copy is loaded, cleaned and saved, retrying a few times, and the shared instance keeps its old revision,
 * so its next save conflicts visibly, as any stale copy does. Returns what was dropped; throws after the last try.
 */
export async function forgetInBrain(brain: GovernedBrain, store: BrainPersistence, scope: PersonScope, attempts = 5): Promise<number> {
  const removed = brain.forgetPerson(scope);
  try { await store.save(brain); return removed; }
  catch (error) { if (!conflict(error)) throw error; }
  for (let attempt = 1; ; attempt += 1) {
    const copy = await store.load();
    const dropped = copy.forgetPerson(scope);
    if (!dropped) return removed;
    try { await store.save(copy); return Math.max(removed, dropped); }
    catch (error) { if (!conflict(error) || attempt >= attempts) throw error; }
  }
}
const conflict = (error: unknown) => error instanceof BrainConflict || error instanceof ChangeAuditConflict;

/** One step of the deletion, with what it deletes and by which columns: the PR's table list comes from here. */
export interface RemovalStep {
  key: string;
  tables: string;
  by: string;
  run(job: RemovalJob, limit: number): Promise<number>;
}

const scopeOf = (job: RemovalJob): PersonScope => ({ tenantId: job.tenantId, owner: job.principalId });
function purge(key: string, tables: string, by: string, target: Partial<PersonPurge> | undefined): RemovalStep {
  return { key, tables, by, run: async (job, limit) => {
    if (!target) return 0;
    if (!target.purgePerson) throw new Error(`${key}: this store cannot delete a person`);
    return target.purgePerson(scopeOf(job), limit);
  } };
}

/** The deletion, in order. Handover first; children before parents; the member record last (in the service). */
export function removalSteps(targets: RemovalTargets): RemovalStep[] {
  const handoverTargets: Array<[string, Partial<RoomHandoverTarget> | undefined]> = [
    ['domain', targets.domain], ['sessionEvents', targets.sessionEvents], ['channelNoise', targets.channelNoise],
    ['chatSummaries', targets.chatSummaries], ['taskBoard', targets.taskBoard],
  ];
  return [
    { key: 'handover', tables: 'aeeis_rooms, aeeis_channel_metadata, aeeis_goals, aeeis_memories, aeeis_session_events, aeeis_channel_noise_settings, aeeis_chat_summaries, aeeis_task_board_controls (moved to the administrator)',
      by: 'tenant_id + owner = the removed person + room_id = the group (goals: state tenantId/owner/roomId)',
      run: async (job, limit) => {
        for (const group of job.groups) for (const [name, target] of handoverTargets) {
          if (!target) continue;
          if (!target.handOverRoom) throw new Error(`handover: ${name} cannot hand a group over`);
          const moved = await target.handOverRoom({ roomId: group.roomId, tenantId: job.tenantId, from: job.principalId, to: job.holder ?? job.removedBy }, limit);
          if (moved) return moved;
        }
        return 0;
      } },
    { key: 'runs', tables: 'aeeis_thread_followups, aeeis_run_shares, aeeis_run_events, aeeis_runs, aeeis_thread_shares, aeeis_threads; Run files on this host (uploads and outputs)',
      by: 'runs: scan_tenant_id + scan_owner; run events and threads: tenant_id + owner; shares and follow-ups: through a Run or thread that is',
      run: async (job, limit) => {
        if (!targets.runs) return 0;
        if (!targets.runs.purgePerson) throw new Error('runs: this store cannot delete a person');
        return targets.runs.purgePerson(scopeOf(job), limit, targets.runFiles);
      } },
    purge('conversations', 'aeeis_conversations', 'tenant_id + owner', targets.conversations),
    purge('conversationThreads', 'aeeis_conversation_threads', 'tenant_id + owner', targets.conversationThreads),
    purge('chatSummaries', 'aeeis_chat_summaries, aeeis_chat_reads', 'summaries: tenant_id + owner; read markers: tenant_id + principal_id', targets.chatSummaries),
    purge('botDialogues', 'aeeis_bot_dialogue_operations, aeeis_bot_dialogue_room_aliases, aeeis_bot_dialogues', 'tenant_id + owner (the Bots\' owner)', targets.botDialogues),
    purge('taskBoard', 'aeeis_room_tasks, aeeis_task_board_controls', 'tenant_id + owner (cards: the card\'s owner; controls: the rooms they still own)', targets.taskBoard),
    { key: 'roomMemberships', tables: 'aeeis_room_memberships', by: 'tenant_id + principal_id in (the person, their Bots); then tenant_id + room_id in their own rooms being deleted',
      run: async (job, limit) => {
        const target = targets.roomMemberships;
        if (!target) return 0;
        if (!target.purgeMembers || !target.purgeRooms) throw new Error('roomMemberships: this store cannot delete a person');
        return await target.purgeMembers(job.tenantId, [job.principalId, ...(job.botIds ?? [])], limit) || target.purgeRooms(job.tenantId, job.ownRoomIds ?? [], limit);
      } },
    purge('sessionEvents', 'aeeis_session_events', 'tenant_id + owner (the room owner: their own rooms; lines in other people\'s groups stay)', targets.sessionEvents),
    purge('channelNoise', 'aeeis_channel_noise_settings', 'tenant_id + owner', targets.channelNoise),
    purge('domain', 'aeeis_receipts, aeeis_plans, aeeis_memories, aeeis_context_manifests, aeeis_goals, aeeis_projection_intents, aeeis_channel_metadata, aeeis_rooms',
      'tenant_id + owner (goals and projection intents: state tenantId + owner; plans and receipts through a goal that is); goals in other people\'s groups stay', targets.domain),
    purge('ownedBots', 'aeeis_owned_bots', 'tenant_id + owner', targets.ownedBots),
    purge('openBotUsage', 'aeeis_open_bot_usage', 'tenant_id + bot_owner (rows with the person as requester stay)', targets.openBotUsage),
    purge('routines', 'aeeis_routine_deliveries, aeeis_routine_feedback, aeeis_routines', 'tenant_id + owner', targets.routines),
    purge('routineMail', 'aeeis_routine_mail_sent, aeeis_routine_mail', 'tenant_id + owner', targets.routineMail),
    purge('draftChanges', 'aeeis_draft_changes', 'tenant_id + owner', targets.draftChanges),
    purge('reminders', 'aeeis_reminders', 'tenant_id + owner', targets.reminders),
    purge('deviceSessions', 'aeeis_device_sessions', 'tenant_id + owner', targets.deviceSessions),
    purge('push', 'aeeis_push_subscriptions, aeeis_push_seen', 'tenant_id + owner', targets.push),
    purge('uiEvents', 'aeeis_ui_event_counts', 'tenant_id + owner', targets.uiEvents),
    purge('actionPolicies', 'aeeis_action_policies', 'tenant_id + owner', targets.actionPolicies),
    purge('workGrants', 'aeeis_work_grants', 'tenant_id + owner', targets.workGrants),
    purge('taskDispatches', 'aeeis_task_dispatches', 'tenant_id + owner', targets.taskDispatches),
    purge('collaboration', 'aeeis_competitions, aeeis_debates', 'tenant_id + owner', targets.collaboration),
    purge('collaborationTriggers', 'aeeis_collaboration_trigger_decisions, aeeis_collaboration_trigger_policies', 'tenant_id + owner', targets.collaborationTriggers),
    purge('projection', 'aeeis_projection_events', 'tenant_id + owner', targets.projection),
    // One step for all three: a new step would shift the numbers a job already under way is counting by.
    { key: 'rsiClaims', tables: 'aeeis_rsi_proposal_claims, aeeis_evolution_activation (one row, edited, not deleted), aeeis_evolution_candidates',
      by: 'claims: tenant_id + owner; activated changes and candidates: state tenantId + owner',
      run: async (job, limit) => {
        for (const target of [targets.rsiClaims, targets.evolutionActivation, targets.evolutionCandidates]) {
          if (!target) continue;
          if (!target.purgePerson) throw new Error('rsiClaims: this store cannot delete a person');
          const dropped = await target.purgePerson(scopeOf(job), limit);
          if (dropped) return dropped;
        }
        return 0;
      } },
    purge('globalBudget', 'aeeis_global_budget_accounts', 'tenant_id + owner (shared accounts stay)', targets.globalBudget),
    purge('personUsage', 'aeeis_person_usage', 'tenant_id + principal_id', targets.personUsage),
    purge('personalMemories', 'aeeis_personal_memories', 'tenant_id + owner (their Bots\' memories carry the same owner)', targets.personalMemories),
    purge('memoryProposals', 'aeeis_memory_proposals', 'tenant_id + owner', targets.memoryProposals),
    purge('memoryUsage', 'aeeis_memory_usage', 'tenant_id + owner', targets.memoryUsage),
    // One step for both: a new step would shift the numbers a job already under way is counting by.
    { key: 'credentials', tables: 'aeeis_credentials, aeeis_credential_sessions, aeeis_credential_grants, aeeis_credential_uses',
      by: "tenant_id + owner_id where owner_kind = 'user'; each credential's saved logins, grants and uses by credential_id; then uses by owner_id (credentials deleted earlier); then the same for owner_kind = 'channel' and their own rooms being deleted",
      run: async (job, limit) => {
        const target = targets.credentials;
        if (!target) return 0;
        if (!target.purgePerson || !target.purgeRooms) throw new Error('credentials: this store cannot delete a person');
        return await target.purgePerson(scopeOf(job), limit) || target.purgeRooms(job.tenantId, job.ownRoomIds ?? [], limit);
      } },
    { key: 'brain', tables: 'aeeis_brain_state (row id=1, edited, not deleted)', by: 'claims: tenantId + owner; grants: tenantId + owner or subject; access log: tenantId + owner or actor',
      run: async job => targets.brain ? targets.brain.forget(scopeOf(job)) : 0 },
    purge('brainEmbeddings', 'aeeis_brain_embeddings', 'tenant_id + owner', targets.brainEmbeddings),
  ];
}

export interface RemovalPreview {
  member: MemberView;
  /** The groups that will be archived and handed over. */
  groups: Array<{ id: string; title: string; members: number }>;
  holder: { principalId: string; name: string };
  graceDays: number;
  backupDays?: number;
}
export interface RemovalView {
  status: RemovalJob['status']; requestedAt: string; purgeAfter: string; groups: number; step?: string;
  /** While deleting: the last failure (step and error class, no content) and how many in a row. */
  error?: string; failures?: number;
  /** Waiting, and its time has come by the server's clock (立即删除, or the 30 days are over): deleting starts at the next pump. */
  due?: boolean;
  /** How many of the person's saved logins are frozen (credential vault §7). A count only. */
  frozenCredentials?: number;
}

export interface MemberRemovalOptions {
  members: TenantMembers;
  store: MemberRemovalStore;
  targets: RemovalTargets;
  /** The person's rooms, and a room's members: to find the groups to hand over. */
  rooms?: { owned(scope: PersonScope): Promise<Room[]>; members(roomId: string, tenantId: string): Promise<RoomMember[]>; setStatus(roomId: string, status: 'active' | 'archived', scope: PersonScope): Promise<void> };
  /** What suspending does at once: cancel Runs, release Bot computers. Set by the HTTP layer. */
  suspend?: (scope: PersonScope) => Promise<unknown>;
  /** Credential vault §7: the person's saved logins are frozen at 「移出」 and thawed at 「撤回移出」. */
  credentials?: { freezePerson(scope: PersonScope, actor: string): Promise<number>; unfreezePerson(scope: PersonScope, actor: string): Promise<number>; frozenCount(scope: PersonScope): Promise<number> };
  batchSize?: number;
  graceMs?: number;
  leaseMs?: number;
  backupDays?: number;
  log?: (line: Record<string, unknown>) => void;
  now?: () => Date;
}

/** A group is a room someone else is in too; a room with only the person and their Bots is theirs and is deleted. */
function isGroup(room: Room, members: readonly RoomMember[], owner: string): boolean {
  return room.chat !== 'direct' && members.some(member => member.status === 'active' && member.principalId !== owner && member.principalId !== 'aeeis' && !member.principalId.startsWith('bot_'));
}

export class MemberRemovals {
  readonly steps: RemovalStep[];
  suspend: ((scope: PersonScope) => Promise<unknown>) | undefined;
  private readonly batchSize: number;
  private readonly graceMs: number;
  private readonly leaseMs: number;
  private readonly log: (line: Record<string, unknown>) => void;
  private readonly now: () => Date;
  private pumping: Promise<number> | undefined;
  constructor(private readonly options: MemberRemovalOptions) {
    this.steps = removalSteps(options.targets);
    this.suspend = options.suspend;
    this.batchSize = options.batchSize ?? 200;
    this.graceMs = options.graceMs ?? REMOVAL_GRACE_MS;
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.log = options.log ?? (line => console.log(JSON.stringify(line)));
    this.now = options.now ?? (() => new Date());
  }

  private async groupsOf(scope: PersonScope): Promise<Array<{ room: Room; members: number }>> {
    if (!this.options.rooms) return [];
    const groups: Array<{ room: Room; members: number }> = [];
    for (const room of await this.options.rooms.owned(scope)) {
      if ((room.tenantId ?? 'local') !== scope.tenantId || (room.owner ?? 'owner') !== scope.owner) continue;
      const members = await this.options.rooms.members(room.id, scope.tenantId);
      if (isGroup(room, members, scope.owner)) groups.push({ room, members: members.filter(member => member.status === 'active' && !member.principalId.startsWith('bot_') && member.principalId !== 'aeeis').length + 1 });
    }
    return groups;
  }

  /** What 「移出」 will do, for the page to show before the administrator confirms. */
  async preview(viewer: Principal, principalId: string): Promise<RemovalPreview> {
    const member = await this.options.members.checkRemovable(viewer, principalId);
    const job = await this.options.store.get(viewer.tenantId, principalId);
    let groups: Array<{ room: Room; members: number }>;
    if (member.status === 'removing' && job?.status === 'waiting') {
      const rooms = await this.options.rooms?.owned({ tenantId: viewer.tenantId, owner: principalId }) ?? [];
      groups = job.groups.flatMap(group => { const room = rooms.find(item => item.id === group.roomId); return room ? [{ room, members: 0 }] : []; });
    } else groups = await this.groupsOf({ tenantId: viewer.tenantId, owner: principalId });
    const holder = await this.options.members.find(viewer, job?.removedBy ?? viewer.id);
    return {
      member, groups: groups.map(group => ({ id: group.room.id, title: group.room.title, members: group.members })),
      holder: { principalId: job?.removedBy ?? viewer.id, name: holder?.name ?? viewer.id }, graceDays: Math.round(this.graceMs / 86_400_000),
      ...(this.options.backupDays ? { backupDays: this.options.backupDays } : {}),
    };
  }

  /** The removal of each person in the viewer's tenant who has one: status and times only. Administrators only. */
  async views(viewer: Principal): Promise<Record<string, RemovalView>> {
    if (!isTenantAdmin(viewer)) return {};
    const views: Record<string, RemovalView> = {};
    const now = this.now().toISOString();
    for (const job of await this.options.store.list(viewer.tenantId)) {
      if (job.status === 'cancelled' || job.tenantId !== viewer.tenantId) continue;
      const deleting = job.status === 'running' || job.status === 'stalled';
      views[job.principalId] = {
        status: job.status, requestedAt: job.requestedAt, purgeAfter: job.purgeAfter, groups: job.groups.length,
        ...(deleting ? { step: this.steps[job.step]?.key ?? 'finish' } : {}),
        ...(deleting && job.lastError ? { error: job.lastError, failures: job.failures ?? 1 } : {}),
        ...(job.status === 'waiting' && job.purgeAfter <= now ? { due: true } : {}),
      };
      const frozen = job.status === 'waiting' ? await this.options.credentials?.frozenCount({ tenantId: job.tenantId, owner: job.principalId }).catch(() => undefined) : undefined;
      if (frozen) views[job.principalId]!.frozenCredentials = frozen;
    }
    return views;
  }

  /**
   * 「移出」: signs the person out (as a suspension does), archives the groups they own and records the job. With
   * `immediately` deleting starts now instead of in 30 days. Choosing 「立即删除」 for someone already 移出中 brings
   * their job forward.
   *
   * The job is written first, with the groups it plans to archive and whether each was open, and only then are the
   * person and the groups changed. Every later step can run again, so 「移出」 again (or 「撤回移出」) finishes a
   * removal that stopped half way, and the job always knows which groups to reopen.
   */
  async remove(viewer: Principal, principalId: string, options: { immediately?: boolean } = {}): Promise<{ member: MemberView; job: RemovalJob }> {
    const at = this.now(), now = at.toISOString();
    const existing = await this.options.store.get(viewer.tenantId, principalId);
    if (existing && (existing.status === 'running' || existing.status === 'stalled' || existing.status === 'done')) throw new MemberProblem(409, existing.status === 'done' ? '这个人已经移出了。' : '正在删除这个人的数据，不能再改。');
    await this.options.members.checkRemovable(viewer, principalId);
    const scope = { tenantId: viewer.tenantId, owner: principalId };
    let job: RemovalJob;
    if (existing?.status === 'waiting') {
      job = existing;
      if (options.immediately && job.purgeAfter > now) {
        const sooner = { ...job, purgeAfter: now, updatedAt: uniqueAfter(job.updatedAt, at) };
        if (!await this.options.store.put(sooner, job.updatedAt)) throw new MemberProblem(409, '这个人的移出刚刚变了，请刷新后再试。');
        job = sooner;
        this.log({ protocol: 'aeeis-member-removal/1', event: 'purge-now', tenantId: job.tenantId, principalId, by: viewer.id, at: now });
      }
    } else {
      // A cancelled job knows which groups were open before; a group archived by a removal that stopped half way
      // keeps that answer instead of reading as archived on purpose.
      const known = new Map((existing?.groups ?? []).map(group => [group.roomId, group.reopen]));
      const groups = (await this.groupsOf(scope)).map(({ room }) => ({ roomId: room.id, reopen: known.get(room.id) ?? room.status === 'active' }));
      job = {
        tenantId: viewer.tenantId, principalId, removedBy: viewer.id, requestedAt: now,
        purgeAfter: options.immediately ? now : new Date(at.getTime() + this.graceMs).toISOString(),
        status: 'waiting', groups, step: 0, counts: {}, updatedAt: existing ? uniqueAfter(existing.updatedAt, at) : now,
      };
      if (!await this.options.store.put(job, existing?.updatedAt)) throw new MemberProblem(409, '这个人的移出刚刚变了，请刷新后再试。');
      this.log({ protocol: 'aeeis-member-removal/1', event: 'requested', tenantId: job.tenantId, principalId, by: viewer.id, purgeAfter: job.purgeAfter, groups: groups.length, at: now });
    }
    const member = await this.apply(viewer, job, now);
    return { member, job };
  }

  /** The person 移出中, signed out, and the job's groups archived. Each part may already be done. */
  private async apply(viewer: Principal, job: RemovalJob, now: string): Promise<MemberView> {
    const scope = scopeOf(job);
    const member = await this.options.members.beginRemoval(viewer, job.principalId, now);
    await this.suspend?.(scope);
    await this.options.credentials?.freezePerson(scope, viewer.id);
    const status = await this.roomStatuses(scope);
    for (const group of job.groups) if (status.get(group.roomId) === 'active') await this.options.rooms!.setStatus(group.roomId, 'archived', scope);
    return member;
  }

  private async roomStatuses(scope: PersonScope): Promise<Map<string, Room['status']>> {
    return new Map((await this.options.rooms?.owned(scope) ?? []).map(room => [room.id, room.status]));
  }

  /**
   * 「撤回移出」 while the grace period lasts: the person is suspended again and their groups reopen. The person and
   * the groups change first and the job is cancelled last; a job left waiting for someone no longer 移出中 is
   * cancelled by the pump without deleting anything. A person left 移出中 with no live job (an earlier removal or
   * undo that stopped half way) is repaired here too.
   */
  async undo(viewer: Principal, principalId: string): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能撤回移出');
    const now = this.now().toISOString();
    const job = await this.options.store.get(viewer.tenantId, principalId);
    if (job?.status === 'running' || job?.status === 'stalled' || job?.status === 'done') throw new MemberProblem(409, '已经开始删除，不能撤回了。');
    const person = await this.options.members.status(viewer.tenantId, principalId);
    if (job?.status !== 'waiting' && person?.status !== 'removing') throw new MemberProblem(409, '这个人不在移出中');
    const member = person?.status === 'removing'
      ? await this.options.members.undoRemoval(viewer, principalId, now)
      : (await this.options.members.find(viewer, principalId))!;
    const scope = { tenantId: viewer.tenantId, owner: principalId };
    await this.options.credentials?.unfreezePerson(scope, viewer.id);
    const status = await this.roomStatuses(scope);
    for (const group of job?.groups ?? []) {
      if (group.reopen && status.get(group.roomId) === 'archived') await this.options.rooms?.setStatus(group.roomId, 'active', scope);
    }
    if (job?.status === 'waiting' && !await this.options.store.put({ ...job, status: 'cancelled', updatedAt: uniqueAfter(job.updatedAt, this.now()) }, job.updatedAt)) {
      throw new MemberProblem(409, '这个人的移出刚刚变了，请刷新后再试。');
    }
    this.log({ protocol: 'aeeis-member-removal/1', event: 'undone', tenantId: viewer.tenantId, principalId, by: viewer.id, at: now });
    return member;
  }

  /**
   * 「重试删除」 for a deletion that stopped after failing again and again: it carries on from the step it stopped at,
   * with the failure count reset. Administrators only; the pump picks it up at once.
   */
  async retry(viewer: Principal, principalId: string): Promise<RemovalView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能重试删除');
    const job = await this.options.store.get(viewer.tenantId, principalId);
    if (!job || job.status !== 'stalled') throw new MemberProblem(409, '这个人的删除没有停下，不用重试。');
    const { leaseUntil: _lease, ...rest } = job;
    const next: RemovalJob = { ...rest, status: 'running', failures: 0, updatedAt: uniqueAfter(job.updatedAt, this.now()) };
    if (!await this.options.store.put(next, job.updatedAt)) throw new MemberProblem(409, '这个人的移出刚刚变了，请刷新后再试。');
    this.log({ protocol: 'aeeis-member-removal/1', event: 'retry', tenantId: job.tenantId, principalId, by: viewer.id, step: this.steps[job.step]?.key ?? 'finish' });
    return (await this.views(viewer))[principalId]!;
  }

  /** Who holds the groups: the administrator who removed the person if still an active administrator, else another. */
  private async holderFor(job: RemovalJob): Promise<string> {
    const admins = (await this.options.members.activeAdminIds(job.tenantId)).filter(id => id !== job.principalId);
    if (admins.includes(job.removedBy)) return job.removedBy;
    if (!admins.length) throw new Error('No active administrator left in this tenant to hold the groups');
    return admins[0]!;
  }

  /** Runs the due jobs, one at a time. Concurrent calls in this process share one run. */
  pump(): Promise<number> {
    if (this.pumping) return this.pumping;
    const run = (async () => {
      let finished = 0;
      for (const job of await this.options.store.due(this.now().toISOString(), 10)) if (await this.runJob(job)) finished += 1;
      return finished;
    })().finally(() => { this.pumping = undefined; });
    this.pumping = run;
    return run;
  }

  /** Takes the job, then deletes step by step, saving progress after every batch. True when it finished. */
  async runJob(found: RemovalJob): Promise<boolean> {
    let job = found;
    const claim = async (change: Partial<RemovalJob>): Promise<boolean> => {
      const now = this.now();
      const next: RemovalJob = { ...job, ...change, leaseUntil: new Date(now.getTime() + this.leaseMs).toISOString(), updatedAt: uniqueAfter(job.updatedAt, now) };
      if (!await this.options.store.put(next, job.updatedAt)) return false;
      job = next; return true;
    };
    return withTenantScope(job.tenantId, async () => {
      const scope = scopeOf(job);
      if (job.status === 'waiting') {
        // Nothing is deleted for someone who is not 移出中: a removal taken back, or one that stopped before the person
        // was changed. The job is cancelled instead.
        if ((await this.options.members.status(job.tenantId, job.principalId))?.status !== 'removing') {
          const cancelled = await this.options.store.put({ ...job, status: 'cancelled', updatedAt: uniqueAfter(job.updatedAt, this.now()) }, job.updatedAt);
          if (cancelled) this.log({ protocol: 'aeeis-member-removal/1', event: 'cancelled-not-removing', tenantId: job.tenantId, principalId: job.principalId });
          return false;
        }
        const holder = await this.holderFor(job);
        // Taken now, before anything is deleted: the person's Bots and the rooms they keep (not the handed groups).
        const handed = new Set(job.groups.map(group => group.roomId));
        const botIds = await this.options.targets.ownedBots?.botIds?.(scope) ?? [];
        const ownRoomIds = (await this.options.rooms?.owned(scope) ?? []).filter(room => (room.owner ?? 'owner') === scope.owner && (room.tenantId ?? 'local') === scope.tenantId && !handed.has(room.id)).map(room => room.id);
        if (!await claim({ status: 'running', startedAt: this.now().toISOString(), holder, botIds, ownRoomIds, step: 0, counts: {} })) return false;
        this.log({ protocol: 'aeeis-member-removal/1', event: 'started', tenantId: job.tenantId, principalId: job.principalId, by: job.removedBy, holder, at: job.startedAt });
      } else if (!await claim({})) return false;
      try {
        // Again at the start of a job, in case the person was signed in elsewhere, or a Run started meanwhile.
        await this.suspend?.(scope);
        while (job.step < this.steps.length) {
          const step = this.steps[job.step]!;
          const deleted = await step.run(job, this.batchSize);
          if (deleted > 0) {
            if (!await claim({ counts: { ...job.counts, [step.key]: (job.counts[step.key] ?? 0) + deleted }, failures: 0 })) return false;
            continue;
          }
          this.log({ protocol: 'aeeis-member-removal/1', event: 'step', tenantId: job.tenantId, principalId: job.principalId, step: step.key, rows: job.counts[step.key] ?? 0 });
          if (!await claim({ step: job.step + 1, failures: 0 })) return false;
        }
        await this.options.members.finishRemoval(job.tenantId, job.principalId, job.removedBy, job.botIds ?? []);
        const finishedAt = this.now().toISOString();
        const { leaseUntil: _lease, lastError: _error, failures: _failures, ...rest } = job;
        if (!await this.options.store.put({ ...rest, status: 'done', finishedAt, updatedAt: uniqueAfter(job.updatedAt, this.now()) }, job.updatedAt)) return false;
        // The audit record: who removed whom, and when. Counts only, never content.
        this.log({ protocol: 'aeeis-member-removal-audit/1', tenantId: job.tenantId, principalId: job.principalId, removedBy: job.removedBy, holder: job.holder ?? job.removedBy, requestedAt: job.requestedAt, startedAt: job.startedAt, finishedAt, groupsHandedOver: job.groups.length, counts: job.counts });
        return true;
      } catch (error) {
        const message = `${this.steps[job.step]?.key ?? 'finish'}: ${errorName(error)}`;
        this.log({ protocol: 'aeeis-member-removal/1', event: 'failed', tenantId: job.tenantId, principalId: job.principalId, step: this.steps[job.step]?.key ?? 'finish', error: errorName(error) });
        // Let the lease run out so the next pump retries from this step; after too many failures in a row, stop and wait
        // for an administrator instead of retrying every few minutes for ever.
        const failures = (job.failures ?? 0) + 1;
        const stalled = failures >= MAX_REMOVAL_FAILURES;
        await this.options.store.put({ ...job, ...(stalled ? { status: 'stalled' as const } : {}), lastError: message.slice(0, 500), failures, updatedAt: uniqueAfter(job.updatedAt, this.now()) }, job.updatedAt).catch(() => undefined);
        if (stalled) this.log({ protocol: 'aeeis-member-removal/1', event: 'stalled', tenantId: job.tenantId, principalId: job.principalId, step: this.steps[job.step]?.key ?? 'finish', failures });
        return false;
      }
    });
  }
}

/** The error's class and message, without anything a store might have put in it beyond the first line. */
function errorName(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message.split('\n')[0]!.slice(0, 300)}` : 'unknown error';
}
/** Updates compare on `updatedAt`, so two writes in the same millisecond still differ. */
function uniqueAfter(previous: string, now: Date): string {
  const at = now.toISOString();
  return at > previous ? at : new Date(Date.parse(previous) + 1).toISOString();
}
