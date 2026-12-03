import { channelRoom } from '../channel-metadata.js';
import { ChangeAuditService, InMemoryChangeAuditStore, type ChangeContext, type ChangeAuditApi } from '../change-audit.js';
import { memoryAuditInput, memorySnapshot, memorySnapshotIds } from '../memory-change-audit.js';
import { afterCollectionCursor, afterVersionCursor, decodeCollectionCursor, decodeVersionCursor, encodeCollectionCursor, encodeVersionCursor, recentFirst, scopedRecent, validateCollectionLimit, visibleRooms } from './collection-query.js';
import { isOwnedBy, type Ownership } from '../security/principal.js';
import type { ContextManifest, Goal, Id, MemoryEntry, Plan, ProjectionIntent, RunReceipt, Room } from "../contracts.js";
import { assertMemoryCommit, assertRoomCommit, assertTaskCommit } from './task-commit.js';
import { domainHandover, domainPurgeBatch, handoverSize } from '../domain-purge.js';
import type { PersonScope, RoomHandover } from '../person-purge.js';

export interface AeeisStore {
  commitRoomCreation(room: Room, intents?: ProjectionIntent[]): Promise<void>;
  commitRoomUpdate(expected: Room, next: Room, intents?: ProjectionIntent[]): Promise<void>;
  getRoom(id: Id): Promise<Room | undefined>;
  getRooms(scope?: Ownership, limit?: number, memberRoomIds?: string[]): Promise<Room[]>;
  getRoomsPage?(limit: number, cursor?: string): Promise<RoomPage>;
  commitGoalCreation(goal: Goal, intents?: ProjectionIntent[]): Promise<void>;
  commitPlanCreation(plan: Plan, intents?: ProjectionIntent[], reopenGoal?: boolean): Promise<void>;
  commitTaskTransition(expected: Plan, next: Plan, receipt: RunReceipt, intents?: ProjectionIntent[]): Promise<void>;
  saveGoal(goal: Goal): Promise<void>;
  getGoal(id: Id): Promise<Goal | undefined>;
  getGoals(scope?: Ownership, limit?: number): Promise<Goal[]>;
  getReadableGoals?(scope: Ownership, memberRoomIds: readonly string[]): Promise<Goal[]>;
  getGoalsPage?(scope: Ownership, limit: number, cursor?: string): Promise<GoalPage>;
  savePlan(plan: Plan): Promise<void>;
  getPlan(id: Id): Promise<Plan | undefined>;
  getPlans(goalId?: Id): Promise<Plan[]>;
  getPlansPage?(goalId: Id, limit: number, cursor?: string): Promise<PlanPage>;
  appendReceipt(receipt: RunReceipt): Promise<void>;
  getReceipts(planId: Id): Promise<RunReceipt[]>;
  readonly changeAudit?: ChangeAuditApi;
  saveMemory(memory: MemoryEntry, context?: ChangeContext): Promise<void>;
  commitMemoryUpdate(expected: MemoryEntry, next: MemoryEntry, context?: ChangeContext): Promise<void>;
  commitMemoryRevision(previous: MemoryEntry, next: MemoryEntry, context?: ChangeContext): Promise<void>;
  getMemories(goalId?: Id, limit?: number): Promise<MemoryEntry[]>;
  saveContextManifest(manifest: ContextManifest): Promise<void>;
  getContextManifest(id: Id): Promise<ContextManifest | undefined>;
  listProjectionIntents(): Promise<ProjectionIntent[]>;
  markProjectionIntentDispatched(id: Id, dispatchedAt?: string): Promise<void>;
  /**
   * Stage 4c: deletes a batch of the removed person's domain rows (see domain-purge.ts for what stays), and moves a
   * group handed to an administrator: the room, the person's goals in it, and their manifests and Goal memory.
   */
  purgePerson?(scope: PersonScope, limit: number): Promise<number>;
  handOverRoom?(handover: RoomHandover, limit: number): Promise<number>;
  close(): Promise<void>;
}
export interface GoalPage { goals: Goal[]; nextCursor?: string }
export interface PlanPage { plans: Plan[]; nextCursor?: string }
export interface RoomPage { rooms: Room[]; nextCursor?: string }

