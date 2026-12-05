import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine, withBotClock } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import { localDate } from '../src/clock.js';
import { InMemoryPersonalMemoryStore, PersonalMemories } from '../src/personal-memories.js';

// A Bot's own calls (replies, handoff turns, memory proposals) get today's date, like a Run: on production a group
// reply once insisted that 2026-12-18 was not a Friday "this year", having guessed the year.
afterEach(() => { vi.unstubAllEnvs(); });

describe('a Bot knows what day it is', () => {
  it('adds the clock to every Bot call, in the deployment time zone', async () => {
    vi.stubEnv('AEEIS_TIMEZONE', 'Asia/Shanghai');
    const seen: ModelRequest[] = [];
    const model = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'p/1' }, complete: vi.fn(async (request: ModelRequest) => { seen.push(request); return { value: { reply: '好' }, usage: { inputTokens: 1, outputTokens: 1 } }; }) };
    const engine = new AgentEngine(new InMemoryRunRepository(), { model });
    await engine.completeForBot({ system: 's', input: { message: { text: '周五发布' } }, idempotencyKey: 'k1' }, { owner: 'alice', tenantId: 'team-a' });
    const input = seen[0]!.input as { clock: { currentDate: string; timeZone: string; note: string }; message: unknown };
    expect(input.message).toEqual({ text: '周五发布' });
    // Last, so what comes before it stays the same from call to call.
    expect(Object.keys(input)).toEqual(['message', 'clock']);
    expect(input.clock.timeZone).toBe('Asia/Shanghai');
    expect(input.clock.currentDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(input.clock.note).toContain('today');
  });

  it('dates by the deployment\'s day, keeps a caller\'s own clock, and leaves a non-object input alone', () => {
    vi.stubEnv('AEEIS_TIMEZONE', 'Asia/Shanghai');
    // 17:30 UTC on the 17th is already the 18th in Shanghai.
    expect((withBotClock({ a: 1 }, '2026-12-17T17:30:00.000Z') as { clock: { currentDate: string } }).clock.currentDate).toBe('2026-12-18');
    const own = { clock: { currentDate: '2026-01-01' }, a: 1 };
    expect(withBotClock(own, '2026-12-17T17:30:00.000Z')).toBe(own);
    expect(withBotClock('text')).toBe('text');
    // The same within the hour (a retry under the same key sends the same body); the next hour moves it.
    expect(withBotClock({ a: 1 }, '2026-12-05T09:17:41.000Z')).toEqual(withBotClock({ a: 1 }, '2026-12-05T09:59:59.999Z'));
    expect((withBotClock({ a: 1 }, '2026-12-05T09:17:41.000Z') as { clock: { localTime: string } }).clock.localTime).toBe('2026-12-05T17:00+08:00');
    expect(withBotClock({ a: 1 }, '2026-12-05T10:00:00.000Z')).not.toEqual(withBotClock({ a: 1 }, '2026-12-05T09:59:59.999Z'));
    expect(withBotClock([1, 2])).toEqual([1, 2]);
  });

  it('rounds to the hour in local time, so a zone half an hour off UTC still reads on the hour and turns at its own midnight', () => {
    vi.stubEnv('AEEIS_TIMEZONE', 'Asia/Kolkata');
    // 00:10 on the 18th in Kolkata is 18:40 UTC on the 17th.
    const clock = (withBotClock({ a: 1 }, '2026-12-17T18:40:00.000Z') as { clock: { currentDate: string; localTime: string } }).clock;
    expect(clock).toMatchObject({ currentDate: '2026-12-18', localTime: '2026-12-18T00:00+05:30' });
    expect(withBotClock({ a: 1 }, '2026-12-17T18:40:00.000Z')).toEqual(withBotClock({ a: 1 }, '2026-12-17T19:29:59.000Z'));
  });
});

describe('a memory valid until a day lasts to that day\'s local midnight, the day Bots are told', () => {
  it('uses the deployment\'s date, not UTC\'s', async () => {
    vi.stubEnv('AEEIS_TIMEZONE', 'Asia/Shanghai');
    expect(localDate('2026-12-05T17:00:00.000Z')).toBe('2026-12-06');
    expect(localDate('2026-12-05T15:59:59.000Z')).toBe('2026-12-05');
    const clock = { now: Date.parse('2026-12-05T08:00:00.000Z') };
    const memories = new PersonalMemories(new InMemoryPersonalMemoryStore(), { ownedBotIds: async () => [] }, () => clock.now);
    const alice = { owner: 'alice', tenantId: 'team-a' };
    await memories.create(alice, { scope: 'person:alice', text: '今天下午在上海出差', validUntil: '2026-12-05' });
    // 23:59 in Shanghai on the 5th: still today.
    clock.now = Date.parse('2026-12-05T15:59:00.000Z');
    expect((await memories.summary(alice, {})).content).toContain('出差');
    // 01:00 in Shanghai on the 6th, though UTC still says the 5th: over, as a Bot told it is the 6th would expect.
    clock.now = Date.parse('2026-12-05T17:00:00.000Z');
    expect((await memories.summary(alice, {})).content).not.toContain('出差');
  });
});
