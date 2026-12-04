import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { createPostgresPool } from './adapters/postgres-pool.js';
import { deleteOwned, dropMatching, type PersonScope } from './person-purge.js';
import type { Ownership } from './security/principal.js';

/**
 * Memory design stage 5c (§12.3): when a memory went into a Run's summary and when `memory.recall` found it.
 * Ids and times only, never content, so not sealed; kept apart from the memory row so a use never changes a memory's
 * version or `updatedAt`. Keyed by memory id, which is one version: an edited memory starts from zero.
 */
export interface MemoryUse { memoryId: string; lastSelectedAt?: string; lastRecalledAt?: string; recallCount: number; reviewedAt?: string }
export interface MemoryUsageStore {
  init?(): Promise<void>;
  /** These went into a Run's summary at `at`. */
  selected(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void>;
  /** `memory.recall` returned these at `at`. */
  recalled(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void>;
  /** The owner chose 「留着」 for these at `at` (stage 5c-2 review). */
  reviewed(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void>;
  list(scope: Ownership): Promise<Map<string, MemoryUse>>;
  /** Stage 4c. */
  purgePerson?(scope: PersonScope, limit: number): Promise<number>;
  close?(): Promise<void>;
}

const rowSchema = z.object({
  tenantId: z.string(), owner: z.string(), memoryId: z.string(),
  lastSelectedAt: z.string().optional(), lastRecalledAt: z.string().optional(), recallCount: z.number().int().nonnegative(), reviewedAt: z.string().optional(),
}).strict();
type Row = z.infer<typeof rowSchema>;
const later = (left: string | undefined, right: string) => (left && left > right ? left : right);
const unique = (ids: readonly string[]) => [...new Set(ids)].filter(Boolean).slice(0, 500);

export class InMemoryMemoryUsageStore implements MemoryUsageStore {
  protected rows: Row[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  protected serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.catch(() => undefined);
    return next;
  }
  private async touch(scope: Ownership, ids: readonly string[], change: (row: Row) => Row): Promise<void> {
    const wanted = unique(ids);
    if (!wanted.length) return;
    await this.serial(async () => {
      await this.ready();
      const next = [...this.rows];
      for (const memoryId of wanted) {
        const index = next.findIndex(row => row.tenantId === scope.tenantId && row.owner === scope.owner && row.memoryId === memoryId);
        const current = index >= 0 ? next[index]! : { tenantId: scope.tenantId, owner: scope.owner, memoryId, recallCount: 0 };
        if (index >= 0) next[index] = change(current); else next.push(change(current));
      }
      await this.persist(next);
    });
  }
  selected(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    return this.touch(scope, memoryIds, row => ({ ...row, lastSelectedAt: later(row.lastSelectedAt, at) }));
  }
  recalled(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    return this.touch(scope, memoryIds, row => ({ ...row, lastRecalledAt: later(row.lastRecalledAt, at), recallCount: row.recallCount + 1 }));
  }
  reviewed(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    return this.touch(scope, memoryIds, row => ({ ...row, reviewedAt: later(row.reviewedAt, at) }));
  }
  async list(scope: Ownership): Promise<Map<string, MemoryUse>> {
    await this.ready();
    return new Map(this.rows.filter(row => row.tenantId === scope.tenantId && row.owner === scope.owner)
      .map(({ tenantId: _tenant, owner: _owner, ...use }) => [use.memoryId, { ...use } as MemoryUse]));
  }
  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    return this.serial(async () => {
      await this.ready();
      const { kept, dropped } = dropMatching(this.rows, row => row.tenantId === scope.tenantId && row.owner === scope.owner, limit);
      if (dropped) await this.persist(kept);
      return dropped;
    });
  }
  protected async ready(): Promise<void> {}
  protected async persist(rows: Row[]): Promise<void> { this.rows = rows; }
}

/** One process owns the file (no DATABASE_URL). */
export class JsonMemoryUsageStore extends InMemoryMemoryUsageStore {
  private loaded: Promise<void> | undefined;
  constructor(private readonly path: string) { super(); }
  async init(): Promise<void> { await this.ready(); }
  protected override ready(): Promise<void> {
    this.loaded ??= (async () => {
      try { this.rows = z.array(rowSchema).parse((JSON.parse(await readFile(this.path, 'utf8')) as { rows?: unknown }).rows ?? []); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { this.loaded = undefined; throw error; } }
    })();
    return this.loaded;
  }
  protected override async persist(rows: Row[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify({ rows })}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path);
      this.rows = rows;
    } finally { await unlink(temp).catch(() => undefined); }
  }
  async close(): Promise<void> {}
}