export class InMemoryStore implements AeeisStore {
  private readonly rooms = new Map<Id, Room>();
  private readonly goals = new Map<Id, Goal>();
  private readonly plans = new Map<Id, Plan>();
  private readonly receipts = new Map<Id, RunReceipt[]>();
  private readonly memories = new Map<Id, MemoryEntry>();
  private readonly manifests = new Map<Id, ContextManifest>();
  private readonly auditStore = new InMemoryChangeAuditStore();
  readonly changeAudit = new ChangeAuditService(this.auditStore, {
    read: entry => ({ records: Object.fromEntries(memorySnapshotIds(entry).map(id => [id, this.memories.get(id) ?? null])) }),
    restore: (entry, snapshot) => {
      for (const [id, memory] of Object.entries(memorySnapshot(entry, snapshot))) {
        if (memory === null) this.memories.delete(id); else this.memories.set(id, structuredClone(memory));
      }
    },
  });
  private readonly projectionIntents = new Map<Id, ProjectionIntent>();

  async commitRoomCreation(room: Room, intents: ProjectionIntent[] = []): Promise<void> {
    this.rooms.set(room.id, structuredClone(room));
    for (const intent of intents) this.projectionIntents.set(intent.id, structuredClone(intent));
  }

  async commitRoomUpdate(expected: Room, next: Room, intents: ProjectionIntent[] = []): Promise<void> {
    assertRoomCommit(this.rooms.get(expected.id), expected, next);
    this.rooms.set(next.id, structuredClone(next));
    for (const intent of intents) this.projectionIntents.set(intent.id, structuredClone(intent));
  }

  async getRoom(id: Id): Promise<Room | undefined> { const room = this.rooms.get(id); return room ? channelRoom(structuredClone(room)) : undefined; }
  async getRooms(scope?: Ownership, limit?: number, memberRoomIds?: string[]): Promise<Room[]> { return structuredClone(visibleRooms([...this.rooms.values()], scope, limit, memberRoomIds).map(channelRoom)); }
  async getRoomsPage(limit: number, cursor?: string): Promise<RoomPage> {
    validateCollectionLimit(limit);
    const pageCursor = decodeCollectionCursor(cursor);
    const selected = [...this.rooms.values()].filter(room => afterCollectionCursor(room, room.updatedAt, pageCursor)).sort(recentFirst(room => room.updatedAt));
    const page = selected.slice(0, limit + 1); const hasMore = page.length > limit; const visible = hasMore ? page.slice(0, limit) : page;
    return { rooms: structuredClone(visible.map(channelRoom)), ...(hasMore && visible.length ? { nextCursor: encodeCollectionCursor({ timestamp: visible.at(-1)!.updatedAt, id: visible.at(-1)!.id }) } : {}) };
  }

  async commitGoalCreation(goal: Goal, intents: ProjectionIntent[] = []): Promise<void> {
    this.goals.set(goal.id, structuredClone(goal));
    for (const intent of intents) this.projectionIntents.set(intent.id, structuredClone(intent));
  }

  async commitPlanCreation(plan: Plan, intents: ProjectionIntent[] = [], reopenGoal = false): Promise<void> {
    const goal = this.goals.get(plan.goalId);
    if (!goal) throw new Error('Plan creation references missing goal');
    if ([...this.plans.values()].some(existing => existing.goalId === plan.goalId && existing.version === plan.version && existing.id !== plan.id)) {
      throw new Error('Plan version already exists');
    }
    this.plans.set(plan.id, structuredClone(plan));
    for (const intent of intents) this.projectionIntents.set(intent.id, structuredClone(intent));
    if (reopenGoal && goal.status !== 'active') this.goals.set(goal.id, { ...goal, status: 'active' });
  }

  async commitTaskTransition(expected: Plan, next: Plan, receipt: RunReceipt, intents: ProjectionIntent[] = []): Promise<void> {
    assertTaskCommit(this.plans.get(expected.id), expected, next, receipt);
    const goal = this.goals.get(next.goalId);
    if (!goal) throw new Error('Task commit references missing goal');
    this.plans.set(next.id, structuredClone(next));
    this.receipts.set(next.id, [...(this.receipts.get(next.id) ?? []), structuredClone(receipt)]);
    for (const intent of intents) this.projectionIntents.set(intent.id, structuredClone(intent));
    if (next.nodes.every(node => node.status === 'succeeded')) this.goals.set(goal.id, { ...goal, status: 'completed' });
  }

