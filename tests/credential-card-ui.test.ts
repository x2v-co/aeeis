import { signUpReason as serverSignUpReason } from '../src/runtime/run-credentials.js';
import { describe, expect, it, vi } from 'vitest';
import { response, date, runId, ownedBot, fixture, runFixture, harness, start, doc, el, ready } from './support/conversations-ui.js';

/**
 * Stage 6a-3 (credential vault §7): a Bot asking to use a saved login gets its own card in the chat, worded from the
 * vault, with 允许 / 只允许这一次 / 拒绝 and no 阻止.
 */
const CRED = `cred_${'d'.repeat(32)}`;
const loginReason = '这个 Bot 想用「GitHub。工作号」登录 github.com\n允许：以后这个 Bot 用它不再问（设成每个 Run 都问的登录除外）；只允许这一次：只给这个 Run。';

function waitingView(reason = loginReason) {
  const view = fixture('bot');
  view.tasks[0] = { ...view.tasks[0]!, status: 'needs_approval', runId, latestRunId: runId,
    pendingAction: { kind: 'tool', ref: `credential:${CRED}`, reason, idempotencyKey: 'login-key-1', step: '登录 GitHub' },
    execution: { steps: [{ title: '登录 GitHub', state: 'current' }] } } as any;
  view.messages.push({ id: 'asked', role: 'user', text: '登录 GitHub 看看通知', createdAt: date, route: { status: 'routed', reason: 'explicit', taskIds: ['task_a'], candidateTaskIds: [], focusEffect: 'keep' }, execution: { taskId: 'task_a', runId, state: 'completed' } });
  return view;
}
const card = () => doc().querySelector<HTMLElement>('#conversation-messages .decision-card[data-decision-task="task_a"]');

async function open(granted?: 'always' | 'once', reason?: string) {
  const h = harness(waitingView(reason), { owned: true, handler: (url: string, init: any) => init?.method === 'POST' && url === `/api/runs/${runId}/approve-action`
    ? response({ id: runId, status: 'running', actionApproval: { status: 'approved', idempotencyKey: 'login-key-1', decision: granted ?? JSON.parse(init.body).decision } })
    : undefined });
  start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
  await ready();
  await vi.waitFor(() => expect(card()).not.toBeNull());
  return h;
}

describe('the saved-login card in the chat', () => {
  it('names the login and site from the vault, keeps a 。 in the name, and offers no 阻止', async () => {
    await open();
    expect(card()!.dataset.kind).toBe('credential');
    expect(card()!.querySelector('.decision-card-title')!.textContent).toBe('这个 Bot 想用「GitHub。工作号」登录 github.com');
    expect(card()!.textContent).not.toContain(`credential:${CRED}`);
    expect(card()!.textContent).not.toContain('设置里撤回');
    expect([...card()!.querySelectorAll('.decision-card-actions button')].map(item => item.textContent)).toEqual(['允许', '只允许这一次', '拒绝']);
    expect(card()!.querySelector('[data-card-decision="block"]')).toBeNull();
  });

  it.each(['always', 'once', 'deny'] as const)('sends %s for the exact call', async decision => {
    const h = await open();
    card()!.querySelector<HTMLButtonElement>(`[data-card-decision="${decision}"]`)!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/approve-action`)).toBe(true));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: 'login-key-1', decision });
  });

  it('says what was granted: lasting, or this Run only when the login asks on every Run', async () => {
    await open('always');
    card()!.querySelector<HTMLButtonElement>('[data-card-decision="always"]')!.click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已允许这个 Bot 以后用这个登录'));
    await open('once');
    card()!.querySelector<HTMLButtonElement>('[data-card-decision="always"]')!.click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('这次只给这个 Run 用'));
  });
});

it('words the card of an API key as one: no password, no login browser (§6)', async () => {
  await open('always', '这个 Bot 想用「GitHub 只读」调用 api.github.com\nAPI Key：它看不到这个值，请求只发给 api.github.com。只能读取（GET）。');
  expect(card()!.querySelector('.decision-card-title')!.textContent).toBe('这个 Bot 想用「GitHub 只读」调用 api.github.com');
  expect(card()!.querySelector('.decision-card-note')!.textContent).toBe('API Key：它看不到这个值，请求只发给 api.github.com。只能读取（GET）。');
  expect(card()!.textContent).not.toContain('密码');
  card()!.querySelector<HTMLButtonElement>('[data-card-decision="always"]')!.click();
  await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('以后用这条 Key'));
});

describe('the saved-login card on the Run page', () => {
  it('shows the vault\'s words and sends 允许, 只允许这一次 or 拒绝, never 阻止', async () => {
    const waiting = { ...runFixture(), status: 'needs_approval', steps: [{ taskId: 'node_report', status: 'running' }],
      actionApproval: { status: 'pending', kind: 'tool', ref: `credential:${CRED}`, taskId: 'node_report', idempotencyKey: 'login-key-1', reason: loginReason, requestedAt: date } };
    const h = harness(fixture('bot'), { handler: (url: string) => url === `/api/runs/${runId}` ? response(waiting) : undefined });
    start(h.fetch, { path: `/runs/${runId}` });
    const panel = () => el('decision-review-actions');
    await vi.waitFor(() => expect(panel().querySelectorAll('button')).toHaveLength(3));
    expect([...panel().querySelectorAll('button')].map(item => item.textContent)).toEqual(['允许', '只允许这一次', '拒绝']);
    expect(panel().querySelector('[data-action-decision="block"]')).toBeNull();
    expect(el('decision-review-grid').textContent).toContain('这个 Bot 想用「GitHub。工作号」登录 github.com');
    expect(el('decision-review-grid').textContent).not.toContain(`credential:${CRED}`);
    panel().querySelector<HTMLButtonElement>('[data-action-decision="once"]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/approve-action`)).toBe(true));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: 'login-key-1', decision: 'once' });
  });
});