/** `aeeis_memory_usage`: ids and times only. Tenant row-level security applies. */
export class PostgresMemoryUsageStore implements MemoryUsageStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'memory-usage', async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS aeeis_memory_usage (tenant_id text NOT NULL, owner text NOT NULL, memory_id text NOT NULL,
        last_selected_at timestamptz, last_recalled_at timestamptz, recall_count integer NOT NULL DEFAULT 0, reviewed_at timestamptz,
        PRIMARY KEY (tenant_id, owner, memory_id))`);
    });
  }
  async selected(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    const ids = unique(memoryIds);
    if (!ids.length) return;
    await this.pool.query(`INSERT INTO aeeis_memory_usage(tenant_id, owner, memory_id, last_selected_at) SELECT $1, $2, id, $4 FROM unnest($3::text[]) AS id
      ON CONFLICT (tenant_id, owner, memory_id) DO UPDATE SET last_selected_at = GREATEST(aeeis_memory_usage.last_selected_at, EXCLUDED.last_selected_at)`,
    [scope.tenantId, scope.owner, ids, at]);
  }
  async recalled(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    const ids = unique(memoryIds);
    if (!ids.length) return;
    await this.pool.query(`INSERT INTO aeeis_memory_usage(tenant_id, owner, memory_id, last_recalled_at, recall_count) SELECT $1, $2, id, $4, 1 FROM unnest($3::text[]) AS id
      ON CONFLICT (tenant_id, owner, memory_id) DO UPDATE SET last_recalled_at = GREATEST(aeeis_memory_usage.last_recalled_at, EXCLUDED.last_recalled_at),
        recall_count = aeeis_memory_usage.recall_count + 1`, [scope.tenantId, scope.owner, ids, at]);
  }
  async reviewed(scope: Ownership, memoryIds: readonly string[], at: string): Promise<void> {
    const ids = unique(memoryIds);
    if (!ids.length) return;
    await this.pool.query(`INSERT INTO aeeis_memory_usage(tenant_id, owner, memory_id, reviewed_at) SELECT $1, $2, id, $4 FROM unnest($3::text[]) AS id
      ON CONFLICT (tenant_id, owner, memory_id) DO UPDATE SET reviewed_at = GREATEST(aeeis_memory_usage.reviewed_at, EXCLUDED.reviewed_at)`,
    [scope.tenantId, scope.owner, ids, at]);
  }
  async list(scope: Ownership): Promise<Map<string, MemoryUse>> {
    const result = await this.pool.query<{ memory_id: string; last_selected_at: Date | null; last_recalled_at: Date | null; recall_count: number; reviewed_at: Date | null }>(
      'SELECT memory_id, last_selected_at, last_recalled_at, recall_count, reviewed_at FROM aeeis_memory_usage WHERE tenant_id=$1 AND owner=$2', [scope.tenantId, scope.owner]);
    const iso = (value: Date | null) => (value ? new Date(value).toISOString() : undefined);
    return new Map(result.rows.map(row => [row.memory_id, {
      memoryId: row.memory_id, recallCount: Number(row.recall_count),
      ...(iso(row.last_selected_at) ? { lastSelectedAt: iso(row.last_selected_at)! } : {}),
      ...(iso(row.last_recalled_at) ? { lastRecalledAt: iso(row.last_recalled_at)! } : {}),
      ...(iso(row.reviewed_at) ? { reviewedAt: iso(row.reviewed_at)! } : {}),
    }]));
  }
  async purgePerson(scope: PersonScope, limit: number): Promise<number> { return deleteOwned(this.pool, 'aeeis_memory_usage', scope, limit); }
  async close(): Promise<void> { await this.pool.end(); }
}
