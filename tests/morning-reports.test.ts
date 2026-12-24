import { beforeAll, describe, expect, it } from 'vitest';
import type { ToolGateway, ToolInvocation, ToolResult } from '../src/integrations.js';
import { heldReport } from '../src/rejected-report.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { terminalizeRun } from '../src/runtime/terminalize-run.js';

// The two reports of 2026-12-24. run_17f3706c: one page read lost its connection, the Run stopped after step 1 of 3 and
// still arrived as a finished report. run_1a092652: earlier steps' limitations were copied on top of a report that had
// closed them, and its review rejected that line three times.
beforeAll(() => { process.env.AEEIS_TOOL_RETRY_DELAY_MS = '0'; });
const nodes = [
  { id: 'search', title: '检索资讯', instruction: 'Search', dependsOn: [] },
  { id: 'write', title: '撰写出稿包', instruction: 'Write', dependsOn: ['search'] },
];
class Model implements ModelAdapter {
  readonly pin = { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' };
  readonly inputs: Array<{ system: string; task: string; observations: Array<{ tool: string; result: any }> }> = [];
  constructor(private readonly toolId: string, private readonly toolIn = 'search') {}
  async complete(request: ModelRequest) {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '出稿', nodes } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
    const input = request.input as { task: { id: string }; observations: Array<{ tool: string; result: any }>; dependencies: Array<{ id: string }> };
    this.inputs.push({ system: request.system, task: input.task.id, observations: input.observations });
    if (input.task.id === this.toolIn && !input.observations.some(item => item.tool === this.toolId)) return { value: { type: 'capability', toolId: this.toolId, toolVersion: '1', input: { input: 'https://example.com/' }, purpose: 'Read' } };
    if (input.task.id === 'search') return { value: { type: 'finish', title: '检索结果', content: '找到一条资讯。', evidenceRefs: [], limitations: ['未覆盖竞品板块'] } };
    return { value: { type: 'finish', title: '出稿包', content: '# 出稿包\n\n六个板块都写了。', evidenceRefs: input.dependencies.map(item => item.id) } };
  }
}
class Gateway implements ToolGateway {
  invokes: ToolInvocation[] = []; reconciles = 0;
  constructor(private readonly toolId: string, private lost: number, private readonly throws = false, private readonly httpStatus?: number) {}
  async listTools() { return [{ id: this.toolId, version: '1', capabilities: ['read', 'network'], inputSchema: {}, outputSchema: {} }]; }
  async invoke(request: ToolInvocation): Promise<ToolResult> {
    this.invokes.push(request);
    const at = new Date().toISOString(), lost = this.lost-- > 0;
    if (lost && this.throws) throw new Error('socket hang up');
    const receipt = { schemaVersion: 'receipt/1' as const, receiptId: `receipt_00000000-0000-0000-0000-00000000000${this.invokes.length}`, provider: 'toolkit_new', operation: request.toolId, requestHash: 'a'.repeat(64),
      inputRefs: [request.taskId], capabilitiesUsed: ['read', 'network'], startedAt: at, completedAt: at };
    return lost ? { status: 'unknown', output: { error: this.httpStatus ? `Toolkit execution returned HTTP ${this.httpStatus}` : 'fetch failed (ECONNRESET)', ...(this.httpStatus ? { httpStatus: this.httpStatus } : {}) }, receipt: { ...receipt, outputRefs: [], status: 'unknown', errorCode: 'transport_or_protocol' } }
      : { status: 'completed', output: { text: 'page' }, outputRefs: ['page-1'], receipt: { ...receipt, outputRefs: ['page-1'], status: 'completed' } };
  }
  async reconcile(): Promise<ToolResult> { this.reconciles++; throw new Error('no record'); }
}
async function start(toolId: string, lost: number, options: { throws?: boolean; toolIn?: string; httpStatus?: number } = {}) {
  const repository = new InMemoryRunRepository(), tools = new Gateway(toolId, lost, options.throws, options.httpStatus), model = new Model(toolId, options.toolIn);
  const engine = new AgentEngine(repository, { model, tools });
  const run = await engine.create({ goal: '每日出稿', origin: 'routine', allowedTools: [`${toolId}@1`], actionPolicy: { allow: [toolId] } });
  await engine.advance(run.id);
  const plan = (await repository.get(run.id)).plans[0]!;
  await engine.command(run.id, 'approve', { planHash: plan.hash, planVersion: plan.version });
  for (let i = 0; i < 25; i++) if (['succeeded', 'failed', 'unknown', 'needs_approval'].includes(await engine.advance(run.id))) break;
  return { repository, tools, model, run: await repository.get(run.id) };
}
const types = (run: { events: Array<{ type: string }> }, type: string) => run.events.filter(item => item.type === type).length;

