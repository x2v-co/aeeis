import type { AgentRun } from '../runtime/contracts.js';
import { NotFound, type RunRepository } from '../runtime/repository.js';
import { InMemoryRunShareStore } from '../runtime/run-shares.js';
import { InMemoryThreadShareStore } from '../runtime/thread-shares.js';
import { assertFollowupParent, assertMembershipUnchanged, assertUnthreaded, prepareAttachment, threadSchema, ThreadConflict, validateThreadSequence, type Thread } from '../runtime/threads.js';
import { isOwnedBy, type Ownership } from '../security/principal.js';
import { scopedRecent, validateCollectionLimit } from './collection-query.js';
import { batchLimit } from '../person-purge.js';
import { assertWorkingMemoryUnchanged } from '../runtime/working-memory.js';
import { assertThreadHistoryUnchanged } from '../runtime/thread-history.js';
import { assertFollowupCheckpoint, assertFollowupCommit, assertSameFollowup, FollowupLocks, type ThreadFollowup } from '../runtime/thread-followups.js';

/** Ephemeral adapter with the same serial write and ownership contract as file mode. */
export class InMemoryRunRepository implements RunRepository {
  readonly shares = new InMemoryRunShareStore();
  readonly threadShares = new InMemoryThreadShareStore();
  private runs = new Map<string, AgentRun>();
  private threads = new Map<string, Thread>();
  private followups = new Map<string, ThreadFollowup>();
  private followupLocks = new FollowupLocks();
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => undefined);
    return next;
  }
  create(run: AgentRun): Promise<void> {
    return this.serial(async () => {
      assertUnthreaded(run);
      if (this.runs.has(run.id)) throw new Error('Run already exists');
      this.runs.set(run.id, structuredClone(run));
    });
  }
  async get(id: string, scope?: Ownership): Promise<AgentRun> {
    const run = this.runs.get(id);
    if (!run || (scope && !isOwnedBy(run, scope))) throw new NotFound('Unknown run');
    return structuredClone(run);
  }
  async list(scope?: Ownership, limit?: number): Promise<AgentRun[]> {
    return structuredClone(scopedRecent([...this.runs.values()], run => run.updatedAt, scope, limit));
  }
  purgePerson(scope: Ownership, limit: number, forget?: (runIds: string[]) => Promise<void>): Promise<number> {
    return this.serial(async () => {
      const runs = [...this.runs.values()].filter(run => isOwnedBy(run, scope)).slice(0, batchLimit(limit)).map(run => run.id);
      if (runs.length) {
        await forget?.(runs);
        await this.shares.purgeFor(runs);
        for (const id of runs) this.runs.delete(id);
        return runs.length;
      }
      const threads = [...this.threads.values()].filter(thread => isOwnedBy(thread, scope)).slice(0, batchLimit(limit)).map(thread => thread.id);
      await this.threadShares.purgeFor(threads);
      for (const [key, followup] of [...this.followups]) if (threads.includes(followup.threadId)) this.followups.delete(key);
      for (const id of threads) this.threads.delete(id);
      return threads.length;
    });
  }
  createThread(thread: Thread, initialRunId?: string): Promise<void> {
    return this.serial(async () => {
      const record = threadSchema.parse(thread);
      if (this.threads.has(record.id)) throw new ThreadConflict('Thread already exists');
      const root = initialRunId === undefined ? undefined : await this.get(initialRunId, record);
      if (root) { assertUnthreaded(root); prepareAttachment(root, record, undefined, 0); }
      this.threads.set(record.id, record);
      if (root) this.runs.set(root.id, root);
    });
  }
  async getThread(id: string, scope?: Ownership): Promise<Thread> {
    const thread = this.threads.get(id);
    if (!thread || (scope && !isOwnedBy(thread, scope))) throw new NotFound('Unknown thread');
    return structuredClone(thread);
  }
  listRunsByThread(id: string, scope?: Ownership, limit?: number, afterSequence = 0): Promise<AgentRun[]> {
    return this.serial(async () => {
      validateCollectionLimit(limit);
      validateThreadSequence(afterSequence);
      const thread = await this.getThread(id, scope);
      return structuredClone([...this.runs.values()].filter(run => run.threadId === id && run.threadSequence! > afterSequence && isOwnedBy(run, thread))
        .sort((a, b) => a.threadSequence! - b.threadSequence!).slice(0, limit));
    });
  }
  latestRunByThread(id: string, scope?: Ownership): Promise<AgentRun | undefined> {
    return this.serial(async () => {
      const thread = await this.getThread(id, scope);
      const latest = [...this.runs.values()].filter(run => run.threadId === id && isOwnedBy(run, thread))
        .sort((a, b) => b.threadSequence! - a.threadSequence!)[0];
      return latest && structuredClone(latest);
    });
  }
  createRunInThread(input: AgentRun, threadId: string, parentRunId?: string, scope?: Ownership, parentSnapshot?: string | number, followup?: ThreadFollowup): Promise<AgentRun> {
    return this.serial(async () => {
      const thread = await this.getThread(threadId, scope), run = structuredClone(input);
      if (followup) {
        const reservation = this.followups.get(`${threadId}/${followup.keyHash}`);
        if (!reservation) throw new ThreadConflict('Missing follow-up reservation');
        assertSameFollowup(reservation, followup.requestHash);
        assertFollowupCommit(reservation, run, threadId, parentRunId);
        parentSnapshot = reservation.contextSnapshot.parentHistoryHash ?? reservation.parentRevision;
      }
      assertUnthreaded(run);
      if (this.runs.has(run.id)) throw new ThreadConflict('Run already exists');
      const parent = parentRunId === undefined ? undefined : await this.get(parentRunId, thread);
      assertFollowupParent(parent, parentSnapshot);
      const last = [...this.runs.values()].filter(item => item.threadId === threadId).reduce((max, item) => Math.max(max, item.threadSequence!), 0);
      prepareAttachment(run, thread, parent, last);
      this.runs.set(run.id, structuredClone(run));
      if (followup) this.followups.set(`${threadId}/${followup.keyHash}`, structuredClone({ ...followup, state: 'completed' }));
      return run;
    });
  }
  async withThreadFollowupLock<T>(threadId: string, keyHash: string, scope: Ownership, operation: () => Promise<T>): Promise<T> {
    await this.getThread(threadId, scope);
    return this.followupLocks.withLock(`${threadId}/${keyHash}`, operation);
  }
  async getThreadFollowup(threadId: string, keyHash: string, scope: Ownership): Promise<ThreadFollowup | undefined> {
    await this.getThread(threadId, scope);
    const record = this.followups.get(`${threadId}/${keyHash}`);
    return record && structuredClone(record);
  }
  saveThreadFollowup(record: ThreadFollowup, scope: Ownership): Promise<void> {
    return this.serial(async () => {
      await this.getThread(record.threadId, scope);
      const key = `${record.threadId}/${record.keyHash}`, before = this.followups.get(key);
      assertFollowupCheckpoint(before, record);
      this.followups.set(key, structuredClone(record));
    });
  }
  async *pendingThreadFollowups(): AsyncIterable<ThreadFollowup> {
    for (const record of [...this.followups.values()]) if (record.state === 'reserved') yield structuredClone(record);
  }
  attachRunToThread(runId: string, threadId: string, parentRunId?: string, scope?: Ownership): Promise<AgentRun> {
    return this.serial(async () => {
      const thread = await this.getThread(threadId, scope);
      const run = await this.get(runId, thread);
      const parent = parentRunId === undefined ? undefined : await this.get(parentRunId, thread);
      const lastSequence = [...this.runs.values()].filter(item => item.threadId === threadId).reduce((max, item) => Math.max(max, item.threadSequence!), 0);
      if (prepareAttachment(run, thread, parent, lastSequence)) this.runs.set(runId, structuredClone(run));
      return run;
    });
  }
  mutate(id: string, change: (run: AgentRun) => void | Promise<void>, scope?: Ownership): Promise<AgentRun> {
    return this.serial(async () => {
      const before = await this.get(id, scope), run = structuredClone(before);
      await change(run);
      if (!isOwnedBy(run, { owner: before.owner, tenantId: before.tenantId ?? 'local' })) throw new Error('Run ownership is immutable');
      assertMembershipUnchanged(before, run);
      assertWorkingMemoryUnchanged(before.workingMemory, run.workingMemory);
      assertThreadHistoryUnchanged(before.context.threadHistory, run.context.threadHistory);
      if (run.events.length < before.events.length || before.events.some((event, index) => event.id !== run.events[index]?.id)) throw new Error('Run events are append-only');
      run.revision++; run.updatedAt = new Date().toISOString();
      this.runs.set(id, structuredClone(run));
      return run;
    });
  }
  async close(): Promise<void> { await this.queue; }
}
