import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { postgresAdvisoryXactLock } from './adapters/postgres-lock.js';
import { createPostgresPool } from './adapters/postgres-pool.js';
import { deleteOwned, dropMatching, type PersonScope } from './person-purge.js';
import type { Ownership } from './security/principal.js';

/**
 * Each person's own daily model allowance (stage 4b, §6 of the add-users design). It is kept apart from the global
 * budget rules: both are checked, and either can refuse a call. A model call reserves before it starts and settles
 * the tokens the provider reported after it ends, the same way the global budget does. Only counts are kept, never
 * content.
 */
export const DEFAULT_DAILY_TOKEN_LIMIT = 300_000_000;
export const MAX_DAILY_TOKEN_LIMIT = 1_000_000_000_000;
export const dailyTokenLimitSchema = z.number().int().min(1).max(MAX_DAILY_TOKEN_LIMIT);
/** The words every refusal for a suspended person uses, on a Run, a webhook delivery or a page. */
export const SUSPENDED_NOTE = '成员已停用';
/** What a group whose owner is suspended says, and what a write to it is refused with. */
export const ROOM_OWNER_SUSPENDED = '群主已停用：这个群现在只能阅读，不能发言，Bot 也不会回话。管理员恢复群主后一切照旧。';

export class MemberSuspended extends Error {
  constructor() { super(`${SUSPENDED_NOTE}：这个人现在不能用 AEEIS，管理员恢复后才能继续。`); this.name = 'MemberSuspended'; }
}
export class DailyQuotaExceeded extends Error {
  constructor(readonly used: number, readonly limit: number) {
    super(`今天的模型额度用完了：已用 ${formatTokens(used)} token，上限 ${formatTokens(limit)}（按 UTC 每天算）。明天自动恢复，或者请管理员在「设置 → 成员」里调高。`);
    this.name = 'DailyQuotaExceeded';
  }
}
export function formatTokens(value: number): string {
  if (value >= 100_000_000) return `${+(value / 100_000_000).toFixed(2)} 亿`;
  if (value >= 10_000) return `${+(value / 10_000).toFixed(1)} 万`;
  return String(value);
}

/** The UTC day and month a time falls in. */
export const usageDay = (at: string | number | Date): string => new Date(at).toISOString().slice(0, 10);
export const usageMonthOf = (at: string | number | Date): string => new Date(at).toISOString().slice(0, 7);

const identity = z.string().min(1).max(200);
const rowSchema = z.object({
  tenantId: identity,
  /** `model:<key>` for one model call, `run:<runId>` for one Run. */
  id: z.string().min(1).max(500),
  principalId: identity,
  kind: z.enum(['model', 'run']),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  state: z.enum(['reserved', 'settled']),
  tokens: z.number().int().nonnegative(),
  at: z.string(),
}).strict();
export type PersonUsageRow = z.infer<typeof rowSchema>;
export interface PersonUsageDay { principalId: string; day: string; tokens: number; runs: number }

export interface PersonUsageStore {
  init?(): Promise<void>;
  /**
   * Takes one model call into the person's day, or refuses with DailyQuotaExceeded when the day's settled tokens
   * already reached `limit`. The same id is reserved once; calling again returns without counting.
   */
  reserve(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, limit: number): Promise<void>;
  /** The tokens a call used. A call never reserved (one reconciled from before) is recorded as settled. */
  settle(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, tokens: number): Promise<void>;
  /** A reservation whose call never went out. */
  release(tenantId: string, id: string): Promise<void>;
  /** One Run started; the same Run is counted once. */
  countRun(row: { tenantId: string; id: string; principalId: string; day: string; at: string }): Promise<void>;
  /** Tokens and Runs per person per day in [fromDay, toDay], for one tenant. */
  usage(tenantId: string, fromDay: string, toDay: string, principalId?: string): Promise<PersonUsageDay[]>;
  /** Stage 4c: deletes up to `limit` of one person's usage rows. */
  purgePerson?(scope: PersonScope, limit: number): Promise<number>;
  close?(): Promise<void>;
}