  async saveGoal(goal: Goal): Promise<void> {
    this.goals.set(goal.id, structuredClone(goal));
  }

  async getGoal(id: Id): Promise<Goal | undefined> {
    const goal = this.goals.get(id);
    return goal ? structuredClone(goal) : undefined;
  }

  async getGoals(scope?: Ownership, limit?: number): Promise<Goal[]> {
    return structuredClone(scopedRecent([...this.goals.values()], goal => goal.createdAt, scope, limit));
  }
  async getReadableGoals(scope: Ownership, memberRoomIds: readonly string[]): Promise<Goal[]> {
    const roomIds = new Set(memberRoomIds);
    return structuredClone([...this.goals.values()].filter(goal => isOwnedBy(goal, scope) || ((goal.tenantId ?? 'local') === scope.tenantId && goal.roomId !== undefined && roomIds.has(goal.roomId))));
  }
  async getGoalsPage(scope: Ownership, limit: number, cursor?: string): Promise<GoalPage> {
    validateCollectionLimit(limit);
    const pageCursor = decodeCollectionCursor(cursor);
    const selected = [...this.goals.values()].filter(goal => isOwnedBy(goal, scope) && afterCollectionCursor(goal, goal.createdAt, pageCursor)).sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const page = selected.slice(0, limit + 1); const hasMore = page.length > limit; const visible = hasMore ? page.slice(0, limit) : page;
    return { goals: structuredClone(visible), ...(hasMore && visible.length ? { nextCursor: encodeCollectionCursor({ timestamp: visible.at(-1)!.createdAt, id: visible.at(-1)!.id }) } : {}) };
  }

  async savePlan(plan: Plan): Promise<void> {
    if ([...this.plans.values()].some(existing => existing.goalId === plan.goalId && existing.version === plan.version && existing.id !== plan.id)) {
      throw new Error('Plan version already exists');
    }
    this.plans.set(plan.id, structuredClone(plan));
  }

  async getPlan(id: Id): Promise<Plan | undefined> {
    const plan = this.plans.get(id);
    return plan ? structuredClone(plan) : undefined;
  }

