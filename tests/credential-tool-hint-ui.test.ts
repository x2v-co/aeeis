import { describe, expect, it, vi } from 'vitest';
import { dom, response, ownedBot, fixture, harness, start, doc, el, ready } from './support/conversations-ui.js';

/** Credential vault §6.1: a message naming a saved key or login gets an offer to bring the tool it needs, for that message only. */
const credential = (over: Record<string, unknown> = {}) => ({ id: `cred_${'a'.repeat(32)}`, label: 'GitHub 测试', kind: 'api_key', apiKey: { header: 'Authorization', bearer: true, changes: false }, origins: ['https://api.github.com'], auxiliaryHosts: [], status: 'active',
  policy: { bots: [], rooms: [], approval: 'first_use', blockedPaths: [] }, usernameHint: '', hasTotp: false, createdAt: '2026-12-17T08:00:00Z', updatedAt: '2026-12-17T08:00:00Z', ...over });
// The offers are for a chat that does not bring the browser: `ownBrowser` leaves the default, which does.
async function open(credentials: unknown[], tools = ['web-search', 'shell', 'browser'], group?: Record<string, unknown>, ownBrowser = false) {
  const view = fixture('bot');
  if (group) Object.assign(view.tasks[0]!, { roomId: 'room_a' });
  const h = harness(view, { owned: true, model: true, handler: (url: string) => url === '/api/credentials' ? response({ enabled: true, credentials })
    : url === '/api/rooms/room_a/credentials' ? response({ enabled: true, canManage: true, canApprove: true, archived: false, bots: [{ id: ownedBot.id, name: 'x' }], credentials: [], ...group })
    : url === '/api/tools' ? response({ tools: tools.map(id => ({ id })), defaultAllowedTools: ['web-search@1'] }) : undefined });
  start(h.fetch, { local: { 'aeeis.bot': ownedBot.id, ...(ownBrowser ? {} : { 'aeeis.own-bot-browser': 'off' }) } });
  await ready();
  await vi.waitFor(() => expect(el<HTMLInputElement>('allowed-tools').value).toBe('web-search@1'));
  return h;
}
const type = (text: string) => { const box = el<HTMLTextAreaElement>('conversation-text'); box.value = text; box.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
const hint = () => el('conversation-tool-hint');
const send = () => el('conversation-composer').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

describe('a message that needs a tool the chat does not give', () => {
  it('offers shell for a saved key by its name, sends it once, and forgets it', async () => {
    const h = await open([credential()]);
    type('用「github 测试」看看我的仓库列表');
    await vi.waitFor(() => expect(hint().hidden).toBe(false));
    expect(hint().textContent).toContain('用「GitHub 测试」要 shell');
    hint().querySelector('button')!.click();
    expect(hint().textContent).toContain('这次会带上 shell，只管下一条');
    expect(el('entry-defaults-text').textContent).toContain('shell');
    expect(el<HTMLInputElement>('allowed-tools').value).toBe('web-search@1');
    send();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(true));
    expect(h.posts.find(post => post.url.endsWith('/messages'))!.body.runOptions).toMatchObject({ allowedTools: ['web-search@1', 'shell'], planning: 'dag' });
    await vi.waitFor(() => expect(hint().hidden).toBe(true));
    expect(el('entry-defaults-text').textContent).not.toContain('shell');
  });

  it('sends only the usual tools when the offer is left alone or taken back', async () => {
    const h = await open([credential()]);
    type('用我存的 API Key 看看 rate limit');
    await vi.waitFor(() => expect(hint().hidden).toBe(false));
    hint().querySelector('button')!.click();
    [...hint().querySelectorAll('button')].find(button => button.textContent === '不带了')!.click();
    expect(hint().textContent).toContain('这次带上 shell');
    send();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(true));
    expect(h.posts.find(post => post.url.endsWith('/messages'))!.body.runOptions.allowedTools).toEqual(['web-search@1']);
  });

  it('offers the browser for a saved login by its site', async () => {
    await open([credential({ kind: 'login', apiKey: undefined, label: '工作号', origins: ['https://cn.toolkit.fun'] })]);
    type('登录 cn.toolkit.fun 看看余额');
    await vi.waitFor(() => expect(hint().textContent).toContain('用「工作号」要 browser'));
  });

  it.each([
    ['nothing saved is named', [credential()], undefined, '写一段周报，说说本周进展'],
    ['another Bot may use it, not this one', [credential({ policy: { bots: ['bot_other'], rooms: [], approval: 'first_use', blockedPaths: [] } })], undefined, '用 GitHub 测试'],
    ['it is frozen', [credential({ status: 'frozen' })], undefined, '用 GitHub 测试'],
    ['the server has no shell to offer', [credential()], ['web-search'], '用 GitHub 测试'],
  ] as const)('says nothing when %s', async (_name, credentials, tools, text) => {
    const h = await open([...credentials], tools ? [...tools] : undefined);
    type(text);
    await vi.waitFor(() => expect(h.fetch.mock.calls.some((call: any[]) => String(call[0]).endsWith('/api/credentials'))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 50));
    type(`${text}。`);
    expect(hint().hidden).toBe(true);
  });

  it('says nothing once the tool is in the Settings list', async () => {
    await open([credential()]);
    type('用 GitHub 测试');
    await vi.waitFor(() => expect(hint().hidden).toBe(false));
    const tools = el<HTMLInputElement>('allowed-tools'); tools.value = 'web-search@1, shell@3'; tools.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(hint().hidden).toBe(true);
    expect(doc().querySelectorAll('#conversation-tool-hint button')).toHaveLength(0);
  });

  const target = (id: string) => { const select = el<HTMLSelectElement>('conversation-target'); select.value = id; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
  const asked = (h: Awaited<ReturnType<typeof open>>, url: string) => h.fetch.mock.calls.filter((call: any[]) => String(call[0]).endsWith(url)).length;
  const shared = (over: Record<string, unknown> = {}) => credential({ id: `cred_${'b'.repeat(32)}`, label: '群 GitHub', ...over });

  it('offers the tool for a key of the group the task came from, by that key’s name (§7.2)', async () => {
    // One's own key has the same host, and is not opened to the group: the Run could not use it.
    const h = await open([credential()], undefined, { credentials: [shared()] });
    // The words first, then the task.
    target('__new');
    type('GET https://api.github.com/user');
    await vi.waitFor(() => expect(hint().textContent).toContain('用「GitHub 测试」要 shell'));
    expect(asked(h, '/rooms/room_a/credentials')).toBe(0);
    target('task_a');
    await vi.waitFor(() => expect(hint().textContent).toContain('用「群 GitHub」要 shell'));
    expect(hint().textContent).not.toContain('GitHub 测试');
    type('GET https://api.github.com/user 。');
    expect(asked(h, '/rooms/room_a/credentials')).toBe(1);
    hint().querySelector('button')!.click();
    send();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(true));
    expect(h.posts.find(post => post.url.endsWith('/messages'))!.body).toMatchObject({ taskIds: ['task_a'], runOptions: { allowedTools: ['web-search@1', 'shell'] } });
  });

  it('offers the browser for a login of the group, and a key of one’s own opened to it', async () => {
    await open([credential({ policy: { bots: [], rooms: ['room_a'], approval: 'first_use', blockedPaths: [] } })], undefined, { credentials: [shared({ kind: 'login', apiKey: undefined, label: '群账号', origins: ['https://cn.toolkit.fun'] })] });
    target('task_a');
    type('登录 cn.toolkit.fun，再用 GitHub 测试');
    await vi.waitFor(() => expect(hint().textContent).toContain('用「群账号」要 browser'));
    await vi.waitFor(() => expect(hint().textContent).toContain('用「GitHub 测试」要 shell'));
  });

  it.each([
    ['one’s own key is not opened to the group', [credential()], {}],
    ['the group is archived', [], { archived: true, credentials: [shared()] }],
    ['the Bot is not among the group owner’s Bots in it', [], { bots: [{ id: 'bot_other', name: 'x' }], credentials: [shared()] }],
  ] as const)('says nothing for a group’s task when %s', async (_name, own, group) => {
    const h = await open([...own], undefined, group);
    target('task_a');
    type('GET https://api.github.com/user');
    await vi.waitFor(() => { expect(asked(h, '/rooms/room_a/credentials')).toBe(1); expect(asked(h, '/api/credentials')).toBeGreaterThan(0); });
    await new Promise(resolve => setTimeout(resolve, 50));
    type('GET https://api.github.com/user 。');
    expect(hint().hidden).toBe(true);
  });

  it.each([
    '在 https://toolkit.fun 注册一个测试账号，用户名 bot-demo@example.org',
    '去 example.com 注册一下',
    '帮我申请注册 Example 的帐号',
    'Sign up for example.com with bot@example.org',
    'Create an account on example.com',
  ])('offers the browser to sign up for an account, with nothing saved yet: %s (§5.6)', async text => {
    const h = await open([]);
    type(text);
    await vi.waitFor(() => expect(hint().textContent).toContain('注册账号要 browser，这个对话现在没给。'));
    hint().querySelector('button')!.click();
    send();
    await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(true));
    expect(h.posts.find(post => post.url.endsWith('/messages'))!.body.runOptions.allowedTools).toEqual(['web-search@1', 'browser']);
  });

  it.each(['统计 example.com 的注册用户数', '查一下这家公司的注册资本和账户情况', '不要注册账号，只看 example.com', '写一段注册流程的说明'])('does not take this for a sign-up: %s', async text => {
    const h = await open([]);
    type(text);
    await vi.waitFor(() => expect(asked(h, '/api/credentials')).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 50));
    type(`${text}。`);
    expect(hint().hidden).toBe(true);
  });

  it('offers it once when a saved login is named too, and not when the browser is already given', async () => {
    await open([credential({ kind: 'login', apiKey: undefined, label: '工作号', origins: ['https://example.com'] })]);
    type('在 example.com 再注册一个账号');
    await vi.waitFor(() => expect(hint().textContent).toContain('用「工作号」要 browser'));
    expect(hint().querySelectorAll('button')).toHaveLength(1);
    const tools = el<HTMLInputElement>('allowed-tools'); tools.value = 'web-search@1, browser@3'; tools.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(hint().hidden).toBe(true);
  });

  it('offers it for a group’s task only while the Bot could sign up there (§7.3)', async () => {
    const words = '在 example.com 注册一个账号';
    await open([], undefined, {});
    target('task_a');
    type(words);
    await vi.waitFor(() => expect(hint().textContent).toContain('注册账号要 browser'));
    for (const group of [{ archived: true }, { bots: [{ id: 'bot_other', name: 'x' }] }, { enabled: false }]) {
      const h = await open([], undefined, group);
      target('task_a');
      type(words);
      await vi.waitFor(() => { expect(asked(h, '/rooms/room_a/credentials')).toBe(1); expect(asked(h, '/api/credentials')).toBeGreaterThan(0); });
      await new Promise(resolve => setTimeout(resolve, 50));
      type(`${words}。`);
      expect(hint().hidden).toBe(true);
    }
  });
});

