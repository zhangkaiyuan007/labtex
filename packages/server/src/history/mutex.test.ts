import { describe, expect, test } from 'vitest';
import { KeyedMutex } from './mutex.ts';

const tick = () => new Promise(r => setTimeout(r, 1));

describe('KeyedMutex', () => {
  test('same key runs one at a time, in call order; other keys run alongside', async () => {
    const m = new KeyedMutex<number>();
    const log: string[] = [];
    const task = (key: number, name: string) => m.run(key, async () => {
      log.push(`${name}+`);
      await tick();
      log.push(`${name}-`);
      return name;
    });
    const results = await Promise.all([task(1, 'a'), task(1, 'b'), task(2, 'x'), task(1, 'c')]);
    expect(results).toEqual(['a', 'b', 'x', 'c']);
    const one = log.filter(e => !e.startsWith('x'));
    expect(one).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
    expect(log.indexOf('x+')).toBeLessThan(log.indexOf('a-'));   // key 2 did not wait for key 1
  });

  test('a failing task does not block the next; busy() and idle()', async () => {
    const m = new KeyedMutex<string>();
    const failing = m.run('k', async () => {
      throw new Error('boom');
    });
    const next = m.run('k', async () => 42);
    expect(m.busy('k')).toBe(true);
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe(42);
    await m.idle();
    expect(m.busy('k')).toBe(false);
  });
});