function summarize(rows: PersonUsageRow[]): PersonUsageDay[] {
  const days = new Map<string, PersonUsageDay>();
  for (const row of rows) {
    const key = `${row.principalId}\u0000${row.day}`;
    const day = days.get(key) ?? { principalId: row.principalId, day: row.day, tokens: 0, runs: 0 };
    if (row.kind === 'run') day.runs += 1; else day.tokens += row.tokens;
    days.set(key, day);
  }
  return [...days.values()].sort((a, b) => a.principalId.localeCompare(b.principalId) || a.day.localeCompare(b.day));
}
const tokensOf = (value: number) => Number.isSafeInteger(value) && value > 0 ? value : 0;

export class InMemoryPersonUsageStore implements PersonUsageStore {
  protected rows: PersonUsageRow[] = [];
  private find(tenantId: string, id: string) { return this.rows.find(row => row.tenantId === tenantId && row.id === id); }
  async reserve(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, limit: number): Promise<void> { this.reserveNow(row, limit); }
  protected reserveNow(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, limit: number): boolean {
    if (this.find(row.tenantId, row.id)) return false;
    const used = this.rows.filter(item => item.tenantId === row.tenantId && item.principalId === row.principalId && item.day === row.day && item.kind === 'model').reduce((sum, item) => sum + item.tokens, 0);
    if (used >= limit) throw new DailyQuotaExceeded(used, limit);
    this.rows.push(rowSchema.parse({ ...row, kind: 'model', state: 'reserved', tokens: 0 }));
    return true;
  }
  async settle(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, tokens: number): Promise<void> {
    const current = this.find(row.tenantId, row.id);
    if (current) { current.state = 'settled'; current.tokens = Math.max(current.tokens, tokensOf(tokens)); return; }
    this.rows.push(rowSchema.parse({ ...row, kind: 'model', state: 'settled', tokens: tokensOf(tokens) }));
  }
  async release(tenantId: string, id: string): Promise<void> {
    this.rows = this.rows.filter(row => !(row.tenantId === tenantId && row.id === id && row.state === 'reserved'));
  }
  async countRun(row: { tenantId: string; id: string; principalId: string; day: string; at: string }): Promise<void> {
    if (!this.find(row.tenantId, row.id)) this.rows.push(rowSchema.parse({ ...row, kind: 'run', state: 'settled', tokens: 0 }));
  }
  async usage(tenantId: string, fromDay: string, toDay: string, principalId?: string): Promise<PersonUsageDay[]> {
    return summarize(this.rows.filter(row => row.tenantId === tenantId && row.day >= fromDay && row.day <= toDay && (!principalId || row.principalId === principalId)));
  }
  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    const { kept, dropped } = dropMatching(this.rows, row => row.tenantId === scope.tenantId && row.principalId === scope.owner, limit);
    this.rows = kept;
    return dropped;
  }
}

/** One process owns the file. Rows older than about three months are dropped on write: the page shows this month. */
export class JsonPersonUsageStore extends InMemoryPersonUsageStore {
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string, private readonly now: () => number = Date.now) { super(); }
  private serial<T>(operation: () => Promise<T>): Promise<T> { const next = this.queue.then(operation); this.queue = next.catch(() => {}); return next; }
  async init(): Promise<void> { await this.serial(() => this.load()); }
  override async reserve(row: Parameters<InMemoryPersonUsageStore['reserve']>[0], limit: number): Promise<void> {
    await this.serial(async () => { await this.load(); if (this.reserveNow(row, limit)) await this.save(); });
  }
  override async settle(row: Parameters<InMemoryPersonUsageStore['settle']>[0], tokens: number): Promise<void> {
    await this.serial(async () => { await this.load(); await super.settle(row, tokens); await this.save(); });
  }
  override async release(tenantId: string, id: string): Promise<void> {
    await this.serial(async () => { await this.load(); const before = this.rows.length; await super.release(tenantId, id); if (this.rows.length !== before) await this.save(); });
  }
  override async countRun(row: Parameters<InMemoryPersonUsageStore['countRun']>[0]): Promise<void> {
    await this.serial(async () => { await this.load(); const before = this.rows.length; await super.countRun(row); if (this.rows.length !== before) await this.save(); });
  }
  override async usage(...args: Parameters<InMemoryPersonUsageStore['usage']>): Promise<PersonUsageDay[]> { await this.init(); return super.usage(...args); }
  override async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    return this.serial(async () => { await this.load(); const dropped = await super.purgePerson(scope, limit); if (dropped) await this.save(); return dropped; });
  }
  async close(): Promise<void> { await this.queue; }
  private async load(): Promise<void> {
    if (this.loaded) return;
    try { this.rows = z.array(rowSchema).parse((JSON.parse(await readFile(this.path, 'utf8')) as { rows?: unknown }).rows ?? []); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.loaded = true;
  }
  private async save(): Promise<void> {
    const oldest = usageDay(this.now() - 100 * 86_400_000);
    this.rows = this.rows.filter(row => row.day >= oldest);
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify({ rows: this.rows })}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path);
    } finally { await unlink(temp).catch(() => undefined); }
  }
}

