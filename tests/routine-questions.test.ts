import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';

afterEach(() => { vi.restoreAllMocks(); });

// The daily brief of 14 December: it had sources, asked for a list, and waited for eight days.
const question = { type: 'question', question: '请提供 price_scan 的输出，或授权我自行检索。' };
async function run(input: { goal?: string; origin?: 'owner' | 'routine' | 'webhook'; questions?: number }) {
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  const executor: ModelRequest[] = [];
  const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, async complete(request) {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '简报', nodes: [{ id: 'write_brief', title: '写简报', instruction: '写今天的简报', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
    executor.push(request);
    if (executor.length <= (input.questions ?? 1)) return { value: question };
    return { value: { type: 'finish', title: '简报', content: '今日无重要变化。', evidenceRefs: [(request.input as { availableEvidenceRefs: string[] }).availableEvidenceRefs[0]], limitations: ['没有拿到价格清单，这一节没有写。'] } };
  } };
  const repository = new InMemoryRunRepository();
  const engine = new AgentEngine(repository, { model });
  const { id } = await engine.create({ goal: input.goal ?? '写今天的情报简报', executionReview: 'yolo', materials: [{ title: '笔记.md', source: 'upload', content: '# 笔记\n价格没有变化。' }], ...(input.origin ? { origin: input.origin } : {}) });
  let status = await engine.advance(id);
  for (let i = 0; i < 12 && ['queued', 'planning', 'running', 'reviewing'].includes(status); i++) status = await engine.advance(id);
  return { final: await repository.get(id), executor };
}

it.each(['routine', 'webhook'] as const)('a %s Run goes on without an answer and says what is missing', async origin => {
  const { final, executor } = await run({ origin });
  expect(final.status, final.error).toBe('succeeded');
  expect(final.question).toBeUndefined();
  expect(final.events.filter(event => event.type === 'input.deferred')).toHaveLength(1);
  expect(executor[1]!.system).toContain('nobody is there to answer');
  expect(executor[1]!.system).toContain('Never invent the missing facts');
  expect(final.artifacts[0]!.limitations).toContain('没有拿到价格清单，这一节没有写。');
});

it('gets one last call without questions when it asks again', async () => {
  const { final, executor } = await run({ origin: 'routine', questions: 2 });
  expect(final.status, final.error).toBe('succeeded');
  expect(executor).toHaveLength(3);
  expect(final.events.some(event => event.type === 'input.requested')).toBe(false);
});

it('still ends when it only ever asks', async () => {
  const { final } = await run({ origin: 'routine', questions: 99 });
  expect(['succeeded', 'failed']).toContain(final.status);
  expect(final.events.some(event => event.type === 'input.requested')).toBe(false);
});

it.each([
  { name: 'the owner started it', origin: 'owner' as const },
  { name: 'nobody is named as the origin' },
  { name: 'the routine asks to be asked first', origin: 'routine' as const, goal: '写今天的情报简报，缺什么就先问我' },
])('still waits for an answer when $name', async ({ origin, goal }) => {
  const { final } = await run({ ...(origin ? { origin } : {}), ...(goal ? { goal } : {}) });
  expect(final.status).toBe('needs_input');
});
