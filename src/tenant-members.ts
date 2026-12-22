import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { createPostgresPool, withSystemScope } from './adapters/postgres-pool.js';
import { openAggregate, pick, sealAggregate } from './content-encryption.js';
import { addressKey, InMemoryMemberIndex, liveInvite, memberStatusSchema, tenantRoleSchema, type AccountRow, type MemberIndex, type MemberStatus, type TenantRole } from './member-index.js';
import type { Ownership, Principal } from './security/principal.js';
import type { PrincipalDirectory, PrincipalDirectoryEntry } from './security/principal-directory.js';
import { DEFAULT_DAILY_TOKEN_LIMIT, dailyTokenLimitSchema, type PersonLimits } from './person-quota.js';

/**
 * The people of a tenant. Stage 3a remembered what AEEIS learns about the people configuration lets in. Stage 4a
 * adds a status, the tenant role `admin`, and invites: an administrator invites an address, and the Google account
 * that proves it owns that address joins the tenant. Who may sign in is now configuration (the Google allow-list
 * and the allowed Workspace domain, which always win) plus the members and invites here.
 */
const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
/** A display name: one line, no control characters. */
export const displayNameSchema = z.string().trim().min(1).max(80).refine(value => !/[\u0000-\u001f\u007f]/.test(value), '名字不能含控制字符');
export const inviteEmailSchema = z.string().trim().toLowerCase().email().max(320);
const inviteIdSchema = z.string().regex(/^inv_[a-f0-9-]{36}$/);
const recordSchema = z.object({
  tenantId: identity,
  principalId: identity,
  email: z.string().max(320).optional(),
  googleName: z.string().max(200).optional(),
  displayName: z.string().max(80).optional(),
  /** How this person was admitted: the configured list, the allowed Workspace domain, or an invite. */
  via: z.enum(['listed', 'domain', 'invite']).optional(),
  /** Missing on records written before stage 4a, which were all people who had signed in: active. */
  status: memberStatusSchema.optional(),
  /** Tenant roles given here, never by configuration. */
  roles: z.array(tenantRoleSchema).max(1).optional(),
  /** The invite this person joined with. */
  inviteId: inviteIdSchema.optional(),
  /** The Google account this person signs in with, to keep the sign-in index in step with this record. */
  sub: z.string().min(1).max(500).optional(),
  /** This person's own daily model token limit (stage 4b). Without it the tenant default applies. */
  dailyTokenLimit: dailyTokenLimitSchema.optional(),
  /** When and by whom this person was last suspended (stage 4b). Kept after a restore, for the record. */
  suspendedAt: z.string().optional(),
  suspendedBy: identity.optional(),
  /** Stage 4c: when and by whom 「移出」 was chosen. Kept on the tombstone, without any name or address. */
  removalRequestedAt: z.string().optional(),
  removedAt: z.string().optional(),
  removedBy: identity.optional(),
  /** The removed person's Bots, so their lines in other people's groups read 「已移出成员的 Bot」. Ids only. */
  removedBotIds: z.array(identity).max(1000).optional(),
  firstSignInAt: z.string().optional(),
  lastSignInAt: z.string().optional(),
  updatedAt: z.string(),
}).strict();
export type TenantMemberRecord = z.infer<typeof recordSchema>;
const inviteSchema = z.object({
  tenantId: identity,
  inviteId: inviteIdSchema,
  email: inviteEmailSchema,
  displayName: z.string().max(80).optional(),
  invitedBy: identity,
  invitedAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(['pending', 'joined', 'revoked']),
  principalId: identity.optional(),
  joinedAt: z.string().optional(),
  revokedAt: z.string().optional(),
  updatedAt: z.string(),
}).strict();
export type TenantInvite = z.infer<typeof inviteSchema>;
/** Settings an administrator sets for the whole tenant (stage 4b). */
const settingsSchema = z.object({
  tenantId: identity,
  /** Each person's daily model token limit when they have none of their own. Default 300,000,000. */
  dailyTokenLimit: dailyTokenLimitSchema.optional(),
  updatedAt: z.string(),
}).strict();
export type TenantSettings = z.infer<typeof settingsSchema>;
export interface SignInFacts { email: string; googleName?: string | undefined; via: 'listed' | 'domain' | 'invite'; sub?: string | undefined }

