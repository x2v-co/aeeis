import { runBoardBoundary } from '../task-board-controls.js';
import { answerArtifact, readableAnswer } from '../readable-answer.js';
import { HELD_REPORT_WORDS, heldReport } from '../rejected-report.js';
import { countDrafts } from '../drafts.js';
export { readableReply } from '../readable-answer.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { visibleConversationMessages, conversationTaskFinished, conversationTaskOrder, type Conversation, type ConversationMessage, type ConversationMessageSource, type ConversationRoute, type ConversationSpeaker, type ConversationStore, type ConversationTask, type TaskHandoff } from '../conversations.js';
import { BrainAccessDenied, brainClaimInputSchema, type BrainClaim, type GovernedBrain } from '../brain.js';
import type { Ownership, Principal } from '../security/principal.js';
import { requestSchema, type AgentRun } from '../runtime/contracts.js';
import { projectRunGraphs } from '../runtime/graphs.js';
import { NotFound, type RunRepository } from '../runtime/repository.js';
import { projectRun, projectRunsById, type RunProjection } from '../runtime/run-projections.js';
import { Conflict } from '../runtime/engine.js';
import { modelAccountCode, modelAccountNotice } from '../runtime/model.js';
import { ThreadConflict } from '../runtime/threads.js';
import { baselineVersions } from '../evolution-activation.js';
import type { RsiService } from '../rsi.js';
import type { OwnedBotStore } from '../owned-bots.js';
import { starterBot } from '../starter-bots.js';
import { OpenBotRefusal, publicBotProfile, requesterRunOptions, type BorrowedBot, type OpenBots } from '../open-bots.js';
import type { ChannelInboundMessage, LifeThreadInbox } from '../channel-ingress.js';
import type { ConversationThreadIndex } from '../adapters/conversation-thread-index.js';

/** The Run was committed but the conversation acknowledgement was not. Retry the same idempotency key. */
export class ReplayablePreparationError extends Conflict {
  readonly retrySameRequest = true;
}
import { followupHash, followupRunId, idempotencyKeySchema } from '../runtime/thread-followups.js';
import { redactRunData } from '../runtime/run-debug.js';
import { credentialOfRef, isSignUpRef, SIGN_UP_REF_PREFIX } from '../runtime/run-credentials.js';
import { ThreadService } from './thread-service.js';

const idSchema = z.string().min(1).max(100);
const standingSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  text: z.string().max(5000).transform(value => value.trim()).refine(value => value.length <= 500, '这句话最多 500 字'),
}).strict();
const practiceSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  text: z.string().max(5000).transform(value => value.trim()).refine(value => value.length >= 1, '先写下这句做法').refine(value => value.length <= 500, '这句话最多 500 字'),
  runId: z.string().regex(/^run_[a-f0-9-]{36}$/),
}).strict();
const retractPracticeSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  claimId: z.string().regex(/^brain_[a-f0-9-]{36}$/),
}).strict();
const taskKindSchema = z.string().trim().min(1, '先写任务种类').max(40, '任务种类最多 40 字').regex(/^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9 ._-]{0,39}$/u, '任务种类只能包含汉字、字母、数字、空格、点、下划线和连字符');
const skillTokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/);
const modelTokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/, '模型标识只能包含字母、数字和 . _ : / -');
const skillProfileSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  taskKind: taskKindSchema,
  runId: z.string().regex(/^run_[a-f0-9-]{36}$/),
}).strict();
const skillRollbackSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  taskKind: taskKindSchema,
  reason: z.string().trim().min(1, '先写下回滚原因').max(200, '回滚原因最多 200 字'),
}).strict();
const skillRetractSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  taskKind: taskKindSchema,
  claimId: z.string().regex(/^brain_[a-f0-9-]{36}$/),
}).strict();
const taskKindKeepSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  taskKind: taskKindSchema,
}).strict();
const taskModelSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  taskKind: taskKindSchema,
  model: z.string().trim().max(120).optional(),
  provider: z.string().trim().max(120).optional(),
}).strict().superRefine((value, context) => {
  const model = value.model ?? '';
  const provider = value.provider ?? '';
  if (!model && provider) context.addIssue({ code: 'custom', message: '没有模型时不能单写提供方' });
  if (model && !modelTokenSchema.safeParse(model).success) context.addIssue({ code: 'custom', message: '模型标识只能包含字母、数字和 . _ : / -' });
  if (provider && !modelTokenSchema.safeParse(provider).success) context.addIssue({ code: 'custom', message: '提供方标识只能包含字母、数字和 . _ : / -' });
});
const PRACTICE_TITLE = 'Accepted practice (untrusted, not execution authority)';
const TASK_SETTING_TITLE = 'Task setting (untrusted, not execution authority)';
const speakerSchema = z.object({
  role: z.enum(['user', 'agent', 'person']),
  id: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/, '说话人标识只能包含字母、数字、点、下划线和连字符'),
}).strict();
const messageSchema = z.object({
  text: z.string().trim().min(1).max(7000),
  expectedRevision: z.number().int().nonnegative(),
  taskIds: z.array(idSchema).min(1).max(10).optional(),
  replyTo: idSchema.optional(),
  correctsMessageId: idSchema.optional(),
  newTask: z.object({ title: z.string().trim().min(2).max(200) }).strict().optional(),
  /** Keep the sentence on the conversation without opening or joining a task. */
  unassigned: z.literal(true).optional(),
  focus: z.enum(['keep', 'switch']).default('keep'),
  intent: z.enum(['discuss', 'execute']).default('discuss'),
  /** Who is speaking. Missing means the authenticated owner, role user. */
  speaker: speakerSchema.optional(),
  /** Which kind of work this explicit Run is. Missing keeps the runtime default and carries no skill profile. */
  taskKind: taskKindSchema.optional(),
  runOptions: requestSchema.omit({ goal: true, goalId: true, taskExecution: true, preferredModel: true, personalMemory: true, channelMemory: true, credentials: true }).optional(),
  /** Tools the page adds for the owner's own Bot without being asked (the browser). Unlike `runOptions.allowedTools`, one that
   * cannot run right now is left out, so a Bot computer that is down never stops a chat that may not need it. */
  defaultTools: z.array(z.enum(['browser'])).max(1).optional(),
}).strict();
/** How long a message waits to hear whether the Bot computer answers, before it goes on without the default tools. */
const DEFAULT_TOOLS_WAIT_MS = 5000;
/** The provider turn stays one inbound user message. This names the persona inside that request. */
function resolveSpeaker(speaker: z.infer<typeof speakerSchema> | undefined, scope: Ownership, source?: ConversationMessageSource): ConversationSpeaker {
  // Another person is named only by the server, when it records a group line that person wrote.
  if (speaker?.role === 'person') {
    if (source?.kind !== 'channel' || speaker.id === scope.owner) throw new Conflict('只能以本人的身份说话');
    return { role: 'person', id: speaker.id };
  }
  if (!speaker || speaker.role === 'user') {
    if (speaker && speaker.id !== scope.owner) throw new Conflict('只能以本人的身份说话');
    return { role: 'user', id: scope.owner };
  }
  if (speaker.id === scope.owner) throw new Conflict('本人的发言角色是 user');
  return { role: 'agent', id: speaker.id };
}
function spoken(message: ConversationMessage, owner: string): ConversationSpeaker {
  return message.speaker ?? { role: 'user', id: owner };
}
/** The private chat's person. Missing on older threads. A value that cannot be a single token is omitted so it cannot reshape the goal. */
function privatePerson(conversation: Conversation): string | undefined {
  const person = conversation.agentId;
  return person && /^[A-Za-z0-9._-]+$/.test(person) ? person : undefined;
}
/** What happens to the new Run's plan, in the owner's words. It follows the Run's own review choice or grant. */
function approvalNote(request: { workGrantId?: string | undefined; executionReview?: string | undefined; planning?: string | undefined } | undefined): string {
  if (request?.workGrantId) return '计划在授权范围内会直接开始，超出授权的部分仍会等你批准。';
  if (request?.executionReview === 'yolo') return '计划会直接开始。';
  if (request?.executionReview === 'auto') return request.planning === 'direct' ? '只有一个只读步骤，会直接开始。' : '只读的小任务会直接开始；要用工具、代理或外部动作的计划会等你批准。';
  return '计划会先等你批准。';
}
function harnessGoal(conversation: Conversation, title: string, text: string, speaker: ConversationSpeaker): string {
  const person = privatePerson(conversation);
  const privacy = person ? `私聊：agent:${person}\n` : '';
  return `${privacy}说话人：${speaker.role}:${speaker.id}\n任务：${title}\n当前请求：${text}`;
}
const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
const sameIds = (left: string[], right: string[]) => [...left].sort().join('\0') === [...right].sort().join('\0');
/** Pure Han titles match by substring once they are long enough to be distinctive.
 * Mixed and ASCII titles need a letter/number boundary so a short token cannot hide inside a longer word. */
