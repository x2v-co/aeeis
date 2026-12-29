import { createHash } from 'node:crypto';
import type { Receipt } from '../integrations.js';
import type { Step } from './contracts.js';
import { shortenedMachineBody, shortenedMachineResult } from './machine-results.js';
import { isSourceReadTool, isStructuredSourceTool } from './source-tools.js';

/** The longest serialized request any model call may send. */
export const MODEL_REQUEST_CHARS = 120_000;
/** Includes system and serialized input, measured before sending or reserving billing. */
export const EXECUTOR_PROMPT_CHARS = 96_000;
// Room for several web searches as citable digests (about 3–5k each), well inside the executor budget.
export const OBSERVATION_PROMPT_CHARS = 32_000;
export const LATEST_OBSERVATION_RESULT_CHARS = 6000;
/** An older result of the Bot's computer: enough for the exit code, path, hash and last lines. */
const OLDER_MACHINE_RESULT_CHARS = 800;
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
// JSONB may reorder keys. References and previews must survive reconciliation.
const serialized = (value: unknown) => JSON.stringify(canonical(value)) ?? 'null';
const size = (value: unknown) => serialized(value).length;
function compact(value: unknown, reference: string, evidenceRefs: string[] = []) {
  const content = serialized(value);
  return { schemaVersion: 'context-reference/1', reference,
    contentHash: createHash('sha256').update(content).digest('hex'), totalChars: content.length, evidenceRefs,
    instructions: 'Payload omitted from this prompt; the full result is retained in the Run. A reference or hash alone does not support claims about omitted details.' };
}

const clip = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : undefined;
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * The citable core of a web search or page fetch: titles, links, dates and bounded text. Without it an older
 * result becomes a bare hash, and a later step cannot name a single link it found.
 */
export function webEvidenceDigest(value: unknown): Record<string, unknown> | undefined {
  const outer = record(value);
  // An observation already projected by boundedObservations carries its digest; keep it through the second pass.
  if (record(outer?.webResults)) return { webResults: outer!.webResults };
  if (record(outer?.webPage)) return { webPage: outer!.webPage };
  const result = record(outer?.output) ?? outer;
  if (!result) return undefined;
  if (Array.isArray(result.results) && result.results.some(item => typeof record(item)?.url === 'string')) {
    const results = result.results.flatMap(item => {
      const entry = record(item);
      if (typeof entry?.url !== 'string') return [];
      return [Object.fromEntries(Object.entries({ rank: entry.rank, title: clip(entry.title, 160), url: entry.url.slice(0, 500),
        snippet: clip(entry.snippet, 300), publishedAt: entry.publishedAt }).filter(([, field]) => field !== undefined))];
    }).slice(0, 8);
    return { webResults: { ...(typeof result.query === 'string' ? { query: result.query.slice(0, 300) } : {}), results, totalResults: result.results.length } };
  }
  const text = typeof result.text === 'string' ? result.text : typeof result.markdown === 'string' ? result.markdown : undefined;
  if (typeof result.url === 'string' && text !== undefined) {
    // The browser's list of form fields, already bounded there: without its selectors the model cannot fill the form in.
    const form = Array.isArray(result.form) ? result.form.filter(line => typeof line === 'string') : [];
    return { webPage: { url: result.url.slice(0, 500), ...(typeof result.finalUrl === 'string' ? { finalUrl: result.finalUrl.slice(0, 500) } : {}),
      ...(typeof result.title === 'string' ? { title: result.title.slice(0, 200) } : {}), excerpt: text.slice(0, 2000), excerptTruncated: text.length > 2000 || result.truncated === true, ...(form.length ? { form } : {}) } };
  }
  return undefined;
}

