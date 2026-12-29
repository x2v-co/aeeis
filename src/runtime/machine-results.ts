import { FILE_TOOLS } from '../tool-failures.js';

/** Issue 397: results from the Bot's own computer (files, commands), and how they are used again or shortened. */

/** Tools whose answer depends on what the computer holds right now, so an earlier answer never stands in for a new call. */
const LIVE_TOOLS: ReadonlySet<string> = new Set([...FILE_TOOLS, 'shell', 'python', 'process']);
const LOOPBACK = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/?#]|$)/i;

/**
 * Whether asking for the same call again must run it again. Files and test results change between two identical calls, and
 * handing back the first answer showed a Bot the old file, or an old "tests passed", after its change.
 * A browser call that only looks at a page, or works on the Run's own dev server, is live too. One that clicks or types on
 * an outside site is not repeated: it may have sent a form.
 */
export function runsAgain(toolId: string, input: unknown): boolean {
  if (LIVE_TOOLS.has(toolId)) return true;
  if (toolId !== 'browser' || !input || typeof input !== 'object') return false;
  const { url, session, steps } = input as { url?: unknown; session?: unknown; steps?: unknown };
  if (session === undefined && typeof url === 'string' && LOOPBACK.test(url)) return true;
  return session !== 'new' && (!Array.isArray(steps) || steps.every(step => (step as { action?: unknown } | null)?.action === 'wait'));
}

const NOTE = 'Shortened to fit this prompt. Read on from output.next with read, or search the file or output.fullOutput with a narrower command.';
const CUT = '\n[... part left out here ...]\n';
/** Values that must stay exact: the Bot passes them on in its next call. */
const EXACT = new Set(['path', 'sha256', 'beforeHash', 'afterHash', 'fullOutput', 'processId', 'errorCode']);
const MIN_CAP = 40;

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const wholeCharacters = (text: string) => /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;

/** The start and, mostly, the end: a command says how it went in its last lines. */
function headAndTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const head = Math.floor(cap / 4), tail = text.slice(text.length - (cap - head));
  return wholeCharacters(text.slice(0, head)) + CUT + (/^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail);
}

function shorten(value: unknown, cap: number): unknown {
  if (typeof value === 'string') return headAndTail(value, cap);
  if (Array.isArray(value)) return value.map(item => shorten(item, cap));
  const object = record(value);
  if (!object) return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) {
    if (EXACT.has(key)) { output[key] = item; continue; }
    const most = Math.max(1, Math.floor(cap / 60));
    if (Array.isArray(item) && item.length > most) {
      output[key] = shorten(item.slice(0, most), cap);
      const before = object[`${key}LeftOut`];
      output[`${key}LeftOut`] = item.length - most + (typeof before === 'number' ? before : 0);
    } else if (!(`${key}` in output)) output[key] = shorten(item, cap);
  }
  return output;
}

/** A page of a file cut at the end of a line, or inside a line too long to show, with where the next read starts. */
function shortenRead(output: Record<string, unknown>, cap: number): Record<string, unknown> | undefined {
  const content = output.content as string;
  if (content.length <= cap) return output;
  const startLine = typeof output.startLine === 'number' ? output.startLine : 1;
  const startColumn = typeof output.startColumn === 'number' ? output.startColumn : 1;
  const shown = wholeCharacters(content.slice(0, cap)), end = shown.lastIndexOf('\n');
  if (end > 0) {
    const lines = shown.slice(0, end);
    return { ...output, content: lines, truncated: true, next: { startLine: startLine + lines.split('\n').length, startColumn: 1 } };
  }
  // The first line alone is too long. Columns count characters as Python does, not UTF-16 units.
  const visible = Array.from(shown.slice(`${startLine}: `.length)).length;
  return visible > 0 ? { ...output, content: shown, truncated: true, next: { startLine, startColumn: startColumn + visible } } : undefined;
}

/** The largest shortened form of one output that fits. */
function shortenTo(tool: string, output: Record<string, unknown>, limit: number, size: (value: unknown) => number): Record<string, unknown> | undefined {
  if (size(output) <= limit) return output;
  for (let cap = limit; cap >= MIN_CAP; cap = Math.floor(cap * 0.85)) {
    const short = tool === 'read' && typeof output.content === 'string' ? shortenRead(output, cap) : shorten(output, cap) as Record<string, unknown>;
    if (!short) return undefined;
    if (size(short) <= limit) return short;
  }
  return undefined;
}

/**
 * One observation of the Bot's computer, cut to at most `limit` characters as `size` counts them. It keeps its shape, exit
 * code, paths and file hash, so the Bot can still edit the file safely and read on. Undefined for any other result.
 */
export function shortenedMachineResult(tool: unknown, result: unknown, limit: number, size: (value: unknown) => number): Record<string, unknown> | undefined {
  const outer = record(result), output = record(outer?.output);
  if (typeof tool !== 'string' || !LIVE_TOOLS.has(tool) || !outer || !output) return undefined;
  if (size(outer) <= limit) return outer;
  const projected = (short: unknown) => ({ ...outer, output: short, shortened: NOTE });
  const short = shortenTo(tool, output, limit, value => size(projected(value)));
  return short && projected(short);
}

/** The same for a later task, which gets only what an earlier call returned: its output, or the error with the last lines
 * a failed command printed. */
export function shortenedMachineBody(tool: string, body: unknown, limit: number, size: (value: unknown) => number): Record<string, unknown> | undefined {
  const object = LIVE_TOOLS.has(tool) ? record(body) : undefined;
  return object && shortenTo(tool, object, limit, size);
}

/** Reading or searching the same thing three times in a row with the same answer gets nowhere. Commands are not judged
 * so: waiting for a server or a build looks just like that. */
export function repeatsWithoutChange(observations: readonly { tool: string; argument: string; result?: unknown }[]): boolean {
  const last = observations.slice(-3);
  if (last.length < 3 || !['read', 'glob', 'grep', 'diff'].includes(last[0]!.tool)) return false;
  const answer = (item: typeof last[number]) => JSON.stringify([item.tool, item.argument, record(item.result)?.output]);
  return record(last[0]!.result)?.output !== undefined && last.every(item => answer(item) === answer(last[0]!));
}
