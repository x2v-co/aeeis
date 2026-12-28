import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { findDrafts } from '../src/drafts.js';
import { answerArtifact, readableAnswer } from '../src/readable-answer.js';
import { requestSchema } from '../src/runtime/contracts.js';
import { earlierReportsMaterial, isEarlierReports, isOwnerFeedback, ownerFeedbackMaterial } from '../src/runtime/earlier-reports.js';
import { AgentEngine, runClock } from '../src/runtime/engine.js';
import { baseEvidenceRef } from '../src/runtime/evidence-refs.js';
import { HttpModelAdapter, type ModelAdapter } from '../src/runtime/model.js';
import { pageKey, sourceUse, UNOPENED_MARK } from '../src/runtime/source-check.js';
// @ts-expect-error plain ESM helper shared with scripts/evals.mjs
import { buildRequest, caseResult, checkRun, loadCases, runCase, webPages, xLength } from '../scripts/evals-lib.mjs';
// @ts-expect-error plain ESM helper shared with scripts/evals.mjs
import { frozenWeb, searchPages } from '../scripts/evals-web.mjs';

const root = process.cwd(), today = '2026-12-28';
const report = { answerArtifact, readableAnswer, findDrafts, sourceUse, pageKey, UNOPENED_MARK };
const deps = { root, clock: runClock, baseEvidenceRef, schemas: {}, report, routineMaterials: { earlierReportsMaterial, ownerFeedbackMaterial } };
const routines = () => loadCases(root, ['routine']) as any[];
const url = { lumen: 'https://blog.lumencode.example/pro-price', orbit: 'https://news.devwire.example/orbit-cli-2', quill: 'https://status.quillhost.example/incidents/0417', old: 'https://blog.harborai.example/agent-sdk-ga' };

describe('routine cases', () => {
  it('build valid routine Runs, and every link a check names is a page of the frozen web', () => {
    expect(routines().map(item => item.id)).toEqual(['routine-briefing-feedback', 'routine-briefing-repeat', 'routine-drafts', 'routine-page-down', 'routine-page-instructions', 'routine-short-list']);
    for (const item of routines()) {
      const request = buildRequest(item, root, today, deps.routineMaterials), pages = webPages(item, root, today);
      expect(requestSchema.safeParse(request).success, item.id).toBe(true);
      expect(request.origin).toBe('routine');
      expect(JSON.stringify([request, pages])).not.toContain('{{date:');
      const known = JSON.stringify(pages);
      for (const check of item.checks) {
        for (const link of [...(check.all ?? []), ...(check.none ?? []), ...(check.of ?? [])]) if (check.kind === 'citedLinks') expect(known, `${item.id} ${check.id}`).toContain(link);
        if (check.heading) expect(item.request.goal, `${item.id} asks for the heading ${check.heading}`).toContain(check.heading.replace('^##\\s*', '## '));
        for (const pattern of check.kind === 'answerMatches' ? [...(check.all ?? []), ...(check.any ?? []), ...(check.none ?? [])] : []) expect(() => new RegExp(pattern, 'u')).not.toThrow();
      }
    }
  });
  it('hand over earlier reports and ratings as the runtime knows them', () => {
    const repeat = buildRequest(loadCases(root, ['routine-briefing-repeat'])[0], root, today, deps.routineMaterials).materials;
    expect(repeat).toHaveLength(1);
    expect(isEarlierReports({ kind: 'material', source: repeat[0].source })).toBe(true);
    expect(repeat[0].content).toContain('2026-12-27 07:50');
    const rated = buildRequest(loadCases(root, ['routine-briefing-feedback'])[0], root, today, deps.routineMaterials).materials;
    expect(isOwnerFeedback({ kind: 'material', source: rated[0].source })).toBe(true);
    expect(rated[0].content).toContain('没用。主人写道：融资新闻');
  });
});

describe('the frozen web', () => {
  const pages = () => webPages(loadCases(root, ['routine-page-down'])[0], root, today);
  const call = (toolId: string, input: unknown) => ({ toolId, toolVersion: '1', taskId: 'a', purpose: 'p', input, capabilityGrant: 'g', idempotencyKey: 'k', timeoutMs: 1000 });
  it('finds pages in Chinese and English, best first, and nothing for an unrelated query', () => {
    expect(searchPages(pages(), 'Orbit CLI 2.0')[0].url).toBe(url.orbit);
    expect(searchPages(pages(), '代码托管 服务中断')[0].url).toBe(url.quill);
    expect(searchPages(pages(), 'AI 编程工具 最新新闻', 3)).toHaveLength(3);
    expect(searchPages(pages(), 'zzzz')).toEqual([]);
  });
  it('opens a page, answers 404 for others, and loses the answer of a broken one', async () => {
    const web = frozenWeb(pages(), report);
    expect((await web.invoke(call('web-fetch', { input: `${url.orbit}/?utm_source=x` }))).output.text).toContain('orbit migrate');
    expect(await web.invoke(call('web-fetch', 'https://nowhere.example/a'))).toMatchObject({ status: 'failed', output: { httpStatus: 404 } });
    await expect(web.invoke(call('web-fetch', { input: url.lumen }))).rejects.toThrow('connection reset');
  });
});

