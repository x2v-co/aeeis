import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';

const PROCESS = `proc_${'a'.repeat(32)}`;
const strict = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
/** The shapes of the real tools, as a Run freezes them. */
const SCHEMAS: Record<string, unknown> = {
  shell: strict({ command: text, keys: { type: 'array' } }, ['command']),
  python: strict({ code: text }),
  read: strict({ path: text, startLine: { type: 'integer' } }, ['path']),
  write: strict({ path: text, content: text }),
  process: { oneOf: [strict({ action: { const: 'start' }, command: text }), strict({ action: { enum: ['list', 'ports'] } }), strict({ action: { enum: ['logs', 'stop'] }, processId: text })] },
  'web-fetch': strict({ input: text }),
  'ext.lookup': strict({ q: text }),
  'ext.note': strict({ q: text, purpose: text }),
  'ext.open': { type: 'object', properties: { q: text } },
  'ext.mixed': { oneOf: [strict({ q: text }), strict({ input: text })] },
};

async function run(reply: Record<string, unknown>, options: { times?: number; ask?: boolean } = {}) {
  const repository = new InMemoryRunRepository(), ran: unknown[] = [], ids = Object.keys(SCHEMAS);
  const tools: ToolGateway = {
    listTools: async () => ids.map(id => ({ id, version: '3', capabilities: ['execute'], inputSchema: SCHEMAS[id], outputSchema: {} })),
    invoke: async request => { ran.push(request.input); return { status: 'completed', output: { n: ran.length }, receipt: { schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'aeeis-local-tools', operation: request.toolId,
      requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['execute'], startedAt: new Date().toISOString(), status: 'completed' } } as never; },
  };
  let calls = 0;
  const engine = new AgentEngine(repository, { tools, model: { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async (request: ModelRequest) => {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Work', nodes: [{ id: 'work', title: 'Work', instruction: 'Do the work', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Fine', issues: [] } };
    return { value: ++calls <= (options.times ?? 1) ? reply : { type: 'finish', title: 'Done', content: 'The work is done.', evidenceRefs: [] } };
  } } });
  const created = await engine.create({ goal: 'Do the work', allowedTools: ids, actionPolicy: { allow: options.ask ? [] : ids }, maxModelCalls: 20 } as never);
  await engine.advance(created.id);
  const plan = (await repository.get(created.id)).plans[0]!;
  await engine.command(created.id, 'approve', { planHash: plan.hash, planVersion: plan.version });
  for (let i = 0; i < 60 && !['succeeded', 'failed', 'unknown', 'needs_approval'].includes((await repository.get(created.id)).status); i++) await engine.advance(created.id);
  const ended = await repository.get(created.id);
  return { ended, ran, noted: ended.events.some(item => item.type === 'tool.input_unwrapped') };
}
const call = (toolId: string, input: unknown) => ({ type: 'capability', toolId, toolVersion: '3', input, purpose: 'p' });
const LOGS = { action: 'logs', processId: PROCESS };

describe('arguments a Bot sent in the wrong wrapping', () => {
  // The first three are the calls of the news video Run of 2026-12-30.
  it.each([
    ['JSON text for a tool with several forms', { type: 'tool', tool: 'process', argument: JSON.stringify(LOGS) }, LOGS],
    ['a plain command for shell', { type: 'tool', tool: 'shell', argument: 'sleep 40; ls -l video.mp4' }, { command: 'sleep 40; ls -l video.mp4' }],
    ['a purpose among the arguments', call('shell', { command: 'ls', purpose: 'look' }), { command: 'ls' }],
    ['a purpose among the arguments of a tool with several forms', call('process', { ...LOGS, purpose: 'look' }), LOGS],
    ['JSON text with a purpose in it', { type: 'tool', tool: 'shell', argument: '{"command":"ls","purpose":"look"}' }, { command: 'ls' }],
    ['a purpose beside the wrapper', call('process', { input: JSON.stringify(LOGS), purpose: 'look' }), LOGS],
    ['plain code for python', { type: 'tool', tool: 'python', argument: 'print(1)' }, { code: 'print(1)' }],
    ['a plain path for read', { type: 'tool', tool: 'read', argument: 'video/shots.py' }, { path: 'video/shots.py' }],
    ['a plain command under toolId', { type: 'tool', toolId: 'shell', argument: 'ls' }, { command: 'ls' }],
    ['JSON text under toolId', { type: 'tool', toolId: 'process', argument: JSON.stringify(LOGS) }, LOGS],
    ['a plain address under toolId', { type: 'tool', toolId: 'web-fetch', argument: 'https://example.com/' }, { input: 'https://example.com/' }],
  ])('runs %s', async (_name, reply, expected) => {
    const { ended, ran, noted } = await run(reply);
    expect(ran).toEqual([expected]);
    expect(noted).toBe(true);
    expect(ended.status, ended.error).toBe('succeeded');
  });

  it.each([
    ['broken JSON for shell', call('shell', { input: '{"command":"rm -r build"' })],
    ['a list for shell', call('shell', { input: '["ls"]' })],
    ['blank text for shell', call('shell', { input: '  ' })],
    ['text beside another argument', call('shell', { input: 'ls', keys: [] })],
    ['plain text for a tool that needs two arguments', call('write', { input: 'a.txt' })],
    ['plain text for a tool with several forms', call('process', { input: 'list' })],
    ['plain text for an outside tool', call('ext.lookup', { input: 'execute' })],
    ['JSON text when one form has its own input', call('ext.mixed', { input: '{"q":"x"}' })],
    ['a tool that takes a purpose itself', call('ext.note', { q: 'x', purpose: 'look' })],
    ['a purpose for a tool that takes unknown fields', call('ext.open', { q: 'x', purpose: 'look' })],
    ['a purpose that is all there is', call('shell', { purpose: 'look' })],
    ['correct arguments', call('shell', { command: 'ls' })],
  ])('does not change %s', async (_name, reply) => {
    const { ran, noted } = await run(reply);
    expect(ran).toEqual([reply.input]);
    expect(noted).toBe(false);
  });

  it('asks the owner about the command that will run', async () => {
    const { ended, ran } = await run({ type: 'tool', tool: 'shell', argument: 'ls -l' }, { ask: true });
    expect(ended.status).toBe('needs_approval');
    expect(ended.pendingTool?.input).toEqual({ command: 'ls -l' });
    expect(ran).toEqual([]);
  });

  it('does not use up the failure allowance, as often as it happens', async () => {
    const { ended, ran } = await run({ type: 'tool', tool: 'process', argument: JSON.stringify(LOGS) }, { times: 6 });
    expect(ran).toEqual(Array(6).fill(LOGS));
    expect(ended.events.some(item => ['tool.failed_recoverable', 'execution.limited'].includes(item.type))).toBe(false);
    expect(ended.status, ended.error).toBe('succeeded');
  });
});