  async getPlans(goalId?: Id): Promise<Plan[]> {
    return structuredClone([...this.plans.values()].filter((plan) => goalId === undefined || plan.goalId === goalId));
  }
  async getPlansPage(goalId: Id, limit: number, cursor?: string): Promise<PlanPage> {
    validateCollectionLimit(limit);
    const pageCursor = decodeVersionCursor(cursor);
    const selected = [...this.plans.values()].filter(plan => plan.goalId === goalId && afterVersionCursor(plan, pageCursor)).sort((left, right) => right.version - left.version || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const page = selected.slice(0, limit + 1); const hasMore = page.length > limit; const visible = hasMore ? page.slice(0, limit) : page;
    return { plans: structuredClone(visible), ...(hasMore && visible.length ? { nextCursor: encodeVersionCursor({ version: visible.at(-1)!.version, id: visible.at(-1)!.id }) } : {}) };
  }

  async appendReceipt(receipt: RunReceipt): Promise<void> {
    const existing = this.receipts.get(receipt.planId) ?? [];
    existing.push(structuredClone(receipt));
    this.receipts.set(receipt.planId, existing);
  }

  async getReceipts(planId: Id): Promise<RunReceipt[]> {
    return structuredClone(this.receipts.get(planId) ?? []);
  }

  async saveMemory(memory: MemoryEntry, context?: ChangeContext): Promise<void> {
    await this.auditStore.transaction(log => {
      const previous = this.memories.get(memory.id);
      log.append(memoryAuditInput(memory, previous ? { [memory.id]: previous } : null, { [memory.id]: memory }, 'memory.save', context));
      this.memories.set(memory.id, structuredClone(memory));
    });
  }

  async commitMemoryUpdate(expected: MemoryEntry, next: MemoryEntry, context?: ChangeContext): Promise<void> {
    await this.auditStore.transaction(log => {
      assertMemoryCommit(this.memories.get(expected.id), expected, next);
      log.append(memoryAuditInput(next, { [expected.id]: expected }, { [next.id]: next }, 'memory.update', context));
      this.memories.set(next.id, structuredClone(next));
    });
  }

  async commitMemoryRevision(previous: MemoryEntry, next: MemoryEntry, context?: ChangeContext): Promise<void> {
    await this.auditStore.transaction(log => {
      assertMemoryCommit(this.memories.get(previous.id), previous, previous);
      if (this.memories.has(next.id)) throw new Error('Memory revision already exists');
      const superseded = { ...previous, state: 'superseded' as const, updatedAt: next.updatedAt };
      log.append(memoryAuditInput(previous, { [previous.id]: previous, [next.id]: null }, { [previous.id]: superseded, [next.id]: next }, 'memory.correct', context));
      this.memories.set(previous.id, structuredClone(superseded));
      this.memories.set(next.id, structuredClone(next));
    });
  }

  async getMemories(goalId?: Id, limit?: number): Promise<MemoryEntry[]> {
    validateCollectionLimit(limit);
    const memories = [...this.memories.values()].filter((memory) => goalId === undefined || memory.goalId === goalId);
    if (limit !== undefined) memories.sort(recentFirst(memory => memory.updatedAt));
    return structuredClone(limit === undefined ? memories : memories.slice(0, limit));
  }

  async saveContextManifest(manifest: ContextManifest): Promise<void> {
    this.manifests.set(manifest.id, structuredClone(manifest));
  }

  async getContextManifest(id: Id): Promise<ContextManifest | undefined> {
    const manifest = this.manifests.get(id);
    return manifest ? structuredClone(manifest) : undefined;
  }

  async listProjectionIntents(): Promise<ProjectionIntent[]> { return structuredClone([...this.projectionIntents.values()].filter(intent => intent.status === 'pending')); }
  async markProjectionIntentDispatched(id: Id, dispatchedAt = new Date().toISOString()): Promise<void> {
    const intent = this.projectionIntents.get(id); if (!intent) return;
    this.projectionIntents.set(id, { ...intent, status: 'dispatched', dispatchedAt });
  }

  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    const batch = domainPurgeBatch({
      rooms: [...this.rooms.values()], goals: [...this.goals.values()], plans: [...this.plans.values()], receipts: [...this.receipts.values()].flat(),
      memories: [...this.memories.values()], manifests: [...this.manifests.values()], projectionIntents: [...this.projectionIntents.values()],
    }, scope, limit);
    const ids = new Set(batch.ids);
    switch (batch.kind) {
      case 'receipts': for (const [planId, list] of [...this.receipts]) this.receipts.set(planId, list.filter(receipt => !ids.has(receipt.id))); break;
      case 'plans': for (const id of ids) { this.plans.delete(id); this.receipts.delete(id); } break;
      case 'memories': for (const id of ids) this.memories.delete(id); break;
      case 'manifests': for (const id of ids) this.manifests.delete(id); break;
      case 'goals': for (const id of ids) this.goals.delete(id); break;
      case 'projectionIntents': for (const id of ids) this.projectionIntents.delete(id); break;
      case 'rooms': for (const id of ids) this.rooms.delete(id); break;
      case undefined: break;
    }
    return batch.ids.length;
  }
  async handOverRoom(handover: RoomHandover, _limit: number): Promise<number> {
    const changes = domainHandover({ rooms: [...this.rooms.values()], goals: [...this.goals.values()], manifests: [...this.manifests.values()], memories: [...this.memories.values()] }, handover, new Date().toISOString());
    for (const room of changes.rooms) this.rooms.set(room.id, room);
    for (const goal of changes.goals) this.goals.set(goal.id, goal);
    for (const manifest of changes.manifests) this.manifests.set(manifest.id, manifest);
    for (const memory of changes.memories) this.memories.set(memory.id, memory);
    return handoverSize(changes);
  }
  async close(): Promise<void> {}
}
