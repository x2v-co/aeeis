import type pg from 'pg';

/**
 * Removing a member (stage 4c) deletes everything in that person's scope, one store at a time, in batches. Every store
 * that keeps a person's rows answers `purgePerson`: delete up to `limit` of this person's rows and say how many went.
 * The removal job calls it again until it answers 0, saving its progress between batches, so a stopped job picks up
 * where it was.
 *
 * Row-level security only keeps tenants apart. Deleting the wrong person inside the same tenant is prevented only by
 * the query conditions, so every delete names both the tenant and the person: `deleteOwned` builds that condition
 * itself and callers can only add to it.
 */
export interface PersonScope { tenantId: string; owner: string }
export interface PersonPurge { purgePerson(scope: PersonScope, limit: number): Promise<number> }

/** A group the removed person owned, handed to the administrator who removed them. */
export interface RoomHandover { roomId: string; tenantId: string; from: string; to: string }
/** Moves one group's rows from the removed owner to the administrator, a batch at a time; 0 means done. */
export interface RoomHandoverTarget { handOverRoom(handover: RoomHandover, limit: number): Promise<number> }

const identifier = /^[a-z_][a-z0-9_]*$/;
function checkIdentifier(value: string): string {
  if (!identifier.test(value)) throw new Error(`Not a plain SQL identifier: ${value}`);
  return value;
}

/**
 * Deletes up to `limit` rows of one person: `<tenant> = $1 AND <owner> = $2`, plus any further condition (which may
 * use $3 onwards). Column expressions are fixed strings in the code, never input.
 */
export async function deleteOwned(pool: Pick<pg.Pool, 'query'>, table: string, scope: PersonScope, limit: number,
  columns: { tenant?: string; owner?: string } = {}, extra?: { where: string; values: unknown[] }): Promise<number> {
  const name = checkIdentifier(table);
  const tenant = columns.tenant ?? 'tenant_id', owner = columns.owner ?? 'owner';
  if (!scope.tenantId || !scope.owner) throw new Error('A person purge needs both a tenant and a person');
  const where = `${tenant} = $1 AND ${owner} = $2${extra ? ` AND (${extra.where})` : ''}`;
  const values = [scope.tenantId, scope.owner, ...(extra?.values ?? [])];
  const result = await pool.query(`DELETE FROM ${name} WHERE ctid IN (SELECT ctid FROM ${name} WHERE ${where} LIMIT $${values.length + 1})`, [...values, batchLimit(limit)]);
  return result.rowCount ?? 0;
}

export function batchLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new Error('A purge batch is 1 to 10000 rows');
  return limit;
}

/** In-memory stores: drops up to `limit` matching items and says how many went. */
export function dropMatching<T>(items: T[], matches: (item: T) => boolean, limit: number): { kept: T[]; dropped: number } {
  let dropped = 0;
  const kept = items.filter(item => {
    if (dropped < batchLimit(limit) && matches(item)) { dropped += 1; return false; }
    return true;
  });
  return { kept, dropped };
}

/** Same for a Map, by value. */
export function dropFromMap<K, V>(map: Map<K, V>, matches: (value: V, key: K) => boolean, limit: number): number {
  let dropped = 0;
  for (const [key, value] of [...map]) {
    if (dropped >= batchLimit(limit)) break;
    if (matches(value, key)) { map.delete(key); dropped += 1; }
  }
  return dropped;
}

/** The person's own rows, the way most stores name them. Missing owner/tenant on legacy rows read as `owner`/`local`. */
export function ownedBy(scope: PersonScope) {
  return (item: { owner?: string | undefined; tenantId?: string | undefined }) => (item.owner ?? 'owner') === scope.owner && (item.tenantId ?? 'local') === scope.tenantId;
}
