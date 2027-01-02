import { describe, it, expect, vi, beforeEach } from 'vitest';
import { commitDownloadState, currentDownloadLifecycleGeneration, dispatchItem, flushDownloadPersistence, getProxyArgs, getSiteLogin, hasStaleTemporaryMediaEstimate, initializeDownloadPersistence, MAIN_QUEUE_ID, normalizeCustomProxy, normalizePersistedDownloadProgress, normalizePersistedQueueState, normalizePersistedQueues, resetDownloadStoreModuleStateForTests, subscribeToAutoStartedDownloads, useDownloadStore, waitForDownloadLifecycleWork } from './useDownloadStore';
import { closeDownloadWorkAdmission, reopenDownloadWorkAdmission } from './downloadWorkBarrier';
import { useDownloadProgressStore } from './downloadProgressStore';
import { useSettingsStore } from './useSettingsStore';
import * as ipc from '../ipc';
import { MAX_DOWNLOAD_FILENAME_BYTES, redactDownloadForPersistence } from '../utils/downloads';
import { resolveDownloadFraction } from '../utils/downloadProgress';
import { registerPostActionCanceller } from '../utils/schedulerControl';
import type { ExtensionMediaDiscoveryUpdate } from '../bindings/ExtensionMediaDiscoveryUpdate';

vi.mock('../ipc', () => ({
  invokeCommand: vi.fn(),
  listenEvent: vi.fn().mockResolvedValue(() => {}),
}));

// Mock window.__TAURI_INTERNALS__ and log to prevent errors
vi.mock('../utils/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn().mockResolvedValue('/Users/test'),
  join: vi.fn(async (...parts: string[]) =>
    parts
      .map((part, index) => index === 0 ? part.replace(/[\\/]+$/, '') : part.replace(/^[\\/]+|[\\/]+$/g, ''))
      .join('/')
  ),
}));

vi.mock('./useSettingsStore', () => ({
  useSettingsStore: {
    getState: vi.fn(() => ({
      proxyMode: 'none',
      siteLogins: [],
      globalSpeedLimit: '',
      speedLimitPresetValues: [1, 5, 10],
      logsEnabled: false,
      perServerConnections: 16,
      customUserAgent: '',
      maxAutomaticRetries: 3,
      minimumNormalDownloadSpeedKiB: 0,
      retryNotFoundErrors: false,
      adaptiveMirrorSelection: false,
      mediaCookieSource: 'none',
      baseDownloadFolder: '~/Downloads',
      categorySubfoldersEnabled: true,
      categorySubfolders: {
        Musics: 'Musics',
        Movies: 'Movies',
        Compressed: 'Compressed',
        Documents: 'Documents',
        Pictures: 'Pictures',
        Applications: 'Applications',
        Other: 'Other',
      },
      categoryDirectoryOverrides: {},
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      setShowKeychainModal: vi.fn(),
    })),
  }
}));

