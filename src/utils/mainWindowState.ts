import { listenerScope } from './exitListener';
import type { MainWindowSize } from '../bindings/MainWindowSize';

export type { MainWindowSize } from '../bindings/MainWindowSize';

export const MAIN_WINDOW_MIN_WIDTH = 960;
export const MAIN_WINDOW_MIN_HEIGHT = 640;
export const MAIN_WINDOW_MAX_WIDTH = 16_384;
export const MAIN_WINDOW_MAX_HEIGHT = 16_384;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const normalizeMainWindowSize = (value: unknown): MainWindowSize | null => {
  if (!isRecord(value)) return null;
  const { width, height } = value;
  if (
    typeof width !== 'number'
    || typeof height !== 'number'
    || !Number.isInteger(width)
    || !Number.isInteger(height)
    || width < MAIN_WINDOW_MIN_WIDTH
    || height < MAIN_WINDOW_MIN_HEIGHT
    || width > MAIN_WINDOW_MAX_WIDTH
    || height > MAIN_WINDOW_MAX_HEIGHT
  ) {
    return null;
  }
  return { width, height };
};

export const physicalToLogicalSize = (
  width: number,
  height: number,
  scaleFactor: number
): MainWindowSize | null => {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return null;
  return normalizeMainWindowSize({
    width: Math.round(width / scaleFactor),
    height: Math.round(height / scaleFactor)
  });
};

type PhysicalSize = { width: number; height: number };
type EventPayload<T> = { payload: T };

export interface MainWindowEventSource {
  onResized: (handler: (event: EventPayload<PhysicalSize>) => void) => Promise<() => void>;
  onScaleChanged: (
    handler: (event: EventPayload<{ scaleFactor: number; size: PhysicalSize }>) => void
  ) => Promise<() => void>;
  scaleFactor: () => Promise<number>;
}

export interface MainWindowSizePersistence {
  flush: () => Promise<void>;
  dispose: () => void;
}

export const createMainWindowSizePersistence = ({
  appWindow,
  onSize,
  acceptEvents = () => true,
  debounceMs = 250
}: {
  appWindow: MainWindowEventSource;
  onSize: (size: MainWindowSize) => void;
  acceptEvents?: () => boolean;
  debounceMs?: number;
}): MainWindowSizePersistence => {
  const listeners = listenerScope();
  let disposed = false;
  let pendingSize: MainWindowSize | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Only the most recent event may affect the saved size. Wake any flush
  // waiting for an older scale read even if its IPC reply never arrives.
  let pendingRead: { done: Promise<void>; finish: () => void } | null = null;
  const invalidateRead = () => {
    pendingRead?.finish();
    pendingRead = null;
  };

  const clearTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const commit = () => {
    if (disposed) return;
    clearTimer();
    const size = pendingSize;
    pendingSize = null;
    if (size) onSize(size);
  };

  const scheduleCommit = () => {
    clearTimer();
    timer = setTimeout(commit, debounceMs);
  };

  const record = (size: PhysicalSize, scaleFactor: number) => {
    const logicalSize = physicalToLogicalSize(size.width, size.height, scaleFactor);
    if (!logicalSize) return;
    pendingSize = logicalSize;
    scheduleCommit();
  };

  const recordResized = (size: PhysicalSize) => {
    if (listeners.disposed || !acceptEvents()) return;
    invalidateRead();
    let scaleFactorRead: Promise<number>;
    try {
      scaleFactorRead = appWindow.scaleFactor();
    } catch {
      return;
    }
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const read = { done, finish };
    pendingRead = read;
    void scaleFactorRead.then(scaleFactor => {
      if (pendingRead === read) record(size, scaleFactor);
    }).catch(() => undefined).finally(() => {
      if (pendingRead === read) invalidateRead();
    });
  };

  const recordScaleChanged = ({ scaleFactor, size }: { scaleFactor: number; size: PhysicalSize }) => {
    if (listeners.disposed || !acceptEvents()) return;
    invalidateRead();
    record(size, scaleFactor);
  };

  const registerListener = <T>(register: () => Promise<T>): Promise<T> => {
    try {
      return Promise.resolve(register());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  void listeners.register([
    registerListener(() => appWindow.onResized(({ payload }) => recordResized(payload))),
    registerListener(() => appWindow.onScaleChanged(({ payload }) => recordScaleChanged(payload)))
  ]).catch(() => {
    // Registration is optional. The scope releases successful siblings.
  });

  return {
    flush: async () => {
      while (pendingRead) await pendingRead.done;
      commit();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      invalidateRead();
      clearTimer();
      pendingSize = null;
      listeners.dispose();
    }
  };
};
