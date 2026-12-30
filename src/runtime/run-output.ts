import { isRoutineBackground } from './earlier-reports.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentRun } from './contracts.js';
import { fillablePdfEvidenceRefs, pdfArtifactContent, pdfOutputMetadata, synthesizePdfArtifact } from './fillable-pdf.js';
import { populateRunLimitations } from './run-limitations.js';

export const REJECTED_WORK_ERROR = 'Independent review requires revision. Inspect issues before retrying or creating a revised run.';
/** A review sent this work back and nothing has replaced it since: what is kept is what was turned down, not a result.
 * A filled PDF is the exception: the file exists and its fields were checked by code, so it stays a partial result. */
export function keptWorkWasRejected(run: AgentRun): boolean {
  if (run.review?.verdict !== 'needs_revision') return false;
  if (run.artifacts.some(artifact => artifact.structured?.schemaVersion === 'fillable-pdf/1' || artifact.retainedPdfOutput)) return false;
  const sentBack = run.events.filter(event => event.type === 'review.revision_requested').at(-1);
  return Boolean(sentBack) && !run.artifacts.some(artifact => artifact.createdAt > sentBack!.at);
}
/** Preserve completed work without replaying an ambiguous, potentially billed call. */
export async function preserveRunOutput(run: AgentRun, limitation: string): Promise<boolean> {
  const output = run.pdfOutputs?.at(-1);
  if (output && !run.artifacts.some(artifact => artifact.structured?.schemaVersion === 'fillable-pdf/1' && artifact.structured.output.ref === output.ref)) {
    const receipt = run.toolReceipts.find(receipt => receipt.operation === 'pdf.fill' && receipt.status === 'completed'
      && receipt.authorization?.decision === 'authorized' && receipt.outputRefs.includes(output.ref));
    const observed = new Set(run.calls.filter(call => call.phase === 'executor').flatMap(call => {
      const input = call.modelRequest?.input as { availableEvidenceRefs?: string[] } | undefined;
      return input?.availableEvidenceRefs ?? [];
    }));
    observed.add(output.ref);
    const structured = receipt && await synthesizePdfArtifact(output, run.context.sources, observed);
    if (receipt) {
      const content = structured ? pdfArtifactContent(structured)
        : `Unverified PDF draft retained: ${output.filename} [${output.ref}]. Field values and their source support were not validated. Review this draft before use.`;
      const taskId = receipt.authorization!.taskId;
      run.artifacts = run.artifacts.filter(artifact => artifact.taskId !== taskId);
      run.artifacts.push({ id: `artifact_${randomUUID()}`, taskId, title: 'Filled PDF', content,
        ...(structured ? { artifactType: 'fillable-pdf/1' as const, structured, evidenceRefs: fillablePdfEvidenceRefs(structured) }
          : { retainedPdfOutput: { ...pdfOutputMetadata(output), sourceRef: output.sourceRef }, evidenceRefs: [receipt.receiptId, output.ref],
            limitations: ['PDF field evidence could not be validated; retained as an unverified draft.'] }),
        hash: createHash('sha256').update(JSON.stringify({ content, output: pdfOutputMetadata(output) })).digest('hex'), createdAt: new Date().toISOString() });
    }
  }
  // Sources and empty placeholders are not completed work.
  if (!run.artifacts.some(artifact => artifact.content.trim() && (artifact.evidenceRefs.length || run.context.sources.every(isRoutineBackground)))) return false;
  if (keptWorkWasRejected(run)) {
    // The text stays readable and the review says what is wrong, but the Run did not succeed. Not marked partial, so a
    // retry starts clean, like after any other rejected review.
    run.status = 'failed';
    run.error = `The revision a review asked for was not finished: ${limitation.replace(/\s*Independent review was not completed[^.;]*[.;]?/g, '').trim()} ${REJECTED_WORK_ERROR}`;
    delete run.resumeStatus;
    delete run.takeover;
    populateRunLimitations(run);
    return true;
  }
  run.status = 'succeeded';
  run.partial = true;
  for (const artifact of run.artifacts) {
    artifact.partial = true;
    artifact.limitations = [...new Set([...(artifact.limitations ?? []), limitation,
      ...(run.review?.verdict === 'needs_revision' ? [`Review requested revision: ${run.review.summary}; ${run.review.issues.join('; ')}`] : [])])];
  }
  delete run.error;
  delete run.resumeStatus;
  delete run.takeover;
  populateRunLimitations(run);
  return true;
}
