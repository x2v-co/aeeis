import { afterEach, describe, expect, it, vi } from 'vitest';
import { response, date, runId, ownedBot, fixture, harness, start, doc, el, ready } from './support/conversations-ui.js';

/** Credential vault §5.5 in the chat: the card that asks a person for a step on a site, and the live view it opens. */
const title = '网站要短信验证码';
function waitingView() {
  const view = fixture('bot');
  view.tasks[0] = { ...view.tasks[0]!, status: 'needs_input', runId, latestRunId: runId,
    pendingHumanStep: { kind: 'sms', label: '公司邮箱', reason: '<img src=x onerror=alert(1)>短信发到主人手机了', requestedAt: date, expiresAt: '2030-01-01T00:00:00.000Z' },
    execution: { steps: [{ title: '登录邮箱', state: 'current' }] } } as any;
  view.messages.push({ id: 'asked', role: 'user', text: '看看邮箱', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' }, effectiveTaskIds: ['task_a'] } as any);
  return view;
}
const card = () => doc().querySelector<HTMLElement>('#conversation-messages .decision-card[data-kind="human-step"]');
const viewer = () => doc().querySelector<HTMLElement>('.live-viewer');
const button = (name: string) => [...viewer()!.querySelectorAll('button')].find(item => item.textContent === name)!;

async function open(frame: Record<string, unknown> = {}, openStatus = 200) {
  const shown = { n: 0, frame };
  const h = harness(waitingView(), { owned: true, handler: (url: string, init: any) => {
    if (url === `/api/runs/${runId}/live/open`) return openStatus === 200 ? response({ token: 'viewer-token' }) : response({ error: '这个 Run 没有在等人处理登录' }, openStatus);
    if (url === `/api/runs/${runId}/live/frame`) return response({ frame: { frame: 'QUJD', url: 'https://mail.example.com/verify', width: 1280, height: 800, at: `t${++shown.n}`, ...shown.frame } });
    if (init?.method === 'POST' && url === `/api/runs/${runId}/human-step`) return response({ id: runId, status: 'running' });
    return undefined;
  } });
  start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
  await ready();
  await vi.waitFor(() => expect(card()).not.toBeNull());
  return { ...h, shown };
}
const sent = (h: { posts: Array<{ url: string; body: any }> }) => h.posts.filter(post => post.url === `/api/runs/${runId}/human-step`).map(post => post.body);
afterEach(() => { viewer()?.remove(); });

describe('the needs-a-person card in the chat (§5.5)', () => {
  it('names the step in fixed words, marks the Bot\'s words as unchecked, and 不处理 goes to the Run', async () => {
    const h = await open();
    expect(card()!.querySelector('.decision-card-title')!.textContent).toBe(title);
    expect(card()!.textContent).toContain('「公司邮箱」');
    expect(card()!.querySelector('.decision-card-reason')!.textContent).toContain('Bot 说的，没有核实：<img');
    expect(card()!.querySelector('img')).toBeNull();
    card()!.querySelector<HTMLButtonElement>('[data-human-step="declined"]')!.click();
    await vi.waitFor(() => expect(sent(h)).toEqual([{ decision: 'declined' }]));
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('没处理'));
  });

  it('opens the live view from the chat; 好了 goes straight on when no code box is open', async () => {
    const h = await open();
    card()!.querySelector<HTMLButtonElement>('[data-human-step="open"]')!.click();
    await vi.waitFor(() => expect(viewer()?.querySelector('.live-viewer-url')!.textContent).toBe('https://mail.example.com/verify'));
    expect(viewer()!.textContent).toContain('公司邮箱');
    button('好了').click();
    await vi.waitFor(() => expect(sent(h)).toEqual([{ decision: 'done' }]));
    expect(viewer()).toBeNull();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('接着做'));
  });

  it('warns before 好了 while a code box is open, and takes the warning back once the box is gone', async () => {
    const h = await open({ codeBox: true });
    card()!.querySelector<HTMLButtonElement>('[data-human-step="open"]')!.click();
    await vi.waitFor(() => expect(viewer()?.querySelector('.live-viewer-url')!.textContent).toContain('/verify'));
    const warning = () => viewer()!.querySelector<HTMLElement>('.live-viewer-unfinished')!;
    expect(warning().hidden).toBe(true);
    button('好了').click();
    await vi.waitFor(() => expect(warning().hidden).toBe(false));
    expect(sent(h)).toEqual([]);
    h.shown.frame = {};
    await vi.waitFor(() => expect(warning().hidden).toBe(true), { timeout: 3000 });
    h.shown.frame = { codeBox: true };
    const before = h.shown.n;
    await vi.waitFor(() => expect(h.shown.n).toBeGreaterThan(before + 1), { timeout: 3000 });
    button('好了').click();
    await vi.waitFor(() => expect(warning().hidden).toBe(false));
    button('已经做完了').click();
    await vi.waitFor(() => expect(sent(h)).toEqual([{ decision: 'done' }]));
  });

  it('says which site the page could not open', async () => {
    const h = await open({ left: { host: 'accounts.example.net', refused: true } });
    card()!.querySelector<HTMLButtonElement>('[data-human-step="open"]')!.click();
    const blocked = () => viewer()!.querySelector<HTMLElement>('.live-viewer-blocked')!;
    await vi.waitFor(() => expect(blocked()?.textContent).toContain('这个登录不能打开 accounts.example.net'));
    expect(blocked().hidden).toBe(false);
    expect(blocked().textContent).toContain('填过的内容要重来');
    // Above the picture: in a short window what is below it is out of sight.
    expect(blocked().compareDocumentPosition(viewer()!.querySelector('.live-viewer-screen')!) & 4).toBe(4);
    // It stays when the browser stops reporting it, and goes once the person does something else on the page.
    h.shown.frame = {};
    const seen = h.shown.n;
    await vi.waitFor(() => expect(h.shown.n).toBeGreaterThan(seen + 2), { timeout: 4000 });
    expect(blocked().hidden).toBe(false);
    const typing = viewer()!.querySelector<HTMLInputElement>('.live-viewer-text')!;
    const KeyboardEvent = (doc().defaultView as any).KeyboardEvent;
    typing.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(blocked().hidden).toBe(true), { timeout: 3000 });
  });

  it('says why when the live view cannot be opened', async () => {
    await open({}, 409);
    card()!.querySelector<HTMLButtonElement>('[data-human-step="open"]')!.click();
    await vi.waitFor(() => expect(doc().body.textContent).toContain('这个 Run 没有在等人处理登录'));
    expect(viewer()).toBeNull();
  });
});
