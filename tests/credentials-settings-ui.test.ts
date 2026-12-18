import { describe, expect, it, vi } from 'vitest';
import { response, date, harness, start, doc, el, dom, ownedBot, intervals } from './support/conversations-ui.js';

/**
 * Stage 6a-3b (credential vault §10): Settings → 密码与登录 lists my saved logins without ever showing a password, and
 * adds, edits, re-keys, clears the saved login of, and deletes them, with recent uses and the grants I can revoke.
 */
const ID = `cred_${'a'.repeat(32)}`;
const GRANT = `cgr_${'b'.repeat(32)}`;
const SECRET = 'hunter2-not-shown';
const login = (over: Record<string, unknown> = {}) => ({
  id: ID, label: 'GitHub 工作号', kind: 'web_login', origins: ['https://github.com'], auxiliaryHosts: [], status: 'active',
  policy: { bots: [], rooms: [], approval: 'first_use', blockedPaths: [] }, usernameHint: 'l••••@x••.co', hasTotp: true,
  createdAt: date, updatedAt: date, lastUsedAt: date, createdBy: 'owner', ...over,
});

interface Call { method: string; url: string; body?: any }
function open(options: { page?: unknown; confirm?: () => boolean; answer?: (call: Call) => unknown; bots?: Promise<unknown> } = {}) {
  const calls: Call[] = [];
  let listed = [login()];
  const h = harness(undefined, { owned: true, handler: (url: string, init: any) => {
    // A test can hold the Bot list back until the logins are on the page.
    if (options.bots && url === '/api/bots' && (init?.method ?? 'GET') === 'GET') return options.bots.then(() => response([ownedBot]));
    if (!String(url).startsWith('/api/credentials')) return undefined;
    const call = { method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const custom = options.answer?.(call);
    if (custom) return custom;
    if (url === '/api/credentials' && call.method === 'GET') return response(options.page ?? { enabled: true, credentials: listed });
    if (url === '/api/credentials' && call.method === 'POST') { listed = [...listed, login({ id: `cred_${'c'.repeat(32)}`, label: call.body.label })]; return response(listed.at(-1), 201); }
    if (url === `/api/credentials/${ID}/grants`) return response({ grants: [
      { id: GRANT, botId: 'bot_00000001', roomId: null, scope: 'lasting', grantedAt: date },
      { id: `cgr_${'d'.repeat(32)}`, botId: 'bot_00000001', roomId: null, scope: 'lasting', grantedAt: date, revokedAt: date },
    ] });
    if (url.startsWith(`/api/credentials/${ID}/uses`)) return response({ uses: [
      { action: 'fill', actor: 'bot:bot_00000001', botId: 'bot_00000001', field: 'password', origin: 'https://github.com', outcome: 'ok', at: date },
      { action: 'path_denied', actor: 'bot:bot_00000001', botId: 'bot_00000001', origin: 'https://github.com', outcome: 'denied', reason: '设置页不让进', at: date },
      { action: 'update', actor: 'owner', outcome: 'ok', reason: '清掉了登录态', at: date },
      { action: 'grant', actor: 'owner', runId: 'run-1', botId: 'bot_00000001', outcome: 'ok', at: date },
      { action: 'revoke', actor: 'owner', botId: 'bot_00000001', outcome: 'ok', at: date },
    ] });
    if (call.method === 'DELETE') return { ok: true, status: 204, text: async () => '' };
    if (call.method === 'PUT') return response(login(call.body.label ? { label: call.body.label } : {}));
    return undefined;
  } });
  start(h.fetch, { local: { 'aeeis.settings-tab': 'logins' }, setup: window => { window.confirm = vi.fn(options.confirm ?? (() => true)); } });
  return { calls, h };
}
const panel = () => el('credentials-panel');
const row = () => panel().querySelector<HTMLElement>(`[data-credential="${ID}"]`)!;
const button = (text: string, root: ParentNode = row()) => {
  const found = [...root.querySelectorAll('button')].find(item => item.textContent === text);
  expect(found, text).toBeDefined();
  return found as HTMLButtonElement;
};
const status = () => panel().querySelector('[role="status"]')!.textContent;
const set = (root: ParentNode, name: string, value: string) => {
  const input = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  input.value = value;
};
const send = (form: HTMLFormElement) => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
async function listed() { await vi.waitFor(() => expect(row()).not.toBeNull()); }

describe('Settings → 密码与登录', () => {
  it('sits in its own tab and says so when the vault is off', async () => {
    open({ page: { enabled: false, reason: '没配加密密钥', credentials: [] } });
    expect(doc().querySelector('[data-settings-tab-button="logins"]')!.textContent).toBe('密码与登录');
    expect(el('settings-logins').closest<HTMLElement>('[data-settings-tab]')!.hidden).toBe(false);
    await vi.waitFor(() => expect(panel().textContent).toContain('密码库没开：没配加密密钥'));
    expect(panel().querySelector('form')).toBeNull();
  });

  it('lists a login with its sites, masked username and tags, and no password anywhere', async () => {
    open();
    await listed();
    expect(row().textContent).toContain('GitHub 工作号');
    expect(row().textContent).toContain('github.com');
    expect(row().textContent).toContain('用户名 l••••@x••.co');
    expect(row().textContent).toContain('有两步验证');
    expect([...row().querySelectorAll('.member-actions button')].map(item => item.textContent)).toEqual(['改', '换密码', '允许记录', '最近使用', '清掉登录态', '删除']);
    expect(panel().querySelectorAll('input[type="password"]').length).toBeGreaterThan(0);
    for (const input of panel().querySelectorAll<HTMLInputElement>('input')) expect(input.value).not.toBe(SECRET);
  });

  it('keeps a frozen login to reading and deleting', async () => {
    open({ page: { enabled: true, credentials: [login({ status: 'frozen' })] } });
    await listed();
    expect(row().textContent).toContain('已冻结');
    expect([...row().querySelectorAll('.member-actions button')].map(item => item.textContent)).toEqual(['允许记录', '最近使用', '删除']);
  });

  it('adds a login, turning a bare host into an origin and emptying the password box once kept', async () => {
    const { calls } = open();
    await listed();
    const form = panel().querySelector<HTMLFormElement>('.credential-add form')!;
    set(form, 'label', 'Linear');
    set(form, 'origins', 'linear.app');
    set(form, 'username', 'bot@example.com');
    set(form, 'password', SECRET);
    form.querySelector<HTMLSelectElement>('select[name="approval"]')!.value = 'each_run';
    send(form);
    await vi.waitFor(() => expect(status()).toContain('存下了'));
    expect(calls.find(call => call.method === 'POST')!.body).toEqual({ label: 'Linear', origins: ['https://linear.app'], username: 'bot@example.com', password: SECRET, policy: { approval: 'each_run' } });
    expect(panel().textContent).toContain('Linear');
    expect(panel().textContent).not.toContain(SECRET);
  });

  it('asks about spaces at the ends of a password, and resends only when confirmed', async () => {
    let refused = 0;
    const edge = (call: Call) => call.method === 'POST' && !call.body.confirmEdgeSpaces
      ? (refused += 1, response({ error: '密码开头或结尾有空格', code: 'edge_spaces' }, 400)) : undefined;
    const { calls } = open({ answer: edge });
    await listed();
    const form = panel().querySelector<HTMLFormElement>('.credential-add form')!;
    set(form, 'label', 'Linear'); set(form, 'origins', 'https://linear.app/team'); set(form, 'username', 'bot'); set(form, 'password', ` ${SECRET}`);
    send(form);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'POST')).toHaveLength(2));
    expect(dom.window.confirm).toHaveBeenCalledTimes(1);
    expect(refused).toBe(1);
    expect(calls.filter(call => call.method === 'POST')[1]!.body).toMatchObject({ origins: ['https://linear.app'], password: ` ${SECRET}`, confirmEdgeSpaces: true });
  });

  it('stops at the spaces question when it is turned down', async () => {
    const { calls } = open({ confirm: () => false, answer: call => call.method === 'POST' ? response({ error: '密码开头或结尾有空格', code: 'edge_spaces' }, 400) : undefined });
    await listed();
    const form = panel().querySelector<HTMLFormElement>('.credential-add form')!;
    set(form, 'label', 'Linear'); set(form, 'origins', 'linear.app'); set(form, 'username', 'bot'); set(form, 'password', `${SECRET} `);
    send(form);
    await vi.waitFor(() => expect(dom.window.confirm).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(status()).toBe('');
  });

  it('edits the name, sites and asking', async () => {
    const { calls } = open();
    await listed();
    button('改').click();
    const form = row().querySelector<HTMLFormElement>('form')!;
    set(form, 'label', 'GitHub 个人号');
    set(form, 'origins', 'github.com gist.github.com');
    form.querySelector<HTMLSelectElement>('select[name="approval"]')!.value = 'auto';
    send(form);
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    expect(calls.find(call => call.method === 'PUT')).toEqual({ method: 'PUT', url: `/api/credentials/${ID}`, body: { label: 'GitHub 个人号', origins: ['https://github.com', 'https://gist.github.com'], policy: { approval: 'auto' } } });
  });

  it('offers the groups I am in, keeps one I left, sends groups only when ticked, and names the group of a grant (§7, 6b)', async () => {
    const ROOM = 'room_market', GONE = 'room_gone';
    const { calls } = open({
      page: { enabled: true, credentials: [login({ policy: { bots: [], rooms: [GONE], approval: 'first_use', blockedPaths: [] } })] },
      answer: call => call.url === '/api/credentials/rooms' ? response({ rooms: [{ id: ROOM, title: '市场周报' }] })
        : call.url === `/api/credentials/${ID}/grants` ? response({ grants: [{ id: GRANT, botId: 'bot_00000001', roomId: ROOM, scope: 'lasting', grantedAt: date }] }) : undefined,
    });
    await listed();
    expect(row().textContent).toContain('也在 1 个群里用');
    await vi.waitFor(() => expect(panel().querySelector(`.credential-add input[type="checkbox"][value="${ROOM}"]`)).not.toBeNull());
    button('改').click();
    const form = row().querySelector<HTMLFormElement>('form')!;
    const box = (id: string) => form.querySelector<HTMLInputElement>(`.credential-rooms input[value="${id}"]`)!;
    expect(box(ROOM).checked).toBe(false);
    expect(box(GONE).checked).toBe(true);
    expect(box(GONE).closest('label')!.textContent).toContain('你已不在的群');
    expect(form.querySelector('.credential-rooms')!.textContent).toContain('群里的人看得到结果，看不到值，也看不到用户名');
    set(form, 'label', '只改名字');
    send(form);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find(call => call.method === 'PUT')!.body.policy).toEqual({ approval: 'first_use' });
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    button('改').click();
    const again = row().querySelector<HTMLFormElement>('form')!;
    const tick = (id: string, on: boolean) => { const input = again.querySelector<HTMLInputElement>(`.credential-rooms input[value="${id}"]`)!; input.checked = on; input.dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
    tick(ROOM, true); tick(GONE, false);
    send(again);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'PUT')).toHaveLength(2));
    expect(calls.filter(call => call.method === 'PUT')[1]!.body.policy).toEqual({ rooms: [ROOM], approval: 'first_use' });
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    button('允许记录').click();
    await vi.waitFor(() => expect(row().textContent).toContain('在「市场周报」群里以后都能用'));
  });

  it('keeps a login\'s Bots unless one is ticked or unticked, and offers Bots that arrive later', async () => {
    const { calls } = open({ page: { enabled: true, credentials: [login({ policy: { bots: [ownedBot.id], rooms: [], approval: 'first_use', blockedPaths: [] } })] } });
    await listed();
    // The add form was drawn with the list; the Bot checkbox joins it once the Bots are read.
    await vi.waitFor(() => expect(panel().querySelector(`.credential-add input[type="checkbox"][value="${ownedBot.id}"]`)).not.toBeNull());
    button('改').click();
    let form = row().querySelector<HTMLFormElement>('form')!;
    const check = () => form.querySelector<HTMLInputElement>(`input[type="checkbox"][value="${ownedBot.id}"]`)!;
    expect(check().checked).toBe(true);
    set(form, 'label', '只改名字');
    send(form);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1));
    expect(calls.find(call => call.method === 'PUT')!.body.policy).toEqual({ approval: 'first_use' });
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    button('改').click();
    form = row().querySelector<HTMLFormElement>('form')!;
    check().checked = false;
    check().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    send(form);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'PUT')).toHaveLength(2));
    expect(calls.filter(call => call.method === 'PUT')[1]!.body.policy).toEqual({ bots: [], approval: 'first_use' });
  });

  it('fills the Bots into forms and tags already on the page when the Bot list comes late', async () => {
    let release!: () => void;
    const bots = new Promise<void>(resolve => { release = resolve; });
    open({ bots, page: { enabled: true, credentials: [login({ policy: { bots: [ownedBot.id], rooms: [], approval: 'first_use', blockedPaths: [] } })] } });
    await listed();
    const adderForm = panel().querySelector<HTMLFormElement>('.credential-add form')!;
    set(adderForm, 'label', '打到一半');
    expect(row().textContent).toContain(`只给 ${ownedBot.id}`);
    expect(adderForm.querySelector('.credential-bots')!.hasAttribute('hidden')).toBe(true);
    release();
    await vi.waitFor(() => expect(row().textContent).toContain(`只给 ${ownedBot.name}`));
    expect(panel().querySelector<HTMLFormElement>('.credential-add form')).toBe(adderForm);
    expect(adderForm.querySelector<HTMLInputElement>('input[name="label"]')!.value).toBe('打到一半');
    expect(adderForm.querySelector(`input[type="checkbox"][value="${ownedBot.id}"]`)).not.toBeNull();
    expect(adderForm.querySelector('.credential-bots')!.hasAttribute('hidden')).toBe(false);
  });

  it('leaves the rows alone on a poll that brings the same Bots', async () => {
    const { h } = open();
    await listed();
    await vi.waitFor(() => expect(panel().querySelector(`.credential-add input[type="checkbox"][value="${ownedBot.id}"]`)).not.toBeNull());
    const before = row();
    const bots = () => h.fetch.mock.calls.filter((call: any) => call[0] === '/api/bots' && (call[1]?.method ?? 'GET') === 'GET').length;
    const seen = bots();
    // Run the page's 2-second poll by hand.
    const poll = intervals.find(item => item.ms === 2000)!;
    poll.callback();
    await vi.waitFor(() => expect(bots()).toBeGreaterThan(seen));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(row()).toBe(before);
  });

  it('stops offering a Bot that is removed while a form is open', async () => {
    const { h } = open();
    await listed();
    await vi.waitFor(() => expect(panel().querySelector(`.credential-add input[type="checkbox"][value="${ownedBot.id}"]`)).not.toBeNull());
    button('改').click();
    expect(row().querySelector(`form input[type="checkbox"][value="${ownedBot.id}"]`)).not.toBeNull();
    // Removing the Bot from the roster goes through removeOwnedBot, which asks first (confirm answers yes here).
    // Remove it the way the roster does: open its chat, then 移除 on its profile (confirm answers yes here).
    await vi.waitFor(() => expect([...el('chats').querySelectorAll('button')].some(item => item.textContent?.includes(ownedBot.name))).toBe(true));
    [...el('chats').querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(ownedBot.name))!.click();
    await vi.waitFor(() => expect(dom.window.localStorage.getItem('aeeis.bot')).toBe(ownedBot.id));
    el<HTMLButtonElement>('bot-profile-remove').click();
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(call => call[0] === `/api/bots/${ownedBot.id}` && call[1]?.method === 'DELETE')).toBe(true));
    await vi.waitFor(() => expect(row().querySelector(`form input[type="checkbox"][value="${ownedBot.id}"]`)).toBeNull());
    expect(panel().querySelector(`.credential-add input[type="checkbox"][value="${ownedBot.id}"]`)).toBeNull();
  });

  it('keeps what is typed in the add form while a row is opened', async () => {
    open();
    await listed();
    const form = panel().querySelector<HTMLFormElement>('.credential-add form')!;
    set(form, 'label', '还没存');
    button('最近使用').click();
    expect(panel().querySelector<HTMLFormElement>('.credential-add form')).toBe(form);
    expect(form.querySelector<HTMLInputElement>('input[name="label"]')!.value).toBe('还没存');
  });

  it('says an action went through when the list cannot be read again', async () => {
    let deleted = false;
    open({ answer: call => {
      if (call.method === 'DELETE') { deleted = true; return undefined; }
      return deleted && call.method === 'GET' && call.url === '/api/credentials' ? response({ error: '服务忙' }, 503) : undefined;
    } });
    await listed();
    button('删除').click();
    await vi.waitFor(() => expect(panel().textContent).toContain('读不到密码与登录'));
    expect(panel().textContent).toContain('删了「GitHub 工作号」');
  });

  it('changes the password alone, or drops the 2FA key', async () => {
    const { calls } = open();
    await listed();
    button('换密码').click();
    let form = row().querySelector<HTMLFormElement>('form')!;
    send(form);
    expect(status()).toBe('什么都没填，没换。');
    set(form, 'password', SECRET);
    send(form);
    await vi.waitFor(() => expect(status()).toBe('换好了。'));
    expect(calls.filter(call => call.method === 'PUT').at(-1)!.body).toEqual({ password: SECRET });
    button('换密码').click();
    form = row().querySelector<HTMLFormElement>('form')!;
    const drop = [...form.querySelectorAll('label')].find(label => label.textContent?.includes('去掉两步验证密钥'))!.querySelector('input')!;
    drop.checked = true;
    send(form);
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'PUT')).toHaveLength(2));
    expect(calls.filter(call => call.method === 'PUT').at(-1)!.body).toEqual({ totp: null });
  });

  it('shows live grants only and revokes one', async () => {
    const { calls } = open();
    await listed();
    button('允许记录').click();
    await vi.waitFor(() => expect(row().querySelectorAll('[data-grant]')).toHaveLength(1));
    expect(row().querySelector('[data-grant]')!.textContent).toContain('以后都能用');
    button('撤回', row().querySelector('[data-grant]')!).click();
    await vi.waitFor(() => expect(calls.some(call => call.method === 'DELETE')).toBe(true));
    expect(calls.find(call => call.method === 'DELETE')!.url).toBe(`/api/credentials/${ID}/grants/${GRANT}`);
    await vi.waitFor(() => expect(status()).toContain('撤回了'));
  });

  it('lists recent uses and marks the refused ones', async () => {
    const { calls } = open();
    await listed();
    button('最近使用').click();
    await vi.waitFor(() => expect(row().querySelectorAll('.credential-uses li')).toHaveLength(5));
    expect(calls.some(call => call.url === `/api/credentials/${ID}/uses?limit=30`)).toBe(true);
    const [filled, denied, cleared, granted, revoked] = [...row().querySelectorAll('.credential-uses li')];
    expect(revoked!.textContent).toMatch(/你撤回了 阿研 的允许$/);
    // The owner gave the permission; the Bot only received it.
    expect(granted!.textContent).toMatch(/你允许 阿研 用$/);
    expect(filled!.textContent).toContain('阿研填了密码');
    expect(cleared!.textContent).toMatch(/你清掉了登录态$/);
    expect(filled!.textContent).toContain('填了密码（github.com）');
    expect(filled!.classList.contains('credential-use-denied')).toBe(false);
    expect(denied!.textContent).toContain('挡住了一个页面（github.com）：设置页不让进');
    expect(denied!.classList.contains('credential-use-denied')).toBe(true);
  });

  it('shows a Bot\'s sign-up: who made it, a weak password, 留下 for one nobody confirmed, 加上 for a site it ended on (§5.6)', async () => {
    const unconfirmedAt = new Date(Date.now() - 3 * 86_400_000 - 60_000).toISOString();
    const signedUp = login({ status: 'unconfirmed', createdBy: { kind: 'bot', botId: ownedBot.id, runId: 'run-1' }, weakPassword: true, unconfirmedAt, suggestedOrigins: ['https://auth.example-id.com'] });
    let after = signedUp;
    const { calls } = open({ page: { enabled: true, credentials: [signedUp] }, answer: call => {
      if (call.url === '/api/credentials' && call.method === 'GET') return response({ enabled: true, credentials: [after] });
      if (call.method !== 'POST') return undefined;
      after = call.url.endsWith('/keep') ? { ...after, status: 'active', unconfirmedAt: undefined } : { ...after, suggestedOrigins: undefined, origins: [...after.origins, 'https://auth.example-id.com'] };
      return response(after);
    } });
    await listed();
    await vi.waitFor(() => expect(row().textContent).toContain('阿研 注册的'));
    expect(row().textContent).toContain('没确认注册成功');
    expect(row().textContent).toContain('密码较弱');
    expect(row().textContent).toContain('27 天内不决定会自动删掉');
    expect(row().textContent).toContain('注册时最后到了 auth.example-id.com，它不在这个账号的网站里。');
    expect([...row().querySelectorAll('.member-actions button')].map(item => item.textContent)).toEqual(['留下', '改', '换密码', '允许记录', '最近使用', '清掉登录态', '删除']);

    button('加上').click();
    await vi.waitFor(() => expect(status()).toContain('把 auth.example-id.com 加到「GitHub 工作号」上了'));
    expect(calls.find(call => call.url.endsWith('/origins'))).toMatchObject({ method: 'POST', url: `/api/credentials/${ID}/origins`, body: { origin: 'https://auth.example-id.com' } });
    await vi.waitFor(() => expect(row().textContent).not.toContain('注册时最后到了'));

    button('留下').click();
    await vi.waitFor(() => expect(status()).toContain('留下了「GitHub 工作号」，现在可以用了'));
    expect(calls.find(call => call.url.endsWith('/keep'))).toMatchObject({ method: 'POST', url: `/api/credentials/${ID}/keep` });
    await vi.waitFor(() => expect(row().textContent).not.toContain('没确认注册成功'));
    expect([...row().querySelectorAll('.member-actions button')].map(item => item.textContent)).not.toContain('留下');
  });

  it('opens this tab from a push link, on a fresh page and on one already open', async () => {
    const h = harness(undefined, { owned: true, handler: (url: string) => url === '/api/credentials' ? response({ enabled: true, credentials: [login()] }) : undefined });
    start(h.fetch, { path: '/#settings=logins', local: { 'aeeis.settings-tab': 'account' } });
    const logins = () => doc().querySelector<HTMLElement>('[data-settings-tab="logins"]')!;
    await vi.waitFor(() => expect(logins().hidden).toBe(false));
    expect(dom.window.location.hash).toBe('');
    doc().querySelector<HTMLButtonElement>('[data-settings-tab-button="members"]')!.click();
    expect(logins().hidden).toBe(true);
    dom.window.location.hash = '#settings=logins';
    await vi.waitFor(() => expect(logins().hidden).toBe(false));
  });

  it('clears the saved login', async () => {
    const { calls } = open();
    await listed();
    button('清掉登录态').click();
    await vi.waitFor(() => expect(status()).toContain('清掉了「GitHub 工作号」的登录态'));
    expect(calls.find(call => call.method === 'DELETE')!.url).toBe(`/api/credentials/${ID}/session`);
  });

  it('deletes only after the confirm', async () => {
    let yes = false;
    const { calls } = open({ confirm: () => yes });
    await listed();
    button('删除').click();
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
    yes = true;
    button('删除').click();
    await vi.waitFor(() => expect(status()).toContain('删了「GitHub 工作号」'));
    expect(calls.find(call => call.method === 'DELETE')!.url).toBe(`/api/credentials/${ID}`);
  });
});