function observationMetadata(observation: Step['observations'][number]) {
  const result = observation.result as Record<string, unknown> | null;
  if (result && typeof result === 'object' && result.error && typeof result.error === 'object' && (result.error as Record<string, unknown>).recoverable === true) {
    return { error: result.error, receiptId: result.receiptId };
  }
  // Source and PDF readers keep their own page and hash metadata below, even when a file looks like a search result.
  const tool = typeof observation.tool === 'string' ? observation.tool : '';
  const web = tool.startsWith('sources.') || tool.startsWith('pdf.') ? undefined : webEvidenceDigest(result);
  if (web) return { ...web, ...(typeof result?.receiptId === 'string' ? { receiptId: result.receiptId } : {}) };
  if (observation.tool === 'sources.csvQuery' && result && typeof result === 'object') {
    return { id: result.id, sourceContentHash: result.sourceContentHash,
      matchedRowCount: result.matchedRowCount, totalResultRows: result.totalResultRows, truncated: result.truncated,
      ...(result.query && typeof result.query === 'object' && (result.query as { aggregates?: unknown[] }).aggregates?.length && size(result.rows) <= 1000
        ? { query: result.query, columns: result.columns, rows: result.rows } : {}) };
  }
  if ((observation.tool === 'pdf.formFields' || observation.tool === 'pdf.fill') && result && typeof result === 'object') {
    return { id: result.id, ...Object.fromEntries(['page', 'fieldCount', 'fields', 'form', 'output', 'filledFields', 'unfilledFields'].filter(key => result[key] !== undefined).map(key => [key, result[key]])) };
  }
  if (isStructuredSourceTool(observation.tool) && result && typeof result === 'object') {
    return { id: result.id, sourceContentHash: result.sourceContentHash,
      ...Object.fromEntries(['page', 'path', 'section', 'shape', 'rowCount', 'sampled', 'truncated', 'totalHeadings', 'totalEntries', 'supported'].filter(key => result[key] !== undefined).map(key => [key, result[key]])) };
  }
  // Continuations are structured protocol data, independent of the evidence preview.
  return observation.tool === 'sources.read' && result && typeof result === 'object' && result.page
    ? { page: result.page, ...(typeof result.sourceContentHash === 'string' ? { sourceContentHash: result.sourceContentHash } : {}) } : {};
}

export const EARLIER_RESULT_EXCERPT_CHARS = 1500;
// What identifies a result goes before its long fields, or a long page text would cut off its url and title.
const EXCERPT_HEAD_KEYS = ['url', 'finalUrl', 'title', 'status', 'httpStatus', 'errorCode', 'message', 'page', 'botCheck', 'signedIn', 'signInError', 'loggedIn', 'restoredSession'];
function excerptText(body: unknown): string {
  if (typeof body === 'string') return body;
  const object = record(body);
  if (!object) return serialized(body);
  const head = EXCERPT_HEAD_KEYS.filter(key => key in object);
  const rest = Object.keys(object).filter(key => !head.includes(key)).sort((a, b) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries([...head, ...rest].map(key => [key, canonical(object[key])]))) ?? 'null';
}
export const EARLIER_RESULTS_PROMPT_CHARS = 8000;

/**
 * A receipt alone is an ID, timing and hashes. A later task that sees only that reads it as "the tool returned
 * nothing" and reports the evidence missing. Attach a bounded excerpt of what another task's call returned
 * (only calls that were authorized and recorded as that task's observation), newest first within a budget. A file or
 * command result keeps its end, exit code and hash too: a test run says how it went in its last lines.
 */
export function receiptsWithEarlierResults<T extends { receiptId: string }>(receipts: T[], steps: Pick<Step, 'taskId' | 'observations'>[], taskId: string): Array<T & { fromTask?: string; resultExcerpt?: string; resultExcerptTruncated?: boolean }> {
  const results = new Map<string, { fromTask: string; tool: string; body: unknown; text: string }>();
  for (const step of steps) {
    if (step.taskId === taskId) continue; // This task's own results are already in its observations.
    for (const observation of step.observations) {
      const result = record(observation.result);
      if (typeof result?.receiptId !== 'string') continue;
      const body = 'output' in result ? result.output : result.error;
      if (body !== undefined) results.set(result.receiptId, { fromTask: step.taskId, tool: observation.tool, body, text: excerptText(body) });
    }
  }
  let remaining = EARLIER_RESULTS_PROMPT_CHARS;
  const output: Array<T & { fromTask?: string; resultExcerpt?: string; resultExcerptTruncated?: boolean }> = [...receipts];
  for (let index = receipts.length - 1; index >= 0 && remaining > 0; index--) {
    const found = results.get(receipts[index]!.receiptId);
    if (!found) continue;
    const room = Math.min(EARLIER_RESULT_EXCERPT_CHARS, remaining);
    const machine = found.text.length > room ? shortenedMachineBody(found.tool, found.body, room, value => excerptText(value).length) : undefined;
    const excerpt = machine ? excerptText(machine) : found.text.slice(0, room);
    remaining -= excerpt.length;
    output[index] = { ...receipts[index]!, fromTask: found.fromTask, resultExcerpt: excerpt, ...(excerpt.length < found.text.length ? { resultExcerptTruncated: true } : {}) };
  }
  return output;
}

