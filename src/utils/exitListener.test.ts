import { expect, it, vi } from 'vitest';
import { frontendLifecycle, listenerScope, retainExitListener } from './exitListener';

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

it('republishes readiness after a hidden or batched exit without depending on a visible render', () => {
  const ready = { startup: 'ready', exitId: null } as const;
  const exiting = frontendLifecycle(ready, { type: 'exit', requestId: '1' });
  const restored = frontendLifecycle(exiting, { type: 'cancel', requestId: '1' });
  expect(restored).toEqual(ready);
  expect(restored).not.toBe(ready);
  const retry = frontendLifecycle(restored, { type: 'exit', requestId: '2' });
  expect(frontendLifecycle(retry, { type: 'cancel', requestId: '1' })).toBe(retry);
});

it('publishes startup only after both hydration and exit cancellation in either order', () => {
  const exiting = frontendLifecycle({ startup: 'pending', exitId: null }, { type: 'exit', requestId: '7' });
  const initialized = { type: 'initialized' } as const;
  const cancelled = { type: 'cancel', requestId: '7' } as const;
  for (const [first, last] of [[initialized, cancelled], [cancelled, initialized]] as const) {
    const halfway = frontendLifecycle(exiting, first);
    expect(halfway.startup).not.toBe('ready');
    expect(frontendLifecycle(halfway, last)).toEqual({ startup: 'ready', exitId: null });
  }
});

it('releases each startup listener once even when registration fails before a sibling resolves', async () => {
  const scope = listenerScope();
  const early = vi.fn();
  const late = vi.fn();
  let finish!: (release: () => void) => void;
  const pending = new Promise<() => void>(resolve => { finish = resolve; });
  await expect(scope.register([
    Promise.resolve(early), Promise.reject(new Error('failed')), pending
  ])).rejects.toThrow('failed');
  expect(scope.ready).toBe(false);
  expect(scope.disposed).toBe(true);
  expect(early).toHaveBeenCalledTimes(1);
  finish(late);
  await pending;
  expect(late).toHaveBeenCalledTimes(1);
  scope.dispose();
  expect(early).toHaveBeenCalledTimes(1);
});

it('cannot start an exit until its cancellation listener is installed', async () => {
  for (const unmount of [true, false]) {
    const scope = listenerScope();
    const release = vi.fn();
    const pending = scope.register([Promise.resolve(release), Promise.resolve(release)]);
    expect(scope.ready).toBe(false);
    expect(scope.disposed).toBe(false);
    if (unmount) scope.dispose();
    await pending;
    expect(scope.ready).toBe(!unmount);
    scope.dispose();
    expect(scope.ready).toBe(false);
    expect(release).toHaveBeenCalledTimes(2);
  }
});

it('keeps tearing down other listeners when a native unlisten fails', async () => {
  const scope = listenerScope();
  const release = vi.fn();
  await scope.register([
    Promise.resolve(() => { throw new Error('WebView destroyed'); }),
    Promise.resolve(async () => { throw new Error('IPC unavailable'); }),
    Promise.resolve(release),
  ]);
  scope.dispose();
  expect(release).toHaveBeenCalledTimes(1);
  expect(scope.ready).toBe(false);
});
