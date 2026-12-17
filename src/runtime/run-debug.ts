import { readFileSync } from 'node:fs';
import type { AgentRun } from './contracts.js';
import { projectRunGraphs } from './graphs.js';
import { explainRun } from './explanation.js';

export const MAX_DEBUG_FIELD_BYTES = 8192;
export const MAX_DEBUG_ARRAY_ITEMS = 500;
export const MAX_DEBUG_NODES = 200_000;
// `auth-email`, `auth-username` and `auth-phone` name a sign-in form's field: what follows is who, not a secret. Any other `auth-…` stays one.
const sensitiveKey = /(?:secret|password|passwd|authorization|api[ _-]?key|access[ _-]?key|private[ _-]?key|credential|environment|(?:^env|env$|[_-]env[_-])|token|cookie|signature|^sig$|^(?:x-)?auth(?![_-](?:e-?mail|user[_-]?name|phone)$)(?:[_-][\w-]*)?$|session[_-]?(?:key|secret|id))/i;
// Usage counters carry no credentials and remain useful for debugging budgets.
const safeCounter = /^(?:inputTokens|outputTokens|tokens|unreportedTokenCalls|maxTokens|maxOutputTokens)$/;
const isSensitive = (key: string): boolean => sensitiveKey.test(key) && !safeCounter.test(key);
/** A tool receipt's `authorization` is AEEIS's own admission record (tool, version, task, decision), not a credential.
 * Treating it as one masked `web-search`, the version `1` and every lone `1` in the answer (12月[REDACTED]日). */
/** The admission decisions AEEIS writes on tool events and receipts. */
const ADMISSION_DECISIONS = new Set(['authorized', 'isolated', 'pending']);
const isAdmissionRecord = (key: string, value: unknown): boolean => key === 'authorization' && (
  // Tool events record just the decision word (`authorization: 'authorized'`); a real Authorization header never is one.
  (typeof value === 'string' && ADMISSION_DECISIONS.has(value))
  || (Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).toolId === 'string' && typeof (value as Record<string, unknown>).decision === 'string'));
const sensitiveField = (key: string, value: unknown): boolean => isSensitive(key) && !isAdmissionRecord(key, value);
/** One or two characters cannot be a credential; scrubbing them everywhere would mask every lone digit in a Run. */
const MIN_SCRUBBED_SECRET = 3;
// A key written in prose is a credential unless the sensitive word runs on into an ordinary English
// word: `accessToken:`, `API_KEY=`, `secretkeyvalue=` and `passwordconfirm=` are, but `Tokenomics:`,
// `Tokenizer:` or `Secretary:` in a source title are not. Unknown continuations stay redacted, and so does
// anything after the ordinary word (`tokenizerKey=`, `Tokenomics key:`). `-ed` is not an exemption:
// `tokenized=` usually holds a payment or vault token.
const sensitiveKeyEverywhere = new RegExp(sensitiveKey.source, 'gi');
const proseEnding = /^(?:omics?|ar(?:y|ies|ial|iat)|ive(?:s|ly)?|ions?|ly|less(?:ly|ness)?|ings?|al(?:ly)?|isms?|i[sz](?:e[sr]?|ers|ing|ations?))$/i;
// Everyday words that start with `env`; any other `env…` key stays a variable.
const envWord = /^(?:oys?|elop(?:e[sd]?|ing)|ision(?:s|ed|ing)?|isag(?:e[sd]?|ing)|y|ie[sd]|ious(?:ly)?|iabl[ey]|irons)$/;
const endsWord = (key: string, end: number): boolean => {
  const rest = key.slice(end);
  // `env` is also the start of everyday words (`Envoy:`, `envelope=`). Anything else stays the variable:
  // `env=`, `ENVFILE=`, `envKey=`, `envs=`, `envkey=`, `envpwd=`.
  if (/^env$/i.test(key.slice(end - 3, end)) && envWord.test(rest)) return false;
  // camelCase: a capital after a lower-case letter starts a new word (all capitals do not).
  if (/^[A-Z]/.test(rest) && /[a-z]/.test(key[end - 1] ?? '')) return true;
  const run = (/^[a-z]/.test(rest) ? /^[a-z]+/ : /^[A-Za-z]+/).exec(rest)?.[0];
  return run === undefined || run.length !== rest.length || !proseEnding.test(run);
};
const isSensitiveAssignment = (key: string): boolean => isSensitive(key)
  && [...key.matchAll(sensitiveKeyEverywhere)].some(match => endsWord(key, match.index + match[0].length));