/** What a reviewer reads in a receipt: which call it was, for which task, how it ended and what it produced. The hashes,
 * grant and idempotency key are for reconciliation and make up most of its length. */
export function reviewReceipts(receipts: Receipt[]): Array<Record<string, unknown>> {
  return receipts.map(({ receiptId, operation, status, errorCode, completedAt, inputRefs, outputRefs, authorization }) => ({
    receiptId, operation, status, ...(errorCode ? { errorCode } : {}), ...(completedAt ? { completedAt } : {}), inputRefs, outputRefs,
    ...(authorization ? { authorization: { taskId: authorization.taskId, decision: authorization.decision } } : {}) }));
}

/** Keep the newest bounded result and compact older large results without changing durable observations. */
export function boundedObservations(observations: Step['observations'], refs: (value: unknown) => string[], budget = OBSERVATION_PROMPT_CHARS): Step['observations'] {
  const omittedReference = (omitted: Step['observations']) => ({ tool: 'context.compacted', argument: 'observations',
    result: { ...compact(omitted, 'observations/omitted'), count: omitted.length } });
  // Reserve an aggregate reference so a long history cannot silently disappear.
  let remaining = budget - 2 - size(omittedReference(observations)) - 1;
  const output: Step['observations'] = [];
  for (let index = observations.length - 1; index >= 0; index--) {
    const observation = observations[index]!;
    let projected = observation;
    if (size(observation.result) > (index === observations.length - 1 ? LATEST_OBSERVATION_RESULT_CHARS : 1000) || size(observation) + 1 > remaining) {
      const metadata = observationMetadata(observation);
      // A web digest already carries the readable part; a raw JSON preview beside it would only crowd it out.
      const web = 'webResults' in metadata || 'webPage' in metadata;
      const projection = { ...compact(observation.result, `observations/${index}`, refs(observation.result)),
        ...metadata,
        ...(!web && index === observations.length - 1 && size(observation.result) > LATEST_OBSERVATION_RESULT_CHARS ? { preview: serialized(observation.result).slice(0, 4000), previewTruncated: true } : {}) };
      // The preview is itself JSON-escaped when the observation enters the prompt.
      while (projection.preview?.length && (size(projection) > LATEST_OBSERVATION_RESULT_CHARS || size({ ...observation, result: projection }) + 1 > remaining)) {
        projection.preview = projection.preview.slice(0, Math.floor(projection.preview.length / 2));
      }
      const latest = index === observations.length - 1, room = remaining - 1 - (size(observation) - size(observation.result));
      const machine = shortenedMachineResult(observation.tool, observation.result, Math.min(room, latest ? LATEST_OBSERVATION_RESULT_CHARS : OLDER_MACHINE_RESULT_CHARS), size);
      projected = { ...observation, result: machine ?? projection };
    }
    if (size(projected) + 1 > remaining) {
      const omitted = omittedReference(observations.slice(0, index + 1));
      if (size(omitted) + size(output) + 1 <= budget) output.unshift(omitted);
      break;
    }
    output.unshift(projected); remaining -= size(projected) + 1;
  }
  return output;
}