export interface TenantMemberStore {
  init?(): Promise<void>;
  /** Every record of one tenant, and only that tenant. */
  list(tenantId: string): Promise<TenantMemberRecord[]>;
  get(tenantId: string, principalId: string): Promise<TenantMemberRecord | undefined>;
  /** Read-modify-write of one record; `change` gets undefined for a new one. */
  update(tenantId: string, principalId: string, change: (current: TenantMemberRecord | undefined) => TenantMemberRecord): Promise<TenantMemberRecord>;
  /** Every invite of one tenant, and only that tenant. */
  listInvites(tenantId: string): Promise<TenantInvite[]>;
  getInvite(tenantId: string, inviteId: string): Promise<TenantInvite | undefined>;
  updateInvite(tenantId: string, inviteId: string, change: (current: TenantInvite | undefined) => TenantInvite): Promise<TenantInvite>;
  /** Stage 4c: the invite a removed person joined with holds their address; it goes with them. */
  deleteInvite(tenantId: string, inviteId: string): Promise<boolean>;
  /** The tenant's own settings, or undefined when none were ever set. */
  getSettings(tenantId: string): Promise<TenantSettings | undefined>;
  updateSettings(tenantId: string, change: (current: TenantSettings | undefined) => TenantSettings): Promise<TenantSettings>;
  /** Runs `work` while no other holder of the same tenant's lock runs, across every process sharing this store. */
  lockTenant?<T>(tenantId: string, work: () => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

/** Runs work one at a time per key, in this process. */
class TenantQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(work);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}

const sameRow = (row: TenantMemberRecord, tenantId: string, principalId: string) => row.tenantId === tenantId && row.principalId === principalId;
const sameInvite = (row: TenantInvite, tenantId: string, inviteId: string) => row.tenantId === tenantId && row.inviteId === inviteId;
function checked(next: TenantMemberRecord, tenantId: string, principalId: string): TenantMemberRecord {
  const parsed = recordSchema.parse(next);
  if (!sameRow(parsed, tenantId, principalId)) throw new Error('A tenant member record cannot move to another tenant or person');
  return parsed;
}
function checkedSettings(next: TenantSettings, tenantId: string): TenantSettings {
  const parsed = settingsSchema.parse(next);
  if (parsed.tenantId !== tenantId) throw new Error('Tenant settings cannot move to another tenant');
  return parsed;
}
function checkedInvite(next: TenantInvite, tenantId: string, inviteId: string): TenantInvite {
  const parsed = inviteSchema.parse(next);
  if (!sameInvite(parsed, tenantId, inviteId)) throw new Error('An invite cannot move to another tenant');
  return parsed;
}

export class InMemoryTenantMemberStore implements TenantMemberStore {
  protected rows: TenantMemberRecord[] = [];
  protected invites: TenantInvite[] = [];
  protected settings: TenantSettings[] = [];
  private readonly locks = new TenantQueue();
  async getSettings(tenantId: string): Promise<TenantSettings | undefined> { const row = this.settings.find(item => item.tenantId === tenantId); return row ? structuredClone(row) : undefined; }
  async updateSettings(tenantId: string, change: (current: TenantSettings | undefined) => TenantSettings): Promise<TenantSettings> {
    const next = checkedSettings(change(await this.getSettings(tenantId)), tenantId);
    this.settings = [...this.settings.filter(row => row.tenantId !== tenantId), next];
    return structuredClone(next);
  }
  lockTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> { return this.locks.run(tenantId, work); }
  async list(tenantId: string): Promise<TenantMemberRecord[]> { return structuredClone(this.rows.filter(row => row.tenantId === tenantId)); }
  async get(tenantId: string, principalId: string): Promise<TenantMemberRecord | undefined> { const row = this.rows.find(item => sameRow(item, tenantId, principalId)); return row ? structuredClone(row) : undefined; }
  async update(tenantId: string, principalId: string, change: (current: TenantMemberRecord | undefined) => TenantMemberRecord): Promise<TenantMemberRecord> {
    const next = checked(change(await this.get(tenantId, principalId)), tenantId, principalId);
    this.rows = [...this.rows.filter(row => !sameRow(row, tenantId, principalId)), next];
    return structuredClone(next);
  }
  async listInvites(tenantId: string): Promise<TenantInvite[]> { return structuredClone(this.invites.filter(row => row.tenantId === tenantId)); }
  async getInvite(tenantId: string, inviteId: string): Promise<TenantInvite | undefined> { const row = this.invites.find(item => sameInvite(item, tenantId, inviteId)); return row ? structuredClone(row) : undefined; }
  async updateInvite(tenantId: string, inviteId: string, change: (current: TenantInvite | undefined) => TenantInvite): Promise<TenantInvite> {
    const next = checkedInvite(change(await this.getInvite(tenantId, inviteId)), tenantId, inviteId);
    this.invites = [...this.invites.filter(row => !sameInvite(row, tenantId, inviteId)), next];
    return structuredClone(next);
  }
  async deleteInvite(tenantId: string, inviteId: string): Promise<boolean> {
    const before = this.invites.length;
    this.invites = this.invites.filter(row => !sameInvite(row, tenantId, inviteId));
    return this.invites.length !== before;
  }
}

export class JsonTenantMemberStore implements TenantMemberStore {
  private rows: TenantMemberRecord[] = [];
  private invites: TenantInvite[] = [];
  private settings: TenantSettings[] = [];
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly locks = new TenantQueue();
  constructor(private readonly path: string) {}
  /** One process owns a JSON file, so a lock in this process is enough. */
  lockTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> { return this.locks.run(tenantId, work); }
  private serial<T>(operation: () => Promise<T>): Promise<T> { const next = this.queue.then(operation); this.queue = next.catch(() => {}); return next; }
  async init(): Promise<void> { await this.serial(async () => this.load()); }
  async list(tenantId: string): Promise<TenantMemberRecord[]> { await this.init(); return structuredClone(this.rows.filter(row => row.tenantId === tenantId)); }
  async get(tenantId: string, principalId: string): Promise<TenantMemberRecord | undefined> { await this.init(); const row = this.rows.find(item => sameRow(item, tenantId, principalId)); return row ? structuredClone(row) : undefined; }
  async update(tenantId: string, principalId: string, change: (current: TenantMemberRecord | undefined) => TenantMemberRecord): Promise<TenantMemberRecord> {
    return this.serial(async () => {
      await this.load();
      const current = this.rows.find(item => sameRow(item, tenantId, principalId));
      const next = checked(change(current ? structuredClone(current) : undefined), tenantId, principalId);
      await this.save([...this.rows.filter(row => !sameRow(row, tenantId, principalId)), next], this.invites, this.settings);
      return structuredClone(next);
    });
  }
  async listInvites(tenantId: string): Promise<TenantInvite[]> { await this.init(); return structuredClone(this.invites.filter(row => row.tenantId === tenantId)); }
  async getInvite(tenantId: string, inviteId: string): Promise<TenantInvite | undefined> { await this.init(); const row = this.invites.find(item => sameInvite(item, tenantId, inviteId)); return row ? structuredClone(row) : undefined; }
  async updateInvite(tenantId: string, inviteId: string, change: (current: TenantInvite | undefined) => TenantInvite): Promise<TenantInvite> {
    return this.serial(async () => {
      await this.load();
      const current = this.invites.find(item => sameInvite(item, tenantId, inviteId));
      const next = checkedInvite(change(current ? structuredClone(current) : undefined), tenantId, inviteId);
      await this.save(this.rows, [...this.invites.filter(row => !sameInvite(row, tenantId, inviteId)), next], this.settings);
      return structuredClone(next);
    });
  }
  async deleteInvite(tenantId: string, inviteId: string): Promise<boolean> {
    return this.serial(async () => {
      await this.load();
      const kept = this.invites.filter(row => !sameInvite(row, tenantId, inviteId));
      if (kept.length === this.invites.length) return false;
      await this.save(this.rows, kept, this.settings);
      return true;
    });
  }
  async getSettings(tenantId: string): Promise<TenantSettings | undefined> { await this.init(); const row = this.settings.find(item => item.tenantId === tenantId); return row ? structuredClone(row) : undefined; }
  async updateSettings(tenantId: string, change: (current: TenantSettings | undefined) => TenantSettings): Promise<TenantSettings> {
    return this.serial(async () => {
      await this.load();
      const current = this.settings.find(item => item.tenantId === tenantId);
      const next = checkedSettings(change(current ? structuredClone(current) : undefined), tenantId);
      await this.save(this.rows, this.invites, [...this.settings.filter(row => row.tenantId !== tenantId), next]);
      return structuredClone(next);
    });
  }
  async close(): Promise<void> { await this.queue; }
  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as { members?: unknown; invites?: unknown; settings?: unknown };
      this.rows = z.array(recordSchema).parse(raw.members ?? []);
      this.invites = z.array(inviteSchema).parse(raw.invites ?? []);
      this.settings = z.array(settingsSchema).parse(raw.settings ?? []);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.loaded = true;
  }
  private async save(rows: TenantMemberRecord[], invites: TenantInvite[], settings: TenantSettings[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify({ members: rows, invites, ...(settings.length ? { settings } : {}) })}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path); this.rows = rows; this.invites = invites; this.settings = settings;
    } finally { await unlink(temp).catch(() => undefined); }
  }
}

const AGGREGATE = 'tenant-member';
const INVITE_AGGREGATE = 'tenant-invite';
const sealMember = (record: TenantMemberRecord) => sealAggregate(AGGREGATE, record.tenantId, record.principalId, record, value => pick(value, ['principalId']));
const sealInvite = (invite: TenantInvite) => sealAggregate(INVITE_AGGREGATE, invite.tenantId, invite.inviteId, invite, value => pick(value, ['inviteId']));

