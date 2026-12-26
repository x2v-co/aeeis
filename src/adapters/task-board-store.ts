import { acquireFileWriter, releaseFileWriter } from './file-writer-lock.js';
import { persistBoardAction } from '../task-board-controls.js';
import type { SessionEvent } from '../session-events.js';
import pg from 'pg';
import { mkdir, open, readFile, rename, unlink, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createPostgresPool } from './postgres-pool.js';
import { deleteOwned, dropMatching, type PersonScope, type RoomHandover } from '../person-purge.js';
import { withPostgresMigrationLock } from './postgres-migration.js';

export const taskBoardMigration = `-- PR3: relation and rebuildable control projection; audit stays in SessionEvent.
-- Rollback (stop commands/pump and export these tables first):
-- BEGIN; DROP TABLE IF EXISTS aeeis_task_board_controls; DROP TABLE IF EXISTS aeeis_room_tasks; COMMIT;
-- Revert init/TENANT_POLICIES too; retain a reader for channel-task-action/2 audits.
CREATE TABLE IF NOT EXISTS aeeis_room_tasks (
  tenant_id text NOT NULL, owner text NOT NULL, room_id text NOT NULL,
  conversation_id text NOT NULL, task_id text NOT NULL, source_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, owner, room_id, conversation_id, task_id)
);
CREATE INDEX IF NOT EXISTS aeeis_room_tasks_task_idx ON aeeis_room_tasks (tenant_id, owner, conversation_id, task_id);
CREATE TABLE IF NOT EXISTS aeeis_task_board_controls (
  tenant_id text NOT NULL, owner text NOT NULL, room_id text NOT NULL,
  conversation_id text NOT NULL, task_id text NOT NULL, version bigint NOT NULL DEFAULT 0,
  observed_run_id text, observed_run_revision bigint,
  override_column text CHECK (override_column IN ('capture','ready','doing','blocked','review','done')),
  accepted_run_id text, last_action_event_id text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, owner, room_id, conversation_id, task_id),
  CHECK ((observed_run_id IS NULL) = (observed_run_revision IS NULL))
);
ALTER TABLE aeeis_room_tasks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aeeis_tenant ON aeeis_room_tasks;
CREATE POLICY aeeis_tenant ON aeeis_room_tasks
  USING (current_setting('aeeis.system', true) = 'on' OR tenant_id = current_setting('aeeis.tenant_id', true))
  WITH CHECK (current_setting('aeeis.system', true) = 'on' OR tenant_id = current_setting('aeeis.tenant_id', true));
ALTER TABLE aeeis_task_board_controls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS aeeis_tenant ON aeeis_task_board_controls;
CREATE POLICY aeeis_tenant ON aeeis_task_board_controls
  USING (current_setting('aeeis.system', true) = 'on' OR tenant_id = current_setting('aeeis.tenant_id', true))
  WITH CHECK (current_setting('aeeis.system', true) = 'on' OR tenant_id = current_setting('aeeis.tenant_id', true));
`;
// Keep in sync with src/adapters/migrations/010-room-tasks-by-room.sql.
export const roomTasksByRoomMigration = `-- Stage 3 (others-talk-to-your-bot §11.8): a group task someone other than the room owner keeps in their own chat.
-- The group board lists those relations by room, whoever's scope they are in.
-- Rollback: DROP INDEX IF EXISTS aeeis_room_tasks_room_idx;
CREATE INDEX IF NOT EXISTS aeeis_room_tasks_room_idx ON aeeis_room_tasks (tenant_id, room_id, created_at DESC);
`;
const relationSchema = z.object({ tenantId: z.string(), owner: z.string(), roomId: z.string(), conversationId: z.string(), taskId: z.string(), sourceId: z.string() }).strict();
export type RoomTask = z.infer<typeof relationSchema>;
/** `excludeOwner` leaves out the room owner's own relations; `limit` keeps only the newest rows. */
export interface RoomTaskQuery { excludeOwner?: string; limit?: number }
const boundedLimit = (limit: number | undefined) => {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid room task limit');
  return limit;
};
export interface TaskBoardStore {
  repair?(events: SessionEvent[]): Promise<void>;
  init(): Promise<void>;
  link(relation: RoomTask): Promise<void>;
  list(roomId: string, owner: string, tenantId: string): Promise<RoomTask[]>;
  /** Relations that name this room in this tenant, whoever's scope the task lives in (§11.8 placeholders). Newest first. */
  inRoom(roomId: string, tenantId: string, options?: RoomTaskQuery): Promise<RoomTask[]>;
  /** Bounded cyclic recovery inventory, including inactive rooms. */
  page(after?: string, limit?: number): Promise<{ items: RoomTask[]; next?: string }>;
  /**
   * Stage 4c: deletes up to `limit` of the removed person's cards (relations in their scope, in any room), then the
   * board controls of the rooms they still own (owner = the room owner there).
   */
  purgePerson?(scope: PersonScope, limit: number): Promise<number>;
  /** Stage 4c: a group handed to an administrator keeps its board controls under the new owner. */
  handOverRoom?(handover: RoomHandover, limit: number): Promise<number>;
  close(): Promise<void>;
}
const key = (row: RoomTask) => JSON.stringify([row.tenantId, row.owner, row.roomId, row.conversationId, row.taskId]);
/**
 * Links only the relations a store does not hold yet. `link` never changes an existing row, and boards are read every few
 * seconds with dozens of tasks: one read finds the missing ones instead of one write each.
 */