/** Preserve authorization/protocol fields. Reduce optional evidence payloads, then reject an oversized fixed core. */
export function boundedExecutorInput(system: string, input: Record<string, unknown>): Record<string, unknown> {
  const output = { ...input };
  // Excerpts of other tasks' results are the least needed part: drop them, oldest first, before any dependency or observation.
  const receipts = output.toolReceipts;
  if (system.length + size(output) > EXECUTOR_PROMPT_CHARS && Array.isArray(receipts)) {
    const projected = [...receipts]; output.toolReceipts = projected;
    for (const [index, value] of receipts.entries()) {
      if (system.length + size(output) <= EXECUTOR_PROMPT_CHARS) break;
      const receipt = record(value);
      if (!receipt || !('resultExcerpt' in receipt)) continue;
      const { fromTask: _fromTask, resultExcerpt: _excerpt, resultExcerptTruncated: _truncated, ...bare } = receipt;
      projected[index] = bare;
    }
  }
  for (const key of ['dependencies', 'observations', 'presentedSources', 'toolReceipts', 'answers']) {
    if (system.length + size(output) <= EXECUTOR_PROMPT_CHARS) break;
    const items = output[key];
    if (!Array.isArray(items)) continue;
    const projected = [...items]; output[key] = projected;
    const ordered = items.map((value, index) => ({ index, size: size(value) })).sort((a, b) => b.size - a.size);
    for (const { index } of ordered) {
      if (system.length + size(output) <= EXECUTOR_PROMPT_CHARS) break;
      const item = items[index] as Record<string, unknown>;
      const reference = typeof item.id === 'string' ? item.id : `${key}/${index}`;
      const machine = key === 'observations' ? shortenedMachineResult(item.tool, item.result, OLDER_MACHINE_RESULT_CHARS, size) : undefined;
      if (machine) { projected[index] = { ...item, result: machine }; continue; }
      const metadata = key === 'observations' ? observationMetadata(item as Step['observations'][number]) : {};
      if (key === 'observations' && (isSourceReadTool(item.tool) || 'error' in metadata || 'webResults' in metadata || 'webPage' in metadata)) {
        // Preserve the newest bounded page through the overall executor projection too.
        if (index === items.length - 1 && size(item.result) <= LATEST_OBSERVATION_RESULT_CHARS) continue;
        projected[index] = { ...item, result: { ...compact(item.result, reference),
          ...observationMetadata(item as Step['observations'][number]) } };
        continue;
      }
      projected[index] = { ...compact(item, reference), ...(typeof item.id === 'string' ? { id: item.id } : {}),
        ...(key === 'dependencies' ? { preview: serialized(item).slice(0, 2000), previewTruncated: true } : {}),
        ...(typeof item.taskId === 'string' ? { taskId: item.taskId } : {}), ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.receiptId === 'string' ? { receiptId: item.receiptId } : {}), ...(Array.isArray(item.outputRefs) ? { outputRefs: item.outputRefs } : {}),
        ...(Array.isArray(item.evidenceRefs) ? { evidenceRefs: item.evidenceRefs } : {}) };
    }
  }
  // Web digests are kept above because a later step must be able to cite them. They barely shrink, so when the
  // prompt is still over budget after every other reduction, drop them oldest first rather than fail the call.
  const observations = output.observations;
  if (system.length + size(output) > EXECUTOR_PROMPT_CHARS && Array.isArray(observations)) {
    const projected = [...observations]; output.observations = projected;
    for (const [index, value] of observations.entries()) {
      if (system.length + size(output) <= EXECUTOR_PROMPT_CHARS) break;
      const item = value as Step['observations'][number];
      const metadata = observationMetadata(item);
      if (!('webResults' in metadata) && !('webPage' in metadata)) continue;
      projected[index] = { ...item, result: { ...compact(item.result, `observations/${index}`),
        ...(typeof metadata.receiptId === 'string' ? { receiptId: metadata.receiptId } : {}) } };
    }
  }
  if (system.length + size(output) > EXECUTOR_PROMPT_CHARS) throw new Error('Executor context exceeds the 96000 character budget; reduce the goal, tool catalog or fixed context');
  return output;
}