/** Addresses and names are personal data: rows are sealed with the tenant's key when content encryption is on. */
export class PostgresTenantMemberStore implements TenantMemberStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'tenant-members', async client => {
      await client.query('CREATE TABLE IF NOT EXISTS aeeis_tenant_members (tenant_id text NOT NULL, principal_id text NOT NULL, state jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (tenant_id, principal_id))');
      await client.query('CREATE TABLE IF NOT EXISTS aeeis_tenant_invites (tenant_id text NOT NULL, invite_id text NOT NULL, state jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (tenant_id, invite_id))');
      // Numbers only (stage 4b): not sealed.
      await client.query('CREATE TABLE IF NOT EXISTS aeeis_tenant_settings (tenant_id text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL)');
    });
  }
  async list(tenantId: string): Promise<TenantMemberRecord[]> {
    const result = await this.pool.query<{ principal_id: string; state: unknown }>('SELECT principal_id, state FROM aeeis_tenant_members WHERE tenant_id=$1 ORDER BY principal_id', [tenantId]);
    return Promise.all(result.rows.map(async row => recordSchema.parse(await openAggregate(AGGREGATE, row.principal_id, row.state))));
  }
  async get(tenantId: string, principalId: string): Promise<TenantMemberRecord | undefined> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_members WHERE tenant_id=$1 AND principal_id=$2', [tenantId, principalId]);
    return result.rows[0] ? recordSchema.parse(await openAggregate(AGGREGATE, principalId, result.rows[0].state)) : undefined;
  }
  async update(tenantId: string, principalId: string, change: (current: TenantMemberRecord | undefined) => TenantMemberRecord): Promise<TenantMemberRecord> {
    return this.transaction(async client => {
      const result = await client.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_members WHERE tenant_id=$1 AND principal_id=$2 FOR UPDATE', [tenantId, principalId]);
      const current = result.rows[0] ? recordSchema.parse(await openAggregate(AGGREGATE, principalId, result.rows[0].state)) : undefined;
      const next = checked(change(current), tenantId, principalId);
      await client.query('INSERT INTO aeeis_tenant_members(tenant_id, principal_id, state, updated_at) VALUES($1,$2,$3,$4) ON CONFLICT (tenant_id, principal_id) DO UPDATE SET state=EXCLUDED.state, updated_at=EXCLUDED.updated_at',
        [tenantId, principalId, await sealMember(next), next.updatedAt]);
      return next;
    });
  }
  async listInvites(tenantId: string): Promise<TenantInvite[]> {
    const result = await this.pool.query<{ invite_id: string; state: unknown }>('SELECT invite_id, state FROM aeeis_tenant_invites WHERE tenant_id=$1 ORDER BY invite_id', [tenantId]);
    return Promise.all(result.rows.map(async row => inviteSchema.parse(await openAggregate(INVITE_AGGREGATE, row.invite_id, row.state))));
  }
  async getInvite(tenantId: string, inviteId: string): Promise<TenantInvite | undefined> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_invites WHERE tenant_id=$1 AND invite_id=$2', [tenantId, inviteId]);
    return result.rows[0] ? inviteSchema.parse(await openAggregate(INVITE_AGGREGATE, inviteId, result.rows[0].state)) : undefined;
  }
  async updateInvite(tenantId: string, inviteId: string, change: (current: TenantInvite | undefined) => TenantInvite): Promise<TenantInvite> {
    return this.transaction(async client => {
      const result = await client.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_invites WHERE tenant_id=$1 AND invite_id=$2 FOR UPDATE', [tenantId, inviteId]);
      const current = result.rows[0] ? inviteSchema.parse(await openAggregate(INVITE_AGGREGATE, inviteId, result.rows[0].state)) : undefined;
      const next = checkedInvite(change(current), tenantId, inviteId);
      await client.query('INSERT INTO aeeis_tenant_invites(tenant_id, invite_id, state, updated_at) VALUES($1,$2,$3,$4) ON CONFLICT (tenant_id, invite_id) DO UPDATE SET state=EXCLUDED.state, updated_at=EXCLUDED.updated_at',
        [tenantId, inviteId, await sealInvite(next), next.updatedAt]);
      return next;
    });
  }
  /** By tenant_id and invite_id: the invite the removed person joined with. */
  async deleteInvite(tenantId: string, inviteId: string): Promise<boolean> {
    return ((await this.pool.query('DELETE FROM aeeis_tenant_invites WHERE tenant_id=$1 AND invite_id=$2', [tenantId, inviteId])).rowCount ?? 0) > 0;
  }
  async getSettings(tenantId: string): Promise<TenantSettings | undefined> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_settings WHERE tenant_id=$1', [tenantId]);
    return result.rows[0] ? settingsSchema.parse(result.rows[0].state) : undefined;
  }
  async updateSettings(tenantId: string, change: (current: TenantSettings | undefined) => TenantSettings): Promise<TenantSettings> {
    return this.transaction(async client => {
      const result = await client.query<{ state: unknown }>('SELECT state FROM aeeis_tenant_settings WHERE tenant_id=$1 FOR UPDATE', [tenantId]);
      const next = checkedSettings(change(result.rows[0] ? settingsSchema.parse(result.rows[0].state) : undefined), tenantId);
      await client.query('INSERT INTO aeeis_tenant_settings(tenant_id, state, updated_at) VALUES($1,$2,$3) ON CONFLICT (tenant_id) DO UPDATE SET state=EXCLUDED.state, updated_at=EXCLUDED.updated_at', [tenantId, next, next.updatedAt]);
      return next;
    });
  }
  /** A session advisory lock per tenant, held on its own connection while `work` runs on others. */
  async lockTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const key = `aeeis-tenant-members:${tenantId}`;
    let broken: Error | undefined;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      try { return await work(); }
      finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(error => { broken = error as Error; }); }
    } finally { client.release(broken); }
  }
  async close(): Promise<void> { await this.pool.end(); }
  private async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}

/** An address on the Google allow-list and the person it signs in as. `roles` are the configured ones. */
export interface ListedMember { email: string; principalId: string; tenantId: string; roles?: readonly string[] }
export type MemberSource = 'listed' | 'domain' | 'invite' | 'self';
export interface MemberView {
  principalId: string;
  /** What the page shows: the display name, else the Google name, else the address, else the id. */
  name: string;
  displayName?: string;
  googleName?: string;
  email?: string;
  source: MemberSource;
  status: MemberStatus;
  admin: boolean;
  /** Set by configuration (the Google allow-list): the page cannot change this person's role or status. */
  configured: boolean;
  lastSignInAt?: string;
  isSelf: boolean;
  /** This person's own daily token limit, when one was set. Only administrators and the person see it. */
  dailyTokenLimit?: number;
  /** Stage 4c, 移出中: when 「移出」 was chosen. Administrators only. */
  removalRequestedAt?: string;
}
export interface InviteView {
  inviteId: string;
  email: string;
  displayName?: string;
  invitedAt: string;
  expiresAt: string;
  /** `expired`: past its 14 days; inviting the same address again starts a new one. */
  state: 'pending' | 'expired';
  /** The address is on the configured allow-list, which wins: this invite does nothing. */
  configured: boolean;
}
/** A refusal the page can show as it is. */
export class MemberProblem extends Error {
  constructor(readonly status: 403 | 404 | 409, message: string) { super(message); this.name = 'MemberProblem'; }
}

