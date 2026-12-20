// initDownloadListener returns one reference-counted subscription per caller.
// A cancelled attempt must release its own subscription even if another
// attempt has already finished acquiring the shared listener.
export async function retainExitListener(
  pending: Promise<() => void>,
  isCurrent: () => boolean,
  retain: (release: () => void) => void,
): Promise<void> {
  const release = await pending;
  if (isCurrent()) retain(release);
  else void releaseListener(release);
}

// A cancellation must publish a new state even when React batches it with
// the request. The native browser bridge was already told to stop accepting
// handoffs, and startup may have finished while the exit was in progress.
export interface FrontendLifecycle {
  startup: 'pending' | 'deferred' | 'ready';
  exitId: string | null;
}

type LifecycleEvent =
  | { type: 'initialized' }
  | { type: 'exit' | 'cancel'; requestId: string };

export function frontendLifecycle(state: FrontendLifecycle, event: LifecycleEvent): FrontendLifecycle {
  switch (event.type) {
    case 'initialized':
      return { ...state, startup: state.exitId === null ? 'ready' : 'deferred' };
    case 'exit':
      return { ...state, exitId: event.requestId };
    case 'cancel':
      if (state.exitId !== event.requestId) return state;
      return { startup: state.startup === 'pending' ? 'pending' : 'ready', exitId: null };
  }
}

// Tauri can return an async unlisten function even though its public type
// returns void. Teardown of a retired WebView must still release every sibling.
async function releaseListener(release: () => void) {
  try {
    await release();
  } catch {
    // The native event target may already have disappeared.
  }
}

// Each group is usable only after all of its listeners are installed.
// Late registrations still own a release after failure or effect teardown.
export function listenerScope() {
  let disposed = false;
  let ready = false;
  const releases: Array<() => void> = [];
  const dispose = () => {
    disposed = true;
    ready = false;
    for (const release of releases.splice(0)) void releaseListener(release);
  };
  return {
    get disposed() { return disposed; },
    get ready() { return ready; },
    async register(registrations: Promise<() => void>[]) {
      try {
        await Promise.all(registrations.map(async pending => {
          const release = await pending;
          if (disposed) void releaseListener(release);
          else releases.push(release);
        }));
        ready = !disposed;
      } catch (error) {
        dispose();
        throw error;
      }
    },
    dispose,
  };
}
