import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { answerAsk, date, doc, dom, el, fixture, harness, ready, response, start } from './support/conversations-ui.js';

/** The page's own questions (src/ui/ask.ts): the Claude app's browser pane never shows confirm or prompt and answers no. */
const routine = { id: 'routine_1', agentId: 'aeeis', name: '早报', prompt: '写', executionReview: 'yolo', status: 'active', revision: 0, webhookEnabled: false, createdAt: date, updatedAt: date,
  trigger: { kind: 'schedule', calendar: { frequency: 'daily', time: '08:00', timeZone: 'Asia/Shanghai' } } };

async function open() {
  const deletes: string[] = [];
  const h = harness(fixture(), { handler: (url, request) => {
    if (url === '/api/status') return response({ modelConfigured: true, routinesConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true });
    if (String(url).split('?')[0] === '/api/routines') return response({ routines: [routine] });
    if (url === '/api/routines/routine_1' && request.method === 'DELETE') { deletes.push(url); return { ok: true, status: 204, text: async () => '' }; }
    return undefined;
  } });
  start(h.fetch); await ready();
  const remove = () => [...el('routine-list').querySelectorAll('button')].find(item => item.textContent === '删除') as HTMLButtonElement;
  await vi.waitFor(() => expect(remove()).toBeTruthy());
  return { deletes, remove };
}
const box = () => doc().querySelector<HTMLElement>('.ask');
const shown = () => vi.waitFor(() => { expect(box()).not.toBeNull(); return box()!; });
const key = (name: string, init: Record<string, unknown> = {}) => doc().activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));

describe('questions on the page', () => {
  it('is announced as a question, starts on 取消 when it cannot be undone, and keeps Tab inside', async () => {
    const { remove, deletes } = await open();
    remove().click();
    const panel = (await shown()).querySelector('.ask-panel')!;
    expect(panel.getAttribute('role')).toBe('alertdialog');
    expect(doc().getElementById(panel.getAttribute('aria-labelledby')!)!.textContent).toContain('删除例程「早报」');
    const focused = () => (doc().activeElement as HTMLElement).dataset.askAnswer;
    expect(focused()).toBe('no');
    expect(panel.querySelector('[data-ask-answer="yes"]')!.textContent).toBe('删除');
    el('conversation-text').focus(); expect(focused()).toBe('no');
    key('Tab'); expect(focused()).toBe('yes');
    key('Tab'); expect(focused()).toBe('no');
    key('Tab', { shiftKey: true }); expect(focused()).toBe('yes');
    await answerAsk();
    await vi.waitFor(() => expect(deletes).toHaveLength(1));
  });

  it('takes Escape and leaving the page as no, does nothing, and gives the focus back', async () => {
    const { remove, deletes } = await open();
    const reached = vi.fn(); doc().addEventListener('keydown', reached);
    remove().focus(); remove().click();
    await shown(); key('Escape');
    expect(box()).toBeNull(); expect(reached).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(doc().activeElement).toBe(remove()));
    expect(remove().disabled).toBe(false);
    remove().click();
    await shown(); dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    expect(box()).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(deletes).toEqual([]);
  });

  it('returns what was written, tells an empty answer from none, and leaves Enter to an input method', async () => {
    const page = new JSDOM('<body></body>', { url: 'https://aeeis.test/' });
    for (const name of ['document', 'window', 'HTMLTextAreaElement'] as const) vi.stubGlobal(name, name === 'window' ? page.window : page.window[name]);
    try {
      const { askText } = await import('../src/ui/ask.js');
      const at = () => page.window.document.querySelector('.ask');
      const field = () => page.window.document.querySelector<HTMLInputElement>('.ask-field')!;
      const press = (name: string, init = {}) => field().dispatchEvent(new page.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
      const yes = () => page.window.document.querySelector<HTMLButtonElement>('[data-ask-answer="yes"]')!.click();
      // Two at once: the second waits.
      const name = askText('名称', '旧的'), reason = askText('原因', '', { lines: true });
      await vi.waitFor(() => expect(at()).not.toBeNull());
      expect(page.window.document.querySelectorAll('.ask')).toHaveLength(1);
      expect(field().value).toBe('旧的');
      press('Escape', { isComposing: true }); expect(at()).not.toBeNull();
      field().value = ''; yes();
      expect(await name).toBe('');
      await vi.waitFor(() => expect(field()?.tagName).toBe('TEXTAREA'));
      field().value = '第一行\n第二行'; press('Enter'); expect(at()).not.toBeNull();
      press('Enter', { metaKey: true });
      expect(await reason).toBe('第一行\n第二行');
      const dropped = askText('原因');
      await vi.waitFor(() => expect(at()).not.toBeNull());
      press('Escape'); expect(await dropped).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 5));
    } finally { vi.unstubAllGlobals(); page.window.close(); }
  });

  it('is the only way the page asks', () => {
    for (const file of readdirSync('src/ui')) expect(readFileSync(`src/ui/${file}`, 'utf8').match(/(?<![\w.])(window\.)?(confirm|prompt|alert)\(/g), file).toBeNull();
  });
});
