import type { ContextManifest, Goal, Id, MemoryEntry, Plan, ProjectionIntent, RunReceipt, Room } from './contracts.js';
import { batchLimit, ownedBy, type PersonScope, type RoomHandover } from './person-purge.js';

/**
 * Stage 4c: what removing a person deletes from the domain store (rooms, goals, plans, receipts, Goal memory, context
 * manifests, projection intents), and what a group handed to an administrator moves. One pure plan, so the in-memory
 * and JSON stores decide the same way; PostgreSQL does the same in SQL (postgres-store.ts).
 *
 * What stays: a goal the person started in someone else's group belongs to that group, like their messages there;
 * the goal, its plans and receipts, and the manifests and memories tied to it stay. Everything else of theirs goes:
 * their own rooms that were not handed over (the handover already moved the others to the administrator), goals with
 * no room or in their own rooms, and those goals' plans and receipts. Manifests and Goal memory of goals in any group
 * someone else owns (handed-over groups included) stay with that group.
 */
export interface DomainCollections {
  rooms: readonly Room[];
  goals: readonly Goal[];
  plans: readonly Plan[];
  receipts: readonly RunReceipt[];
  memories: readonly MemoryEntry[];
  manifests: readonly ContextManifest[];
  projectionIntents: readonly ProjectionIntent[];
}
export type DomainPurgeKind = 'receipts' | 'plans' | 'memories' | 'manifests' | 'goals' | 'projectionIntents' | 'rooms';
/** One batch: ids of one collection, children before parents. Empty when nothing of the person's is left. */
export interface DomainPurgeBatch { kind?: DomainPurgeKind; ids: Id[] }

/** Goals of this person that stay: they are in a group someone else owns. */
export function keptGoalIds(state: Pick<DomainCollections, 'rooms' | 'goals'>, scope: PersonScope): Set<Id> {
  const mine = ownedBy(scope);
  const othersRooms = new Set(state.rooms.filter(room => (room.tenantId ?? 'local') === scope.tenantId && !mine(room)).map(room => room.id));
  return new Set(state.goals.filter(goal => mine(goal) && goal.roomId !== undefined && othersRooms.has(goal.roomId)).map(goal => goal.id));
}

export function domainPurgeBatch(state: DomainCollections, scope: PersonScope, limit: number): DomainPurgeBatch {
  const n = batchLimit(limit), mine = ownedBy(scope), kept = keptGoalIds(state, scope);
  const othersRooms = new Set(state.rooms.filter(room => (room.tenantId ?? 'local') === scope.tenantId && !mine(room)).map(room => room.id));
  const doomedGoals = new Set(state.goals.filter(goal => mine(goal) && !kept.has(goal.id)).map(goal => goal.id));
  // Goals of groups someone else owns (handed-over groups included), whoever started them.
  const groupGoals = new Set(state.goals.filter(goal => goal.roomId !== undefined && othersRooms.has(goal.roomId)).map(goal => goal.id));
  const doomedPlans = new Set(state.plans.filter(plan => doomedGoals.has(plan.goalId)).map(plan => plan.id));
  const batches: Array<[DomainPurgeKind, Id[]]> = [
    ['receipts', state.receipts.filter(receipt => doomedPlans.has(receipt.planId)).map(receipt => receipt.id)],
    ['plans', [...doomedPlans]],
    ['memories', state.memories.filter(memory => mine(memory) && !(memory.goalId && groupGoals.has(memory.goalId))).map(memory => memory.id)],
    // A manifest a group's messages are bound to stays with the group: its owner is part of the binding hash.
    ['manifests', state.manifests.filter(manifest => mine(manifest) && !(manifest.goalId && groupGoals.has(manifest.goalId)) && !(manifest.roomId && othersRooms.has(manifest.roomId))).map(manifest => manifest.id)],
    ['goals', [...doomedGoals]],
    ['projectionIntents', state.projectionIntents.filter(intent => intent.owner === scope.owner && intent.tenantId === scope.tenantId).map(intent => intent.id)],
    ['rooms', state.rooms.filter(mine).map(room => room.id)],
  ];
  for (const [kind, ids] of batches) if (ids.length) return { kind, ids: ids.slice(0, n) };
  return { ids: [] };
}

/**
 * What a handover rewrites: the room, the person's goals in it, and their Goal memory of those goals. Context
 * manifests are not rewritten: each group message is bound to its manifest by a hash that includes the manifest's
 * owner, so they keep their owner and stay as the group's record (other members read them as audience members).
 */
export interface DomainHandoverChanges { rooms: Room[]; goals: Goal[]; manifests: ContextManifest[]; memories: MemoryEntry[] }
export function domainHandover(state: Pick<DomainCollections, 'rooms' | 'goals' | 'manifests' | 'memories'>, handover: RoomHandover, at: string): DomainHandoverChanges {
  const from = ownedBy({ tenantId: handover.tenantId, owner: handover.from });
  const room = state.rooms.find(item => item.id === handover.roomId && from(item));
  const goals = state.goals.filter(goal => goal.roomId === handover.roomId && from(goal));
  const goalIds = new Set(goals.map(goal => goal.id));
  return {
    rooms: room ? [{ ...structuredClone(room), owner: handover.to, status: 'archived', updatedAt: at }] : [],
    goals: goals.map(goal => ({ ...structuredClone(goal), owner: handover.to })),
    manifests: [],
    memories: state.memories.filter(memory => from(memory) && memory.goalId !== undefined && goalIds.has(memory.goalId)).map(memory => ({ ...structuredClone(memory), owner: handover.to })),
  };
}
export const handoverSize = (changes: DomainHandoverChanges) => changes.rooms.length + changes.goals.length + changes.manifests.length + changes.memories.length;