export const INVITE_TTL_MS = 14 * 86_400_000;
/** Stage 4c: how a removed person, and their Bots, are named in what stays (other people's groups, usage). */
export const REMOVED_MEMBER = '已移出的成员';
export const REMOVED_MEMBER_BOT = '已移出成员的 Bot';
/** Stage 4c: 「移出」 deletes the person's data 30 days later, unless an administrator takes it back first. */
export const REMOVAL_GRACE_MS = 30 * 86_400_000;
/**
 * How long a member's sign-in row and status are cached in one process: 5 seconds. A suspension made in this process
 * clears the cache at once; another API process sees it within these 5 seconds.
 */
export const MEMBER_CACHE_TTL_MS = 5_000;
const ACCOUNT_CACHE_TTL_MS = MEMBER_CACHE_TTL_MS;

/** Member names only: what a page or a model prompt may call someone. Never the address. */
export function memberLabel(record: Pick<TenantMemberRecord, 'displayName' | 'googleName'> | undefined): string | undefined {
  return record?.displayName ?? record?.googleName;
}
/** A tenant administrator. The installation operator counts as one in its own tenant. */
export function isTenantAdmin(principal: Principal): boolean { return principal.roles.includes('admin') || principal.roles.includes('operator'); }
/** Only an administrator names people, because the name is the same for everyone in the tenant. */
export function canNameMembers(principal: Principal): boolean { return isTenantAdmin(principal); }
const statusOf = (record: TenantMemberRecord | undefined): MemberStatus => record?.status ?? 'active';
const listedAdmin = (entry: ListedMember) => entry.roles?.includes('operator') === true;

/** What Google sign-in needs from the member store, before it knows the tenant. */
export interface SignInMembers {
  /** The member a Google account signs in as, from the cross-tenant index. Briefly cached. */
  account(sub: string): Promise<AccountRow | undefined>;
  /** A live invite for this Google-verified address makes the account a member of the inviting tenant. */
  acceptInvite(identity: { sub: string; email: string; name?: string | undefined }): Promise<AccountRow | undefined>;
}

/**
 * Who is in a tenant, as the page sees it: the allow-list entries for the tenant, everyone who has signed in to it,
 * and the viewer; administrators also see the open invites. Every read takes the tenant from the viewer; there is no
 * way to ask about another tenant. Only sign-in crosses tenants, through the index, as the system.
 */
export class TenantMembers implements SignInMembers, PersonLimits {
  readonly index: MemberIndex;
  private readonly cacheTtlMs: number;
  private readonly accounts = new Map<string, { until: number; row: AccountRow | undefined }>();
  private readonly statuses = new Map<string, { until: number; active: boolean }>();
  private readonly tenantQueue = new TenantQueue();
  private readonly domain: { domains: readonly string[]; tenantId: string } | undefined;
  /** `domain`: the allowed Workspace domains and the tenant their people sign in to. */
  constructor(private readonly store: TenantMemberStore, private readonly listed: readonly ListedMember[] = [], private readonly directory?: PrincipalDirectory, options: { index?: MemberIndex; cacheTtlMs?: number; domain?: { domains: readonly string[]; tenantId: string } | undefined } = {}) {
    this.index = options.index ?? new InMemoryMemberIndex();
    this.cacheTtlMs = options.cacheTtlMs ?? ACCOUNT_CACHE_TTL_MS;
    this.domain = options.domain;
  }