describe('useDownloadStore', () => {
  beforeEach(() => {
    resetDownloadStoreModuleStateForTests();
    vi.clearAllMocks();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      proxyMode: 'none',
      siteLogins: [],
      globalSpeedLimit: '',
      speedLimitPresetValues: [1, 5, 10],
      logsEnabled: false,
      perServerConnections: 16,
      customUserAgent: '',
      maxAutomaticRetries: 3,
      minimumNormalDownloadSpeedKiB: 0,
      retryNotFoundErrors: false,
      adaptiveMirrorSelection: false,
      mediaCookieSource: 'none',
      baseDownloadFolder: '~/Downloads',
      categorySubfoldersEnabled: true,
      categorySubfolders: {
        Musics: 'Musics',
        Movies: 'Movies',
        Compressed: 'Compressed',
        Documents: 'Documents',
        Pictures: 'Pictures',
        Applications: 'Applications',
        Other: 'Other',
      },
      categoryDirectoryOverrides: {},
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      setShowKeychainModal: vi.fn(),
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [],
      groups: [],
      backendRegisteredIds: new Set(),
      allocationPendingIds: new Set(),
      pendingOrder: [],
      isAddModalOpen: false,
      pendingAddUrls: '',
      pendingAddReferer: '',
      pendingAddFilename: '',
      pendingAddHeaders: '',
      pendingAddCookies: '',
      pendingAddMediaUrls: [],
      pendingAddBatch: false,
      pendingAddBatchName: '',
      pendingAddRequestContexts: {},
      pendingAddRequestVersion: 0,
      pendingAddHandoffs: [],
      pendingAddMediaDiscoveryUpdates: [],
      pendingAddModalBusy: false,
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }],
    });
    useDownloadProgressStore.setState({ progressMap: {}, retainedProgressMap: {}, moveProgressMap: {} });
  });

  it('rolls back a failed group write without undoing transfer completion or a later group assignment', async () => {
    const original = { id: 'original', name: 'Original', destination: '/original' };
    const target = { id: 'target', name: 'Target', destination: '/target' };
    const item = {
      id: 'active', url: 'https://example.com/file', fileName: 'file',
      status: 'downloading' as const, category: 'Other' as const, dateAdded: '',
      groupId: original.id, queueId: MAIN_QUEUE_ID, destination: '/original'
    };
    useDownloadStore.setState({ downloads: [item], groups: [original, target] });
    let failFirstWrite!: (error: Error) => void;
    const firstWrite = new Promise<never>((_resolve, reject) => { failFirstWrite = reject; });
    let savedAssignments: Array<string | undefined> = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command, args) => {
      if (command === 'db_commit_download_state') {
        const payload = args as { downloadsData: string };
        const groupId = JSON.parse(payload.downloadsData)[0].groupId;
        savedAssignments.push(groupId);
        if (savedAssignments.length === 1) await firstWrite;
      }
      return undefined as never;
    });
    const dispose = initializeDownloadPersistence('main');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const first = useDownloadStore.getState().assignToGroup([item.id], target.id);
      const rejected = expect(first).rejects.toThrow('disk full');
      await vi.waitFor(() => expect(savedAssignments).toEqual([target.id]));
      useDownloadStore.getState().updateDownload(item.id, { status: 'completed' });
      const later = useDownloadStore.getState().assignToGroup([item.id], undefined);
      failFirstWrite(new Error('disk full'));
      await rejected;
      await later;
      expect(useDownloadStore.getState().downloads[0]).toMatchObject({
        status: 'completed', queueId: MAIN_QUEUE_ID, destination: '/original', groupId: undefined
      });
      expect(savedAssignments.pop()).toBeUndefined();
    } finally {
      dispose();
      log.mockRestore();
    }
  });

  it('closes confirmation before slow removal and keeps other downloads controllable', async () => {
    const item = { id: 'slow-remove', url: 'https://example.com/file', fileName: 'file', status: 'paused' as const, fraction: 0, speed: '-', eta: '-', category: 'Other' as const, dateAdded: '2026-09-06', queueId: MAIN_QUEUE_ID };
    useDownloadStore.setState({ downloads: [item], deleteModalState: { isOpen: true, downloadIds: [item.id] } });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'submit_download_removals') return blocked;
      return undefined as never;
    });
    const removing = useDownloadStore.getState().requestRemovals([item.id], true);
    expect(useDownloadStore.getState().deleteModalState.isOpen).toBe(false);
    expect(useDownloadStore.getState().downloads).toHaveLength(1);
    expect(useDownloadStore.getState().removalJobs[item.id].phase).toBe('pending');
    await expect(useDownloadStore.getState().resumeDownload(item.id)).rejects.toThrow();
    useDownloadStore.getState().openAddModalWithUrls('https://example.com/other');
    expect(useDownloadStore.getState().isAddModalOpen).toBe(true);
    release();
    await removing;
    useDownloadStore.getState().applyRemovalJob({ id: item.id, revision: 1, deleteAssets: true, phase: 'completed', error: null });
    expect(useDownloadStore.getState().downloads).toHaveLength(0);
    useDownloadStore.getState().updateDownload(item.id, { status: 'downloading' });
    expect(useDownloadStore.getState().downloads).toHaveLength(0);
  });

  it('does not let a stale removal event replace a newer completion', () => {
    const completed = { id: 'revision-test', revision: 3, deleteAssets: true, phase: 'completed' as const, error: null };
    useDownloadStore.getState().applyRemovalJob(completed);
    useDownloadStore.getState().applyRemovalJob({ ...completed, revision: 2, phase: 'running' });
    useDownloadStore.getState().applyRemovalJob({ ...completed, revision: 3, phase: 'failed', error: 'Late failure' });
    expect(useDownloadStore.getState().removalJobs[completed.id]).toEqual(completed);
  });

  it('keeps partial removal failures visible, does not repeat active or completed jobs, and allows re-submitting failed jobs', async () => {
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);
    const pending = { id: 'pending-removal', revision: 1, deleteAssets: true, phase: 'pending' as const, error: null };
    const running = { id: 'running-removal', revision: 2, deleteAssets: true, phase: 'running' as const, error: null };
    const completedJob = { id: 'completed-removal', revision: 3, deleteAssets: true, phase: 'completed' as const, error: null };
    const failed = { id: 'failed-removal', revision: 1, deleteAssets: true, phase: 'failed' as const, error: 'Drive unavailable' };

    useDownloadStore.getState().applyRemovalJob(pending);
    useDownloadStore.getState().applyRemovalJob(running);
    useDownloadStore.getState().applyRemovalJob(completedJob);
    useDownloadStore.getState().applyRemovalJob(failed);

    await useDownloadStore.getState().requestRemovals([pending.id, running.id, completedJob.id], true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('submit_download_removals', expect.anything());

    // Re-submitting a failed delete_assets job as list-only removal (deleteAssets: false)
    // must invoke submit_download_removals without clobbering the durable revision with 0.
    await useDownloadStore.getState().requestRemovals([failed.id], false);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('submit_download_removals', {
      ids: [failed.id],
      deleteAssets: false,
    });
    expect(useDownloadStore.getState().removalJobs[failed.id]).toEqual(failed);

    // If re-submission fails, the durable failed job retains its revision and deleteAssets mode.
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'submit_download_removals') throw new Error('Backend error');
      return undefined as never;
    });
    await useDownloadStore.getState().requestRemovals([failed.id], false);
    expect(useDownloadStore.getState().removalJobs[failed.id].phase).toBe('failed');
    expect(useDownloadStore.getState().removalJobs[failed.id].revision).toBe(1);
    expect(useDownloadStore.getState().removalJobs[failed.id].deleteAssets).toBe(true);

    // A failing requestRemovals must not overwrite a concurrent durable running/completed job.
    let rejectSubmit: (() => void) | undefined;
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'submit_download_removals') {
        return new Promise((_, reject) => {
          rejectSubmit = () => reject(new Error('IPC failure'));
        });
      }
      return undefined as never;
    });
    const concurrentRemoval = useDownloadStore.getState().requestRemovals([failed.id], false);
    await vi.waitFor(() => expect(rejectSubmit).toBeDefined());
    const concurrentRunning = { id: failed.id, revision: 2, deleteAssets: false, phase: 'running' as const, error: null };
    useDownloadStore.getState().applyRemovalJob(concurrentRunning);
    rejectSubmit!();
    await concurrentRemoval;
    expect(useDownloadStore.getState().removalJobs[failed.id]).toEqual(concurrentRunning);
    expect(useDownloadStore.getState().submittingRemovalIds.has(failed.id)).toBe(false);
  });

  it('enforces same-revision phase ordering, applies returned jobs, preserves backend errors, and filters mixed batches', async () => {
    const failedJob = { id: 'failed-1', revision: 2, deleteAssets: true, phase: 'failed' as const, error: 'Drive unavailable' };
    useDownloadStore.getState().applyRemovalJob(failedJob);
    // Same-revision phase downgrade must be rejected for durable revisions (> 0).
    useDownloadStore.getState().applyRemovalJob({ id: 'failed-1', revision: 2, deleteAssets: true, phase: 'running', error: null });
    expect(useDownloadStore.getState().removalJobs['failed-1']).toEqual(failedJob);

    // Pre-durable revision 0 allows failed -> pending retry.
    useDownloadStore.getState().applyRemovalJob({ id: 'zero-1', revision: 0, deleteAssets: true, phase: 'failed', error: 'Error' });
    useDownloadStore.getState().applyRemovalJob({ id: 'zero-1', revision: 0, deleteAssets: true, phase: 'pending', error: null });
    expect(useDownloadStore.getState().removalJobs['zero-1'].phase).toBe('pending');

    // Re-submission failure preserves the durable backend error message.
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'submit_download_removals') throw new Error('IPC error');
      return undefined as never;
    });
    await useDownloadStore.getState().requestRemovals(['failed-1'], false);
    expect(useDownloadStore.getState().removalJobs['failed-1'].error).toBe('Drive unavailable');

    // Returned durable jobs from submit_download_removals are applied synchronously.
    const submittedJob = { id: 'failed-1', revision: 3, deleteAssets: false, phase: 'pending' as const, error: null };
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'submit_download_removals') return [submittedJob] as never;
      return undefined as never;
    });
    await useDownloadStore.getState().requestRemovals(['failed-1'], false);
    expect(useDownloadStore.getState().removalJobs['failed-1']).toEqual(submittedJob);

    // openDeleteModal filters out active (pending/running) removals and allows failed removals.
    useDownloadStore.getState().applyRemovalJob({ id: 'running-1', revision: 1, deleteAssets: true, phase: 'running', error: null });
    useDownloadStore.getState().openDeleteModal(['running-1']);
    expect(useDownloadStore.getState().deleteModalState.isOpen).toBe(false);

    useDownloadStore.getState().applyRemovalJob({ id: 'failed-2', revision: 1, deleteAssets: true, phase: 'failed', error: 'Locked' });
    useDownloadStore.getState().openDeleteModal(['running-1', 'failed-2']);
    expect(useDownloadStore.getState().deleteModalState).toEqual({ isOpen: true, downloadIds: ['failed-2'] });
    useDownloadStore.getState().closeDeleteModal();

    // startSelected and assignToQueue skip IDs with removalJobs instead of failing the batch.
    useDownloadStore.setState({
      downloads: [
        { id: 'paused-1', url: 'https://example.com/a.bin', fileName: 'a.bin', status: 'paused', category: 'Other', dateAdded: '', queueId: MAIN_QUEUE_ID } as never,
        { id: 'running-1', url: 'https://example.com/b.bin', fileName: 'b.bin', status: 'paused', category: 'Other', dateAdded: '', queueId: MAIN_QUEUE_ID } as never,
      ],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'get_pending_order' || command === 'remove_from_queue') return [] as never;
      if (command === 'begin_queue_dispatch_hold') return 'hold-1' as never;
      if (command === 'renew_queue_dispatch_hold' || command === 'resume_download') return true as never;
      return undefined as never;
    });
    await expect(useDownloadStore.getState().startSelected(['paused-1', 'running-1'])).resolves.toBe(1);
    await expect(useDownloadStore.getState().assignToQueue(['paused-1', 'running-1'], MAIN_QUEUE_ID)).resolves.toBeUndefined();
  });

  it('does not resurrect a row when completion races startup hydration', async () => {
    const completed = { id: 'hydration-removal', revision: 3, deleteAssets: true, phase: 'completed' as const, error: null };
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'list_download_removals') {
        useDownloadStore.getState().applyRemovalJob(completed);
        return [{ ...completed, revision: 1, phase: 'pending' }] as never;
      }
      if (command === 'db_get_all_queues') return [] as never;
      if (command === 'db_get_all_downloads') return [JSON.stringify({
        id: completed.id, status: 'paused', queueId: MAIN_QUEUE_ID,
      })] as never;
      return undefined as never;
    });
    await useDownloadStore.getState().initDB();
    expect(useDownloadStore.getState().removalJobs[completed.id]).toEqual(completed);
    expect(useDownloadStore.getState().downloads).toEqual([]);
  });

  it('does not trigger persistence or wipe existing downloads when initDB hydrates with completed removal jobs', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const commitCalls: unknown[] = [];
    const completed = { id: 'tombstoned-1', revision: 2, deleteAssets: true, phase: 'completed' as const, error: null };
    const keepDownload = {
      id: 'keep-1',
      url: 'https://example.com/file.bin',
      fileName: 'file.bin',
      status: 'completed' as const,
      category: 'Other',
      dateAdded: ''
    };

    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'list_download_removals') {
        return [completed] as never;
      }
      if (command === 'db_get_all_queues') return [] as never;
      if (command === 'db_get_all_downloads') {
        return [JSON.stringify(keepDownload)] as never;
      }
      if (command === 'db_commit_download_state') {
        commitCalls.push(command);
        return undefined as never;
      }
      return undefined as never;
    });

    try {
      await useDownloadStore.getState().initDB();
      expect(commitCalls).toHaveLength(0);
      expect(useDownloadStore.getState().downloads).toHaveLength(1);
      expect(useDownloadStore.getState().downloads[0].id).toBe('keep-1');
    } finally {
      disposePersistence();
    }
  });

  it('preserves store collection reference equality in applyRemovalJob when the job ID is not present', () => {
    const stateBefore = useDownloadStore.getState();
    stateBefore.applyRemovalJob({
      id: 'non-existent-job',
      revision: 1,
      deleteAssets: true,
      phase: 'completed',
      error: null
    });
    const stateAfter = useDownloadStore.getState();
    expect(stateAfter.downloads).toBe(stateBefore.downloads);
    expect(stateAfter.pendingOrder).toBe(stateBefore.pendingOrder);
    expect(stateAfter.allocationPendingIds).toBe(stateBefore.allocationPendingIds);
    expect(stateAfter.backendRegisteredIds).toBe(stateBefore.backendRegisteredIds);
  });

  it('ignores premature flushDownloadPersistence before hydration completes', async () => {
    let commitCalled = false;
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'db_commit_download_state') {
        commitCalled = true;
      }
      return undefined as never;
    });

    await flushDownloadPersistence();
    expect(commitCalled).toBe(false);
  });

  it('persists provisional progress checkpoints for normal, Torrent, and media transfers', async () => {
    const persistedSnapshots: Array<Array<Record<string, unknown>>> = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command, args) => {
      if (command === 'db_commit_download_state') {
        const downloadsData = (args as { downloadsData?: string } | undefined)?.downloadsData;
        if (typeof downloadsData === 'string') {
          persistedSnapshots.push(JSON.parse(downloadsData) as Array<Record<string, unknown>>);
        }
      }
      return undefined as never;
    });
    useDownloadStore.setState({
      downloads: [
        {
          id: 'checkpoint-normal',
          url: 'https://example.com/normal.bin',
          fileName: 'normal.bin',
          status: 'downloading',
          category: 'Other',
          dateAdded: '',
          fraction: 0.2,
          downloadedBytes: 200,
          totalBytes: 1000,
          totalIsEstimate: false
        },
        {
          id: 'checkpoint-torrent',
          url: 'magnet:?xt=urn:btih:checkpoint',
          fileName: 'torrent.bin',
          status: 'seeding',
          category: 'Other',
          dateAdded: '',
          isTorrent: true,
          fraction: 0.45,
          downloadedBytes: 450,
          totalBytes: 1000,
          totalIsEstimate: false
        },
        {
          id: 'checkpoint-media',
          url: 'https://example.com/video',
          fileName: 'video.mkv',
          status: 'downloading',
          category: 'Movies',
          dateAdded: '',
          isMedia: true,
          fraction: 0.65,
          downloadedBytes: 650,
          totalBytes: 1000,
          totalIsEstimate: true,
          size: '~1 KB'
        }
      ] as any[]
    });
    const disposePersistence = initializeDownloadPersistence('main');

    try {
      await flushDownloadPersistence();
      const snapshot: Array<Record<string, unknown>> = persistedSnapshots[persistedSnapshots.length - 1]!;
      for (const [id, fraction, downloadedBytes] of [
        ['checkpoint-normal', 0.2, 200],
        ['checkpoint-torrent', 0.45, 450],
        ['checkpoint-media', 0.65, 650]
      ] as const) {
        const persisted = snapshot.find(item => item.id === id)!;
        expect(persisted).toMatchObject({ fraction, downloadedBytes, totalBytes: 1000 });
        const restored = normalizePersistedDownloadProgress({
          ...(persisted as any),
          status: 'queued'
        });
        expect(restored).toMatchObject({ fraction, downloadedBytes, totalBytes: 1000 });
        expect(resolveDownloadFraction({
          fraction: restored.fraction,
          downloadedBytes: restored.downloadedBytes,
          totalBytes: restored.totalBytes,
          totalIsEstimate: restored.totalIsEstimate,
          isMedia: restored.isMedia,
          size: restored.size,
          status: restored.status
        })).toBe(fraction);
      }
      expect(snapshot.find((item: Record<string, unknown>) => item.id === 'checkpoint-media')?.totalIsEstimate).toBe(true);
    } finally {
      disposePersistence();
    }
  });

  it('throttles active progress writes and immediately flushes a pending checkpoint when activity stops', async () => {
    vi.useFakeTimers();
    const persistedSnapshots: Array<Array<Record<string, unknown>>> = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command, args) => {
      if (command === 'db_commit_download_state') {
        const downloadsData = (args as { downloadsData?: string } | undefined)?.downloadsData;
        if (typeof downloadsData === 'string') {
          persistedSnapshots.push(JSON.parse(downloadsData) as Array<Record<string, unknown>>);
        }
      }
      return undefined as never;
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'throttled-checkpoint',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        status: 'downloading',
        category: 'Other',
        dateAdded: '',
        fraction: 0.1,
        downloadedBytes: 100,
        totalBytes: 1000
      }] as any[]
    });
    const disposePersistence = initializeDownloadPersistence('main');

    try {
      await flushDownloadPersistence();
      expect(persistedSnapshots).toHaveLength(1);
      useDownloadStore.getState().updateDownload('throttled-checkpoint', {
        fraction: 0.2,
        downloadedBytes: 200
      });
      expect(persistedSnapshots).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(persistedSnapshots).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushDownloadPersistence();
      expect(persistedSnapshots).toHaveLength(2);
      expect(persistedSnapshots[persistedSnapshots.length - 1]?.[0]).toMatchObject({
        fraction: 0.2,
        downloadedBytes: 200
      });

      useDownloadStore.getState().updateDownload('throttled-checkpoint', {
        fraction: 0.3,
        downloadedBytes: 300
      });
      useDownloadStore.getState().updateDownload('throttled-checkpoint', { status: 'paused' });
      await flushDownloadPersistence();
      expect(persistedSnapshots).toHaveLength(3);
      expect(persistedSnapshots[persistedSnapshots.length - 1]?.[0]).toMatchObject({
        status: 'paused',
        fraction: 0.3,
        downloadedBytes: 300
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(persistedSnapshots).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      disposePersistence();
    }
  });

  it('durably clears media progress before deleting unfinished resume assets', async () => {
    const persistedSnapshots: Array<Array<Record<string, unknown>>> = [];
    let checkpointAtRemoval: Record<string, unknown> | undefined;
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command, args) => {
      if (command === 'db_commit_download_state') {
        const downloadsData = (args as { downloadsData?: string } | undefined)?.downloadsData;
        if (typeof downloadsData === 'string') {
          persistedSnapshots.push(JSON.parse(downloadsData) as Array<Record<string, unknown>>);
        }
      }
      if (command === 'remove_download') {
        const snapshot = persistedSnapshots[persistedSnapshots.length - 1] ?? [];
        checkpointAtRemoval = snapshot.find(item => item.id === 'delete-media-checkpoint');
      }
      return undefined as never;
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'delete-media-checkpoint',
        url: 'https://example.com/watch',
        fileName: 'video.mkv',
        status: 'paused',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        fraction: 0.7,
        downloadedBytes: 700,
        totalBytes: 1000,
        totalIsEstimate: true,
        size: '~1 KB'
      }]
    });
    const disposePersistence = initializeDownloadPersistence('main');

    try {
      await useDownloadStore.getState().removeDownload(
        'delete-media-checkpoint',
        true,
        false,
        'permanentIfUnfinished'
      );
      expect(checkpointAtRemoval).toBeDefined();
      expect(checkpointAtRemoval).not.toHaveProperty('fraction');
      expect(checkpointAtRemoval).not.toHaveProperty('downloadedBytes');
      expect(checkpointAtRemoval).not.toHaveProperty('totalBytes');
      expect(checkpointAtRemoval).not.toHaveProperty('size');
      expect(useDownloadStore.getState().downloads).toEqual([]);
    } finally {
      disposePersistence();
    }
  });

  it('ignores duplicate identical removal jobs and stale revisions without mutating state', () => {
    const job = {
      id: 'job-1',
      revision: 2,
      deleteAssets: true,
      phase: 'failed' as const,
      error: 'disk error'
    };
    useDownloadStore.getState().applyRemovalJob(job);
    const stateAfterFirst = useDownloadStore.getState();

    // Identical duplicate should be a no-op
    useDownloadStore.getState().applyRemovalJob(job);
    const stateAfterDuplicate = useDownloadStore.getState();
    expect(stateAfterDuplicate.removalJobs).toBe(stateAfterFirst.removalJobs);

    // Stale revision should be ignored
    useDownloadStore.getState().applyRemovalJob({
      id: 'job-1',
      revision: 1,
      deleteAssets: true,
      phase: 'running' as const,
      error: null
    });
    const stateAfterStale = useDownloadStore.getState();
    expect(stateAfterStale.removalJobs).toBe(stateAfterFirst.removalJobs);
    expect(stateAfterStale.removalJobs['job-1'].revision).toBe(2);
  });

  it('preserves newer in-memory removal jobs during initDB', async () => {
    useDownloadStore.setState({
      removalJobs: {
        'concurrent-1': {
          id: 'concurrent-1',
          revision: 3,
          deleteAssets: true,
          phase: 'completed',
          error: null
        }
      }
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'list_download_removals') {
        return [
          {
            id: 'concurrent-1',
            revision: 1,
            deleteAssets: true,
            phase: 'running',
            error: null
          }
        ] as never;
      }
      if (command === 'db_get_all_queues') return [] as never;
      if (command === 'db_get_all_downloads') return [] as never;
      return undefined as never;
    });

    await useDownloadStore.getState().initDB();
    expect(useDownloadStore.getState().removalJobs['concurrent-1'].revision).toBe(3);
    expect(useDownloadStore.getState().removalJobs['concurrent-1'].phase).toBe('completed');
  });

  it('invalidates in-flight Add-modal handoffs when the modal is toggled', () => {
    const initialVersion = useDownloadStore.getState().pendingAddRequestVersion;

    useDownloadStore.getState().toggleAddModal(true);
    expect(useDownloadStore.getState().pendingAddRequestVersion).toBe(initialVersion + 1);

    useDownloadStore.getState().toggleAddModal(false);
    expect(useDownloadStore.getState().pendingAddRequestVersion).toBe(initialVersion + 2);
  });

  it('normalizes an overlong filename edited in Properties before persisting it', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'properties-long-name',
        url: 'https://example.com/video',
        fileName: 'video.mp4',
        status: 'ready',
        category: 'Movies',
        dateAdded: ''
      }] as any[]
    });

    await useDownloadStore.getState().applyProperties('properties-long-name', {
      fileName: `${'title '.repeat(100)}.mp4`
    });

    const fileName = useDownloadStore.getState().downloads[0].fileName;
    expect(new TextEncoder().encode(fileName).length).toBeLessThanOrEqual(MAX_DOWNLOAD_FILENAME_BYTES);
    expect(fileName.endsWith('.mp4')).toBe(true);
  });

  it('invalidates staged replacement authorization when its output identity changes', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'staged-replacement',
        url: 'https://example.com/file.bin',
        fileName: 'old.bin',
        destination: '/tmp/downloads',
        status: 'staged',
        category: 'Other',
        dateAdded: '',
        replaceExistingFingerprint: 'original-target-fingerprint',
      }] as any[],
    });

    await useDownloadStore.getState().applyProperties('staged-replacement', {
      fileName: 'new.bin',
      destination: '/tmp/other-downloads',
    });

    expect(useDownloadStore.getState().downloads[0].replaceExistingFingerprint).toBeUndefined();
  });

  it('rejects queued identity edits before invalidating their dispatch', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'queued-identity',
        url: 'https://example.com/file',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
      }] as any[],
    });

    await expect(useDownloadStore.getState().applyProperties('queued-identity', {
      fileName: 'renamed.bin',
    })).rejects.toThrow('read-only');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith(
      'cancel_enqueue_generation',
      expect.anything(),
    );
  });

  it('keeps the credential-required marker when the last secret is cleared', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'credential-marker',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        status: 'failed',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true
      }] as any[]
    });

    await useDownloadStore.getState().applyProperties('credential-marker', {
      password: ''
    });
    expect(useDownloadStore.getState().downloads[0].credentialsRequired).toBe(true);

    await useDownloadStore.getState().applyProperties('credential-marker', {
      password: 'secret'
    });
    expect(useDownloadStore.getState().downloads[0].credentialsRequired).toBe(false);
  });

  it('marks a username-only properties change for credential recovery', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'username-only-properties',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        status: 'failed',
        category: 'Other',
        dateAdded: '',
      }] as any[],
    });

    await useDownloadStore.getState().applyProperties('username-only-properties', {
      username: 'alice',
    });

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      username: 'alice',
      credentialsRequired: true,
    });
  });

  it('keeps the recovery marker when clearing a password leaves a username', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'username-without-password',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        status: 'failed',
        category: 'Other',
        dateAdded: '',
        username: 'alice',
        password: 'secret',
        credentialsRequired: false,
      }] as any[],
    });

    await useDownloadStore.getState().applyProperties('username-without-password', {
      password: undefined,
    });

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      username: 'alice',
      password: undefined,
      credentialsRequired: true,
    });
  });

  it('clears a persisted Torrent removal reservation when a paused item disables cleanup', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'paused-torrent-removal',
        url: 'magnet:?xt=urn:btih:abc',
        fileName: 'torrent',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        isTorrent: true,
        torrentFileIndices: [0],
        torrentRemoveUnselectedFile: true
      }] as any[],
      backendRegisteredIds: new Set(['paused-torrent-removal'])
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().applyProperties('paused-torrent-removal', {
      torrentRemoveUnselectedFile: false
    });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'detach_download_for_reconfigure',
      { id: 'paused-torrent-removal' }
    );
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'clear_torrent_removal_paths',
      { id: 'paused-torrent-removal' }
    );
    expect(useDownloadStore.getState().downloads[0].torrentRemoveUnselectedFile).toBe(false);
  });

  it('detaches a paused backend lifecycle even when the frontend registration set is stale', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'paused-stale-registration',
        url: 'magnet:?xt=urn:btih:abc',
        fileName: 'torrent',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        isTorrent: true,
        torrentFileIndices: [1]
      }] as any[],
      backendRegisteredIds: new Set()
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().applyProperties('paused-stale-registration', {
      torrentFileIndices: [2]
    });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'detach_download_for_reconfigure',
      { id: 'paused-stale-registration' }
    );
    expect(useDownloadStore.getState().downloads[0].torrentFileIndices).toEqual([2]);
  });

  it('replaces stale media intent when an appended handoff reuses a URL', () => {
    useDownloadStore.getState().openAddModalWithUrls(
      'https://example.com/file.bin', '', '', '', '', true
    );
    useDownloadStore.getState().openAddModalWithUrls(
      'https://example.com/file.bin', '', '', '', '', false
    );

    const state = useDownloadStore.getState();
    expect(state.pendingAddMediaUrls).toEqual([]);
    expect(state.pendingAddRequestContexts['https://example.com/file.bin']?.media).toBe(false);
  });

  it('discards legacy cookies and sensitive headers for explicit media and media domains', () => {
    useDownloadStore.getState().toggleAddModal(false);
    useDownloadStore.getState().openAddModalWithUrls(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com',
      'video.mp4',
      'Authorization: Bearer secret\nUser-Agent: FirelinkTest',
      'session=leak',
      true,
      [{ url: 'https://www.youtube.com', cookies: 'session=leak' }]
    );

    const state = useDownloadStore.getState();
    expect(state.pendingAddCookies).toBe('');
    const context = state.pendingAddRequestContexts['https://www.youtube.com/watch?v=dQw4w9WgXcQ'];
    expect(context?.cookies).toBe('');
    expect(context?.cookieScopes).toBeUndefined();
    expect(context?.headers).toBe('User-Agent: FirelinkTest');
    expect(context?.media).toBe(true);
  });

  it('replaces a paused download URL in place and preserves its progress', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'replace-in-place',
        url: 'https://expired.example/file.bin',
        fileName: 'file.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: '2026-07-15T00:00:00.000Z',
        downloadedBytes: 1024,
        totalBytes: 4096,
        fraction: 0.25
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    const replaced = await useDownloadStore.getState().replaceDownload(
      'replace-in-place',
      { url: 'https://fresh.example/file.bin', lastError: undefined },
      { type: 'add-to-queue', queueId: 'main' }
    );

    expect(replaced).toBe(true);
    expect(useDownloadStore.getState().downloads).toEqual([expect.objectContaining({
      id: 'replace-in-place',
      url: 'https://fresh.example/file.bin',
      status: 'paused',
      downloadedBytes: 1024,
      totalBytes: 4096,
      fraction: 0.25
    })]);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('remove_download', expect.anything());
  });

  it('moves a replacement before redispatch and preserves other pending queues', async () => {
    useDownloadStore.setState({
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main', isMain: true }, { id: 'later', name: 'Later', isMain: false }],
      downloads: [{
        id: 'replace-queued', fileName: 'file.bin', status: 'queued',
        url: 'https://old.example/file.bin', category: 'Other', dateAdded: '', queueId: MAIN_QUEUE_ID,
      }],
      backendRegisteredIds: new Set(['replace-queued']),
      pendingOrder: ['other', 'replace-queued'],
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);
    const replaced = await useDownloadStore.getState().replaceDownload(
      'replace-queued', { url: 'https://new.example/file.bin' }, { type: 'add-to-queue', queueId: 'later' }
    );
    expect(replaced).toBe(true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
    expect(useDownloadStore.getState().pendingOrder).toEqual(['other']);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'staged', queueId: 'later', url: 'https://new.example/file.bin'
    });
  });

  it('does not restage a completed row when the old transfer finishes during replacement', async () => {
    const id = 'finished-during-detach';
    useDownloadStore.setState({
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main', isMain: true }, { id: 'later', name: 'Later', isMain: false }],
      downloads: [{
        id, fileName: 'file.bin', status: 'queued',
        url: 'https://old.example/file.bin', category: 'Other', dateAdded: '', queueId: MAIN_QUEUE_ID,
      }],
      backendRegisteredIds: new Set([id]),
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'detach_download_for_reconfigure') {
        useDownloadStore.getState().updateDownload(id, { status: 'completed' });
      }
      return undefined as never;
    });
    const replaced = await useDownloadStore.getState().replaceDownload(
      id, { url: 'https://new.example/file.bin' }, { type: 'add-to-queue', queueId: 'later' }
    );
    expect(replaced).toBe(false);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'completed', queueId: MAIN_QUEUE_ID, url: 'https://old.example/file.bin'
    });
  });

  it('resumes a replaced paused download without creating a second row', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'replace-and-resume',
        url: 'https://expired.example/file.bin',
        fileName: 'file.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        destination: '/tmp',
        downloadedBytes: 2048,
        totalBytes: 4096
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'resume_download') return false;
      if (command === 'enqueue_download') {
        return { id: 'replace-and-resume', filename: 'file.bin' };
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    const replaced = await useDownloadStore.getState().replaceDownload(
      'replace-and-resume',
      { url: 'https://fresh.example/file.bin' },
      { type: 'start-now' }
    );

    expect(replaced).toBe(true);
    expect(useDownloadStore.getState().downloads).toHaveLength(1);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      id: 'replace-and-resume',
      url: 'https://fresh.example/file.bin',
      downloadedBytes: 2048,
      totalBytes: 4096,
      hasBeenDispatched: true
    });
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('remove_download', expect.anything());
  });

  it('serializes a replacement and a concurrent pause as one lifecycle operation', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'replace-pause-race',
        url: 'https://expired.example/file.bin',
        fileName: 'file.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: ''
      }] as any[]
    });

    let releaseResume!: () => void;
    let signalResumeStarted!: () => void;
    const resumeStarted = new Promise<void>(resolve => {
      signalResumeStarted = resolve;
    });
    const resumeGate = new Promise<void>(resolve => {
      releaseResume = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'resume_download') {
        signalResumeStarted();
        await resumeGate;
        return true;
      }
      return undefined;
    });

    const replacing = useDownloadStore.getState().replaceDownload(
      'replace-pause-race',
      { url: 'https://fresh.example/file.bin' },
      { type: 'start-now' }
    );
    await resumeStarted;

    const pausing = useDownloadStore.getState().pauseDownload('replace-pause-race');
    await Promise.resolve();
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('pause_download', { id: 'replace-pause-race' });

    releaseResume();
    await replacing;
    await pausing;

    expect(ipc.invokeCommand).toHaveBeenCalledWith('pause_download', { id: 'replace-pause-race' });
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      url: 'https://fresh.example/file.bin',
      status: 'paused'
    });
  });

  it('rejects empty and duplicate queue names', () => {
    useDownloadStore.setState({
      queues: [
        { id: 'main', name: 'Main Queue', isMain: true },
        { id: 'queue-a', name: 'Downloads', isMain: false }
      ]
    });

    expect(useDownloadStore.getState().addQueue('')).toBe(false);
    expect(useDownloadStore.getState().addQueue(' downloads ')).toBe(false);
    expect(useDownloadStore.getState().addQueue('Archive')).toBe(true);
    expect(useDownloadStore.getState().renameQueue('queue-a', ' archive ')).toBe(false);
    expect(useDownloadStore.getState().renameQueue('queue-a', '')).toBe(false);
  });

  it('persists a queue concurrency override only after backend synchronization', async () => {
    useDownloadStore.setState({
      queues: [
        { id: 'main', name: 'Main Queue', isMain: true },
        { id: 'queue-a', name: 'Downloads', isMain: false }
      ]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().setQueueConcurrency('queue-a', 2);

    expect(useDownloadStore.getState().queues).toEqual([
      { id: 'main', name: 'Main Queue', isMain: true },
      { id: 'queue-a', name: 'Downloads', isMain: false, maxConcurrent: 2 }
    ]);
    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
      'set_queue_concurrency_limits',
      {
        limits: [
          { id: 'main', maxConcurrent: null },
          { id: 'queue-a', maxConcurrent: 2 }
        ]
      }
    );
  });

  it('retains the previous queue concurrency after backend synchronization fails', async () => {
    useDownloadStore.setState({
      queues: [
        { id: 'main', name: 'Main Queue', isMain: true },
        { id: 'queue-a', name: 'Downloads', isMain: false, maxConcurrent: 2 }
      ]
    });
    vi.mocked(ipc.invokeCommand).mockRejectedValue(new Error('backend unavailable'));

    await expect(useDownloadStore.getState().setQueueConcurrency('queue-a', 3))
      .rejects.toThrow('backend unavailable');
    expect(useDownloadStore.getState().queues[1].maxConcurrent).toBe(2);
  });

  it('rebases queue concurrency updates when queue state changes during IPC', async () => {
    useDownloadStore.setState({
      queues: [
        { id: 'main', name: 'Main Queue', isMain: true },
        { id: 'queue-a', name: 'Downloads', isMain: false }
      ]
    });
    let releaseFirstSync!: () => void;
    const firstSyncReleased = new Promise<void>(resolve => { releaseFirstSync = resolve; });
    let syncCalls = 0;
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'set_queue_concurrency_limits') {
        syncCalls += 1;
        if (syncCalls === 1) await firstSyncReleased;
      }
      return undefined;
    });

    const update = useDownloadStore.getState().setQueueConcurrency('queue-a', 3);
    await vi.waitFor(() => expect(syncCalls).toBe(1));
    useDownloadStore.setState(state => ({
      queues: state.queues.filter(queue => queue.id !== 'queue-a')
    }));
    releaseFirstSync();

    await expect(update).rejects.toThrow('Queue no longer exists.');
    expect(useDownloadStore.getState().queues).toEqual([
      { id: 'main', name: 'Main Queue', isMain: true }
    ]);
    expect(syncCalls).toBe(2);
    const configCalls = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'set_queue_concurrency_limits');
    expect(configCalls[1]).toEqual([
      'set_queue_concurrency_limits',
      { limits: [{ id: 'main', maxConcurrent: null }] }
    ]);
  });

  it('updates an active normal download after applying a live speed limit', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-speed',
        status: 'downloading',
        isMedia: false,
        speedLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().setDownloadSpeedLimit('live-speed', '2M');

    expect(ipc.invokeCommand).toHaveBeenCalledWith('set_download_speed_limit', {
      id: 'live-speed',
      limit: '2M'
    });
    expect(useDownloadStore.getState().downloads[0].speedLimit).toBe('2M');

    await useDownloadStore.getState().setDownloadSpeedLimit('live-speed', null);
    const speedLimitCalls = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'set_download_speed_limit');
    expect(speedLimitCalls[speedLimitCalls.length - 1]).toEqual(['set_download_speed_limit', {
      id: 'live-speed',
      limit: null
    }]);
    expect(useDownloadStore.getState().downloads[0].speedLimit).toBeUndefined();
  });

  it('updates an active Torrent upload limit while seeding and clears it', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-torrent-upload',
        status: 'seeding',
        isMedia: false,
        isTorrent: true,
        torrentUploadLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().setTorrentUploadLimit('live-torrent-upload', '2M');

    expect(ipc.invokeCommand).toHaveBeenCalledWith('set_torrent_upload_limit', {
      id: 'live-torrent-upload',
      limit: '2M'
    });
    expect(useDownloadStore.getState().downloads[0].torrentUploadLimit).toBe('2M');

    await useDownloadStore.getState().setTorrentUploadLimit('live-torrent-upload', null);
    const uploadLimitCalls = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'set_torrent_upload_limit');
    expect(uploadLimitCalls[uploadLimitCalls.length - 1]).toEqual(['set_torrent_upload_limit', {
      id: 'live-torrent-upload',
      limit: null
    }]);
    expect(useDownloadStore.getState().downloads[0].torrentUploadLimit).toBeUndefined();
  });

  it('rejects live Torrent upload control for ordinary or inactive downloads', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'ordinary-upload', status: 'downloading', isMedia: false, isTorrent: false },
        { id: 'paused-upload', status: 'paused', isMedia: false, isTorrent: true }
      ] as any[]
    });

    await expect(useDownloadStore.getState().setTorrentUploadLimit('ordinary-upload', '2M'))
      .rejects.toThrow('only for Torrent');
    await expect(useDownloadStore.getState().setTorrentUploadLimit('paused-upload', '2M'))
      .rejects.toThrow('active Torrent');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('set_torrent_upload_limit', expect.anything());
  });

  it('keeps the prior Torrent upload limit when the backend rejects the update', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-torrent-upload-failure',
        status: 'downloading',
        isMedia: false,
        isTorrent: true,
        torrentUploadLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'set_torrent_upload_limit') throw new Error('aria2 unavailable');
      return undefined;
    });

    await expect(useDownloadStore.getState().setTorrentUploadLimit('live-torrent-upload-failure', '2M'))
      .rejects.toThrow('aria2 unavailable');
    expect(useDownloadStore.getState().downloads[0].torrentUploadLimit).toBe('512K');
  });

  it('updates active Torrent peer options and clears them to Aria2 defaults', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-torrent-peers',
        status: 'seeding',
        isMedia: false,
        isTorrent: true,
        torrentMaxPeers: 120,
        torrentPeerSpeedLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().setTorrentPeerOptions('live-torrent-peers', '240', '2M');

    expect(ipc.invokeCommand).toHaveBeenCalledWith('set_torrent_peer_options', {
      id: 'live-torrent-peers',
      max_peers: 240,
      peer_speed_limit: '2M'
    });
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      torrentMaxPeers: 240,
      torrentPeerSpeedLimit: '2M'
    });

    await useDownloadStore.getState().setTorrentPeerOptions('live-torrent-peers', null, null);
    const peerOptionCalls = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'set_torrent_peer_options');
    expect(peerOptionCalls[peerOptionCalls.length - 1]).toEqual(['set_torrent_peer_options', {
      id: 'live-torrent-peers',
      max_peers: null,
      peer_speed_limit: null
    }]);
    expect(useDownloadStore.getState().downloads[0].torrentMaxPeers).toBeUndefined();
    expect(useDownloadStore.getState().downloads[0].torrentPeerSpeedLimit).toBeUndefined();
  });

  it('rejects invalid or inactive live Torrent peer options', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'ordinary-peers', status: 'downloading', isMedia: false, isTorrent: false },
        { id: 'paused-peers', status: 'paused', isMedia: false, isTorrent: true }
      ] as any[]
    });

    await expect(useDownloadStore.getState().setTorrentPeerOptions('ordinary-peers', '100', '2M'))
      .rejects.toThrow('only for Torrent');
    await expect(useDownloadStore.getState().setTorrentPeerOptions('paused-peers', '100', '2M'))
      .rejects.toThrow('active Torrent');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('set_torrent_peer_options', expect.anything());

    useDownloadStore.setState({
      downloads: [{ id: 'invalid-peers', status: 'downloading', isMedia: false, isTorrent: true }] as any[]
    });
    await expect(useDownloadStore.getState().setTorrentPeerOptions('invalid-peers', '1001', '2M'))
      .rejects.toThrow('between 0 and 1000');
    await expect(useDownloadStore.getState().setTorrentPeerOptions('invalid-peers', '100', 'not-a-rate'))
      .rejects.toThrow('valid Torrent peer speed');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('set_torrent_peer_options', expect.anything());
  });

  it('keeps prior Torrent peer options when the backend rejects the update', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-torrent-peers-failure',
        status: 'downloading',
        isMedia: false,
        isTorrent: true,
        torrentMaxPeers: 120,
        torrentPeerSpeedLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'set_torrent_peer_options') throw new Error('aria2 unavailable');
      return undefined;
    });

    await expect(useDownloadStore.getState().setTorrentPeerOptions('live-torrent-peers-failure', '240', '2M'))
      .rejects.toThrow('aria2 unavailable');
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      torrentMaxPeers: 120,
      torrentPeerSpeedLimit: '512K'
    });
  });

  it('rejects live speed changes for media and inactive downloads', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'media-speed', status: 'downloading', isMedia: true, speedLimit: '1M' },
        { id: 'paused-speed', status: 'paused', isMedia: false, speedLimit: '1M' }
      ] as any[]
    });

    await expect(useDownloadStore.getState().setDownloadSpeedLimit('media-speed', '2M'))
      .rejects.toThrow('media downloads');
    await expect(useDownloadStore.getState().setDownloadSpeedLimit('paused-speed', '2M'))
      .rejects.toThrow('active download');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('set_download_speed_limit', expect.anything());
  });

  it('keeps the prior live speed limit when the backend rejects the update', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'live-speed-failure',
        status: 'downloading',
        isMedia: false,
        speedLimit: '512K'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'set_download_speed_limit') throw new Error('aria2 unavailable');
      return undefined;
    });

    await expect(useDownloadStore.getState().setDownloadSpeedLimit('live-speed-failure', '2M'))
      .rejects.toThrow('aria2 unavailable');
    expect(useDownloadStore.getState().downloads[0].speedLimit).toBe('512K');
  });

  it('coalesces duplicate live speed updates for one download', async () => {
    useDownloadStore.setState({
      downloads: [{ id: 'live-speed-duplicate', status: 'downloading', isMedia: false }] as any[]
    });
    let releaseBackend!: () => void;
    const backendFinished = new Promise<void>(resolve => { releaseBackend = resolve; });
    vi.mocked(ipc.invokeCommand).mockImplementation(async () => backendFinished);

    const first = useDownloadStore.getState().setDownloadSpeedLimit('live-speed-duplicate', '2M');
    const second = useDownloadStore.getState().setDownloadSpeedLimit('live-speed-duplicate', '3M');
    expect(second).toBe(first);
    releaseBackend();
    await first;

    expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'set_download_speed_limit'))
      .toHaveLength(1);
    expect(useDownloadStore.getState().downloads[0].speedLimit).toBe('2M');
  });

  it('normalizes malformed persisted queues around one canonical main queue', () => {
    expect(normalizePersistedQueues([
      { id: 'custom-a', name: ' Downloads ', isMain: false },
      { id: 'custom-b', name: 'downloads', isMain: false },
      { id: 'custom-a', name: 'Duplicate ID', isMain: false },
      { id: 'legacy-main', name: 'Primary', isMain: true },
      { id: 'empty-name', name: '   ', isMain: false },
      { id: 'main-id', name: 'Ignored Main', isMain: true }
    ])).toEqual([
      { id: '00000000-0000-0000-0000-000000000001', name: 'Primary', isMain: true },
      { id: 'custom-a', name: 'Downloads', isMain: false },
      { id: 'custom-b', name: 'downloads (2)', isMain: false },
      { id: 'empty-name', name: 'Queue empty-na', isMain: false }
    ]);
    expect(normalizePersistedQueueState([
      { id: 'legacy-main', name: 'Primary', isMain: true }
    ]).queueIdRemap.get('legacy-main')).toBe('00000000-0000-0000-0000-000000000001');
  });

  it('keeps only valid persisted queue concurrency overrides', () => {
    expect(normalizePersistedQueues([
      { id: 'main', name: 'Main', isMain: true, maxConcurrent: 4 },
      { id: 'valid', name: 'Valid', isMain: false, maxConcurrent: 12 },
      { id: 'zero', name: 'Zero', isMain: false, maxConcurrent: 0 },
      { id: 'large', name: 'Large', isMain: false, maxConcurrent: 13 },
      { id: 'null', name: 'Null', isMain: false, maxConcurrent: null }
    ])).toEqual([
      { id: '00000000-0000-0000-0000-000000000001', name: 'Main', isMain: true, maxConcurrent: 4 },
      { id: 'valid', name: 'Valid', isMain: false, maxConcurrent: 12 },
      { id: 'zero', name: 'Zero', isMain: false },
      { id: 'large', name: 'Large', isMain: false },
      { id: 'null', name: 'Null', isMain: false }
    ]);
  });

  it('synchronizes normalized queue limits before startup resume can run', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') {
        return [
          JSON.stringify({ id: 'main', name: 'Main', isMain: true, maxConcurrent: 4 }),
          JSON.stringify({ id: 'queue-a', name: 'Queue A', isMain: false, maxConcurrent: 0 })
        ];
      }
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
      'set_queue_concurrency_limits',
      {
        limits: [
          { id: '00000000-0000-0000-0000-000000000001', maxConcurrent: 4 },
          { id: 'queue-a', maxConcurrent: null }
        ]
      }
    );
  });

  it('replaces stale in-memory downloads when startup loads an empty persisted snapshot', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'stale-memory-row',
        url: 'https://example.com/stale.bin',
        fileName: 'stale.bin',
        status: 'completed',
        category: 'Other',
        dateAdded: ''
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads).toEqual([]);
  });

  it('remaps persisted downloads when queue records are malformed or missing', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') {
        return [JSON.stringify({ id: 'legacy-main', name: 'Primary', isMain: true })];
      }
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [
          JSON.stringify({
            id: 'legacy-download',
            url: 'https://example.com/legacy.bin',
            fileName: 'legacy.bin',
            status: 'ready',
            category: 'Other',
            dateAdded: '',
            queueId: 'legacy-main'
          }),
          JSON.stringify({
            id: 'orphan-download',
            url: 'https://example.com/orphan.bin',
            fileName: 'orphan.bin',
            status: 'ready',
            category: 'Other',
            dateAdded: '',
            queueId: 'missing-queue'
          })
        ];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads.map(download => download.queueId))
      .toEqual(['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001']);
  });

  it('skips malformed persisted download records without blocking startup', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [
          '{not-json',
          JSON.stringify(null),
          JSON.stringify([]),
          JSON.stringify({
            id: 'valid-after-corruption',
            url: 'https://example.com/valid.bin',
            fileName: 'valid.bin',
            status: 'ready',
            category: 'Other',
            dateAdded: ''
          })
        ];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads.map(download => download.id))
      .toEqual(['valid-after-corruption']);
  });

  it('moves persisted paused rows behind runnable rows and assigns contiguous positions', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') {
        return [JSON.stringify({ id: 'queue-a', name: 'Queue A', isMain: false })];
      }
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [
          JSON.stringify({ id: 'active', status: 'downloading', queueId: 'queue-a', queuePosition: 0 }),
          JSON.stringify({ id: 'queued-one', status: 'queued', queueId: 'queue-a', queuePosition: 1 }),
          JSON.stringify({ id: 'paused-one', status: 'paused', queueId: 'queue-a', queuePosition: 2 }),
          JSON.stringify({ id: 'queued-two', status: 'queued', queueId: 'queue-a', queuePosition: 3 }),
          JSON.stringify({ id: 'legacy-invalid', status: 'queued', queueId: 'queue-a', queuePosition: 'not-a-number' })
        ];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads
      .filter(download => download.queueId === 'queue-a')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
      .map(download => download.id)
    ).toEqual(['active', 'queued-one', 'queued-two', 'legacy-invalid', 'paused-one']);
    expect(useDownloadStore.getState().downloads
      .filter(download => download.queueId === 'queue-a')
      .map(download => download.queuePosition)
      .sort((left, right) => (left ?? 0) - (right ?? 0))
    ).toEqual([0, 1, 2, 3, 4]);
  });

  it('removes persisted temporary media estimates that are smaller than downloaded bytes', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'stale-media-estimate',
          url: 'https://youtube.com/watch?v=stale',
          fileName: 'video.mkv',
          status: 'queued',
          category: 'Movies',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          isMedia: true,
          size: '~1.00 KB',
          downloadedBytes: 11_989,
          totalBytes: 1_024,
          totalIsEstimate: true
        })];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      size: undefined,
      downloadedBytes: 11_989,
      totalBytes: undefined,
      totalIsEstimate: undefined
    });
  });

  it('does not discard a legitimate large media estimate when downloaded bytes exceed it', () => {
    const media = {
      isMedia: true,
      downloadedBytes: 90_000_000,
      totalBytes: 89_817_907,
      totalIsEstimate: true,
      size: '~85.7 MB'
    } as const;

    expect(hasStaleTemporaryMediaEstimate(media)).toBe(false);
    expect(normalizePersistedDownloadProgress({
      id: 'large-estimate',
      url: 'https://youtube.com/watch?v=large',
      fileName: 'video.mkv',
      status: 'queued',
      category: 'Movies',
      dateAdded: '',
      ...media
    })).toMatchObject({
      size: '~85.7 MB',
      downloadedBytes: 90_000_000,
      totalBytes: 89_817_907,
      totalIsEstimate: true
    });
  });

  it('drops malformed persisted progress checkpoints while preserving valid zero and one boundaries', () => {
    const invalid = normalizePersistedDownloadProgress({
      id: 'invalid-checkpoint',
      url: 'https://example.com/video',
      fileName: 'video.mkv',
      status: 'queued',
      category: 'Movies',
      dateAdded: '',
      isMedia: true,
      fraction: Number.NaN,
      downloadedBytes: Number.POSITIVE_INFINITY,
      totalBytes: -1,
      totalIsEstimate: 'maybe'
    } as any);
    expect(invalid.fraction).toBeUndefined();
    expect(invalid.downloadedBytes).toBeUndefined();
    expect(invalid.totalBytes).toBeUndefined();
    expect(invalid.totalIsEstimate).toBeUndefined();

    const validBoundaries = normalizePersistedDownloadProgress({
      id: 'boundary-checkpoint',
      url: 'https://example.com/video',
      fileName: 'video.mkv',
      status: 'queued',
      category: 'Movies',
      dateAdded: '',
      isMedia: true,
      fraction: 1,
      downloadedBytes: 0,
      totalBytes: 0,
      totalIsEstimate: false
    });
    expect(validBoundaries).toMatchObject({
      fraction: 1,
      downloadedBytes: 0,
      totalBytes: 0,
      totalIsEstimate: false
    });

    const invalidEpoch = normalizePersistedDownloadProgress({
      id: 'invalid-epoch-checkpoint',
      url: 'https://example.com/video',
      fileName: 'video.mkv',
      status: 'queued',
      category: 'Movies',
      dateAdded: '',
      isMedia: true,
      progressCheckpointEpoch: 'not-an-epoch',
      fraction: 0.8,
      downloadedBytes: 800,
      totalBytes: 1000,
      totalIsEstimate: true,
      size: '~1 KB'
    } as any);
    expect(invalidEpoch).toMatchObject({
      progressCheckpointEpoch: undefined,
      fraction: undefined,
      downloadedBytes: undefined,
      totalBytes: undefined,
      totalIsEstimate: undefined,
      size: undefined
    });
  });

  it('restores a paused media fraction across persistence and hydration without estimating legacy rows', () => {
    const pausedMedia = {
      id: 'paused-media-progress',
      url: 'https://youtube.com/watch?v=paused',
      fileName: 'video.mkv',
      status: 'paused' as const,
      category: 'Movies' as const,
      dateAdded: '',
      isMedia: true,
      fraction: 0.169,
      downloadedBytes: 95.7 * 1024 ** 2,
      totalBytes: 566 * 1024 ** 2,
      totalIsEstimate: true,
      size: '~566 MB',
      speed: '1 MB/s',
      eta: '1m'
    };

    const persisted = redactDownloadForPersistence(pausedMedia);
    expect(persisted).toMatchObject({
      fraction: 0.169,
      downloadedBytes: pausedMedia.downloadedBytes,
      totalBytes: pausedMedia.totalBytes,
      totalIsEstimate: true
    });
    expect(persisted.speed).toBeUndefined();
    expect(persisted.eta).toBeUndefined();

    for (const fraction of [0, 1]) {
      expect(redactDownloadForPersistence({
        ...pausedMedia,
        fraction
      }).fraction).toBe(fraction);
    }

    const serialized = JSON.stringify(persisted);
    const hydrated = normalizePersistedDownloadProgress(
      JSON.parse(serialized) as typeof pausedMedia
    );
    expect(resolveDownloadFraction({
      fraction: hydrated.fraction,
      downloadedBytes: hydrated.downloadedBytes,
      totalBytes: hydrated.totalBytes,
      totalIsEstimate: hydrated.totalIsEstimate,
      isMedia: hydrated.isMedia,
      size: hydrated.size,
      status: hydrated.status
    })).toBe(0.169);

    const activeMedia = redactDownloadForPersistence({
      ...pausedMedia,
      status: 'downloading'
    });
    expect(activeMedia.fraction).toBeUndefined();

    const pausedNormalDownload = redactDownloadForPersistence({
      ...pausedMedia,
      isMedia: false
    });
    expect(pausedNormalDownload.fraction).toBeUndefined();

    for (const fraction of [-0.01, 1.01, Number.POSITIVE_INFINITY, Number.NaN]) {
      const invalidPausedMediaFraction = redactDownloadForPersistence({
        ...pausedMedia,
        fraction
      });
      expect(invalidPausedMediaFraction.fraction).toBeUndefined();
    }

    const legacyPausedMedia = normalizePersistedDownloadProgress({
      ...pausedMedia,
      fraction: undefined
    });
    expect(legacyPausedMedia.fraction).toBeUndefined();
    expect(resolveDownloadFraction({
      fraction: legacyPausedMedia.fraction,
      downloadedBytes: legacyPausedMedia.downloadedBytes,
      totalBytes: legacyPausedMedia.totalBytes,
      totalIsEstimate: legacyPausedMedia.totalIsEstimate,
      isMedia: legacyPausedMedia.isMedia,
      size: legacyPausedMedia.size,
      status: legacyPausedMedia.status
    })).toBe(0);
  });

  it('does not discard a legitimate small media estimate without contradictory progress', () => {
    const media = {
      isMedia: true,
      size: '~500 B',
      downloadedBytes: 500,
      totalBytes: undefined,
      totalIsEstimate: true
    } as const;

    expect(hasStaleTemporaryMediaEstimate(media)).toBe(false);
    expect(normalizePersistedDownloadProgress({
      id: 'small-media',
      url: 'https://youtube.com/watch?v=small',
      fileName: 'short.mkv',
      status: 'queued',
      category: 'Movies',
      dateAdded: '',
      ...media
    })).toMatchObject(media);
  });

  it('recognizes IEC-formatted temporary media estimates', () => {
    expect(hasStaleTemporaryMediaEstimate({
      isMedia: true,
      size: '~1.00 KiB',
      downloadedBytes: 2_048,
      totalBytes: undefined,
      totalIsEstimate: true
    })).toBe(true);
  });

  it('clears malformed persisted Torrent peer options', () => {
    const normalized = normalizePersistedDownloadProgress({
      id: 'malformed-torrent-options',
      url: 'magnet:?xt=urn:btih:bad',
      fileName: 'payload',
      status: 'queued',
      category: 'Other',
      dateAdded: '',
      isTorrent: true,
      connections: 16,
      torrentMaxPeers: 'not-a-number' as unknown as number,
      torrentPeerSpeedLimit: 0 as unknown as string,
      torrentCheckIntegrity: 'yes' as unknown as boolean,
      torrentTrackers: 123 as unknown as string,
      torrentExcludeTrackers: 123 as unknown as string,
      torrentTrackerConnectTimeout: 0,
      torrentTrackerTimeout: 604801,
      torrentTrackerInterval: -1,
      torrentStopTimeout: 604801,
      torrentPrioritizePiece: 'head=1G',
      torrentRemoveUnselectedFile: 'yes' as unknown as boolean,
      torrentEncryptionPolicy: 'arc4'
    });

    expect(normalized.torrentMaxPeers).toBeUndefined();
    expect(normalized.connections).toBeUndefined();
    expect(normalized.torrentPeerSpeedLimit).toBeUndefined();
    expect(normalized.torrentCheckIntegrity).toBeUndefined();
    expect(normalized.torrentTrackers).toBeUndefined();
    expect(normalized.torrentExcludeTrackers).toBeUndefined();
    expect(normalized.torrentTrackerConnectTimeout).toBeUndefined();
    expect(normalized.torrentTrackerTimeout).toBeUndefined();
    expect(normalized.torrentTrackerInterval).toBeUndefined();
    expect(normalized.torrentStopTimeout).toBeUndefined();
    expect(normalized.torrentPrioritizePiece).toBeUndefined();
    expect(normalized.torrentRemoveUnselectedFile).toBeUndefined();
    expect(normalized.torrentEncryptionPolicy).toBeUndefined();
  });

  it('drops zero-based persisted Torrent web-seed indices', () => {
    const normalized = normalizePersistedDownloadProgress({
      id: 'torrent-web-seed-indexes',
      url: 'magnet:?xt=urn:btih:bad',
      fileName: 'payload',
      status: 'queued',
      category: 'Other',
      dateAdded: '',
      isTorrent: true,
      torrentWebSeeds: [
        { fileIndex: 0, uri: 'https://mirror.example/zero' },
        { fileIndex: 1, uri: 'https://mirror.example/one' },
      ],
      torrentWebSeedsNative: [
        { fileIndex: 0, uri: 'https://mirror.example/native-zero' },
        { fileIndex: 1, uri: 'https://mirror.example/native-one' },
      ],
    });

    expect(normalized.torrentWebSeeds).toEqual([
      { fileIndex: 1, uri: 'https://mirror.example/one' },
    ]);
    expect(normalized.torrentWebSeedsNative).toEqual([
      { fileIndex: 1, uri: 'https://mirror.example/native-one' },
    ]);
  });

  it('migrates legacy Torrent credential context before restart resume', () => {
    const normalized = normalizePersistedDownloadProgress({
      id: 'legacy-torrent-credentials',
      url: 'torrent:0123456789abcdef0123456789abcdef01234567',
      fileName: 'payload',
      status: 'paused',
      category: 'Other',
      dateAdded: '',
      isTorrent: true,
      torrentPath: '/managed/legacy-torrent.torrent',
      torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
      username: 'browser-user',
      password: 'secret',
      headers: 'User-Agent: browser',
      cookies: 'session=metadata-only',
      credentialsRequired: true,
    });

    expect(normalized).toMatchObject({
      isTorrent: true,
      torrentPath: '/managed/legacy-torrent.torrent',
      torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(normalized.username).toBeUndefined();
    expect(normalized.password).toBeUndefined();
    expect(normalized.headers).toBeUndefined();
    expect(normalized.cookies).toBeUndefined();
    expect(normalized.credentialsRequired).toBeUndefined();
  });

  it('recovers an interrupted Torrent move without discarding the native destination marker', () => {
    const normalized = normalizePersistedDownloadProgress({
      id: 'interrupted-torrent-move',
      url: 'magnet:?xt=urn:btih:bad',
      fileName: 'payload',
      status: 'moving',
      category: 'Other',
      dateAdded: '',
      destination: '/downloads/new',
      torrentMoveDestination: '/downloads/new',
      torrentMoveRestoreStatus: 'paused'
    });

    expect(normalized.status).toBe('paused');
    expect(normalized.torrentMoveDestination).toBe('/downloads/new');
    expect(normalized.torrentMoveRestoreStatus).toBe('paused');
  });

  it('normalizes proxy settings for download dispatch', async () => {
    expect(normalizeCustomProxy('127.0.0.1', 8080)).toBe('http://127.0.0.1:8080');
    expect(normalizeCustomProxy('http://proxy.local:9000', 8080)).toBe('http://proxy.local:9000');
    expect(normalizeCustomProxy('http://proxy.local:80', 8080)).toBe('http://proxy.local');
    expect(normalizeCustomProxy('http://user:password@[::1]:80', 8080)).toBe('http://user:password@[::1]');
    expect(normalizeCustomProxy('http://[::1]', 8080)).toBe('http://[::1]:8080');
    expect(normalizeCustomProxy(' socks5://127.0.0.1 ', 1080)).toBe('socks5://127.0.0.1:1080');
    expect(normalizeCustomProxy('socks5h://[::1]:1100', 1080)).toBe('socks5h://[::1]:1100');
    expect(normalizeCustomProxy('socks5://127.0.0.1/invalid', 1080)).toBeNull();
    expect(normalizeCustomProxy('https://proxy.local', 8443)).toBeNull();
    expect(normalizeCustomProxy('127.0.0.1', NaN)).toBeNull();
    expect(normalizeCustomProxy('127.0.0.1:9000', 8080)).toBeNull();
    expect(normalizeCustomProxy('127.0.0.1/path', 8080)).toBeNull();
    expect(normalizeCustomProxy('[::1]', 8080)).toBe('http://[::1]:8080');

    expect(await getProxyArgs({
      proxyMode: 'none',
      proxyHost: '',
      proxyPort: 8080
    } as ReturnType<typeof useSettingsStore.getState>)).toBe('none');

    vi.mocked(ipc.invokeCommand).mockResolvedValueOnce(null);
    expect(await getProxyArgs({
      proxyMode: 'system',
      proxyHost: '',
      proxyPort: 8080
    } as ReturnType<typeof useSettingsStore.getState>)).toBe('none');

    vi.mocked(ipc.invokeCommand).mockRejectedValueOnce(new Error('system settings unavailable'));
    await expect(getProxyArgs({
      proxyMode: 'system',
      proxyHost: '',
      proxyPort: 8080
    } as ReturnType<typeof useSettingsStore.getState>)).rejects.toThrow(
      'System proxy configuration could not be read: system settings unavailable'
    );

    expect(await getProxyArgs({
      proxyMode: 'custom',
      proxyHost: 'http://127.0.0.1',
      proxyPort: 1080
    } as ReturnType<typeof useSettingsStore.getState>)).toBe('http://127.0.0.1:1080');

    await expect(getProxyArgs({
      proxyMode: 'custom',
      proxyHost: 'socks5h://',
      proxyPort: 1080
    } as ReturnType<typeof useSettingsStore.getState>)).rejects.toThrow();

  });

  it('keeps an item queued when system proxy resolution fails closed', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      proxyMode: 'system'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'get_system_proxy') {
        throw new Error('system settings unavailable');
      }
      return undefined;
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'system-proxy-blocked',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: ''
      }] as any[],
      backendRegisteredIds: new Set()
    });

    await expect(dispatchItem('system-proxy-blocked')).resolves.toBe(false);

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      lastError: 'System proxy configuration could not be read: system settings unavailable. Choose No Proxy or try again.'
    });
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
  });

  it('does not attach a stale proxy error after a queue row is paused during lookup', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      proxyMode: 'system'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'proxy-pause-race',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'staged',
        category: 'Other',
        dateAdded: '',
        queueId: 'proxy-race'
      }] as any[],
      backendRegisteredIds: new Set(),
      pendingOrder: []
    });

    let rejectProxy!: (error: Error) => void;
    const proxyLookup = new Promise<never>((_resolve, reject) => { rejectProxy = reject; });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'get_system_proxy') return proxyLookup as never;
      if (command === 'pause_download') return true as never;
      return undefined as never;
    });

    const starting = useDownloadStore.getState().startQueue('proxy-race');
    await vi.waitFor(() => expect(ipc.invokeCommand).toHaveBeenCalledWith('get_system_proxy'));

    await useDownloadStore.getState().pauseDownload('proxy-pause-race');
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({ status: 'paused' });
    rejectProxy(new Error('system settings unavailable'));

    await expect(starting).resolves.toEqual([]);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({ status: 'paused' });
    expect(useDownloadStore.getState().downloads[0].lastError).toBeUndefined();
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
  });

  it('keeps destination permission failures retryable before backend admission', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') {
        throw new Error('Internal error: destination access retryable: Firelink could not write to the selected folder; grant access and retry');
      }
      return undefined;
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'destination-permission',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'ready',
        category: 'Other',
        dateAdded: ''
      }] as any[],
      backendRegisteredIds: new Set()
    });

    await expect(dispatchItem('destination-permission')).resolves.toBe(false);

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'ready',
      lastError: 'Firelink could not write to the selected folder; grant access and retry',
      lastErrorKind: 'destinationAccess'
    });
  });

  it('matches site logins by host, wildcard host, path, and full URL patterns', () => {
    const settings = {
      siteLogins: [
        { id: 'host', urlPattern: 'example.com', username: 'host' },
        { id: 'wildcard', urlPattern: '*.cdn.example.com', username: 'wildcard' },
        { id: 'broad', urlPattern: '*.example.com', username: 'broad' },
        { id: 'path', urlPattern: 'secure.example.com/private/*', username: 'path' },
        { id: 'url', urlPattern: 'https://downloads.example.net/releases/*', username: 'url' }
      ]
    } as ReturnType<typeof useSettingsStore.getState>;

    expect(getSiteLogin('https://example.com/file.zip', settings)?.id).toBe('host');
    expect(getSiteLogin('https://assets.cdn.example.com/file.zip', settings)?.id).toBe('wildcard');
    expect(getSiteLogin('https://secure.example.com/private/file.zip', settings)?.id).toBe('path');
    expect(getSiteLogin('https://downloads.example.net/releases/app.zip', settings)?.id).toBe('url');
    expect(getSiteLogin('https://secure.example.com/public/file.zip', settings)?.id).toBe('broad');
    expect(getSiteLogin('https://unrelated.example.org/public/file.zip', settings)).toBeNull();
  });

  it('Start Queue dispatches exactly once for mixed dispatched/undispatched items', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: '1', url: 'http://test1', fileName: 'f1', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: true },
        { id: '2', url: 'http://test2', fileName: 'f2', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
      backendRegisteredIds: new Set(['1']), // 1 is already registered, so it skips dispatch
      pendingOrder: ['1'],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['1', '2'];
      return undefined;
    });

    const dispatched = await useDownloadStore.getState().startQueue('MAIN');
    expect(dispatched).toEqual(['1', '2']);

    const calls = vi.mocked(ipc.invokeCommand).mock.calls;
    const enqueues = calls.filter(c => c[0] === 'enqueue_download');
    expect(enqueues.length).toBe(1);
    expect((enqueues[0] as any)[1].item.id).toBe('2');
  });

  it('honors a queue reorder for rows not yet dispatched by an in-flight start', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'first', url: 'http://first', fileName: 'first', destination: '/tmp', status: 'staged', category: 'Other', dateAdded: '', queueId: 'start-reorder', queuePosition: 0 },
        { id: 'second', url: 'http://second', fileName: 'second', destination: '/tmp', status: 'staged', category: 'Other', dateAdded: '', queueId: 'start-reorder', queuePosition: 1 },
        { id: 'third', url: 'http://third', fileName: 'third', destination: '/tmp', status: 'staged', category: 'Other', dateAdded: '', queueId: 'start-reorder', queuePosition: 2 },
      ] as any[],
      backendRegisteredIds: new Set(),
      pendingOrder: [],
    });

    let resolveFirstEnqueue!: (value: { id: string; filename: string }) => void;
    const firstEnqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveFirstEnqueue = resolve;
    });
    const enqueuedIds: string[] = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'enqueue_download') {
        const id = (args as { item: { id: string } }).item.id;
        enqueuedIds.push(id);
        if (id === 'first') return firstEnqueue as never;
        return { id, filename: id } as never;
      }
      if (command === 'get_pending_order') return [...enqueuedIds] as never;
      return undefined;
    });

    const starting = useDownloadStore.getState().startQueue('start-reorder');
    await vi.waitFor(() => expect(enqueuedIds).toEqual(['first']));

    await useDownloadStore.getState().moveManyInQueueToPosition('third', 'start-reorder', 0);
    resolveFirstEnqueue({ id: 'first', filename: 'first' });

    await expect(starting).resolves.toEqual(['first', 'third', 'second']);
    expect(enqueuedIds).toEqual(['first', 'third', 'second']);
  });

  it('repairs stale queued backend registrations before accepting a queue start', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'stale', url: 'http://test', fileName: 'f', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: true },
      ] as any[],
      backendRegisteredIds: new Set(['stale']),
      pendingOrder: [],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'resume_download') return false;
      if (cmd === 'get_pending_order') return ['stale'];
      return undefined;
    });

    expect(await useDownloadStore.getState().startQueue('MAIN')).toEqual(['stale']);

    const calls = vi.mocked(ipc.invokeCommand).mock.calls;
    expect(calls.some(call => call[0] === 'resume_download')).toBe(true);
    expect(calls.some(call => call[0] === 'enqueue_download')).toBe(true);
  });

  it('pauses a queued backend-registered row if pauseQueue supersedes its in-flight resume', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'queued-reg', url: 'http://test', fileName: 'f', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: true },
      ] as any[],
      backendRegisteredIds: new Set(['queued-reg']),
      pendingOrder: [],
    });

    let resolveResume!: (value: boolean) => void;
    const resumePromise = new Promise<boolean>(resolve => {
      resolveResume = resolve;
    });
    const pauseCalls: string[] = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'resume_download') return resumePromise;
      if (cmd === 'pause_download') {
        pauseCalls.push((args as { id: string }).id);
        return true;
      }
      return undefined;
    });

    const starting = useDownloadStore.getState().startQueue('MAIN');
    await vi.waitFor(() => {
      expect(vi.mocked(ipc.invokeCommand).mock.calls.some(call => call[0] === 'resume_download')).toBe(true);
    });

    const pausing = useDownloadStore.getState().pauseQueue('MAIN');
    resolveResume(true);

    await expect(starting).resolves.toEqual([]);
    await pausing;
    expect(pauseCalls).toEqual(['queued-reg']);
  });

  it('does not overwrite a downloading event received while starting a queue', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: '1', url: 'http://test1', fileName: 'f1', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'enqueue_download') {
        useDownloadStore.getState().updateDownload('1', {
          status: 'downloading',
          speed: '1 MB/s',
          eta: '10s'
        });
      }
      if (cmd === 'get_pending_order') return ['1'];
      return undefined;
    });

    expect(await useDownloadStore.getState().startQueue('MAIN')).toEqual(['1']);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'downloading',
      speed: '1 MB/s',
      eta: '10s',
      hasBeenDispatched: true
    });
  });

  it('dispatches normal reliability and adaptive mirror settings to the native queue', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      minimumNormalDownloadSpeedKiB: 64,
      retryNotFoundErrors: true,
      adaptiveMirrorSelection: false,
    } as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [
        { id: 'reliable', url: 'https://example.test/file', fileName: 'file.bin', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') return { id: 'reliable', filename: 'file.bin' } as never;
      if (command === 'get_pending_order') return ['reliable'] as never;
      return undefined;
    });

    await useDownloadStore.getState().startQueue('MAIN');

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          minimum_normal_download_speed_kib: 64,
          retry_not_found_errors: true,
          adaptive_mirror_selection: false,
        })
      })
    );
  });

  it('does not resurrect a row removed while its backend enqueue is in flight', async () => {
    const initialGeneration = currentDownloadLifecycleGeneration('late');
    useDownloadStore.setState({
      downloads: [
        { id: 'late', url: 'http://test', fileName: 'late.bin', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
    });

    let resolveEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'enqueue_download') return enqueue as never;
      if (command === 'get_pending_order') return Promise.resolve(['late']) as never;
      return Promise.resolve(undefined) as never;
    });

    const start = useDownloadStore.getState().startQueue('MAIN');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'late' }) })
      );
    });

    const remove = useDownloadStore.getState().removeDownload('late');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'cancel_enqueue_generation',
        expect.objectContaining({ id: 'late' })
      );
    });
    resolveEnqueue({ id: 'late', filename: 'late.bin' });
    await remove;

    await expect(start).resolves.toEqual([]);
    expect(useDownloadStore.getState().downloads).toEqual([]);
    expect(useDownloadStore.getState().backendRegisteredIds.has('late')).toBe(false);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'remove_download')
    ).toHaveLength(2);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.some(([command, args]) =>
        command === 'remove_download'
        && (args as { expectedLifecycleGeneration?: string })?.expectedLifecycleGeneration === initialGeneration
      )
    ).toBe(true);
  });

  it('does not expose allocation while admission is merely blocked', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'allocation-phase',
        url: 'https://example.test/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
        queueId: 'MAIN',
      }] as any[],
      backendRegisteredIds: new Set(),
      allocationPendingIds: new Set(),
    });

    let resolveEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'enqueue_download') return enqueue as never;
      if (command === 'get_pending_order') return Promise.resolve(['allocation-phase']) as never;
      return Promise.resolve(undefined) as never;
    });

    const dispatch = dispatchItem('allocation-phase');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'allocation-phase' }) })
      );
    });
    expect(useDownloadStore.getState().allocationPendingIds.has('allocation-phase')).toBe(false);

    resolveEnqueue({ id: 'allocation-phase', filename: 'file.bin' });
    await expect(dispatch).resolves.toBe(true);
    expect(useDownloadStore.getState().allocationPendingIds.has('allocation-phase')).toBe(false);
  });

  it('does not expose Torrent allocation while admission is merely blocked and strips metadata credentials', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'torrent-allocation-phase',
        url: 'torrent:0123456789abcdef0123456789abcdef01234567',
        fileName: 'payload',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
        queueId: 'MAIN',
        isTorrent: true,
        torrentFileAllocation: 'prealloc',
        username: 'browser-user',
        password: 'secret',
        headers: 'User-Agent: browser',
        cookies: 'session=metadata-only',
      }] as any[],
      backendRegisteredIds: new Set(),
      allocationPendingIds: new Set(),
    });

    let resolveEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string, args?: unknown) => {
      if (command === 'enqueue_download') {
        expect((args as { item: { username: string | null; password: string | null; headers: string | null; cookies: string | null } }).item)
          .toMatchObject({ username: null, password: null, headers: null, cookies: null });
        return enqueue as never;
      }
      if (command === 'get_pending_order') return Promise.resolve(['torrent-allocation-phase']) as never;
      return Promise.resolve(undefined) as never;
    });

    const dispatch = dispatchItem('torrent-allocation-phase');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'torrent-allocation-phase' }) })
      );
    });
    expect(useDownloadStore.getState().allocationPendingIds.has('torrent-allocation-phase')).toBe(false);

    resolveEnqueue({ id: 'torrent-allocation-phase', filename: 'payload' });
    await expect(dispatch).resolves.toBe(true);
    expect(useDownloadStore.getState().allocationPendingIds.has('torrent-allocation-phase')).toBe(false);
  });

  it('clears allocation state when a terminal status wins the race', () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'allocation-terminal',
        url: 'https://example.test/file.bin',
        fileName: 'file.bin',
        status: 'downloading',
        category: 'Other',
        dateAdded: '',
      }] as any[],
      allocationPendingIds: new Set(['allocation-terminal']),
    });

    useDownloadStore.getState().updateDownload('allocation-terminal', {
      status: 'failed',
      lastError: 'disk full',
    });

    expect(useDownloadStore.getState().allocationPendingIds.has('allocation-terminal')).toBe(false);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'failed',
      lastError: 'disk full',
    });
  });

  it('re-enqueues queued transfer edits only after an obsolete dispatch is removed', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'edited', url: 'http://test', fileName: 'old.bin', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false, speedLimit: '128K' },
      ] as any[],
    });

    let resolveFirstEnqueue!: (value: { id: string; filename: string }) => void;
    const firstEnqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveFirstEnqueue = resolve;
    });
    let enqueueCount = 0;
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'enqueue_download') {
        enqueueCount += 1;
        return (enqueueCount === 1
          ? firstEnqueue
          : Promise.resolve({ id: 'edited', filename: 'old.bin' })) as never;
      }
      if (command === 'get_pending_order') return Promise.resolve(['edited']) as never;
      return Promise.resolve(undefined) as never;
    });

    const start = useDownloadStore.getState().startQueue('MAIN');
    await vi.waitFor(() => expect(enqueueCount).toBe(1));
    const update = useDownloadStore.getState().applyProperties('edited', { speedLimit: '512K' });
    resolveFirstEnqueue({ id: 'edited', filename: 'old.bin' });

    await expect(update).resolves.toBeUndefined();
    await expect(start).resolves.toEqual([]);
    expect(enqueueCount).toBe(2);
    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
      'get_pending_order',
      { queueId: 'MAIN' }
    );
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      fileName: 'old.bin',
      speedLimit: '512K',
      hasBeenDispatched: true,
    });
  });

  it('settles an in-flight dispatch before pausing so it cannot start after pause succeeds', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'paused', url: 'http://test', fileName: 'paused.bin', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
    });

    let resolveEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'enqueue_download') return enqueue as never;
      return Promise.resolve(undefined) as never;
    });

    const start = useDownloadStore.getState().startQueue('MAIN');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'paused' }) })
      );
    });
    const pause = useDownloadStore.getState().pauseDownload('paused');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'cancel_enqueue_generation',
        expect.objectContaining({ id: 'paused' })
      );
    });
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.some(([command]) => command === 'pause_download')
    ).toBe(false);
    resolveEnqueue({ id: 'paused', filename: 'paused.bin' });

    await expect(pause).resolves.toBeUndefined();
    await expect(start).resolves.toEqual([]);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({ status: 'paused' });
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'remove_download')
    ).toHaveLength(1);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'pause_download')
    ).toHaveLength(1);
  });

  it('resumeDownload unregisters ID and re-dispatches if un-resumable', async () => {
    let enqueueGeneration: string | undefined;
    const initialGeneration = BigInt(currentDownloadLifecycleGeneration('resume-generation'));
    useDownloadStore.setState({
      downloads: [
        { id: 'resume-generation', url: 'http://test1', fileName: 'f1', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: true },
      ] as any[],
      backendRegisteredIds: new Set(['resume-generation']),
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'resume_download') return false; // Not resumable
      if (cmd === 'enqueue_download') {
        enqueueGeneration = (args as { item: { lifecycle_generation: string } }).item.lifecycle_generation;
        return { id: 'resume-generation', filename: 'f1' };
      }
      if (cmd === 'get_pending_order') return ['resume-generation'];
      return undefined;
    });

    await useDownloadStore.getState().resumeDownload('resume-generation');

    // It should have called resume_download, then unregistered, then enqueue_download
    const calls = vi.mocked(ipc.invokeCommand).mock.calls;
    expect(calls.some(c => c[0] === 'resume_download')).toBe(true);
    expect(calls.some(c => c[0] === 'enqueue_download')).toBe(true);
    expect(calls.find(c => c[0] === 'resume_download')?.[1]).toEqual({
      id: 'resume-generation',
      queueId: 'MAIN',
      lifecycleGeneration: initialGeneration.toString()
    });
    expect(enqueueGeneration).toBe((initialGeneration + 1n).toString());
    expect(useDownloadStore.getState().downloads[0].lastTry).toEqual(expect.any(String));
    expect(useDownloadStore.getState().backendRegisteredIds.has('resume-generation')).toBe(true); // Re-registered by dispatchItem
  });

  it('coalesces duplicate resume actions while the backend transition is in flight', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'resume-double-submit',
        url: 'http://test1',
        fileName: 'f1',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        hasBeenDispatched: true
      }] as any[],
      backendRegisteredIds: new Set(['resume-double-submit'])
    });

    let releaseResume!: () => void;
    const resumeReleased = new Promise<void>(resolve => {
      releaseResume = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'resume_download') {
        await resumeReleased;
        return true;
      }
      return undefined;
    });

    const first = useDownloadStore.getState().resumeDownload('resume-double-submit');
    await vi.waitFor(() => {
      expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'resume_download'))
        .toHaveLength(1);
    });
    const second = useDownloadStore.getState().resumeDownload('resume-double-submit');

    expect(second).toBe(first);
    releaseResume();
    await Promise.all([first, second]);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'resume_download')
    ).toHaveLength(1);
  });

  it('does not re-enqueue when the existing resume RPC fails', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'resume-rpc-error', url: 'http://test1', fileName: 'f1', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: true },
      ] as any[],
      backendRegisteredIds: new Set(['resume-rpc-error']),
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'resume_download') throw new Error('aria2 RPC unavailable');
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('resume-rpc-error')).resolves.toBe(false);

    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.some(([command]) => command === 'enqueue_download')
    ).toBe(false);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'paused',
      lastTry: expect.any(String),
    });
  });

  it('starts a selected queue block in selection order and moves pending rows to the front', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'other', url: 'http://other', fileName: 'other', destination: '/tmp', status: 'staged', category: 'Other', dateAdded: '', queueId: 'selection-queue', queuePosition: 0 },
        { id: 'selected-a', url: 'http://a', fileName: 'a', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'selection-queue', queuePosition: 1, hasBeenDispatched: true },
        { id: 'selected-b', url: 'http://b', fileName: 'b', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'selection-queue', queuePosition: 2, hasBeenDispatched: true },
      ] as any[],
      backendRegisteredIds: new Set(['selected-a', 'selected-b'])
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'begin_queue_dispatch_hold') return `hold-${(args as { queueId: string }).queueId}`;
      if (command === 'renew_queue_dispatch_hold') return true;
      if (command === 'end_queue_dispatch_hold') return true;
      if (command === 'enqueue_download') {
        const id = (args as { item: { id: string } }).item.id;
        return { id, filename: id };
      }
      if (command === 'get_pending_order') return ['selected-b', 'selected-a', 'other'];
      if (command === 'move_many_in_queue') return ['selected-b', 'selected-a', 'other'];
      return undefined;
    });

    await expect(useDownloadStore.getState().startSelected(['selected-b', 'selected-a'])).resolves.toBe(2);

    const enqueueIds = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'enqueue_download')
      .map(([, args]) => (args as { item: { id: string } }).item.id);
    expect(enqueueIds).toEqual(['selected-b', 'selected-a']);
    const beginHoldCall = vi.mocked(ipc.invokeCommand).mock.calls
      .findIndex(([command]) => command === 'begin_queue_dispatch_hold');
    const enqueueCall = vi.mocked(ipc.invokeCommand).mock.calls
      .findIndex(([command]) => command === 'enqueue_download');
    expect(vi.mocked(ipc.invokeCommand).mock.invocationCallOrder[beginHoldCall])
      .toBeLessThan(vi.mocked(ipc.invokeCommand).mock.invocationCallOrder[enqueueCall]);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('move_many_in_queue', {
      ids: ['selected-b', 'selected-a'],
      queueId: 'selection-queue',
      direction: 'up',
      targetIndex: 0,
    });
    expect(useDownloadStore.getState().downloads.map(item => item.id)).toEqual([
      'other',
      'selected-a',
      'selected-b',
    ]);
    expect(useDownloadStore.getState().downloads.find(item => item.id === 'selected-b')?.queuePosition).toBe(0);
    expect(useDownloadStore.getState().downloads.find(item => item.id === 'selected-a')?.queuePosition).toBe(1);
  });

  it('resumes a selected block whose paused rows were never dispatched', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'selected-undispatched-a', url: 'http://a', fileName: 'a', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'selection-undispatched', queuePosition: 0, hasBeenDispatched: false },
        { id: 'selected-undispatched-b', url: 'http://b', fileName: 'b', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'selection-undispatched', queuePosition: 1, hasBeenDispatched: false },
      ] as any[],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'begin_queue_dispatch_hold') return `hold-${(args as { queueId: string }).queueId}`;
      if (command === 'renew_queue_dispatch_hold') return true;
      if (command === 'end_queue_dispatch_hold') return true;
      if (command === 'enqueue_download') {
        const id = (args as { item: { id: string } }).item.id;
        return { id, filename: id };
      }
      if (command === 'get_pending_order') return ['selected-undispatched-a', 'selected-undispatched-b'];
      if (command === 'move_many_in_queue') return ['selected-undispatched-a', 'selected-undispatched-b'];
      return undefined;
    });

    await expect(useDownloadStore.getState().startSelected([
      'selected-undispatched-a',
      'selected-undispatched-b'
    ])).resolves.toBe(2);

    const enqueueIds = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'enqueue_download')
      .map(([, args]) => (args as { item: { id: string } }).item.id);
    expect(enqueueIds).toEqual(['selected-undispatched-a', 'selected-undispatched-b']);
  });

  it('automatically retries credential-marked rows during a selected start', async () => {
    useDownloadStore.setState({
      downloads: [
        {
          id: 'selected-with-credentials',
          url: 'http://with-credentials',
          fileName: 'with-credentials',
          destination: '/tmp',
          status: 'paused',
          category: 'Other',
          dateAdded: '',
          queueId: 'selection-credential-scope',
          queuePosition: 0,
          password: 'secret',
        },
        {
          id: 'selected-without-credentials',
          url: 'http://without-credentials',
          fileName: 'without-credentials',
          destination: '/tmp',
          status: 'paused',
          category: 'Other',
          dateAdded: '',
          queueId: 'selection-credential-scope',
          queuePosition: 1,
          credentialsRequired: true,
        },
      ] as any[],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'begin_queue_dispatch_hold') return `hold-${(args as { queueId: string }).queueId}`;
      if (command === 'renew_queue_dispatch_hold') return true;
      if (command === 'end_queue_dispatch_hold') return true;
      if (command === 'enqueue_download') {
        const item = (args as { item: { id: string; password: string | null } }).item;
        return { id: item.id, filename: item.id };
      }
      if (command === 'get_pending_order') return [
        'selected-with-credentials',
        'selected-without-credentials',
      ];
      if (command === 'move_many_in_queue') return [
        'selected-with-credentials',
        'selected-without-credentials',
      ];
      return undefined;
    });

    await expect(useDownloadStore.getState().startSelected([
      'selected-with-credentials',
      'selected-without-credentials',
    ])).resolves.toBe(2);

    const enqueues = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'enqueue_download')
      .map(([, args]) => (args as { item: { id: string; password: string | null } }).item);
    expect(enqueues).toEqual([
      expect.objectContaining({ id: 'selected-with-credentials', password: 'secret' }),
      expect.objectContaining({ id: 'selected-without-credentials', password: null }),
    ]);
  });

  it('releases the selected queue hold when re-enqueue fails', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'selected-failure', url: 'http://failure', fileName: 'failure', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'selected-failure-queue' },
      ] as any[],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'begin_queue_dispatch_hold') return 'failure-hold';
      if (command === 'renew_queue_dispatch_hold') return true;
      if (command === 'end_queue_dispatch_hold') return true;
      if (command === 'enqueue_download') throw new Error('queue persistence unavailable');
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    await expect(useDownloadStore.getState().startSelected(['selected-failure'])).resolves.toBe(0);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('end_queue_dispatch_hold', {
      queueId: 'selected-failure-queue',
      token: 'failure-hold',
    });
  });

  it('pauses queued items through the global pause action', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'queued-one', url: 'http://one', fileName: 'one', status: 'queued', category: 'Other', dateAdded: '', queueId: 'pause-queue' },
        { id: 'queued-two', url: 'http://two', fileName: 'two', status: 'queued', category: 'Other', dateAdded: '', queueId: 'pause-queue' },
        { id: 'staged-one', url: 'http://staged', fileName: 'staged', status: 'staged', category: 'Other', dateAdded: '', queueId: 'pause-queue' },
      ] as any[],
      backendRegisteredIds: new Set(['queued-one', 'queued-two', 'staged-one']),
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(true as never);

    await expect(useDownloadStore.getState().pauseAll()).resolves.toBe(3);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'pause_download')
    ).toHaveLength(3);
    expect(useDownloadStore.getState().downloads.every(item => item.status === 'paused')).toBe(true);
  });

  it('locally pauses an unregistered staged row when native owns no lifecycle', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'unregistered-staged', status: 'staged', queueId: 'local-pause', speed: '1 MiB/s', eta: '2s' }
      ] as any[],
      backendRegisteredIds: new Set(),
      pendingOrder: [],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'pause_download') return false as never;
      return undefined as never;
    });

    await useDownloadStore.getState().pauseDownload('unregistered-staged');

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'paused',
      speed: '-',
      eta: '-',
    });
    expect(useDownloadStore.getState().pendingOrder).not.toContain('unregistered-staged');
    expect(ipc.invokeCommand).toHaveBeenCalledWith('pause_download', { id: 'unregistered-staged' });
  });

  it('moves a paused row behind the remaining runnable queue rows', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'active', status: 'downloading', queueId: 'ordered-pause', queuePosition: 0 },
        { id: 'queued-one', status: 'queued', queueId: 'ordered-pause', queuePosition: 1 },
        { id: 'pause-target', status: 'queued', queueId: 'ordered-pause', queuePosition: 2 },
        { id: 'queued-two', status: 'queued', queueId: 'ordered-pause', queuePosition: 3 }
      ] as any[],
      backendRegisteredIds: new Set(['active', 'queued-one', 'pause-target', 'queued-two']),
      pendingOrder: ['queued-one', 'pause-target', 'queued-two']
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(true as never);

    await useDownloadStore.getState().pauseDownload('pause-target');

    const ordered = useDownloadStore.getState().downloads
      .filter(download => download.queueId === 'ordered-pause')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
    expect(ordered.map(download => download.id)).toEqual([
      'active', 'queued-one', 'queued-two', 'pause-target'
    ]);
    expect(ordered.map(download => download.queuePosition)).toEqual([0, 1, 2, 3]);
    expect(useDownloadStore.getState().pendingOrder).toEqual(['queued-one', 'queued-two']);
    expect(useDownloadStore.getState().downloads.find(download => download.id === 'pause-target')?.status)
      .toBe('paused');
  });

  it('does not let a queue pause lose a selected start in flight', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'race-first', url: 'http://first', fileName: 'first', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'race-selected', queuePosition: 0 },
        { id: 'race-second', url: 'http://second', fileName: 'second', destination: '/tmp', status: 'paused', category: 'Other', dateAdded: '', queueId: 'race-selected', queuePosition: 1 },
      ] as any[],
    });

    let releaseEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      releaseEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'begin_queue_dispatch_hold') return 'hold-race-selected';
      if (command === 'renew_queue_dispatch_hold') return true;
      if (command === 'end_queue_dispatch_hold') return true;
      if (command === 'enqueue_download') return enqueue;
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    const start = useDownloadStore.getState().startSelected(['race-first', 'race-second']);
    await vi.waitFor(() => {
      expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'race-first' }) })
      );
    });

    const generationBeforePause = currentDownloadLifecycleGeneration('race-first');
    const pause = useDownloadStore.getState().pauseQueue('race-selected');
    await vi.waitFor(() => {
      expect(currentDownloadLifecycleGeneration('race-first'))
        .toBe((BigInt(generationBeforePause) + 1n).toString());
      expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
        'cancel_enqueue_generation',
        { id: 'race-first', generation: generationBeforePause }
      );
    });
    releaseEnqueue({ id: 'race-first', filename: 'first' });

    await expect(start).resolves.toBe(0);
    await expect(pause).resolves.toBe(1);
    expect(useDownloadStore.getState().downloads.map(item => item.status)).toEqual(['paused', 'paused']);
    expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'pause_download'))
      .toHaveLength(1);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('end_queue_dispatch_hold', {
      queueId: 'race-selected',
      token: 'hold-race-selected',
    });
  });

  it('cleans an accepted backend enqueue when queue reconciliation fails', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'enqueue-reconcile-error', url: 'http://test1', fileName: 'f1', destination: '/tmp', status: 'queued', category: 'Other', dateAdded: '', queueId: 'MAIN', hasBeenDispatched: false },
      ] as any[],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'enqueue_download') return { id: 'enqueue-reconcile-error', filename: 'f1' };
      if (cmd === 'get_pending_order') throw new Error('queue state unavailable');
      return undefined;
    });

    await expect(useDownloadStore.getState().startQueue('MAIN')).resolves.toEqual([]);

    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.some(([command]) => command === 'remove_download')
    ).toBe(true);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'failed',
      lastError: 'queue state unavailable',
    });
  });


  it('adds to the selected queue without dispatching', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'queue-b', name: 'Downloads', isMain: false }
      ]
    });
    await useDownloadStore.getState().addDownload({
      id: 'queue-1',
      url: 'https://example.com/queue.bin',
      fileName: 'queue.bin',
      category: 'Other',
      dateAdded: ''
    }, { type: 'add-to-queue', queueId: 'queue-b' });

    const item = useDownloadStore.getState().downloads[0];
    expect(item.status).toBe('staged');
    expect(item.queueId).toBe('queue-b');
    expect(item.queuePosition).toBe(0);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
  });

  it('checks queue membership again after asynchronous destination resolution', async () => {
    const main = { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true };
    useDownloadStore.setState({ queues: [main, { id: 'removed', name: 'Temporary', isMain: false }] });
    const admission = useDownloadStore.getState().addDownload({
      id: 'late-draft', url: 'https://example.com/item', fileName: 'item',
      category: 'Other', dateAdded: '',
    }, { type: 'add-to-queue', queueId: 'removed' });
    useDownloadStore.setState({ queues: [main] });
    await expect(admission).rejects.toThrow('Queue no longer exists.');
    expect(useDownloadStore.getState().downloads).toEqual([]);
  });

  it('rejects Add-to-Queue admission when the selected queue was deleted', async () => {
    useDownloadStore.setState({
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }]
    });

    await expect(useDownloadStore.getState().addDownload({
      id: 'orphaned-queue-row',
      url: 'https://example.com/orphaned.bin',
      fileName: 'orphaned.bin',
      category: 'Other',
      dateAdded: ''
    }, { type: 'add-to-queue', queueId: 'deleted-queue' })).rejects.toThrow('Queue no longer exists.');

    expect(useDownloadStore.getState().downloads).toEqual([]);
    expect(vi.mocked(ipc.invokeCommand)).not.toHaveBeenCalledWith('db_commit_download_state', expect.anything());
  });

  it('waits for durable admission before dispatching a start-now download', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const events: string[] = [];
    let releaseCommit!: () => void;
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>(resolve => {
      signalCommitStarted = resolve;
    });
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'db_commit_download_state') {
        events.push('commit-start');
        signalCommitStarted();
        await commitGate;
        events.push('commit-complete');
        return undefined;
      }
      if (command === 'enqueue_download') {
        events.push('enqueue');
        return { id: 'durable-admission', filename: 'file.bin' };
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    try {
      const adding = useDownloadStore.getState().addDownload({
        id: 'durable-admission',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        category: 'Other',
        dateAdded: ''
      }, { type: 'start-now' });

      await commitStarted;
      expect(events).toEqual(['commit-start']);
      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());

      releaseCommit();
      await expect(adding).resolves.toBe(true);
      const enqueueIndex = events.indexOf('enqueue');
      expect(enqueueIndex).toBeGreaterThan(0);
      expect(events.slice(0, enqueueIndex).filter(event => event === 'commit-start').length)
        .toBe(events.slice(0, enqueueIndex).filter(event => event === 'commit-complete').length);
    } finally {
      disposePersistence();
    }
  });

  it('does not dispatch when durable admission fails', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'db_commit_download_state') {
        throw new Error('database unavailable');
      }
      if (command === 'enqueue_download') {
        throw new Error('enqueue must not run');
      }
      return undefined;
    });

    try {
      await expect(useDownloadStore.getState().addDownload({
        id: 'durable-admission-failure',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        category: 'Other',
        dateAdded: ''
      }, { type: 'start-now' })).resolves.toBe(false);
      expect(useDownloadStore.getState().downloads[0]).toMatchObject({
        id: 'durable-admission-failure',
        status: 'failed',
        lastError: 'database unavailable'
      });
      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
    } finally {
      disposePersistence();
    }
  });

  it('does not enqueue after a lifecycle is invalidated during durable admission', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    let releaseCommit!: () => void;
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>(resolve => {
      signalCommitStarted = resolve;
    });
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'db_commit_download_state') {
        signalCommitStarted();
        await commitGate;
        return undefined;
      }
      if (command === 'enqueue_download') {
        throw new Error('stale dispatch must not enqueue');
      }
      return undefined;
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'admission-lifecycle-race',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: ''
      }] as any[]
    });

    try {
      const dispatching = dispatchItem('admission-lifecycle-race');
      await commitStarted;
      const pausing = useDownloadStore.getState().pauseDownload('admission-lifecycle-race');
      releaseCommit();

      await expect(dispatching).resolves.toBe(false);
      await expect(pausing).resolves.toBeUndefined();
      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
      expect(useDownloadStore.getState().downloads[0].status).toBe('paused');
    } finally {
      disposePersistence();
    }
  });

  it('waits for the latest full snapshot when state changes during a durable commit', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const persistedIds: string[] = [];
    let releaseFirstCommit!: () => void;
    let signalFirstCommit!: () => void;
    const firstCommitStarted = new Promise<void>(resolve => {
      signalFirstCommit = resolve;
    });
    const firstCommitGate = new Promise<void>(resolve => {
      releaseFirstCommit = resolve;
    });
    let commitCount = 0;
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: any) => {
      if (command === 'db_commit_download_state') {
        persistedIds.push((JSON.parse(args.downloadsData) as Array<{ id: string }>)[0]?.id || 'empty');
        commitCount += 1;
        if (commitCount === 1) {
          signalFirstCommit();
          await firstCommitGate;
        }
        return undefined;
      }
      return undefined;
    });
    const first = {
      id: 'commit-first',
      url: 'https://example.com/first',
      fileName: 'first.bin',
      status: 'ready' as const,
      category: 'Other' as const,
      dateAdded: ''
    };
    const second = { ...first, id: 'commit-second', fileName: 'second.bin' };

    try {
      useDownloadStore.setState({ downloads: [first] as any[] });
      await firstCommitStarted;
      const committing = commitDownloadState();
      useDownloadStore.setState({ downloads: [second] as any[] });
      releaseFirstCommit();

      await committing;
      expect(persistedIds).toEqual(['commit-first', 'commit-second']);
    } finally {
      disposePersistence();
    }
  });

  it('does not leave an older in-flight snapshot after state returns to the committed value', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const persistedIds: string[] = [];
    let releaseFirstCommit!: () => void;
    let signalFirstCommit!: () => void;
    const firstCommitStarted = new Promise<void>(resolve => {
      signalFirstCommit = resolve;
    });
    const firstCommitGate = new Promise<void>(resolve => {
      releaseFirstCommit = resolve;
    });
    let commitCount = 0;
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: any) => {
      if (command === 'db_commit_download_state') {
        const records = JSON.parse(args.downloadsData) as Array<{ id: string }>;
        persistedIds.push(records[0]?.id || 'empty');
        commitCount += 1;
        if (commitCount === 1) {
          signalFirstCommit();
          await firstCommitGate;
        }
        return undefined;
      }
      return undefined;
    });

    try {
      const first = {
        id: 'snapshot-a',
        url: 'https://example.com/a',
        fileName: 'a.bin',
        status: 'ready' as const,
        category: 'Other' as const,
        dateAdded: ''
      };
      const second = { ...first, id: 'snapshot-b', fileName: 'b.bin' };
      useDownloadStore.setState({ downloads: [first] as any[] });
      await firstCommitStarted;
      useDownloadStore.setState({ downloads: [second] as any[] });
      useDownloadStore.setState({ downloads: [first] as any[] });

      releaseFirstCommit();
      await flushDownloadPersistence();

      expect(persistedIds).toEqual(['snapshot-a', 'snapshot-a']);
    } finally {
      disposePersistence();
    }
  });

  it('skips db_commit_download_state on volatile progress ticks between checkpoints', async () => {
    const downloading = {
      id: 'volatile-progress-skip',
      url: 'https://example.com/archive.zip',
      fileName: 'archive.zip',
      status: 'downloading' as const,
      category: 'Compressed' as const,
      dateAdded: '2026-01-01T00:00:00Z',
      fraction: 0.1,
      speed: '1 MB/s',
      eta: '10s',
      downloadedBytes: 100,
      totalBytes: 1000,
      totalIsEstimate: false,
    };
    useDownloadStore.setState({ downloads: [downloading] as any[] });
    const disposePersistence = initializeDownloadPersistence('main');
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined);

    try {
      useDownloadStore.getState().updateDownload(downloading.id, {
        fraction: 0.11,
        speed: '2 MB/s',
        eta: '9s',
        downloadedBytes: 110,
      });
      await Promise.resolve();
      expect(vi.mocked(ipc.invokeCommand)).not.toHaveBeenCalledWith(
        'db_commit_download_state',
        expect.anything()
      );

      useDownloadStore.getState().updateDownload(downloading.id, {
        fileName: 'archive-renamed.zip',
      });
      await flushDownloadPersistence();
      expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
        'db_commit_download_state',
        expect.objectContaining({
          downloadsData: expect.stringContaining('archive-renamed.zip'),
        })
      );

      vi.mocked(ipc.invokeCommand).mockClear();
      useDownloadStore.getState().updateDownload(downloading.id, {
        torrentUploadedBytes: 4096,
        torrentSeededSeconds: 12,
      });
      await flushDownloadPersistence();
      expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
        'db_commit_download_state',
        expect.objectContaining({
          downloadsData: expect.stringContaining('"torrentUploadedBytes":4096'),
        })
      );
    } finally {
      disposePersistence();
    }
  });

  it('waits for in-flight persistence before flushing the current state', async () => {
    const id = 'flush-current-state';
    const completed = {
      id,
      url: 'https://example.com/file',
      fileName: 'file',
      status: 'completed' as const,
      category: 'Other' as const,
      dateAdded: ''
    };
    useDownloadStore.setState({ downloads: [completed] as any[] });
    const disposePersistence = initializeDownloadPersistence('main');
    const events: string[] = [];
    let releaseDownloadingCommit!: () => void;
    let signalDownloadingCommitStarted!: () => void;
    const downloadingCommitStarted = new Promise<void>(resolve => {
      signalDownloadingCommitStarted = resolve;
    });
    const downloadingCommitGate = new Promise<void>(resolve => {
      releaseDownloadingCommit = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: any) => {
      if (command === 'db_commit_download_state') {
        const status = (JSON.parse(args.downloadsData) as Array<{ status: string }>)[0]?.status ?? 'empty';
        events.push(`commit:${status}`);
        if (status === 'downloading') {
          signalDownloadingCommitStarted();
          await downloadingCommitGate;
        }
        return undefined;
      }
      return undefined;
    });

    try {
      await flushDownloadPersistence();
      events.length = 0;
      useDownloadStore.getState().updateDownload(id, { status: 'downloading' });
      await downloadingCommitStarted;
      useDownloadStore.getState().updateDownload(id, { status: 'completed' });

      let flushResolved = false;
      const flushing = flushDownloadPersistence().then(() => {
        flushResolved = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(flushResolved).toBe(false);

      releaseDownloadingCommit();
      await flushing;
      expect(events).toEqual(['commit:downloading', 'commit:completed']);
    } finally {
      releaseDownloadingCommit();
      disposePersistence();
    }
  });

  it('waits for durable queued state before resuming an existing lifecycle', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'durable-resume',
        url: 'https://example.com/resume.bin',
        fileName: 'resume.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        queueId: 'main'
      }] as any[]
    });
    const disposePersistence = initializeDownloadPersistence('main');
    let releaseCommit!: () => void;
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>(resolve => {
      signalCommitStarted = resolve;
    });
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'db_commit_download_state') {
        signalCommitStarted();
        await commitGate;
        return undefined;
      }
      if (command === 'resume_download') return true;
      return undefined;
    });

    try {
      const resuming = useDownloadStore.getState().resumeDownload('durable-resume');
      await commitStarted;
      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('resume_download', expect.anything());

      releaseCommit();
      await expect(resuming).resolves.toBe(true);
      expect(ipc.invokeCommand).toHaveBeenCalledWith('resume_download', {
        id: 'durable-resume',
        queueId: 'main',
        lifecycleGeneration: expect.any(String)
      });
    } finally {
      disposePersistence();
    }
  });

  it('normalizes new Torrent rows before resolving their default destination', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'queue-torrents', name: 'Torrents', isMain: false }
      ]
    });
    await useDownloadStore.getState().addDownload({
      id: 'torrent-default',
      url: 'magnet:?xt=urn:btih:default',
      fileName: 'metadata',
      category: 'Other',
      dateAdded: '',
      isTorrent: true
    }, { type: 'add-to-queue', queueId: 'queue-torrents' });

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      category: 'Torrents',
      destination: '/Users/test/Downloads/Torrents',
      status: 'staged'
    });
  });

  it('inserts a newly staged queue item before paused rows', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'queue-b', name: 'Downloads', isMain: false }
      ]
    });
    useDownloadStore.setState({
      downloads: [{
        id: 'already-paused',
        url: 'https://example.com/paused.bin',
        fileName: 'paused.bin',
        category: 'Other',
        dateAdded: '',
        status: 'paused',
        queueId: 'queue-b',
        queuePosition: 0
      }] as any[]
    });

    await useDownloadStore.getState().addDownload({
      id: 'new-staged',
      url: 'https://example.com/new.bin',
      fileName: 'new.bin',
      category: 'Other',
      dateAdded: ''
    }, { type: 'add-to-queue', queueId: 'queue-b' });

    const ordered = useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'queue-b')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
    expect(ordered.map(item => item.id)).toEqual(['new-staged', 'already-paused']);
    expect(ordered.map(item => item.queuePosition)).toEqual([0, 1]);
  });

  it('carries a media format estimate into numeric progress state', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'queue-b', name: 'Downloads', isMain: false }
      ]
    });
    await useDownloadStore.getState().addDownload({
      id: 'media-estimate',
      url: 'https://youtube.com/watch?v=estimate',
      fileName: 'video.mkv',
      category: 'Movies',
      dateAdded: '',
      isMedia: true,
      size: '~85.7 MB',
      sizeBytes: 89_817_907
    }, { type: 'add-to-queue', queueId: 'queue-b' });

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      totalBytes: 89_817_907,
      totalIsEstimate: true
    });
    expect(useDownloadStore.getState().downloads[0]).not.toHaveProperty('sizeBytes');
  });

  it('starts immediately in the main queue', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['start-1'];
      return undefined;
    });

    await useDownloadStore.getState().addDownload({
      id: 'start-1',
      url: 'https://example.com/start.bin',
      fileName: 'start.bin',
      category: 'Other',
      dateAdded: '',
      isTorrent: true,
      torrentCheckIntegrity: true,
      torrentTrackers: 'https://tracker.example/announce',
      torrentExcludeTrackers: '*',
      torrentTrackerConnectTimeout: 11,
      torrentTrackerTimeout: 22,
      torrentTrackerInterval: 33,
      torrentStopTimeout: 300,
      torrentPrioritizePiece: 'head=1M,tail=1M',
      torrentEncryptionPolicy: 'force-encryption',
      torrentFileIndices: [1],
      torrentRemoveUnselectedFile: true
    }, { type: 'start-now' });

    const item = useDownloadStore.getState().downloads[0];
    expect(item.queueId).toBe('00000000-0000-0000-0000-000000000001');
    expect(item.hasBeenDispatched).toBe(true);
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'start-1',
          torrent_check_integrity: true,
          torrent_trackers: 'https://tracker.example/announce',
          torrent_exclude_trackers: '*',
          torrent_tracker_connect_timeout: 11,
          torrent_tracker_timeout: 22,
          torrent_tracker_interval: 33,
          torrent_stop_timeout: 300,
          torrent_prioritize_piece: 'head=1M,tail=1M',
          torrent_encryption_policy: 'force-encryption',
          torrent_file_indices: [1],
          torrent_remove_unselected_file: true
        })
      })
    );
  });

  it('does not replace an explicit no-limit item speed with the global speed limit', async () => {
    const defaultSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...defaultSettings,
      globalSpeedLimit: '2M'
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['uncapped'];
      return undefined;
    });

    await useDownloadStore.getState().addDownload({
      id: 'uncapped',
      url: 'https://example.com/uncapped.bin',
      fileName: 'uncapped.bin',
      category: 'Other',
      dateAdded: '',
      speedLimit: '0'
    }, { type: 'start-now' });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'uncapped',
          speed_limit: '0'
        })
      })
    );
  });

  it('does not copy the global speed limit into a normal download task', async () => {
    const defaultSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...defaultSettings,
      globalSpeedLimit: '2M'
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['inherits-global'];
      return undefined;
    });

    await useDownloadStore.getState().addDownload({
      id: 'inherits-global',
      url: 'https://example.com/inherits-global.bin',
      fileName: 'inherits-global.bin',
      category: 'Other',
      dateAdded: ''
    }, { type: 'start-now' });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'inherits-global',
          speed_limit: null
        })
      })
    );
  });

  it('passes the global speed limit to a new media process when it has no item override', async () => {
    const defaultSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...defaultSettings,
      globalSpeedLimit: '2M'
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['inherits-global-media'];
      return undefined;
    });

    await useDownloadStore.getState().addDownload({
      id: 'inherits-global-media',
      url: 'https://www.youtube.com/watch?v=example',
      fileName: 'media.mp4',
      category: 'Movies',
      dateAdded: '',
      isMedia: true
    }, { type: 'start-now' });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'inherits-global-media',
          speed_limit: '2M'
        })
      })
    );
  });

  it('treats the legacy media zero sentinel as inheriting the global limit', async () => {
    const defaultSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...defaultSettings,
      globalSpeedLimit: '2M'
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['legacy-media-limit'];
      return undefined;
    });

    await useDownloadStore.getState().addDownload({
      id: 'legacy-media-limit',
      url: 'https://www.youtube.com/watch?v=legacy',
      fileName: 'media.mp4',
      category: 'Movies',
      dateAdded: '',
      isMedia: true,
      speedLimit: '0'
    }, { type: 'start-now' });

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          id: 'legacy-media-limit',
          speed_limit: '2M'
        })
      })
    );
  });

  it('reports a rejected immediate start instead of claiming success', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') {
        throw new Error('backend unavailable');
      }
      return undefined;
    });

    const added = await useDownloadStore.getState().addDownload({
      id: 'rejected-start',
      url: 'https://example.com/rejected.bin',
      fileName: 'rejected.bin',
      category: 'Other',
      dateAdded: ''
    }, { type: 'start-now' });

    expect(added).toBe(false);
    expect(useDownloadStore.getState().downloads[0].status).toBe('failed');
    expect(useDownloadStore.getState().downloads[0].lastError).toBe('backend unavailable');
  });

  it('blocks credential-backed dispatch until the custom access decision is made', async () => {
    const setShowKeychainModal = vi.fn();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'dispatch-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      setShowKeychainModal
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'credential-gated-dispatch',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'ready',
        category: 'Other',
        dateAdded: ''
      }] as any[],
      backendRegisteredIds: new Set()
    });

    await expect(dispatchItem('credential-gated-dispatch')).resolves.toBe(false);

    expect(setShowKeychainModal).toHaveBeenCalledWith(true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('get_keychain_password', expect.anything());
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
  });

  it('keeps a configured site login available until keychain access is decided', async () => {
    const setShowKeychainModal = vi.fn();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'resume-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      setShowKeychainModal
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'credential-gated-resume',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
        username: 'user'
      }] as any[],
      backendRegisteredIds: new Set(['credential-gated-resume'])
    });

    await expect(useDownloadStore.getState().resumeDownload('credential-gated-resume'))
      .resolves.toBe(false);

    expect(setShowKeychainModal).toHaveBeenCalledWith(true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('get_keychain_password', expect.anything());
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('detach_download_for_reconfigure', expect.anything());
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_download', expect.anything());
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'paused',
      credentialsRequired: true,
      username: 'user'
    });
  });

  it('re-enqueues a recovery-marked download so restored keychain credentials reach the backend', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'restored-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: true,
      keychainPromptDismissed: false,
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'credential-recovery-requeue',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
      }] as any[],
      backendRegisteredIds: new Set(['credential-recovery-requeue'])
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'get_keychain_password') return 'secret';
      if (command === 'enqueue_download') {
        return { id: 'credential-recovery-requeue', filename: 'file.bin' };
      }
      if (command === 'get_pending_order') return ['credential-recovery-requeue'];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('credential-recovery-requeue'))
      .resolves.toBe(true);

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'detach_download_for_reconfigure',
      { id: 'credential-recovery-requeue' }
    );
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          username: 'user',
          password: 'secret',
        }),
      }),
    );
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      credentialsRequired: false,
    });
  });

  it('does not synthesize a site-login username when its password is unavailable', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'dismissed-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: false,
      keychainPromptDismissed: true,
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'username-without-password',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'ready',
        category: 'Other',
        dateAdded: '',
      }] as any[],
      backendRegisteredIds: new Set(),
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') return { id: 'username-without-password', filename: 'file.bin' };
      if (command === 'get_pending_order') return ['username-without-password'];
      return undefined;
    });

    await expect(dispatchItem('username-without-password')).resolves.toBe(true);

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          username: null,
          password: null,
        }),
      }),
    );
  });

  it('automatically retries a paused credential-marked download without saved credentials', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'credential-resume-gated',
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        username: 'alice',
        headers: 'Referer: https://example.com/page',
        credentialsRequired: true
      }] as any[],
      backendRegisteredIds: new Set(['credential-resume-gated'])
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') {
        return { id: 'credential-resume-gated', filename: 'file.bin' };
      }
      if (command === 'get_pending_order') return ['credential-resume-gated'];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('credential-resume-gated'))
      .resolves.toBe(true);

    expect(ipc.invokeCommand).not.toHaveBeenCalledWith(
      'resume_download',
      expect.anything()
    );
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          username: null,
          password: null,
          cookies: null,
          headers: 'Referer: https://example.com/page',
        }),
      }),
    );
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      credentialsRequired: false,
      username: undefined,
      password: undefined,
      headers: 'Referer: https://example.com/page',
    });
  });

  it('does not ask for keychain access when automatically retrying a credential-marked download', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [],
      keychainAccessReady: false,
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id: 'credentialless-resume',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
        hasBeenDispatched: true,
        headers: 'User-Agent: Browser',
      }] as any[],
      backendRegisteredIds: new Set(['credentialless-resume'])
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'get_pending_order') return ['credentialless-resume'];
      if (command === 'enqueue_download') return { id: 'credentialless-resume', filename: 'file.bin' };
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('credentialless-resume')).resolves.toBe(true);

    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('resume_download', expect.anything());
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('get_keychain_password', expect.anything());
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          username: null,
          password: null,
          cookies: null,
          headers: 'User-Agent: Browser',
        })
      })
    );
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      credentialsRequired: false,
      status: 'queued',
    });
  });

  it('replaces a stale registered queued lifecycle during credentialless retry', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'credentialless-queued-lifecycle',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
        headers: 'User-Agent: Browser',
      }] as any[],
      backendRegisteredIds: new Set(['credentialless-queued-lifecycle'])
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') {
        return { id: 'credentialless-queued-lifecycle', filename: 'file.bin' };
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('credentialless-queued-lifecycle')).resolves.toBe(true);

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'detach_download_for_reconfigure',
      { id: 'credentialless-queued-lifecycle' }
    );
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          password: null,
          cookies: null,
          headers: 'User-Agent: Browser',
        })
      })
    );
  });

  it('keeps the recovery marker when automatic credentialless detach fails', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'credentialless-detach-failure',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
        username: 'alice',
        headers: 'User-Agent: Browser',
      }] as any[],
      backendRegisteredIds: new Set(['credentialless-detach-failure'])
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'detach_download_for_reconfigure') {
        throw new Error('detach unavailable');
      }
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('credentialless-detach-failure')).resolves.toBe(false);

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'paused',
      credentialsRequired: true,
      username: undefined,
      password: undefined,
      headers: 'User-Agent: Browser',
      lastError: 'detach unavailable',
    });
  });

  it('uses the configured media browser-cookie source during startup recovery', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const id = 'startup-media-browser-cookies';
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      mediaCookieSource: 'chrome',
      mediaCookieBrowserProfiles: { chrome: '/profiles/chrome-work' },
      mediaCookieFile: '/tmp/firelink-cookies.txt'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://www.youtube.com/watch?v=browser-cookie-source',
        fileName: 'video.mp4',
        destination: '/tmp',
        status: 'queued',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        credentialsRequired: true,
        hasBeenDispatched: true,
        queueId: MAIN_QUEUE_ID,
      }] as any[],
      pendingOrder: [id],
    });
    let enqueuedItems: Array<Record<string, unknown>> = [];
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'enqueue_many') {
        enqueuedItems = (args as { items: Array<Record<string, unknown>> }).items;
        return [{ id, success: true, filename: 'video.mp4' }];
      }
      if (command === 'get_pending_order') return [id];
      return undefined;
    });

    try {
      await useDownloadStore.getState().resumePendingDownloads();

      expect(enqueuedItems).toHaveLength(1);
      expect(enqueuedItems[0]).toMatchObject({
        id,
        is_media: true,
        cookie_source: 'chrome',
        cookie_browser_profile: '/profiles/chrome-work',
        cookie_file: '/tmp/firelink-cookies.txt',
      });
      expect(useDownloadStore.getState().downloads[0].credentialsRequired).toBe(false);
    } finally {
      disposePersistence();
    }
  });

  it('uses current browser-cookie settings when a paused media download is re-enqueued', async () => {
    const id = 'resume-media-browser-cookie-settings';
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      mediaCookieSource: 'firefox',
      mediaCookieBrowserProfiles: { firefox: '/profiles/firefox-work' },
      mediaCookieFile: '/tmp/firelink-cookies.txt'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://www.youtube.com/watch?v=resume-browser-cookie-source',
        fileName: 'video.mp4',
        destination: '/tmp',
        status: 'paused',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        credentialsRequired: false,
        hasBeenDispatched: true,
        queueId: MAIN_QUEUE_ID,
      }] as any[],
      backendRegisteredIds: new Set(),
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'resume_download') return false;
      if (command === 'enqueue_download') {
        return { id, filename: 'video.mp4' };
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload(id)).resolves.toBe(true);

    expect(ipc.invokeCommand).toHaveBeenCalledWith('enqueue_download', expect.objectContaining({
      item: expect.objectContaining({
        id,
        is_media: true,
        cookie_source: 'firefox',
        cookie_browser_profile: '/profiles/firefox-work',
        cookie_file: '/tmp/firelink-cookies.txt',
      })
    }));
  });

  it('does not strip a configured site login during startup without keychain access', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const id = 'startup-keychain-gated';
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'startup-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: false,
      keychainPromptDismissed: false
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://secure.example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
        username: 'user',
        credentialsRequired: true,
        hasBeenDispatched: true,
        queueId: MAIN_QUEUE_ID,
      }] as any[],
      pendingOrder: [id],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'get_pending_order') return [id];
      return undefined;
    });

    try {
      await useDownloadStore.getState().resumePendingDownloads();

      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('get_keychain_password', expect.anything());
      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_many', expect.anything());
      expect(useDownloadStore.getState().downloads[0]).toMatchObject({
        id,
        status: 'queued',
        username: 'user',
        credentialsRequired: true,
      });
      expect(useDownloadStore.getState().pendingOrder).toContain(id);
    } finally {
      disposePersistence();
    }
  });

  it('keeps credentialless startup rows retryable when the proxy is unavailable', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const id = 'startup-media-credential-block';
    const persistedSnapshots: Array<Array<{ id: string; status: string }>> = [];
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      mediaCookieSource: 'none',
      proxyMode: 'system'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://www.youtube.com/watch?v=missing-cookie-source',
        fileName: 'video.mp4',
        destination: '/tmp',
        status: 'queued',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        credentialsRequired: true,
        hasBeenDispatched: true,
        queueId: MAIN_QUEUE_ID,
      }] as any[],
      pendingOrder: [id],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_system_proxy') throw new Error('proxy unavailable');
      if (command === 'db_commit_download_state') {
        const downloads = JSON.parse((args as { downloadsData: string }).downloadsData) as Array<{
          id: string;
          status: string;
        }>;
        persistedSnapshots.push(downloads);
        return undefined;
      }
      return undefined;
    });

    try {
      await useDownloadStore.getState().resumePendingDownloads();
      await flushDownloadPersistence();

      expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_many', expect.anything());
      expect(ipc.invokeCommand).toHaveBeenCalledWith('get_system_proxy');
      expect(useDownloadStore.getState().downloads[0]).toMatchObject({
        id,
        status: 'queued',
        credentialsRequired: true,
      });
      expect(useDownloadStore.getState().pendingOrder).toContain(id);
      expect(persistedSnapshots.some(snapshot => snapshot.some(item =>
        item.id === id && item.status === 'queued'
      ))).toBe(true);
    } finally {
      disposePersistence();
    }
  });

  it('automatically retries media downloads without an unavailable cookie source', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      mediaCookieSource: undefined
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    const id = 'invalid-media-cookie-source';
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://www.youtube.com/watch?v=invalid-cookie-source',
        fileName: 'video.mp4',
        status: 'paused',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        credentialsRequired: true,
        hasBeenDispatched: true,
      }] as any[],
      backendRegisteredIds: new Set([id])
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') return { id, filename: 'video.mp4' };
      if (command === 'get_pending_order') return [id];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload(id)).resolves.toBe(true);

    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('resume_download', expect.anything());
    expect(ipc.invokeCommand).toHaveBeenCalledWith('enqueue_download', expect.anything());
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      credentialsRequired: false
    });
  });

  it('automatically retries credential-marked rows from queue and global starts', async () => {
    const ids = ['queue-recovery-approved', 'global-recovery-approved'];
    useDownloadStore.setState({
      downloads: ids.map((id, index) => ({
        id,
        url: `https://www.youtube.com/watch?v=${id}`,
        fileName: `${id}.mp4`,
        destination: '/tmp',
        status: 'paused',
        category: 'Movies',
        dateAdded: '',
        isMedia: true,
        credentialsRequired: true,
        hasBeenDispatched: true,
        queueId: `recovery-queue-${index}`,
      })) as any[],
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'recovery-queue-0', name: 'Queue recovery', isMain: false },
        { id: 'recovery-queue-1', name: 'Global recovery', isMain: false },
      ],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'enqueue_download') {
        const item = (args as { item: { id: string; password: string | null; cookies: string | null; headers: string | null } }).item;
        return { id: item.id, filename: item.id };
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    await expect(useDownloadStore.getState().startQueue('recovery-queue-0')).resolves.toEqual([ids[0]]);
    useDownloadStore.getState().updateDownload(ids[0], { status: 'completed' });
    await expect(useDownloadStore.getState().startAll()).resolves.toBe(1);

    const enqueuedItems = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(([command]) => command === 'enqueue_download')
      .map(([, args]) => (args as { item: Record<string, unknown> }).item);
    expect(enqueuedItems).toHaveLength(2);
    expect(enqueuedItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ids[0], password: null, cookies: null, headers: null }),
      expect.objectContaining({ id: ids[1], password: null, cookies: null, headers: null }),
    ]));
    expect(useDownloadStore.getState().downloads.every(item => item.credentialsRequired === false)).toBe(true);
  });

  it('does not let a media browser-cookie setting bypass normal-download credential recovery', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      mediaCookieSource: 'chrome'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    const id = 'normal-download-credential-isolation';
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://example.com/private.bin',
        fileName: 'private.bin',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        credentialsRequired: true,
        hasBeenDispatched: true,
        queueId: MAIN_QUEUE_ID,
      }] as any[],
      backendRegisteredIds: new Set([id]),
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') return { id, filename: 'private.bin' };
      if (command === 'get_pending_order') return [id];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload(id)).resolves.toBe(true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('resume_download', expect.anything());
    expect(ipc.invokeCommand).toHaveBeenCalledWith('enqueue_download', expect.anything());
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      credentialsRequired: false,
    });
  });

  it('preserves backend rejection reasons while auto-resuming saved queued items', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-failed',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') {
        return [{
          id: 'startup-failed',
          success: false,
          error: 'aria2 addUri failed: connection refused'
        }];
      }
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    await useDownloadStore.getState().resumePendingDownloads();

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'failed',
      lastError: 'aria2 addUri failed: connection refused'
    });
  });

  it('keeps startup destination permission failures retryable without backend registration', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-destination-access',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          destination: '/protected',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') {
        return [{
          id: 'startup-destination-access',
          success: false,
          error: 'destination access retryable: grant Firelink access to the selected folder and retry'
        }];
      }
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    await useDownloadStore.getState().resumePendingDownloads();

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'ready',
      hasBeenDispatched: false,
      lastErrorKind: 'destinationAccess',
      lastError: 'grant Firelink access to the selected folder and retry'
    });
    expect(useDownloadStore.getState().backendRegisteredIds.has('startup-destination-access')).toBe(false);
  });

  it('does not requeue a completion recovered from the shutdown journal', async () => {
    const id = 'shutdown-recovered-completion';
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'list_download_removals') return [];
      if (command === 'db_get_all_queues') return [];
      if (command === 'db_get_all_downloads') {
        return [JSON.stringify({
          id,
          url: 'https://example.com/completed.mp4',
          fileName: 'completed.mp4',
          status: 'completed',
          category: 'Movies',
          dateAdded: '',
          queueId: MAIN_QUEUE_ID,
          isMedia: true,
          hasBeenDispatched: true
        })];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    expect(useDownloadStore.getState().downloads.find(download => download.id === id)?.status)
      .toBe('completed');

    await useDownloadStore.getState().resumePendingDownloads();

    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_many', expect.anything());
    expect(useDownloadStore.getState().downloads.find(download => download.id === id)?.status)
      .toBe('completed');
  });

  it('does not show allocation for a startup Torrent batch while it is merely queued', async () => {
    let releaseEnqueue!: (value: Array<{ id: string; success: boolean; filename: string }>) => void;
    const enqueue = new Promise<Array<{ id: string; success: boolean; filename: string }>>(resolve => {
      releaseEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((cmd: string) => {
      if (cmd === 'db_get_all_queues') return Promise.resolve([]) as never;
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return Promise.resolve([JSON.stringify({
          id: 'startup-torrent-allocation',
          url: 'torrent:0123456789abcdef0123456789abcdef01234567',
          fileName: 'payload',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true,
          isTorrent: true,
          torrentFileAllocation: 'prealloc',
          username: 'browser-user',
          password: 'secret',
          headers: 'User-Agent: browser',
          cookies: 'session=metadata-only',
          credentialsRequired: true,
        })]) as never;
      }
      if (cmd === 'enqueue_many') return enqueue as never;
      if (cmd === 'get_pending_order') return Promise.resolve([]) as never;
      return Promise.resolve(undefined) as never;
    });

    await useDownloadStore.getState().initDB();
    const resume = useDownloadStore.getState().resumePendingDownloads();

    await vi.waitFor(() => {
      expect(useDownloadStore.getState().allocationPendingIds.has('startup-torrent-allocation')).toBe(false);
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_many',
        expect.objectContaining({
          items: [expect.objectContaining({
            username: null,
            password: null,
            headers: null,
            cookies: null,
          })]
        })
      );
    });

    releaseEnqueue([{ id: 'startup-torrent-allocation', success: true, filename: 'payload' }]);
    await resume;
    expect(useDownloadStore.getState().allocationPendingIds.has('startup-torrent-allocation')).toBe(false);
    expect(useDownloadStore.getState().downloads[0].credentialsRequired).toBeUndefined();
  });

  it('keeps all startup items retryable when system proxy resolution fails', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      proxyMode: 'system'
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'db_get_all_queues') return [];
      if (command === 'list_download_removals') return [];
      if (command === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-proxy-blocked',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (command === 'get_system_proxy') {
        throw new Error('system settings unavailable');
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    await useDownloadStore.getState().resumePendingDownloads();

    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      lastError: 'System proxy configuration could not be read: system settings unavailable. Choose No Proxy or try again.'
    });
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_many', expect.anything());
  });

  it('keeps accepted startup registrations when pending-order refresh fails', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-accepted',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') {
        return [{ id: 'startup-accepted', success: true, filename: 'normalized.bin' }];
      }
      if (cmd === 'get_pending_order') throw new Error('queue state unavailable');
      if (cmd === 'resume_download') return true;
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    await useDownloadStore.getState().resumePendingDownloads();

    expect(useDownloadStore.getState().backendRegisteredIds.has('startup-accepted')).toBe(true);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      fileName: 'normalized.bin',
      status: 'queued',
      hasBeenDispatched: true
    });

    await expect(useDownloadStore.getState().startQueue('00000000-0000-0000-0000-000000000001'))
      .resolves.toEqual(['startup-accepted']);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(call => call[0] === 'enqueue_download')
    ).toHaveLength(0);
  });

  it('does not restore a registration after a fast startup terminal event', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-completed',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') {
        useDownloadStore.setState(state => ({
          backendRegisteredIds: new Set(),
          downloads: state.downloads.map(download => download.id === 'startup-completed'
            ? { ...download, status: 'completed' as const }
            : download)
        }));
        return [{ id: 'startup-completed', success: true, filename: 'file.bin' }];
      }
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    await useDownloadStore.getState().resumePendingDownloads();

    expect(useDownloadStore.getState().downloads[0].status).toBe('completed');
    expect(useDownloadStore.getState().backendRegisteredIds.has('startup-completed')).toBe(false);
  });

  it('does not read saved credentials during database initialization', async () => {
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'secure-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: false
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-credential-gated',
          url: 'https://secure.example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'get_keychain_password') return 'secret';
      if (cmd === 'enqueue_many') return [{ id: 'startup-credential-gated', success: true }];
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(ipc.invokeCommand).not.toHaveBeenCalledWith(
      'get_keychain_password',
      { id: 'secure-login' }
    );
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('enqueue_many', expect.anything());

    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...useSettingsStore.getState(),
      siteLogins: [{ id: 'secure-login', urlPattern: 'secure.example.com', username: 'user' }],
      keychainAccessReady: true
    } as unknown as ReturnType<typeof useSettingsStore.getState>);
    await useDownloadStore.getState().resumePendingDownloads();

    expect(ipc.invokeCommand).toHaveBeenCalledWith('get_keychain_password', { id: 'secure-login' });
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_many',
      expect.objectContaining({
        items: [expect.objectContaining({ password: 'secret' })]
      })
    );
  });

  it('shares one startup-resume operation when callers race', async () => {
    let releaseEnqueue!: () => void;
    const enqueueReleased = new Promise<void>(resolve => {
      releaseEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'startup-single-flight',
          url: 'https://example.com/file.bin',
          fileName: 'file.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: '00000000-0000-0000-0000-000000000001',
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') {
        await enqueueReleased;
        return [{ id: 'startup-single-flight', success: true }];
      }
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    const first = useDownloadStore.getState().resumePendingDownloads();
    const second = useDownloadStore.getState().resumePendingDownloads();
    expect(second).toBe(first);
    await vi.waitFor(() => {
      expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(call => call[0] === 'enqueue_many')).toHaveLength(1);
    });

    releaseEnqueue();
    await Promise.all([first, second]);
  });

  it('fences an in-flight startup batch before pausing its queued download', async () => {
    const id = 'startup-pause-race';
    let releaseEnqueue!: (results: Array<{ id: string; success: boolean }>) => void;
    const enqueue = new Promise<Array<{ id: string; success: boolean }>>(resolve => {
      releaseEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return [];
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id,
          url: 'https://example.com/startup-pause-race.bin',
          fileName: 'startup-pause-race.bin',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: MAIN_QUEUE_ID,
          hasBeenDispatched: true
        })];
      }
      if (cmd === 'enqueue_many') return enqueue;
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().initDB();
    const resume = useDownloadStore.getState().resumePendingDownloads();
    await vi.waitFor(() => {
      expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(([cmd]) => cmd === 'enqueue_many'))
        .toHaveLength(1);
    });

    const pause = useDownloadStore.getState().pauseQueue(MAIN_QUEUE_ID);
    await vi.waitFor(() => {
      expect(currentDownloadLifecycleGeneration(id)).toBe('1');
      expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
        'cancel_enqueue_generation',
        { id, generation: '0' }
      );
    });
    expect(vi.mocked(ipc.invokeCommand)).not.toHaveBeenCalledWith('pause_download', { id });

    releaseEnqueue([{ id, success: true }]);
    await Promise.all([resume, pause]);

    expect(useDownloadStore.getState().downloads.find(download => download.id === id)?.status)
      .toBe('paused');
    expect(useDownloadStore.getState().backendRegisteredIds.has(id)).toBe(false);
    expect(useDownloadStore.getState().pendingOrder).not.toContain(id);
    const calls = vi.mocked(ipc.invokeCommand).mock.calls;
    const enqueueIndex = calls.findIndex(([cmd]) => cmd === 'enqueue_many');
    const pauseIndex = calls.findIndex(([cmd]) => cmd === 'pause_download');
    expect(pauseIndex).toBeGreaterThan(enqueueIndex);
    expect(calls.filter(([cmd, args]) =>
      cmd === 'cancel_enqueue_generation' &&
      (args as { id: string; generation: string }).id === id &&
      (args as { id: string; generation: string }).generation === '0'
    )).toHaveLength(2);
  });

  it('does not delete a replacement target changed while native cancellation was pending', async () => {
    const item = {
      id: 'old', url: 'torrent:old', fileName: 'old', destination: '/tmp',
      status: 'paused', category: 'Torrents', dateAdded: '', isTorrent: true,
    } as const;
    useDownloadStore.setState({ downloads: [item] });
    const generation = currentDownloadLifecycleGeneration(item.id);
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'cancel_enqueue_generation') {
        useDownloadStore.getState().updateDownload(item.id, { status: 'downloading' });
      }
      return undefined;
    });
    await expect(useDownloadStore.getState().removeDownload(
      item.id, true, false, undefined, { item, generation }
    )).rejects.toThrow();
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('remove_download', expect.anything());
    expect(useDownloadStore.getState().downloads[0].status).toBe('downloading');
  });

  it('retains the managed torrent source across a destructive restart', async () => {
    const torrentPath = '/managed/sample.torrent';
    useDownloadStore.setState({
      downloads: [{
        id: 'sample', url: 'torrent:sample', fileName: 'sample', destination: '/tmp',
        status: 'completed', category: 'Torrents', dateAdded: '', isTorrent: true, torrentPath,
      }]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) =>
      cmd === 'get_pending_order' ? [] : undefined);
    await useDownloadStore.getState().redownload('sample');
    expect(ipc.invokeCommand).toHaveBeenCalledWith('remove_download', {
      id: 'sample', deleteAssets: true, redownload: true,
    });
    expect(ipc.invokeCommand).toHaveBeenCalledWith('enqueue_download', expect.objectContaining({
      item: expect.objectContaining({ is_torrent: true, torrent_path: torrentPath }),
    }));
  });

  it('starts seeding a completed torrent without deleting files and applies default seed target', async () => {
    const torrentPath = '/managed/seed-me.torrent';
    useDownloadStore.setState({
      downloads: [{
        id: 'seed-me',
        url: 'torrent:0123456789abcdef0123456789abcdef01234567',
        fileName: 'ubuntu.iso',
        destination: '/tmp',
        status: 'completed',
        category: 'Torrents',
        dateAdded: '',
        isTorrent: true,
        torrentPath,
        torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
      }]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) =>
      cmd === 'get_pending_order' ? [] : undefined);

    const started = await useDownloadStore.getState().startSeedingTorrent('seed-me');
    expect(started).toBe(true);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('remove_download', expect.anything());
    expect(ipc.invokeCommand).toHaveBeenCalledWith('enqueue_download', expect.objectContaining({
      item: expect.objectContaining({
        id: 'seed-me',
        is_torrent: true,
        torrent_path: torrentPath,
        torrent_seed_time: 60,
        torrent_seed_ratio: 1.0,
        torrent_seed_remaining: 60,
      }),
    }));
  });

  it('restores completed status and surfaces error if startSeedingTorrent dispatch fails', async () => {
    const torrentPath = '/managed/seed-fail.torrent';
    useDownloadStore.setState({
      downloads: [{
        id: 'seed-fail',
        url: 'torrent:0123456789abcdef0123456789abcdef01234567',
        fileName: 'ubuntu.iso',
        destination: '/tmp',
        status: 'completed',
        category: 'Torrents',
        dateAdded: '',
        isTorrent: true,
        torrentPath,
        torrentInfoHash: '0123456789abcdef0123456789abcdef01234567',
      }]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'enqueue_download') throw new Error('cached torrent metadata missing');
      return cmd === 'get_pending_order' ? [] : undefined;
    });

    await expect(useDownloadStore.getState().startSeedingTorrent('seed-fail'))
      .rejects.toThrow('cached torrent metadata missing');
    const restored = useDownloadStore.getState().downloads.find(d => d.id === 'seed-fail');
    expect(restored?.status).toBe('completed');
    expect(restored?.torrentSeedTime).toBeUndefined();
    expect(restored?.torrentSeedRatio).toBeUndefined();
  });

  it('redownloads fallback media without requiring a format selector', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'media-fallback',
        url: 'https://youtube.com/watch?v=test',
        fileName: 'watch',
        destination: '/tmp',
        status: 'completed',
        category: 'Other',
        dateAdded: '',
        isMedia: true
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    await useDownloadStore.getState().redownload('media-fallback');

    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({
        item: expect.objectContaining({
          is_media: true,
          format_selector: null
        })
      })
    );
  });

  it('does not claim a redownload when removing the old backend lifecycle fails', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'redownload-remove-failed',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '2026-07-15T00:00:00.000Z',
        hasBeenDispatched: true
      }] as any[],
      backendRegisteredIds: new Set(['redownload-remove-failed'])
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'remove_download') throw new Error('aria2 did not stop');
      return undefined;
    });

    await expect(useDownloadStore.getState().redownload('redownload-remove-failed'))
      .rejects.toThrow('aria2 did not stop');
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'paused',
      dateAdded: '2026-07-15T00:00:00.000Z',
      hasBeenDispatched: true
    });
    expect(useDownloadStore.getState().backendRegisteredIds.has('redownload-remove-failed')).toBe(true);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.some(call => call[0] === 'enqueue_download')
    ).toBe(false);
  });

  it('coalesces duplicate redownloads and serializes a destructive removal behind them', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'redownload-double-submit',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: ''
      }] as any[]
    });

    let releaseRedownloadRemoval!: () => void;
    const redownloadRemovalReleased = new Promise<void>(resolve => {
      releaseRedownloadRemoval = resolve;
    });
    let removeCallCount = 0;
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'remove_download') {
        removeCallCount += 1;
        if (removeCallCount === 1) await redownloadRemovalReleased;
        return undefined;
      }
      if (cmd === 'get_pending_order') return [];
      return undefined;
    });

    const first = useDownloadStore.getState().redownload('redownload-double-submit');
    await vi.waitFor(() => expect(removeCallCount).toBe(1));
    const second = useDownloadStore.getState().redownload('redownload-double-submit');
    const remove = useDownloadStore.getState().removeDownload('redownload-double-submit');

    expect(second).toBe(first);
    expect(removeCallCount).toBe(1);
    releaseRedownloadRemoval();
    await first;
    await remove;
    expect(removeCallCount).toBe(2);
    expect(useDownloadStore.getState().downloads).toEqual([]);
  });

  it('starts and pauses all items regardless of legacy missing queue ids', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'ready', url: 'http://ready', fileName: 'ready', status: 'ready', category: 'Other', dateAdded: '' },
        { id: 'active', url: 'http://active', fileName: 'active', status: 'processing', category: 'Other', dateAdded: '' },
      ] as any[],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['ready'];
      return undefined;
    });

    expect(await useDownloadStore.getState().startAll()).toBe(1);
    expect(await useDownloadStore.getState().pauseAll()).toBe(2);

    const calls = vi.mocked(ipc.invokeCommand).mock.calls;
    expect(calls.some(call => call[0] === 'enqueue_download')).toBe(true);
    expect(calls.some(call => call[0] === 'pause_download' && (call[1] as any).id === 'active')).toBe(true);
  });

  it('direct queue controls treat missing queue ids as the main queue', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'legacy-ready', url: 'http://ready', fileName: 'ready', status: 'ready', category: 'Other', dateAdded: '' },
        { id: 'legacy-active', url: 'http://active', fileName: 'active', status: 'processing', category: 'Other', dateAdded: '' },
      ] as any[],
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'get_pending_order') return ['legacy-ready'];
      return undefined;
    });

    await expect(useDownloadStore.getState().startQueue('00000000-0000-0000-0000-000000000001'))
      .resolves.toEqual(['legacy-ready']);
    await expect(useDownloadStore.getState().pauseQueue('00000000-0000-0000-0000-000000000001'))
      .resolves.toBe(2);

    expect(vi.mocked(ipc.invokeCommand).mock.calls.filter(([command]) => command === 'pause_download'))
      .toHaveLength(2);
  });

  it('resumes paused items that were never dispatched through the master start action', async () => {
    useDownloadStore.setState({
      downloads: [
        {
          id: 'paused-before-dispatch',
          url: 'http://paused-before-dispatch',
          fileName: 'paused-before-dispatch',
          destination: '/tmp',
          status: 'paused',
          category: 'Other',
          dateAdded: '',
          queueId: 'MAIN',
          hasBeenDispatched: false
        }
      ] as any[]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'resume_download') return false;
      if (cmd === 'enqueue_download') {
        const id = (args as { item: { id: string } }).item.id;
        return { id, filename: id };
      }
      if (cmd === 'get_pending_order') return ['paused-before-dispatch'];
      return undefined;
    });

    await expect(useDownloadStore.getState().startAll()).resolves.toBe(1);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('resume_download', {
      id: 'paused-before-dispatch',
      queueId: 'MAIN',
      lifecycleGeneration: expect.any(String)
    });
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({ item: expect.objectContaining({ id: 'paused-before-dispatch' }) })
    );
    expect(useDownloadStore.getState().downloads[0].hasBeenDispatched).toBe(true);
  });

  it('resumes an individually paused item that has no backend registration', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'individual-paused-before-dispatch',
        url: 'http://individual-paused-before-dispatch',
        fileName: 'individual-paused-before-dispatch',
        destination: '/tmp',
        status: 'paused',
        category: 'Other',
        dateAdded: '',
        queueId: 'MAIN',
        hasBeenDispatched: false
      }] as any[]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'resume_download') return false;
      if (cmd === 'enqueue_download') {
        const id = (args as { item: { id: string } }).item.id;
        return { id, filename: id };
      }
      if (cmd === 'get_pending_order') return ['individual-paused-before-dispatch'];
      return undefined;
    });

    await expect(useDownloadStore.getState().resumeDownload('individual-paused-before-dispatch'))
      .resolves.toBe(true);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('resume_download', {
      id: 'individual-paused-before-dispatch',
      queueId: 'MAIN',
      lifecycleGeneration: expect.any(String)
    });
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'enqueue_download',
      expect.objectContaining({ item: expect.objectContaining({ id: 'individual-paused-before-dispatch' }) })
    );
    expect(useDownloadStore.getState().downloads[0].hasBeenDispatched).toBe(true);
  });

  it('migrates legacy downloads without queue ids into the main queue', async () => {
    vi.mocked(ipc.invokeCommand).mockImplementation(async (cmd: string) => {
      if (cmd === 'db_get_all_queues') return [];
      if (cmd === 'list_download_removals') return Promise.resolve([]);
      if (cmd === 'db_get_all_downloads') {
        return [JSON.stringify({
          id: 'legacy',
          url: 'https://example.com/legacy.bin',
          fileName: 'legacy.bin',
          status: 'ready',
          category: 'Other',
          dateAdded: ''
        })];
      }
      return undefined;
    });

    await useDownloadStore.getState().initDB();

    expect(useDownloadStore.getState().downloads[0].queueId)
      .toBe('00000000-0000-0000-0000-000000000001');
  });

  it('pauses queued, downloading, processing, and retrying queue items', async () => {
    useDownloadStore.setState({
      downloads: ['queued', 'downloading', 'processing', 'retrying'].map((status, index) => ({
        id: `${index}`,
        url: `https://example.com/${index}`,
        fileName: `${index}.bin`,
        status,
        category: 'Other',
        dateAdded: '',
        queueId: 'queue-a'
      })) as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    expect(await useDownloadStore.getState().pauseQueue('queue-a')).toBe(4);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(call => call[0] === 'pause_download')
    ).toHaveLength(4);
  });

  it('leaves unrelated staged rows out of a scheduled queue stop', () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'staged', status: 'staged', queueId: 'scheduled' },
        { id: 'queued', status: 'queued', queueId: 'scheduled' },
        { id: 'other', status: 'queued', queueId: 'other' }
      ] as any[]
    });

    const queueIds = new Set(['scheduled']);
    expect(useDownloadStore.getState().prepareQueuePause(queueIds, { includeStaged: false }))
      .toEqual(['queued']);
    expect(useDownloadStore.getState().prepareQueuePause(queueIds))
      .toEqual(['staged', 'queued']);
  });

  it('does not turn a completed download into paused when completion wins a queue pause race', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'pause-completion-race',
        url: 'https://example.com/file',
        fileName: 'file.bin',
        status: 'downloading',
        category: 'Other',
        dateAdded: '',
        queueId: 'queue-race'
      }] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async command => {
      if (command === 'pause_download') {
        // Native completion reconciliation happened before pause_download
        // returned its authoritative "pause did not win" result.
        useDownloadStore.getState().updateDownload('pause-completion-race', { status: 'completed' });
        return false as never;
      }
      return undefined as never;
    });

    await expect(useDownloadStore.getState().pauseQueue('queue-race')).resolves.toBe(0);
    expect(useDownloadStore.getState().downloads[0].status).toBe('completed');
  });

  it('assigns selected unfinished downloads to a queue without moving completed items', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'old', name: 'Old', isMain: false },
        { id: 'new', name: 'New', isMain: false }
      ],
      downloads: [
        { id: 'ready', status: 'ready', queueId: 'old' },
        { id: 'done', status: 'completed', queueId: 'old' },
        { id: 'paused', status: 'paused', queueId: 'new', queuePosition: 0 }
      ] as any[]
    });

    await useDownloadStore.getState().assignToQueue(['ready', 'done'], 'new');

    expect(useDownloadStore.getState().downloads.find(item => item.id === 'ready')?.queueId).toBe('new');
    expect(useDownloadStore.getState().downloads.find(item => item.id === 'done')?.queueId).toBe('old');
    expect(useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'new')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
      .map(item => item.id)
    ).toEqual(['ready', 'paused']);
  });

  it('does not reassign an item that completes while queue assignment is awaiting cancellation', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'old', name: 'Old', isMain: false },
        { id: 'new', name: 'New', isMain: false }
      ],
      downloads: [
        { id: 'race-ready', status: 'ready', queueId: 'old' },
        { id: 'race-done', status: 'completed', queueId: 'old' }
      ] as any[]
    });

    let resolveCancellation!: () => void;
    const cancellation = new Promise<void>(resolve => {
      resolveCancellation = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'cancel_enqueue_generation') return cancellation as never;
      return Promise.resolve(undefined) as never;
    });

    const assignment = useDownloadStore.getState().assignToQueue(['race-ready', 'race-done'], 'new');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'cancel_enqueue_generation',
        expect.objectContaining({ id: 'race-ready' })
      );
    });
    useDownloadStore.getState().updateDownload('race-ready', { status: 'completed' });
    resolveCancellation();
    await assignment;

    expect(useDownloadStore.getState().downloads.find(item => item.id === 'race-ready')).toMatchObject({
      status: 'completed',
      queueId: 'old'
    });
  });

  it('cancels the rest of a queue start when pause is requested during dispatch', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'queue-first', url: 'http://test/first', fileName: 'first', destination: '/tmp', status: 'ready', category: 'Other', dateAdded: '', queueId: 'race-queue', queuePosition: 0 },
        { id: 'queue-second', url: 'http://test/second', fileName: 'second', destination: '/tmp', status: 'ready', category: 'Other', dateAdded: '', queueId: 'race-queue', queuePosition: 1 }
      ] as any[]
    });

    let resolveEnqueue!: (value: { id: string; filename: string }) => void;
    const enqueue = new Promise<{ id: string; filename: string }>(resolve => {
      resolveEnqueue = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'enqueue_download') return enqueue as never;
      return Promise.resolve(undefined) as never;
    });

    const start = useDownloadStore.getState().startQueue('race-queue');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith(
        'enqueue_download',
        expect.objectContaining({ item: expect.objectContaining({ id: 'queue-first' }) })
      );
    });
    const pause = useDownloadStore.getState().pauseQueue('race-queue');
    resolveEnqueue({ id: 'queue-first', filename: 'first' });

    await expect(pause).resolves.toBe(1);
    await expect(start).resolves.toEqual([]);
    expect(
      vi.mocked(ipc.invokeCommand).mock.calls.filter(([command, args]) =>
        command === 'enqueue_download' && (args as any)?.item?.id === 'queue-second'
      )
    ).toHaveLength(0);
  });

  it('uses one atomic backend move and keeps queue positions unique around active transfers', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'active', status: 'downloading', queueId: 'move-queue', queuePosition: 0 },
        { id: 'one', status: 'queued', queueId: 'move-queue', queuePosition: 1 },
        { id: 'two', status: 'queued', queueId: 'move-queue', queuePosition: 2 },
        { id: 'three', status: 'queued', queueId: 'move-queue', queuePosition: 3 }
      ] as any[],
      backendRegisteredIds: new Set(['one', 'two', 'three']),
      pendingOrder: ['one', 'two', 'three']
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'move_many_in_queue') return ['one', 'three', 'two'];
      if (command === 'get_pending_order') return ['one', 'three', 'two'];
      return undefined;
    });

    await useDownloadStore.getState().moveInQueue('three', 'up');

    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith('move_many_in_queue', {
      ids: ['three'],
      queueId: 'move-queue',
      direction: 'up',
      targetIndex: 1,
    });
    expect(vi.mocked(ipc.invokeCommand)).not.toHaveBeenCalledWith('move_in_queue', expect.anything());
    const positions = useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'move-queue')
      .map(item => item.queuePosition);
    expect(new Set(positions).size).toBe(4);
  });

  it('moves a sparse selection down by one row as a block', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'a', status: 'queued', queueId: 'sparse-down', queuePosition: 0 },
        { id: 'b', status: 'queued', queueId: 'sparse-down', queuePosition: 1 },
        { id: 'c', status: 'queued', queueId: 'sparse-down', queuePosition: 2 },
        { id: 'd', status: 'queued', queueId: 'sparse-down', queuePosition: 3 },
        { id: 'e', status: 'queued', queueId: 'sparse-down', queuePosition: 4 },
      ] as any[],
      backendRegisteredIds: new Set(['a', 'b', 'c', 'd', 'e']),
      pendingOrder: ['a', 'b', 'c', 'd', 'e'],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'move_many_in_queue') return ['a', 'c', 'b', 'd', 'e'];
      if (command === 'get_pending_order') return ['a', 'c', 'b', 'd', 'e'];
      return undefined;
    });

    await useDownloadStore.getState().moveInQueue(['b', 'd'], 'down');

    expect(useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'sparse-down')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
      .map(item => item.id)).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(ipc.invokeCommand).toHaveBeenCalledWith('move_many_in_queue', {
      ids: ['b', 'd'],
      queueId: 'sparse-down',
      direction: 'up',
      targetIndex: 2,
    });
  });

  it('translates keyboard moves around staged rows before the atomic backend move', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'a', status: 'queued', queueId: 'keyboard-staged', queuePosition: 0 },
        { id: 'staged', status: 'staged', queueId: 'keyboard-staged', queuePosition: 1 },
        { id: 'b', status: 'queued', queueId: 'keyboard-staged', queuePosition: 2 },
      ] as any[],
      backendRegisteredIds: new Set(['a', 'b']),
      pendingOrder: ['a', 'b'],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'move_many_in_queue') return ['b', 'a'];
      if (command === 'get_pending_order') return ['b', 'a'];
      return undefined;
    });

    await useDownloadStore.getState().moveInQueue('b', 'up');

    expect(ipc.invokeCommand).toHaveBeenCalledWith('move_many_in_queue', {
      ids: ['b'],
      queueId: 'keyboard-staged',
      direction: 'up',
      targetIndex: 1,
    });
    expect(useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'keyboard-staged')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
      .map(item => item.id)).toEqual(['a', 'b', 'staged']);
  });

  it('rolls back and rejects a failed keyboard or header queue move', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'first', status: 'queued', queueId: 'move-failure-queue', queuePosition: 0 },
        { id: 'second', status: 'queued', queueId: 'move-failure-queue', queuePosition: 1 }
      ] as any[],
      backendRegisteredIds: new Set(['second'])
    });
    vi.mocked(ipc.invokeCommand).mockRejectedValue(new Error('backend unavailable'));

    await expect(
      useDownloadStore.getState().moveInQueue('second', 'up')
    ).rejects.toThrow('backend unavailable');
    expect(useDownloadStore.getState().downloads.map(item => item.queuePosition)).toEqual([0, 1]);
  });

  it('translates a drag target around staged rows before the atomic backend move', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'a', status: 'queued', queueId: 'drag-queue', queuePosition: 0 },
        { id: 'staged', status: 'staged', queueId: 'drag-queue', queuePosition: 1 },
        { id: 'b', status: 'queued', queueId: 'drag-queue', queuePosition: 2 },
        { id: 'c', status: 'queued', queueId: 'drag-queue', queuePosition: 3 }
      ] as any[],
      backendRegisteredIds: new Set(['a', 'b', 'c']),
      pendingOrder: ['a', 'b', 'c']
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'move_many_in_queue') return ['c', 'a', 'b'];
      if (command === 'get_pending_order') return ['c', 'a', 'b'];
      return undefined;
    });

    await useDownloadStore.getState().moveManyInQueueToPosition('c', 'drag-queue', 0);

    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith('move_many_in_queue', {
      ids: ['c'],
      queueId: 'drag-queue',
      direction: 'up',
      targetIndex: 0
    });
    expect(useDownloadStore.getState().downloads.map(item => item.id).sort()).toEqual(['a', 'b', 'c', 'staged']);
    expect(useDownloadStore.getState().downloads.find(item => item.id === 'c')?.queuePosition).toBe(0);
    expect(useDownloadStore.getState().downloads.find(item => item.id === 'staged')?.queuePosition).toBe(2);
  });

  it('keeps a drag anchored when the queue changes before its serialized operation runs', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'a', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 0 },
        { id: 'b', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 1 },
        { id: 'c', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 2 }
      ] as any[],
      backendRegisteredIds: new Set()
    });

    const operation = useDownloadStore.getState().moveManyInQueueToPosition(
      'b',
      'concurrent-drag-queue',
      2,
      'c'
    );
    useDownloadStore.setState({
      downloads: [
        { id: 'a', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 0 },
        { id: 'b', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 1 },
        { id: 'new', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 2 },
        { id: 'c', status: 'queued', queueId: 'concurrent-drag-queue', queuePosition: 3 }
      ] as any[]
    });

    await operation;

    expect(useDownloadStore.getState().downloads
      .filter(item => item.queueId === 'concurrent-drag-queue')
      .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
      .map(item => item.id)
    ).toEqual(['a', 'new', 'b', 'c']);
  });

  it('rolls back a failed drag move and rejects so the UI can report the failure', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'first', status: 'queued', queueId: 'rollback-queue', queuePosition: 0 },
        { id: 'second', status: 'queued', queueId: 'rollback-queue', queuePosition: 1 }
      ] as any[],
      backendRegisteredIds: new Set(['first', 'second'])
    });
    vi.mocked(ipc.invokeCommand).mockRejectedValue(new Error('backend unavailable'));

    await expect(
      useDownloadStore.getState().moveManyInQueueToPosition('second', 'rollback-queue', 0)
    ).rejects.toThrow('backend unavailable');
    expect(useDownloadStore.getState().downloads.map(item => item.queuePosition)).toEqual([0, 1]);
  });

  it('detaches a registered queued item through the backend before reassigning it', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'old', name: 'Old', isMain: false },
        { id: 'new', name: 'New', isMain: false }
      ],
      downloads: [{
        id: 'registered-queued',
        url: 'https://example.com/file',
        fileName: 'file.bin',
        status: 'queued',
        category: 'Other',
        dateAdded: '',
        queueId: 'old',
        queuePosition: 0
      }],
      backendRegisteredIds: new Set(['registered-queued']),
      pendingOrder: ['registered-queued']
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().assignToQueue(['registered-queued'], 'new');

    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
      'detach_download_for_reconfigure',
      { id: 'registered-queued' }
    );
    expect(useDownloadStore.getState().pendingOrder).not.toContain('registered-queued');
    expect(useDownloadStore.getState().downloads[0].status).toBe('staged');
  });

  it('disables scheduler when its last selected queue is deleted', async () => {
    const originalSettings = useSettingsStore.getState();
    const setScheduler = vi.fn();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      scheduler: {
        enabled: true,
        selectedQueueIds: ['queue-a']
      },
      setScheduler
    } as any);
    useDownloadStore.setState({
      queues: [
        { id: '00000000-0000-0000-0000-000000000001', name: 'Main Queue', isMain: true },
        { id: 'queue-a', name: 'Scheduled', isMain: false }
      ],
      downloads: []
    });

    await useDownloadStore.getState().removeQueue('queue-a');

    expect(setScheduler).toHaveBeenCalledWith(expect.objectContaining({
      enabled: false,
      selectedQueueIds: []
    }));
    vi.mocked(useSettingsStore.getState).mockReturnValue(originalSettings);
  });

  it('retains the UI item when backend removal fails', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'active', url: 'https://example.com/file', fileName: 'file', status: 'downloading', category: 'Other', dateAdded: '', queueId: 'main' }
      ] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation((command: string) => {
      if (command === 'remove_download') {
        return Promise.reject(new Error('writer did not stop')) as never;
      }
      return Promise.resolve(undefined) as never;
    });

    await expect(useDownloadStore.getState().removeDownload('active', true))
      .rejects.toThrow('writer did not stop');
    expect(useDownloadStore.getState().downloads.map(download => download.id))
      .toEqual(['active']);
  });

  it('clears live progress when a download is removed', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'removed-progress', url: 'https://example.com/file', fileName: 'file', status: 'paused', category: 'Other', dateAdded: '' }
      ] as any[]
    });
    useDownloadProgressStore.getState().updateDownloadProgress('removed-progress', {
      id: 'removed-progress',
      fraction: 0.5,
      speed: '1 MB/s',
      eta: '10s',
      size: '2 MB',
      size_is_final: false
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().removeDownload('removed-progress');

    expect(useDownloadProgressStore.getState().progressMap).toEqual({});
  });

  it('asks the backend to preserve resumable assets during replacement removal', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'paused', url: 'https://example.com/file', fileName: 'file', status: 'paused', category: 'Other', dateAdded: '' }
      ] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().removeDownload('paused', true, true);

    expect(ipc.invokeCommand).toHaveBeenCalledWith('remove_download', {
      id: 'paused',
      deleteAssets: true,
      preserveResumable: true
    });
  });

  it('passes permanent-if-unfinished only for the user Delete File action', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'unfinished-delete', url: 'https://example.com/file', fileName: 'file', status: 'paused', category: 'Other', dateAdded: '' }
      ] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await useDownloadStore.getState().removeDownload(
      'unfinished-delete',
      true,
      false,
      'permanentIfUnfinished'
    );

    expect(ipc.invokeCommand).toHaveBeenCalledWith('remove_download', {
      id: 'unfinished-delete',
      deleteAssets: true,
      preserveResumable: false,
      assetRemovalPolicy: 'permanentIfUnfinished'
    });
  });

  it('flushes the current Delete File status before invoking native removal', async () => {
    const disposePersistence = initializeDownloadPersistence('main');
    const events: string[] = [];
    let releaseCommit!: () => void;
    let signalCommitStarted!: () => void;
    const commitStarted = new Promise<void>(resolve => {
      signalCommitStarted = resolve;
    });
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: any) => {
      if (command === 'db_commit_download_state') {
        const status = (JSON.parse(args.downloadsData) as Array<{ status: string }>)[0]?.status ?? 'empty';
        events.push(`commit:${status}`);
        signalCommitStarted();
        await commitGate;
        return undefined;
      }
      if (command === 'remove_download') {
        events.push('remove');
      }
      return undefined;
    });
    useDownloadStore.setState({
      downloads: [
        { id: 'completed-delete', url: 'https://example.com/file', fileName: 'file', status: 'completed', category: 'Other', dateAdded: '' }
      ] as any[]
    });

    try {
      await commitStarted;
      const removing = useDownloadStore.getState().removeDownload(
        'completed-delete',
        true,
        false,
        'permanentIfUnfinished'
      );

      await Promise.resolve();
      expect(events).toEqual(['commit:completed']);

      releaseCommit();
      await removing;
      expect(events).toEqual(['commit:completed', 'remove', 'commit:empty']);
    } finally {
      releaseCommit();
      disposePersistence();
    }
  });

  it('waits for an in-flight dispatch before flushing Delete File status', async () => {
    useDownloadStore.setState({
      downloads: [
        {
          id: 'dispatch-delete-race',
          url: 'https://example.com/file',
          fileName: 'file',
          destination: '/tmp',
          status: 'ready',
          category: 'Other',
          dateAdded: ''
        }
      ] as any[]
    });
    const disposePersistence = initializeDownloadPersistence('main');
    const events: string[] = [];
    let releaseEnqueue!: () => void;
    let signalEnqueueStarted!: () => void;
    let releaseCompletedCommit!: () => void;
    let signalCompletedCommitStarted!: () => void;
    const enqueueStarted = new Promise<void>(resolve => {
      signalEnqueueStarted = resolve;
    });
    const enqueueGate = new Promise<void>(resolve => {
      releaseEnqueue = resolve;
    });
    const completedCommitStarted = new Promise<void>(resolve => {
      signalCompletedCommitStarted = resolve;
    });
    const completedCommitGate = new Promise<void>(resolve => {
      releaseCompletedCommit = resolve;
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: any) => {
      if (command === 'db_commit_download_state') {
        const status = (JSON.parse(args.downloadsData) as Array<{ status: string }>)[0]?.status ?? 'empty';
        events.push(`commit:${status}`);
        if (status === 'completed') {
          signalCompletedCommitStarted();
          await completedCommitGate;
        }
        return undefined;
      }
      if (command === 'enqueue_download') {
        signalEnqueueStarted();
        await enqueueGate;
        useDownloadStore.getState().updateDownload('dispatch-delete-race', { status: 'completed' });
        return { id: 'dispatch-delete-race', filename: 'file' };
      }
      if (command === 'remove_download') {
        events.push(args.deleteAssets ? 'remove-user' : 'remove-stale');
      }
      if (command === 'get_pending_order') return [];
      return undefined;
    });

    try {
      const dispatching = dispatchItem('dispatch-delete-race');
      await enqueueStarted;
      const removing = useDownloadStore.getState().removeDownload(
        'dispatch-delete-race',
        true,
        false,
        'permanentIfUnfinished'
      );

      releaseEnqueue();
      await completedCommitStarted;
      await expect(dispatching).resolves.toBe(false);
      expect(events).not.toContain('remove-user');

      releaseCompletedCommit();
      await removing;
      expect(events.indexOf('commit:completed')).toBeLessThan(events.indexOf('remove-user'));
    } finally {
      releaseEnqueue();
      releaseCompletedCommit();
      disposePersistence();
    }
  });

  it('starts staged queue items in their persisted queue order', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'later', url: 'https://example.com/later', fileName: 'later', status: 'staged', category: 'Other', dateAdded: '', queueId: 'queue-a', queuePosition: 1 },
        { id: 'first', url: 'https://example.com/first', fileName: 'first', status: 'staged', category: 'Other', dateAdded: '', queueId: 'queue-a', queuePosition: 0 }
      ] as any[]
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_pending_order') {
        return [(args as { queueId: string }).queueId === 'queue-a' ? 'first' : 'later'];
      }
      return undefined;
    });

    expect(await useDownloadStore.getState().startQueue('queue-a')).toEqual(['first', 'later']);
    const enqueuedIds = vi.mocked(ipc.invokeCommand).mock.calls
      .filter(call => call[0] === 'enqueue_download')
      .map(call => (call[1] as any).item.id);
    expect(enqueuedIds).toEqual(['first', 'later']);
    expect((vi.mocked(ipc.invokeCommand).mock.calls.find(call =>
      call[0] === 'enqueue_download'
    )?.[1] as any).item.queue_id).toBe('queue-a');
  });

  it('preserves extension request headers and cookies for the Add modal', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://example.com/file.bin'],
      referer: 'https://example.com/page',
      silent: false,
      filename: 'file.bin',
      headers: 'X-Test: value',
      cookies: 'session=secret',
      cookie_scopes: [
        { url: 'https://mail.google.com/', cookies: 'SID=mail-session' },
        { url: 'https://accounts.google.com/', cookies: 'SID=account-session' }
      ],
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    const state = useDownloadStore.getState();
    expect(state.isAddModalOpen).toBe(true);
    expect(state.pendingAddUrls).toBe('https://example.com/file.bin');
    expect(state.pendingAddReferer).toBe('https://example.com/page');
    expect(state.pendingAddFilename).toBe('file.bin');
	  expect(state.pendingAddHeaders).toBe('X-Test: value');
	  expect(state.pendingAddCookies).toBe('session=secret');
    expect(state.pendingAddRequestContexts['https://example.com/file.bin'].cookieScopes).toEqual([
      { url: 'https://mail.google.com/', cookies: 'SID=mail-session' },
      { url: 'https://accounts.google.com/', cookies: 'SID=account-session' }
    ]);
    expect(state.pendingAddMediaUrls).toEqual([]);
	 });

  it('routes a browser-local torrent handoff with its managed cache identity', async () => {
    const torrentPath = '/Users/test/Library/Application Support/Firelink/torrents/request-id.torrent';
    await useDownloadStore.getState().handleExtensionDownload({
      request_id: 'request-id',
      urls: [torrentPath],
      torrent_path: torrentPath,
      referer: 'https://example.com/page',
      silent: true,
      filename: 'sample.torrent',
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: true,
      batch: false,
      batch_name: null
    });

    const state = useDownloadStore.getState();
    expect(state.pendingAddUrls).toBe(torrentPath);
    expect(state.pendingAddTorrentUrls).toEqual([torrentPath]);
    expect(state.pendingAddRequestContexts[torrentPath]).toMatchObject({
      media: false,
      torrent: true,
      torrentPath,
      torrentCacheId: 'request-id'
    });
  });

  it('retains a Windows managed torrent path as the request context key', async () => {
    const torrentPath = 'C:\\Users\\test\\AppData\\Roaming\\Firelink\\torrents\\request-id.torrent';
    await useDownloadStore.getState().handleExtensionDownload({
      request_id: 'request-id',
      urls: [torrentPath],
      torrent_path: torrentPath,
      referer: 'https://example.com/page',
      silent: true,
      filename: 'sample.torrent',
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: true,
      batch: false,
      batch_name: null
    });

    const state = useDownloadStore.getState();
    expect(state.pendingAddRequestContexts[torrentPath]).toMatchObject({
      torrentPath,
      torrentCacheId: 'request-id'
    });
    expect(state.pendingAddRequestContexts).not.toHaveProperty(`c:${torrentPath.slice(1)}`);
  });

 it('does not reuse stale extension metadata for a later single-link handoff', async () => {
  useDownloadStore.setState({
   isAddModalOpen: true,
   pendingAddUrls: '',
   pendingAddReferer: 'https://old.example/page',
	   pendingAddFilename: '7aae36e6-00ec-4e7d-8dec-f14ace170bdb',
	   pendingAddHeaders: 'X-Old: value',
	   pendingAddCookies: 'old=session',
      pendingAddMediaUrls: []
	  });

  await useDownloadStore.getState().handleExtensionDownload({
   urls: ['https://github.com/center2055/OnionHop/releases/download/v3.5/OnionHop-3.5-macOS-arm64.dmg'],
   referer: 'https://github.com/center2055/OnionHop/releases/tag/v3.5',
   silent: false,
	   filename: null,
	   headers: 'User-Agent: Firefox Test',
	   cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
	  });

  const state = useDownloadStore.getState();
  expect(state.pendingAddUrls).toBe('https://github.com/center2055/OnionHop/releases/download/v3.5/OnionHop-3.5-macOS-arm64.dmg');
  expect(state.pendingAddReferer).toBe('https://github.com/center2055/OnionHop/releases/tag/v3.5');
  expect(state.pendingAddFilename).toBe('');
	  expect(state.pendingAddHeaders).toBe('User-Agent: Firefox Test');
	  expect(state.pendingAddCookies).toBe('');
    expect(state.pendingAddMediaUrls).toEqual([]);
	 });

  it('routes silent extension captures to the Add Modal instead of queuing immediately', async () => {
  await useDownloadStore.getState().handleExtensionDownload({
   urls: ['https://example.com/downloads/report.pdf'],
   referer: 'https://example.com/page',
   silent: true,
	   filename: 'report.pdf',
	   headers: 'User-Agent: Test',
	   cookies: 'session=secret',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
	  });

  const state = useDownloadStore.getState();
  expect(state.isAddModalOpen).toBe(true);
  expect(state.pendingAddUrls).toBe('https://example.com/downloads/report.pdf');
  expect(state.pendingAddReferer).toBe('https://example.com/page');
  expect(state.pendingAddFilename).toBe('report.pdf');
	  expect(state.pendingAddHeaders).toBe('User-Agent: Test');
	  expect(state.pendingAddCookies).toBe('session=secret');
    expect(state.pendingAddMediaUrls).toEqual([]);
	 });

  it('tracks selected-link batch context without changing ordinary multi-link handoffs', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://example.com/one.zip', 'https://example.com/two.zip'],
      referer: 'https://example.com/gallery',
      silent: false,
      filename: null,
      headers: null,
      cookies: 'shared=session',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: true,
      batch_name: 'Example Gallery'
    });

    expect(useDownloadStore.getState().pendingAddBatch).toBe(true);
    expect(useDownloadStore.getState().pendingAddBatchName).toBe('Example Gallery');

    useDownloadStore.getState().toggleAddModal(false);
    useDownloadStore.getState().openAddModalWithUrls(
      'https://example.com/one.zip\nhttps://example.com/two.zip'
    );
    expect(useDownloadStore.getState().pendingAddBatch).toBe(false);
    expect(useDownloadStore.getState().pendingAddCookies).toBe('');
  });

  it('keeps each extension handoff context attached to its own URL while the Add Modal is open', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://first.example/file.zip'],
      referer: 'https://first.example/page',
      silent: true,
      filename: 'first.zip',
      headers: 'User-Agent: First Browser',
      cookies: 'first=session',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://second.example/file.zip'],
      referer: 'https://second.example/page',
      silent: true,
      filename: 'second.zip',
      headers: 'User-Agent: Second Browser',
      cookies: 'second=session',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    const state = useDownloadStore.getState();
    expect(state.pendingAddUrls).toBe(
      'https://first.example/file.zip\nhttps://second.example/file.zip'
    );
    expect(state.pendingAddRequestVersion).toBe(2);
    expect(state.pendingAddRequestContexts).toEqual({
      'https://first.example/file.zip': {
        version: 1,
        referer: 'https://first.example/page',
        filename: 'first.zip',
        headers: 'User-Agent: First Browser',
        cookies: 'first=session',
        media: false
      },
      'https://second.example/file.zip': {
        version: 2,
        referer: 'https://second.example/page',
        filename: 'second.zip',
        headers: 'User-Agent: Second Browser',
        cookies: 'second=session',
        media: false
      }
    });
  });

  it('preserves explicit extension media intent for non-allow-listed pages', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://adult.example/watch/123'],
      referer: 'https://adult.example/watch/123',
      silent: false,
      filename: null,
      headers: `Cookie: stale=${'x'.repeat(64 * 1024)}\nCookie2: stale=1\nAuthorization: Bearer stale\nProxy-Authorization: Basic stale\nSet-Cookie: stale=1\nSet-Cookie2: stale=1\nX-Api-Key: stale\nX-Auth-Token: stale\nX-Request-Signature: stale\nX-Session: stale\nUser-Agent: Firefox Test`,
      cookies: `oversized=${'x'.repeat(64 * 1024)}`,
      cookie_scopes: null,
      media: true,
      torrent: false,
      batch: false,
      batch_name: null
    });

    const state = useDownloadStore.getState();
    expect(state.isAddModalOpen).toBe(true);
    expect(state.pendingAddUrls).toBe('https://adult.example/watch/123');
    expect(state.pendingAddMediaUrls).toEqual(['https://adult.example/watch/123']);
    expect(state.pendingAddCookies).toBe('');
    expect(state.pendingAddHeaders).toBe('User-Agent: Firefox Test');
  });

  it('routes a discovered media manifest back to its initial handoff row', async () => {
    const handoffId = 'm-media-1';
    const pageUrl = 'https://video.example/watch?id=1';
    const manifestUrl = 'https://cdn.example/master.m3u8';

    await useDownloadStore.getState().handleExtensionDownload({
      urls: [pageUrl],
      referer: pageUrl,
      silent: false,
      filename: null,
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: true,
      torrent: false,
      batch: false,
      batch_name: null,
      handoff_id: handoffId,
      phase: 'initial'
    });

    const update: ExtensionMediaDiscoveryUpdate = {
      request_id: 'discovery-request',
      handoff_id: handoffId,
      phase: 'discovered',
      urls: [manifestUrl],
      referer: pageUrl,
      headers: 'Origin: https://video.example'
    };
    expect(await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate(update)).toBe('applied');

    const state = useDownloadStore.getState();
    expect(state.pendingAddUrls).toBe(manifestUrl);
    expect(state.pendingAddRequestContexts[pageUrl]).toBeUndefined();
    expect(state.pendingAddRequestContexts[manifestUrl]).toMatchObject({
      handoffId,
      replacesUrl: pageUrl,
      media: true,
      mediaMode: 'media',
      cookies: '',
      headers: 'Origin: https://video.example'
    });
    expect(state.pendingAddMediaUrls).toEqual([manifestUrl]);
  });

  it('treats a replayed discovery update for the same manifest as a no-op', async () => {
    const handoffId = 'm-replayed';
    const pageUrl = 'https://video.example/watch?id=1';
    const manifestUrl = 'https://cdn.example/master.m3u8';
    useDownloadStore.getState().openAddModalWithUrls(
      pageUrl,
      pageUrl,
      null,
      null,
      null,
      true,
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      handoffId
    );
    await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate({
      request_id: 'discovery-request-1',
      handoff_id: handoffId,
      phase: 'discovered',
      urls: [manifestUrl],
      referer: pageUrl,
      headers: 'Origin: https://video.example'
    });

    const beforeReplay = useDownloadStore.getState();
    const beforeVersion = beforeReplay.pendingAddRequestVersion;
    const beforeContexts = beforeReplay.pendingAddRequestContexts;
    await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate({
      request_id: 'discovery-request-2',
      handoff_id: handoffId,
      phase: 'discovered',
      urls: [manifestUrl],
      referer: pageUrl,
      headers: 'Origin: https://video.example'
    });

    const afterReplay = useDownloadStore.getState();
    expect(afterReplay.pendingAddRequestVersion).toBe(beforeVersion);
    expect(afterReplay.pendingAddRequestContexts).toBe(beforeContexts);
    expect(afterReplay.pendingAddUrls).toBe(manifestUrl);
  });

  it('ignores a discovered manifest when its initial handoff is no longer reviewable', async () => {
    expect(await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate({
      request_id: 'late-discovery',
      handoff_id: 'm-missing',
      phase: 'discovered',
      urls: ['https://cdn.example/late.m3u8'],
      referer: null,
      headers: null
    })).toBe('stale');

    expect(useDownloadStore.getState().pendingAddUrls).toBe('');
    expect(useDownloadStore.getState().pendingAddRequestContexts).toEqual({});
  });

  it('queues a discovery update during a busy Add flow and applies it after release', async () => {
    const handoffId = 'm-busy-discovery';
    const pageUrl = 'https://video.example/watch?id=busy';
    const manifestUrl = 'https://cdn.example/busy.m3u8';
    useDownloadStore.getState().openAddModalWithUrls(
      pageUrl,
      pageUrl,
      null,
      null,
      null,
      true,
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      handoffId
    );
    useDownloadStore.getState().setPendingAddModalBusy(true);

    const update: ExtensionMediaDiscoveryUpdate = {
      request_id: 'busy-discovery-request',
      handoff_id: handoffId,
      phase: 'discovered',
      urls: [manifestUrl],
      referer: pageUrl,
      headers: null
    };
    expect(await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate(update)).toBe('queued');
    expect(useDownloadStore.getState().pendingAddUrls).toBe(pageUrl);
    expect(useDownloadStore.getState().pendingAddMediaDiscoveryUpdates).toEqual([update]);

    const queued = useDownloadStore.getState().releasePendingAddHandoffs();
    expect(queued).toEqual({ handoffs: [], mediaDiscoveryUpdates: [update] });
    expect(await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate(queued.mediaDiscoveryUpdates[0])).toBe('applied');
    expect(useDownloadStore.getState().pendingAddUrls).toBe(manifestUrl);
    expect(useDownloadStore.getState().pendingAddRequestContexts[manifestUrl]).toMatchObject({
      handoffId,
      replacesUrl: pageUrl
    });
  });

  it('returns retryable instead of acknowledging when a busy discovery queue is full', async () => {
    useDownloadStore.getState().setPendingAddModalBusy(true);
    const queue = Array.from({ length: 64 }, (_, index): ExtensionMediaDiscoveryUpdate => ({
      request_id: `queued-${index}`,
      handoff_id: `handoff-${index}`,
      phase: 'discovered',
      urls: [`https://cdn.example/${index}.m3u8`],
      referer: null,
      headers: null
    }));
    useDownloadStore.setState({ pendingAddMediaDiscoveryUpdates: queue });

    const disposition = await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate({
      request_id: 'queue-overflow',
      handoff_id: 'handoff-overflow',
      phase: 'discovered',
      urls: ['https://cdn.example/overflow.m3u8'],
      referer: null,
      headers: null
    });

    expect(disposition).toBe('retryable');
    expect(useDownloadStore.getState().pendingAddMediaDiscoveryUpdates).toHaveLength(64);
  });

  it('routes direct manifests through media header and cookie suppression without forcing the mode', () => {
    const url = 'https://cdn.example/live/stream.m3u8?token=abc';
    useDownloadStore.getState().openAddModalWithUrls(
      url,
      'https://player.example/watch/123',
      null,
      'Authorization: Bearer stale\nAccept: application/vnd.apple.mpegurl\nX-Session: stale\nUser-Agent: Firefox Test',
      'session=secret',
      false
    );

    const state = useDownloadStore.getState();
    const context = state.pendingAddRequestContexts[url];
    expect(context).toMatchObject({
      media: true,
      headers: 'Accept: application/vnd.apple.mpegurl\nUser-Agent: Firefox Test',
      cookies: ''
    });
    expect(context?.mediaMode).toBeUndefined();
    expect(state.pendingAddMediaUrls).toEqual([]);
    expect(state.pendingAddHeaders).toBe('Accept: application/vnd.apple.mpegurl\nUser-Agent: Firefox Test');
    expect(state.pendingAddCookies).toBe('');
  });

  it('preserves extension cookies for ordinary captured downloads', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://example.com/private.zip'],
      referer: 'https://example.com/downloads',
      silent: true,
      filename: 'private.zip',
      headers: null,
      cookies: 'session=secret',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().pendingAddCookies).toBe('session=secret');
  });

  it('drops extension cookie scopes for explicit media captures', async () => {
    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://media.example/watch/123'],
      referer: 'https://media.example/watch/123',
      silent: true,
      filename: null,
      headers: null,
      cookies: null,
      cookie_scopes: [
        { url: 'https://media.example/', cookies: 'session=secret' }
      ],
      media: true,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().pendingAddRequestContexts['https://media.example/watch/123']?.cookieScopes)
      .toBeUndefined();
  });

  it('queues extension handoffs while Add submission is busy and drains them exactly once', async () => {
    const request = {
      request_id: 'busy-handoff-1',
      urls: ['https://example.com/queued.zip'],
      referer: 'https://example.com/page',
      silent: true,
      filename: 'queued.zip',
      headers: 'User-Agent: Firefox Test',
      cookies: 'session=secret',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    };
    useDownloadStore.getState().setPendingAddModalBusy(true);

    const firstDelivery = useDownloadStore.getState().handleExtensionDownload(request);
    const duplicateDelivery = useDownloadStore.getState().handleExtensionDownload(request);
    await Promise.resolve();

    expect(useDownloadStore.getState().pendingAddUrls).toBe('');
    expect(useDownloadStore.getState().pendingAddHandoffs).toHaveLength(1);
    let firstResolved = false;
    let duplicateResolved = false;
    void firstDelivery.then(() => { firstResolved = true; });
    void duplicateDelivery.then(() => { duplicateResolved = true; });
    await Promise.resolve();
    expect(firstResolved).toBe(false);
    expect(duplicateResolved).toBe(false);

    const queued = useDownloadStore.getState().releasePendingAddHandoffs();
    expect(queued.handoffs).toHaveLength(1);
    expect(queued.handoffs[0]).toMatchObject({ request_id: 'busy-handoff-1' });
    expect(queued.mediaDiscoveryUpdates).toEqual([]);
    expect(useDownloadStore.getState().pendingAddHandoffs).toEqual([]);
    expect(useDownloadStore.getState().pendingAddModalBusy).toBe(false);

    await useDownloadStore.getState().handleExtensionDownload(queued.handoffs[0]);
    await Promise.all([firstDelivery, duplicateDelivery]);
    expect(firstResolved).toBe(true);
    expect(duplicateResolved).toBe(true);
    expect(useDownloadStore.getState().pendingAddUrls).toBe('https://example.com/queued.zip');
  });

  it('clears stale request context when the same URL is captured without it later', async () => {
    const url = 'https://example.com/file.zip';
    await useDownloadStore.getState().handleExtensionDownload({
      urls: [url],
      referer: 'https://example.com/private',
      silent: true,
      filename: 'private.zip',
      headers: 'Authorization: secret',
      cookies: 'session=secret',
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });
    await useDownloadStore.getState().handleExtensionDownload({
      urls: [url],
      referer: null,
      silent: true,
      filename: null,
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().pendingAddRequestContexts[url]).toEqual({
      version: 2,
      referer: '',
      filename: '',
      headers: '',
      cookies: '',
      media: false
    });
  });

  it('deduplicates forced media URLs and drops stale media intent when opening fresh', async () => {
    useDownloadStore.setState({
      isAddModalOpen: true,
      pendingAddUrls: 'https://adult.example/watch/123',
      pendingAddMediaUrls: ['https://adult.example/watch/123']
    });

    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://adult.example/watch/123'],
      referer: 'https://adult.example/watch/123',
      silent: false,
      filename: null,
      headers: 'User-Agent: Firefox Test',
      cookies: 'session=secret',
      cookie_scopes: null,
      media: true,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().pendingAddMediaUrls).toEqual([
      'https://adult.example/watch/123'
    ]);

    useDownloadStore.setState({
      isAddModalOpen: false,
      pendingAddMediaUrls: ['https://stale.example/watch']
    });

    await useDownloadStore.getState().handleExtensionDownload({
      urls: ['https://example.com/file.bin'],
      referer: 'https://example.com/page',
      silent: false,
      filename: 'file.bin',
      headers: 'User-Agent: Firefox Test',
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().pendingAddMediaUrls).toEqual([]);
  });

  it('auto-starts eligible silent extension captures when autoStartDownloads is enabled and deduplicates retried request_ids', async () => {
    const baseSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...baseSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false,
      baseDownloadFolder: '/Users/tester/Downloads',
      categorySubfoldersEnabled: true
    } as never);

    const invokeMock = vi.mocked(ipc.invokeCommand);
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_platform_info') return { os: 'macos', arch: 'aarch64', targetTriple: 'aarch64-apple-darwin', portable: false } as never;
      if (command === 'fetch_metadata') {
        return {
          url: 'https://example.com/auto.zip',
          filename: 'auto.zip',
          size: '5 MB',
          size_bytes: 5 * 1024 * 1024,
          resumable: true
        } as never;
      }
      if (command === 'inspect_download_target') return { kind: 'missing' } as never;
      if (command === 'db_commit_download_state') return undefined as never;
      if (command === 'enqueue_download') {
        const item = (args as { item?: { id?: string } } | undefined)?.item;
        return { id: item?.id ?? 'auto-id', filename: 'auto.zip' } as never;
      }
      if (command === 'get_pending_order') return [] as never;
      if (command === 'show_main_window') return undefined as never;
      return undefined as never;
    });

    const autoStarted: Array<{ id: string; fileName: string }> = [];
    const unsubscribe = subscribeToAutoStartedDownloads(event => autoStarted.push(event));
    try {
      const request = {
        request_id: 'd'.repeat(32),
        urls: ['https://example.com/auto.zip'],
        referer: 'https://example.com/page',
        silent: true,
        filename: 'auto.zip',
        headers: 'User-Agent: Test',
        cookies: 'sid=1',
        cookie_scopes: null,
        media: false,
        torrent: false,
        batch: false,
        batch_name: null
      };

      await useDownloadStore.getState().handleExtensionDownload(request);
      // Simulate a duplicate re-emit from the hidden-webview wake retry.
      await useDownloadStore.getState().handleExtensionDownload({ ...request });
      await waitForDownloadLifecycleWork();

      expect(useDownloadStore.getState().isAddModalOpen).toBe(false);
      expect(useDownloadStore.getState().downloads).toHaveLength(1);
      expect(useDownloadStore.getState().downloads[0]).toMatchObject({
        url: 'https://example.com/auto.zip',
        fileName: 'auto.zip',
        category: 'Compressed',
        hasBeenDispatched: true
      });
      expect(autoStarted).toEqual([{
        id: useDownloadStore.getState().downloads[0].id,
        fileName: 'auto.zip'
      }]);
      expect(invokeMock).not.toHaveBeenCalledWith('show_main_window');
    } finally {
      unsubscribe();
    }
  });

  it('falls back to Add window and restores main window when auto-start detects an active duplicate', async () => {
    const baseSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...baseSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false
    } as never);
    useDownloadStore.setState({
      downloads: [{
        id: 'active-dup-1',
        url: 'https://example.com/dup.zip',
        fileName: 'dup.zip',
        status: 'downloading',
        category: 'Compressed',
        queueId: 'default',
        dateAdded: '2026-12-20T00:00:00.000Z'
      }]
    });

    const invokeMock = vi.mocked(ipc.invokeCommand);
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'get_platform_info') return { os: 'macos', arch: 'aarch64', targetTriple: 'aarch64-apple-darwin', portable: false } as never;
      if (command === 'fetch_metadata') {
        return {
          url: 'https://example.com/dup.zip',
          filename: 'dup.zip',
          size: '5 MB',
          size_bytes: 5 * 1024 * 1024,
          resumable: true
        } as never;
      }
      if (command === 'show_main_window') return undefined as never;
      return undefined as never;
    });

    await useDownloadStore.getState().handleExtensionDownload({
      request_id: 'e'.repeat(32),
      urls: ['https://example.com/dup.zip'],
      referer: null,
      silent: true,
      filename: 'dup.zip',
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });
    await waitForDownloadLifecycleWork();

    expect(useDownloadStore.getState().isAddModalOpen).toBe(true);
    expect(useDownloadStore.getState().pendingAddUrls).toBe('https://example.com/dup.zip');
    expect(invokeMock).toHaveBeenCalledWith('show_main_window');
  });

  it('respects askWhereToSaveEachFile precedence over autoStartDownloads', async () => {
    const baseSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...baseSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: true
    } as never);

    await useDownloadStore.getState().handleExtensionDownload({
      request_id: 'f'.repeat(32),
      urls: ['https://example.com/ask.zip'],
      referer: null,
      silent: true,
      filename: 'ask.zip',
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    });

    expect(useDownloadStore.getState().isAddModalOpen).toBe(true);
    expect(useDownloadStore.getState().pendingAddUrls).toBe('https://example.com/ask.zip');
    expect(useDownloadStore.getState().downloads).toHaveLength(0);
  });

  it('returns false without acknowledging when app shutdown closes download work admission', async () => {
    const baseSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...baseSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false
    } as never);

    closeDownloadWorkAdmission();
    try {
      const accepted = await useDownloadStore.getState().handleExtensionDownload({
        request_id: '1'.repeat(32),
        urls: ['https://example.com/shutdown.zip'],
        referer: null,
        silent: true,
        filename: 'shutdown.zip',
        headers: null,
        cookies: null,
        cookie_scopes: null,
        media: false,
        torrent: false,
        batch: false,
        batch_name: null
      });

      expect(accepted).toBe(false);
      expect(useDownloadStore.getState().downloads).toHaveLength(0);
      expect(useDownloadStore.getState().isAddModalOpen).toBe(false);
    } finally {
      reopenDownloadWorkAdmission();
    }
  });

  it('queues eligible silent captures behind pendingAddModalBusy to avoid racing modal disk checks', async () => {
    const baseSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...baseSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false
    } as never);
    useDownloadStore.getState().setPendingAddModalBusy(true);

    const request = {
      request_id: '2'.repeat(32),
      urls: ['https://example.com/queued-behind-modal.zip'],
      referer: null,
      silent: true,
      filename: 'queued-behind-modal.zip',
      headers: null,
      cookies: null,
      cookie_scopes: null,
      media: false,
      torrent: false,
      batch: false,
      batch_name: null
    };

    const pendingDelivery = useDownloadStore.getState().handleExtensionDownload(request);
    expect(useDownloadStore.getState().pendingAddHandoffs).toHaveLength(1);
    expect(useDownloadStore.getState().downloads).toHaveLength(0);

    const invokeMock = vi.mocked(ipc.invokeCommand);
    invokeMock.mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'get_platform_info') return { os: 'macos', arch: 'aarch64', targetTriple: 'aarch64-apple-darwin', portable: false } as never;
      if (command === 'fetch_metadata') {
        return {
          url: 'https://example.com/queued-behind-modal.zip',
          filename: 'queued-behind-modal.zip',
          size: '1 MB',
          size_bytes: 1024 * 1024,
          resumable: true
        } as never;
      }
      if (command === 'inspect_download_target') return { kind: 'missing' } as never;
      if (command === 'db_commit_download_state') return undefined as never;
      if (command === 'enqueue_download') {
        const item = (args as { item?: { id?: string } } | undefined)?.item;
        return { id: item?.id ?? 'queued-id', filename: 'queued-behind-modal.zip' } as never;
      }
      if (command === 'get_pending_order') return [] as never;
      return undefined as never;
    });

    const released = useDownloadStore.getState().releasePendingAddHandoffs();
    await useDownloadStore.getState().handleExtensionDownload(released.handoffs[0]);
    await expect(pendingDelivery).resolves.toBe(true);
    await waitForDownloadLifecycleWork();

    expect(useDownloadStore.getState().downloads).toHaveLength(1);
    expect(useDownloadStore.getState().downloads[0].fileName).toBe('queued-behind-modal.zip');
  });

  it('resumeDownload does not revert completed status back to paused when completion races', async () => {
    const id = 'resume-race-complete';
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://example.com/file.zip',
        fileName: 'file.zip',
        status: 'paused',
        category: 'Other',
        queueId: 'default',
        dateAdded: ''
      }]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation((async (cmd: string) => {
      if (cmd === 'resume_download') {
        useDownloadStore.getState().updateDownload(id, { status: 'completed' });
        return false;
      }
      return null;
    }) as any);

    const ok = await useDownloadStore.getState().resumeDownload(id);
    expect(ok).toBe(false);
    expect(useDownloadStore.getState().downloads[0].status).toBe('completed');
  });

  it('startQueue does not overwrite a fast backend failure back to queued during get_pending_order', async () => {
    const id = 'fast-fail-during-order';
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://example.com/missing.bin',
        fileName: 'missing.bin',
        status: 'failed',
        category: 'Other',
        queueId: 'default',
        dateAdded: '',
        lastError: 'old error'
      }]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation((async (cmd: string) => {
      if (cmd === 'enqueue_download') {
        return { filename: 'missing.bin' };
      }
      if (cmd === 'get_pending_order') {
        useDownloadStore.getState().unregisterBackendIds([id]);
        useDownloadStore.getState().updateDownload(id, {
          status: 'failed',
          lastError: 'HTTP 404 Not Found',
          lastErrorKind: 'nameResolution'
        });
        return [];
      }
      return null;
    }) as any);

    await useDownloadStore.getState().startQueue('default');
    const row = useDownloadStore.getState().downloads[0];
    expect(row.status).toBe('failed');
    expect(row.lastError).toBe('HTTP 404 Not Found');
    expect(useDownloadStore.getState().backendRegisteredIds.has(id)).toBe(false);
  });

  it('redownload does not overwrite a concurrent pause back to failed when dispatch fails', async () => {
    const id = 'redownload-pause-race';
    useDownloadStore.setState({
      downloads: [{
        id,
        url: 'https://example.com/archive.zip',
        fileName: 'archive.zip',
        status: 'completed',
        category: 'Compressed',
        queueId: 'default',
        dateAdded: ''
      }]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation((async (cmd: string) => {
      if (cmd === 'enqueue_download') {
        useDownloadStore.getState().updateDownload(id, { status: 'paused' });
        return null;
      }
      if (cmd === 'get_pending_order') {
        return [];
      }
      return null;
    }) as any);

    await useDownloadStore.getState().redownload(id);
    expect(useDownloadStore.getState().downloads[0].status).toBe('paused');
  });

  it('startQueue waits for an in-flight pauseQueue so rapid Pause -> Start restarts items', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'rapid-toggle',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        destination: '/tmp',
        status: 'downloading',
        category: 'Other',
        queueId: 'rapid-q',
        queuePosition: 0,
        dateAdded: ''
      }] as any[],
      backendRegisteredIds: new Set(['rapid-toggle']),
    });

    let resolvePause!: (value: boolean) => void;
    const pausePromise = new Promise<boolean>(resolve => {
      resolvePause = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'pause_download') return pausePromise as never;
      if (command === 'resume_download') return true as never;
      if (command === 'begin_queue_dispatch_hold') return 'hold-rapid' as never;
      if (command === 'end_queue_dispatch_hold') return true as never;
      return undefined as never;
    });

    const pausing = useDownloadStore.getState().pauseQueue('rapid-q');
    await vi.waitFor(() => {
      expect(ipc.invokeCommand).toHaveBeenCalledWith('pause_download', { id: 'rapid-toggle' });
    });

    // User immediately clicks Start Queue before pause_download finishes.
    const starting = useDownloadStore.getState().startQueue('rapid-q');
    resolvePause(true);

    await expect(pausing).resolves.toBe(1);
    await expect(starting).resolves.toEqual(['rapid-toggle']);
    expect(ipc.invokeCommand).toHaveBeenCalledWith(
      'resume_download',
      expect.objectContaining({ id: 'rapid-toggle', queueId: 'rapid-q' })
    );
  });

  it('pauseQueue rejects when a download fails to pause so callers can surface errors', async () => {
    useDownloadStore.setState({
      downloads: [{
        id: 'pause-fail',
        url: 'https://example.com/file.bin',
        fileName: 'file.bin',
        status: 'downloading',
        category: 'Other',
        queueId: 'fail-q',
        dateAdded: ''
      }] as any[],
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'pause_download') throw new Error('aria2 rpc down');
      return undefined as never;
    });

    await expect(useDownloadStore.getState().pauseQueue('fail-q')).rejects.toThrow('aria2 rpc down');
  });

  it('assignToQueue skips items already in the target queue and preserves paused status across moves', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'q1', name: 'Queue 1', isMain: false },
        { id: 'q2', name: 'Queue 2', isMain: false }
      ],
      downloads: [
        { id: 'stay-queued', url: 'https://example.com/a', fileName: 'a', status: 'queued', category: 'Other', queueId: 'q1', queuePosition: 0, dateAdded: '' },
        { id: 'move-paused', url: 'https://example.com/b', fileName: 'b', status: 'paused', category: 'Other', queueId: 'q1', queuePosition: 1, dateAdded: '' }
      ] as any[],
      backendRegisteredIds: new Set(['stay-queued']),
      pendingOrder: ['stay-queued']
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    // Same-queue assignment must be a no-op (must not detach or clobber status).
    await useDownloadStore.getState().assignToQueue(['stay-queued'], 'q1');
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('detach_download_for_reconfigure', expect.anything());
    expect(useDownloadStore.getState().downloads.find(d => d.id === 'stay-queued')?.status).toBe('queued');

    // Cross-queue assignment preserves paused status instead of clobbering to staged.
    await useDownloadStore.getState().assignToQueue(['move-paused'], 'q2');
    expect(useDownloadStore.getState().downloads.find(d => d.id === 'move-paused')).toMatchObject({
      queueId: 'q2',
      status: 'paused'
    });
  });

  it('manual queue moves keep paused rows in the paused-at-end partition', async () => {
    useDownloadStore.setState({
      downloads: [
        { id: 'q-1', status: 'queued', queueId: 'part-q', queuePosition: 0 },
        { id: 's-1', status: 'staged', queueId: 'part-q', queuePosition: 1 },
        { id: 'p-1', status: 'paused', queueId: 'part-q', queuePosition: 2 },
        { id: 'p-2', status: 'paused', queueId: 'part-q', queuePosition: 3 }
      ] as any[],
    });

    // Moving p-1 up cannot cross ahead of non-paused rows.
    await useDownloadStore.getState().moveInQueue('p-1', 'up');
    const afterBlockedUp = useDownloadStore.getState().downloads
      .filter(d => d.queueId === 'part-q')
      .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0))
      .map(d => d.id);
    expect(afterBlockedUp).toEqual(['q-1', 's-1', 'p-1', 'p-2']);

    // Moving p-2 up within the paused partition succeeds cleanly.
    await useDownloadStore.getState().moveInQueue('p-2', 'up');
    const afterPausedReorder = useDownloadStore.getState().downloads
      .filter(d => d.queueId === 'part-q')
      .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0))
      .map(d => d.id);
    expect(afterPausedReorder).toEqual(['q-1', 's-1', 'p-2', 'p-1']);
  });

  it('user-initiated download actions cancel a pending post-queue system action countdown', async () => {
    const cancelSpy = vi.fn();
    const unregister = registerPostActionCanceller(cancelSpy);
    try {
      useDownloadStore.setState({
        queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }],
        downloads: []
      });
      await useDownloadStore.getState().addDownload({
        id: 'cancel-post-action-1',
        url: 'https://example.com/new.bin',
        fileName: 'new.bin',
        destination: '/tmp',
        category: 'Other',
        dateAdded: ''
      }, { type: 'add-to-queue', queueId: MAIN_QUEUE_ID });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it('assignToQueue rejects missing target queues and does not bump lifecycle generation when a queued item becomes active during hold', async () => {
    useDownloadStore.setState({
      queues: [
        { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
        { id: 'q-src', name: 'Source', isMain: false },
        { id: 'q-dst', name: 'Dest', isMain: false }
      ],
      downloads: [
        { id: 'active-race', url: 'https://example.com/r', fileName: 'race.bin', status: 'queued', category: 'Other', queueId: 'q-src', queuePosition: 0, dateAdded: '' }
      ] as any[],
      backendRegisteredIds: new Set(['active-race'])
    });

    await expect(useDownloadStore.getState().assignToQueue(['active-race'], 'missing-queue'))
      .rejects.toThrow('Queue no longer exists.');

    const generationBefore = currentDownloadLifecycleGeneration('active-race');
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'begin_queue_dispatch_hold') {
        useDownloadStore.getState().updateDownload('active-race', { status: 'downloading' });
        return 'hold-race' as never;
      }
      return undefined as never;
    });

    await expect(useDownloadStore.getState().assignToQueue(['active-race'], 'q-dst'))
      .rejects.toThrow();
    expect(currentDownloadLifecycleGeneration('active-race')).toBe(generationBefore);
    expect(ipc.invokeCommand).not.toHaveBeenCalledWith('cancel_enqueue_generation', expect.anything());
  });

  it('removeQueue ignores rows with pending removalJobs and rolls back on persistence failure', async () => {
    const originalSettings = useSettingsStore.getState();
    const setScheduler = vi.fn();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...originalSettings,
      scheduler: { enabled: true, selectedQueueIds: ['q-rem'] },
      setScheduler
    } as any);
    try {
      useDownloadStore.setState({
        queues: [
          { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
          { id: 'q-rem', name: 'Removing', isMain: false }
        ],
        downloads: [
          { id: 'removing-row', url: 'https://example.com/x', fileName: 'x.bin', status: 'paused', category: 'Other', queueId: 'q-rem', queuePosition: 0, dateAdded: '' }
        ] as any[],
        removalJobs: {
          'removing-row': { id: 'removing-row', phase: 'pending', deleteAssets: false, revision: 1 } as any
        }
      });

      const dispose = initializeDownloadPersistence('main');
      try {
        vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
          if (command === 'db_commit_download_state') throw new Error('sqlite busy');
          return undefined as never;
        });

        await expect(useDownloadStore.getState().removeQueue('q-rem'))
          .rejects.toThrow('sqlite busy');
        // Queue and scheduler state must both be rolled back on commit failure.
        expect(useDownloadStore.getState().queues.some(q => q.id === 'q-rem')).toBe(true);
        expect(setScheduler).toHaveBeenLastCalledWith({ enabled: true, selectedQueueIds: ['q-rem'] });

        // Once persistence succeeds, removeQueue completes without tripping on removalJobs.
        vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);
        await expect(useDownloadStore.getState().removeQueue('q-rem')).resolves.toBeUndefined();
        expect(useDownloadStore.getState().queues.some(q => q.id === 'q-rem')).toBe(false);
      } finally {
        dispose();
      }
    } finally {
      vi.mocked(useSettingsStore.getState).mockReturnValue(originalSettings);
    }
  });

  it('pauseAll skips downloads with pending removalJobs', async () => {
    useDownloadStore.setState({
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }],
      downloads: [
        { id: 'normal-active', url: 'https://example.com/a', fileName: 'a.bin', status: 'downloading', category: 'Other', queueId: MAIN_QUEUE_ID, queuePosition: 0, dateAdded: '' },
        { id: 'removing-active', url: 'https://example.com/b', fileName: 'b.bin', status: 'downloading', category: 'Other', queueId: MAIN_QUEUE_ID, queuePosition: 1, dateAdded: '' }
      ] as any[],
      removalJobs: {
        'removing-active': { id: 'removing-active', phase: 'running', deleteAssets: true, revision: 1 } as any
      }
    });
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);

    await expect(useDownloadStore.getState().pauseAll()).resolves.toBe(1);
    expect(useDownloadStore.getState().downloads.find(d => d.id === 'normal-active')?.status).toBe('paused');
    expect(useDownloadStore.getState().downloads.find(d => d.id === 'removing-active')?.status).toBe('downloading');
  });

  it('preserves auto-start fallback queued during pendingAddModalBusy even when flushed as a cloned payload', async () => {
    const originalSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...originalSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false
    } as never);
    try {
      let resolveMetadata!: (value: unknown) => void;
      const invokeMock = vi.mocked(ipc.invokeCommand);
      invokeMock.mockImplementation(async (command: string) => {
        if (command === 'get_platform_info') {
          return { os: 'macos', arch: 'aarch64', targetTriple: 'aarch64-apple-darwin', portable: false } as never;
        }
        if (command === 'fetch_metadata') {
          return new Promise(resolve => { resolveMetadata = resolve; }) as never;
        }
        if (command === 'show_main_window') return undefined as never;
        return undefined as never;
      });

      const request = {
        request_id: 'f'.repeat(32),
        urls: ['https://example.com/fallback-race.zip'],
        referer: null,
        silent: true,
        filename: 'fallback-race.zip',
        headers: null,
        cookies: null,
        cookie_scopes: null,
        media: false,
        torrent: false,
        batch: false,
        batch_name: null,
        window_restored: false
      };

      // Claim and start auto-start while modal is idle.
      await expect(useDownloadStore.getState().handleExtensionDownload(request)).resolves.toBe(true);

      // Modal becomes busy while metadata probe is in flight, then probe triggers SSRF fallback.
      useDownloadStore.getState().setPendingAddModalBusy(true);
      resolveMetadata(Promise.reject(new Error('SSRF blocked: private address')));
      await waitForDownloadLifecycleWork();

      expect(useDownloadStore.getState().pendingAddHandoffs).toHaveLength(1);
      const released = useDownloadStore.getState().releasePendingAddHandoffs();
      expect(released.handoffs).toHaveLength(1);

      // Replay a shallow-cloned copy (simulating normalization across queue hops):
      // fallbackExtensionRequestIds must ensure it opens the Add modal instead of being dropped.
      await useDownloadStore.getState().handleExtensionDownload({ ...released.handoffs[0] });
      expect(useDownloadStore.getState().isAddModalOpen).toBe(true);
      expect(useDownloadStore.getState().pendingAddUrls).toBe('https://example.com/fallback-race.zip');
    } finally {
      vi.mocked(useSettingsStore.getState).mockReturnValue(originalSettings);
    }
  });

  it('assignToQueue and removeQueue persistence rollbacks preserve concurrent updates to unrelated downloads', async () => {
    const dispose = initializeDownloadPersistence('main');
    try {
      useDownloadStore.setState({
        queues: [
          { id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true },
          { id: 'q-src', name: 'Source', isMain: false },
          { id: 'q-dst', name: 'Dest', isMain: false }
        ],
        downloads: [
          { id: 'move-me', url: 'https://example.com/a', fileName: 'a.bin', status: 'paused', category: 'Other', queueId: 'q-src', queuePosition: 0, dateAdded: '' },
          { id: 'unrelated-active', url: 'https://example.com/b', fileName: 'b.bin', status: 'downloading', category: 'Other', queueId: MAIN_QUEUE_ID, queuePosition: 0, dateAdded: '' }
        ] as any[]
      });

      vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
        if (command === 'db_commit_download_state') {
          // Concurrent completion and new row arrive while persistence is in flight.
          useDownloadStore.getState().updateDownload('unrelated-active', { status: 'completed' });
          useDownloadStore.setState(state => ({
            downloads: [
              ...state.downloads,
              { id: 'concurrent-new', url: 'https://example.com/c', fileName: 'c.bin', status: 'queued', category: 'Other', queueId: MAIN_QUEUE_ID, queuePosition: 1, dateAdded: '' } as any
            ]
          }));
          throw new Error('sqlite locked');
        }
        return undefined as never;
      });

      await expect(useDownloadStore.getState().assignToQueue(['move-me'], 'q-dst'))
        .rejects.toThrow('sqlite locked');

      const afterAssignRollback = useDownloadStore.getState().downloads;
      expect(afterAssignRollback.find(d => d.id === 'move-me')?.queueId).toBe('q-src');
      expect(afterAssignRollback.find(d => d.id === 'unrelated-active')?.status).toBe('completed');
      expect(afterAssignRollback.some(d => d.id === 'concurrent-new')).toBe(true);

      // Now verify removeQueue rollback similarly preserves concurrent mutations.
      vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
        if (command === 'db_commit_download_state') {
          useDownloadStore.getState().updateDownload('concurrent-new', { status: 'completed' });
          throw new Error('sqlite locked remove');
        }
        return undefined as never;
      });

      await expect(useDownloadStore.getState().removeQueue('q-src'))
        .rejects.toThrow('sqlite locked remove');

      expect(useDownloadStore.getState().queues.some(q => q.id === 'q-src')).toBe(true);
      expect(useDownloadStore.getState().downloads.find(d => d.id === 'move-me')?.queueId).toBe('q-src');
      expect(useDownloadStore.getState().downloads.find(d => d.id === 'concurrent-new')?.status).toBe('completed');
    } finally {
      dispose();
    }
  });

  it('keeps queued status instead of failing when backend rejects dispatch during shutdown', async () => {
    useDownloadStore.setState({
      downloads: [
        {
          id: 'shutdown-dispatch',
          url: 'https://example.com/file.iso',
          fileName: 'file.iso',
          destination: '/tmp',
          status: 'queued',
          category: 'Other',
          dateAdded: '',
          queueId: MAIN_QUEUE_ID,
          hasBeenDispatched: false
        }
      ] as any[]
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') {
        throw new Error('Firelink is preparing to exit');
      }
      return undefined as never;
    });

    await expect(dispatchItem('shutdown-dispatch')).resolves.toBe(false);
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      status: 'queued',
      hasBeenDispatched: false,
      lastError: undefined
    });
  });

  it('recomputes torrent bytes and fraction when expanding file selection so undownloaded files do not clamp at 100%', async () => {
    useDownloadStore.setState({
      downloads: [
        {
          id: 'torrent-select',
          url: 'torrent:abc',
          fileName: 'pack',
          destination: '/tmp',
          status: 'paused',
          isTorrent: true,
          fraction: 1,
          downloadedBytes: 1_000_000,
          totalBytes: 1_000_000,
          size: '1 MB',
          category: 'Torrents',
          dateAdded: '',
          queueId: MAIN_QUEUE_ID
        }
      ] as any[]
    });
    useDownloadProgressStore.getState().updateDownloadProgress('torrent-select', {
      id: 'torrent-select',
      fraction: 1,
      speed: '0 B/s',
      eta: '-',
      size: '1 MB',
      size_is_final: true,
      downloaded_bytes: 1_000_000,
      total_bytes: 1_000_000
    });

    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'set_torrent_file_selection') {
        return {
          files: [
            { index: 1, relativePath: 'a.bin', length: 1_000_000, selected: true, completedLength: 1_000_000 },
            { index: 2, relativePath: 'b.bin', length: 3_000_000, selected: true, completedLength: 0 }
          ]
        } as never;
      }
      return undefined as never;
    });

    await useDownloadStore.getState().setTorrentFileSelection('torrent-select', [1, 2]);
    expect(useDownloadProgressStore.getState().progressMap['torrent-select']).toBeUndefined();
    expect(useDownloadStore.getState().downloads[0]).toMatchObject({
      torrentFileIndices: undefined,
      downloadedBytes: 1_000_000,
      totalBytes: 4_000_000,
      fraction: 0.25
    });
  });

  it('does not replace a native yt-dlp media site URL with a delayed raw manifest sniff', async () => {
    const handoffId = 'm-native-yt';
    const youtubeUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const manifestUrl = 'https://rr1.googlevideo.com/master.m3u8';
    useDownloadStore.getState().openAddModalWithUrls(
      youtubeUrl,
      youtubeUrl,
      null,
      null,
      null,
      true,
      undefined,
      false,
      undefined,
      false,
      undefined,
      undefined,
      handoffId
    );

    const disposition = await useDownloadStore.getState().handleExtensionMediaDiscoveryUpdate({
      request_id: 'req-yt-sniff',
      handoff_id: handoffId,
      phase: 'discovered',
      urls: [manifestUrl],
      referer: youtubeUrl,
      headers: null
    });

    expect(disposition).toBe('stale');
    expect(useDownloadStore.getState().pendingAddUrls).toBe(youtubeUrl);
    expect(useDownloadStore.getState().pendingAddRequestContexts[youtubeUrl]).toBeDefined();
    expect(useDownloadStore.getState().pendingAddRequestContexts[manifestUrl]).toBeUndefined();
  });

  it('stages an already-acknowledged auto-start capture when shutdown aborts its probe', async () => {
    const originalSettings = useSettingsStore.getState();
    vi.mocked(useSettingsStore.getState).mockReturnValue({
      ...originalSettings,
      autoStartDownloads: true,
      askWhereToSaveEachFile: false,
      baseDownloadFolder: '/tmp/downloads',
      perServerConnections: 8
    });

    let resolveMeta!: (value: unknown) => void;
    const metaPromise = new Promise(resolve => {
      resolveMeta = resolve;
    });
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'fetch_metadata') return metaPromise as never;
      return undefined as never;
    });

    try {
      const handled = await useDownloadStore.getState().handleExtensionDownload({
        request_id: 'req-shutdown-autostart',
        urls: ['https://example.com/archive.tar.gz'],
        referer: 'https://example.com',
        silent: true,
        filename: 'archive.tar.gz',
        headers: null,
        cookies: null,
        cookie_scopes: null,
        media: false,
        torrent: false,
        batch: false,
        batch_name: null
      });
      expect(handled).toBe(true);

      await vi.waitFor(() => {
        expect(vi.mocked(ipc.invokeCommand).mock.calls.some(call => call[0] === 'fetch_metadata')).toBe(true);
      });

      closeDownloadWorkAdmission();
      resolveMeta({ filename: 'archive.tar.gz', size: '50 MB', size_bytes: 50_000_000, resumable: true });

      await vi.waitFor(() => {
        expect(useDownloadStore.getState().downloads.some(
          d => d.url === 'https://example.com/archive.tar.gz' && d.status === 'staged'
        )).toBe(true);
      });
    } finally {
      reopenDownloadWorkAdmission();
      vi.mocked(useSettingsStore.getState).mockReturnValue(originalSettings);
    }
  });

  it('materializes implicit destinations and persists to SQLite when reassigning deleted custom categories', async () => {
    const customSettings = {
      baseDownloadFolder: '/Users/test/Downloads',
      categorySubfoldersEnabled: true,
      categorySubfolders: { 'custom:ebooks': 'Ebooks', Other: 'Other' },
      categoryDirectoryOverrides: {},
      downloadCategories: [
        {
          id: 'custom:ebooks',
          name: 'Ebooks',
          isBuiltIn: false,
          extensions: ['epub'],
          subfolder: 'Ebooks',
          icon: 'book-open',
          color: 'emerald',
        },
        {
          id: 'Other',
          name: '',
          isBuiltIn: true,
          extensions: [],
          subfolder: 'Other',
          icon: 'file-question',
          color: 'slate',
        },
      ],
    };

    useDownloadStore.setState({
      downloads: [
        {
          id: 'dl-ebook-auto',
          url: 'https://example.com/book.epub',
          fileName: 'book.epub',
          status: 'completed',
          category: 'custom:ebooks',
          dateAdded: '2026-12-31T00:00:00.000Z',
        },
        {
          id: 'dl-ebook-explicit',
          url: 'https://example.com/book2.epub',
          fileName: 'book2.epub',
          status: 'completed',
          category: 'custom:ebooks',
          destination: '/Volumes/Library',
          dateAdded: '2026-12-31T00:00:00.000Z',
        },
      ],
    });

    vi.mocked(ipc.invokeCommand).mockClear();
    vi.mocked(ipc.invokeCommand).mockResolvedValue(undefined as never);
    const disposePersistence = initializeDownloadPersistence('main');

    try {
      const moved = await useDownloadStore
        .getState()
        .reassignCategoriesToOther(['custom:ebooks'], customSettings);
      expect(moved).toBe(2);

      const autoRow = useDownloadStore.getState().downloads.find(d => d.id === 'dl-ebook-auto')!;
      const explicitRow = useDownloadStore.getState().downloads.find(d => d.id === 'dl-ebook-explicit')!;
      expect(autoRow.category).toBe('Other');
      expect(autoRow.destination).toBe('/Users/test/Downloads/Ebooks');
      expect(explicitRow.category).toBe('Other');
      expect(explicitRow.destination).toBe('/Volumes/Library');
      expect(
        vi.mocked(ipc.invokeCommand).mock.calls.some(call => call[0] === 'db_commit_download_state')
      ).toBe(true);

      // On persistence failure, revert category and destination cleanly.
      useDownloadStore.setState({
        downloads: [
          {
            id: 'dl-ebook-rollback',
            url: 'https://example.com/book3.epub',
            fileName: 'book3.epub',
            status: 'completed',
            category: 'custom:ebooks',
            dateAdded: '2026-12-31T00:00:00.000Z',
          },
        ],
      });
      await commitDownloadState();
      vi.mocked(ipc.invokeCommand).mockImplementationOnce(async () => {
        throw new Error('SQLite busy');
      });
      await expect(
        useDownloadStore.getState().reassignCategoriesToOther(['custom:ebooks'], customSettings)
      ).rejects.toThrow('SQLite busy');
      const reverted = useDownloadStore.getState().downloads.find(d => d.id === 'dl-ebook-rollback')!;
      expect(reverted.category).toBe('custom:ebooks');
      expect(reverted.destination).toBeUndefined();

      // Rows with active removalJobs are skipped, and rollback preserves concurrent edits
      // to destination made by another operation while persistence is in flight.
      useDownloadStore.setState({
        downloads: [
          {
            id: 'dl-being-removed',
            url: 'https://example.com/removing.epub',
            fileName: 'removing.epub',
            status: 'completed',
            category: 'custom:ebooks',
            dateAdded: '2026-12-31T00:00:00.000Z',
          },
          {
            id: 'dl-concurrent-move',
            url: 'https://example.com/moving.epub',
            fileName: 'moving.epub',
            status: 'paused',
            category: 'custom:ebooks',
            dateAdded: '2026-12-31T00:00:00.000Z',
          },
        ],
        removalJobs: {
          'dl-being-removed': {
            id: 'dl-being-removed',
            deleteData: false,
            startedAt: Date.now(),
          },
        } as any,
      });
      await commitDownloadState();
      vi.mocked(ipc.invokeCommand).mockImplementationOnce(async () => {
        // Yield a microtask like real IPC so commitDownloadState() is awaiting
        // this snapshot before a concurrent move updates destination.
        await Promise.resolve();
        useDownloadStore.setState(state => ({
          downloads: state.downloads.map(d =>
            d.id === 'dl-concurrent-move' ? { ...d, destination: '/Volumes/Moved' } : d
          ),
        }));
        throw new Error('SQLite busy 2');
      });
      await expect(
        useDownloadStore.getState().reassignCategoriesToOther(['custom:ebooks'], customSettings)
      ).rejects.toThrow('SQLite busy 2');
      const skippedRow = useDownloadStore.getState().downloads.find(d => d.id === 'dl-being-removed')!;
      const movedRow = useDownloadStore.getState().downloads.find(d => d.id === 'dl-concurrent-move')!;
      expect(skippedRow.category).toBe('custom:ebooks');
      expect(skippedRow.destination).toBeUndefined();
      expect(movedRow.category).toBe('custom:ebooks');
      expect(movedRow.destination).toBe('/Volumes/Moved');
    } finally {
      useDownloadStore.setState({ removalJobs: {} });
      disposePersistence();
    }
  });

  it('suppresses Dock badge counts in menuBar-only visibility mode and classifies canonicalized filenames', async () => {
    const originalSettings = useSettingsStore.getState();
    useDownloadStore.setState({
      queues: [{ id: MAIN_QUEUE_ID, name: 'Main Queue', isMain: true }],
      downloads: [
        {
          id: 'dl-active-menubar',
          url: 'https://example.com/file.zip',
          fileName: 'file.zip',
          status: 'paused',
          category: 'Compressed',
          dateAdded: '2026-12-31T00:00:00.000Z',
        },
      ],
    });
    vi.mocked(ipc.invokeCommand).mockClear();
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'begin_dock_badge_session') return 1 as never;
      return undefined as never;
    });

    try {
      // Establish a non-zero Dock badge while in 'both' mode, then confirm
      // switching to 'menuBar' clears it to 0 even with active transfers.
      vi.mocked(useSettingsStore.getState).mockReturnValue({
        ...originalSettings,
        showDockBadge: true,
        macOsVisibilityMode: 'both',
      });
      useDownloadStore.getState().updateDownload('dl-active-menubar', { status: 'downloading' });
      await vi.waitFor(() => {
        expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
          'update_dock_badge',
          expect.objectContaining({ count: 1 })
        );
      });

      vi.mocked(ipc.invokeCommand).mockClear();
      vi.mocked(useSettingsStore.getState).mockReturnValue({
        ...originalSettings,
        showDockBadge: true,
        macOsVisibilityMode: 'menuBar',
      });
      useDownloadStore.getState().updateDownload('dl-active-menubar', { status: 'downloading' });
      await vi.waitFor(() => {
        expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith(
          'update_dock_badge',
          expect.objectContaining({ count: 0 })
        );
      });

      await useDownloadStore.getState().addDownload(
        {
          id: 'dl-trailing-dot',
          url: 'https://example.com/report.pdf',
          fileName: 'report.pdf.',
          category: 'Other',
          dateAdded: '2026-12-31T00:00:00.000Z',
        },
        { type: 'add-to-queue', queueId: MAIN_QUEUE_ID }
      );
      const added = useDownloadStore.getState().downloads.find(d => d.id === 'dl-trailing-dot')!;
      expect(added.fileName).toBe('report.pdf');
      expect(added.category).toBe('Documents');
    } finally {
      vi.mocked(useSettingsStore.getState).mockReturnValue(originalSettings);
    }
  });

  it('handles structured deep links by stripping credentials and opening Add modal for review', () => {
    useDownloadStore.getState().handleStructuredDeepLink({
      urls: ['https://cdn.example.com/live/master.m3u8?token=abc'],
      referer: 'https://player.example.com/watch/1',
      filename: 'live-stream.mkv',
      mediaMode: 'media',
      headers: 'Origin: https://player.example.com\nCookie: session=secret\nAuthorization: Bearer secret',
    });

    const state = useDownloadStore.getState();
    expect(state.isAddModalOpen).toBe(true);
    expect(state.pendingAddUrls).toBe('https://cdn.example.com/live/master.m3u8?token=abc');
    expect(state.pendingAddReferer).toBe('https://player.example.com/watch/1');
    expect(state.pendingAddFilename).toBe('live-stream.mkv');
    expect(state.pendingAddMediaUrls).toEqual(['https://cdn.example.com/live/master.m3u8?token=abc']);
    expect(state.pendingAddHeaders).toBe('Origin: https://player.example.com');
  });

  it('keeps decryption keys ephemeral in memory, forwards to enqueue_download, and clears on completion', async () => {
    vi.mocked(ipc.invokeCommand).mockClear();
    vi.mocked(ipc.invokeCommand).mockImplementation(async (command: string) => {
      if (command === 'enqueue_download') return { id: 'dl-cenc-live', filename: 'stream.mkv' } as never;
      if (command === 'resume_download') return false as never;
      if (command === 'get_pending_order') return [] as never;
      if (command === 'stop_and_save_live_recording') return true as never;
      return undefined as never;
    });

    const started = await useDownloadStore.getState().addDownload(
      {
        id: 'dl-cenc-live',
        url: 'https://cdn.example.com/stream/manifest.mpd',
        fileName: 'stream.mkv',
        destination: '/tmp',
        category: 'Movies',
        dateAdded: '2026-12-31T00:00:00.000Z',
        isMedia: true,
        isLive: true,
        decryptionConfig: {
          cencKeys: ['00112233445566778899aabbccddeeff:ffeeddccbbaa99887766554433221100'],
        },
      },
      { type: 'start-now' }
    );
    expect(started).toBe(true);

    // Must never persist decryptionConfig into store DownloadItem state.
    const stored = useDownloadStore.getState().downloads.find(d => d.id === 'dl-cenc-live')!;
    expect(stored).toBeDefined();
    expect(stored.isLive).toBe(true);
    expect('decryptionConfig' in stored).toBe(false);

    // Transiently forwarded to enqueue_download payload.
    const enqueueCall = vi.mocked(ipc.invokeCommand).mock.calls.find(([cmd]) => cmd === 'enqueue_download');
    expect(enqueueCall).toBeDefined();
    expect((enqueueCall?.[1] as { item?: { is_live?: boolean; decryption_config?: unknown } })?.item).toMatchObject({
      is_live: true,
      decryption_config: {
        cencKeys: ['00112233445566778899aabbccddeeff:ffeeddccbbaa99887766554433221100'],
      },
    });

    // Stop & Save live recording guards on active downloading status and invokes the backend command.
    await expect(useDownloadStore.getState().stopAndSaveLiveRecording('dl-cenc-live')).resolves.toBe(false);
    useDownloadStore.getState().updateDownload('dl-cenc-live', { status: 'downloading' });
    await expect(useDownloadStore.getState().stopAndSaveLiveRecording('dl-cenc-live')).resolves.toBe(true);
    expect(vi.mocked(ipc.invokeCommand)).toHaveBeenCalledWith('stop_and_save_live_recording', { id: 'dl-cenc-live' });

    // Completing the download clears the ephemeral key so a subsequent resume/retry won't retain stale keys.
    useDownloadStore.getState().updateDownload('dl-cenc-live', { status: 'completed' });
    useDownloadStore.getState().updateDownload('dl-cenc-live', { status: 'failed' });
    vi.mocked(ipc.invokeCommand).mockClear();
    await useDownloadStore.getState().resumeDownload('dl-cenc-live');
    const secondEnqueue = vi.mocked(ipc.invokeCommand).mock.calls.find(([cmd]) => cmd === 'enqueue_download');
    expect(secondEnqueue).toBeDefined();
    expect((secondEnqueue?.[1] as { item?: { decryption_config?: unknown } })?.item?.decryption_config).toBeUndefined();
  });
});
