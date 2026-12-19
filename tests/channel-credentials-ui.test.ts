import { describe, expect, it, vi } from 'vitest';
import { response, date, harness, start, doc, el, dom, ready } from './support/conversations-ui.js';

/** Stage 6b-4 (credential vault §7.2): 「频道凭据」 in a group, for its owner, an editor and a viewer. */
const ID = `cred_${'a'.repeat(32)}`, ROOM = 'room_creds', BOT = 'bot_00000009';
const base = `/api/rooms/${ROOM}/credentials`;
const shared = (over: Record<string, unknown> = {}) => ({
  id: ID, label: 'GitHub 群号', kind: 'login', origins: ['https://github.com'], auxiliaryHosts: [], status: 'active',
  policy: { bots: [], rooms: [], approval: 'first_use', blockedPaths: [] }, usernameHint: 'te***@ex***.com', hasTotp: true,
  createdAt: date, updatedAt: date, createdBy: { kind: 'person', id: 'bob' }, ...over,
});
const page = (over: Record<string, unknown> = {}) => ({ enabled: true, canManage: true, canApprove: true, archived: false, bots: [{ id: BOT, name: '写手' }], credentials: [shared()], ...over });

async function open(answer: unknown) {
  const calls: Array<{ method: string; url: string; body?: any }> = [];
  const room = { id: ROOM, title: '凭据群', description: '群聊', chat: 'group', status: 'active', createdAt: date, updatedAt: date };
  const h = harness(undefined, { handler: (url: string, init: any) => {
    const method = init?.method ?? 'GET';
    if (url === '/api/rooms') return response([room]);
    if (url.includes(`/rooms/${ROOM}/members`)) return response([]);
    if (url.includes(`/rooms/${ROOM}/session-events`)) return response({ items: [] });
    if (url !== base && !url.startsWith('/api/credentials')) return undefined;
    calls.push({ method, url, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    if (url === base && method === 'GET') return response(answer);
    if (url.includes('/uses')) return response({ uses: [
      { action: 'update', actor: 'bob', outcome: 'ok', at: date }, { action: 'fill', actor: `bot:${BOT}`, botId: BOT, field: 'password', outcome: 'ok', at: date },
    ], people: { bob: '小鲍' } });
    if (url.includes('/grants')) return response({ grants: [{ id: `cgr_${'b'.repeat(32)}`, botId: BOT, roomId: ROOM, scope: 'lasting', grantedAt: date }] });
    return response(shared(), method === 'POST' ? 201 : 200);
  } });
  start(h.fetch);
  await ready();
  [...doc().querySelectorAll<HTMLButtonElement>('#chats .group-row')].find(button => button.textContent?.includes('凭据群'))!.click();
  await vi.waitFor(() => expect(el('group-panel').hidden).toBe(false));
  el('channel-credentials-open').click();
  await vi.waitFor(() => expect(body().textContent).not.toContain('正在读取'));
  return calls;
}
const body = () => el('channel-credentials-body');
const row = () => body().querySelector<HTMLElement>(`[data-credential="${ID}"]`)!;
const press = (text: string) => [...row().querySelectorAll('button')].find(item => item.textContent === text)!.click();
const set = (root: ParentNode, name: string, value: string) => { const input = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
const send = (form: Element) => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
const writes = (calls: Array<{ method: string; url: string; body?: any }>) => calls.filter(call => call.method !== 'GET' && call.url !== '/api/credentials');

describe('「频道凭据」 in a group', () => {
  it('shows a viewer names and sites, and nothing to press', async () => {
    await open(page({ canManage: false, canApprove: false, bots: [], credentials: [{ id: ID, label: 'GitHub 群号', kind: 'login', origins: ['https://github.com'], status: 'active' }] }));
    expect(row().textContent).toContain('GitHub 群号');
    expect(row().textContent).toContain('github.com');
    expect(body().querySelectorAll('button, form').length).toBe(0);
    el('channel-credentials-close').click();
    expect(el('channel-credentials').hidden).toBe(true);
  });

  it('adds a key to the group, offering the group’s Bots and no groups', async () => {
    const calls = await open(page());
    const form = body().querySelector<HTMLFormElement>('[data-credential-add="api-key"] form')!;
    expect(form.textContent).toContain('写手');
    expect(form.querySelector<HTMLElement>('.credential-rooms')).toBeNull();
    expect(form.querySelector('option[value="auto"]')).not.toBeNull();
    set(form, 'label', 'Linear'); set(form, 'origin', 'api.linear.app'); set(form, 'value', 'lin-not-a-real-key');
    send(form);
    await vi.waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: 'POST', url: base, body: { kind: 'api_key', origin: 'https://api.linear.app', policy: { approval: 'first_use' } } });
    expect(writes(calls)[0]!.body.policy).not.toHaveProperty('rooms');
  });

  it('gives an editor no 「不问」, and asks for the whole login again when a site is added', async () => {
    const calls = await open(page({ canApprove: false }));
    expect(body().querySelector('option[value="auto"]')).toBeNull();
    press('改');
    let form = row().querySelector('form')!;
    expect(form.querySelector<HTMLInputElement>('[name="password"]')!.closest<HTMLElement>('label')!.hidden).toBe(true);
    send(form);
    await vi.waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).not.toHaveProperty('password');
    await vi.waitFor(() => expect(row().querySelector('form')).toBeNull());
    press('改');
    form = row().querySelector('form')!;
    set(form, 'origins', 'github.com gitlab.com');
    expect(form.querySelector<HTMLInputElement>('[name="password"]')!.closest<HTMLElement>('label')!.hidden).toBe(false);
    set(form, 'username', 'team'); set(form, 'password', 'Typed-Again-1');
    send(form);
    await vi.waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toMatchObject({ method: 'PUT', url: `/api/credentials/${ID}`, body: { origins: ['https://github.com', 'https://gitlab.com'], username: 'team', password: 'Typed-Again-1', totp: null } });
  });

  it('names who changed it and which Bot is allowed', async () => {
    await open(page());
    press('最近使用');
    await vi.waitFor(() => expect(row().textContent).toContain('小鲍改了'));
    expect(row().textContent).toContain('写手填了密码');
    press('允许记录');
    await vi.waitFor(() => expect(row().textContent).toContain('写手 以后都能用'));
  });

  it('only reads and deletes in an archived group', async () => {
    await open(page({ archived: true }));
    expect(body().textContent).toContain('这个群归档了');
    expect(body().querySelector('.credential-add')).toBeNull();
    expect([...row().querySelectorAll('button')].map(item => item.textContent)).toEqual(['允许记录', '最近使用', '删除']);
  });

  it('opens one panel at a time, and keeps what is typed when its own button is pressed again', async () => {
    await open(page());
    const label = () => body().querySelector<HTMLInputElement>('[data-credential-add="api-key"] input[name="label"]')!;
    label().value = 'Linear';
    el('channel-credentials-open').click();
    expect(label().value).toBe('Linear');
    el('channel-memory-open').click();
    await vi.waitFor(() => expect(el('channel-memory').hidden).toBe(false));
    expect(el('channel-credentials').hidden).toBe(true);
    expect(body().children.length).toBe(0);
  });

  it('folds the rarely used key choices away, and opens them when the browser refuses a field there', async () => {
    await open(page());
    const more = body().querySelector<HTMLDetailsElement>('[data-credential-add="api-key"] .credential-more')!;
    expect(more.open).toBe(false);
    const header = more.querySelector<HTMLSelectElement>('select[name="header"]')!;
    header.value = 'other'; header.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(more.closest('form')!.checkValidity()).toBe(false);
    expect(more.open).toBe(true);
  });

  it('asks for the quiet hours only when they are on', async () => {
    await open(page());
    const hours = el<HTMLInputElement>('channel-noise-hours');
    expect(el('channel-noise-window').hidden).toBe(true);
    hours.click();
    expect(el('channel-noise-window').hidden).toBe(false);
    hours.click();
    expect(el('channel-noise-window').hidden).toBe(true);
  });

  it('shows a Bot’s sign-up: 「留下」 for both, 「加上」 for the owner only, no changes while it is being made', async () => {
    const bot = { kind: 'bot', botId: BOT, runId: 'run-1' }, labels = () => [...row().querySelectorAll('button')].map(item => item.textContent);
    const calls = await open(page({ credentials: [shared({ status: 'unconfirmed', unconfirmedAt: new Date().toISOString(), createdBy: bot })] }));
    expect(row().textContent).toContain('之后注册它的 Bot 可以直接用');
    press('留下');
    await vi.waitFor(() => expect(writes(calls)).toMatchObject([{ method: 'POST', url: `/api/credentials/${ID}/keep` }]));
    await open(page({ canApprove: false, credentials: [shared({ status: 'unconfirmed', unconfirmedAt: new Date().toISOString(), suggestedOrigins: ['https://auth.example-id.com'], createdBy: bot })] }));
    expect(row().textContent).toContain('之后 Bot 第一次用时还要群主允许');
    expect(row().textContent).toContain('只有群主能加上');
    expect(labels()).toContain('留下');
    expect(labels()).not.toContain('加上');
    await open(page({ credentials: [shared({ suggestedOrigins: ['https://auth.example-id.com'], createdBy: bot })] }));
    expect(labels()).toContain('加上');
    await open(page({ credentials: [shared({ status: 'signing_up', createdBy: bot })] }));
    expect(labels()).not.toContain('改');
    expect(labels()).toContain('删除');
  });

  it('says so when the vault is off', async () => {
    await open({ enabled: false, reason: '没配主密钥', credentials: [] });
    expect(body().textContent).toContain('密码库没开：没配主密钥');
  });
});