  async list(viewer: Principal): Promise<MemberView[]> {
    // A removed person's tombstone is not a member any more (stage 4c); `removedPeople` names them for old lines.
    const records = new Map((await this.store.list(viewer.tenantId)).filter(record => record.tenantId === viewer.tenantId && statusOf(record) !== 'removed').map(record => [record.principalId, record]));
    const listed = new Map<string, ListedMember>();
    for (const entry of this.listed) if (entry.tenantId === viewer.tenantId && !listed.has(entry.principalId)) listed.set(entry.principalId, entry);
    const ids = new Set([...listed.keys(), ...records.keys(), viewer.id]);
    const views = await Promise.all([...ids].map(id => this.view(viewer, id, records.get(id), listed.get(id))));
    return views.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || a.name.localeCompare(b.name, 'zh-CN') || a.principalId.localeCompare(b.principalId));
  }

  /** One person in the viewer's tenant, or undefined when the viewer's tenant has no such person. */
  async find(viewer: Principal, principalId: string): Promise<MemberView | undefined> {
    if (!identity.safeParse(principalId).success) return undefined;
    const record = await this.store.get(viewer.tenantId, principalId);
    const entry = this.listedEntry(viewer.tenantId, principalId);
    if (!record && !entry && principalId !== viewer.id) return undefined;
    return this.view(viewer, principalId, record?.tenantId === viewer.tenantId ? record : undefined, entry);
  }

  /** The name to show for someone in a tenant, for lines that name someone other than the reader. */
  async label(principalId: string, tenantId: string): Promise<string | undefined> {
    const record = await this.store.get(tenantId, principalId).catch(() => undefined);
    if (record && statusOf(record) === 'removed') return REMOVED_MEMBER;
    const own = memberLabel(record);
    if (own) return own;
    return (await this.directory?.lookup(principalId, tenantId).catch(() => undefined))?.displayName;
  }

  /** A person's status in a tenant, or undefined when the tenant has no such person. */
  async status(tenantId: string, principalId: string): Promise<{ status: MemberStatus; displayName?: string } | undefined> {
    if (!identity.safeParse(principalId).success) return undefined;
    const record = await this.store.get(tenantId, principalId);
    if (this.listedEntry(tenantId, principalId)) return { status: 'active', ...(memberLabel(record) ? { displayName: memberLabel(record)! } : {}) };
    return record ? { status: statusOf(record), ...(memberLabel(record) ? { displayName: memberLabel(record)! } : {}) } : undefined;
  }

  async rename(viewer: Principal, principalId: string, displayName: string | undefined, now = new Date().toISOString()): Promise<MemberView | undefined> {
    if (!await this.find(viewer, principalId)) return undefined;
    const name = displayName === undefined ? undefined : displayNameSchema.parse(displayName);
    const record = await this.store.update(viewer.tenantId, principalId, current => {
      const { displayName: _old, ...rest } = current ?? { tenantId: viewer.tenantId, principalId, updatedAt: now };
      return { ...rest, ...(name ? { displayName: name } : {}), updatedAt: now };
    });
    return this.view(viewer, principalId, record, this.listedEntry(viewer.tenantId, principalId));
  }

  /** Make someone an administrator of the viewer's tenant, or not. A tenant always keeps at least one. */
  async setAdmin(viewer: Principal, principalId: string, admin: boolean, now = new Date().toISOString()): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能设管理员');
    return this.serialTenant(viewer.tenantId, async () => {
      const person = await this.find(viewer, principalId);
      if (!person) throw new MemberProblem(404, '这个租户里没有这个人');
      if (person.configured) throw new MemberProblem(409, '这个人在配置的登录名单里，是不是管理员按配置来，不能在这里改。');
      if (person.status !== 'active') throw new MemberProblem(409, '只有已加入的成员能设为管理员');
      // No shortcut when the record already says so: doing it again also brings the sign-in index in step, so a
      // retry repairs a change whose index write failed.
      if (!admin && (await this.list(viewer)).filter(item => item.admin && item.status === 'active' && item.principalId !== principalId).length === 0) throw new MemberProblem(409, '一个租户至少要留一位管理员。');
      const roles: TenantRole[] = admin ? ['admin'] : [];
      // The record is the truth; the index follows it. A failed index write is repaired by a retry or the next sign-in.
      const record = await this.store.update(viewer.tenantId, principalId, current => ({ ...(current ?? { tenantId: viewer.tenantId, principalId }), roles, updatedAt: now }));
      const sub = record.sub ?? googleSub(principalId);
      if (sub) {
        await this.index.updateAccount(sub, current => current && current.tenantId === viewer.tenantId && current.principalId === principalId ? { ...current, roles, updatedAt: now } : current);
        this.accounts.delete(sub);
      }
      return this.view(viewer, principalId, record, undefined);
    });
  }

  /** Open invites of the viewer's tenant, newest first. Administrators only. */
  async invites(viewer: Principal, now = Date.now()): Promise<InviteView[]> {
    if (!isTenantAdmin(viewer)) return [];
    return (await this.store.listInvites(viewer.tenantId))
      .filter(invite => invite.tenantId === viewer.tenantId && invite.status === 'pending')
      .sort((a, b) => b.invitedAt.localeCompare(a.invitedAt))
      .map(invite => this.inviteView(invite, now));
  }

  /**
   * Invite an address into the viewer's tenant for 14 days. Inviting the same address again replaces the earlier
   * invite and starts the 14 days over. An address on the configured allow-list, a member of any tenant, or an
   * address another tenant is inviting is refused: one Google account belongs to one tenant.
   */
  async invite(viewer: Principal, input: { email: string; displayName?: string | undefined }, now = new Date()): Promise<InviteView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能邀请');
    const email = inviteEmailSchema.parse(input.email);
    const displayName = input.displayName === undefined || input.displayName.trim() === '' ? undefined : displayNameSchema.parse(input.displayName);
    if (this.listed.some(entry => entry.email === email)) throw new MemberProblem(409, `${email} 在配置的登录名单（AEEIS_GOOGLE_USERS）里，按配置来：不用邀请，也不能在这里管理。`);
    if (this.domainElsewhere(email, viewer.tenantId)) throw new MemberProblem(409, `${email} 属于允许域名登录的 Google Workspace 域，这个域的人用 Google 登录就进入他们自己的租户，不能邀请到这里。`);
    const at = now.toISOString();
    const inviteId = `inv_${randomUUID()}`;
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
    let replaced: string | undefined;
    await this.index.updateAddress(addressKey(email), current => {
      if (current?.status === 'member' && !this.formerlyListed(current)) throw new MemberProblem(409, current.tenantId === viewer.tenantId ? `${email} 已经是这个租户的成员了。` : `${email} 已经是另一个租户的成员。一个 Google 账号只能在一个租户里。`);
      if (current && current.tenantId !== viewer.tenantId && liveInvite(current, now.getTime())) throw new MemberProblem(409, `${email} 正在被另一个租户邀请。一个 Google 账号只能在一个租户里。`);
      if (current?.tenantId === viewer.tenantId && current.status === 'invited') replaced = current.inviteId;
      return { tenantId: viewer.tenantId, status: 'invited', inviteId, expiresAt, updatedAt: at };
    });
    const invite = await this.store.updateInvite(viewer.tenantId, inviteId, () => ({
      tenantId: viewer.tenantId, inviteId, email, ...(displayName ? { displayName } : {}), invitedBy: viewer.id, invitedAt: at, expiresAt, status: 'pending', updatedAt: at,
    }));
    if (replaced) await this.closeInvite(viewer.tenantId, replaced, 'revoked', at);
    return this.inviteView(invite, now.getTime());
  }

  /**
   * Whether this person may use AEEIS now: every entry asks this before it starts (stage 4b). A person on the
   * configured list is always in. A suspended or removed member is not. An id with no member record (a machine
   * token, an agent, a deployment with no member list) is not a member this tenant can suspend, so it stays in.
   * Cached for a few seconds (MEMBER_CACHE_TTL_MS).
   */
  async active(scope: Ownership): Promise<boolean> {
    if (this.listedEntry(scope.tenantId, scope.owner)) return true;
    const key = `${scope.tenantId}\u0000${scope.owner}`;
    const cached = this.statuses.get(key);
    if (cached && cached.until > Date.now()) return cached.active;
    const record = identity.safeParse(scope.owner).success ? await this.store.get(scope.tenantId, scope.owner) : undefined;
    const active = !record || statusOf(record) === 'active';
    if (this.cacheTtlMs > 0) {
      this.statuses.set(key, { until: Date.now() + this.cacheTtlMs, active });
      if (this.statuses.size > 10_000) this.statuses.delete(this.statuses.keys().next().value as string);
    }
    return active;
  }

  /** Where to write to a person: the Google address they last signed in with, else the one they are listed under. */
  async mailAddress(scope: Ownership): Promise<string | undefined> {
    if (!identity.safeParse(scope.owner).success || !await this.active(scope)) return undefined;
    return (await this.store.get(scope.tenantId, scope.owner))?.email ?? this.listedEntry(scope.tenantId, scope.owner)?.email;
  }

  /** The person's daily model token limit: their own, else the tenant's default, else 300,000,000. Never cached. */
  async dailyTokenLimit(tenantId: string, principalId: string): Promise<number> {
    const own = identity.safeParse(principalId).success ? (await this.store.get(tenantId, principalId))?.dailyTokenLimit : undefined;
    return own ?? await this.defaultDailyTokenLimit(tenantId);
  }
  async defaultDailyTokenLimit(tenantId: string): Promise<number> {
    return (await this.store.getSettings(tenantId))?.dailyTokenLimit ?? DEFAULT_DAILY_TOKEN_LIMIT;
  }

  /** The tenant's default daily limit; `undefined` goes back to 300,000,000. Administrators only. */
  async setDefaultDailyTokenLimit(viewer: Principal, limit: number | undefined, now = new Date().toISOString()): Promise<number> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能改额度');
    const value = limit === undefined ? undefined : dailyTokenLimitSchema.parse(limit);
    const settings = await this.store.updateSettings(viewer.tenantId, current => {
      const { dailyTokenLimit: _old, ...rest } = current ?? { tenantId: viewer.tenantId, updatedAt: now };
      return { ...rest, ...(value === undefined ? {} : { dailyTokenLimit: value }), updatedAt: now };
    });
    return settings.dailyTokenLimit ?? DEFAULT_DAILY_TOKEN_LIMIT;
  }

  /** One person's own daily limit; `undefined` goes back to the tenant default. Administrators only. */
  async setDailyTokenLimit(viewer: Principal, principalId: string, limit: number | undefined, now = new Date().toISOString()): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能改额度');
    const person = await this.find(viewer, principalId);
    if (!person) throw new MemberProblem(404, '这个租户里没有这个人');
    const value = limit === undefined ? undefined : dailyTokenLimitSchema.parse(limit);
    const record = await this.store.update(viewer.tenantId, principalId, current => {
      const { dailyTokenLimit: _old, ...rest } = current ?? { tenantId: viewer.tenantId, principalId, updatedAt: now };
      return { ...rest, ...(value === undefined ? {} : { dailyTokenLimit: value }), updatedAt: now };
    });
    return this.view(viewer, principalId, record, this.listedEntry(viewer.tenantId, principalId));
  }

  /**
   * Suspend someone, or bring them back (stage 4b). A suspended person is signed out at their next request and every
   * background entry refuses to start for them; nothing of theirs is deleted. People on the configured list, yourself
   * and the tenant's last administrator cannot be suspended. The caller cancels Runs and releases machines.
   */
  async setStatus(viewer: Principal, principalId: string, status: 'active' | 'suspended', now = new Date().toISOString()): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能停用或恢复成员');
    return this.serialTenant(viewer.tenantId, async () => {
      const person = await this.find(viewer, principalId);
      if (!person) throw new MemberProblem(404, '这个租户里没有这个人');
      if (person.configured) throw new MemberProblem(409, '这个人在配置的登录名单（AEEIS_GOOGLE_USERS）里，不能在这里停用。要让这个人进不来，请改配置。');
      if (person.status === 'removing' || person.status === 'removed') throw new MemberProblem(409, person.status === 'removing' ? '这个人正在移出。要留下这个人，请先「撤回移出」，撤回后是已停用。' : '这个人已经移出了。');
      if (status === 'suspended') {
        if (principalId === viewer.id) throw new MemberProblem(409, '不能停用自己。');
        if (person.status !== 'active' && person.status !== 'suspended') throw new MemberProblem(409, '只有已加入的成员能停用');
        if (person.admin && (await this.list(viewer)).filter(item => item.admin && item.status === 'active' && item.principalId !== principalId).length === 0) throw new MemberProblem(409, '一个租户至少要留一位管理员，最后一位管理员不能停用。');
      } else if (person.status !== 'suspended' && person.status !== 'active') throw new MemberProblem(409, '只有已停用的成员能恢复');
      // The record is the truth; the index follows it, and a retry repairs a failed index write.
      const record = await this.store.update(viewer.tenantId, principalId, current => ({
        ...(current ?? { tenantId: viewer.tenantId, principalId }), status,
        ...(status === 'suspended' && current?.status !== 'suspended' ? { suspendedAt: now, suspendedBy: viewer.id } : {}), updatedAt: now,
      }));
      const sub = record.sub ?? googleSub(principalId);
      if (sub) {
        await withSystemScope(() => this.index.updateAccount(sub, current => current && current.tenantId === viewer.tenantId && current.principalId === principalId ? { ...current, status, updatedAt: now } : current));
        this.accounts.delete(sub);
      }
      this.statuses.delete(`${viewer.tenantId}\u0000${principalId}`);
      return this.view(viewer, principalId, record, undefined);
    });
  }

  /**
   * Stage 4c: whether this person may be removed by the viewer, and the record as it is. People on the configured
   * list, yourself and the tenant's last administrator cannot be removed. An invite that was never used is revoked
   * instead, not removed.
   */
  async checkRemovable(viewer: Principal, principalId: string): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能移出成员');
    const person = await this.find(viewer, principalId);
    if (!person || person.status === 'removed') throw new MemberProblem(404, '这个租户里没有这个人');
    if (person.configured) throw new MemberProblem(409, '这个人在配置的登录名单（AEEIS_GOOGLE_USERS）里，不能在这里移出。要让这个人进不来，请改配置。');
    if (principalId === viewer.id) throw new MemberProblem(409, '不能移出自己。');
    if (person.status !== 'active' && person.status !== 'suspended' && person.status !== 'removing') throw new MemberProblem(409, '只有已加入或已停用的成员能移出');
    if (person.admin && (await this.list(viewer)).filter(item => item.admin && item.status === 'active' && item.principalId !== principalId).length === 0) throw new MemberProblem(409, '一个租户至少要留一位管理员，最后一位管理员不能移出。');
    return person;
  }

  /** 「移出」: the person is signed out like a suspension, and stays 移出中 until their data is deleted. */
  async beginRemoval(viewer: Principal, principalId: string, now = new Date().toISOString()): Promise<MemberView> {
    return this.serialTenant(viewer.tenantId, async () => {
      const person = await this.checkRemovable(viewer, principalId);
      const record = await this.store.update(viewer.tenantId, principalId, current => ({
        ...(current ?? { tenantId: viewer.tenantId, principalId }), status: 'removing',
        ...(current?.status === 'removing' ? {} : { removalRequestedAt: now, removedBy: viewer.id }),
        ...(current?.status === 'active' || current?.status === undefined ? { suspendedAt: now, suspendedBy: viewer.id } : {}), updatedAt: now,
      }));
      await this.indexStatus(viewer.tenantId, principalId, record, 'removing', now);
      return this.view(viewer, person.principalId, record, undefined);
    });
  }

  /** 「撤回移出」 during the grace period: back to suspended, nothing was deleted. */
  async undoRemoval(viewer: Principal, principalId: string, now = new Date().toISOString()): Promise<MemberView> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能撤回移出');
    return this.serialTenant(viewer.tenantId, async () => {
      const current = await this.store.get(viewer.tenantId, principalId);
      if (!current || statusOf(current) !== 'removing') throw new MemberProblem(409, '这个人不在移出中');
      const { removalRequestedAt: _requested, removedBy: _by, ...rest } = current;
      const record = await this.store.update(viewer.tenantId, principalId, () => ({ ...rest, status: 'suspended', updatedAt: now }));
      await this.indexStatus(viewer.tenantId, principalId, record, 'suspended', now);
      return this.view(viewer, principalId, record, undefined);
    });
  }

  /**
   * The last step of a removal, once everything else of theirs is deleted: the invite they joined with (it holds
   * their address) and their sign-in index rows go, and the record becomes a tombstone with no name or address. A
   * domain account keeps a `removed` index row, so the allowed domain does not let them straight back in.
   */
  async finishRemoval(tenantId: string, principalId: string, removedBy: string, botIds: readonly string[], now = new Date().toISOString()): Promise<void> {
    const current = await this.store.get(tenantId, principalId);
    if (!current) return;
    if (current.inviteId) await this.store.deleteInvite(tenantId, current.inviteId);
    const sub = current.sub ?? googleSub(principalId);
    await withSystemScope(async () => {
      if (sub) await this.index.updateAccount(sub, row => row && row.tenantId === tenantId && row.principalId === principalId ? (row.via === 'domain' ? { ...row, status: 'removed', roles: [], updatedAt: now } : undefined) : row);
      if (current.email) await this.index.updateAddress(addressKey(current.email), row => row && row.tenantId === tenantId && (row.principalId === undefined || row.principalId === principalId) ? undefined : row);
    });
    await this.store.update(tenantId, principalId, () => ({
      tenantId, principalId, status: 'removed', ...(current.removalRequestedAt ? { removalRequestedAt: current.removalRequestedAt } : {}),
      removedAt: now, removedBy, ...(botIds.length ? { removedBotIds: [...new Set(botIds)].slice(0, 1000) } : {}), updatedAt: now,
    }));
    if (sub) this.accounts.delete(sub);
    this.statuses.delete(`${tenantId}\u0000${principalId}`);
  }

  /** The tenant's active administrators: listed operators and members with the tenant role, sorted. */
  async activeAdminIds(tenantId: string): Promise<string[]> {
    const ids = new Set<string>();
    for (const entry of this.listed) if (entry.tenantId === tenantId && listedAdmin(entry)) ids.add(entry.principalId);
    for (const record of await this.store.list(tenantId)) if (record.tenantId === tenantId && statusOf(record) === 'active' && record.roles?.includes('admin')) ids.add(record.principalId);
    return [...ids].sort();
  }

  /** Removed people of the viewer's tenant and their Bots: ids only, so old lines can say who they were not. */
  async removedPeople(viewer: Principal): Promise<Array<{ principalId: string; botIds: string[] }>> {
    return (await this.store.list(viewer.tenantId)).filter(record => statusOf(record) === 'removed').map(record => ({ principalId: record.principalId, botIds: record.removedBotIds ?? [] }));
  }

  private async indexStatus(tenantId: string, principalId: string, record: TenantMemberRecord, status: MemberStatus, now: string): Promise<void> {
    const sub = record.sub ?? googleSub(principalId);
    if (sub) {
      await withSystemScope(() => this.index.updateAccount(sub, current => current && current.tenantId === tenantId && current.principalId === principalId ? { ...current, status, updatedAt: now } : current));
      this.accounts.delete(sub);
    }
    this.statuses.delete(`${tenantId}\u0000${principalId}`);
  }

  /** Take an open invite back. The address can be invited again later. */
  async revokeInvite(viewer: Principal, inviteId: string, now = new Date().toISOString()): Promise<boolean> {
    if (!isTenantAdmin(viewer)) throw new MemberProblem(403, '只有管理员能撤回邀请');
    if (!inviteIdSchema.safeParse(inviteId).success) return false;
    const invite = await this.store.getInvite(viewer.tenantId, inviteId);
    if (!invite || invite.tenantId !== viewer.tenantId || invite.status !== 'pending') return false;
    await this.index.updateAddress(addressKey(invite.email), current => current?.inviteId === inviteId && current.status === 'invited' ? { ...current, status: 'revoked', updatedAt: now } : current);
    await this.closeInvite(viewer.tenantId, inviteId, 'revoked', now);
    return true;
  }

  async account(sub: string): Promise<AccountRow | undefined> {
    const cached = this.accounts.get(sub);
    if (cached && cached.until > Date.now()) return structuredClone(cached.row);
    const row = await withSystemScope(() => this.index.account(sub));
    if (this.cacheTtlMs > 0) {
      this.accounts.set(sub, { until: Date.now() + this.cacheTtlMs, row });
      if (this.accounts.size > 10_000) this.accounts.delete(this.accounts.keys().next().value as string);
    }
    return structuredClone(row);
  }

  async acceptInvite(identityClaims: { sub: string; email: string; name?: string | undefined }, now = new Date()): Promise<AccountRow | undefined> {
    return withSystemScope(async () => {
      const email = inviteEmailSchema.parse(identityClaims.email);
      const key = addressKey(email);
      const row = await this.index.address(key);
      if (!liveInvite(row, now.getTime()) || !row?.inviteId) return undefined;
      const invite = await this.store.getInvite(row.tenantId, row.inviteId);
      if (!invite || invite.status !== 'pending' || invite.email !== email || Date.parse(invite.expiresAt) <= now.getTime()) return undefined;
      if (this.domainElsewhere(email, row.tenantId)) return undefined;
      const existing = await this.index.account(identityClaims.sub);
      if (existing && !this.formerlyListed(existing)) return undefined;
      const at = now.toISOString();
      // Someone who left the list and is invited back into the same tenant stays the same person, with their data.
      const principalId = existing && existing.tenantId === row.tenantId ? existing.principalId : `google:${identityClaims.sub}`;
      if (!identity.safeParse(principalId).success) return undefined;
      const googleName = identityClaims.name?.trim().slice(0, 200);
      await this.store.update(row.tenantId, principalId, current => ({
        ...(current && statusOf(current) !== 'removed' ? current : { firstSignInAt: at }), tenantId: row.tenantId, principalId, email, ...(googleName ? { googleName } : {}), ...(invite.displayName ? { displayName: invite.displayName } : {}),
        via: 'invite', status: 'active', roles: current?.roles ?? [], inviteId: invite.inviteId, sub: identityClaims.sub, lastSignInAt: at, updatedAt: at,
      }));
      // Written in this order, each step can be done again: a sign-in that fails part way through leaves the invite
      // open, and the next sign-in either repeats the steps or, once the account row is there, finishes them in signedIn.
      const account = await this.index.updateAccount(identityClaims.sub, current => current && !this.formerlyListed(current) ? current : { tenantId: row.tenantId, principalId, via: 'invite', status: 'active', roles: [], updatedAt: at });
      // Another sign-in of the same account won the race into another tenant: this invite stays open.
      if (!account || account.tenantId !== row.tenantId || account.principalId !== principalId) return undefined;
      await this.index.updateAddress(key, current => current?.inviteId === invite.inviteId ? { tenantId: row.tenantId, status: 'member', principalId, via: 'invite', updatedAt: at } : current);
      await this.store.updateInvite(row.tenantId, invite.inviteId, current => ({ ...(current ?? invite), status: 'joined', principalId, joinedAt: at, updatedAt: at }));
      this.accounts.delete(identityClaims.sub);
      return account;
    });
  }

  /** Called after a successful sign-in. Keeps the display name an administrator gave, and the status and roles. */
  async signedIn(principal: Principal, facts: SignInFacts, now = new Date().toISOString()): Promise<void> {
    const entry = this.listedEntry(principal.tenantId, principal.id);
    const record = await this.store.update(principal.tenantId, principal.id, current => {
      const base = current ?? { tenantId: principal.tenantId, principalId: principal.id, firstSignInAt: now, updatedAt: now };
      const { googleName: _old, ...rest } = base;
      const googleName = facts.googleName?.trim().slice(0, 200);
      const roles: TenantRole[] = facts.via === 'listed'
        ? (entry && listedAdmin(entry) ? ['admin'] : [])
        : principal.roles.includes('operator') ? ['admin'] : current?.roles ?? [];
      return { ...rest, email: facts.email.slice(0, 320), ...(googleName ? { googleName } : {}), via: facts.via, status: statusOf(current), roles, ...(facts.sub ? { sub: facts.sub } : {}), firstSignInAt: base.firstSignInAt ?? now, lastSignInAt: now, updatedAt: now };
    });
    if (!facts.sub) return;
    const sub = facts.sub;
    // Every sign-in brings the index in step with the record (the record is the truth), and finishes a join whose
    // last steps failed.
    await withSystemScope(async () => {
      // The configured list wins: a listed account takes its row over from wherever it was.
      await this.index.updateAccount(sub, () => ({ tenantId: principal.tenantId, principalId: principal.id, via: facts.via, status: statusOf(record), roles: record.roles ?? [], updatedAt: now }));
      await this.index.updateAddress(addressKey(facts.email), () => ({ tenantId: principal.tenantId, status: 'member', principalId: principal.id, via: facts.via, updatedAt: now }));
      if (record.inviteId) {
        const invite = await this.store.getInvite(principal.tenantId, record.inviteId);
        if (invite?.status === 'pending') await this.store.updateInvite(principal.tenantId, record.inviteId, current => ({ ...(current ?? invite), status: 'joined', principalId: principal.id, joinedAt: now, updatedAt: now }));
      }
    });
    this.accounts.delete(sub);
  }

  /**
   * People already on the allow-list get an active member record at startup, and a listed operator is an
   * administrator. Records that already say so are left alone.
   */
  async syncListed(now = new Date().toISOString()): Promise<void> {
    for (const entry of this.listed) {
      const roles: TenantRole[] = listedAdmin(entry) ? ['admin'] : [];
      const current = await this.store.get(entry.tenantId, entry.principalId);
      if (current && current.via === 'listed' && current.status && JSON.stringify(current.roles ?? []) === JSON.stringify(roles)) continue;
      await this.store.update(entry.tenantId, entry.principalId, record => ({ ...(record ?? { tenantId: entry.tenantId, principalId: entry.principalId }), via: 'listed', status: statusOf(record), roles, updatedAt: now }));
    }
  }

  /** An index row the configured list made, for someone no longer on it: an invite or the domain may take it over. */
  private formerlyListed(row: { via?: string | undefined; tenantId: string; principalId?: string | undefined }): boolean {
    return row.via === 'listed' && (row.principalId === undefined || !this.listedEntry(row.tenantId, row.principalId));
  }

  /** An address of an allowed Workspace domain belongs to the domain's tenant: no other tenant may invite it. */
  private domainElsewhere(email: string, tenantId: string): boolean {
    return this.domain !== undefined && this.domain.tenantId !== tenantId && this.domain.domains.includes(email.slice(email.lastIndexOf('@') + 1));
  }

  private listedEntry(tenantId: string, principalId: string): ListedMember | undefined {
    return this.listed.find(entry => entry.tenantId === tenantId && entry.principalId === principalId);
  }

  private async closeInvite(tenantId: string, inviteId: string, status: 'revoked', at: string): Promise<void> {
    const current = await this.store.getInvite(tenantId, inviteId);
    if (!current || current.status !== 'pending') return;
    await this.store.updateInvite(tenantId, inviteId, invite => ({ ...(invite ?? current), status, revokedAt: at, updatedAt: at }));
  }

  private inviteView(invite: TenantInvite, now: number): InviteView {
    return {
      inviteId: invite.inviteId, email: invite.email, ...(invite.displayName ? { displayName: invite.displayName } : {}),
      invitedAt: invite.invitedAt, expiresAt: invite.expiresAt, state: Date.parse(invite.expiresAt) > now ? 'pending' : 'expired',
      configured: this.listed.some(entry => entry.email === invite.email),
    };
  }

  /** Role changes in one tenant run one at a time, across processes when the store can lock, so two can't remove
   * the last two admins at once. */
  private serialTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    return this.store.lockTenant ? this.store.lockTenant(tenantId, work) : this.tenantQueue.run(tenantId, work);
  }

  private async view(viewer: Principal, principalId: string, record: TenantMemberRecord | undefined, entry: ListedMember | undefined): Promise<MemberView> {
    const isSelf = principalId === viewer.id;
    const email = record?.email ?? entry?.email;
    const directoryName = memberLabel(record) ? undefined : (await this.directory?.lookup(principalId, viewer.tenantId).catch(() => undefined))?.displayName;
    const source: MemberSource = entry || record?.via === 'listed' ? 'listed' : record?.via === 'domain' ? 'domain' : record?.via === 'invite' ? 'invite' : 'self';
    const admin = entry ? listedAdmin(entry) : record?.roles?.includes('admin') === true || (isSelf && viewer.roles.includes('operator'));
    return {
      principalId,
      name: statusOf(record) === 'removed' ? REMOVED_MEMBER : memberLabel(record) ?? directoryName ?? email ?? principalId,
      ...(record?.displayName ? { displayName: record.displayName } : {}),
      ...(record?.googleName ? { googleName: record.googleName } : {}),
      ...(email ? { email } : {}),
      source,
      status: entry ? 'active' : statusOf(record),
      admin,
      configured: Boolean(entry),
      ...(record?.lastSignInAt ? { lastSignInAt: record.lastSignInAt } : {}),
      isSelf,
      ...(record?.dailyTokenLimit !== undefined && (isSelf || isTenantAdmin(viewer)) ? { dailyTokenLimit: record.dailyTokenLimit } : {}),
      ...(record?.removalRequestedAt && statusOf(record) === 'removing' && isTenantAdmin(viewer) ? { removalRequestedAt: record.removalRequestedAt } : {}),
    };
  }
}

