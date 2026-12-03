import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { createPostgresPool, withSystemScope } from './adapters/postgres-pool.js';

/**
 * The sign-in index (stage 4a). At sign-in AEEIS does not yet know the tenant, and the member store is sealed per
 * tenant and filtered by tenant, so it cannot be searched. This small table can: it is read and written as the
 * system, across tenants, and holds only what sign-in needs. No address and no name is stored here: an address is
 * kept as a hash, and the address, the names and everything else stay in the sealed member store.
 *
 * - by Google account (`sub`): which tenant this account belongs to, as whom, its status and tenant roles;
 * - by address hash: the one live invite for an address, or the member it now belongs to.
 *
 * One row per Google account and one row per address is what keeps "one Google account, one tenant".
 */
const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
/** `removing` (移出中, stage 4c): signed out like `suspended`, and the person's data is deleted when the grace period
 * ends. `removed`: the data is gone; only a tombstone with no name or address is left. */
export const memberStatusSchema = z.enum(['invited', 'active', 'suspended', 'removing', 'removed']);
export type MemberStatus = z.infer<typeof memberStatusSchema>;
/** Roles a tenant gives on its own member record. Never from configuration. */
export const tenantRoleSchema = z.enum(['admin']);
export type TenantRole = z.infer<typeof tenantRoleSchema>;

export const accountRowSchema = z.object({
  tenantId: identity,
  principalId: identity,
  /** What admitted this account: the configured list, the allowed Workspace domain, or an invite. */
  via: z.enum(['listed', 'domain', 'invite']),
  status: memberStatusSchema,
  roles: z.array(tenantRoleSchema).max(1),
  updatedAt: z.string(),
}).strict();
export type AccountRow = z.infer<typeof accountRowSchema>;

export const addressRowSchema = z.object({
  tenantId: identity,
  /** `invited`: an invite waits for this address. `revoked`: an administrator took it back. `member`: it signed in. */
  status: z.enum(['invited', 'revoked', 'member']),
  inviteId: z.string().regex(/^inv_[a-f0-9-]{36}$/).optional(),
  expiresAt: z.string().optional(),
  principalId: identity.optional(),
  /** For `member`: what admitted that member. A `listed` member who left the list no longer holds the address. */
  via: z.enum(['listed', 'domain', 'invite']).optional(),
  updatedAt: z.string(),
}).strict();
export type AddressRow = z.infer<typeof addressRowSchema>;

/** The address as the index keys it. Lower-cased; the plain address is never stored. */
export function addressKey(email: string): string {
  return createHash('sha256').update(`aeeis-member-address/1\u0000${email.trim().toLowerCase()}`).digest('hex');
}
/** An invite counts until it expires, is revoked or is used. */
export function liveInvite(row: AddressRow | undefined, now = Date.now()): boolean {
  return row?.status === 'invited' && row.expiresAt !== undefined && Date.parse(row.expiresAt) > now;
}

export interface MemberIndex {
  init?(): Promise<void>;
  account(sub: string): Promise<AccountRow | undefined>;
  address(key: string): Promise<AddressRow | undefined>;
  /** Read-modify-write of one row, serialized per row. `change` may throw to refuse; returning undefined deletes. */
  updateAccount(sub: string, change: (current: AccountRow | undefined) => AccountRow | undefined): Promise<AccountRow | undefined>;
  updateAddress(key: string, change: (current: AddressRow | undefined) => AddressRow | undefined): Promise<AddressRow | undefined>;
  close?(): Promise<void>;
}

const subSchema = z.string().min(1).max(500);
const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
type Kind = 'account' | 'address';
const schemaOf = { account: accountRowSchema, address: addressRowSchema } as const;

/** Serializes writes per key within this process. */
class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(operation);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}

export class InMemoryMemberIndex implements MemberIndex {
  protected rows = { account: new Map<string, AccountRow>(), address: new Map<string, AddressRow>() };
  private readonly queue = new KeyedQueue();
  async account(sub: string): Promise<AccountRow | undefined> { return structuredClone(this.rows.account.get(subSchema.parse(sub))); }
  async address(key: string): Promise<AddressRow | undefined> { return structuredClone(this.rows.address.get(keySchema.parse(key))); }
  async updateAccount(sub: string, change: (current: AccountRow | undefined) => AccountRow | undefined): Promise<AccountRow | undefined> {
    return this.queue.run(this.queueKey(`account:${sub}`), async () => this.write('account', subSchema.parse(sub), change as never));
  }
  async updateAddress(key: string, change: (current: AddressRow | undefined) => AddressRow | undefined): Promise<AddressRow | undefined> {
    return this.queue.run(this.queueKey(`address:${key}`), async () => this.write('address', keySchema.parse(key), change as never));
  }
  protected queueKey(key: string): string { return key; }
  /** Every stored row, for tests that check nothing personal is kept. */
  snapshot(): unknown { return structuredClone({ account: [...this.rows.account], address: [...this.rows.address] }); }
  protected async write<T extends AccountRow | AddressRow>(kind: Kind, key: string, change: (current: T | undefined) => T | undefined): Promise<T | undefined> {
    const map = this.rows[kind] as Map<string, T>;
    const next = change(structuredClone(map.get(key)));
    if (next === undefined) { map.delete(key); await this.persist(); return undefined; }
    const parsed = schemaOf[kind].parse(next) as T;
    map.set(key, parsed);
    await this.persist();
    return structuredClone(parsed);
  }
  protected async persist(): Promise<void> {}
}

