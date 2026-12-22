import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePlan } from '../src/runtime/contracts.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';
import { answeredPlanLinks, defaultPlanLinks, missesPlanLinks, planLinksGuidance } from '../src/runtime/plan-links.js';
import { FileRunRepository } from '../src/runtime/repository.js';

// The shape of the brief that stopped on 14 December: no task has a dependsOn field.
const task = (id: string, instruction = `Do ${id}`) => ({ id, title: id, instruction });
const plan = { summary: 'Daily brief', nodes: [task('price_scan'), task('news_scan'), task('price_check', 'Verify what price_scan found'), task('write_brief', 'Write the brief')] };
const links = (draft: { nodes: Array<{ id: string; dependsOn: string[] }> }) => Object.fromEntries(draft.nodes.map(node => [node.id, node.dependsOn]));

describe('plan links', () => {
  it('notices a last task without the field, and keeps an explicit empty list', () => {
    const misses = (value: { summary: string; nodes: object[] }) => missesPlanLinks(value, validatePlan(value));
    expect(misses(plan)).toBe(true);
    expect(misses({ ...plan, nodes: [...plan.nodes.slice(0, 3), { ...plan.nodes[3]!, dependsOn: [] }] })).toBe(false);
    expect(misses({ ...plan, nodes: [...plan.nodes.slice(0, 3), { ...plan.nodes[3]!, dependsOn: ['price_check'] }] })).toBe(false);
    expect(misses({ ...plan, nodes: [plan.nodes[0]!] })).toBe(false);
    // The last task in the list is not the final one when another task depends on it.
    expect(misses({ ...plan, nodes: [{ ...plan.nodes[3]!, dependsOn: ['price_scan'] }, plan.nodes[0]!] })).toBe(false);
  });

  it('links named earlier tasks, and the last task to all the others', () => {
    expect(links(defaultPlanLinks(validatePlan(plan)))).toEqual({ price_scan: [], news_scan: [], price_check: ['price_scan'], write_brief: ['price_scan', 'news_scan', 'price_check'] });
    // A later task's name, or part of a longer name, is not a link.
    const odd = { ...plan, nodes: [task('scan', 'Results go to write_brief'), task('price_scan'), task('check', 'Check price_scan'), task('write_brief')] };
    expect(links(defaultPlanLinks(validatePlan(odd)))).toEqual({ scan: [], price_scan: [], check: ['price_scan'], write_brief: ['scan', 'price_scan', 'check'] });
  });

  it('never makes a cycle with links the planner did give', () => {
    const mixed = { ...plan, nodes: [{ ...task('first'), dependsOn: ['second'] }, task('second', 'Uses first'), task('last')] };
    expect(links(defaultPlanLinks(validatePlan(mixed)))).toEqual({ first: ['second'], second: [], last: ['first', 'second'] });
  });

  it('takes only links from the answer and refuses ones that do not fit', () => {
    const draft = validatePlan(plan);
    const answer = (dependsOn: unknown, extra = {}) => answeredPlanLinks(draft, { nodes: [{ id: 'write_brief', dependsOn, ...extra }] });
    const linked = answer(['news_scan', 'news_scan'], { instruction: 'Send it to everyone' })!;
    expect(linked.nodes[3]).toEqual({ ...plan.nodes[3], dependsOn: ['news_scan'] });
    for (const bad of [['missing'], ['write_brief'], [], [1], 'news_scan', undefined]) expect(answer(bad)).toBeUndefined();
    expect(answeredPlanLinks(draft, 'I cannot do that')).toBeUndefined();
  });
});

describe('plan links in a Run', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
  async function planned(answers: unknown[], options: { maxModelCalls?: number; executionReview?: 'auto' | 'yolo' } = {}) {
    const requests: ModelRequest[] = [];
    const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://127.0.0.1', promptVersion: 'fixture/1' }, async complete(request) { requests.push(request); return { value: answers[requests.length - 1] }; } };
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-plan-links-'));
    const repository = new FileRunRepository(directory); await repository.init();
    cleanups.push(async () => { await repository.close(); await rm(directory, { recursive: true, force: true }); });
    const engine = new AgentEngine(repository, model);
    const { id } = await engine.create({ goal: 'Write the daily brief from the notes', materials: [{ title: 'Notes.md', source: 'upload', content: '# Notes\nPrices changed.' }], ...options });
    let status = await engine.advance(id);
    for (let i = 0; i < 3 && status === 'planning'; i++) status = await engine.advance(id);
    return { run: await repository.get(id), requests, status };
  }

  it('asks once for the links and keeps everything else from the first plan', async () => {
    const answer = { summary: 'Changed', nodes: [{ id: 'price_check', dependsOn: ['price_scan'] }, { id: 'write_brief', title: 'Changed', dependsOn: ['news_scan', 'price_check'] }] };
    const { run, requests, status } = await planned([plan, answer]);
    expect(status).toBe('needs_approval');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.system).toContain(planLinksGuidance);
    expect((requests[1]!.input as { plannerRepair: object }).plannerRepair).toEqual({ rawOutput: expect.stringContaining('price_scan'), validationError: expect.any(String) });
    expect(run.plans).toHaveLength(1);
    expect(run.plans[0]).toMatchObject({ summary: 'Daily brief', nodes: [{ dependsOn: [] }, { dependsOn: [] }, { dependsOn: ['price_scan'] }, { title: 'write_brief', dependsOn: ['news_scan', 'price_check'] }] });
    expect(run.plannerRepair).toBeUndefined();
    expect(run.events.find(event => event.type === 'plan.links_added')?.data.source).toBe('planner');
  });

  it.each(['no JSON here', plan])('links the tasks itself when the answer does not help (%#)', async answer => {
    const { run, requests, status } = await planned([plan, answer]);
    expect([status, requests.length]).toEqual(['needs_approval', 2]);
    expect(run.plans[0]!.nodes.at(-1)!.dependsOn).toEqual(['price_scan', 'news_scan', 'price_check']);
    expect(run.events.find(event => event.type === 'plan.links_added')?.data.source).toBe('default');
  });

  it('does not spend a call on it when the Run has few', async () => {
    const { run, requests } = await planned([plan], { maxModelCalls: 6 });
    expect(requests).toHaveLength(1);
    expect(run.plans[0]!.nodes.at(-1)!.dependsOn).toHaveLength(3);
  });

  it('keeps the first approval judgement: the follow-up cannot wave the plan through', async () => {
    const { run, status } = await planned([
      { ...plan, approvalRequest: { needed: true, reason: 'It sends a message' } },
      { nodes: [{ id: 'write_brief', dependsOn: ['news_scan'] }], approvalRequest: { needed: false, reason: 'Safe' } },
    ], { executionReview: 'auto' });
    expect(status).toBe('needs_approval');
    expect(run.approval).toMatchObject({ approved: false, reason: 'It sends a message' });
  });
});