export async function linkMissing(store: TaskBoardStore, relations: readonly RoomTask[]): Promise<void> {
  const known = new Set<string>(), read = new Set<string>();
  for (const row of relations) {
    const board = JSON.stringify([row.tenantId, row.owner, row.roomId]);
    if (!read.has(board)) { read.add(board); for (const held of await store.list(row.roomId, row.owner, row.tenantId)) known.add(key(held)); }
    if (known.has(key(row))) continue;
    await store.link(row); known.add(key(row));
  }
}
export class InMemoryTaskBoardStore implements TaskBoardStore {
  protected rows: RoomTask[] = [];
  async init(): Promise<void> {}
  async link(row: RoomTask): Promise<void> { relationSchema.parse(row); if (!this.rows.some(item => key(item) === key(row))) this.rows.push(structuredClone(row)); }
  async list(roomId: string, owner: string, tenantId: string): Promise<RoomTask[]> { return structuredClone(this.rows.filter(row => row.roomId === roomId && row.owner === owner && row.tenantId === tenantId)); }
  async inRoom(roomId: string, tenantId: string, options: RoomTaskQuery = {}): Promise<RoomTask[]> {
    const limit = boundedLimit(options.limit);
    const rows = this.rows.filter(row => row.roomId === roomId && row.tenantId === tenantId && row.owner !== options.excludeOwner).reverse();
    return structuredClone(limit === undefined ? rows : rows.slice(0, limit));
  }
  async page(after?: string, limit = 25): Promise<{ items: RoomTask[]; next?: string }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Invalid board scan limit');
    const rows = this.rows.filter(row => !after || key(row) > after).sort((a,b) => key(a) < key(b) ? -1 : 1);
    const items = structuredClone(rows.slice(0, limit)); return { items, ...(rows.length > limit ? { next: key(items.at(-1)!) } : {}) };
  }
  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    const { kept, dropped } = dropMatching(this.rows, row => row.owner === scope.owner && row.tenantId === scope.tenantId, limit);
    if (dropped) await this.replaceRows(kept);
    return dropped;
  }
  /** Board controls live only in PostgreSQL; relations are always the card owner's. */
  async handOverRoom(_handover: RoomHandover, _limit: number): Promise<number> { return 0; }
  protected async replaceRows(rows: RoomTask[]): Promise<void> { this.rows = rows; }
  async close(): Promise<void> {}
}
/** SessionEvent is the durable operation journal. A crash between that atomic
 * fsync/rename and relation repair is recovered by the next board read/sweep. */
