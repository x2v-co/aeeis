import { describe, expect, it, vi } from 'vitest';
import { response, date, runId, ownedBot, fixture, runFixture, harness, start, doc, el, ready } from './support/conversations-ui.js';

/** Before a yes, both homepage cards say what the call does: the address, and each thing typed or clicked. */
const url = 'https://example.com/form', key = 'call-key-1', ref = 'browser@3';
const typed = '第一行\n<b>a1</b>\u202Eb2';
const input = { url, steps: [{ action: 'type', selector: '#in', text: typed }, { action: 'click', selector: 'button >> nth=5' }, { action: 'fly', to: '月球' }] };
const read = { tool: 'browser', argument: JSON.stringify({ url }), result: { output: { form: ['#in | textarea | 粘贴内容 | empty', 'button >> nth=5 | button | 提交订单'] } } };
const run = (pendingTool: unknown = { taskId: 'node_report', toolId: 'browser', input, idempotencyKey: key }, more = {}) => ({ ...runFixture(), status: 'needs_approval',
  steps: [{ taskId: 'node_report', status: 'running', observations: [read] }], pendingTool,
  actionApproval: { status: 'pending', kind: 'tool', ref, taskId: 'node_report', idempotencyKey: key, reason: '会改动外部网站', requestedAt: date }, ...more });
const steps = (box: Element) => [...box.querySelectorAll('li')].map(item => item.textContent);
const whole = ['在 #in（页面上写着「粘贴内容」） 里填：第一行\n<b>a1</b>[U+202E]b2', '点击 button >> nth=5（页面上写着「提交订单」）', expect.stringContaining('月球')];

function chat(answer: () => unknown) {
  const view = fixture('bot');
  view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId, pendingAction: { kind: 'tool', ref, reason: '会改动外部网站', idempotencyKey: key, step: '填表' },
    execution: { steps: [{ title: '填表', state: 'current' }] } } as any;
  view.messages.push({ id: 'asked', role: 'user', text: '填一下表单', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
  const h = harness(view, { owned: true, handler: (path: string, init: any) => path === `/api/runs/${runId}` && init?.method !== 'POST' ? answer() as any : undefined });
  start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
  return h;
}
const card = () => doc().querySelector<HTMLElement>('#conversation-messages .decision-card[data-decision-task="task_a"]');

describe('the action card in the chat', () => {
  it('shows the address and every step, exactly as sent, and the yes still goes to this one call', async () => {
    const h = chat(() => response(run())); await ready();
    await vi.waitFor(() => expect(card()?.querySelector('li')).toBeTruthy());
    const box = card()!.querySelector('.call-detail')!;
    expect(box.querySelector('pre')!.textContent).toBe(url);
    expect(steps(box)).toEqual(whole);
    expect(box.querySelector('b')).toBeNull();
    card()!.querySelector<HTMLButtonElement>('[data-card-decision="once"]')!.click();
    await vi.waitFor(() => expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: key, decision: 'once' }));
  });
  it.each([
    ['cannot be read', () => response({ error: '暂时读不到' }, 503)],
    ['has moved on to another call', () => response(run({ taskId: 'node_report', toolId: 'browser', input: { url: 'https://wrong.example/' }, idempotencyKey: 'another' }))],
  ])('says it cannot show the call when the Run %s, and keeps the choice', async (_name, answer) => {
    chat(answer); await ready();
    await vi.waitFor(() => expect(card()?.querySelector('.call-detail')?.textContent).toContain('读不到这次动作的具体内容'));
    expect(card()!.textContent).not.toContain('wrong.example');
    expect(card()!.querySelector<HTMLButtonElement>('[data-card-decision="deny"]')!.disabled).toBe(false);
  });
});

describe('the action card on the task page', () => {
  const page = async (served: unknown) => {
    const h = harness(fixture('bot'), { handler: (path: string) => path === `/api/runs/${runId}` ? response(served) : undefined });
    start(h.fetch, { path: `/runs/${runId}` });
    return vi.waitFor(() => { const box = el('decision-review-tasks').querySelector<HTMLElement>('.call-detail'); expect(box).not.toBeNull(); return box!; });
  };
  it('shows the same address and steps above the buttons', async () => {
    const box = await page(run());
    expect(box.querySelector('pre')!.textContent).toBe(url); expect(steps(box)).toEqual(whole);
  });
  it('shows what any other tool, or another agent, would be given', async () => {
    expect((await page(run({ taskId: 'node_report', toolId: 'shell', input: { command: 'rm notes.txt' }, idempotencyKey: key }))).textContent).toContain('rm notes.txt');
    const handed = await page(run(undefined, { pendingTool: undefined, pendingDelegation: { agentId: 'partner', taskBrief: { taskId: 'node_report', goal: '核对报价' }, idempotencyKey: key },
      actionApproval: { status: 'pending', kind: 'agent', ref: 'agent:partner', taskId: 'node_report', idempotencyKey: key, reason: '交给外部', requestedAt: date } }));
    expect(handed.textContent).toContain('核对报价');
  });
  it('never describes a different call than the one the yes is for', async () => {
    const box = await page(run({ taskId: 'node_report', toolId: 'browser', input: { url: 'https://wrong.example/' }, idempotencyKey: 'another' }));
    expect(box.textContent).toContain('读不到这次动作的具体内容'); expect(box.textContent).not.toContain('wrong.example');
  });
});
