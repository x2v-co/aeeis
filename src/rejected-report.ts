import { answerArtifact, isStandInAnswer, readableAnswer } from './readable-answer.js';

/** A routine's report that its review turned down to the end. The Run counts as failed, but the work is there: its owner
 * gets it with the reasons in front, instead of nothing. Pure code, shared by the server and the page. */
interface Reviewed<T> {
  origin?: string | undefined; status: string; artifacts: readonly T[];
  review?: { verdict: string; summary: string; issues: readonly string[] } | undefined;
}
export function rejectedReport<T extends { content: string }>(run: Reviewed<T>): T | undefined {
  if (run.origin !== 'routine' || run.status !== 'failed' || run.review?.verdict !== 'needs_revision') return;
  const answer = answerArtifact(run.artifacts);
  return answer && !isStandInAnswer(answer.content) ? answer : undefined;
}

const MAX_REASONS = 5, REASON_CHARS = 300;
const ID = '(?:receipt|executor|source|artifact|model|evidence)_[0-9a-f]{8}[A-Za-z0-9_-]*';
const IDS = new RegExp(` ?${ID}(?:[ 、，,和与]+${ID})* ?`, 'g');
/** The reviewer writes for the executor; this drops what only means something there: the round's numbering and evidence IDs. */
export function rejectionReasons(review: { summary: string; issues: readonly string[] }): string[] {
  const said = review.issues.length ? review.issues : [review.summary];
  const reasons = said.map(issue => {
    const text = readableAnswer(issue).text.replace(IDS, '来源记录').replace(/\s+/g, ' ').replace(/^上一?轮问题 ?\d* ?仍?未(?:实质|完全)?(?:修复|解决) ?[：:] ?/, '').trim();
    return text.length > REASON_CHARS ? `${text.slice(0, REASON_CHARS).trimEnd()}…` : text;
  }).filter(Boolean);
  return reasons.length > MAX_REASONS ? [...reasons.slice(0, MAX_REASONS), `另外还有 ${reasons.length - MAX_REASONS} 条。`] : reasons;
}
