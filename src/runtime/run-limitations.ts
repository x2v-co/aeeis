import { digest } from './digest.js';
import type { AgentRun } from './contracts.js';
import { RUNTIME_UNKNOWN_SUFFIX } from '../readable-answer.js';

/** Surface partial input failures even when no artifact could be produced. */
export function populateRunLimitations(run: AgentRun): void {
  const reasons = run.events.filter(event => event.type === 'input.unavailable_partial').map(event => event.data.reason).filter((reason): reason is string => typeof reason === 'string' && Boolean(reason.trim()));
  const limitations = [...new Set([...(run.limitations ?? []), ...reasons, ...run.artifacts.flatMap(artifact => artifact.limitations ?? [])])];
  if (limitations.length) run.limitations = limitations;
  // r79 md: the suffix was appended while the Run was still executing, so later tasks received it in their
  // dependencies, copied it, and the reviewer saw (and rejected) repeated Unknown: lists. It belongs to the
  // delivered output only: add it once the Run is terminal, and strip it from in-flight artifacts.
  const delivered = !['queued', 'planning', 'running', 'reviewing'].includes(run.status) || (run.status === 'reviewing' && (run.review?.verdict === 'accepted' || run.stopReview === 'pending'));
  if (run.partial || !delivered) {
    const unknown = run.partial && delivered ? partialUnknownSection(run) : undefined;
    for (const artifact of run.artifacts) {
      // Replace only the runtime-generated suffix as tasks and review finish.
      const content = stripRuntimeUnknown(artifact.content) + (unknown ? `\n\n${unknown}` : '');
      if (artifact.content === content) continue;
      artifact.content = content;
      artifact.hash = digest({ type: 'finish', title: artifact.title, content, evidenceRefs: artifact.evidenceRefs,
        ...(artifact.artifactType ? { artifactType: artifact.artifactType } : {}), ...(artifact.structured ? { structured: artifact.structured } : {}),
        ...(artifact.limitations ? { limitations: artifact.limitations } : {}) });
    }
  }
}

/** Remove the runtime-generated partial suffix (never model-written text). */
export function stripRuntimeUnknown(content: string): string {
  return content.replace(RUNTIME_UNKNOWN_SUFFIX, '');
}

/** Explicit gaps shared by the retained output and the run.partial diagnostic. */
export function partialUnknownSection(run: AgentRun): string {
  const missing = (run.plans.at(-1)?.nodes ?? []).filter(node => {
    const step = run.steps.find(step => step.taskId === node.id);
    return step?.status !== 'succeeded';
  // Folded to one line like every other item: the suffix is recognised by its one-line items, so a title with a
  // line break would keep it from being stripped, and the next write would append a second one.
  }).map(node => node.title.replace(/\s+/g, ' ').trim());
  const problems = run.steps.filter(step => step.status !== 'succeeded').flatMap(step => [...(step.finishRepair?.problems ?? []), ...(step.outputRecovery?.problems ?? [])]
    .map(problem => `${step.taskId}: ${problem.message}`));
  const sourceUnknowns = run.artifacts.flatMap(artifact => artifact.structured?.unknowns.map(item => item.text) ?? []);
  // What an earlier step left open may have been closed by a later one, so it is told as that step's, not the result's.
  const nodes = run.plans.at(-1)?.nodes ?? [], needed = new Set(nodes.flatMap(node => node.dependsOn));
  const last = nodes.length > 1 && !missing.length ? run.artifacts.filter(artifact => !needed.has(artifact.taskId)) : [];
  const own = new Set(last.flatMap(artifact => artifact.limitations ?? []));
  const stepOf = (text: string) => !last.length || own.has(text) ? undefined : nodes.find(node => run.artifacts.some(artifact => artifact.taskId === node.id && artifact.limitations?.includes(text)));
  const gaps = [...new Set([...[...(run.limitations ?? []), ...run.artifacts.flatMap(artifact => artifact.limitations ?? [])].map(text => { const step = stepOf(text); return step ? `${step.title}：${text}` : text; }), ...sourceUnknowns, ...problems])];
  const review = run.review?.verdict === 'accepted' || !['succeeded', 'unknown'].includes(run.status) ? [] : [run.review
    ? `Independent review remains unresolved: ${run.review.summary}; ${run.review.issues.join('; ')}`
    : 'Independent review was not completed.'];
  return ['Unknown:', `- Remaining work: ${missing.length ? missing.join('; ') : 'unverified or omitted items listed below.'}`,
    ...[...new Set([...gaps, ...review])].map(gap => `- ${gap.replace(/\s+/g, ' ').trim()}`)].join('\n');
}