export class FileTaskBoardStore extends InMemoryTaskBoardStore {
  private lock: { handle: FileHandle; token: string } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) { super(); }
  override async init(): Promise<void> {
    if (this.lock) return;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    this.lock = await acquireFileWriter(`${this.path}.lock`);
    try { this.rows = z.array(relationSchema).parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { await this.close(); throw error; } }
  }
  override link(row: RoomTask): Promise<void> {
    const work = this.queue.then(async () => {
      if (!this.lock) throw new Error('Task board store is closed');
      relationSchema.parse(row); if (this.rows.some(item => key(item) === key(row))) return;
      const rows = [...this.rows, row], temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temp, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(rows)); await file.sync(); } finally { await file.close(); }
        await rename(temp, this.path);
        const directory = await open(dirname(this.path), 'r'); try { await directory.sync(); } finally { await directory.close(); }
        this.rows = rows;
      } finally { await unlink(temp).catch(() => undefined); }
    });
    this.queue = work.catch(() => undefined); return work;
  }
  protected override replaceRows(rows: RoomTask[]): Promise<void> {
    const work = this.queue.then(async () => {
      if (!this.lock) throw new Error('Task board store is closed');
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temp, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(rows)); await file.sync(); } finally { await file.close(); }
        await rename(temp, this.path);
        this.rows = rows;
      } finally { await unlink(temp).catch(() => undefined); }
    });
    this.queue = work.catch(() => undefined); return work;
  }
  override async close(): Promise<void> { await this.queue; if (this.lock) { await releaseFileWriter(`${this.path}.lock`,this.lock); this.lock = undefined; } }
}
export class PostgresTaskBoardStore implements TaskBoardStore {
  private readonly pool: pg.Pool;
  constructor(url: string) { this.pool = createPostgresPool(url); }
  async init(): Promise<void> { await withPostgresMigrationLock(this.pool, 'task-board-controls', async client => { await client.query(taskBoardMigration); await client.query(roomTasksByRoomMigration); }); }
  async link(row: RoomTask): Promise<void> {
    relationSchema.parse(row);
    await this.pool.query(`INSERT INTO aeeis_room_tasks(tenant_id,owner,room_id,conversation_id,task_id,source_id) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [row.tenantId,row.owner,row.roomId,row.conversationId,row.taskId,row.sourceId]);
  }
  async repair(events: SessionEvent[]): Promise<void> {
    if (!events.length) return;
    const client = await this.pool.connect(), first = events[0]!;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${first.tenantId}:${first.owner}:${first.roomId}`]);
      for (const event of events) await persistBoardAction(client,event);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
  }
  async list(roomId: string, owner: string, tenantId: string): Promise<RoomTask[]> {
    const result = await this.pool.query('SELECT * FROM aeeis_room_tasks WHERE room_id=$1 AND owner=$2 AND tenant_id=$3 ORDER BY conversation_id,task_id', [roomId,owner,tenantId]); return result.rows.map(decode);
  }
  async inRoom(roomId: string, tenantId: string, options: RoomTaskQuery = {}): Promise<RoomTask[]> {
    const limit = boundedLimit(options.limit);
    const result = await this.pool.query(`SELECT * FROM aeeis_room_tasks WHERE room_id=$1 AND tenant_id=$2 AND ($3::text IS NULL OR owner<>$3)
      ORDER BY created_at DESC,owner,conversation_id,task_id${limit === undefined ? '' : ' LIMIT $4'}`, limit === undefined ? [roomId,tenantId,options.excludeOwner ?? null] : [roomId,tenantId,options.excludeOwner ?? null,limit]);
    return result.rows.map(decode);
  }
  async page(after?: string, limit = 25): Promise<{ items: RoomTask[]; next?: string }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('Invalid board scan limit');
    const parts = after ? z.array(z.string()).length(5).parse(JSON.parse(after)) : ['', '', '', '', ''];
    const result = await this.pool.query(`SELECT * FROM aeeis_room_tasks WHERE (tenant_id,owner,room_id,conversation_id,task_id)>($1,$2,$3,$4,$5) ORDER BY tenant_id,owner,room_id,conversation_id,task_id LIMIT $6`, [...parts,limit + 1]);
    const items = result.rows.slice(0,limit).map(decode); return { items, ...(result.rows.length > limit ? { next: key(items.at(-1)!) } : {}) };
  }
  /** Relations by tenant_id and owner (the card owner), then controls by tenant_id and owner (the room owner). */
  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    return await deleteOwned(this.pool, 'aeeis_room_tasks', scope, limit) || deleteOwned(this.pool, 'aeeis_task_board_controls', scope, limit);
  }
  async handOverRoom(handover: RoomHandover, _limit: number): Promise<number> {
    return (await this.pool.query('UPDATE aeeis_task_board_controls SET owner=$4 WHERE tenant_id=$1 AND owner=$2 AND room_id=$3', [handover.tenantId, handover.from, handover.roomId, handover.to])).rowCount ?? 0;
  }
  async close(): Promise<void> { await this.pool.end(); }
}
function decode(row: Record<string,string>): RoomTask { return relationSchema.parse({ tenantId: row.tenant_id, owner: row.owner, roomId: row.room_id, conversationId: row.conversation_id, taskId: row.task_id, sourceId: row.source_id }); }