/** Counts and tokens only, not sealed; tenant row-level security applies (postgres-pool.ts). */
export class PostgresPersonUsageStore implements PersonUsageStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'person-usage', async client => {
      await client.query('CREATE TABLE IF NOT EXISTS aeeis_person_usage (tenant_id text NOT NULL, id text NOT NULL, principal_id text NOT NULL, kind text NOT NULL, day text NOT NULL, state text NOT NULL, tokens bigint NOT NULL DEFAULT 0, at timestamptz NOT NULL, PRIMARY KEY (tenant_id, id)); CREATE INDEX IF NOT EXISTS aeeis_person_usage_day_idx ON aeeis_person_usage(tenant_id, principal_id, day)');
    });
  }
  async reserve(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, limit: number): Promise<void> {
    await this.transaction(async client => {
      // One lock per person and day: concurrent reservations look at the day one after another, across processes.
      await postgresAdvisoryXactLock(client, 'aeeis:person-usage', `${row.tenantId}\u0000${row.principalId}\u0000${row.day}`);
      if ((await client.query('SELECT 1 FROM aeeis_person_usage WHERE tenant_id=$1 AND id=$2', [row.tenantId, row.id])).rows.length) return;
      const used = await client.query<{ tokens: string }>("SELECT coalesce(sum(tokens),0) AS tokens FROM aeeis_person_usage WHERE tenant_id=$1 AND principal_id=$2 AND day=$3 AND kind='model'", [row.tenantId, row.principalId, row.day]);
      const tokens = Number(used.rows[0]?.tokens ?? 0);
      if (tokens >= limit) throw new DailyQuotaExceeded(tokens, limit);
      await client.query("INSERT INTO aeeis_person_usage(tenant_id, id, principal_id, kind, day, state, tokens, at) VALUES($1,$2,$3,'model',$4,'reserved',0,$5)", [row.tenantId, row.id, row.principalId, row.day, row.at]);
    });
  }
  async settle(row: { tenantId: string; id: string; principalId: string; day: string; at: string }, tokens: number): Promise<void> {
    await this.pool.query("INSERT INTO aeeis_person_usage(tenant_id, id, principal_id, kind, day, state, tokens, at) VALUES($1,$2,$3,'model',$4,'settled',$5,$6) ON CONFLICT (tenant_id, id) DO UPDATE SET state='settled', tokens=GREATEST(aeeis_person_usage.tokens, EXCLUDED.tokens)",
      [row.tenantId, row.id, row.principalId, row.day, tokensOf(tokens), row.at]);
  }
  async release(tenantId: string, id: string): Promise<void> {
    await this.pool.query("DELETE FROM aeeis_person_usage WHERE tenant_id=$1 AND id=$2 AND state='reserved'", [tenantId, id]);
  }
  async countRun(row: { tenantId: string; id: string; principalId: string; day: string; at: string }): Promise<void> {
    await this.pool.query("INSERT INTO aeeis_person_usage(tenant_id, id, principal_id, kind, day, state, tokens, at) VALUES($1,$2,$3,'run',$4,'settled',0,$5) ON CONFLICT (tenant_id, id) DO NOTHING", [row.tenantId, row.id, row.principalId, row.day, row.at]);
  }
  async usage(tenantId: string, fromDay: string, toDay: string, principalId?: string): Promise<PersonUsageDay[]> {
    const result = await this.pool.query<{ principal_id: string; day: string; tokens: string; runs: string }>(
      `SELECT principal_id, day, coalesce(sum(tokens) FILTER (WHERE kind='model'),0) AS tokens, count(*) FILTER (WHERE kind='run') AS runs FROM aeeis_person_usage WHERE tenant_id=$1 AND day >= $2 AND day <= $3${principalId ? ' AND principal_id=$4' : ''} GROUP BY principal_id, day ORDER BY principal_id, day`,
      principalId ? [tenantId, fromDay, toDay, principalId] : [tenantId, fromDay, toDay]);
    return result.rows.map(row => ({ principalId: row.principal_id, day: row.day, tokens: Number(row.tokens), runs: Number(row.runs) }));
  }
  /** Deleted by tenant_id and principal_id. */
  async purgePerson(scope: PersonScope, limit: number): Promise<number> { return deleteOwned(this.pool, 'aeeis_person_usage', scope, limit, { owner: 'principal_id' }); }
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