describe('API keys in Settings (§6, §10)', () => {
  const apiKey = (over: Record<string, unknown> = {}) => login({ label: 'GitHub 只读', kind: 'api_key', origins: ['https://api.github.com'], usernameHint: '', hasTotp: false, apiKey: { header: 'Authorization', bearer: true, changes: false }, ...over });
  const adder = () => panel().querySelector<HTMLElement>('[data-credential-add="api-key"]')!;

  it('adds one that only reads unless the box is ticked, and never shows the value again', async () => {
    const { calls } = open();
    await listed();
    const form = adder().querySelector('form')!;
    set(form, 'label', 'Linear'); set(form, 'origin', 'api.linear.app'); set(form, 'value', SECRET);
    const header = form.querySelector<HTMLSelectElement>('select[name="header"]')!;
    const own = form.querySelector<HTMLInputElement>('input[name="headerName"]')!;
    expect(own.closest('label')!.hidden).toBe(true);
    header.value = 'other'; header.dispatchEvent(new dom.window.Event('change'));
    expect(own.closest('label')!.hidden).toBe(false);
    own.value = 'Authorization';
    expect(form.querySelector<HTMLInputElement>('input[name="value"]')!.type).toBe('password');
    send(form);
    await vi.waitFor(() => expect(status()).toContain('存下了'));
    expect(calls.find(call => call.method === 'POST')!.body).toEqual({ kind: 'api_key', label: 'Linear', origin: 'https://api.linear.app', value: SECRET, header: 'Authorization', bearer: false, changes: false, passTypes: [], policy: { approval: 'first_use' } });
    expect(panel().innerHTML).not.toContain(SECRET);
    expect(adder().querySelector<HTMLInputElement>('input[name="value"]')!.value).toBe('');
  });

  it('lists one as a key with what it may do, without the actions of a login, and edits it', async () => {
    const { calls } = open({ page: { enabled: true, credentials: [apiKey()] } });
    await listed();
    expect(row().textContent).toContain('API Key'); expect(row().textContent).toContain('只读');
    expect([...row().querySelectorAll('.member-actions button')].map(item => item.textContent)).toEqual(['改', '允许记录', '最近使用', '删除']);
    button('改').click();
    const form = row().querySelector('form')!;
    form.querySelector<HTMLInputElement>('input[name="changes"]')!.checked = true;
    send(form);
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    expect(calls.find(call => call.method === 'PUT')!.body).toEqual({ label: 'GitHub 只读', origin: 'https://api.github.com', header: 'Authorization', bearer: true, changes: true, passTypes: [], policy: { approval: 'first_use' } });
  });

  it('turns on git for the repos written, with types passed as they are, and says what is not hidden (§6.2)', async () => {
    const { calls } = open();
    await listed();
    const form = adder().querySelector('form')!;
    set(form, 'label', 'GitHub'); set(form, 'origin', 'api.github.com'); set(form, 'value', SECRET);
    const gitBox = form.querySelector<HTMLInputElement>('input[name="git"]')!;
    const repos = form.querySelector<HTMLTextAreaElement>('textarea[name="gitRepos"]')!;
    expect(repos.closest('label')!.hidden).toBe(true);
    gitBox.checked = true; gitBox.dispatchEvent(new dom.window.Event('change'));
    expect(repos.closest('label')!.hidden).toBe(false);
    expect(form.textContent).toContain('仓库内容原样给 Bot，不做抹除');
    repos.value = 'x2v-co/aeeis\nhttps://github.com/x2v-co/site.git, x2v-co/aeeis';
    set(form, 'passTypes', 'Application/PDF, image/png');
    send(form);
    await vi.waitFor(() => expect(status()).toContain('存下了'));
    expect(calls.find(call => call.method === 'POST')!.body).toMatchObject({ git: { repos: ['x2v-co/aeeis', 'x2v-co/site'] }, passTypes: ['application/pdf', 'image/png'] });
  });

  it('shows a key’s repos, and turns git off with null', async () => {
    const { calls } = open({ page: { enabled: true, credentials: [apiKey({ apiKey: { header: 'Authorization', bearer: true, changes: false, git: { host: 'https://github.com', repos: ['x2v-co/aeeis'], username: 'x-access-token' } } })] } });
    await listed();
    expect(row().textContent).toContain('git：1 个仓库');
    expect(row().textContent).toContain('git github.com：x2v-co/aeeis');
    button('改').click();
    const form = row().querySelector('form')!;
    expect(form.querySelector<HTMLTextAreaElement>('textarea[name="gitRepos"]')!.value).toBe('x2v-co/aeeis');
    expect(form.querySelector<HTMLInputElement>('input[name="gitHost"]')!.value).toBe('github.com');
    const gitBox = form.querySelector<HTMLInputElement>('input[name="git"]')!;
    gitBox.checked = false; gitBox.dispatchEvent(new dom.window.Event('change'));
    send(form);
    await vi.waitFor(() => expect(status()).toBe('改好了。'));
    expect(calls.find(call => call.method === 'PUT')!.body).toMatchObject({ git: null });
  });
});
