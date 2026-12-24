import { answerArtifact, isStandInAnswer, readableAnswer } from './readable-answer.js';

/** Work of a routine that did not count as delivered: its review turned it down to the end, or the Run stopped before its
 * last step. The Run counts as failed, but the text is there: its owner gets it with the reasons in front, instead of
 * nothing. Pure code, shared by the server and the page. */
interface Report<T> {
  origin?: string | undefined; status: string; partial?: boolean | undefined; artifacts: readonly T[];
  review?: { verdict: string; summary: string; issues: readonly string[] } | undefined;
  plans: ReadonlyArray<{ nodes: ReadonlyArray<{ id: string; title: string }> }>;
  steps: ReadonlyArray<{ taskId: string; status: string }>;
}
export interface HeldReport<T> { kind: 'rejected' | 'unfinished'; artifact: T; reasons: string[] }

export function unfinishedSteps(run: Pick<Report<unknown>, 'plans' | 'steps'>): string[] {
  return (run.plans.at(-1)?.nodes ?? []).filter(node => run.steps.find(step => step.taskId === node.id)?.status !== 'succeeded').map(node => node.title.replace(/\s+/g, ' ').trim());
}
export function heldReport<T extends { content: string }>(run: Report<T>): HeldReport<T> | undefined {
  if (run.origin !== 'routine' || run.status !== 'failed') return;
  const artifact = answerArtifact(run.artifacts);
  if (!artifact || isStandInAnswer(artifact.content)) return;
  if (run.review?.verdict === 'needs_revision') return { kind: 'rejected', artifact, reasons: rejectionReasons(run.review) };
  // Only work that was kept on purpose when the Run was closed (terminalize-run.ts); other failures leave scraps.
  const left = run.partial ? unfinishedSteps(run) : [];
  return left.length ? { kind: 'unfinished', artifact, reasons: capped(left) } : undefined;
}
/** The words for each kind, the same in the mail and on the page. */
export const HELD_REPORT_WORDS: Record<HeldReport<unknown>['kind'], { headline: string; caution: string; reasons: string; chat: string }> = {
  rejected: { headline: '复核没通过', caution: '下面是没改好的稿子：先看原因，用之前自己核对。', reasons: '复核没通过的原因', chat: '写了，但复核没通过。稿子和原因在任务页里，用之前自己核对。' },
  unfinished: { headline: '没做完', caution: '下面是停下之前写好的部分，不是完整的报告，用之前自己核对。', reasons: '还没做的步骤', chat: '没做完就停下了。已经写好的部分在任务页里，用之前自己核对。' },
};

const MAX_REASONS = 5, REASON_CHARS = 300;
const ID = '(?:receipt|executor|source|artifact|model|evidence)_[0-9a-f]{8}[A-Za-z0-9_-]*';
const IDS = new RegExp(` ?${ID}(?:[ 、，,和与]+${ID})* ?`, 'g');
const capped = (reasons: string[]) => reasons.length > MAX_REASONS ? [...reasons.slice(0, MAX_REASONS), `另外还有 ${reasons.length - MAX_REASONS} 条。`] : reasons;
/** The reviewer writes for the executor; this drops what only means something there: the round's numbering and evidence IDs. */
function rejectionReasons(review: { summary: string; issues: readonly string[] }): string[] {
  const said = review.issues.length ? review.issues : [review.summary];
  return capped(said.map(issue => {
    const text = readableAnswer(issue).text.replace(IDS, '来源记录').replace(/\s+/g, ' ').replace(/^上一?轮问题 ?\d* ?仍?未(?:实质|完全)?(?:修复|解决) ?[：:] ?/, '').trim();
    return text.length > REASON_CHARS ? `${text.slice(0, REASON_CHARS).trimEnd()}…` : text;
  }).filter(Boolean));
}