/** What the quota needs to know about a person: are they in, and what is their day's limit. */
export interface PersonLimits {
  active(scope: Ownership): Promise<boolean>;
  dailyTokenLimit(tenantId: string, principalId: string): Promise<number>;
}

/** The port the engine charges model calls and Runs to. */
export interface PersonQuotaPort {
  /** Whether the person may start anything now (cached a few seconds). */
  active(scope: Ownership): Promise<boolean>;
  /** Refuses a suspended person (MemberSuspended) or a used-up day (DailyQuotaExceeded). */
  reserve(scope: Ownership, key: string): Promise<void>;
  settle(scope: Ownership, key: string, tokens: number | undefined): Promise<void>;
  release(scope: Ownership, key: string): Promise<void>;
  countRun(scope: Ownership, runId: string, at?: string): Promise<void>;
}

/**
 * The person's day, checked before each model call. The limit is read from the member records on every
 * reservation, so a raised limit applies to the very next call. The status check uses the member cache.
 */
export class PersonQuota implements PersonQuotaPort {
  constructor(readonly store: PersonUsageStore, private readonly limits: PersonLimits, private readonly now: () => number = Date.now) {}
  active(scope: Ownership): Promise<boolean> { return this.limits.active(scope); }
  async reserve(scope: Ownership, key: string): Promise<void> {
    if (!await this.limits.active(scope)) throw new MemberSuspended();
    const at = new Date(this.now()).toISOString();
    const limit = await this.limits.dailyTokenLimit(scope.tenantId, scope.owner);
    await this.store.reserve({ tenantId: scope.tenantId, id: `model:${key}`, principalId: scope.owner, day: usageDay(at), at }, limit);
  }
  async settle(scope: Ownership, key: string, tokens: number | undefined): Promise<void> {
    const at = new Date(this.now()).toISOString();
    await this.store.settle({ tenantId: scope.tenantId, id: `model:${key}`, principalId: scope.owner, day: usageDay(at), at }, tokens ?? 0);
  }
  async release(scope: Ownership, key: string): Promise<void> { await this.store.release(scope.tenantId, `model:${key}`); }
  async countRun(scope: Ownership, runId: string, at = new Date(this.now()).toISOString()): Promise<void> {
    await this.store.countRun({ tenantId: scope.tenantId, id: `run:${runId}`, principalId: scope.owner, day: usageDay(at), at });
  }
  /** Today and this month (UTC), per person of one tenant. */
  async usage(tenantId: string, principalId?: string): Promise<Map<string, { today: { tokens: number; runs: number }; month: { tokens: number; runs: number } }>> {
    const at = new Date(this.now()).toISOString();
    const today = usageDay(at), month = usageMonthOf(at);
    const rows = await this.store.usage(tenantId, `${month}-01`, today, principalId);
    const result = new Map<string, { today: { tokens: number; runs: number }; month: { tokens: number; runs: number } }>();
    for (const row of rows) {
      const entry = result.get(row.principalId) ?? { today: { tokens: 0, runs: 0 }, month: { tokens: 0, runs: 0 } };
      entry.month.tokens += row.tokens; entry.month.runs += row.runs;
      if (row.day === today) { entry.today.tokens += row.tokens; entry.today.runs += row.runs; }
      result.set(row.principalId, entry);
    }
    return result;
  }
}
