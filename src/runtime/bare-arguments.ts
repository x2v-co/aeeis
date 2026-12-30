import type { AgentRun } from './contracts.js';
import { normalizeModelJson } from './contracts.js';

type ApprovedTool = NonNullable<AgentRun['approvedTools']>[number];
/** Fields that make a reply a decision of some kind, or name what it calls. */
const DECISION_FIELDS = ['type', 'tool', 'toolId', 'agentId', 'question', 'evidenceRefs', 'structured', 'artifactType', 'schemaVersion'];
/** Fields an answer may consist of. A reply with nothing else is read as the answer, whatever tools take the same names. */
const ANSWER_FIELDS: ReadonlySet<string> = new Set(['title', 'content', 'answer', 'result', 'text', 'message', 'output', 'summary', 'limitations']);

const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** Only names are compared: the reply uses the tool's fields and no others, and has every one the tool needs. */
function fits(keys: string[], schema: unknown): boolean {
  const { properties, required, oneOf, anyOf } = record(schema) ?? {};
  const branches = [oneOf, anyOf].find(Array.isArray);
  if (branches && !record(properties)) return branches.some(branch => fits(keys, branch));
  const known = record(properties);
  return Boolean(known) && keys.every(key => Object.hasOwn(known!, key)) && (!Array.isArray(required) || required.every(key => keys.includes(String(key))));
}

/**
 * A reply that is only the arguments of an approved tool, such as {"command": "…"}, with nothing saying which tool. It was
 * taken as the task's result (the news video Run of 2026-12-29 handed in a shell command). Returns the arguments and the
 * tools they fit, or undefined for every other reply.
 */
export function bareToolArguments(reply: unknown, tools: readonly ApprovedTool[] | undefined): { input: Record<string, unknown>; tools: ApprovedTool[] } | undefined {
  const whole = record(normalizeModelJson(reply, 'decision', 'type'));
  if (!whole || !tools?.length) return undefined;
  // DeepSeek also wraps the arguments once more: {"input": {…}} or {"input": "<JSON>"}.
  const inner = Object.keys(whole).join() === 'input' ? record(normalizeModelJson(whole.input)) : undefined;
  for (const input of inner ? [inner, whole] : [whole]) {
    const keys = Object.keys(input);
    if (!keys.length || DECISION_FIELDS.some(field => field in input) || keys.every(key => ANSWER_FIELDS.has(key))) continue;
    const fitting = tools.filter(tool => fits(keys, tool.inputSchema));
    if (fitting.length) return { input, tools: fitting };
  }
  return undefined;
}

export function bareArgumentsMessage(tools: readonly ApprovedTool[]): string {
  const first = tools[0]!, names = [...new Set(tools.map(tool => tool.id))].slice(0, 5).join(', ');
  return `Nothing was run: your reply was only the arguments of a tool (${names}) and did not say it is a call. To run it, return {"type":"capability","toolId":${JSON.stringify(first.id)},"toolVersion":${JSON.stringify(first.version)},"input":{the same arguments},"purpose":"why"}. If it was meant as this task's result, return a finish decision with it in content.`;
}