export class JsonMemberIndex extends InMemoryMemberIndex {
  private loaded: Promise<void> | undefined;
  constructor(private readonly path: string) { super(); }
  /** One file: every write waits for the one before, so an older snapshot never lands last. */
  protected override queueKey(): string { return 'file'; }
  async init(): Promise<void> { await this.load(); }
  override async account(sub: string): Promise<AccountRow | undefined> { await this.load(); return super.account(sub); }
  override async address(key: string): Promise<AddressRow | undefined> { await this.load(); return super.address(key); }
  override async updateAccount(sub: string, change: (current: AccountRow | undefined) => AccountRow | undefined): Promise<AccountRow | undefined> { await this.load(); return super.updateAccount(sub, change); }
  override async updateAddress(key: string, change: (current: AddressRow | undefined) => AddressRow | undefined): Promise<AddressRow | undefined> { await this.load(); return super.updateAddress(key, change); }
  private load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await readFile(this.path, 'utf8')) as { account?: unknown; address?: unknown };
        this.rows.account = new Map(z.array(z.tuple([subSchema, accountRowSchema])).parse(raw.account ?? []));
        this.rows.address = new Map(z.array(z.tuple([keySchema, addressRowSchema])).parse(raw.address ?? []));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    })();
    return this.loaded;
  }
  protected override async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify({ account: [...this.rows.account], address: [...this.rows.address] })}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path);
    } finally { await unlink(temp).catch(() => undefined); }
  }
}

/** Installation-wide: no row-level security, every query runs as the system. */
export class PostgresMemberIndex implements MemberIndex {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'member-index', async client => {
      await client.query("CREATE TABLE IF NOT EXISTS aeeis_member_index (kind text NOT NULL CHECK (kind IN ('account', 'address')), key text NOT NULL, tenant_id text NOT NULL, state jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (kind, key))");
    });
  }
  async account(sub: string): Promise<AccountRow | undefined> { return this.read('account', subSchema.parse(sub)) as Promise<AccountRow | undefined>; }
  async address(key: string): Promise<AddressRow | undefined> { return this.read('address', keySchema.parse(key)) as Promise<AddressRow | undefined>; }
  async updateAccount(sub: string, change: (current: AccountRow | undefined) => AccountRow | undefined): Promise<AccountRow | undefined> { return this.write('account', subSchema.parse(sub), change as never) as Promise<AccountRow | undefined>; }
  async updateAddress(key: string, change: (current: AddressRow | undefined) => AddressRow | undefined): Promise<AddressRow | undefined> { return this.write('address', keySchema.parse(key), change as never) as Promise<AddressRow | undefined>; }
  async close(): Promise<void> { await this.pool.end(); }

  private async read(kind: Kind, key: string): Promise<AccountRow | AddressRow | undefined> {
    const result = await withSystemScope(() => this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_member_index WHERE kind=$1 AND key=$2', [kind, key]));
    return result.rows[0] ? schemaOf[kind].parse(result.rows[0].state) : undefined;
  }
  private async write(kind: Kind, key: string, change: (current: AccountRow | AddressRow | undefined) => AccountRow | AddressRow | undefined): Promise<AccountRow | AddressRow | undefined> {
    const client = await withSystemScope(() => this.pool.connect());
    try {
      await client.query('BEGIN');
      // A row that does not exist yet cannot be locked with FOR UPDATE; the advisory lock covers the first insert too.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`aeeis-member-index:${kind}:${key}`]);
      const result = await client.query<{ state: unknown }>('SELECT state FROM aeeis_member_index WHERE kind=$1 AND key=$2', [kind, key]);
      const current = result.rows[0] ? schemaOf[kind].parse(result.rows[0].state) : undefined;
      const next = change(current);
      if (next === undefined) await client.query('DELETE FROM aeeis_member_index WHERE kind=$1 AND key=$2', [kind, key]);
      else {
        const parsed = schemaOf[kind].parse(next);
        await client.query('INSERT INTO aeeis_member_index(kind, key, tenant_id, state, updated_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT (kind, key) DO UPDATE SET tenant_id=EXCLUDED.tenant_id, state=EXCLUDED.state, updated_at=EXCLUDED.updated_at',
          [kind, key, parsed.tenantId, parsed, parsed.updatedAt]);
      }
      await client.query('COMMIT');
      return next === undefined ? undefined : schemaOf[kind].parse(next);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}
