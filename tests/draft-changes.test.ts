import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { DraftChanges, InMemoryDraftChangeStore, JsonDraftChangeStore, MAX_CHANGES_PER_DRAFT, addedFacts, type DraftRewrite } from '../src/draft-changes.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { buildApp } from '../src/runtime/http.js';

const report = `# 出稿包

## 知乎短帖

推断：甲模型同价升级，每百万 token 2 美元，见[公告](https://example.com/a)。

## X 短帖

乙模型涨价 20%，明天生效。

## 核验清单
- 一共点过 4 条链接`;
const scope = { owner: 'alice', tenantId: 'team-a' };
const headers = { host: 'localhost', authorization: 'Bearer alice-token' }, others = { host: 'localhost', authorization: 'Bearer bob-token' };

async function world(answer: (request: any) => unknown | Promise<unknown>, status = 'succeeded') {
  const repository = new InMemoryRunRepository(), asked: any[] = [], store = new InMemoryDraftChangeStore();
  const engine = new AgentEngine(repository, { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async request => { asked.push(request); return { value: await answer(request), usage: { inputTokens: 100, outputTokens: 50 } }; } });
  const run = await engine.create({ goal: '每日出稿', origin: 'routine' }, scope.owner, scope.tenantId);
  await repository.mutate(run.id, draft => { draft.status = status as any; draft.artifacts.push({ id: 'artifact_1', title: '出稿包', hash: 'a'.repeat(64), evidenceRefs: [], content: report } as any); });
  const app = buildApp({ repository, engine, draftChanges: store, principalTokens: { 'alice-token': { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, 'bob-token': { id: 'bob', tenantId: 'team-a', roles: ['owner'] } } });
  const url = `/api/runs/${run.id}/draft-changes`;
  const change = (payload: unknown, as = headers) => app.inject({ method: 'POST', url, headers: as, payload: payload as object });
  const list = async (as = headers) => app.inject({ url, headers: as });
  return { repository, run, app, asked, store, change, list };
}

describe('changing one draft', () => {
  it('rewrites only that draft, keeps every version, and starts from the one asked for', async () => {
    let turn = 0;
    const w = await world(() => ({ text: `第${++turn}版：甲模型同价升级。` }));
    expect((await w.list()).json()).toEqual({ available: true, changes: [] });
    const first = await w.change({ draft: 0, instruction: ' 短一点 ' });
    expect(first.statusCode).toBe(201);
    expect(first.json().change).toMatchObject({ draft: 0, instruction: '短一点', text: '第1版：甲模型同价升级。' });
    expect(w.asked[0].input).toMatchObject({ kind: '知乎', request: '短一点', draft: '甲模型同价升级，每百万 token 2 美元，见[公告](https://example.com/a)。' });
    expect(w.asked[0].input.report).toContain('核验清单');
    await w.change({ draft: 0, instruction: '再口语些', base: first.json().change.id });
    expect(w.asked[1].input.draft).toBe('第1版：甲模型同价升级。');
    await w.change({ draft: 0, instruction: '换个开头' });
    expect(w.asked[2].input.draft).toContain('每百万 token 2 美元');
    expect((await w.list()).json().changes.map((item: any) => [item.draft, item.instruction])).toEqual([[0, '短一点'], [0, '再口语些'], [0, '换个开头']]);
    // The report is as it was.
    expect((await w.repository.get(w.run.id, scope)).artifacts[0]!.content).toBe(report);
    await w.app.close();
  });

  it('is only for the owner of a finished report, and for a draft that is there', async () => {
    const w = await world(() => ({ text: '改好了' }));
    expect((await w.change({ draft: 0, instruction: '短一点' }, others)).statusCode).toBe(404);
    expect((await w.list(others)).statusCode).toBe(404);
    expect((await w.change({ draft: 2, instruction: '短一点' })).statusCode).toBe(404);
    expect((await w.change({ draft: 0, instruction: '短一点', base: 'draft_change_other' })).statusCode).toBe(404);
    expect((await w.change({ draft: 0, instruction: '  ' })).statusCode).toBe(400);
    const open = await world(() => ({ text: '改好了' }), 'running');
    expect((await open.change({ draft: 0, instruction: '短一点' })).statusCode).toBe(404);
    expect([w.asked, open.asked]).toEqual([[], []]);
    await w.app.close(); await open.app.close();
  });

  it('keeps nothing when the answer is unusable or unchanged, and can be asked again', async () => {
    const answers: unknown[] = ['不是 JSON', { text: '' }, { text: '乙模型涨价 20%，明天生效。' }, '```json\n{"text":"推断：乙模型明天涨价。"}\n```'];
    const w = await world(() => answers.shift());
    for (let index = 0; index < 3; index++) expect((await w.change({ draft: 1, instruction: '改一下' })).statusCode).toBe(409);
    expect((await w.list()).json().changes).toEqual([]);
    // The label is for the person checking the report, so it is taken off again.
    expect((await w.change({ draft: 1, instruction: '改一下' })).json().change.text).toBe('乙模型明天涨价。');
    await w.app.close();
  });

  it('changes a draft once at a time and not without end', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let turn = 0;
    const w = await world(async () => { await held; return { text: `第 ${++turn} 版` }; });
    const first = w.change({ draft: 0, instruction: '短一点' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await w.change({ draft: 0, instruction: '短一点' })).json().error).toBe('这一篇正在改，等它改完');
    release();
    expect((await first).statusCode).toBe(201);
    for (let index = 1; index < MAX_CHANGES_PER_DRAFT; index++) await w.change({ draft: 0, instruction: '再改' });
    expect((await w.change({ draft: 0, instruction: '再改' })).json().error).toContain('最多改');
    expect(w.asked).toHaveLength(MAX_CHANGES_PER_DRAFT);
    expect((await w.change({ draft: 1, instruction: '再改' })).statusCode).toBe(201);
    await w.app.close();
  });

  it('names what the new text states and nobody gave it', async () => {
    const w = await world(() => ({ text: '1. 乙模型涨价 20%，3 条影响。\n2. 预计 35% 的团队受影响，2027 年见 https://made.up/x。' }));
    expect((await w.change({ draft: 1, instruction: '加上 2027 年' })).json().change.added).toEqual(['35%', 'https://made.up/x']);
    expect(addedFacts('价格 1,200 元，见 https://a.example/b/', '1200 元 https://a.example/b')).toEqual([]);
    await w.app.close();
  });

  it('does not show a change under a draft it was not made from, and passes the privacy of the Run on', async () => {
    const asked: DraftRewrite[] = [];
    const service = new DraftChanges(new InMemoryDraftChangeStore(), { rewrite: async request => { asked.push(request); return { text: '新的一版' }; } });
    const run = { id: 'run_1', status: 'succeeded', privacy: 'private', calls: [], artifacts: [{ id: 'a', content: report }] } as any;
    await service.change(run, { draft: 0, instruction: '短一点' }, scope);
    expect(asked[0]!.privacy).toBe('private');
    expect(await service.list(run, scope)).toHaveLength(1);
    expect(await service.list({ ...run, artifacts: [{ id: 'a', content: report.replace('同价升级', '降价') }] }, scope)).toEqual([]);
  });

  it('is not offered without a model', async () => {
    const repository = new InMemoryRunRepository();
    const app = buildApp({ repository, draftChanges: new InMemoryDraftChangeStore() });
    const w = await world(() => ({}));
    await repository.create({ ...(await w.repository.get(w.run.id, scope)), owner: 'owner', tenantId: 'local' } as any);
    expect((await app.inject({ url: `/api/runs/${w.run.id}/draft-changes`, headers: { host: 'localhost' } })).json()).toEqual({ available: false, changes: [] });
    await app.close(); await w.app.close();
  });

  it('keeps changes in one private file without a database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-drafts-'));
    try {
      const path = join(directory, 'changes.json'), one = new JsonDraftChangeStore(path);
      const row = { id: 'draft_change_1', runId: 'run_1', ...scope, draft: 0, source: 's', instruction: '短一点', text: '短的', createdAt: '2026-12-22T00:00:00.000Z' };
      await one.init(); await one.add(row);
      const two = new JsonDraftChangeStore(path);
      expect(await two.list('run_1', scope)).toEqual([row]);
      expect(await two.list('run_1', { ...scope, owner: 'bob' })).toEqual([]);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(await two.purgePerson(scope, 10)).toBe(1);
      expect(await new JsonDraftChangeStore(path).list('run_1', scope)).toEqual([]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
