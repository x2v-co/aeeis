import { describe, expect, it, vi } from 'vitest';
import { projectRunsById, RunProjectionCache, type RunProjection } from '../src/runtime/run-projections.js';
import { NotFound, type RunRepository } from '../src/runtime/repository.js';
import type { AgentRun } from '../src/runtime/contracts.js';

const run = (id: string, goal: string) => ({ id, goal }) as AgentRun;
describe('Run projection cache', () => {
  it('loads a Run once per row version and keeps the version that came with the state', async () => {
    const stored = new Map([['run_a', { version: '1', run: run('run_a', 'first') }], ['run_b', { version: '1', run: run('run_b', 'other') }]]);
    const load = vi.fn(async (ids: string[]) => ids.flatMap(id => stored.has(id) ? [stored.get(id)!] : []));
    const goal: RunProjection<{ goal: string }> = { name: 'goal', project: item => ({ goal: item.goal }) };
    const cache = new RunProjectionCache();
    const rows = [{ id: 'run_a', version: '1' }, { id: 'run_b', version: '1' }];
    expect((await cache.read(goal, rows, load)).get('run_a')).toEqual({ goal: 'first' });
    await cache.read(goal, rows, load);
    expect(load).toHaveBeenCalledTimes(1);

    // Written again between the version read and the state read: the newer version is what is remembered.
    stored.set('run_a', { version: '3', run: run('run_a', 'third') });
    expect((await cache.read(goal, [{ id: 'run_a', version: '2' }], load)).get('run_a')).toEqual({ goal: 'third' });
    expect(load).toHaveBeenLastCalledWith(['run_a']);
    expect((await cache.read(goal, [{ id: 'run_a', version: '3' }], load)).get('run_a')).toEqual({ goal: 'third' });
    expect(load).toHaveBeenCalledTimes(2);

    // Another projection of the same Run is another value; a Run that is gone is left out.
    const size: RunProjection<number> = { name: 'size', project: item => item.goal.length };
    expect((await cache.read(size, [{ id: 'run_a', version: '3' }], load)).get('run_a')).toBe(5);
    stored.delete('run_b');
    expect((await cache.read(goal, [{ id: 'run_b', version: '2' }], load)).has('run_b')).toBe(false);
  });

  it('is bounded, and hands out values nobody can change', async () => {
    const load = vi.fn(async (ids: string[]) => ids.map(id => ({ version: '1', run: run(id, id) })));
    const goal: RunProjection<{ goal: string }> = { name: 'goal', project: item => ({ goal: item.goal }) };
    const cache = new RunProjectionCache(2);
    const row = (id: string) => [{ id, version: '1' }];
    await cache.read(goal, row('a'), load); await cache.read(goal, row('b'), load);
    await cache.read(goal, row('a'), load); // a is now the more recent one
    await cache.read(goal, row('c'), load); // drops b
    load.mockClear();
    const value = (await cache.read(goal, row('a'), load)).get('a')!;
    expect(load).not.toHaveBeenCalled();
    expect(() => { value.goal = 'changed'; }).toThrow(TypeError);
    await cache.read(goal, row('b'), load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reads several Runs together, and one that cannot be read never hides the others', async () => {
    const goal: RunProjection<string> = { name: 'goal', project: item => item.goal };
    const scope = { owner: 'alice', tenantId: 'team-a' };
    const one = vi.fn(async (_projection: unknown, id: string) => {
      if (id === 'run_gone') throw new NotFound('Unknown run');
      if (id === 'run_broken') throw new Error('cannot be opened');
      return `goal of ${id}`;
    });
    const many = vi.fn(async (_projection: unknown, ids: readonly string[]) => {
      if (ids.includes('run_broken')) throw new Error('cannot be opened');
      return new Map(ids.filter(id => id !== 'run_gone').map(id => [id, `goal of ${id}`]));
    });
    const repository = { projected: one, projectedMany: many } as unknown as RunRepository;

    const fine = await projectRunsById(repository, goal, ['run_a', 'run_b', 'run_a', 'run_gone'], scope);
    expect(many).toHaveBeenCalledTimes(1);
    expect(many).toHaveBeenLastCalledWith(goal, ['run_a', 'run_b', 'run_gone'], scope);
    expect(one).toHaveBeenCalledTimes(1);
    expect([fine.value('run_a'), fine.value('run_b')]).toEqual(['goal of run_a', 'goal of run_b']);
    expect(() => fine.value('run_gone')).toThrow(NotFound);

    const partly = await projectRunsById(repository, goal, ['run_a', 'run_broken'], scope);
    expect(partly.value('run_a')).toBe('goal of run_a');
    expect(() => partly.value('run_broken')).toThrow('cannot be opened');
  });
});
