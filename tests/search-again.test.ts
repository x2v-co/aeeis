// 每日出稿 2026-12-23: the review sent a list with too few items back twice, and both revisions only reworded it.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';

afterEach(() => { vi.restoreAllMocks(); });
const DATES = 'shows a publish date without a time is enough', AGAIN = 'First run web-search with queries you have not used yet', SHORT = 'has searched again since';
type Options = { origin?: 'owner' | 'routine'; tools?: string[]; pages?: number; search?: boolean; verdict?: (round: number, request: ModelRequest) => boolean };

async function run(options: Options = {}) {
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  const executor: ModelRequest[] = [], reviewer: ModelRequest[] = [], used: string[] = [];
  const tools: ToolGateway = {
    listTools: async () => ['web-search', 'web-fetch'].map(id => ({ id, version: '1', capabilities: ['read', 'network'], inputSchema: {}, outputSchema: {} })),
    invoke: async request => {
      const input = (request.input as { input: string }).input;
      used.push(request.toolId);
      return { status: 'completed', output: request.toolId === 'web-fetch' ? { url: input, finalUrl: input, title: 'T', text: 'Dec 22, 2026' } : { results: [] },
        receipt: { schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'toolkit_new', operation: request.toolId, requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['read', 'network'], startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), status: 'completed' } } as never;
    },
    reconcile: async () => { throw new Error('unused'); },
  };
  const call = (toolId: string, input: string) => ({ type: 'capability', toolId, toolVersion: '1', input: { input }, purpose: 'read' });
  let round = 0, turn = 0;
  const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, async complete(request) {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '出稿', nodes: [{ id: 'write', title: '出稿', instruction: '写今天的稿', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) {
      reviewer.push(request); round++; turn = 0;
      const ok = options.verdict ? options.verdict(round, request) : round > 1;
      return { value: ok ? { verdict: 'accepted', summary: 'ok', issues: ['只有 1 条'] } : { verdict: 'needs_revision', summary: '条目不足', issues: ['要求 3–5 条，只有 1 条'] } };
    }
    executor.push(request);
    const step = turn++;
    if (round && options.search !== false) {
      if (step === 0) return { value: call('web-search', `more ${round}`) };
      if (step <= (options.pages ?? 4)) return { value: call('web-fetch', `https://news.example/${round}/${step}`) };
    }
    return { value: { type: 'finish', title: '出稿', content: `第 ${round + 1} 稿`, evidenceRefs: (request.input as { availableEvidenceRefs: string[] }).availableEvidenceRefs.slice(0, 1) } };
  } };
  const repository = new InMemoryRunRepository();
  const engine = new AgentEngine(repository, { model, tools });
  const { id } = await engine.create({ goal: '找过去 24 小时的 3–5 条资讯并写稿', executionReview: 'yolo', allowedTools: options.tools ?? ['web-search', 'web-fetch'], maxModelCalls: 60,
    materials: [{ title: '说明', content: '写给读者', source: 'upload' }], origin: options.origin ?? 'routine' } as Parameters<typeof engine.create>[0]);
  let status = await engine.advance(id);
  for (let i = 0; i < 60 && ['queued', 'planning', 'running', 'reviewing'].includes(status); i++) status = await engine.advance(id);
  return { final: await repository.get(id), executor, reviewer, used };
}

describe('a searching routine whose review finds too few items', () => {
  it('has room to search, open several pages and answer in one revision', async () => {
    const f = await run();
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.used).toEqual(['web-search', 'web-fetch', 'web-fetch', 'web-fetch', 'web-fetch']);
    expect(f.final.artifacts[0]!.content).toContain('第 2 稿');
    expect(f.final.partial).not.toBe(true);
    expect(f.executor[0]!.system).not.toContain(AGAIN);
    expect(f.executor[1]!.system).toContain(AGAIN);
    expect((f.executor[1]!.input as { executionBudget: { remainingModelCalls: number } }).executionBudget.remainingModelCalls).toBe(8);
  });
  it('writes and reviews by the same rule for dates without a time', async () => {
    const f = await run();
    for (const request of [...f.executor, ...f.reviewer]) expect(request.system).toContain(DATES);
  });
  it('lets the review accept fewer items only after another search', async () => {
    const searched = await run({ verdict: (_, request) => request.system.includes(SHORT) });
    expect(searched.final.status, searched.final.error).toBe('succeeded');
    expect(searched.reviewer.map(request => request.system.includes(SHORT))).toEqual([false, true]);
    const reworded = await run({ search: false, verdict: (_, request) => request.system.includes(SHORT) });
    expect(reworded.final.status).toBe('failed');
    expect(reworded.reviewer).toHaveLength(3);
    expect(reworded.reviewer.some(request => request.system.includes(SHORT))).toBe(false);
  });
  it('still fails work the review keeps rejecting after a search', async () => {
    const f = await run({ verdict: () => false });
    expect(f.final.status).toBe('failed');
    expect(f.reviewer).toHaveLength(3);
  });
  it('does not keep work back for a label the runtime placed', async () => {
    const f = await run();
    expect(f.reviewer[1]!.system).toContain('a label on a supported fact is never a reason for needs_revision');
  });
  it.each([
    { name: 'the owner started the Run', options: { origin: 'owner' as const } },
    { name: 'the Run cannot search', options: { tools: ['web-fetch'] } },
  ])('changes nothing when $name', async ({ options }) => {
    const f = await run({ ...options, search: false });
    for (const request of [...f.executor, ...f.reviewer]) for (const text of [DATES, AGAIN, SHORT]) expect(request.system).not.toContain(text);
    expect((f.executor[1]!.input as { executionBudget: { remainingModelCalls: number } }).executionBudget.remainingModelCalls).toBe(3);
  });
});