/** The Google account behind an identity that sign-in created (`google:<sub>`). */
function googleSub(principalId: string): string | undefined {
  return principalId.startsWith('google:') && principalId.length > 7 ? principalId.slice(7) : undefined;
}

/**
 * The member store as the principal directory: adding someone to a room checks that they are an active member of
 * the tenant. A Google identity that is not a member here is refused. Agents and Bots are not people; their own
 * checks apply, and an id this tenant does not know as a person is answered by the configured directory, if any,
 * and otherwise left as it was before members had a status.
 */
export class MemberDirectory implements PrincipalDirectory {
  constructor(private readonly members: TenantMembers, private readonly fallback?: PrincipalDirectory) {}
  async init(): Promise<void> { await this.fallback?.init?.(); }
  async lookup(principalId: string, tenantId: string): Promise<PrincipalDirectoryEntry | undefined> {
    const known = await this.members.status(tenantId, principalId);
    if (known) return { principalId, tenantId, status: known.status === 'active' ? 'active' : known.status === 'suspended' ? 'suspended' : 'disabled', ...(known.displayName ? { displayName: known.displayName } : {}) };
    if (this.fallback) return this.fallback.lookup(principalId, tenantId);
    if (googleSub(principalId) || !identity.safeParse(principalId).success) return undefined;
    return { principalId, tenantId, status: 'active' };
  }
  async health(): Promise<{ ready: boolean; detail: string }> { return this.fallback?.health ? this.fallback.health() : { ready: true, detail: 'member directory' }; }
  async close(): Promise<void> { await this.fallback?.close?.(); }
}
