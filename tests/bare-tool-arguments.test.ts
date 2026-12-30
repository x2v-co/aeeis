import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { bareToolArguments } from '../src/runtime/bare-arguments.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';

const schema = (properties: string[], required = properties) => ({ type: 'object', properties: Object.fromEntries(properties.map(name => [name, { type: 'string' }])), required, additionalProperties: false });
const tool = (id: string, inputSchema: unknown) => ({ id, version: '3', capabilities: ['execute'], inputSchema, outputSchema: { type: 'object' } });
const shell = tool('shell', schema(['command', 'keys'], ['command'])), write = tool('write', schema(['path', 'content']));
const process = tool('process', { oneOf: [schema(['action', 'command']), schema(['action', 'processId'])] });
const page = tool('create-page', schema(['title', 'content']));
const all = [shell, write, process, page];

describe('bareToolArguments', () => {
  it.each([
    ['a command', { command: 'ls' }, ['shell']],
    ['a file, whose content is not the answer', { path: 'a.py', content: 'print(1)' }, ['write']],
    ['a file with JSON content', { path: 'package.json', content: { name: 'x' } }, ['write']],
    ['one form of a tool with several', { action: 'logs', processId: 'proc_1' }, ['process']],
    ['JSON text in a code block', '```json\n{"command":"ls"}\n```', ['shell']],
    ['arguments wrapped in input', { input: { command: 'ls' } }, ['shell']],
    ['arguments wrapped in input as text', { input: '{"command":"ls"}' }, ['shell']],
  ])('recognises %s', (_name, reply, ids) => expect(bareToolArguments(reply, all)?.tools.map(item => item.id)).toEqual(ids));

  it.each([
    ['a finish', { type: 'finish', title: 't', content: 'c', evidenceRefs: [] }],
    ['an answer without a type, although a tool takes the same fields', { title: 't', content: 'c' }],
    ['a call', { type: 'capability', toolId: 'shell', toolVersion: '3', input: { command: 'ls' }, purpose: 'p' }],
    ['a call without a type', { tool: 'shell', input: { command: 'ls' } }],
    ['a JSON result with fields of its own', { command: 'ls', explanation: 'lists files' }],
    ['arguments with a needed field missing', { path: 'a.py' }],
    ['plain text', 'The command is ls.'],
    ['an empty object', {}],
  ])('leaves %s alone', (_name, reply) => expect(bareToolArguments(reply, all)).toBeUndefined());

  it('needs an approved tool that names its fields', () => {
    expect(bareToolArguments({ command: 'ls' }, [])).toBeUndefined();
    expect(bareToolArguments({ command: 'ls' }, [tool('any', {})])).toBeUndefined();
  });
});

async function run(replies: (call: number, request: ModelRequest) => unknown, options: Record<string, unknown> = {}) {
  const repository = new InMemoryRunRepository(), ran: unknown[] = [], requests: ModelRequest[] = [];
  const tools: ToolGateway = {
    listTools: async () => [shell],
    invoke: async request => { ran.push(request.input); return { status: 'completed', output: { stdout: 'ok' }, receipt: { schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'local', operation: request.toolId,
      requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['execute'], startedAt: new Date().toISOString(), status: 'completed' } } as never; },
  };
  const engine = new AgentEngine(repository, { tools, model: { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async (request: ModelRequest) => {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Work', nodes: [{ id: 'work', title: 'Work', instruction: 'Work', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Fine', issues: [] } };
    requests.push(request);
    return { value: replies(requests.length, request) };
  } } });
  const created = await engine.create({ goal: 'Run a command and report', allowedTools: ['shell'], actionPolicy: { allow: ['shell'] }, maxModelCalls: 40, ...options } as never);
  await engine.advance(created.id);
  const plan = (await repository.get(created.id)).plans[0]!;
  await engine.command(created.id, 'approve', { planHash: plan.hash, planVersion: plan.version });
  for (let i = 0; i < 60 && !['succeeded', 'failed', 'unknown'].includes((await repository.get(created.id)).status); i++) await engine.advance(created.id);
  return { ended: await repository.get(created.id), ran, requests };
}
const finish = { type: 'finish', title: 'Report', content: 'The command printed ok.', evidenceRefs: [] };

describe('a reply that is only tool arguments', () => {
  it('goes back to the Bot, which makes the call and finishes', async () => {
    const { ended, ran, requests } = await run(call => call === 1 ? { command: 'ls' }
      : call === 2 ? { type: 'capability', toolId: 'shell', toolVersion: '3', input: { command: 'ls' }, purpose: 'List' } : finish);
    expect(ended.status, ended.error).toBe('succeeded');
    expect(ran).toEqual([{ command: 'ls' }]);
    expect(JSON.stringify((requests[1]!.input as { observations: unknown[] }).observations)).toContain('Nothing was run');
    expect(ended.artifacts).toHaveLength(1);
    expect(ended.artifacts[0]!.content).toContain('The command printed ok.');
  });

  it('never becomes the result, however often it is sent', async () => {
    const { ended, ran } = await run(() => ({ command: 'ls' }));
    expect(ran).toEqual([]);
    expect(ended.artifacts.some(artifact => artifact.title === 'Task result')).toBe(false);
    expect(ended.status).toBe('failed');
    expect(ended.calls.length).toBeLessThan(20);
  });

  it('is corrected to a finish when tools are no longer allowed', async () => {
    const { ended, ran } = await run((_call, request) => (request.input as { outputRecovery?: unknown }).outputRecovery ? finish : { command: 'ls' });
    expect(ended.status, ended.error).toBe('succeeded');
    expect(ran).toEqual([]);
    expect(ended.artifacts[0]!.content).toContain('The command printed ok.');
  });
});