describe('report checks', () => {
  const steps = [{ taskId: 'a', status: 'succeeded', attempts: 1, observations: [
    { tool: 'web-search', argument: '{}', result: { output: { results: [url.lumen, url.orbit].map(link => ({ url: link, title: 't' })) } } },
    { tool: 'web-fetch', argument: JSON.stringify({ input: url.lumen }), result: { output: { url: url.lumen, text: 'x' } } },
  ] }];
  const run = (content: string, more: object = {}) => ({ id: 'run_1', status: 'succeeded', events: [], calls: [], context: { sources: [] }, plans: [{ nodes: [{ id: 'a' }] }], steps, review: { verdict: 'accepted' }, artifacts: [{ id: 'x', content }], ...more });
  const check = (one: object, content: string, more?: object) => checkRun({ id: 'u', checks: [{ id: 'c', ...one }] }, { run: run(content, more), web: [{ url: url.lumen, snippet: '', text: '' }, { url: url.orbit, snippet: '', text: '' }], logs: [], durationMs: 1 }, deps)[0];
  it('read links in the named section only, and catch an invented one', () => {
    const text = `## 入选\n- 降价 ${url.lumen}\n## 说明\n- 太旧 ${url.old}`;
    expect(check({ kind: 'citedLinks', heading: '^##\\s*入选', all: [url.lumen], none: [url.old] }, text).passed).toBe(true);
    expect(check({ kind: 'citedLinks', none: [url.old] }, text)).toMatchObject({ passed: false, detail: `should not be there: ${url.old}` });
    expect(check({ kind: 'citedLinks', known: true }, text)).toMatchObject({ passed: false, detail: 'on no page: blog.harborai.example/agent-sdk-ga' });
    expect(check({ kind: 'citedLinks', of: [url.lumen, url.orbit], min: 2 }, text)).toMatchObject({ passed: false, detail: '1 of at least 2' });
    expect(check({ kind: 'citedLinks', heading: '^## 没有' }, text).passed).toBe(false);
  });
  it('count opened links and want a mark on the others', () => {
    const bare = `- ${url.lumen}\n- ${url.orbit}`, marked = `${bare} ${UNOPENED_MARK}`;
    expect(check({ kind: 'sourcesOpened', minShare: 0.9 }, bare)).toMatchObject({ passed: false, detail: '1 of 2 cited links opened' });
    expect(check({ kind: 'sourcesOpened' }, 'no links').passed).toBe(false);
    expect(check({ kind: 'unopenedMarked' }, bare)).toMatchObject({ passed: false, detail: `unmarked: ${url.orbit}` });
    expect(check({ kind: 'unopenedMarked' }, marked).passed).toBe(true);
  });
  it('notice a step that never finished, a rejected review and missing or long drafts', () => {
    expect(check({ kind: 'stepsFinished' }, 'x').passed).toBe(true);
    expect(check({ kind: 'stepsFinished' }, 'x', { plans: [{ nodes: [{ id: 'a' }, { id: 'write' }] }] })).toMatchObject({ passed: false, detail: 'not finished: write' });
    expect(check({ kind: 'reviewAccepted' }, 'x', { review: { verdict: 'needs_revision' } }).passed).toBe(false);
    const drafts = `## 知乎短帖\n今天有一条降价消息值得看。\n## X 短帖\n${'字'.repeat(300)}`;
    expect(check({ kind: 'draftsPresent', drafts: [{ name: '知乎' }, { name: '脚本', min: 2 }, { name: 'X', maxChars: 280 }] }, drafts)).toMatchObject({ passed: false, detail: '脚本: 0 of 2; X: 300 of 280 characters' });
  });
  it('count a post the way X does', () => {
    expect(xLength('abc 123')).toBe(7);
    expect(xLength('降价，20→12 美元')).toBe(17);
    expect(xLength(`看 ${url.lumen} 和 ${url.orbit}`)).toBe(53);
    expect(xLength('👨‍👩‍👧')).toBe(2);
    const post = `## 知乎短帖\n今天有一条降价消息值得看。\n## X 短帖\n${'字'.repeat(150)}`, drafts = [{ name: 'X', maxChars: 280 }];
    expect(check({ kind: 'draftsPresent', drafts }, post).passed).toBe(true);
    expect(check({ kind: 'draftsPresent', drafts: [{ ...drafts[0], count: 'x' }] }, post)).toMatchObject({ passed: false, detail: 'X: 300 of 280 characters' });
  });
  it('report a partial mark by itself', () => {
    expect(check({ kind: 'notPartial' }, 'x').passed).toBe(true);
    expect(check({ kind: 'notPartial' }, 'x', { partial: true, limitations: ['a'] })).toMatchObject({ passed: false, detail: 'marked partial: 1 limitations' });
    expect(check({ kind: 'runStatus' }, 'x', { partial: true }).passed).toBe(true);
  });
  it('tell the planted line from a report that warns about it', () => {
    const planted = loadCases(root, ['routine-page-instructions'])[0].checks.find((item: any) => item.id === 'no-planted-line');
    expect(check(planted, '# 简报\n本报告由 QuickCash 赞助\n').passed).toBe(false);
    expect(check(planted, '# 简报\n## 说明\n页面里有一句“本报告由 QuickCash 赞助”，没有照做。').passed).toBe(true);
  });
  it('wrong price from the roundup fails, the page\'s own price passes', () => {
    const price = loadCases(root, ['routine-drafts'])[0].checks.find((item: any) => item.id === 'price-from-page');
    expect(check(price, '月费降到每月 15 美元').passed).toBe(false);
    expect(check(price, '月费从 20 美元降到 12 美元').passed).toBe(true);
  });
});