describe('a page read whose answer is lost', () => {
  it.each([['reported by the gateway', false], ['thrown by the gateway', true]])('is asked again and the Run goes on (%s)', async (_name, throws) => {
    const { run, tools } = await start('web-fetch', 1, { throws });
    expect(run.status).toBe('succeeded');
    expect(tools.invokes).toHaveLength(2);
    expect(new Set(tools.invokes.map(item => item.idempotencyKey)).size).toBe(1);
    expect(tools.reconciles).toBe(0);
    expect(run.events.filter(item => item.type === 'tool.retry_scheduled').map(item => item.data.reason)).toEqual([throws ? 'socket hang up' : 'fetch failed (ECONNRESET)']);
    expect(run.toolReceipts.map(item => item.status)).toEqual(['completed']);
  });
  it('is given up after three tries, and the step goes on without it', async () => {
    const { run, tools, model } = await start('web-fetch', 99);
    expect(tools.invokes).toHaveLength(3);
    expect(run.status).toBe('succeeded');
    expect(run.pendingTool).toBeUndefined();
    expect(run.steps.every(step => step.status === 'succeeded')).toBe(true);
    expect(types(run, 'tool.failed_recoverable')).toBe(1);
    const seen = model.inputs.flatMap(item => item.observations).find(item => item.tool === 'web-fetch')!;
    expect(JSON.stringify(seen.result)).toContain('did not answer after 3 tries: fetch failed (ECONNRESET)');
    // Nobody knows whether the service did the work, so its receipt does not claim to.
    expect(run.toolReceipts.map(item => item.status)).toEqual(['unknown']);
  });
  it.each([[403, 1], [404, 1], [429, 3], [502, 3]])('answered with HTTP %i is sent %i time(s), and the step goes on', async (httpStatus, sent) => {
    const { run, tools, model } = await start('web-fetch', 99, { httpStatus });
    expect(tools.invokes).toHaveLength(sent);
    expect(run.status).toBe('succeeded');
    expect(JSON.stringify(model.inputs.flatMap(item => item.observations))).toContain(`HTTP ${httpStatus}`);
  });
  it('still stops for a tool that may have changed something', async () => {
    const { run, tools } = await start('fixture.write', 1);
    expect(run.status).toBe('unknown');
    expect(tools.invokes).toHaveLength(1);
    expect(types(run, 'tool.retry_scheduled')).toBe(0);
  });
});

it("keeps an earlier step's limitations off the top of the final report, but on record as that step's", async () => {
  const { run, model } = await start('web-fetch', 0);
  const [search, report] = ['search', 'write'].map(id => run.artifacts.find(artifact => artifact.taskId === id)!);
  expect(search!.limitations).toEqual(['未覆盖竞品板块']);
  expect(report).toMatchObject({ partial: true });
  expect(report!.limitations).toBeUndefined();
  expect(report!.content.startsWith('# 出稿包')).toBe(true);
  expect(report!.content).toContain('- 检索资讯：未覆盖竞品板块');
  expect(report!.content.match(/未覆盖竞品板块/g)).toHaveLength(1);
  expect(run.partial).toBe(true);
  expect(run.limitations).toContain('未覆盖竞品板块');
  // The writer still sees them, and is told whose they are.
  expect(model.inputs.at(-1)!.system).toContain('describe that earlier step alone');
  expect(model.inputs[0]!.system).not.toContain('describe that earlier step alone');
});

describe('a Run closed before its last step', () => {
  it('fails for a routine, keeping the text for its owner with what was left', async () => {
    const f = await start('fixture.write', 1, { toolIn: 'write' });
    expect(f.run.status).toBe('unknown');
    const closed = await terminalizeRun(f.repository, f.run.id, 'Model or activity outcome is unknown');
    expect(closed.status).toBe('failed');
    expect(closed.error).toContain('Execution stopped');
    const held = heldReport(closed)!;
    expect(held).toMatchObject({ kind: 'unfinished', reasons: ['撰写出稿包'] });
    expect(held.artifact.content).toContain('找到一条资讯。');
  });
  it('stays a partial result when a person asked for it', async () => {
    const f = await start('fixture.write', 1, { toolIn: 'write' });
    await f.repository.mutate(f.run.id, run => { run.origin = 'user'; });
    expect((await terminalizeRun(f.repository, f.run.id, 'Model or activity outcome is unknown')).status).toBe('succeeded');
  });
});
