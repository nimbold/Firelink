import { expect, it, vi } from 'vitest';
import { retainExitListener } from './exitListener';

it('releases a late subscription without overwriting the retry', async () => {
  let complete!: (release: () => void) => void;
  const pending = new Promise<() => void>(resolve => { complete = resolve; });
  const retain = vi.fn();
  const stale = vi.fn();
  const current = vi.fn();
  let attempt = 1;
  const first = retainExitListener(pending, () => attempt === 1, retain);
  attempt = 2;
  await retainExitListener(Promise.resolve(current), () => attempt === 2, retain);
  complete(stale);
  await first;
  expect(retain).toHaveBeenCalledExactlyOnceWith(current);
  expect(stale).toHaveBeenCalledTimes(1);
  expect(current).not.toHaveBeenCalled();
});

it('propagates registration errors so they cannot acknowledge a flush', async () => {
  await expect(retainExitListener(Promise.reject(new Error('failed')), () => true, vi.fn()))
    .rejects.toThrow('failed');
});
