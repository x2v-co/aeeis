import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { AgentRun } from '../src/runtime/contracts.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import { MODEL_REQUEST_CHARS } from '../src/runtime/prompt-context.js';

// Production, 2026-12-08 to 12-11: Runs that had finished every step were marked failed because the review request was too
// long, and Runs correcting a reviewed step were ended for one lookup.
const pin = { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' };
const hash = 'a'.repeat(64);
type Receipt = AgentRun['toolReceipts'][number];
const receipt = (index: number): Receipt => ({ schemaVersion: 'receipt/1', receiptId: `receipt_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, provider: 'fixture', operation: 'web-fetch',
  requestHash: hash, responseHash: hash, inputRefs: ['work'], outputRefs: [`output_${index}`], capabilitiesUsed: ['execute'], startedAt: '2026-12-11T00:00:00.000Z', completedAt: '2026-12-11T00:00:01.000Z', status: 'completed',
  authorization: { toolId: 'web-fetch', toolVersion: '1', taskId: 'work', capabilityGrant: 'g'.repeat(300), idempotencyKey: 'k'.repeat(90), manifestDigest: hash, decision: 'authorized', reason: 'admitted', settledAt: '2026-12-11T00:00:01.000Z' } });

async function setup(options: { execute?: (input: any, request: ModelRequest) => unknown; workingMemory?: boolean } = {}) {
  const repository = new InMemoryRunRepository();
  const requests: ModelRequest[] = [], reviews: ModelRequest[] = [];
  const engine = new AgentEngine(repository, { model: { pin, complete: async (request: ModelRequest) => {
    requests.push(request);
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'One step', nodes: [{ id: 'work', title: 'Work', instruction: 'Write it', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) { reviews.push(request); return { value: { verdict: 'accepted', summary: 'Checked.', issues: [] } }; }
    return { value: options.execute?.(request.input, request) ?? { type: 'finish', title: 'Report', content: 'The finished report.', evidenceRefs: [] } };
  } } });
  const created = await engine.create({ goal: 'Write the morning report', ...(options.workingMemory ? { workingMemory: { enabled: true } } : {}) });
  await engine.advance(created.id);
  const plan = (await repository.get(created.id)).plans[0]!;
  await engine.command(created.id, 'approve', { planHash: plan.hash, planVersion: plan.version });
  const until = async (done: (run: AgentRun) => boolean) => {
    for (let index = 0; index < 20; index++) { const run = await repository.get(created.id); if (done(run)) return run; await engine.advance(created.id); }
    throw new Error('Run did not get there');
  };
  return { repository, engine, id: created.id, requests, reviews, until,
    reviewing: () => until(run => run.status === 'reviewing'), ended: () => until(run => ['succeeded', 'failed'].includes(run.status)) };
}

describe('a finished Run whose review request is too long', () => {
  it('sends the review without receipt hashes and grants, and is accepted as usual', async () => {
    const fixture = await setup();
    await fixture.reviewing();
    await fixture.repository.mutate(fixture.id, run => { run.capabilityCatalogVersion ??= 'fixture'; run.toolReceipts = Array.from({ length: 130 }, (_, index) => receipt(index)); });
    expect(JSON.stringify((await fixture.repository.get(fixture.id)).toolReceipts).length).toBeGreaterThan(MODEL_REQUEST_CHARS);
    const run = await fixture.ended();
    expect(run.status, run.error).toBe('succeeded');
    expect(run.partial).toBeFalsy();
    const input = fixture.reviews[0]!.input as any;
    expect(input.externalEvidence.toolReceipts).toHaveLength(130);
    expect(input.externalEvidence.toolReceipts[7]).toMatchObject({ receiptId: receipt(7).receiptId, status: 'completed', outputRefs: ['output_7'], authorization: { taskId: 'work', decision: 'authorized' } });
    expect(JSON.stringify(input.externalEvidence.toolReceipts)).not.toContain(hash);
    expect(input.evidenceNote).toBeUndefined();
    expect(input.artifacts[0].content).toBe('The finished report.');
    expect(run.toolReceipts[7]!.requestHash).toBe(hash); // The Run itself keeps the whole receipt.
  });

  it('then shortens observations, tells the reviewer so, and never cuts the artifact', async () => {
    const fixture = await setup();
    await fixture.reviewing();
    const content = 'x'.repeat(95_000);
    await fixture.repository.mutate(fixture.id, run => {
      run.capabilityCatalogVersion ??= 'fixture';
      run.artifacts[0]!.content = content;
      run.steps[0]!.observations = Array.from({ length: 60 }, (_, index) => ({ tool: 'web-fetch', argument: `page ${index}`, result: { output: `${index} `.repeat(230) } }));
    });
    const run = await fixture.ended();
    expect(run.status, run.error).toBe('succeeded');
    expect(run.partial).toBeFalsy();
    const input = fixture.reviews[0]!.input as any;
    expect(input.evidenceNote).toContain('shortened');
    expect(input.artifacts[0].content).toBe(content);
    expect(JSON.stringify(fixture.reviews[0]!).length).toBeLessThanOrEqual(MODEL_REQUEST_CHARS);
  });

  it('keeps the work, marked as not reviewed, when nothing shortens it enough', async () => {
    const fixture = await setup();
    await fixture.reviewing();
    await fixture.repository.mutate(fixture.id, run => { run.artifacts[0]!.content = 'y'.repeat(MODEL_REQUEST_CHARS + 1); });
    const run = await fixture.ended();
    expect(run.status).toBe('succeeded');
    expect(run.error).toBeUndefined();
    expect(run.partial).toBe(true);
    expect(run.review).toBeUndefined();
    expect(fixture.reviews).toHaveLength(0);
    expect(run.artifacts[0]!.partial).toBe(true);
    expect(run.artifacts[0]!.limitations!.join(' ')).toContain('Independent review was not completed');
    const types = run.events.map(item => item.type);
    expect(types.filter(type => type === 'review.skipped')).toHaveLength(1);
    expect(types).toContain('run.partial');
    expect(types).not.toContain('run.failed');
  });

  it('still fails a bound domain task, which needs an accepted review', async () => {
    const fixture = await setup();
    await fixture.reviewing();
    await fixture.repository.mutate(fixture.id, run => {
      run.artifacts[0]!.content = 'y'.repeat(MODEL_REQUEST_CHARS + 1);
      run.taskExecution = { domainPlanId: 'plan', taskId: 'work', requestHash: hash } as NonNullable<AgentRun['taskExecution']>;
    });
    const run = await fixture.ended();
    expect(run.status).toBe('failed');
    expect(run.error).toContain('Context exceeds');
    expect(run.artifacts).toHaveLength(1);
  });
});

describe('a lookup while correcting a reviewed step', () => {
  const correcting = (run: AgentRun) => {
    const candidate = { type: 'finish', title: 'Report', content: 'The first version.', evidenceRefs: [] };
    run.steps[0]!.outputRecovery = { reason: 'Name the date', candidate, problems: [{ path: 'review', code: 'review_revision', message: 'Name the date' }], toolsAllowed: true, callOffset: run.calls.length };
  };
  it.each(['context.search', 'context.read', 'memory.recall', 'credentials.list'])('refuses %s, says why, and lets the model finish', async tool => {
    const inputs: any[] = [];
    const fixture = await setup({ workingMemory: true, execute: input => { inputs.push(input);
      return inputs.length === 1 ? { type: 'tool', tool, argument: '*' } : { type: 'finish', title: 'Report', content: 'The corrected report.', evidenceRefs: [] }; } });
    await fixture.repository.mutate(fixture.id, correcting);
    const run = await fixture.ended();
    expect(run.status, run.error).toBe('succeeded');
    expect(run.artifacts[0]!.content).toContain('The corrected report.');
    expect(run.workingMemory!.reads).toEqual([]);
    expect(inputs[1].observations.at(-1).result.error).toMatchObject({ recoverable: true, errorCode: 'lookup_not_in_correction', message: expect.stringContaining(tool) });
    expect(run.events.filter(item => item.type === 'tool.failed_recoverable')).toHaveLength(1);
  });

  it('keeps the earlier version when the model only ever asks for lookups', async () => {
    const fixture = await setup({ workingMemory: true, execute: () => ({ type: 'tool', tool: 'context.search', argument: '*' }) });
    await fixture.repository.mutate(fixture.id, correcting);
    const run = await fixture.ended();
    expect(run.status, run.error).toBe('succeeded');
    expect(run.artifacts[0]!.content).toContain('The first version.');
    expect(run.partial).toBe(true);
    expect(run.calls.filter(call => call.phase === 'executor')).toHaveLength(3);
  });
});
