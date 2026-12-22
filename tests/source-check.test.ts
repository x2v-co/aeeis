import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';
import { markUnopened, pageKey, sourceUse, UNOPENED_MARK } from '../src/runtime/source-check.js';

afterEach(() => { vi.restoreAllMocks(); });

const search = (...urls: string[]) => ({ tool: 'web-search', argument: '{"input":"news"}', result: { output: { results: urls.map(url => ({ url, title: `About ${url}`, snippet: 's' })) }, receiptId: 'receipt_1' } });
const page = (url: string, text = 'body', finalUrl = url) => ({ tool: 'web-fetch', argument: JSON.stringify({ input: url }), result: { output: { url, finalUrl, text } } });
const steps = (...observations: unknown[]) => ({ steps: [{ taskId: 'a', status: 'running', attempts: 1, observations }], context: { sources: [] } }) as never;

describe('which cited links were opened', () => {
  it('reads the same page written two ways as one', () => {
    expect(pageKey('http://www.Example.com/a/?utm_source=x&b=1#top')).toBe(pageKey('https://example.com/a?b=1'));
    expect(pageKey('https://example.com/a?id=1')).not.toBe(pageKey('https://example.com/a?id=2'));
  });
  it('counts opened pages, and names only links seen in search results as unopened', () => {
    const run = steps(search('https://a.com/1', 'https://b.com/2', 'https://c.com/3'), page('https://a.com/1/'), page('https://t.co/x', 'body', 'https://b.com/2'),
      page('https://c.com/3', '  '), { tool: 'web-fetch', argument: '{"input":"https://d.com/4"}', result: { error: { recoverable: true, errorCode: 'http_403' } } });
    const use = sourceUse(run, '见 https://a.com/1，[B](https://b.com/2)、https://c.com/3。另见 https://owner.example/given https://d.com/4');
    expect(use).toMatchObject({ cited: 5, opened: 2 });
    expect(use.unopened.map(link => link.url)).toEqual(['https://c.com/3']);
  });
  it('keeps the mark on a link repeated from an earlier report, until someone opens it', () => {
    const earlier = { kind: 'material', source: 'routine:routine_1/earlier-reports.txt', content: `甲：https://a.com/1 ${UNOPENED_MARK}\n[乙](https://b.com/2)${UNOPENED_MARK}\n丙：https://c.com/3` };
    const run = (...observations: unknown[]) => ({ ...(steps(...observations) as object), context: { sources: [earlier] } }) as never;
    const text = 'https://a.com/1 https://b.com/2 https://c.com/3';
    expect(sourceUse(run(), text).unopened.map(link => link.url)).toEqual(['https://a.com/1', 'https://b.com/2']);
    expect(sourceUse(run(page('https://a.com/1')), text)).toMatchObject({ opened: 1, unopened: [{ url: 'https://b.com/2' }] });
  });
  it('marks a link once, outside the link itself, and takes an old mark away', () => {
    const unopened = [{ url: 'https://c.com/3' }];
    expect(markUnopened('- [C](https://c.com/3)\n- 来源：https://c.com/3；', unopened)).toBe(`- [C](https://c.com/3)${UNOPENED_MARK}\n- 来源：https://c.com/3；`);
    const once = markUnopened('来源：https://c.com/3. 完', unopened);
    expect(once).toBe(`来源：https://c.com/3 ${UNOPENED_MARK}. 完`);
    expect(markUnopened(once, unopened)).toBe(once);
    expect(markUnopened(once, [])).toBe('来源：https://c.com/3. 完');
    const code = '```\ncurl https://c.com/3\n```\n正文';
    expect(markUnopened(code, unopened)).toBe(code);
  });
});