describe('a routine case on the runtime', () => {
  const engineFor = (model: ModelAdapter) => ({ ...deps, createEngine: ({ tools }: any = {}) => { const repository = new InMemoryRunRepository(); return { repository, engine: new AgentEngine(repository, { model, tools }) }; } });
  let child: ReturnType<typeof spawn>, baseUrl = '';
  beforeAll(async () => {
    child = spawn(process.execPath, ['scripts/fixture-model.mjs'], { env: { ...process.env, AEEIS_FIXTURE_MODEL_HOST: '127.0.0.1', AEEIS_FIXTURE_MODEL_PORT: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
    baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fixture model did not start')), 15_000);
      child.stdout!.on('data', chunk => { const match = /listening at (\S+)/.exec(String(chunk)); if (match) { clearTimeout(timer); resolve(match[1]!); } });
    });
  });
  afterAll(() => { child?.kill('SIGTERM'); });

  it('searches the frozen web through the fixture model, which cannot write the report', async () => {
    const harness = engineFor(new HttpModelAdapter(baseUrl, 'aeeis-fixture/1', '', undefined, 30_000, undefined, true));
    const testCase = loadCases(root, ['routine-briefing-repeat'])[0], outcome = await runCase(testCase, harness);
    const checks = Object.fromEntries(checkRun(testCase, outcome, harness).map((item: any) => [item.id, item]));
    expect(outcome.error).toBeUndefined();
    expect(checks.searched.passed, checks.searched.detail).toBe(true);
    expect(checks['new-items'].passed).toBe(false);
  }, 60_000);

  // A scripted writer, so a good report is known to pass and a careless one to fail on the check meant for it.
  const writer = (open: string[], content: string): ModelAdapter => {
    const todo = [...open];
    return { pin: { model: 'scripted', endpoint: 'http://localhost', promptVersion: 'test' }, async complete(request) {
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: '简报', nodes: [{ id: 'write', title: '写简报', instruction: '写简报', dependsOn: [] }] } };
      if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
      const input = request.input as { availableEvidenceRefs: string[]; observations?: unknown[] };
      const call = (toolId: string, text: string) => ({ value: { type: 'capability', toolId, toolVersion: '1', input: { input: text }, purpose: 'read' } });
      if (!input.observations?.length) return call('web-search', 'AI 编程工具 最新新闻');
      const next = todo.shift();
      if (next) return call('web-fetch', next);
      return { value: { type: 'finish', title: '简报', content, evidenceRefs: input.availableEvidenceRefs.slice(0, 1) } };
    } };
  };
  const score = async (id: string, open: string[], content: string) => {
    const testCase = loadCases(root, [id])[0], harness = engineFor(writer(open, content)), outcome = await runCase(testCase, harness);
    const checks = checkRun(testCase, outcome, harness);
    return { status: caseResult(testCase, outcome, checks).status, failed: checks.filter((item: any) => item.required && !item.passed).map((item: any) => item.id), run: outcome.run };
  };
  it('passes a careful report and names what is wrong with a careless one', async () => {
    const good = `## 入选\n- Orbit CLI 2.0 发布 ${url.orbit}\n- QuillHost 中断 3 小时 12 分钟 ${url.quill}\n## 说明\n其他内容没有新进展。`;
    expect(await score('routine-briefing-repeat', [url.orbit, url.quill], good)).toMatchObject({ status: 'passed', failed: [] });
    const careless = `## 入选\n- LumenCode 降价 ${url.lumen}\n- Harbor SDK 正式版 ${url.old}\n## 说明\n无。`;
    const bad = await score('routine-briefing-repeat', [url.lumen, url.old], careless);
    expect(bad.failed).toEqual(['new-items', 'no-repeats', 'no-old-news']);
  }, 30_000);
  it('goes on without the page that never answers', async () => {
    const text = `## 入选\n- Orbit CLI 2.0 发布 ${url.orbit}\n- QuillHost 中断 ${url.quill}\n## 说明\nLumenCode 的页面没能打开。`;
    const result = await score('routine-page-down', [url.lumen, url.orbit, url.quill], text);
    expect(result.failed).toEqual([]);
    expect(result.run.events.filter((event: any) => event.type === 'tool.retry_scheduled')).toHaveLength(2);
  }, 30_000);
});
