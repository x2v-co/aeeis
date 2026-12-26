import type { Ownership } from '../security/principal.js';
import type { AgentRun } from './contracts.js';
import type { RunRepository } from './repository.js';

/** A small value computed from one Run alone: no clock, no viewer, no other record. `name` identifies it in the cache. */
export interface RunProjection<T> { readonly name: string; project(run: AgentRun): T }
/** Which Run row a value was computed from. `version` changes with every write of that row. */
export interface RunVersion { id: string; version: string }
export interface RunProjectionPage<T> { items: T[]; nextCursor?: string }

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value)) freeze(item); }
  return value;
}

/** How many Runs are read in full at once; a Run can be several megabytes. */
const LOAD_BATCH = 8;

/**
 * Remembers projections of Runs that have not been written since.
 *
 * A Run is one sealed document (1.7 MB on average for the newest 51 in production, 2026-12-16), so its title or status
 * can only be read by loading, decrypting and parsing all of it. An open workbench asks for the same 50 titles and the
 * same task statuses every few seconds, and that alone kept the API and Postgres at about a core each.
 *
 * This is never a source of truth: the caller reads the current row versions from storage first, every time, with the
 * owner's scope applied there. A changed Run has another version, so it is loaded again; nothing depends on a change
 * notice. Values are shared between callers and therefore frozen.
 */
export class RunProjectionCache {
  private readonly values = new Map<string, { version: string; value: unknown }>();
  constructor(private readonly maxEntries = 5000) {}
  async read<T>(projection: RunProjection<T>, rows: readonly RunVersion[], load: (ids: string[]) => Promise<Array<{ version: string; run: AgentRun }>>): Promise<Map<string, T>> {
    const found = new Map<string, T>();
    const missing: string[] = [];
    for (const row of rows) {
      const key = `${projection.name}:${row.id}`, hit = this.values.get(key);
      if (hit?.version !== row.version) { missing.push(row.id); continue; }
      // Least recently used entries go first.
      this.values.delete(key); this.values.set(key, hit);
      found.set(row.id, hit.value as T);
    }
    for (let at = 0; at < missing.length; at += LOAD_BATCH) {
      // Stored under the version that came with the state, which may be newer than the one asked for.
      for (const { version, run } of await load(missing.slice(at, at + LOAD_BATCH))) {
        const value = freeze(structuredClone(projection.project(run)));
        found.set(run.id, value);
        const key = `${projection.name}:${run.id}`;
        this.values.delete(key); this.values.set(key, { version, value });
        if (this.values.size > this.maxEntries) this.values.delete(this.values.keys().next().value!);
      }
    }
    return found;
  }
  clear(): void { this.values.clear(); }
}

/** One Run's projection; repositories without a projection cache load the Run. Throws NotFound like `get`. */
export async function projectRun<T>(repository: RunRepository, projection: RunProjection<T>, id: string, scope: Ownership): Promise<T> {
  return repository.projected ? repository.projected(projection, id, scope) : projection.project(await repository.get(id, scope));
}
/**
 * Several Runs' projections, read together where the repository can. `value(id)` returns one or throws what `projectRun`
 * would throw for it, so one unreadable Run never hides the others.
 */
export async function projectRunsById<T>(repository: RunRepository, projection: RunProjection<T>, ids: readonly string[], scope: Ownership): Promise<{ value(id: string): T }> {
  const wanted = [...new Set(ids)];
  const results = new Map<string, { value: T } | { error: unknown }>();
  try {
    if (repository.projectedMany) for (const [id, value] of await repository.projectedMany(projection, wanted, scope)) results.set(id, { value });
  } catch { results.clear(); /* one of them cannot be read: ask for each by itself below */ }
  // What the shared read did not return is asked for by itself, which also gives the exact error.
  await Promise.all(wanted.filter(id => !results.has(id)).map(async id => {
    try { results.set(id, { value: await projectRun(repository, projection, id, scope) }); }
    catch (error) { results.set(id, { error }); }
  }));
  return { value: id => {
    const result = results.get(id);
    if (!result) throw new Error(`Run was not requested: ${id}`);
    if ('error' in result) throw result.error;
    return result.value;
  } };
}
/** The owner's newest Runs, as `list(scope, limit)` orders them. */
export async function projectRuns<T>(repository: RunRepository, projection: RunProjection<T>, scope: Ownership, limit?: number): Promise<T[]> {
  if (repository.projectedPage && limit !== undefined) return (await repository.projectedPage(projection, scope, limit)).items;
  return (await repository.list(scope, limit)).map(run => projection.project(run));
}