describe('the sign-up card (§5.6)', () => {
  const signUpReason = '这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org\n密码由登录浏览器生成，存进你的「密码与登录」，Bot 和模型都看不到。批准只给这一次注册。';
  it('in the chat: names the site and username, says what a yes means, and offers only 批准 or 不批准', async () => {
    const view = waitingView();
    (view.tasks[0] as any).pendingAction = { kind: 'tool', ref: 'signup:signup.example.com', reason: signUpReason, idempotencyKey: 'login-key-1', step: '注册账号' };
    const h = harness(view, { owned: true, handler: (url: string, init: any) => init?.method === 'POST' && url === `/api/runs/${runId}/approve-action`
      ? response({ id: runId, status: 'running', actionApproval: { status: 'approved', idempotencyKey: 'login-key-1', decision: 'once' } }) : undefined });
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    expect(card()!.dataset.kind).toBe('sign-up');
    expect(card()!.querySelector('.decision-card-title')!.textContent).toBe('这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org');
    expect(card()!.textContent).toContain('接受网站的条款');
    expect(card()!.textContent).not.toContain('signup:');
    expect([...card()!.querySelectorAll('.decision-card-actions button')].map(item => item.textContent)).toEqual(['批准', '不批准']);
    card()!.querySelector<HTMLButtonElement>('[data-card-decision="once"]')!.click();
    await vi.waitFor(() => expect(el('conversation-status').textContent).toContain('已批准这一次注册'));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: 'login-key-1', decision: 'once' });
  });

  it('for a group: says the account is the group\'s and what the yes covers (§7.3)', async () => {
    const view = waitingView();
    (view.tasks[0] as any).pendingAction = { kind: 'tool', ref: 'signup:signup.example.com', reason: serverSignUpReason({ host: 'signup.example.com', username: 'bot-demo@example.org' }, undefined, '市场周报'), idempotencyKey: 'login-key-1', step: '注册账号' };
    start(harness(view, { owned: true }).fetch, { local: { 'aeeis.bot': ownedBot.id } });
    await ready();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    expect(card()!.querySelector('.decision-card-title')!.textContent).toBe('这个 Bot 想给「市场周报」群在 signup.example.com 注册账号 bot-demo@example.org');
    expect(card()!.textContent).toContain('存进这个群的「频道凭据」');
    expect(card()!.textContent).toContain('以后在这个群里直接用它');
    expect(card()!.textContent).not.toContain('你的「密码与登录」');
  });

  it('on the Run page: the same words, 批准 or 不批准', async () => {
    const waiting = { ...runFixture(), status: 'needs_approval', steps: [{ taskId: 'node_report', status: 'running' }],
      actionApproval: { status: 'pending', kind: 'tool', ref: 'signup:signup.example.com', taskId: 'node_report', idempotencyKey: 'signup-key-1', reason: signUpReason, requestedAt: date } };
    const h = harness(fixture('bot'), { handler: (url: string) => url === `/api/runs/${runId}` ? response(waiting) : undefined });
    start(h.fetch, { path: `/runs/${runId}` });
    const panel = () => el('decision-review-actions');
    await vi.waitFor(() => expect(panel().querySelectorAll('button')).toHaveLength(2));
    expect([...panel().querySelectorAll('button')].map(item => item.textContent)).toEqual(['批准', '不批准']);
    expect(el('decision-review-grid').textContent).toContain('这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org');
    panel().querySelector<HTMLButtonElement>('[data-action-decision="deny"]')!.click();
    await vi.waitFor(() => expect(h.posts.some(post => post.url === `/api/runs/${runId}/approve-action`)).toBe(true));
    expect(h.posts.find(post => post.url === `/api/runs/${runId}/approve-action`)?.body).toEqual({ idempotencyKey: 'signup-key-1', decision: 'deny' });
  });
});