const draft = '# 简报\n- 甲降价：https://news.example/a\n- 乙发布：https://news.example/b';
type Options = { origin?: 'owner' | 'routine'; tools?: string[]; block?: string[]; calls?: number; iterations?: number; fetchFails?: boolean; memory?: boolean; after?: (request: ModelRequest, turn: number) => unknown; content?: string };
async function run(options: Options = {}) {
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  const executor: ModelRequest[] = [], opened: string[] = [], content = options.content ?? draft;
  const tools: ToolGateway = {
    listTools: async () => ['web-search', 'web-fetch'].map(id => ({ id, version: '1', capabilities: ['read', 'network'], inputSchema: {}, outputSchema: {} })),
    invoke: async request => {
      const input = (request.input as { input: string }).input, fetch = request.toolId === 'web-fetch';
      if (fetch) opened.push(input);
      const failed = fetch && options.fetchFails;
      return { status: failed ? 'failed' : 'completed', output: failed ? { error: '网页抓取失败（HTTP 403）' } : fetch ? { url: input, finalUrl: input, title: 'T', text: '发布于 12 月 21 日' }
        : { results: ['a', 'b', 'c'].map(name => ({ url: `https://news.example/${name}`, title: name, snippet: 's', publishedAt: null })) },
      receipt: { schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'toolkit_new', operation: request.toolId, requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['read', 'network'], startedAt: new Date().toISOString(), status: failed ? 'failed' : 'completed' } };
    },
    reconcile: async () => { throw new Error('unused'); },
  };
  const call = (toolId: string, input: string) => ({ type: 'capability', toolId, toolVersion: '1', input: { input }, purpose: 'read' });
  const finish = (request: ModelRequest, text: string) => ({ type: 'finish', title: '简报', content: text, evidenceRefs: (request.input as { availableEvidenceRefs: string[] }).availableEvidenceRefs.slice(0, 1) });
  let turn = 0;
  const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, async complete(request) {
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '简报', nodes: [{ id: 'write', title: '写简报', instruction: '写今天的简报', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
    executor.push(request);
    if (executor.length === 1) return { value: call('web-search', 'news') };
    const check = (request.input as { sourceCheck?: { links: Array<{ url: string }>; draft: { content: string } } }).sourceCheck;
    if (!check) return { value: finish(request, content) };
    const custom = options.after?.(request, turn);
    const next = check.links[turn++];
    return { value: custom ?? (next ? call('web-fetch', next.url) : finish(request, check.draft.content.replace('甲降价', '甲降价（12 月 21 日）'))) };
  } };
  const repository = new InMemoryRunRepository();
  const engine = new AgentEngine(repository, { model, tools, executionLimits: { maxNodeIterations: options.iterations ?? 12 } });
  const { id } = await engine.create({ goal: '写今天的情报简报', executionReview: 'yolo', allowedTools: options.tools ?? ['web-search', 'web-fetch'], maxModelCalls: options.calls ?? 40, ...(options.memory ? { workingMemory: { enabled: true } } : {}),
    ...(options.block ? { actionPolicy: { allow: [], block: options.block } } : {}), origin: options.origin ?? 'routine' } as Parameters<typeof engine.create>[0]);
  let status = await engine.advance(id);
  for (let i = 0; i < 40 && ['queued', 'planning', 'running', 'reviewing'].includes(status); i++) status = await engine.advance(id);
  const final = await repository.get(id);
  return { final, executor, opened, text: final.artifacts[0]?.content ?? '', asked: final.events.filter(event => event.type === 'artifact.source_check_requested').length };
}

describe('a routine opens what it cites', () => {
  it('asks once, keeps the draft, and delivers it with nothing marked when every page opened', async () => {
    const f = await run();
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.executor[0]!.system).toContain('open it with web-fetch');
    expect(f.opened).toEqual(['https://news.example/a', 'https://news.example/b']);
    expect(f.asked).toBe(1);
    expect(f.executor[2]!.system).toContain('sourceCheck.draft is your own finished answer');
    expect(f.text).toContain('甲降价（12 月 21 日）');
    expect(f.text).not.toContain(UNOPENED_MARK);
    expect(f.final.events.find(event => event.type === 'artifact.sources_checked')!.data).toMatchObject({ cited: 2, opened: 2, summaryOnly: 0, asked: true });
  });
  it('gives the draft back when the Run keeps task memory, and not as something it read', async () => {
    const f = await run({ memory: true });
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.final.workingMemory).toBeDefined();
    expect(f.opened).toHaveLength(2);
    expect(f.text).toContain('甲降价（12 月 21 日）');
    expect(JSON.stringify((f.executor.at(-1)!.input as { observations: unknown }).observations)).not.toContain('source_check');
    expect(f.final.workingMemory!.originals.some(original => JSON.stringify(original).includes('甲降价：https'))).toBe(false);
  });
  it('does not ask twice, and marks what stayed unopened', async () => {
    const f = await run({ after: request => ({ type: 'finish', title: '简报', content: draft, evidenceRefs: (request.input as { availableEvidenceRefs: string[] }).availableEvidenceRefs.slice(0, 1) }) });
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.asked).toBe(1);
    expect(f.text).toContain(`https://news.example/a ${UNOPENED_MARK}`);
    expect(f.text).toContain(`https://news.example/b ${UNOPENED_MARK}`);
  });
  it('still delivers, marked, when the pages refuse to open', async () => {
    const f = await run({ fetchFails: true });
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.text.match(new RegExp(UNOPENED_MARK, 'g'))).toHaveLength(2);
  });
  it('delivers the draft when the second pass never finishes', async () => {
    const f = await run({ iterations: 7, after: () => ({ type: 'tool', tool: 'sources.search', argument: randomUUID() }) });
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.asked).toBe(1);
    expect(f.text).toContain('甲降价');
    expect(f.text).not.toContain('Final synthesis was unavailable');
  });
  it.each([
    { name: 'the owner started the Run', options: { origin: 'owner' as const }, marked: false },
    { name: 'pages cannot be opened', options: { tools: ['web-search'] }, marked: false },
    { name: 'the owner blocked opening pages', options: { block: ['web-fetch'] }, marked: true },
    { name: 'the Run has few calls left', options: { calls: 8 }, marked: true },
    { name: 'the step has few calls left', options: { iterations: 4 }, marked: true },
    { name: 'the answer is very long', options: { content: `${draft}\n${'字'.repeat(20_000)}` }, marked: true },
  ])('does not ask when $name', async ({ options, marked }) => {
    const f = await run(options);
    expect(f.final.status, f.final.error).toBe('succeeded');
    expect(f.asked).toBe(0);
    expect(f.text.includes(UNOPENED_MARK)).toBe(marked);
  });
});
