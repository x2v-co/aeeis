import { describe, expect, it, vi } from 'vitest';
import { response, ownedBot, fixture, harness, start, doc, ready } from './support/conversations-ui.js';

// Opening the page: what it reads, and how often. Each repeat costs the owner seconds on a busy server.
describe('opening the page', () => {
  const room = { id: 'room_team', title: '团队', description: '', status: 'active', revision: 0, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
  const goal = { id: 'goal_a', title: '目标甲', status: 'active', createdAt: '2026-12-01T00:00:00Z' };

  it('reads the chat once, and channel and goal details only when 高级 settings shows', async () => {
    const view = fixture('bot'), calls: string[] = [];
    const h = harness(view, { owned: true, handler(url, request) {
      calls.push(`${request.method} ${url}`);
      if (url === '/api/status') return response({ modelConfigured: true, runner: 'fixture', mode: 'single-owner-local', principal: 'owner', tenantId: 'local', conversationRouting: true, botDialogueRouting: true });
      if (url === `/api/bots/${ownedBot.id}/dialogue`) return response({ conversationId: view.id, roomId: 'room_direct', revision: 1 });
      if (url === '/api/rooms') return response([room]);
      if (url.startsWith('/api/goals/page')) return response({ goals: [goal] });
      if (url.startsWith('/api/goals/goal_a/plans/page')) return response({ plans: [] });
      if (url.startsWith('/api/goals/goal_a/memories')) return response([]);
      if (url.startsWith('/api/rooms/room_team/session-events')) return response({ items: [] });
      if (url === '/api/rooms/room_team/members') return response([]);
    } });
    const count = (part: string) => calls.filter(call => call.includes(part)).length;
    start(h.fetch, { local: { 'aeeis.bot': ownedBot.id } }); await ready();
    await vi.waitFor(() => expect(count('GET /api/goals/page')).toBe(1));
    // What follows the lists is done before counting.
    await vi.waitFor(() => expect(count('GET /api/open-bots')).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(calls.filter(call => call === `GET /api/conversations/${view.id}`)).toHaveLength(1);
    expect(count('/room_team/session-events?limit=20')).toBe(0);
    expect(count('/goal_a/')).toBe(0);

    doc().querySelector<HTMLButtonElement>('[data-computer-tab="setup"]')!.click();
    expect(count('/goal_a/')).toBe(0);
    doc().querySelector<HTMLButtonElement>('[data-settings-tab-button="advanced"]')!.click();
    await vi.waitFor(() => expect(doc().getElementById('goals')!.textContent).toContain('目标甲'));
    expect(doc().getElementById('rooms')!.textContent).toContain('团队');
    expect(doc().getElementById('rooms')!.children).toHaveLength(1);
    expect([...doc().querySelectorAll<HTMLOptionElement>('#goal-id option')].map(option => option.value)).toContain('goal_a');
  });

  it('does not show the chat before its tools are known, and does not refresh in the background meanwhile', async () => {
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; }), calls: string[] = [];
    const h = harness(undefined, { handler(url) {
      calls.push(url);
      if (url === '/api/tools') return held.then(() => response({ tools: [{ id: 'web-search@1' }], defaultAllowedTools: ['web-search@1'] }));
    } });
    start(h.fetch);
    await vi.waitFor(() => expect(calls.some(url => url.startsWith('/api/conversations/'))).toBe(true));
    // Longer than one 2-second background tick.
    await new Promise(resolve => setTimeout(resolve, 2_300));
    expect(calls.some(url => url.startsWith('/api/runs/page'))).toBe(false);
    expect(doc().querySelector<HTMLButtonElement>('#conversation-send')!.disabled).toBe(true);
    answer(); await ready();
    expect(doc().querySelector<HTMLInputElement>('#allowed-tools')!.value).toBe('web-search@1');
    await vi.waitFor(() => expect(calls.some(url => url.startsWith('/api/runs/page'))).toBe(true));
  });
});
