import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
let source: string, html: string;
let dom: JSDOM;
beforeAll(async () => {
  const result = await build({ entryPoints: ['src/ui/app.ts'], bundle: true, format: 'iife', target: 'es2022', write: false });
  source = result.outputFiles![0]!.text;
  html = await readFile('public/index.html', 'utf8');
});
afterEach(() => dom?.window.close());
const response = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
const admin = { principalId: 'admin', name: 'Admin', source: 'listed', status: 'active', admin: true, isSelf: true };
const alice = { principalId: 'alice', name: 'Alice', source: 'listed', status: 'removing', isSelf: false };
function removal(purgeAfter: Date, due?: boolean) {
  return { status: 'waiting', requestedAt: new Date().toISOString(), purgeAfter: purgeAfter.toISOString(), groups: 1, ...(due ? { due } : {}) };
}
function start(pages: unknown[]) {
  let call = 0;
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/members') return response(pages[Math.min(call++, pages.length - 1)]);
    return response([]);
  });
  dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  dom.window.sessionStorage.setItem('aeeis.token', 'saved-auth-secret');
  dom.window.fetch = fetch as any;
  dom.window.setInterval = (() => 1) as any;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as any;
  dom.window.eval(source);
  return fetch;
}
const rowText = () => dom.window.document.getElementById('member-list')?.textContent ?? '';
describe('a removed person in the member list', () => {
  it('still offers 撤回 during the 30 days', async () => {
    const fetch = start([{ canName: true, canRemove: true, members: [admin, alice], removals: { alice: removal(new Date(Date.now() + 86_400_000)) } }]);
    await vi.waitFor(() => expect(rowText()).toContain('在那之前可以撤回'));
    expect(rowText()).toContain('撤回移出');
    await new Promise(resolve => setTimeout(resolve, 3500));
    expect(fetch.mock.calls.filter(([url]) => url === '/api/members')).toHaveLength(1);
  });
  it('shows 正在删除 once the server says deleting is due, and refreshes until the person is gone', async () => {
    // The browser's clock is behind the server's: purgeAfter still looks a few seconds away here.
    const fetch = start([
      { canName: true, canRemove: true, members: [admin, alice], removals: { alice: removal(new Date(Date.now() + 5000), true) } },
      { canName: true, canRemove: true, members: [admin], removals: {}, removedPeople: [{ principalId: 'alice', botIds: [] }] },
    ]);
    await vi.waitFor(() => expect(rowText()).toContain('正在删除这个人的数据'));
    expect(rowText()).not.toContain('撤回移出');
    expect(rowText()).not.toContain('立即删除');
    await vi.waitFor(() => expect(rowText()).not.toContain('Alice'), { timeout: 5000 });
    expect(fetch.mock.calls.filter(([url]) => url === '/api/members')).toHaveLength(2);
  }, 10_000);
});