// Public views must not expose provider completions or schema-repair payloads,
// even when nested in observations, validation diagnostics or JSON strings.
const rawProviderKey = /^(?:raw(?:output|response|text|completion|content)|modelrawoutput|modelrequest|provider(?:raw|response|text|output)|reasoning(?:content|text)?|thinking|plannerrepair|finishrepair|reconciledmodelcall)$/i;
const isRawProviderKey = (key: string): boolean => rawProviderKey.test(key.replace(/[ _-]/g, ''));
// Also recognize assignments inside prose and incomplete JSON. Quoted values
// honor escapes so a credential copied into another field can be scrubbed. A colon directly before `has-text(` and the like
// is a CSS selector (`#auth-go:has-text("Create account")`), not an assignment.
const credentialAssignment = /(?<![\w.-])((["']?[\w.-]{1,160}(?:[ _-](?:key|id|secret))?["']?)\s*(?:=|:(?!(?:has-text|has|is|not|nth-child|nth-match|nth-of-type)\())\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;{}\[\]"'\n]+)/gi;
const assignmentKey = (key: string): string => key.replace(/^["']|["']$/g, '');
/** `authorization: authorized` written in text (a prompt or observation quoting a tool event) is the same admission
 * decision, not a credential. The raw value may still carry its quotes. */
const admissionAssignment = (key: string, raw: string): boolean => {
  const value = raw.replace(/^["']|["']$/g, '');
  return assignmentKey(key).toLowerCase() === 'authorization' && ADMISSION_DECISIONS.has(value);
};
function quotedEnd(text: string, start: number): number | undefined {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === text[start]) return i + 1;
  }
  return undefined;
}
/** Scrub assignments that cannot be parsed as complete JSON. Unclosed values
 * consume the remaining fragment so provider text cannot survive truncation. */
function redactRawProviderAssignments(text: string): string {
  const opener = /(?<![\w.-])("(?:\\.|[^"\\])*"|'[^']*'|[\w.-]{1,160})\s*[:=]\s*/g;
  let out = '', last = 0, match: RegExpExecArray | null;
  while ((match = opener.exec(text))) {
    let key = assignmentKey(match[1]!);
    if (match[1]!.startsWith('"')) {
      try { key = JSON.parse(match[1]!) as string; } catch { /* malformed key */ }
    }
    if (!isRawProviderKey(key)) continue;
    const start = opener.lastIndex;
    let end = start;
    if (text[start] === '"' || text[start] === "'") end = quotedEnd(text, start) ?? text.length;
    else if (text[start] === '{' || text[start] === '[') {
      const stack: string[] = [];
      end = text.length;
      for (let i = start; i < text.length; i++) {
        const char = text[i]!;
        if (char === '"' || char === "'") i = (quotedEnd(text, i) ?? text.length) - 1;
        else if (char === '{' || char === '[') stack.push(char);
        else if (char === '}' || char === ']') {
          if (stack.pop() !== (char === '}' ? '{' : '[')) break;
          if (!stack.length) { end = i + 1; break; }
        }
      }
    } else {
      while (end < text.length && !/[&,;{}\[\]\r\n]/.test(text[end]!)) end++;
    }
    out += text.slice(last, match.index) + '[REDACTED]';
    last = end; opener.lastIndex = end;
  }
  return out + text.slice(last);
}
/** Visit complete JSON objects/arrays and string literals inside prose or code fences before field capping. */
function redactJsonFragments(text: string, redact: (value: unknown) => unknown, depth = 0): string {
  if (depth > 40) return '[truncated]';
  let out = '', last = 0;
  for (let start = 0; start < text.length; start++) {
    if (text[start] === '"') {
      const end = quotedEnd(text, start);
      if (end === undefined) break;
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end));
        out += text.slice(last, start) + JSON.stringify(redact(parsed));
        last = end;
      } catch { /* malformed string literal */ }
      start = end - 1;
      continue;
    }
    if (text[start] !== '{' && text[start] !== '[') continue;
    const stack: string[] = [];
    let quoted = false, escaped = false;
    for (let end = start; end < text.length; end++) {
      const char = text[end]!;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') stack.push(char);
      else if (char === '}' || char === ']') {
        if (stack.pop() !== (char === '}' ? '{' : '[')) {
          out += text.slice(last, start + 1) + redactJsonFragments(text.slice(start + 1, end), redact, depth + 1) + char;
          last = end + 1; start = end;
          break;
        }
        if (stack.length) continue;
        try {
          const parsed: unknown = JSON.parse(text.slice(start, end + 1));
          out += text.slice(last, start) + JSON.stringify(redact(parsed));
          last = end + 1;
        } catch {
          // Prose brackets may wrap a valid JSON fragment without themselves
          // being JSON. Inspect their interior rather than skipping the payload.
          out += text.slice(last, start + 1) + redactJsonFragments(text.slice(start + 1, end), redact, depth + 1) + char;
          last = end + 1;
        }
        start = end;
        break;
      }
      if (end === text.length - 1) {
        return out + text.slice(last, start + 1) + redactJsonFragments(text.slice(start + 1), redact, depth + 1);
      }
    }
  }
  return out + text.slice(last);
}
/** Redact `env: { ... }` objects with brace matching so nested objects cannot leak past the first `}`. */
function redactEnvBlocks(text: string): string {
  const opener = /(["']?(?:env|environment)[\w.-]*["']?\s*[:=]\s*)\{/gi;
  let out = '', last = 0, match: RegExpExecArray | null;
  while ((match = opener.exec(text))) {
    let depth = 0, end = text.length;
    for (let i = match.index + match[1]!.length; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    out += text.slice(last, match.index) + match[1] + '[REDACTED]'; last = end; opener.lastIndex = end;
  }
  return out + text.slice(last);
}
/** Keep the newest items; event/call history is most useful at the tail. */
function capArray<T>(items: T[]): Array<T | string> {
  return items.length <= MAX_DEBUG_ARRAY_ITEMS ? items : [`[${items.length - MAX_DEBUG_ARRAY_ITEMS} earlier items truncated]`, ...items.slice(-MAX_DEBUG_ARRAY_ITEMS)];
}
export function capDebugField(value: string): string {
  if (Buffer.byteLength(value, 'utf8') <= MAX_DEBUG_FIELD_BYTES) return value;
  const marker = '…[truncated]';
  return Buffer.from(value, 'utf8').subarray(0, MAX_DEBUG_FIELD_BYTES - Buffer.byteLength(marker)).toString('utf8').replace(/\uFFFD$/, '') + marker;
}
/** Remove credential fields and scrub recognizable credentials even inside free text.
 * Values found under credential/environment keys are also scrubbed wherever copied.
 * Callers with their own byte budget can defer field capping. */
export function redactRunData<T>(value: T, options: { capFields?: boolean; credentialSource?: unknown; omitRawProviderText?: boolean } = {}): T {
  const capField = (text: string): string => options.capFields === false ? text : capDebugField(text);
  const secrets = new Set<string>();
  let collected = 0, visited = 0;
  const collect = (item: unknown, sensitive = false, depth = 0): void => {
    if (depth > 40 || ++collected > MAX_DEBUG_NODES * 4) return;
    if (typeof item === 'string') {
      if (sensitive && item.length) secrets.add(item);
      for (const match of item.matchAll(credentialAssignment)) {
        if (!isSensitiveAssignment(assignmentKey(match[2]!)) || admissionAssignment(match[2]!, match[3]!)) continue;
        const raw = match[3]!;
        if (raw.startsWith('"')) {
          try { const decoded = JSON.parse(raw) as string; if (decoded.length) secrets.add(decoded); } catch { /* incomplete string */ }
          if (raw.length > 2) secrets.add(raw.slice(1, -1));
        } else {
          const decoded = raw.startsWith("'") ? raw.slice(1, -1) : raw;
          if (decoded.length) secrets.add(decoded);
        }
      }
      if (/^\s*[\[{]/.test(item)) { try { collect(JSON.parse(item), sensitive, depth + 1); } catch { /* free text */ } }
      for (const match of item.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)) {
        try { collect(JSON.parse(match[1]!), sensitive, depth + 1); } catch { /* incomplete model output */ }
      }
    }
    else if (Array.isArray(item)) capArray(item).forEach(child => collect(child, sensitive, depth + 1));
    else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item)) collect(child, sensitive || sensitiveField(key, child), depth + 1);
  };
  collect(options.credentialSource);
  collect(value);
  const scrub = (text: string): string => {
    let result = redactEnvBlocks(text);
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length < MIN_SCRUBBED_SECRET) continue;
      if (secret.length >= 4) result = result.replaceAll(secret, '[REDACTED]');
      else {
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        result = result.replace(new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'gi'), '$1[REDACTED]');
      }
    }
    result = result
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
      .replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+/=-]+/gi, '[REDACTED]')
      .replace(/\b(?:sk-(?:proj-|ant-)?[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{10,}|github_pat_[a-z0-9_]{10,}|AKIA[A-Z0-9]{16}|xox[baprs]-[a-z0-9-]+)\b/gi, '[REDACTED]')
      .replace(/\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi, '[REDACTED]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
      .replace(/\b((?:set-)?cookie|proxy-authorization|x-auth[\w-]*)\s*:\s*[^\r\n]*/gi, '$1: [REDACTED]')
      .replace(/(\/(?:api\/)?share\/)[A-Za-z0-9_-]{43}/g, '$1[REDACTED]')
      .replace(/([?&](?:sig|signature|x-amz-[\w-]+|key|apikey|api_key|code|auth|token|access_token|refresh_token|id_token)=)[^&#\s"'<>]+/gi, '$1[REDACTED]')
      .replace(/\btk_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(credentialAssignment, (match, prefix: string, key: string, value: string) => isSensitiveAssignment(assignmentKey(key)) && !admissionAssignment(key, value) ? `${prefix}[REDACTED]` : match);
    return capField(redactEnvBlocks(result));
  };
  const visit = (item: unknown, depth = 0): unknown => {
    if (depth > 40 || ++visited > MAX_DEBUG_NODES) return '[truncated]';
    if (typeof item === 'string') {
      // JSON embedded in model raw output/materials still receives key-based redaction.
      if (/^\s*[\[{]/.test(item) || (options.omitRawProviderText && /^\s*"/.test(item))) {
        try { const parsed: unknown = JSON.parse(item); collect(parsed); return capField(JSON.stringify(visit(parsed, depth + 1))); } catch { /* free text */ }
      }
      return scrub(options.omitRawProviderText ? redactRawProviderAssignments(redactJsonFragments(item, parsed => { collect(parsed); return visit(parsed, depth + 1); })) : item);
    }
    if (Array.isArray(item)) return capArray(item).map(child => visit(child, depth + 1));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).filter(([key, child]) => !sensitiveField(key, child) && !(options.omitRawProviderText && isRawProviderKey(key))).map(([key, child]) => [scrub(key), visit(child, depth + 1)]));
    return item;
  };
  return visit(value) as T;
}
export function modelRawOutput(value: unknown, credentialSource?: unknown): string {
  const redacted = redactRunData({ value, sourceValue: credentialSource }).value;
  return capDebugField(typeof redacted === 'string' ? redacted : JSON.stringify(redacted) ?? String(redacted));
}
const appVersion = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;
function compactionCallIds(run: Pick<AgentRun, 'calls'>): Set<string> {
  return new Set(run.calls.filter(call => call.phase === 'compaction').map(call => call.id));
}
function omitCompactionEventPayload<T extends { data?: Record<string, unknown> }>(event: T, ids: Set<string>): T {
  const callId = event.data?.callId;
  if (typeof callId !== 'string' || !ids.has(callId) || !event.data) return event;
  if (!('rawOutput' in event.data) && !('modelRequest' in event.data)) return event;
  const data = { ...event.data };
  delete data.rawOutput;
  delete data.modelRequest;
  return { ...event, data };
}
/** Drop compaction transcripts from event payloads. Planner and reviewer failures stay intact. */
export function redactRunEvents<T extends { data?: Record<string, unknown> }>(run: Pick<AgentRun, 'calls'>, events: readonly T[]): T[] {
  const ids = compactionCallIds(run);
  if (!ids.size) return events as T[];
  let changed = false;
  const next = events.map(event => {
    const redacted = omitCompactionEventPayload(event, ids);
    if (redacted !== event) changed = true;
    return redacted;
  });
  return changed ? next : events as T[];
}
export function withoutWorkingMemoryPayloads(run: AgentRun): AgentRun {
  if (carriesOthersMemory(run)) run = withoutPersonalMemory(run);
  const events = redactRunEvents(run, run.events);
  if (!run.workingMemory) return events === run.events ? run : { ...run, events };
  const { workingMemory: _memory, reconciledModelCall: _reconciled, ...rest } = run;
  return { ...rest, events,
    calls: run.calls.map(call => {
      if (call.phase !== 'compaction') return call;
      const { modelRequest: _request, rawOutput: _output, validationErrors: _errors, ...metadata } = call;
      return metadata;
    }),
    steps: run.steps.map(step => ({ ...step, observations: step.observations.map(observation => observation.tool.startsWith('context.')
      ? { ...observation, result: { omitted: true, reason: 'Use the owner-scoped working-memory inspection API' } } : observation) })),
  };
}
/**
 * The Run without the memories it carried: how many it used and left out, never which ones or what they say (memory
 * design §5). The summary source is taken out, `memory.recall` results become a count (stage 5c), and model inputs go,
 * since every executor and planner input holds the summary. For someone other than the Run's owner, and for the person
 * who borrowed an open Bot, whose Run carried that Bot owner's memories (§12.5).
 */
export function withoutPersonalMemory(run: AgentRun): AgentRun {
  const memory = run.context.personalMemory;
  const recalled = run.steps.some(step => step.observations.some(observation => observation.tool === 'memory.recall'));
  if (!memory && !recalled && !run.context.sources.some(source => source.kind === 'personal-memory')) return run;
  const { personalMemory: _lists, ...context } = run.context;
  return {
    ...run,
    context: {
      ...context,
      sources: context.sources.filter(source => source.kind !== 'personal-memory'),
      ...(memory ? { personalMemory: { budgetTokens: memory.budgetTokens, usedTokens: memory.usedTokens, selected: [], omitted: [], selectedCount: memory.selected.length, omittedCount: memory.omitted.length, ...(memory.unavailable ? { unavailable: true } : {}) } } : {}),
    },
    steps: recalled ? run.steps.map(step => ({ ...step, observations: step.observations.map(observation => observation.tool === 'memory.recall' ? { ...observation, argument: '', result: recallCount(observation.result) } : observation) })) : run.steps,
    calls: run.calls.map(call => { if (!call.modelRequest) return call; const { modelRequest: _request, ...rest } = call; return rest; }),
  };
}
function recallCount(result: unknown): { omitted: true; found: number } {
  const found = result && typeof result === 'object' && Array.isArray((result as { results?: unknown }).results) ? (result as { results: unknown[] }).results.length : 0;
  return { omitted: true, found };
}
/** A Run that carried someone else's memories (a borrowed open Bot's, §12.5): its own owner sees counts only too. */
export function carriesOthersMemory(run: AgentRun): boolean {
  return Boolean(run.context.personalMemory?.openOwner);
}
export function sharedRunView(run: AgentRun) {
  run = withoutPersonalMemory(run);
  return redactRunData({ ...withoutWorkingMemoryPayloads(run), canEdit: false, graphs: projectRunGraphs(run), explanation: explainRun(run) }, { omitRawProviderText: true, credentialSource: run });
}
export function debugRunView(run: AgentRun) {
  return redactRunData({ ...withoutWorkingMemoryPayloads(run), graphs: projectRunGraphs(run), explanation: explainRun(run) }, { credentialSource: run });
}
export function debugBundle(run: AgentRun, options: { omitRawProviderText?: boolean } = {}) {
  const credentialSource = run;
  run = withoutWorkingMemoryPayloads(run);
  // Events, plans and steps (taskAttempts) are emitted once at the top level. Embedding them
  // again under `run` made every lifecycle event appear twice in the bundle.
  const { events: _events, plans: _plans, steps: _steps, ...runSummary } = run;
  return redactRunData({ schemaVersion: 'aeeis-debug-bundle/2', id: run.id, run: runSummary, plans: run.plans,
    taskAttempts: run.steps.map(step => ({ ...step, calls: run.calls.filter(call => call.taskId === step.taskId) })),
    modelRawOutput: run.calls.filter(call => call.rawOutput !== undefined).map(call => ({ callId: call.id, phase: call.phase, taskId: call.taskId, rawOutput: call.rawOutput })),
    validationErrors: run.calls.filter(call => call.validationErrors).map(call => ({ callId: call.id, taskId: call.taskId, errors: call.validationErrors })),
    events: run.events, graphs: projectRunGraphs(run), explanation: explainRun(run), appVersion, gitCommit: process.env.AEEIS_GIT_COMMIT || 'unknown' }, { ...options, credentialSource });
}