describe('one’s own Bot brings the browser on every task', () => {
  const sent = async (h: Awaited<ReturnType<typeof open>>) => { send(); await vi.waitFor(() => expect(h.posts.some(post => post.url.endsWith('/messages'))).toBe(true)); return h.posts.find(post => post.url.endsWith('/messages'))!.body; };
  const box = () => el<HTMLInputElement>('own-bot-browser');

  it('sends it apart from the chosen tools, says so, and makes no offer of it', async () => {
    const h = await open([], undefined, undefined, true);
    expect(box().checked).toBe(true); expect(box().parentElement!.hidden).toBe(false);
    expect(el('entry-defaults-text').textContent).toContain('工具：web-search@1、browser');
    type('在 example.com 注册一个账号');
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(hint().hidden).toBe(true);
    const body = await sent(h);
    expect(body).toMatchObject({ defaultTools: ['browser'], runOptions: { allowedTools: ['web-search@1'], planning: 'dag' } });
    // Routines keep the server's own defaults.
    expect(el<HTMLInputElement>('routine-tools').value).toBe('web-search@1');
  });

  it('can be turned off, and the choice is kept', async () => {
    const h = await open([], undefined, undefined, true);
    box().checked = false; box().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(dom.window.localStorage.getItem('aeeis.own-bot-browser')).toBe('off');
    expect(el('entry-defaults-text').textContent).not.toContain('browser');
    type('填一下 example.com 的表单');
    expect(await sent(h)).not.toHaveProperty('defaultTools');
  });

  it.each([['the tool list was cleared', ''], ['the browser was chosen by hand', 'web-search@1, browser@3']])('adds nothing when %s', async (_name, value) => {
    const h = await open([], undefined, undefined, true);
    const tools = el<HTMLInputElement>('allowed-tools'); tools.value = value; tools.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    type('填一下 example.com 的表单');
    expect(await sent(h)).not.toHaveProperty('defaultTools');
  });

  it('is not shown or sent where the server has no browser', async () => {
    const h = await open([], ['web-search'], undefined, true);
    expect(box().parentElement!.hidden).toBe(true);
    type('填一下 example.com 的表单');
    expect(await sent(h)).not.toHaveProperty('defaultTools');
  });
});