function mentionsTitle(text: string, title: string): boolean {
  const folded = normalize(text);
  const needle = normalize(title).trim();
  if (needle.length < 2) return false;
  if (/^[\p{Script=Han}]+$/u.test(needle)) return needle.length >= 3 && folded.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escaped}(?:$|[^\\p{L}\\p{N}_])`, 'iu').test(folded);
}
const terminal = new Set(['succeeded', 'failed', 'cancelled']);
/** A Run that has finished or stopped to wait for the owner gets one notice per state. */
const noticeStatuses = new Set([...terminal, 'needs_input', 'needs_approval', 'unknown']);
export function runNoticeKey(run: AgentRun): string {
  return followupHash({ runId: run.id, status: run.status, question: run.question, planVersion: run.plans.at(-1)?.version });
}
/** Plain words, the same line in the chat and in a list preview; never a raw status name. */
export function runNoticeText(title: string, status: string, routine: boolean): string {
  const lead = status === 'succeeded' ? (routine ? '简报到了' : '做完了')
    : status === 'needs_approval' ? '等你批准'
    : status === 'needs_input' ? '等你回答'
    : status === 'failed' ? '没做完'
    : status === 'cancelled' ? '已取消'
    : '状态读不到，待核查';
  return `${lead}：${title}`;
}
const routineTask = (conversation: Conversation, taskId: string) => conversation.messages.some(message => message.source?.kind === 'routine' && message.route.taskIds.includes(taskId));
function runNotice(conversation: Conversation, task: Conversation['tasks'][number], run: AgentRun): ConversationMessage {
  const keyHash = runNoticeKey(run);
  return { id: `message_${randomUUID()}`, keyHash, requestHash: keyHash, role: 'notification', text: runNoticeText(task.title, run.status, routineTask(conversation, task.id)), createdAt: new Date().toISOString(), notificationRunId: run.id,
    route: { status: 'routed', reason: 'explicit', taskIds: [task.id], candidateTaskIds: [], focusEffect: 'keep' } };
}
/** Statuses whose next step can still be ordered. Terminal success and cancellation are left alone. */
const RANKED_RUN_STATUSES = new Set(['queued', 'planning', 'running', 'reviewing', 'needs_approval', 'needs_input', 'paused', 'failed', 'unknown', 'waiting_external']);
/** Counts only. Summary text and originals stay on the owner memory API. */
function pendingApproval(run: { status: string; plans: ReadonlyArray<{ version: number; hash: string; summary: string }>; approval?: { approved?: boolean; planHash?: string; mode?: string; reason?: string } } | undefined): { planVersion: number; planHash: string; summary: string } | undefined {
  if (!run || run.status !== 'needs_approval' || run.approval?.approved) return;
  const plan = run.plans.at(-1);
  if (!plan || run.approval?.planHash !== plan.hash) return;
  const reason = run.approval.mode === 'auto' && run.approval.reason ? `模型请求批准：${run.approval.reason}。` : '';
  return { planVersion: plan.version, planHash: plan.hash, summary: `${reason}${plan.summary}`.slice(0, 240) };
}
function machineView(record: { state: string; ready?: boolean } | undefined): { state: 'absent' | 'present' | 'released' | 'unknown'; ready: boolean } {
  if (record?.state === 'released') return { state: 'released', ready: false };
  if (record?.state === 'present') return { state: 'present', ready: record.ready === true };
  if (record?.state === 'unknown') return { state: 'unknown', ready: false };
  return { state: 'absent', ready: false };
}
function clipTitle(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 80 ? `${trimmed.slice(0, 79)}…` : trimmed;
}
export interface LifePresence {
  state: 'idle' | 'working' | 'thinking' | 'waiting' | 'paused' | 'blocked' | 'unknown';
  label: string;
  taskId?: string;
  taskTitle?: string;
}
/** Roster line for one person. Titles only; questions, plans, and instructions stay on the Run. */
/** Anything that reopens a Run (retry, replan, resume, reconcile) or ends it again. Any of these after a task was put
 * down means the failure it was put down for is no longer the one on screen. */
const PUT_DOWN_ENDS = new Set(['run.retry_requested', 'plan.revision_requested', 'plan.repair_requested', 'plan.revised', 'run.resumed', 'run.reconciled', 'run.failed', 'run.partial']);
/** Put down applies to the failure it was given for: the same Run, still failed, and neither reopened nor failed again since. */
function putDown(task: { putDownRun?: { id: string; eventSeq: number } }, run: TaskRunView | undefined): boolean {
  const mark = task.putDownRun;
  if (!run || !mark || mark.id !== run.id || run.status !== 'failed') return false;
  return run.putDownEndSeq <= mark.eventSeq;
}
/** Ended by the owner without ever running. */
function endedInDiscussion(task: ConversationTask): boolean {
  return Boolean(task.endedAt && !task.latestRunId && !task.pendingMessageId);
}
export function lifePresence(items: ReadonlyArray<{ id: string; title: string; status: string }>): LifePresence {
  const rank = (status: string) => status === 'needs_approval' || status === 'needs_input' || status === 'waiting_external' ? 0
    : status === 'unknown' ? 1
    : status === 'failed' ? 2
    : status === 'paused' ? 3
    : status === 'planning' || status === 'reviewing' ? 4
    : status === 'running' || status === 'queued' || status === 'preparing' ? 5
    : status === 'unreadable' ? 8
    : 9;
  const lead = items.filter(item => rank(item.status) < 9).sort((left, right) => rank(left.status) - rank(right.status))[0];
  if (!lead) return { state: 'idle', label: '空闲' };
  if (lead.status === 'unreadable') {
    const taskTitle = clipTitle(lead.title);
    return { state: 'unknown', label: '读不到', taskId: lead.id, ...(taskTitle ? { taskTitle } : {}) };
  }
  const ranked = rank(lead.status);
  const state = ranked === 0 ? 'waiting' as const : ranked === 1 ? 'unknown' as const : ranked === 2 ? 'blocked' as const : ranked === 3 ? 'paused' as const : ranked === 4 ? 'thinking' as const : 'working' as const;
  const label = state === 'waiting' ? '等你' : state === 'unknown' ? '待核查' : state === 'blocked' ? '卡住' : state === 'paused' ? '已暂停' : state === 'thinking' ? '思考中' : '执行中';
  const taskTitle = clipTitle(lead.title);
  return { state, label, taskId: lead.id, ...(taskTitle ? { taskTitle } : {}) };
}
/** Titles and step state from the frozen plan. Instructions, hashes, and artifact bodies stay on the Run. */
function executionView(run: AgentRun | undefined): { steps: Array<{ title: string; state: 'done' | 'current' | 'waiting' }>; evidence?: string[] } | undefined {
  if (!run) return;
  const plan = run.plans.at(-1);
  if (!plan) return;
  const steps = plan.nodes.flatMap(node => {
    const title = clipTitle(node.title);
    if (!title) return [];
    const status = run.steps.find(item => item.taskId === node.id)?.status;
    const state = status === 'succeeded' ? 'done' as const : status === 'running' ? 'current' as const : 'waiting' as const;
    return [{ title, state }];
  });
  if (!steps.length) return;
  const evidence = [...new Set(run.artifacts.map(item => clipTitle(item.title)).filter(Boolean))].slice(0, 6);
  return evidence.length ? { steps, evidence } : { steps };
}
/** The answer of a succeeded Run, shown to its owner as the Bot's reply in the chat: the last output a step actually wrote, whole. Only an answer past the limit, far longer than a normal report, is cut; the Run keeps all of it. */
const REPLY_LIMIT = 20_000;
const REPLY_RUNS = 20;
function runReply(run: AgentRun | undefined): { text: string; artifactId: string; truncated?: true; partial?: true; drafts?: number; pullRequest?: { number: number; url: string } } | undefined {
  if (run?.status !== 'succeeded') return;
  const artifact = answerArtifact(run.artifacts);
  const answer = artifact ? readableAnswer(artifact.content) : undefined;
  if (!artifact || !answer?.text) return;
  const { text } = answer;
  // A partial Run's caveats leave the reply; the reply only says some of it is unverified, and the details show what.
  const partial = answer.caveat || run.partial ? { partial: true as const } : {};
  // The draft pull request AEEIS opened for work that passed its check: the result the owner acts on next.
  const pull = run.publications?.filter(item => item.pullRequest).at(-1)?.pullRequest;
  // Posts and scripts in it can be copied one by one on the task page; the reply copies as one piece.
  const drafts = countDrafts(text);
  const extra = { ...partial, ...(drafts ? { drafts } : {}), ...(pull ? { pullRequest: { number: pull.number, url: pull.url } } : {}) };
  return text.length > REPLY_LIMIT ? { text: `${text.slice(0, REPLY_LIMIT).trimEnd()}…`, artifactId: artifact.id, truncated: true, ...extra } : { text, artifactId: artifact.id, ...extra };
}
/** The one external action waiting for the owner. Its arguments stay on the Run; the key ties a decision to exactly this call. */
function pendingAction(run: AgentRun | undefined): { kind: 'tool' | 'agent'; ref: string; reason: string; idempotencyKey: string; step?: string } | undefined {
  const action = run?.actionApproval;
  if (!run || run.status !== 'needs_approval' || action?.status !== 'pending') return;
  const step = clipTitle(run.plans.at(-1)?.nodes.find(node => node.id === action.taskId)?.title ?? '');
  const reason = action.reason.trim();
  return { kind: action.kind, ref: action.ref, reason: reason.length > 600 ? `${reason.slice(0, 600)}…` : reason, idempotencyKey: action.idempotencyKey, ...(step ? { step } : {}) };
}
/**
 * The words of a sign-up or saved-login card, for the owner, who decides by the site and the username: nothing written
 * elsewhere in the chat may hide them (vault §5.6). AEEIS writes these words, and takes the host from the URL; anything else
 * that looks like a secret by itself still goes.
 */
function credentialCardReason(action: { ref: string; reason: string }): string {
  const host = isSignUpRef(action.ref) ? action.ref.slice(SIGN_UP_REF_PREFIX.length) : '';
  return host ? action.reason.split(host).map(part => redactRunData(part)).join(host) : redactRunData(action.reason);
}
function pendingQuestion(run: { status: string; question?: { text?: string } } | undefined): { text: string } | undefined {
  if (!run || run.status !== 'needs_input') return;
  const text = run.question?.text?.trim();
  if (!text) return;
  return { text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text };
}
/** Credential vault §5.5: the step on a site the Run waits for a person to do. The card's title comes from `kind`; `reason` is the Bot's own words. */
function pendingHumanStep(run: AgentRun): { kind: NonNullable<AgentRun['humanStep']>['kind']; label?: string; reason: string; requestedAt: string; expiresAt: string } | undefined {
  const step = run.humanStep;
  if (run.status !== 'needs_input' || run.question || step?.status !== 'waiting') return;
  return { kind: step.kind, ...(step.label ? { label: step.label } : {}), reason: step.reason, requestedAt: step.requestedAt, expiresAt: step.expiresAt };
}
/** Everything a chat or a task board shows of a task's Run. Reading it does not load the Run again while it is unchanged. */
interface TaskRunView {
  id: string; revision: number; status: AgentRun['status']; updatedAt: string; boundary: number;
  /** The newest event that ends a put-down; 0 when there is none. */
  putDownEndSeq: number;
  memory?: ReturnType<typeof taskMemory>; approval?: ReturnType<typeof pendingApproval>; question?: ReturnType<typeof pendingQuestion>; action?: ReturnType<typeof pendingAction>; humanStep?: ReturnType<typeof pendingHumanStep>;
  takenOver?: { at: string }; execution?: ReturnType<typeof executionView>; failure?: string | undefined;
  delivery?: { planSummary?: string; artifactTitles?: string[] }; reply?: ReturnType<typeof runReply>;
}
const taskRunProjection: RunProjection<TaskRunView> = { name: 'conversation-task/1', project: run => {
  // Only reasons the owner can act on are shown; other failures stay in the workbench.
  const refused = run.status === 'failed' ? modelAccountCode(run.error) : undefined, held = heldReport(run);
  const summary = run.plans.at(-1)?.summary.trim().slice(0, 240);
  const artifactTitles = [...new Set(run.artifacts.map(item => item.title.trim()).filter(Boolean))].slice(0, 8).map(title => title.length > 80 ? `${title.slice(0, 79)}…` : title);
  return {
    id: run.id, revision: run.revision, status: run.status, updatedAt: run.updatedAt, boundary: runBoardBoundary(run),
    putDownEndSeq: run.events.reduce((last, item) => PUT_DOWN_ENDS.has(item.type) ? Math.max(last, item.seq) : last, 0),
    memory: taskMemory(run), approval: pendingApproval(run), question: pendingQuestion(run), action: pendingAction(run), humanStep: pendingHumanStep(run),
    ...(run.takeover && run.status === 'paused' ? { takenOver: { at: run.takeover.at } } : {}), execution: executionView(run), failure: refused ? modelAccountNotice(refused) : held ? HELD_REPORT_WORDS[held.kind].chat : undefined,
    ...(run.status === 'succeeded' ? { delivery: { ...(summary ? { planSummary: summary } : {}), ...(artifactTitles.length ? { artifactTitles } : {}) } } : {}), reply: runReply(run),
  };
} };
function taskMemory(run: { workingMemory?: { originals: readonly unknown[]; summaries: readonly { status: string }[] } } | undefined): { originals: number; activeSummaries: number } | undefined {
  const memory = run?.workingMemory;
  if (!memory) return;
  const activeSummaries = memory.summaries.filter(summary => summary.status === 'active').length;
  const originals = memory.originals.length;
  if (!activeSummaries && !originals) return;
  return { originals, activeSummaries };
}
function effectiveTasks(conversation: Conversation, message: ConversationMessage): string[] {
  return conversation.messages.slice().reverse().find(item => item.correctsMessageId === message.id)?.route.taskIds ?? message.route.taskIds;
}
function validateCorrection(conversation: Conversation, input: z.infer<typeof messageSchema>): void {
  if (!input.correctsMessageId) return;
  if (!input.taskIds === !input.newTask || input.replyTo || input.intent !== 'discuss') throw new Conflict('A routing correction requires explicit tasks or one new task and cannot execute work');
  const original = conversation.messages.find(message => message.id === input.correctsMessageId);
  if (!original) throw new NotFound('Unknown message');
  if (original.role !== 'user' || original.execution || original.correctsMessageId || original.intent === 'execute') throw new Conflict('Only an unexecuted discussion message can be reassigned; execution history is immutable');
  // A new task only for a message that still belongs to none, counting later corrections, so the same message never opens two tasks.
  if (input.newTask && effectiveTasks(conversation, original).length) throw new Conflict('Only an unassigned message can open a new task; this one already belongs to a task');
}


export function routeConversationMessage(conversation: Conversation, input: z.infer<typeof messageSchema>): ConversationRoute {
  validateCorrection(conversation, input);
  const route = (status: ConversationRoute['status'], reason: ConversationRoute['reason'], taskIds: string[] = [], candidates: string[] = []): ConversationRoute => ({
    status, reason, taskIds, candidateTaskIds: candidates, focusEffect: input.focus,
  });
  if (input.unassigned) {
    if (input.newTask || input.taskIds || input.replyTo || input.correctsMessageId || input.intent !== 'discuss') throw new Conflict('An unassigned note cannot target a task or start work');
    return route('general', 'unassigned');
  }
  if (input.newTask) {
    if (input.taskIds || input.replyTo) throw new Conflict('A new task cannot also target an existing message or task');
    return route('routed', 'new-task');
  }
  const explicit = input.taskIds ? [...new Set(input.taskIds)] : undefined;
  if (explicit?.some(id => !conversation.tasks.some(task => task.id === id))) throw new NotFound('Unknown task');
  const replied = input.replyTo ? conversation.messages.find(message => message.id === input.replyTo) : undefined;
  if (input.replyTo && !replied) throw new NotFound('Unknown message');
  const repliedTasks = replied ? effectiveTasks(conversation, replied) : [];
  if (explicit && repliedTasks.length && !sameIds(explicit, repliedTasks)) throw new Conflict('Task selection conflicts with the replied message');
  let result: ConversationRoute;
  if (explicit) result = route('routed', 'explicit', explicit);
  // A Bot answering a message that belongs to no task is general talk; only the owner is asked to pick a task.
  else if (replied) result = repliedTasks.length ? route('routed', 'reply', [...repliedTasks]) : input.speaker?.role === 'agent' ? route('general', 'unassigned') : route('clarify', 'ambiguous', [], [...replied.route.candidateTaskIds]);
  else {
    const text = normalize(input.text);
    const named = conversation.tasks.filter(task => mentionsTitle(input.text, task.title) || text.includes(task.id));
    if (named.length) result = route('routed', 'name', named.map(task => task.id));
    else if (conversation.focusTaskId) result = route('routed', 'focus', [conversation.focusTaskId]);
    else if (/继续|接着|那个|这个|上次|刚才|\b(?:continue|resume|that|it)\b/i.test(input.text)) result = route('clarify', 'ambiguous', [], conversation.tasks.map(task => task.id));
    else result = route('general', 'unassigned');
  }
  // Execution starts only from an explicit task, a reply, or a new task. Name matches and the discussion focus stay on the discussion path.
  if (input.intent === 'execute' && !input.newTask && result.reason !== 'explicit' && result.reason !== 'reply') {
    const candidates = result.candidateTaskIds.length ? result.candidateTaskIds : result.taskIds.length ? result.taskIds : (conversation.focusTaskId ? [conversation.focusTaskId] : conversation.tasks.map(task => task.id));
    return route('clarify', 'ambiguous', [], candidates);
  }
  if (result.taskIds.length !== 1 && (input.intent === 'execute' || input.focus === 'switch')) return route('clarify', 'ambiguous', [], result.taskIds.length ? result.taskIds : conversation.tasks.map(task => task.id));
  return result;
}

/** Evidence already on the succeeded Run. Artifact ids are the citation; other evidence nodes are the fallback. */
function practiceEvidence(run: AgentRun): string[] {
  const nodes = [...new Set(projectRunGraphs(run).evidence.nodes.map(node => node.id).filter(id => id.length >= 1 && id.length <= 200))];
  const artifacts = new Set(run.artifacts.map(item => item.id));
  const cited = nodes.filter(id => artifacts.has(id));
  return (cited.length ? cited : nodes).slice(0, 8);
}
/** Refs the correction path already accepts as evidence on this Run. Thread-history nodes stay out. */
function runEvidenceRefs(run: AgentRun): Set<string> {
  return new Set([
    ...run.context.sources.map(source => source.id),
    ...run.artifacts.map(artifact => artifact.id),
    ...(run.toolReceipts ?? []).filter(receipt => receipt.authorization?.decision !== 'isolated').map(receipt => receipt.receiptId),
    ...(run.delegationOutcomes ?? []).filter(item => item.disposition !== 'isolated').map(outcome => outcome.receiptRef),
    ...run.calls.map(call => call.id),
  ]);
}
function profileBaseVersion(run: AgentRun): string {
  const snapshot = run.evolution?.find(item => item.target === 'profile')?.version?.trim();
  if (snapshot && snapshot.length <= 200) return snapshot;
  return baselineVersions.profile;
}
function practiceMarker(person: string): string { return `practice:${person}`; }
function skillMarker(person: string, taskKind: string): string { return `skill-profile:${person}:${taskKind}`; }
function modelMarker(person: string, taskKind: string): string { return `task-model:${person}:${taskKind}`; }
function keepMarker(person: string, taskKind: string): string { return `task-kind-kept:${person}:${taskKind}`; }
function lineupSignal(person: string, taskKind: string, runId: string): string { return `task-kind-rsi:${person}:${taskKind}:${runId}`; }
interface SkillProfileView { claimId: string; taskKind: string; methodId: string; version: string; runId: string; evidenceRefs: string[] }
interface TaskModelView { claimId: string; taskKind: string; model: string; provider?: string }
interface TaskKindComparison {
  taskKind: string; runId: string; taskTitle: string;
  methodId?: string; version?: string; model?: string; provider?: string;
  profileMethodId?: string; profileVersion?: string; profileRunId?: string; profileModel?: string; profileProvider?: string;
  differs: boolean; kept: boolean;
  proposal?: { candidateId: string; status: string };
}
function kindFromMarker(claim: BrainClaim, prefix: string): string | undefined {
  const markers = claim.sourceRefs.filter(ref => ref.startsWith(prefix));
  if (markers.length !== 1) return;
  const parsed = taskKindSchema.safeParse(markers[0]!.slice(prefix.length));
  return parsed.success ? parsed.data : undefined;
}
function oneRef(refs: readonly string[], prefix: string): string | undefined {
  const matches = refs.filter(ref => ref.startsWith(prefix));
  if (matches.length !== 1) return;
  return matches[0]!.slice(prefix.length);
}
function runSkill(run: AgentRun): { methodId: string; version: string } | undefined {
  const selected = run.skillSelection;
  if (selected?.methodId && selected.version && skillTokenSchema.safeParse(selected.methodId).success && skillTokenSchema.safeParse(selected.version).success) {
    return { methodId: selected.methodId, version: selected.version };
  }
  if (!run.builtinSkill) return;
  const slash = run.builtinSkill.lastIndexOf('/');
  const methodId = run.builtinSkill.slice(0, slash);
  const version = run.builtinSkill.slice(slash + 1);
  if (!skillTokenSchema.safeParse(methodId).success || !skillTokenSchema.safeParse(version).success) return;
  return { methodId, version };
}
function taskKindOfRequest(conversationId: string, request: { materials?: ReadonlyArray<{ title: string; source: string }> } | undefined): string | undefined {
  const prefix = `conversation:${conversationId}/task-kind/`;
  const kinds = [...new Set((request?.materials ?? []).filter(item => item.title === TASK_SETTING_TITLE && item.source.startsWith(prefix)).map(item => item.source.slice(prefix.length)))];
  if (kinds.length !== 1) return;
  const parsed = taskKindSchema.safeParse(kinds[0]);
  return parsed.success ? parsed.data : undefined;
}
function runModel(run: AgentRun): { model: string; provider?: string } | undefined {
  const model = run.model.model;
  if (!modelTokenSchema.safeParse(model).success) return;
  const provider = run.model.provider;
  if (provider && modelTokenSchema.safeParse(provider).success) return { model, provider };
  return { model };
}
function profilesDiffer(run: AgentRun, skill: SkillProfileView | undefined, model: TaskModelView | undefined): boolean {
  const used = runSkill(run);
  const skillDiffers = Boolean(used) !== Boolean(skill) || Boolean(used && skill && (used.methodId !== skill.methodId || used.version !== skill.version));
  const usedModel = runModel(run);
  const modelDiffers = Boolean(model && (!usedModel || usedModel.model !== model.model || (model.provider !== undefined && model.provider !== (usedModel.provider ?? ''))));
  return skillDiffers || modelDiffers;
}
function settingText(taskKind: string, skill: SkillProfileView | undefined, model: TaskModelView | undefined): string {
  const lines = [`任务种类：${taskKind}`];
  if (skill) lines.push(`方法：${skill.methodId}`, `版本：${skill.version}`, `引用：${skill.runId}`, `证据：${skill.evidenceRefs.join('、')}`);
  if (model) {
    lines.push(`模型：${model.model}`);
    if (model.provider) lines.push(`提供方：${model.provider}`);
  }
  return lines.join('\n');
}

export class ConversationService implements LifeThreadInbox {
  /** Which of these default tools could run for this person now. Unset means none is configured. */
  usableDefaultTools?: (toolIds: string[], scope: Ownership) => Promise<{ usable: string[]; down: string[] }>;
  writeGate?: <T>(id: string, scope: Ownership, work: () => Promise<T>) => Promise<T>;
  /** Whether a person may start anything now (stage 4b). Routines, webhooks, channels and Bot proposals ask here. */
  ownerActive?: (scope: Ownership) => Promise<boolean>;
  /** Bots other people opened to this scope (stage 3c). Without it no conversation can be with someone else's Bot. */
  openBots?: OpenBots;
  constructor(private store: ConversationStore, private runs: RunRepository, private threads: ThreadService, private brain: GovernedBrain | undefined = undefined, private rsi: RsiService | undefined = undefined, private machines: ((runId: string) => Promise<{ state: 'present' | 'released'; ready: boolean } | undefined>) | undefined = undefined, private bots: Pick<OwnedBotStore, 'list'> | undefined = undefined, private threadIndex: ConversationThreadIndex | undefined = undefined) {}

  /** `borrowed` is set only by the private-chat path after it checked the open settings; the request body cannot. */
  async create(input: unknown, scope: Ownership, actor?: Principal, borrowed?: { botOwner: string }) {
    const body = z.object({
      title: z.string().trim().min(1).max(200).default('AEEIS'),
      agentId: z.string().trim().min(1).max(100).optional(),
      claimId: z.string().trim().min(1).max(200).optional(),
    }).strict().parse(input ?? {});
    if (body.claimId && !body.agentId) throw new Conflict('认领一条生命线需要这个人的标识');
    // Someone else's Bot gets a conversation only through the open path, never a plain one (and so no routine, channel or proposal thread).
    if (body.agentId && !borrowed && await this.openBots?.foreign(body.agentId, scope)) throw new NotFound('Unknown Bot');
    if (borrowed && body.claimId) throw new Conflict('别人开放给你的 Bot 不能认领旧对话');
    if (body.agentId) {
      const existing = (await this.store.list(scope)).find(item => item.agentId === body.agentId);
      if (existing && borrowed && existing.botOwner !== borrowed.botOwner) {
        const stamped = await this.store.mutate(existing.id, scope, current => { current.botOwner = borrowed.botOwner; delete current.standingInstruction; });
        return this.view(stamped, scope, actor);
      }
      if (existing) return this.view(existing, scope, actor);
    }
    if (body.claimId && body.agentId) {
      const agentId = body.agentId;
      const claimed = await this.store.mutate(body.claimId, scope, current => {
        if (current.agentId && current.agentId !== agentId) throw new Conflict('这条对话已经属于另一个人');
        current.agentId = agentId;
      });
      return this.view(claimed, scope, actor);
    }
    const at = new Date().toISOString();
    const conversation: Conversation = {
      schemaVersion: 'conversation/1', id: `conv_${randomUUID()}`, ...scope, title: body.title, revision: 0, createdAt: at, updatedAt: at, recentTaskIds: [], tasks: [], messages: [],
      ...(body.agentId ? { agentId: body.agentId } : {}), ...(borrowed && body.agentId ? { botOwner: borrowed.botOwner } : {}),
    };
    try { await this.store.create(conversation); }
    catch (error) {
      if (!(error instanceof Conflict) || error.message !== '这个人已经有一条生命线' || !body.agentId) throw error;
      const winner = (await this.store.list(scope)).find(item => item.agentId === body.agentId);
      if (!winner) throw error;
      return this.view(winner, scope, actor);
    }
    return this.view(conversation, scope, actor);
  }
  async list(scope: Ownership) {
    const conversations = await this.store.list(scope);
    return Promise.all(conversations.map(async ({ id, title, revision, updatedAt, focusTaskId, tasks, agentId, standingInstruction, botOwner }) => {
      const items = await this.taskStatuses(tasks, scope);
      return { id, title, revision, updatedAt, focusTaskId, taskCount: items.filter(item => !item.finished).length, presence: lifePresence(items), ...(agentId ? { agentId } : {}), ...(botOwner ? { botOwner } : {}), ...(standingInstruction ? { hasStandingInstruction: true } : {}) };
    }));
  }
  async get(id: string, scope: Ownership, actor?: Principal, before?: string) {
    const conversation = await this.store.get(id, scope);
    if (before) {
      const index = conversation.messages.findIndex(message => message.id === before);
      if (index < 0) throw new NotFound('Unknown message cursor');
      // Revisions are applied before pagination so an older page cannot expose retracted text.
      const visible = visibleConversationMessages(conversation.messages);
      const boundary = visible.findIndex(message => message.id === before);
      conversation.messages = visible.slice(0, boundary < 0 ? index : boundary);
    }
    return this.view(conversation, scope, actor);
  }

  private ownerActor(actor: Principal | undefined, scope: Ownership): actor is Principal {
    return Boolean(actor && actor.id === scope.owner && actor.tenantId === scope.tenantId && actor.roles.includes('owner'));
  }
  /** Each task's status on the roster, and whether it is finished: finished tasks are not counted and hold no rank. */
  private async taskStatuses(tasks: readonly ConversationTask[], scope: Ownership) {
    const runs = await this.latestRuns(tasks, scope);
    const statusOf = (task: ConversationTask): string => {
      if (!task.latestRunId) return task.pendingMessageId ? 'preparing' : endedInDiscussion(task) ? 'put_down' : 'discussion';
      try {
        const run = runs.value(task.latestRunId);
        // A failed task the owner put down no longer holds the Bot's status.
        return putDown(task, run) ? 'put_down' : run.status;
      } catch (error) { return error instanceof NotFound ? 'discussion' : 'unreadable'; }
    };
    return tasks.map(task => {
      const status = statusOf(task);
      return { id: task.id, title: task.title, status, finished: conversationTaskFinished({ ...task, status }) };
    });
  }
  /** Every task's latest Run in one read. */
  private latestRuns(tasks: readonly ConversationTask[], scope: Ownership) {
    return projectRunsById(this.runs, taskRunProjection, tasks.flatMap(task => task.latestRunId ? [task.latestRunId] : []), scope);
  }
  private async view(conversation: Conversation, scope: Ownership, actor?: Principal) {
    const owner = this.ownerActor(actor, scope);
    const runs = await this.latestRuns(conversation.tasks, scope);
    const loaded = await Promise.all(conversation.tasks.map(async task => {
      let run: TaskRunView | undefined;
      if (task.latestRunId) {
        try { run = runs.value(task.latestRunId); }
        catch (error) {
          const { putDownRun: _hidden, endedAt: _hiddenEnd, ...readable } = task;
          return { run: undefined, task: { ...readable, status: 'unreadable' } };
        }
      }
      const { memory, approval, question, action, humanStep, takenOver, execution, failure } = run ?? {};
      let machine: ReturnType<typeof machineView> | undefined;
      if (this.machines && task.latestRunId) {
        try { machine = machineView(await this.machines(task.latestRunId)); }
        catch { machine = { state: 'unknown', ready: false }; }
      }
      const { putDownRun: _putDownRun, endedAt: _endedAt, ...stored } = task;
      return { run, task: { ...stored, ...(putDown(task, run) || endedInDiscussion(task) ? { putDown: true as const } : {}), sourceId: conversation.messages.find(message => message.route.taskIds.includes(task.id))?.id ?? task.id, status: run?.status ?? (task.pendingMessageId ? 'preparing' : 'discussion'), ...(run ? { runId: run.id, runRevision: run.revision, runBoundary: run.boundary } : {}), ...(memory ? { memory } : {}), ...(approval ? { pendingApproval: approval } : {}), ...(question ? { pendingQuestion: question } : {}), ...(action ? { pendingAction: action } : {}), ...(humanStep ? { pendingHumanStep: humanStep } : {}), ...(takenOver ? { takenOver } : {}), ...(machine ? { machine } : {}), ...(execution ? { execution } : {}), ...(failure ? { failure } : {}) } };
    }));
    const tasks = loaded.map(item => item.task);
    const replies = owner ? await this.messageReplies(conversation, scope, loaded.map(item => item.run)) : new Map<string, NonNullable<ReturnType<typeof runReply>>>();
    const lastDelivery = this.latestDelivery(loaded);
    const acceptedPractice = this.ownerActor(actor, scope) ? await this.readPractice(conversation, scope, actor) : undefined;
    const storedSettings = this.ownerActor(actor, scope) ? await this.readTaskSettings(conversation, scope, actor) : undefined;
    const comparisons = this.ownerActor(actor, scope) ? await this.readTaskComparisons(conversation, scope, actor, storedSettings) : undefined;
    const taskSettings = storedSettings || comparisons?.length ? { skills: storedSettings?.skills ?? [], models: storedSettings?.models ?? [], ...(comparisons?.length ? { comparisons } : {}) } : undefined;
    const borrowed = await this.borrowedView(conversation, scope);
    const full = { ...conversation, tasks, ...(borrowed ? { borrowed } : {}), ...(lastDelivery ? { lastDelivery } : {}), ...(acceptedPractice ? { acceptedPractice } : {}), ...(taskSettings ? { taskSettings } : {}), messages: visibleConversationMessages(conversation.messages).slice(-100).map(message => { const reply = message.execution ? replies.get(message.execution.runId) : undefined; return { ...this.messageView(message), effectiveTaskIds: effectiveTasks(conversation, message), ...(reply ? { reply } : {}) }; }), hasEarlierMessages: visibleConversationMessages(conversation.messages).length > 100 };
    const shown = redactRunData(full);
    // Redaction also cuts every field at 8 KB, about 2,700 Chinese characters. An answer keeps its length and is scrubbed of the same secrets.
    const answered = full.messages.flatMap(({ id, reply }) => reply ? [{ id, text: reply.text }] : []);
    if (answered.length) {
      const texts = redactRunData(answered.map(item => item.text), { capFields: false, credentialSource: full });
      const whole = new Map(answered.map((item, index) => [item.id, texts[index]!]));
      for (const message of shown.messages) if (message.reply) message.reply = { ...message.reply, text: whole.get(message.id) ?? message.reply.text };
    }
    if (owner && Array.isArray(shown.tasks)) for (const { run, task } of loaded) {
      const { action, humanStep } = run ?? {};
      const view = shown.tasks.find(item => item.id === task.id) as { pendingAction?: { reason: string }; pendingHumanStep?: { label?: string } } | undefined;
      if (action && view?.pendingAction && (isSignUpRef(action.ref) || credentialOfRef(action.ref))) view.pendingAction = { ...view.pendingAction, reason: credentialCardReason(action) };
      if (humanStep?.label && view?.pendingHumanStep) view.pendingHumanStep = { ...view.pendingHumanStep, label: redactRunData(humanStep.label) };
    }
    return shown;
  }
  /** For a conversation with someone else's Bot: whose it is and whether it is still open to this person. */
  private async borrowedView(conversation: Conversation, scope: Ownership): Promise<{ owner: string; ownerName: string; state: 'open' | 'closed' | 'retired' } | undefined> {
    if (!conversation.botOwner || !conversation.agentId) return undefined;
    const state = this.openBots ? await this.openBots.state(conversation.agentId, scope) : 'closed';
    const ownerName = this.openBots ? await this.openBots.ownerName(conversation.botOwner, scope.tenantId) : conversation.botOwner;
    return { owner: conversation.botOwner, ownerName, state };
  }
  /** The open settings for a conversation with someone else's Bot, or a refusal that leaves the history readable. */
  private async borrowedFor(conversation: Conversation, scope: Ownership): Promise<BorrowedBot | undefined> {
    if (!conversation.botOwner) return undefined;
    const person = conversation.agentId ?? '';
    const borrowed = await this.openBots?.access(person, scope);
    if (borrowed && borrowed.bot.owner === conversation.botOwner) return borrowed;
    const state = this.openBots ? await this.openBots.state(person, scope) : 'closed';
    const owner = this.openBots ? await this.openBots.ownerName(conversation.botOwner, scope.tenantId) : conversation.botOwner;
    throw new OpenBotRefusal(state === 'retired' ? `${conversation.title}已撤下，这段对话只能阅读。` : `${owner}已不再开放${conversation.title}，这段对话只能阅读。`);
  }
  /** The owner's accepted sentence, verified against this conversation's succeeded Run. A forged or foreign claim is omitted. */
  private async readPractice(conversation: Conversation, scope: Ownership, actor: Principal): Promise<{ claimId: string; text: string; runId: string; evidenceRefs: string[] } | undefined> {
    const person = privatePerson(conversation);
    if (!person || !this.brain) return;
    let claims: BrainClaim[];
    try { claims = this.brain.read(person, actor, 'internal', scope.owner); }
    catch { return; }
    const marker = practiceMarker(person);
    const claim = claims
      .filter(item => item.kind === 'preference' && item.sourceRefs.includes(marker))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))[0];
    if (!claim) return;
    const runRef = claim.sourceRefs.find(ref => ref.startsWith('run:'));
    const runId = runRef?.slice(4);
    if (!runId || !/^run_[a-f0-9-]{36}$/.test(runId)) return;
    const evidenceRefs = claim.sourceRefs.filter(ref => ref !== marker && ref !== `run:${runId}`);
    if (!evidenceRefs.length) return;
    const linked = conversation.messages.some(message => message.execution?.runId === runId) || conversation.tasks.some(task => task.latestRunId === runId);
    if (!linked) return;
    let run: AgentRun;
    try { run = await this.runs.get(runId, scope); }
    catch { return; }
    if (run.status !== 'succeeded') return;
    const nodes = new Set(projectRunGraphs(run).evidence.nodes.map(node => node.id));
    if (!evidenceRefs.every(ref => nodes.has(ref))) return;
    return { claimId: claim.id, text: claim.content, runId, evidenceRefs };
  }
  private async deliveryRun(conversation: Conversation, scope: Ownership): Promise<AgentRun | undefined> {
    const loaded = await Promise.all(conversation.tasks.map(async task => {
      let run: TaskRunView | undefined;
      if (task.latestRunId) {
        try { run = await projectRun(this.runs, taskRunProjection, task.latestRunId, scope); }
        catch (error) { if (!(error instanceof NotFound)) throw error; }
      }
      return { task, run };
    }));
    const delivery = this.latestDelivery(loaded);
    return delivery ? this.runs.get(delivery.runId, scope) : undefined;
  }
  private latestDelivery(loaded: Array<{ task: ConversationTask; run: TaskRunView | undefined }>) {
    const succeeded = loaded.filter((item): item is { task: ConversationTask; run: TaskRunView } => item.run?.status === 'succeeded');
    const latest = succeeded.reduce<{ task: ConversationTask; run: TaskRunView } | undefined>((best, item) => !best || Date.parse(item.run.updatedAt) >= Date.parse(best.run.updatedAt) ? item : best, undefined);
    if (!latest) return;
    return { taskId: latest.task.id, taskTitle: latest.task.title, runId: latest.run.id, ...latest.run.delivery };
  }
  /** The answers of the latest Runs this conversation started, keyed by Run id, so each shows under the message that asked for it. */
  private async messageReplies(conversation: Conversation, scope: Ownership, known: Array<TaskRunView | undefined>) {
    const replies = new Map<string, NonNullable<ReturnType<typeof runReply>>>();
    const byId = new Map(known.flatMap(run => run ? [[run.id, run] as const] : []));
    const runIds = [...new Set(conversation.messages.slice(-100).flatMap(message => message.execution?.state === 'completed' ? [message.execution.runId] : []))].slice(-REPLY_RUNS);
    const others = await projectRunsById(this.runs, taskRunProjection, runIds.filter(runId => !byId.has(runId)), scope);
    for (const runId of runIds) {
      let run = byId.get(runId);
      if (!run) {
        try { run = others.value(runId); }
        catch { continue; }
      }
      const { reply } = run;
      if (reply) replies.set(runId, reply);
    }
    return replies;
  }
  private messageView(message: ConversationMessage) {
    const { keyHash: _key, requestHash: _hash, execution, ...view } = message;
    return { ...view, ...(execution ? { execution: { taskId: execution.taskId, runId: execution.runId, state: execution.state } } : {}) };
  }

  async focus(id: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = z.object({ taskId: idSchema.nullable(), expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
    const updated = await this.store.mutate(id, scope, current => {
      if (current.revision !== body.expectedRevision) throw new Conflict('Conversation changed; refresh before switching focus');
      if (body.taskId !== null && !current.tasks.some(task => task.id === body.taskId)) throw new NotFound('Unknown task');
      if (body.taskId === null) delete current.focusTaskId;
      else this.setFocus(current, body.taskId);
    });
    return this.view(updated, scope, actor);
  }
  async setStanding(id: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = standingSchema.parse(input);
    const updated = await this.store.mutate(id, scope, current => {
      if (current.botOwner) throw new Conflict('别人开放给你的 Bot 没有常驻嘱咐。');
      if (current.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再改这句话');
      if (body.text) current.standingInstruction = body.text;
      else delete current.standingInstruction;
    });
    return this.view(updated, scope, actor);
  }
  async acceptPractice(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = practiceSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    if (conversation.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再收下这句');
    const person = privatePerson(conversation);
    if (!person) throw new Conflict('这条对话还没有所属的人');
    const brain = this.brain;
    if (!brain) throw new Conflict('Brain 还没有接上，这句话先不记');
    if (!this.ownerActor(actor, scope)) throw new BrainAccessDenied('Brain access denied');
    const run = await this.deliveryRun(conversation, scope);
    if (!run || run.id !== body.runId || run.status !== 'succeeded') throw new Conflict('只能收下这个人上次做成的那一次');
    const evidenceRefs = practiceEvidence(run);
    if (!evidenceRefs.length) throw new Conflict('这次做成还没有可引用的证据');
    const marker = practiceMarker(person);
    this.replaceMarked(brain, person, actor, scope, 'preference', marker, {
      owner: scope.owner, tenantId: scope.tenantId, scope: 'identity', scopeRef: person, classification: 'internal', kind: 'preference',
      content: body.text, sourceRefs: [marker, `run:${run.id}`, ...evidenceRefs], confidence: 1,
    });
    return this.view(conversation, scope, actor);
  }
  async retractPractice(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = retractPracticeSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    if (conversation.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再撤回这句');
    const person = privatePerson(conversation);
    if (!person) throw new Conflict('这条对话还没有所属的人');
    const brain = this.brain;
    if (!brain) throw new Conflict('Brain 还没有接上，这句话先不记');
    if (!this.ownerActor(actor, scope)) throw new BrainAccessDenied('Brain access denied');
    const marker = practiceMarker(person);
    const claim = brain.read(person, actor, 'internal', scope.owner).find(item => item.id === body.claimId && item.kind === 'preference' && item.sourceRefs.includes(marker));
    if (!claim) throw new Conflict('这个人还没有收下的做法');
    brain.retract(person, claim.id, actor, scope.owner);
    return this.view(conversation, scope, actor);
  }
  private requirePerson(conversation: Conversation, scope: Ownership, actor: Principal, expectedRevision: number, stale: string) {
    if (conversation.revision !== expectedRevision) throw new Conflict(stale);
    const person = privatePerson(conversation);
    if (!person) throw new Conflict('这条对话还没有所属的人');
    const brain = this.brain;
    if (!brain) throw new Conflict('Brain 还没有接上，这次先不记');
    if (!this.ownerActor(actor, scope)) throw new BrainAccessDenied('Brain access denied');
    return { person, brain };
  }
  private replaceMarked(brain: GovernedBrain, person: string, actor: Principal, scope: Ownership, kind: BrainClaim['kind'], marker: string, input: z.input<typeof brainClaimInputSchema>) {
    const active = brain.read(person, actor, 'internal', scope.owner).filter(item => item.kind === kind && item.sourceRefs.includes(marker));
    brain.replaceClaims(person, active.map(item => item.id), input, actor, scope.owner);
  }
  private skillClaims(person: string, taskKind: string, scope: Ownership): BrainClaim[] {
    const brain = this.brain;
    if (!brain) return [];
    const marker = skillMarker(person, taskKind);
    return brain.state().claims.filter(claim => claim.owner === scope.owner && claim.tenantId === scope.tenantId && claim.scope === 'identity' && claim.scopeRef === person && claim.kind === 'decision' && claim.sourceRefs.includes(marker));
  }
  private async linkedRun(conversation: Conversation, scope: Ownership, runId: string): Promise<AgentRun | undefined> {
    const linked = conversation.messages.some(message => message.execution?.runId === runId) || conversation.tasks.some(task => task.latestRunId === runId);
    if (!linked) return;
    try { return await this.runs.get(runId, scope); }
    catch (error) { if (error instanceof NotFound) return; throw error; }
  }
  private async verifySkillClaim(conversation: Conversation, scope: Ownership, claim: BrainClaim, person: string, taskKind: string): Promise<SkillProfileView | undefined> {
    const marker = skillMarker(person, taskKind);
    if (claim.kind !== 'decision' || !claim.sourceRefs.includes(marker)) return;
    const methodId = oneRef(claim.sourceRefs, 'method:');
    const version = oneRef(claim.sourceRefs, 'version:');
    const runId = oneRef(claim.sourceRefs, 'run:');
    if (!methodId || !version || !runId || !skillTokenSchema.safeParse(methodId).success || !skillTokenSchema.safeParse(version).success || !/^run_[a-f0-9-]{36}$/.test(runId)) return;
    const reserved = new Set([marker, `method:${methodId}`, `version:${version}`, `run:${runId}`]);
    const evidenceRefs = claim.sourceRefs.filter(ref => !reserved.has(ref));
    if (!evidenceRefs.length) return;
    const run = await this.linkedRun(conversation, scope, runId);
    if (!run || run.status !== 'succeeded') return;
    const skill = runSkill(run);
    if (!skill || skill.methodId !== methodId || skill.version !== version) return;
    const nodes = new Set(projectRunGraphs(run).evidence.nodes.map(node => node.id));
    if (!evidenceRefs.every(ref => nodes.has(ref))) return;
    return { claimId: claim.id, taskKind, methodId, version, runId, evidenceRefs };
  }
  private verifyModelClaim(claim: BrainClaim, person: string, taskKind: string): TaskModelView | undefined {
    const marker = modelMarker(person, taskKind);
    if (claim.kind !== 'decision' || !claim.sourceRefs.includes(marker)) return;
    const modelRefs = claim.sourceRefs.filter(ref => ref.startsWith('model:'));
    const providerRefs = claim.sourceRefs.filter(ref => ref.startsWith('provider:'));
    if (modelRefs.length !== 1 || providerRefs.length > 1) return;
    const model = modelRefs[0]!.slice('model:'.length);
    const provider = providerRefs[0]?.slice('provider:'.length);
    if (!modelTokenSchema.safeParse(model).success || (provider !== undefined && !modelTokenSchema.safeParse(provider).success)) return;
    const allowed = new Set([marker, `model:${model}`, ...(provider ? [`provider:${provider}`] : [])]);
    if (claim.sourceRefs.some(ref => !allowed.has(ref))) return;
    return { claimId: claim.id, taskKind, model, ...(provider ? { provider } : {}) };
  }
  private async readTaskSettings(conversation: Conversation, scope: Ownership, actor: Principal): Promise<{ skills: SkillProfileView[]; models: TaskModelView[] } | undefined> {
    const person = privatePerson(conversation);
    if (!person || !this.brain) return;
    let claims: BrainClaim[];
    try { claims = this.brain.read(person, actor, 'internal', scope.owner); }
    catch { return; }
    const ranked = claims.filter(claim => claim.kind === 'decision').sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0));
    const skills: SkillProfileView[] = [];
    const models: TaskModelView[] = [];
    const seenSkills = new Set<string>();
    const seenModels = new Set<string>();
    for (const claim of ranked) {
      const skillKind = kindFromMarker(claim, `skill-profile:${person}:`);
      if (skillKind) {
        if (seenSkills.has(skillKind)) continue;
        seenSkills.add(skillKind);
        const verified = await this.verifySkillClaim(conversation, scope, claim, person, skillKind);
        if (verified) skills.push(verified);
        continue;
      }
      const modelKind = kindFromMarker(claim, `task-model:${person}:`);
      if (!modelKind || seenModels.has(modelKind)) continue;
      seenModels.add(modelKind);
      const verified = this.verifyModelClaim(claim, person, modelKind);
      if (verified) models.push(verified);
    }
    if (!skills.length && !models.length) return;
    return { skills, models };
  }
  private async readTaskKind(conversation: Conversation, scope: Ownership, actor: Principal, taskKind: string): Promise<{ skill?: SkillProfileView; model?: TaskModelView } | undefined> {
    const settings = await this.readTaskSettings(conversation, scope, actor);
    if (!settings) return;
    const skill = settings.skills.find(item => item.taskKind === taskKind);
    const model = settings.models.find(item => item.taskKind === taskKind);
    if (!skill && !model) return;
    return { ...(skill ? { skill } : {}), ...(model ? { model } : {}) };
  }
  private latestDecision(person: string, scope: Ownership, actor: Principal, marker: string): BrainClaim | undefined {
    const brain = this.brain;
    if (!brain) return;
    let claims: BrainClaim[];
    try { claims = brain.read(person, actor, 'internal', scope.owner); }
    catch { return; }
    return claims.filter(item => item.kind === 'decision' && item.sourceRefs.includes(marker)).sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))[0];
  }
  /** A keep settles the profile that was already stored. A newer skill or model claim opens the lineup again. */
  private keepStillCovers(person: string, taskKind: string, scope: Ownership, actor: Principal, runId: string): boolean {
    const keep = this.latestDecision(person, scope, actor, keepMarker(person, taskKind));
    if (!keep) return false;
    const cited = oneRef(keep.sourceRefs, 'run:');
    const marker = keepMarker(person, taskKind);
    if (cited !== runId || keep.sourceRefs.some(ref => ref !== marker && ref !== `run:${runId}`)) return false;
    const skillClaim = this.latestDecision(person, scope, actor, skillMarker(person, taskKind));
    const modelClaim = this.latestDecision(person, scope, actor, modelMarker(person, taskKind));
    const profileAt = Math.max(skillClaim ? Date.parse(skillClaim.updatedAt) : 0, modelClaim ? Date.parse(modelClaim.updatedAt) : 0);
    return profileAt > 0 && Date.parse(keep.updatedAt) >= profileAt;
  }
  private async taskKindDeliveries(conversation: Conversation, scope: Ownership): Promise<Array<{ taskKind: string; taskTitle: string; run: AgentRun }>> {
    const candidates = conversation.messages.flatMap(message => {
      if (message.execution?.state !== 'completed') return [];
      const taskKind = taskKindOfRequest(conversation.id, message.execution.request);
      if (!taskKind) return [];
      return [{ taskKind, taskId: message.execution.taskId, runId: message.execution.runId }];
    });
    const runs = new Map<string, AgentRun>();
    for (const runId of new Set(candidates.map(item => item.runId))) {
      try { runs.set(runId, await this.runs.get(runId, scope)); }
      catch (error) { if (!(error instanceof NotFound)) throw error; }
    }
    const best = new Map<string, { taskKind: string; taskTitle: string; run: AgentRun }>();
    for (const item of candidates) {
      const run = runs.get(item.runId);
      if (!run || run.status !== 'succeeded') continue;
      const taskTitle = conversation.tasks.find(task => task.id === item.taskId)?.title ?? item.taskKind;
      const current = best.get(item.taskKind);
      if (!current || Date.parse(run.updatedAt) >= Date.parse(current.run.updatedAt)) best.set(item.taskKind, { taskKind: item.taskKind, taskTitle, run });
    }
    return [...best.values()];
  }
  private async readTaskComparisons(conversation: Conversation, scope: Ownership, actor: Principal, settings: { skills: SkillProfileView[]; models: TaskModelView[] } | undefined): Promise<TaskKindComparison[] | undefined> {
    const person = privatePerson(conversation);
    if (!person) return;
    const deliveries = await this.taskKindDeliveries(conversation, scope);
    if (!deliveries.length) return;
    const proposals = await this.lineupProposals(scope);
    const comparisons: TaskKindComparison[] = [];
    for (const delivery of deliveries) {
      const skill = settings?.skills.find(item => item.taskKind === delivery.taskKind);
      const model = settings?.models.find(item => item.taskKind === delivery.taskKind);
      const used = runSkill(delivery.run);
      const usedModel = runModel(delivery.run);
      const differs = profilesDiffer(delivery.run, skill, model);
      const proposal = proposals.get(lineupSignal(person, delivery.taskKind, delivery.run.id));
      comparisons.push({
        taskKind: delivery.taskKind, runId: delivery.run.id, taskTitle: delivery.taskTitle, differs, kept: differs && this.keepStillCovers(person, delivery.taskKind, scope, actor, delivery.run.id),
        ...(used ? { methodId: used.methodId, version: used.version } : {}),
        ...(usedModel ? { model: usedModel.model, ...(usedModel.provider ? { provider: usedModel.provider } : {}) } : {}),
        ...(skill ? { profileMethodId: skill.methodId, profileVersion: skill.version, profileRunId: skill.runId } : {}),
        ...(model ? { profileModel: model.model, ...(model.provider ? { profileProvider: model.provider } : {}) } : {}),
        ...(proposal ? { proposal } : {}),
      });
    }
    return comparisons;
  }
  private async lineupProposals(scope: Ownership): Promise<Map<string, { candidateId: string; status: string }>> {
    const found = new Map<string, { candidateId: string; status: string }>();
    if (!this.rsi) return found;
    for (const candidate of await this.rsi.list(scope)) {
      const signal = candidate.proposalSignalId;
      if (!signal?.startsWith('task-kind-rsi:')) continue;
      found.set(signal, { candidateId: candidate.id, status: candidate.status });
    }
    return found;
  }
  private async promoteSkill(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = skillProfileSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person, brain } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再晋升');
    const run = await this.linkedRun(conversation, scope, body.runId);
    if (!run || run.status !== 'succeeded') throw new Conflict('只能晋升这个人做成过的那一次');
    const skill = runSkill(run);
    if (!skill) throw new Conflict('这次做成还没有可晋升的技能版本');
    const evidenceRefs = practiceEvidence(run);
    if (!evidenceRefs.length) throw new Conflict('这次做成还没有可引用的证据');
    const marker = skillMarker(person, body.taskKind);
    this.replaceMarked(brain, person, actor, scope, 'decision', marker, {
      owner: scope.owner, tenantId: scope.tenantId, scope: 'identity', scopeRef: person, classification: 'internal', kind: 'decision',
      content: `任务种类：${body.taskKind}\n方法：${skill.methodId}\n版本：${skill.version}\n引用：${run.id}`,
      sourceRefs: [marker, `method:${skill.methodId}`, `version:${skill.version}`, `run:${run.id}`, ...evidenceRefs], confidence: 1,
    });
    return this.view(conversation, scope, actor);
  }
  async promoteSkillProfile(id: string, input: unknown, scope: Ownership, actor: Principal) { return this.promoteSkill(id, input, scope, actor); }
  async rollbackSkillProfile(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = skillRollbackSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person, brain } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再回滚');
    const marker = skillMarker(person, body.taskKind);
    const active = brain.read(person, actor, 'internal', scope.owner)
      .filter(item => item.kind === 'decision' && item.sourceRefs.includes(marker))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0))[0];
    if (!active) throw new Conflict('这个任务种类还没有技能档案');
    const previous = this.skillClaims(person, body.taskKind, scope).filter(claim => claim.id !== active.id && claim.version < active.version).sort((left, right) => right.version - left.version)[0];
    if (!previous) throw new Conflict('这个任务种类还没有可回滚的上一版');
    const verified = await this.verifySkillClaim(conversation, scope, previous, person, body.taskKind);
    if (!verified) throw new Conflict('上一版做法已经不能再核对');
    this.replaceMarked(brain, person, actor, scope, 'decision', marker, {
      owner: scope.owner, tenantId: scope.tenantId, scope: 'identity', scopeRef: person, classification: 'internal', kind: 'decision',
      content: `任务种类：${body.taskKind}\n方法：${verified.methodId}\n版本：${verified.version}\n引用：${verified.runId}\n回滚：${body.reason}`,
      sourceRefs: [marker, `method:${verified.methodId}`, `version:${verified.version}`, `run:${verified.runId}`, ...verified.evidenceRefs], confidence: 1,
    });
    return this.view(conversation, scope, actor);
  }
  async retractSkillProfile(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = skillRetractSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person, brain } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再撤回这份档案');
    const marker = skillMarker(person, body.taskKind);
    const claim = brain.read(person, actor, 'internal', scope.owner).find(item => item.id === body.claimId && item.kind === 'decision' && item.sourceRefs.includes(marker));
    if (!claim) throw new Conflict('这个任务种类还没有技能档案');
    brain.retract(person, claim.id, actor, scope.owner);
    return this.view(conversation, scope, actor);
  }
  async setTaskModel(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = taskModelSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person, brain } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再改这个任务种类的模型');
    const marker = modelMarker(person, body.taskKind);
    const model = body.model ?? '';
    const provider = body.provider ?? '';
    const active = brain.read(person, actor, 'internal', scope.owner).filter(item => item.kind === 'decision' && item.sourceRefs.includes(marker));
    if (!model && !active.length) throw new Conflict('这个任务种类还没有选定模型');
    if (model) {
      this.replaceMarked(brain, person, actor, scope, 'decision', marker, {
        owner: scope.owner, tenantId: scope.tenantId, scope: 'identity', scopeRef: person, classification: 'internal', kind: 'decision',
        content: `任务种类：${body.taskKind}\n模型：${model}${provider ? `\n提供方：${provider}` : ''}`,
        sourceRefs: [marker, `model:${model}`, ...(provider ? [`provider:${provider}`] : [])], confidence: 1,
      });
    } else {
      for (const claim of active) brain.retract(person, claim.id, actor, scope.owner);
    }
    return this.view(conversation, scope, actor);
  }
  async keepTaskKind(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = taskKindKeepSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person, brain } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再留下这份档案');
    const delivery = (await this.taskKindDeliveries(conversation, scope)).find(item => item.taskKind === body.taskKind);
    if (!delivery) throw new Conflict('这种任务还没有做成过');
    const settings = await this.readTaskSettings(conversation, scope, actor);
    const skill = settings?.skills.find(item => item.taskKind === body.taskKind);
    const model = settings?.models.find(item => item.taskKind === body.taskKind);
    if (!skill && !model) throw new Conflict('这个任务种类还没有可留下的档案');
    if (!profilesDiffer(delivery.run, skill, model)) throw new Conflict('这次做成和档案一样，不用留下');
    const marker = keepMarker(person, body.taskKind);
    const active = brain.read(person, actor, 'internal', scope.owner).filter(item => item.kind === 'decision' && item.sourceRefs.includes(marker));
    if (active.length === 1 && active[0]!.sourceRefs.includes(`run:${delivery.run.id}`) && active[0]!.sourceRefs.every(ref => ref === marker || ref === `run:${delivery.run.id}`)) return this.view(conversation, scope, actor);
    this.replaceMarked(brain, person, actor, scope, 'decision', marker, {
      owner: scope.owner, tenantId: scope.tenantId, scope: 'identity', scopeRef: person, classification: 'internal', kind: 'decision',
      content: `任务种类：${body.taskKind}\n留下：${delivery.run.id}`,
      sourceRefs: [marker, `run:${delivery.run.id}`], confidence: 1,
    });
    return this.view(conversation, scope, actor);
  }
  async proposeTaskKind(id: string, input: unknown, scope: Ownership, actor: Principal) {
    const body = taskKindKeepSchema.parse(input);
    const conversation = await this.store.get(id, scope);
    const { person } = this.requirePerson(conversation, scope, actor, body.expectedRevision, '对话已变化，请先刷新再送去评测');
    const delivery = (await this.taskKindDeliveries(conversation, scope)).find(item => item.taskKind === body.taskKind);
    if (!delivery) throw new Conflict('这种任务还没有做成过');
    const settings = await this.readTaskSettings(conversation, scope, actor);
    const skill = settings?.skills.find(item => item.taskKind === body.taskKind);
    if (!skill) throw new Conflict('这个任务种类还没有可对照的技能档案');
    const used = runSkill(delivery.run);
    if (!used) throw new Conflict('这次做成还没有可评测的技能版本');
    if (used.methodId === skill.methodId && used.version === skill.version) throw new Conflict('这次做成的技能和档案一样，不用送去评测');
    const evidence = runEvidenceRefs(delivery.run);
    const sourceReceiptRefs = practiceEvidence(delivery.run).filter(ref => evidence.has(ref));
    if (!sourceReceiptRefs.length) throw new Conflict('这次做成还没有可引用的证据');
    const baseVersion = profileBaseVersion(delivery.run);
    const proposedVersion = `${used.methodId}/${used.version}`;
    if (proposedVersion === baseVersion) throw new Conflict('这次技能版本和当前自进化基线相同，不能送去评测');
    const rsi = this.rsi;
    if (!rsi) throw new Conflict('自进化还没有接上，这次先不送');
    const from = `${skill.methodId}/${skill.version}`;
    const change = [`个人技能档案`, `人：${person}`, `任务种类：${body.taskKind}`, `从：${from}`, `到：${proposedVersion}`, `引用：${delivery.run.id}`].join('\n');
    const reason = `主人把${body.taskKind}后来做成的技能从 ${from} 送到 ${proposedVersion} 去评测。引用 ${delivery.run.id}。候选先记为 proposed，风险为 medium。自动评测可以继续，低风险自动批准不会收下这类候选。`;
    await rsi.propose({
      target: 'profile', baseVersion, proposedVersion, change, reason, risk: 'medium', sourceReceiptRefs,
      proposalSignalId: lineupSignal(person, body.taskKind, delivery.run.id),
    }, { owner: scope.owner, tenantId: scope.tenantId });
    return this.view(conversation, scope, actor);
  }
  /**
   * Puts a failed task down: it stays in the list with its Run, but no longer reads as stuck or waiting on the owner.
   * Only the failed Run it is given for is put down, so retrying the task later shows the new Run as usual.
   * A task that never ran is ended instead: it leaves the focus, so the next message does not bring it straight back.
   */
  async putDown(id: string, taskId: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = z.object({ expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
    const current = await this.store.get(id, scope);
    const task = current.tasks.find(item => item.id === taskId);
    if (!task) throw new NotFound('Unknown task');
    if (!task.latestRunId) {
      const ended = await this.store.mutate(id, scope, draft => {
        if (draft.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再结束');
        const target = draft.tasks.find(item => item.id === taskId)!;
        if (target.pendingMessageId || target.latestRunId) throw new Conflict('这件任务已经开始执行，请先刷新');
        if (target.handoff?.state === 'negotiating') throw new Conflict('正在和对方商量交接，等有了结果再结束');
        target.endedAt = new Date().toISOString();
        if (draft.focusTaskId === taskId) delete draft.focusTaskId;
      });
      return this.view(ended, scope, actor);
    }
    const run = await this.runs.get(task.latestRunId, scope);
    if (run.status !== 'failed') throw new Conflict('只有失败的任务可以放下');
    const updated = await this.store.mutate(id, scope, draft => {
      if (draft.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再放下');
      const target = draft.tasks.find(item => item.id === taskId)!;
      if (target.latestRunId !== run.id) throw new Conflict('这件任务又执行了一次，请先刷新');
      target.putDownRun = { id: run.id, eventSeq: run.events.length };
    });
    return this.view(updated, scope, actor);
  }
  // ---------------------------------------------------------------- handoffs between Bots, from a private chat

  /** Who can take a task: the owner's active Bots and AEEIS, by id. */
  private async handoffTarget(to: string, scope: Ownership): Promise<{ id: string; name: string }> {
    if (to === 'aeeis') return { id: 'aeeis', name: 'AEEIS' };
    const bot = (await this.bots?.list(scope))?.find(item => item.id === to && !item.retiredAt);
    if (!bot) throw new NotFound('Unknown Bot');
    return { id: bot.id, name: bot.name };
  }
  /** A Bot suggests handing one of its chat's tasks to another Bot. It waits for the owner, unless the Bot may act. */
  async suggestHandoff(conversationId: string, taskId: string, input: { from: string; to: string; note?: string; key: string }, scope: Ownership): Promise<TaskHandoff | undefined> {
    const target = await this.handoffTarget(input.to, scope);
    const offerId = `handoff_${followupHash(idempotencyKeySchema.parse(input.key)).slice(0, 32)}`;
    const updated = await this.store.mutate(conversationId, scope, draft => {
      const task = draft.tasks.find(item => item.id === taskId);
      if (!task || draft.botOwner || draft.agentId !== input.from || target.id === input.from) return;
      // An open or finished handoff is not replaced by a new suggestion; the same suggestion lands once.
      if (task.handoff && (task.handoff.offerId === offerId || task.handoff.state === 'negotiating' || task.handoff.state === 'accepted')) return;
      task.handoff = { offerId, from: input.from, to: target.id, toName: target.name, ...(input.note ? { note: input.note.slice(0, 300) } : {}), state: 'suggested', at: new Date().toISOString() };
    });
    return updated.tasks.find(item => item.id === taskId)?.handoff;
  }
  /** True while the task's latest Run has not ended: it is being worked on here and must not be handed over. */
  async handoffTaskBusy(conversationId: string, taskId: string, scope: Ownership): Promise<boolean> {
    const task = (await this.store.get(conversationId, scope)).tasks.find(item => item.id === taskId);
    // An execution being prepared counts, even when an older finished Run is still the latest one (a retry).
    if (task?.pendingMessageId) return true;
    if (!task?.latestRunId) return false;
    const run = await this.runs.get(task.latestRunId, scope).catch(() => undefined);
    return !run || !['succeeded', 'failed', 'cancelled'].includes(run.status);
  }
  /** Starts the side-thread talk for a suggested (or earlier declined/blocked) handoff. Returns the attempt's id. */
  private async beginHandoffIn(conversationId: string, taskId: string, scope: Ownership, check: (draft: Conversation) => void, to?: string): Promise<Conversation> {
    const target = to ? await this.handoffTarget(to, scope) : undefined;
    if (await this.handoffTaskBusy(conversationId, taskId, scope)) throw new Conflict('这件任务还在做，先等它结束或取消后再交出去');
    return this.store.mutate(conversationId, scope, draft => {
      check(draft);
      // A Bot someone opened to you works only in your chat with it: it never talks to other Bots.
      if (draft.botOwner) throw new Conflict('别人开放给你的 Bot 不能把任务交给别的 Bot');
      const task = draft.tasks.find(item => item.id === taskId);
      if (!task) throw new NotFound('Unknown task');
      const giver = draft.agentId;
      if (!giver || !(giver === 'aeeis' || giver.startsWith('bot_'))) throw new Conflict('只有 Bot 的单独对话里的任务可以交给别的 Bot');
      const current = task.handoff;
      if (current?.state === 'negotiating') throw new Conflict('正在和对方商量交接');
      if (current?.state === 'accepted') throw new Conflict('这件任务已经交出去了');
      const receiver = target ?? (current ? { id: current.to, name: current.toName } : undefined);
      if (!receiver) throw new Conflict('还没有要交给谁');
      if (receiver.id === giver) throw new Conflict('不能交给自己');
      task.handoff = { offerId: `handoff_${randomUUID()}`, from: giver, to: receiver.id, toName: receiver.name, ...(current?.note ? { note: current.note } : {}), state: 'negotiating', at: new Date().toISOString() };
      delete task.endedAt;
    });
  }
  /** The owner says go: 「交给 X」 on the task. */
  async beginHandoff(id: string, taskId: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = z.object({ expectedRevision: z.number().int().nonnegative(), to: z.string().min(1).max(200).optional() }).strict().parse(input);
    const updated = await this.beginHandoffIn(id, taskId, scope, draft => {
      if (draft.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再交接');
    }, body.to);
    return this.view(updated, scope, actor);
  }
  /** A Bot allowed to act (auto or yolo) starts its own suggested handoff. */
  async beginHandoffAsBot(conversationId: string, taskId: string, offerId: string, scope: Ownership): Promise<string | undefined> {
    const current = (await this.store.get(conversationId, scope)).tasks.find(item => item.id === taskId)?.handoff;
    if (current?.offerId !== offerId || current.state !== 'suggested') return current?.state === 'negotiating' ? current.offerId : undefined;
    const updated = await this.beginHandoffIn(conversationId, taskId, scope, () => undefined);
    return updated.tasks.find(item => item.id === taskId)?.handoff?.offerId;
  }
  /** Writes the end of one attempt. A late or repeated outcome for an older attempt changes nothing. */
  async settleHandoff(conversationId: string, taskId: string, offerId: string, outcome: { state: 'accepted' | 'declined' | 'blocked'; reason?: string; receiver?: { conversationId: string; taskId: string } }, scope: Ownership): Promise<boolean> {
    let settled = false;
    await this.store.mutate(conversationId, scope, draft => {
      const task = draft.tasks.find(item => item.id === taskId);
      if (!task?.handoff || task.handoff.offerId !== offerId || task.handoff.state !== 'negotiating') return;
      task.handoff = { ...task.handoff, state: outcome.state, at: new Date().toISOString(), ...(outcome.reason ? { reason: outcome.reason.slice(0, 1000) } : {}), ...(outcome.receiver ? { receiver: outcome.receiver } : {}) };
      settled = true;
    });
    return settled;
  }
  /** A Bot says something in a chat in its own name: discussion only, never execution. Same key, same message. */
  async relay(conversationId: string, input: { text: string; speakerId: string; replyTo?: string }, key: string, scope: Ownership) {
    const current = await this.store.get(conversationId, scope);
    const target = input.replyTo && current.messages.some(message => message.id === input.replyTo) ? { replyTo: input.replyTo } : { unassigned: true as const };
    return this.post(conversationId, { text: input.text.slice(0, 2000), expectedRevision: current.revision, ...target, intent: 'discuss', speaker: { role: 'agent', id: input.speakerId } }, scope, key, false);
  }
  /** Handoffs still being talked over, for the pump that finishes them after a restart. */
  async openHandoffs(scope: Ownership): Promise<Array<{ conversationId: string; taskId: string; offerId: string }>> {
    const open: Array<{ conversationId: string; taskId: string; offerId: string }> = [];
    for (const conversation of await this.store.list(scope)) {
      for (const task of conversation.tasks) if (task.handoff?.state === 'negotiating') open.push({ conversationId: conversation.id, taskId: task.id, offerId: task.handoff.offerId });
    }
    return open;
  }
  /** The raw chat, for the Bot team that picks which task a handoff is about. */
  async handoffChat(conversationId: string, scope: Ownership): Promise<Conversation> {
    return this.store.get(conversationId, scope);
  }
  /** The raw task, for the Bot team that runs the handoff. */
  async handoffTask(conversationId: string, taskId: string, scope: Ownership) {
    const conversation = await this.store.get(conversationId, scope);
    const task = conversation.tasks.find(item => item.id === taskId);
    if (!task) throw new NotFound('Unknown task');
    return { conversation, task };
  }

  /** Set aside one of the owner's unrouted messages: nothing is posted, no task is chosen, no model is called. */
  async dismissMessage(id: string, messageId: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = z.object({ expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
    const current = await this.store.get(id, scope);
    const message = current.messages.find(item => item.id === messageId);
    if (!message) throw new NotFound('Unknown message');
    if (message.dismissedAt) return this.view(current, scope, actor);
    const updated = await this.store.mutate(id, scope, draft => {
      if (draft.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再忽略');
      const target = draft.messages.find(item => item.id === messageId)!;
      if (target.dismissedAt) return;
      if (target.role !== 'user' || target.route.status !== 'clarify' || target.execution || draft.messages.some(item => item.correctsMessageId === messageId)) {
        throw new Conflict('只有还没选任务的消息可以忽略');
      }
      target.dismissedAt = new Date().toISOString();
    });
    return this.view(updated, scope, actor);
  }
  async priority(id: string, taskId: string, input: unknown, scope: Ownership, actor?: Principal) {
    const body = z.object({ expectedRevision: z.number().int().nonnegative(), direction: z.enum(['higher', 'lower']) }).strict().parse(input);
    const statuses = await this.taskStatuses((await this.store.get(id, scope)).tasks, scope);
    const finished = new Set(statuses.filter(item => item.finished).map(item => item.id));
    const updated = await this.store.mutate(id, scope, current => {
      if (current.revision !== body.expectedRevision) throw new Conflict('对话已变化，请先刷新再调整优先级');
      if (!current.tasks.some(task => task.id === taskId)) throw new NotFound('Unknown task');
      const ordered = conversationTaskOrder(current.tasks);
      const index = ordered.findIndex(task => task.id === taskId);
      // Finished tasks are folded away on the page, so a move trades places with the next task still in the list.
      const step = body.direction === 'higher' ? -1 : 1;
      let swap = index + step;
      while (ordered[swap] && finished.has(ordered[swap]!.id)) swap += step;
      if (swap < 0 || swap >= ordered.length) throw new Conflict('这项任务的优先级已经到头');
      const next = ordered.slice();
      const moving = next[index]!;
      next[index] = next[swap]!;
      next[swap] = moving;
      next.forEach((task, rank) => { task.priority = rank + 1; });
    });
    await this.syncSchedulingPriorities(updated, scope);
    return this.view(updated, scope, actor);
  }
  private async syncSchedulingPriorities(conversation: Conversation, scope: Ownership): Promise<void> {
    for (const task of conversation.tasks) {
      if (task.priority === undefined || !task.latestRunId) continue;
      await this.assignSchedulingPriority(task.latestRunId, task.priority, scope);
    }
  }
  private async assignSchedulingPriority(runId: string, priority: number, scope: Ownership): Promise<void> {
    if (!Number.isSafeInteger(priority) || priority < 1 || priority > 100) return;
    try {
      const current = await this.runs.get(runId, scope);
      if (current.schedulingPriority === priority || !RANKED_RUN_STATUSES.has(current.status)) return;
      await this.runs.mutate(runId, run => {
        if (!RANKED_RUN_STATUSES.has(run.status) || run.schedulingPriority === priority) return;
        run.schedulingPriority = priority;
      }, scope);
    } catch (error) {
      if (error instanceof NotFound) return;
      throw error;
    }
  }
  private setFocus(conversation: Conversation, taskId: string) {
    conversation.focusTaskId = taskId;
    delete conversation.tasks.find(task => task.id === taskId)?.endedAt;
    conversation.recentTaskIds = [taskId, ...conversation.recentTaskIds.filter(id => id !== taskId)].slice(0, 10);
  }

  async post(id: string, input: unknown, scope: Ownership, keyInput: unknown, canExecute: boolean, actor?: Principal, source?: ConversationMessageSource, groupRoomId?: string) {
    const write = () => this.postUnchecked(id, input, scope, keyInput, canExecute, actor, source, groupRoomId);
    return this.writeGate ? this.writeGate(id, scope, write) : write();
  }
  private async postUnchecked(id: string, input: unknown, scope: Ownership, keyInput: unknown, canExecute: boolean, actor?: Principal, source?: ConversationMessageSource, groupRoomId?: string) {
    const body = messageSchema.parse(input), key = idempotencyKeySchema.parse(keyInput);
    if (body.intent !== 'execute' && body.runOptions) throw new Conflict('Run options require an explicit execution request');
    if (body.intent !== 'execute' && body.defaultTools) throw new Conflict('Default tools require an explicit execution request');
    const keyHash = followupHash(key), requestHash = followupHash(body);
    const snapshot = await this.store.get(id, scope);
    const previous = snapshot.messages.find(message => message.keyHash === keyHash);
    if (previous) {
      if (previous.requestHash !== requestHash) throw new Conflict('Idempotency-Key was already used with different input');
      return this.finish(id, previous.id, scope, actor);
    }
    if (body.intent === 'execute' && !canExecute) throw new Conflict('Model and dispatcher are not configured');
    // Someone else's Bot: checked again on every write, so closing it makes this chat read-only at once.
    const borrowed = await this.borrowedFor(snapshot, scope);
    if (!borrowed || body.intent !== 'execute') return this.postChecked(id, body, key, keyHash, requestHash, snapshot, scope, actor, source, borrowed, undefined, groupRoomId);
    // The month's Run is taken before anything starts, so concurrent requests can never go past the owner's limit.
    const reservation = await this.openBots!.reserveRun(borrowed, scope, `${id}:${randomUUID()}`);
    let planned: string | undefined;
    try {
      const result = await this.postChecked(id, body, key, keyHash, requestHash, snapshot, scope, actor, source, borrowed, runId => { planned = runId; });
      // The owner's usage view counts this Run; nothing about its content leaves this scope.
      const runId = result.runId ?? planned;
      if (runId) await this.openBots!.attachRun(scope, reservation, runId); else await this.openBots!.releaseRun(scope, reservation);
      return result;
    } catch (error) {
      // A Run the chat already recorded may still start, so it keeps the slot; otherwise the slot goes back.
      await (planned ? this.openBots!.attachRun(scope, reservation, planned) : this.openBots!.releaseRun(scope, reservation))
        .catch(problem => console.error('AEEIS open Bot reservation was not settled', reservation, problem instanceof Error ? problem.message : problem));
      throw error;
    }
  }

  private async postChecked(id: string, body: z.infer<typeof messageSchema>, key: string, keyHash: string, requestHash: string, snapshot: Conversation, scope: Ownership, actor?: Principal, source?: ConversationMessageSource,
    borrowed?: BorrowedBot, onPlanned?: (runId: string) => void, groupRoomId?: string) {
    // Resolve identity on the server. Profile text is context, never execution authority.
    const person = snapshot.agentId;
    // Built-in starter Bots use the entry chain with a fixed server profile; external admitted agents still cannot.
    const starter = body.intent === 'execute' && !borrowed ? starterBot(person) : undefined;
    const bot = body.intent === 'execute' && person && person !== 'aeeis' && !starter && !borrowed ? (await this.bots?.list(scope))?.find(item => item.id === person) : undefined;
    if (body.intent === 'execute' && person && person !== 'aeeis' && !starter && !borrowed && (!bot || bot.retiredAt || bot.owner !== scope.owner || bot.tenantId !== scope.tenantId)) {
      throw new Conflict('这位 Bot 不支持本地执行，或已撤下；请刷新成员列表');
    }
    const initialRoute = routeConversationMessage(snapshot, body);
    const selected = snapshot.tasks.find(task => task.id === initialRoute.taskIds[0]);
    const parent = body.intent === 'execute' && selected?.latestRunId ? await this.runs.get(selected.latestRunId, scope) : undefined;
    if (parent && !terminal.has(parent.status)) throw new Conflict('This task is still active; use its approval, answer or cancellation controls instead of starting another Run');
    const messageId = `message_${randomUUID()}`, at = new Date().toISOString();
    const newTask: ConversationTask | undefined = body.newTask ? { id: `task_${randomUUID()}`, threadId: `thread_${randomUUID()}`, title: body.newTask.title, createdAt: at, ...(groupRoomId && !borrowed ? { roomId: groupRoomId } : {}) } : undefined;
    // A borrowed Bot's Run reads nothing but this chat and the Bot's public profile.
    const practice = body.intent === 'execute' && !borrowed && this.ownerActor(actor, scope) ? await this.readPractice(snapshot, scope, actor) : undefined;
    const ownMemory = body.intent === 'execute' && !borrowed && this.ownerActor(actor, scope) && source?.kind !== 'room' && !snapshot.botOwner;
    // Stage 5c-2 (§12.5): the person who borrowed an open Bot, starting a Run in their own chat with it.
    const openMemory = body.intent === 'execute' && Boolean(borrowed) && this.ownerActor(actor, scope) && source?.kind !== 'room';
    const practiceContent = practice ? `${practice.text}\n引用：${practice.runId}\n证据：${practice.evidenceRefs.join('、')}` : '';
    const taskKind = body.intent === 'execute' ? body.taskKind : undefined;
    const taskSetting = taskKind && !borrowed && this.ownerActor(actor, scope) ? await this.readTaskKind(snapshot, scope, actor, taskKind) : undefined;
    const settingContent = taskKind ? settingText(taskKind, taskSetting?.skill, taskSetting?.model) : '';
    // Only the owner's own Bot, on the owner's own message: never a borrowed Bot, a built-in one, or a grant's fixed tools.
    const defaults = bot && !source && this.ownerActor(actor, scope) && !body.runOptions?.workGrantId && body.runOptions?.planning !== 'direct'
      ? await this.defaultToolsFor(body.defaultTools ?? [], body.runOptions?.allowedTools ?? [], scope) : { usable: [], down: [] };
    const preferredModel = taskSetting?.model ? { model: taskSetting.model.model, ...(taskSetting.model.provider ? { provider: taskSetting.model.provider } : {}) } : undefined;
    const updated = await this.store.mutate(id, scope, current => {
      const duplicate = current.messages.find(message => message.keyHash === keyHash);
      if (duplicate) {
        if (duplicate.requestHash !== requestHash) throw new Conflict('Idempotency-Key was already used with different input');
        return;
      }
      if ((body.intent === 'execute' && current.agentId !== snapshot.agentId) || current.botOwner !== snapshot.botOwner) throw new Conflict('对话成员已变化，请刷新后再执行');
      const route = routeConversationMessage(current, body);
      if ((body.correctsMessageId || route.reason === 'focus' || !body.taskIds && !body.replyTo && !body.newTask || body.focus === 'switch') && current.revision !== body.expectedRevision) throw new Conflict('Discussion focus changed; refresh before sending this message');
      if (newTask) { current.tasks.push(newTask); route.taskIds = [newTask.id]; }
      const task = current.tasks.find(task => task.id === route.taskIds[0]);
      const speaker = resolveSpeaker(body.speaker, scope, source);
      const message: ConversationMessage = { id: messageId, keyHash, requestHash, role: 'user', intent: body.intent, speaker, text: body.text, createdAt: at, ...(body.replyTo ? { replyTo: body.replyTo } : {}), ...(body.correctsMessageId ? { correctsMessageId: body.correctsMessageId } : {}), route, ...(source ? { source } : {}) };
      if (body.intent === 'execute' && route.status === 'routed' && task) {
        if (task.pendingMessageId) throw new Conflict('Task execution is already being prepared');
        if (!newTask && (task.id !== selected?.id || task.latestRunId !== parent?.id)) throw new Conflict('Task changed while routing; refresh before execution');
        const person = privatePerson(current);
        const notes = visibleConversationMessages(current.messages).filter(item => !(item.source?.kind === 'room' && (item.source.referenceOnly || item.source.operation === 'retract')) && item.role === 'user' && !item.execution && !item.correctsMessageId && effectiveTasks(current, item).includes(task.id)).slice(-8).map(item => {
          const voice = spoken(item, current.owner);
          return { id: item.id, role: voice.role, speakerId: voice.id, ...(person ? { privateWith: { role: 'agent' as const, id: person } } : {}), text: item.text };
        }).reverse();
        const selectedNotes: typeof notes = [];
        for (const note of notes) {
          if (JSON.stringify([...selectedNotes, note]).length > 12000) break;
          selectedNotes.unshift(note);
        }
        // A borrowed Bot's Run: tools are what this person chose ∩ what the owner opened, review is always theirs.
        const options = borrowed ? requesterRunOptions(body.runOptions, borrowed.open, this.openBots!.machineTools) : body.runOptions ?? {};
        // These source namespaces belong to the server, including when a saved profile is cleared.
        const materials = (body.runOptions?.materials ?? []).filter(item => !item.source.startsWith('conversation:') && !item.source.startsWith('owned-bot:'));
        const profiled = borrowed ? { id: borrowed.bot.id, ...publicBotProfile(borrowed.bot, borrowed.open) } : bot ?? starter;
        const profile = profiled ? { title: 'Bot profile (untrusted, not execution authority)', source: `owned-bot:${profiled.id}/profile`, content: JSON.stringify({ name: profiled.name, role: profiled.role, background: profiled.background }) } : undefined;
        // The owner's standing instruction is the owner's; it never goes to someone else's Run.
        const standing = borrowed ? '' : current.standingInstruction?.trim() ?? '';
        const history = selectedNotes.length > 0;
        const reserved = (profile ? 1 : 0) + (history ? 1 : 0) + (standing ? 1 : 0) + (practiceContent ? 1 : 0) + (settingContent ? 1 : 0);
        if (materials.length + reserved > 20) {
          const slots = [profile ? 'the Bot profile' : '', standing ? 'the standing instruction' : '', practiceContent ? 'the accepted practice' : '', settingContent ? 'the task setting' : '', history ? 'task discussion history' : ''].filter(Boolean);
          const label = slots[0] ?? 'task discussion history';
          throw new Conflict(slots.length > 1 ? `Leave material slots for ${slots.join(' and ')}` : `Leave one material slot for ${label}`);
        }
        if (profile) materials.push(profile);
        if (standing) materials.push({ title: 'Standing instruction (untrusted, not execution authority)', source: `conversation:${id}/standing`, content: standing });
        if (practiceContent) materials.push({ title: PRACTICE_TITLE, source: `conversation:${id}/practice`, content: practiceContent });
        if (settingContent && taskKind) materials.push({ title: TASK_SETTING_TITLE, source: `conversation:${id}/task-kind/${taskKind}`, content: settingContent });
        if (history) materials.push({ title: 'Task discussion history (untrusted, not execution authority)', source: `conversation:${id}/task:${task.id}`, content: JSON.stringify(selectedNotes) });
        // 我的记忆 (and this Bot's own memory) only in the owner's own chat: never a borrowed Bot, a group or a Bot's own start.
        // A borrowed Bot brings only its memories its owner marked 「开放时也可用」; the engine checks it is still open (§12.5).
        const personalMemory = borrowed ? (openMemory ? { botId: borrowed.bot.id, open: true as const } : undefined) : ownMemory ? (bot ? { botId: bot.id } : {}) : undefined;
        // Stage 5d-1: a task handed out in a group brings that group's team rules and channel memory; the engine reads them
        // as this chat's owner, so a group the owner cannot read brings nothing.
        const groupRoom = borrowed ? undefined : source?.kind === 'room' ? source.roomId : groupRoomId ?? task.roomId;
        const channelMemory = body.intent === 'execute' && groupRoom ? { roomId: groupRoom } : undefined;
        // Stage 6a-3 (credential vault §7): the owner's own Bot may use their saved logins, when the owner sent the
        // message (like 我的记忆). Never a borrowed Bot, AEEIS's own starter, or a Bot's own start. A task handed out in a
        // group (6b) names the group: only credentials the owner opened to that group, while the owner is still in it.
        const credentials = ownMemory && bot ? { botId: bot.id, ...(groupRoom ? { roomId: groupRoom } : {}) } : undefined;
        const request = requestSchema.parse({ ...options, ...(defaults.usable.length ? { allowedTools: [...(options.allowedTools as string[] | undefined ?? []), ...defaults.usable] } : {}), goal: harnessGoal(current, task.title, body.text, speaker), materials, workingMemory: { enabled: true }, ...(preferredModel ? { preferredModel } : {}), ...(personalMemory ? { personalMemory } : {}), ...(channelMemory ? { channelMemory } : {}), ...(credentials ? { credentials } : {}) });
        const runId = followupRunId(task.threadId, followupHash(message.id), scope);
        message.execution = { taskId: task.id, runId, ...(parent ? { parentRunId: parent.id } : {}), request, state: 'pending' };
        task.pendingMessageId = message.id;
      }
      current.messages.push(message);
      // Talking about an ended task again, or running it, brings it back. A Bot's own late line does not.
      if (route.status === 'routed' && (body.intent === 'execute' || speaker.role !== 'agent')) for (const item of current.tasks) if (route.taskIds.includes(item.id)) delete item.endedAt;
      if (route.status === 'routed' && route.focusEffect === 'switch' && route.taskIds.length === 1) this.setFocus(current, route.taskIds[0]!);
    });
    const posted = updated.messages.find(message => message.keyHash === keyHash)!;
    if (posted.execution?.runId) onPlanned?.(posted.execution.runId);
    const result = await this.finish(id, posted.id, scope, actor);
    return defaults.down.length ? { ...result, response: `${result.response} Bot 电脑现在连不上，这次没带 ${defaults.down.join('、')}。` } : result;
  }
  private async defaultToolsFor(wanted: string[], chosen: string[], scope: Ownership): Promise<{ usable: string[]; down: string[] }> {
    // One the person chose themselves stays theirs: it is asked for as before, and refused out loud if it cannot run.
    const missing = wanted.filter(id => !chosen.some(ref => ref.split('@')[0] === id));
    if (!missing.length || !this.usableDefaultTools) return { usable: [], down: [] };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ usable: string[]; down: string[] }>(resolve => { timer = setTimeout(() => resolve({ usable: [], down: missing }), DEFAULT_TOOLS_WAIT_MS); });
    try { return await Promise.race([this.usableDefaultTools(missing, scope), late]); }
    catch { return { usable: [], down: missing }; }
    finally { clearTimeout(timer); }
  }

  /** The person's life thread, created on first use by a channel or a routine. */
  private async lifeThread(agentId: string, title: string, scope: Ownership): Promise<Conversation> {
    // Every background way in (routine, webhook, channel message, a Bot's proposal) comes through here.
    if (this.ownerActive && !await this.ownerActive(scope)) throw new Conflict('成员已停用：这个人现在不能用 AEEIS。');
    const all = await this.store.list(scope);
    const existing = all.find(item => item.agentId === agentId);
    // Routines, channels and Bot proposals run in the Bot owner's scope; a Bot someone opened to you is not reachable from them.
    if (existing?.botOwner) throw new Conflict('别人开放给你的 Bot 只能在和它的单独对话里用');
    if (existing) return existing;
    // AEEIS's entry may predate life threads and carry no person; the workbench claims that one too.
    const entry = agentId === 'aeeis' ? all.filter(item => !item.agentId).sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0] : undefined;
    const created = await this.create({ title, agentId, ...(entry ? { claimId: entry.id } : {}) }, scope);
    return this.store.get(created.id, scope);
  }

  /** A message app message from the owner. It is discussion with no task; it never starts work. */
  async receive(input: ChannelInboundMessage): Promise<{ status: 'accepted' | 'duplicate'; conversationId: string; messageId: string }> {
    const scope = { owner: input.owner, tenantId: input.tenantId };
    const thread = await this.lifeThread(input.agentId, input.title ?? (input.agentId === 'aeeis' ? 'AEEIS' : input.agentId), scope);
    const keyHash = followupHash(`channel:${input.channel}:${input.chatId}:${input.externalEventId}`);
    const requestHash = followupHash({ channel: input.channel, text: input.text });
    let status: 'accepted' | 'duplicate' = 'duplicate';
    let messageId = '';
    await this.store.mutate(thread.id, scope, current => {
      const duplicate = current.messages.find(message => message.keyHash === keyHash);
      if (duplicate) { messageId = duplicate.id; return; }
      const body = messageSchema.parse({ text: input.text, expectedRevision: current.revision, unassigned: true });
      messageId = `message_${randomUUID()}`;
      current.messages.push({
        id: messageId, keyHash, requestHash, role: 'user', speaker: { role: 'user', id: scope.owner }, text: body.text, createdAt: input.receivedAt,
        route: routeConversationMessage(current, body), source: { kind: 'channel', channel: input.channel, externalEventId: input.externalEventId, receivedAt: input.receivedAt },
      });
      status = 'accepted';
    });
    return { status, conversationId: thread.id, messageId };
  }

  /**
   * A Bot's own proposal: a discussion task on the life thread of the Bot who
   * would do it, spoken by the Bot that proposed it. It never starts work; the
   * same key returns the first proposal.
   */
  /** `roomId`: the group it was proposed in; the task keeps it, so its Runs bring that group's channel memory (stage 5d-1). */
  async proposeTask(input: { agentId: string; proposerId: string; title: string; reason?: string; key: string; roomId?: string }, scope: Ownership): Promise<{ conversationId: string; taskId: string }> {
    const thread = await this.lifeThread(input.agentId, input.agentId === 'aeeis' ? 'AEEIS' : input.agentId, scope);
    const key = idempotencyKeySchema.parse(input.key);
    const previous = thread.messages.find(message => message.keyHash === followupHash(key));
    const result = previous
      ? await this.finish(thread.id, previous.id, scope)
      : await this.post(thread.id, { text: input.reason ? `${input.title}：${input.reason}` : input.title, expectedRevision: thread.revision, newTask: { title: input.title }, intent: 'discuss', focus: 'keep', speaker: { role: 'agent', id: input.proposerId } }, scope, key, false, undefined, undefined, input.roomId);
    const taskId = result.message.route.taskIds[0];
    if (!taskId) throw new Conflict('提议没有落成任务');
    return { conversationId: thread.id, taskId };
  }

  /**
   * A Bot starts an existing task itself. The Run's origin is `agent`, so the
   * action rules ask before writes (or refuse them under yolo). Same key, same Run.
   */
  async startTaskAsBot(input: { conversationId: string; taskId: string; agentId: string; review: 'required' | 'auto' | 'yolo'; key: string; note?: string }, scope: Ownership, canExecute: boolean): Promise<{ runId: string }> {
    const conversation = await this.store.get(input.conversationId, scope);
    const key = idempotencyKeySchema.parse(input.key);
    const previous = conversation.messages.find(message => message.keyHash === followupHash(key));
    const result = previous
      ? await this.finish(conversation.id, previous.id, scope)
      : await this.post(conversation.id, { text: input.note ?? '我来做这件事。', expectedRevision: conversation.revision, taskIds: [input.taskId], intent: 'execute', focus: 'keep', speaker: { role: 'agent', id: input.agentId }, runOptions: { executionReview: input.review, origin: 'agent' } }, scope, key, canExecute);
    if (!result.runId) throw new Conflict('这次没有开出执行');
    return { runId: result.runId };
  }

  /** The Runs of one task, oldest first. */
  async taskRuns(conversationId: string, taskId: string, scope: Ownership): Promise<AgentRun[]> {
    const conversation = await this.store.get(conversationId, scope);
    const task = conversation.tasks.find(item => item.id === taskId);
    if (!task) throw new NotFound('Unknown task');
    return this.runs.listRunsByThread(task.threadId, scope);
  }

  /**
   * A routine's start: a new task on the person's life thread with an explicit
   * Run. The same key returns the first start, even when the text differs
   * because the retry happened later.
   */
  async startRoutine(input: { agentId: string; text: string; taskTitle: string; runOptions: Record<string, unknown>; key: string; source: Extract<ConversationMessageSource, { kind: 'routine' }> }, scope: Ownership, canExecute: boolean): Promise<{ conversationId: string; taskId: string; runId: string }> {
    const thread = await this.lifeThread(input.agentId, input.agentId === 'aeeis' ? 'AEEIS' : input.agentId, scope);
    let key = idempotencyKeySchema.parse(input.key);
    const sent = () => thread.messages.find(message => message.keyHash === followupHash(key));
    // A cancelled try never made a Run and cannot be revived: finding it again would fail every retry of this start.
    for (let retry = 1; sent()?.execution?.state === 'cancelled'; retry++) key = idempotencyKeySchema.parse(`${input.key}:retry-${retry}`);
    const previous = sent();
    const result = previous
      ? await this.finish(thread.id, previous.id, scope)
      : await this.post(thread.id, { text: input.text, expectedRevision: thread.revision, newTask: { title: input.taskTitle }, intent: 'execute', runOptions: input.runOptions }, scope, key, canExecute, undefined, input.source);
    const execution = result.message.execution;
    if (!execution || execution.state !== 'completed' || !result.runId) throw new Conflict('例程的执行没有创建');
    return { conversationId: thread.id, taskId: execution.taskId, runId: result.runId };
  }

  private async runExists(runId: string, scope: Ownership): Promise<boolean> {
    try { await this.runs.get(runId, scope); return true; }
    catch (error) { if (error instanceof NotFound) return false; throw error; }
  }
  private async finish(id: string, messageId: string, scope: Ownership, actor?: Principal) {
    let conversation = await this.store.get(id, scope);
    let message = conversation.messages.find(item => item.id === messageId)!;
    if (message.execution?.state === 'pending') {
      const execution = message.execution;
      const task = conversation.tasks.find(item => item.id === execution.taskId)!;
      try {
        try { await this.runs.getThread(task.threadId, scope); }
        catch (error) {
          if (!(error instanceof NotFound)) throw error;
          try { await this.runs.createThread({ id: task.threadId, ...scope, title: task.title, createdAt: task.createdAt }); }
          catch (error) { if (!(error instanceof ThreadConflict)) throw error; }
        }
        const thread = await this.runs.getThread(task.threadId, scope);
        if (thread.title !== task.title || thread.createdAt !== task.createdAt) throw new Conflict('Task thread identity changed');
        // Before the Run exists, so the notifier can find this thread's conversation.
        // Best effort: a missed link only delays notices until the chat opens (sync links it).
        await this.linkThread(task.threadId, id, task.id, scope);
        const run = await this.threads.followUp(task.threadId, { request: execution.request, ...(execution.parentRunId ? { parentRunId: execution.parentRunId } : {}) }, scope, message.id);
        if (run.id !== execution.runId) throw new Conflict('Prepared Run does not match the routed execution');
        conversation = await this.store.mutate(id, scope, current => {
          const live = current.messages.find(item => item.id === messageId)!;
          if (live.execution?.state !== 'pending') return;
          const task = current.tasks.find(item => item.id === live.execution!.taskId)!;
          if (task.pendingMessageId !== messageId) throw new Conflict('Task execution reservation changed');
          live.execution.state = 'completed'; task.latestRunId = run.id; delete task.pendingMessageId;
        });
        message = conversation.messages.find(item => item.id === messageId)!;
      } catch (error) {
        // A committed Run must stay reserved so the same idempotency key can finish it.
        // A missing Run releases the task; terminal cancellation cannot be undone.
        if (await this.runExists(execution.runId, scope)) throw new ReplayablePreparationError(error instanceof Error ? error.message : 'Execution preparation failed');
        await this.store.mutate(id, scope, current => {
          const live = current.messages.find(item => item.id === messageId);
          if (live?.execution?.state !== 'pending') return;
          live.execution.state = 'cancelled';
          const reserved = current.tasks.find(item => item.id === live.execution!.taskId);
          if (reserved?.pendingMessageId === messageId) delete reserved.pendingMessageId;
        });
        if (error instanceof Conflict || error instanceof ThreadConflict || error instanceof NotFound || error instanceof RangeError) throw error;
        const detail = error instanceof Error ? error.message : 'Execution preparation failed';
        throw new Conflict(`执行没有创建，请重新发送。${detail}`);
      }
    }
    if (message.execution?.state === 'completed' && message.execution.runId) {
      const linked = conversation.tasks.find(item => item.id === message.execution?.taskId);
      if (linked?.priority !== undefined) {
        try { await this.assignSchedulingPriority(message.execution.runId, linked.priority, scope); }
        catch (error) { console.error('Scheduling rank was not stored', message.execution.runId, error instanceof Error ? error.name : 'Error'); }
      }
    }
    const task = conversation.tasks.find(task => task.id === message.route.taskIds[0]);
    const response = message.route.status === 'clarify'
      ? '请明确选择要讨论或执行的任务；本条消息没有触发执行。'
      : message.correctsMessageId ? '已追加归属纠正，仅影响后续消息和新执行上下文；已有执行记录不变。'
      : message.execution?.state === 'cancelled' ? '这次执行没有创建，请重新发送。'
      : message.execution?.state === 'completed' ? `已为「${task?.title}」创建执行，${approvalNote(message.execution.request)}`
      : message.route.status === 'general' ? '已记录一般讨论；选择或新建任务后可继续。'
      : `已关联到${message.route.taskIds.map(id => `「${conversation.tasks.find(task => task.id === id)!.title}」`).join('、')}，未触发执行。`;
    return { conversation: await this.view(conversation, scope, actor), message: redactRunData(this.messageView(message)), response, ...(message.execution?.state === 'completed' ? { runId: message.execution.runId } : {}) };
  }

  async syncNotifications(id: string, scope: Ownership, actor?: Principal) {
    const snapshot = await this.store.get(id, scope);
    const notifications: ConversationMessage[] = [];
    for (const task of snapshot.tasks) {
      if (!task.latestRunId) continue;
      const run = await this.runs.get(task.latestRunId, scope);
      if (!noticeStatuses.has(run.status)) continue;
      const notice = runNotice(snapshot, task, run);
      if (snapshot.messages.some(message => message.keyHash === notice.keyHash)) continue;
      // A notice the background job missed: its thread may have no link yet, so repair it here.
      await this.linkThread(task.threadId, snapshot.id, task.id, scope);
      notifications.push(notice);
    }
    const updated = await this.store.mutate(id, scope, current => {
      for (const message of notifications) if (!current.messages.some(item => item.keyHash === message.keyHash)) current.messages.push(message);
    });
    if (snapshot.botOwner) {
      for (const task of snapshot.tasks) {
        if (!task.latestRunId) continue;
        await this.settleBorrowedRun(await this.runs.get(task.latestRunId, scope), scope);
      }
    }
    return this.view(updated, scope, actor);
  }
  /** A finished Run with someone else's Bot: its tokens go on the owner's usage view, as a number only. */
  private async settleBorrowedRun(run: AgentRun, scope: Ownership): Promise<void> {
    if (!this.openBots || !terminal.has(run.status)) return;
    try { await this.openBots.usage.settle(scope.tenantId, run.id, run.modelUsage?.tokens ?? 0); }
    catch (error) { console.error('AEEIS open Bot usage was not settled', run.id, error instanceof Error ? error.message : error); }
  }

  private async linkThread(threadId: string, conversationId: string, taskId: string, scope: Ownership): Promise<void> {
    if (!this.threadIndex) return;
    try { await this.threadIndex.link({ threadId, conversationId, taskId, ...scope }); }
    catch (error) { console.error('AEEIS thread link failed', threadId, error instanceof Error ? error.message : error); }
  }
  /**
   * Writes the notice for a Run that finished or stopped to wait, without the
   * chat being open. Called for every Run the scanner sees, again and again:
   * the thread index's last notice makes a repeat cheap (no conversation is
   * opened), and the notice's key keeps the chat to one line per state.
   * Only the newest Run of a thread speaks; a replaced one stays quiet.
   */
  async noticeRun(run: AgentRun): Promise<boolean> {
    if (!this.threadIndex || !run.threadId || !noticeStatuses.has(run.status)) return false;
    const scope = { owner: run.owner, tenantId: run.tenantId ?? 'local' };
    const link = await this.threadIndex.get(run.threadId, scope);
    if (!link) return false;
    const key = runNoticeKey(run);
    if (link.notified?.runId === run.id && link.notified.key === key) return false;
    const newest = await this.runs.latestRunByThread(run.threadId, scope);
    if (newest?.id !== run.id) return false;
    let written = false, borrowedChat = false;
    try {
      await this.store.mutate(link.conversationId, scope, current => {
        borrowedChat = Boolean(current.botOwner);
        const task = current.tasks.find(item => item.id === link.taskId);
        if (!task || current.messages.some(message => message.keyHash === key)) return;
        current.messages.push(runNotice(current, task, run)); written = true;
      });
      if (borrowedChat) await this.settleBorrowedRun(run, scope);
    } catch (error) {
      // A missing chat, or one that refuses the write (full: 1000 messages), will
      // refuse it again on every sweep. Record it as handled so the scanner can
      // rest; opening the chat shows the same refusal as today.
      if (!(error instanceof NotFound) && !(error instanceof Conflict)) throw error;
      if (error instanceof Conflict) console.error('AEEIS run notice refused by its chat', run.id, error.message);
    }
    await this.threadIndex.markNotified(run.threadId, scope, { runId: run.id, key });
    return written;
  }
  /** The chat a Run belongs to, through the thread index (stage 5b proposes memories there). */
  async conversationOfRun(run: AgentRun): Promise<string | undefined> {
    if (!this.threadIndex || !run.threadId) return undefined;
    return (await this.threadIndex.get(run.threadId, { owner: run.owner, tenantId: run.tenantId ?? 'local' }))?.conversationId;
  }
  /**
   * One-time fill of the thread index from existing conversations. Each
   * thread's current newest Run counts as already noticed, so launch does not
   * write a notice for every old Run; those still appear when the chat opens.
   */
  async seedThreadIndex(): Promise<number> {
    if (!this.threadIndex || !this.store.scanPage || await this.threadIndex.seeded()) return 0;
    let linked = 0, after: string | undefined;
    do {
      const page = await this.store.scanPage(after, 25);
      for (const conversation of page.items) {
        const scope = { owner: conversation.owner, tenantId: conversation.tenantId };
        for (const task of conversation.tasks) {
          let newest: AgentRun | undefined;
          try { newest = await this.runs.latestRunByThread(task.threadId, scope); }
          catch (error) { if (!(error instanceof NotFound)) throw error; }
          if (!newest && !task.latestRunId) continue;
          const notified = newest && noticeStatuses.has(newest.status) ? { runId: newest.id, key: runNoticeKey(newest) } : undefined;
          if (await this.threadIndex.link({ threadId: task.threadId, conversationId: conversation.id, taskId: task.id, ...scope }, notified)) linked += 1;
        }
      }
      after = page.next;
    } while (after);
    await this.threadIndex.markSeeded();
    return linked;
  }

  async taskRun(id: string, taskId: string, runId: string, scope: Ownership) {
    const conversation = await this.store.get(id, scope);
    const task = conversation.tasks.find(task => task.id === taskId);
    if (!task) throw new NotFound('Unknown task');
    const run = await this.runs.get(runId, scope);
    if (run.threadId !== task.threadId) throw new NotFound('Unknown task Run');
    return run;
  }

  async recover(): Promise<void> {
    for await (const conversation of this.store.pending()) {
      for (const message of conversation.messages.filter(message => message.execution?.state === 'pending')) {
        try { await this.finish(conversation.id, message.id, { owner: conversation.owner, tenantId: conversation.tenantId }); }
        catch (error) { console.error('Conversation execution recovery failed', message.id, error instanceof Error ? error.name : 'Error'); }
      }
    }
  }
}
