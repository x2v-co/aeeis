import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { AgentEngine, normalizeFinishOutput } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';

const input = { path: 'video/make.py', content: 'print(1)' };
const call = { toolId: 'write', toolVersion: '3', input, purpose: 'Write the script' };

describe('a call that names its tool in toolId', () => {
  it.each([
    ['labelled "tool"', { type: 'tool', ...call }, { type: 'capability', ...call }],
    ['without a label', call, { type: 'capability', ...call }],
    ['with "capability" as the tool', { type: 'tool', tool: 'capability', ...call }, { type: 'capability', ...call }],
    ['with "capability" as the tool, also for a built-in id', { type: 'tool', tool: 'capability', ...call, toolId: 'pdf.fill' }, { type: 'capability', ...call, toolId: 'pdf.fill' }],
    ['with argument instead of input', { type: 'tool', toolId: 'write', toolVersion: '3', argument: input, purpose: 'p' }, { type: 'capability', toolId: 'write', toolVersion: '3', input, purpose: 'p' }],
    ['with no purpose and a number as version', { type: 'tool', toolId: 'write', toolVersion: 3, input }, { type: 'capability', toolId: 'write', toolVersion: '3', input, purpose: 'Execute the approved write capability' }],
  ])('is a capability call %s', (_name, reply, expected) => expect(normalizeFinishOutput(reply)).toEqual(expected));

  it.each([
    ['a built-in source tool', { type: 'tool', toolId: 'sources.read', argument: 'source_1' }],
    ['a built-in lookup', { type: 'tool', toolId: 'context.read', argument: 'x' }],
    ['a call that names two tools', { type: 'tool', tool: 'sources.read', toolId: 'write', argument: 'source_1' }],
    ['a finish that mentions a toolId', { type: 'finish', title: 't', content: 'c', evidenceRefs: [], toolId: 'write' }],
    ['a question', { type: 'question', question: 'Which?', toolId: 'write' }],
    ['a result that only has a toolId field', { toolId: 'write', content: 'Used the write tool.' }],
  ])('leaves %s alone', (_name, reply) => expect((normalizeFinishOutput(reply) as { type?: string }).type).toBe((reply as { type?: string }).type));
});

async function run(first: Record<string, unknown>, times: number) {
  const repository = new InMemoryRunRepository(), ran: unknown[] = [];
  const tools: ToolGateway = {
    listTools: async () => [{ id: 'write', version: '3', capabilities: ['write'], inputSchema: {}, outputSchema: {} }],
    invoke: async request => { ran.push([request.toolId, request.toolVersion, request.input]); return { status: 'completed', output: { ok: true }, receipt: { schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'local', operation: request.toolId,
      requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['write'], startedAt: new Date().toISOString(), status: 'completed' } } as never; },
  };
  let calls = 0;
  const engine = new AgentEngine(repository, { tools, model: { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async (request: ModelRequest) => {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Write', nodes: [{ id: 'write_it', title: 'Write', instruction: 'Write the files', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Fine', issues: [] } };
    return { value: ++calls <= times ? { ...first, ...('input' in first ? { input: { ...input, content: `print(${calls})` } } : {}) } : { type: 'finish', title: 'Written', content: 'The files are written.', evidenceRefs: [] } };
  } } });
  const created = await engine.create({ goal: 'Write the files', allowedTools: ['write'], actionPolicy: { allow: ['write'] }, maxModelCalls: 20 } as never);
  await engine.advance(created.id);
  const plan = (await repository.get(created.id)).plans[0]!;
  await engine.command(created.id, 'approve', { planHash: plan.hash, planVersion: plan.version });
  for (let i = 0; i < 40 && !['succeeded', 'failed', 'unknown', 'needs_approval'].includes((await repository.get(created.id)).status); i++) await engine.advance(created.id);
  return { ended: await repository.get(created.id), ran };
}

describe('a Run whose Bot labels its calls "tool"', () => {
  it('runs every call, as often as it happens, and finishes', async () => {
    const { ended, ran } = await run({ type: 'tool', ...call }, 3);
    expect(ended.status, ended.error).toBe('succeeded');
    expect(ran).toEqual([1, 2, 3].map(n => ['write', '3', { path: 'video/make.py', content: `print(${n})` }]));
    expect(ended.events.some(item => item.type === 'model.schema_retry')).toBe(false);
  });

  it('still runs nothing that was not approved', async () => {
    const { ended, ran } = await run({ type: 'tool', ...call, toolId: 'shell' }, 1);
    expect(ran).toEqual([]);
    expect(ended.events.find(item => item.type === 'tool.failed_recoverable')?.data).toMatchObject({ toolId: 'shell', errorCode: 'tool_not_approved' });
    expect(ended.status, ended.error).toBe('succeeded');
  });
});
