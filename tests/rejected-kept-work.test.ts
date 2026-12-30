import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { ModelOutcomeUnknown, ModelResponseIncomplete, ModelTimeout, type ModelRequest } from '../src/runtime/model.js';
import { terminalizeRun } from '../src/runtime/terminalize-run.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const pin = { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' };
const plan = { summary: 'Video', nodes: [{ id: 'video', title: 'Make the video', instruction: 'Make it', dependsOn: [] }] };
const finish = (content: string) => ({ value: { type: 'finish', title: 'Video', content, evidenceRefs: [] } });
const rejected = { value: { verdict: 'needs_revision', summary: 'No video', issues: ['video.mp4 is missing'] } };
const accepted = { value: { verdict: 'accepted', summary: 'Fine', issues: [] } };
type Reply = { value: unknown } | Error;

async function start(executor: (call: number) => Reply, reviewer: (call: number) => Reply, options: Record<string, unknown> = {}, planned = plan) {
  const repository = new InMemoryRunRepository(), seen = { executor: 0, reviewer: 0 };
  const answer = (reply: Reply) => { if (reply instanceof Error) throw reply; return reply; };
  const engine = new AgentEngine(repository, { model: { pin, complete: async (request: ModelRequest) => {
    if (request.system.includes('Plan a real deliverable')) return { value: planned };
    if (request.system.includes('Independently review')) return answer(reviewer(++seen.reviewer));
    return answer(executor(++seen.executor));
  } } as never });
  const run = await engine.create({ goal: 'Make a video', ...options } as never);
  await engine.advance(run.id);
  const first = (await repository.get(run.id)).plans[0]!;
  await engine.command(run.id, 'approve', { planHash: first.hash, planVersion: first.version });
  const drive = async () => {
    for (let i = 0; i < 15; i++) {
      if (['succeeded', 'failed', 'cancelled', 'unknown', 'needs_input'].includes((await repository.get(run.id)).status)) break;
      await engine.advance(run.id).catch(() => undefined);
    }
    return repository.get(run.id);
  };
  return { repository, engine, seen, drive, id: run.id };
}
const cutOff = () => new ModelResponseIncomplete('length');
const timedOut = () => new ModelTimeout('Model response timed out after 420000ms (overall timeout).');

describe('work a review sent back, when its revision never arrives', () => {
  for (const [name, stop] of [['is cut off', cutOff], ['times out', timedOut]] as const) {
    it(`fails when the revision ${name}, and keeps the text and the reasons`, async () => {
      const run = await start(call => call === 1 ? finish('{"command": "measure fonts"}') : stop(), () => rejected);
      const ended = await run.drive();
      expect(ended.status).toBe('failed');
      expect(ended.error).toContain('The revision a review asked for was not finished');
      expect(ended.error).not.toContain('review was not completed');
      expect(ended.review?.issues).toEqual(['video.mp4 is missing']);
      expect(ended.artifacts[0]!.content).toContain('measure fonts');
      // The same text is not reviewed, and paid for, a second time.
      expect(run.seen.reviewer).toBe(1);
    });
  }

  it('fails when the allowed model calls run out during the revision', async () => {
    const run = await start(() => finish('{"command": "measure fonts"}'), () => rejected, { maxModelCalls: 3 });
    const ended = await run.drive();
    expect(ended.review?.verdict).toBe('needs_revision');
    expect(ended.status).toBe('failed');
  });

  it('fails when the Run is closed from outside during the revision', async () => {
    const run = await start(() => finish('{"command": "measure fonts"}'), () => rejected);
    for (let i = 0; i < 10 && !(await run.repository.get(run.id)).events.some(item => item.type === 'review.revision_requested'); i++) await run.engine.advance(run.id);
    const ended = await terminalizeRun(run.repository, run.id, 'Time limit reached');
    expect(ended.status).toBe('failed');
    expect(ended.error).toContain('Time limit reached');
  });

  it('fails when the outcome of the revision is unknown, and a late answer does not start it again', async () => {
    const run = await start(call => call === 1 ? finish('{"command": "measure fonts"}') : new ModelOutcomeUnknown('Connection was interrupted'), () => rejected);
    const ended = await run.drive();
    expect(ended.status).toBe('failed');
    const unknown = ended.calls.at(-1)!;
    expect(unknown.state).toBe('unknown');
    await run.engine.reconcileModelCall(run.id, { callId: unknown.id, inputHash: unknown.inputHash, idempotencyKey: unknown.idempotencyKey,
      outcome: 'completed', output: finish('Late').value, usage: { inputTokens: 12, outputTokens: 3 }, reason: 'Provider audit' });
    const settled = await run.repository.get(run.id);
    expect(settled.status).toBe('failed');
    expect(settled.calls.at(-1)).toMatchObject({ state: 'discarded' });
    expect(run.seen.executor).toBe(2);
  });

  it('can be retried, and then succeeds without a leftover partial mark', async () => {
    let fixed = false;
    const run = await start(call => call === 1 ? finish('{"command": "measure fonts"}') : fixed ? finish('The video is ready.') : cutOff(), call => call === 1 ? rejected : accepted);
    expect((await run.drive()).status).toBe('failed');
    fixed = true;
    await run.engine.command(run.id, 'retry', {});
    const ended = await run.drive();
    expect(ended.status, ended.error).toBe('succeeded');
    expect(ended.partial ?? false).toBe(false);
    expect(ended.artifacts[0]!.content).toBe('The video is ready.');
  });
});

describe('a revision that did arrive before the stop', () => {
  // Two last steps: the first is revised, the second is cut off.
  const two = { summary: 'Two', nodes: [plan.nodes[0]!, { id: 'page', title: 'Make the page', instruction: 'Make it', dependsOn: [] }] };
  const executor = (call: number) => call <= 3 ? finish(`Version ${call}`) : cutOff();

  it('is reviewed again, and fails when that review turns it down too', async () => {
    const run = await start(executor, () => rejected, {}, two);
    const ended = await run.drive();
    expect(run.seen.reviewer).toBe(2);
    expect(ended.status).toBe('failed');
  });

  it('stays a partial result when that review accepts it', async () => {
    const run = await start(executor, call => call === 1 ? rejected : accepted, {}, two);
    const ended = await run.drive();
    expect(run.seen.reviewer).toBe(2);
    expect(ended.status, ended.error).toBe('succeeded');
    expect(ended.partial).toBe(true);
  });
});
