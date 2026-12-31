import { beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => {
  const slots: any[] = [];
  let cursor = 0;
  let pendingEffects: any[] = [];
  let didScheduleUpdate = false;

  const sameDeps = (left: unknown[] | undefined, right: unknown[] | undefined) =>
    left !== undefined
    && right !== undefined
    && left.length === right.length
    && left.every((value, index) => Object.is(value, right[index]));

  const takeSlot = (kind: string, initialize: () => any) => {
    const index = cursor++;
    if (!slots[index]) slots[index] = { kind, ...initialize() };
    if (slots[index].kind !== kind) throw new Error(`Hook order changed at slot ${index}`);
    return slots[index];
  };

  return {
    slots,
    beginRender() {
      cursor = 0;
      pendingEffects = [];
      didScheduleUpdate = false;
    },
    finishRender() {
      for (const slot of pendingEffects) {
        slot.cleanup?.();
        slot.cleanup = slot.nextEffect?.() || undefined;
        slot.deps = slot.nextDeps;
      }
      return didScheduleUpdate;
    },
    resetHooks() {
      slots.length = 0;
      cursor = 0;
      pendingEffects = [];
      didScheduleUpdate = false;
    },
    useState(initial: unknown) {
      const slot = takeSlot('state', () => ({ value: typeof initial === 'function' ? (initial as Function)() : initial }));
      if (!slot.setState) {
        slot.setState = (next: unknown) => {
          const value = typeof next === 'function' ? (next as Function)(slot.value) : next;
          if (!Object.is(slot.value, value)) {
            slot.value = value;
            didScheduleUpdate = true;
          }
        };
      }
      return [slot.value, slot.setState];
    },
    useRef(initial: unknown) {
      const slot = takeSlot('ref', () => ({ ref: { current: initial } }));
      return slot.ref;
    },
    useCallback(callback: Function, deps?: unknown[]) {
      const slot = takeSlot('callback', () => ({ callback, deps }));
      if (!sameDeps(slot.deps, deps)) {
        slot.callback = callback;
        slot.deps = deps;
      }
      return slot.callback;
    },
    useEffect(effect: Function, deps?: unknown[]) {
      const slot = takeSlot('effect', () => ({ deps: undefined, cleanup: undefined }));
      if (!sameDeps(slot.deps, deps)) {
        slot.nextEffect = effect;
        slot.nextDeps = deps;
        pendingEffects.push(slot);
      }
    },
    invoke: vi.fn(),
    fetchMediaMetadata: vi.fn(),
    fetchMediaPlaylistMetadata: vi.fn(),
    addDownload: vi.fn(),
    addToast: vi.fn(),
    storeState: null as any,
    settingsState: null as any,
    defaultTranslator: null as any,
  };
});

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: testState.useState,
    useRef: testState.useRef,
    useCallback: testState.useCallback,
    useEffect: testState.useEffect,
    useId: () => 'test-id',
    useMemo: (factory: () => unknown) => factory(),
  };
});

vi.mock('zustand/react/shallow', async () => {
  const { shallow } = await import('zustand/vanilla/shallow');
  return {
    useShallow: <S, U>(selector: (state: S) => U) => {
      const prev = testState.useRef(undefined as U | undefined);
      return (state: S) => {
        const next = selector(state);
        return shallow(prev.current, next) ? (prev.current as U) : (prev.current = next);
      };
    },
  };
});

vi.mock('../store/useDownloadStore', () => {
  const useDownloadStore = Object.assign(
    vi.fn((selector?: (state: typeof testState.storeState) => unknown) =>
      typeof selector === 'function' ? selector(testState.storeState) : testState.storeState
    ),
    { getState: vi.fn(() => testState.storeState) }
  );
  return {
    useDownloadStore,
    currentDownloadLifecycleGeneration: () => '1',
    getSiteLogin: vi.fn(() => null),
    getProxyArgs: vi.fn(async () => null),
  };
});

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: Object.assign(
    vi.fn((selector?: (state: typeof testState.settingsState) => unknown) =>
      typeof selector === 'function' ? selector(testState.settingsState) : testState.settingsState
    ),
    { getState: vi.fn(() => testState.settingsState) }
  ),
}));

vi.mock('../ipc', () => ({ invokeCommand: testState.invoke }));
vi.mock('../utils/mediaMetadata', () => ({
  fetchMediaMetadataDeduped: testState.fetchMediaMetadata,
  fetchMediaPlaylistMetadataDeduped: testState.fetchMediaPlaylistMetadata,
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ addToast: testState.addToast }) }));
vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: testState.defaultTranslator, i18n: { language: 'en' } }),
  };
});
vi.mock('../hooks/useModalFocus', () => ({ useModalFocus: () => null, isTopmostModal: () => true }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(async () => null) }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn(async () => undefined) }));
vi.mock('./DuplicateResolutionModal', () => ({ DuplicateResolutionModal: () => null }));
vi.mock('./TorrentWebSeedEditor', () => ({ TorrentWebSeedEditor: () => null }));
vi.mock('./AddDownloadPreviewRow', () => ({ AddDownloadPreviewRow: () => null }));
vi.mock('lucide-react', () => {
  const Icon = () => null;
  return {
    Archive: Icon, ArrowRight: Icon, BookOpen: Icon, Box: Icon, ChevronDown: Icon,
    ChevronRight: Icon, Code2: Icon, Copy: Icon, Cpu: Icon, Database: Icon, FileCode2: Icon,
    FileQuestion: Icon, FileText: Icon, Film: Icon, Folder: Icon, FolderPlus: Icon,
    Gamepad2: Icon, Globe: Icon, HardDrive: Icon, Image: Icon, Link: Icon, Magnet: Icon,
    Music: Icon, Palette: Icon, Play: Icon, RefreshCw: Icon, Save: Icon, Settings: Icon,
    Shield: Icon, Sparkles: Icon, Terminal: Icon, Type: Icon, Video: Icon,
  };
});
vi.mock('../utils/platform', () => ({ getPlatformInfo: vi.fn(async () => ({ os: 'linux' })) }));
vi.mock('../utils/downloadLocations', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/downloadLocations')>();
  return {
    ...actual,
    expandTilde: vi.fn(async (path: string) => path.replace(/^~/, '/Users/test')),
    resolveCategoryDestination: vi.fn(async () => '/downloads'),
    resolveDownloadFilePath: vi.fn(async (_destination: string, fileName: string) => `/downloads/${fileName}`),
    resolveInitialAddWindowLocation: vi.fn(() => ({ path: '/downloads', isManual: false })),
  };
});

import { open } from '@tauri-apps/plugin-dialog';
import { AddDownloadsModal } from './AddDownloadsModal';

const defaultInvoke = async (command: string) => {
  switch (command) {
    case 'get_usenet_settings': return { enabled: true };
    case 'get_free_space': return '1000000';
    case 'fetch_metadata': return { filename: 'sample.bin', size: '12 B', size_bytes: 12, resumable: true };
    case 'inspect_download_target': return { kind: 'missing', fingerprint: null, ownedBy: null };
    case 'inspect_torrent': return {
      torrentPath: '/cache/draft.torrent',
      infoHash: '0123456789abcdef',
      name: 'sample-torrent',
      files: [{ index: 0, path: 'sample.bin', length: 12 }],
      totalBytes: 12,
    };
    case 'copy_torrent_metadata': return '/cache/accepted.torrent';
    default: return undefined;
  }
};

const makeTranslator = () => {
  const keyPath = (parts: string[]): object => new Proxy({}, {
    get(_target, property) {
      return property === Symbol.toPrimitive
        ? () => parts.join('.')
        : keyPath([...parts, String(property)]);
    },
  });
  const keys = keyPath([]);
  return (selector: (value: any) => unknown) => String(selector(keys));
};

let tree: any;

const renderUntilStable = () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    testState.beginRender();
    tree = AddDownloadsModal();
    if (!testState.finishRender()) return tree;
  }
  throw new Error('AddDownloadsModal did not settle after synchronous effects');
};

const waitForPostcondition = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    renderUntilStable();
    if (condition()) return;
    // Yield the event loop so async metadata work and its final state update
    // can settle before checking the actual rendered postcondition again.
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('AddDownloadsModal did not reach the expected review state');
};

const elements = (root: any): any[] => {
  const found: any[] = [];
  const visit = (value: any) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object' || !value.props) return;
    found.push(value);
    visit(value.props.children);
  };
  visit(root);
  return found;
};

const textOf = (value: any): string => {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textOf).join(' ');
  return value?.props ? textOf(value.props.children) : '';
};

const linkInput = () => elements(tree).find(element => element.type === 'textarea' && element.props.id === 'add-download-links-input');
const startButton = () => elements(tree).find(element =>
  element.type === 'button' && String(element.props.className).includes('add-download-button-primary')
);
const previewRows = () => elements(tree).filter(element =>
  typeof element.props.file === 'string' && typeof element.props.onSelectDetails === 'function'
);
const draftRows = () => testState.slots
  .filter(slot => slot?.kind === 'state' && Array.isArray(slot.value))
  .flatMap(slot => slot.value)
  .filter((value: any) => value && typeof value.sourceUrl === 'string' && typeof value.status === 'string');
const chooseButton = (key: string) => elements(tree).find(element =>
  element.type === 'button' && textOf(element).includes(key)
);

const enterLink = async (url: string) => {
  const input = linkInput();
  expect(input).toBeDefined();
  input.props.onChange({ target: { value: url } });
  renderUntilStable();
  await waitForPostcondition(() => {
    const row = previewRows()[0];
    return Boolean(row && !textOf(row.props.details).includes('addDownloads.fetching'));
  });
};

const startReviewedDownload = async () => {
  const button = startButton();
  expect(button).toBeDefined();
  expect(button.props.disabled).toBe(false);
  await button.props.onClick();
  renderUntilStable();
};

describe('AddDownloadsModal link review and dispatch', () => {
  beforeEach(() => {
    testState.resetHooks();
    testState.invoke.mockReset();
    testState.fetchMediaMetadata.mockReset();
    testState.fetchMediaPlaylistMetadata.mockReset();
    testState.addDownload.mockReset().mockResolvedValue(true);
    testState.addToast.mockReset();
    testState.invoke.mockImplementation(defaultInvoke as any);
    testState.fetchMediaMetadata.mockImplementation(async () => ({
      title: 'Example video',
      formats: [{ format_id: 'best', ext: 'mp4', resolution: '720p' }],
    } as any));
    testState.fetchMediaPlaylistMetadata.mockResolvedValue({ entries: [] } as any);
    testState.defaultTranslator = makeTranslator();
    testState.settingsState = {
      baseDownloadFolder: '/downloads',
      rememberLastUsedDownloadDirectory: false,
      lastUsedDownloadDirectory: null,
      perServerConnections: 16,
      mediaCookieSource: 'none',
      mediaCookieFile: null,
      mediaCookieBrowserProfiles: {},
      customUserAgent: '',
      keychainAccessReady: false,
      keychainPromptDismissed: false,
      askWhereToSaveEachFile: false,
      setShowKeychainModal: vi.fn(),
    };
    testState.storeState = {
      isAddModalOpen: true,
      pendingAddUrls: '',
      pendingAddReferer: '',
      pendingAddFilename: '',
      pendingAddHeaders: '',
      pendingAddCookies: '',
      pendingAddMediaUrls: [],
      pendingAddTorrentUrls: [],
      pendingAddBatchName: '',
      pendingAddRequestContexts: {},
      pendingAddRequestVersion: 0,
      toggleAddModal: vi.fn(),
      setPendingAddModalBusy: vi.fn(),
      releasePendingAddHandoffs: vi.fn(() => ({ handoffs: [], mediaDiscoveryUpdates: [] })),
      addDownload: testState.addDownload,
      queues: [{ id: 'main', name: 'Main Queue', isMain: true }],
      groups: [],
      resolveGroupForAdd: vi.fn(async (id: string, destination: string) => {
        const group = testState.storeState.groups.find((entry: { id: string }) => entry.id === id);
        if (!group || group.destination !== destination) throw new Error('Group destination changed');
        return group;
      }),
      downloads: [],
    };
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      confirm: vi.fn(() => true),
    });
    renderUntilStable();
  });

  it('reviews a normal URL and dispatches it through the normal download route', async () => {
    const url = 'https://example.com/sample.bin';
    await enterLink(url);

    expect(previewRows()).toHaveLength(1);
    expect(previewRows()[0].props.file).toBe('sample.bin');
    expect(textOf(previewRows()[0].props.details)).toContain('addDownloads.ready');
    await startReviewedDownload();

    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    const [download, action] = testState.addDownload.mock.calls[0];
    expect(download.url).toBe(url);
    expect(download.isMedia).toBe(false);
    expect(download.isTorrent).toBe(false);
    expect(action).toEqual({ type: 'start-now' });
  });

  it('serializes NZB admission and revalidates the selected group after the picker', async () => {
    const destination = '/downloads/group';
    testState.storeState.groups = [{ id: 'g', name: 'Group', destination }];
    await waitForPostcondition(() => Boolean(chooseButton('usenet.startNzb')));
    const groupPicker = elements(tree).find(element => element.type === 'select'
      && elements(element).some(option => option.props.value === 'group:g'));
    groupPicker.props.onChange({ target: { value: 'group:g' } });
    renderUntilStable();
    vi.mocked(open).mockResolvedValueOnce('/input/job.nzb');
    testState.invoke.mockImplementation(async (command: string) => command === 'import_nzb'
      ? { id: 'job', url: 'firelink-nzb://job', fileName: 'job' }
      : defaultInvoke(command));
    const button = chooseButton('usenet.startNzb');
    button.props.onClick();
    button.props.onClick();
    await waitForPostcondition(() => testState.storeState.releasePendingAddHandoffs.mock.calls.length > 0);
    expect(testState.storeState.resolveGroupForAdd).toHaveBeenCalledWith('g', destination);
    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    expect(testState.addDownload).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 'g', destination }), { type: 'start-now' }
    );
  });

  it('adds more files to a saved group, using its destination for each transfer', async () => {
    const destination = '/downloads/projects/iPhone';
    testState.storeState.groups = [{ id: 'iphone', name: 'iPhone', destination }];
    testState.invoke.mockImplementation((command: string, args?: { url?: string }) =>
      command === 'fetch_metadata'
        ? Promise.resolve({ filename: args?.url?.split('/').pop(), size_bytes: 12, resumable: true })
        : defaultInvoke(command)
    );
    linkInput().props.onChange({ target: { value: 'https://example.com/one.bin\nhttps://example.com/two.bin' } });
    await waitForPostcondition(() => previewRows().length === 2 && !startButton()?.props.disabled);
    const groupPicker = elements(tree).find(element => element.type === 'select'
      && elements(element).some(option => option.type === 'option' && option.props.value === 'group:iphone'));
    expect(groupPicker).toBeDefined();
    groupPicker.props.onChange({ target: { value: 'group:iphone' } });
    renderUntilStable();
    await startReviewedDownload();

    expect(testState.addDownload.mock.calls.map(([draft]) => ({
      groupId: draft.groupId, destination: draft.destination, fileName: draft.fileName
    }))).toEqual([
      { groupId: 'iphone', destination, fileName: 'one.bin' },
      { groupId: 'iphone', destination, fileName: 'two.bin' }
    ]);
  });

  it('keeps the draft open if the reviewed group destination changes before submission', async () => {
    const group = { id: 'iphone', name: 'iPhone', destination: '/downloads/iPhone' };
    testState.storeState.groups = [group];
    await enterLink('https://example.com/sample.bin');
    const groupPicker = elements(tree).find(element => element.type === 'select'
      && elements(element).some(option => option.props.value === 'group:iphone'));
    groupPicker.props.onChange({ target: { value: 'group:iphone' } });
    renderUntilStable();
    testState.storeState.resolveGroupForAdd
      .mockResolvedValueOnce(group)
      .mockRejectedValueOnce(new Error('Group destination changed'));
    startButton().props.onClick();
    await waitForPostcondition(() => testState.addToast.mock.calls.some(
      ([toast]) => toast.message === 'Group destination changed'
    ));
    expect(testState.addDownload).not.toHaveBeenCalled();
    expect(linkInput().props.value).toContain('https://example.com/sample.bin');
  });

  it('inspects a magnet even when earlier file links have filled the other metadata lane', async () => {
    const fileUrls = Array.from({ length: 5 }, (_, index) => `https://example.com/file-${index}.bin`);
    const magnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=sample.bin';
    let finishFileMetadata = () => {};
    const pendingFileMetadata = new Promise(resolve => {
      finishFileMetadata = () => resolve(defaultInvoke('fetch_metadata'));
    });
    testState.invoke.mockImplementation((command: string) =>
      command === 'fetch_metadata' ? pendingFileMetadata : defaultInvoke(command)
    );

    linkInput().props.onChange({ target: { value: [...fileUrls, magnet].join('\n') } });
    try {
      await waitForPostcondition(() => draftRows().some(row =>
        row.sourceUrl === magnet && row.torrentMetadataStatus === 'ready'
      ));
      expect(draftRows().filter(row => row.status === 'loading')).toHaveLength(fileUrls.length);
      expect(testState.invoke.mock.calls.filter(([command]) => command === 'fetch_metadata')).toHaveLength(4);
    } finally {
      finishFileMetadata();
    }
    await waitForPostcondition(() => draftRows().every(row => row.status === 'ready'));
  });

  it('keeps a magnet Torrent startable when optional metadata inspection fails', async () => {
    const url = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=sample.bin';
    testState.invoke.mockImplementation(async (command: string, args?: any) => {
      if (command === 'inspect_torrent' && args?.source === url) throw new Error('Magnet metadata unavailable');
      return defaultInvoke(command);
    });
    await enterLink(url);

    expect(previewRows()).toHaveLength(1);
    expect(textOf(previewRows()[0].props.details)).toContain('addDownloads.metadataFailed');
    previewRows()[0].props.onSelectDetails();
    renderUntilStable();
    expect(startButton().props.disabled).toBe(false);
    await startReviewedDownload();

    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    const [download, action] = testState.addDownload.mock.calls[0];
    expect(download.url).toBe(url);
    expect(download.isTorrent).toBe(true);
    expect(download.isMedia).toBe(false);
    expect(action).toEqual({ type: 'start-now' });
  });

  it('preserves an existing torrent if preparing replacement metadata fails', async () => {
    const store = testState.storeState;
    store.removeDownload = vi.fn();
    store.downloads = [{
      id: 'old', url: 'torrent:0123456789abcdef', status: 'paused', fileName: 'sample.bin',
      destination: '/downloads', isTorrent: true, torrentInfoHash: '0123456789abcdef',
    }];
    testState.invoke.mockImplementation(async (command: string) => {
      if (command === 'copy_torrent_metadata') throw new Error('Source disappeared');
      return defaultInvoke(command);
    });
    await enterLink('https://example.com/sample.torrent');
    await startReviewedDownload();
    const review = elements(tree).find(element => element.props.conflicts);
    expect(review.props.conflicts[0].replaceAllowed).toBe(true);
    review.props.onConfirm([{ id: review.props.conflicts[0].id, resolution: 'replace' }]);
    await waitForPostcondition(() => testState.addToast.mock.calls.length > 0);
    expect(testState.invoke).toHaveBeenCalledWith('copy_torrent_metadata', expect.anything());
    expect(store.removeDownload).not.toHaveBeenCalled();
    expect(testState.addDownload).not.toHaveBeenCalled();
  });

  it('keeps both the draft and the retained row retryable after torrent admission fails', async () => {
    await enterLink('https://example.com/sample.torrent');
    testState.addDownload.mockImplementationOnce(async (item: any) => {
      testState.storeState.downloads = [{ ...item, status: 'failed' }];
      return false;
    });
    await startReviewedDownload();
    expect(testState.invoke).toHaveBeenCalledWith('copy_torrent_metadata', expect.objectContaining({
      expectedInfoHash: '0123456789abcdef',
      targetId: testState.storeState.downloads[0].id,
    }));
    expect(testState.invoke).not.toHaveBeenCalledWith('remove_torrent_metadata', expect.anything());
  });

  it('reviews a remote .torrent URL and dispatches its accepted Torrent metadata', async () => {
    const url = 'https://example.com/sample.torrent';
    await enterLink(url);

    expect(previewRows()).toHaveLength(1);
    expect(textOf(previewRows()[0].props.details)).toContain('addDownloads.ready');
    expect(testState.invoke).toHaveBeenCalledWith('inspect_torrent', expect.objectContaining({ source: url, torrent: true }));
    await startReviewedDownload();

    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    const [download, action] = testState.addDownload.mock.calls[0];
    expect(download.url).toBe('torrent:0123456789abcdef');
    expect(download.isTorrent).toBe(true);
    expect(download.torrentPath).toBe('/cache/accepted.torrent');
    expect(download.isMedia).toBe(false);
    expect(action).toEqual({ type: 'start-now' });
  });

  it('keeps a media link blocked after metadata failure until default-format fallback, then dispatches it as media', async () => {
    const url = 'https://www.youtube.com/watch?v=video123';
    testState.fetchMediaMetadata.mockRejectedValue(new Error('No media formats available'));
    await enterLink(url);

    expect(previewRows()).toHaveLength(1);
    expect(startButton().props.disabled).toBe(true);
    previewRows()[0].props.onSelectDetails();
    renderUntilStable();
    const fallbackButton = chooseButton('addDownloads.useDefaultMediaFormat');
    expect(fallbackButton).toBeDefined();
    fallbackButton.props.onClick();
    renderUntilStable();
    expect(startButton().props.disabled).toBe(false);

    await startReviewedDownload();

    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    const [download, action] = testState.addDownload.mock.calls[0];
    expect(download.url).toBe(url);
    expect(download.isMedia).toBe(true);
    expect(download.isTorrent).toBe(false);
    expect(download.mediaFormatSelector).toBeUndefined();
    expect(action).toEqual({ type: 'start-now' });
  });

  it('requires a playlist to expand into reviewed entries before it can be started', async () => {
    const url = 'https://www.youtube.com/playlist?list=example';
    testState.fetchMediaPlaylistMetadata.mockRejectedValue(new Error('Playlist temporarily unavailable'));
    await enterLink(url);
    await waitForPostcondition(() => draftRows().some(row =>
      row.sourceUrl === url && row.status === 'metadata-error'
    ));
    previewRows()[0].props.onSelectDetails();
    renderUntilStable();

    expect(chooseButton('addDownloads.useDefaultMediaFormat')).toBeUndefined();
    expect(startButton().props.disabled).toBe(true);
    expect(testState.addDownload).not.toHaveBeenCalled();

    const entryUrl = 'https://www.youtube.com/watch?v=entry123';
    testState.fetchMediaPlaylistMetadata.mockResolvedValue({
      title: 'Example playlist',
      playlist_id: 'example',
      entry_count: 1,
      skipped_entries: 0,
      truncated: false,
      entries: [{ id: 'entry123', url: entryUrl, title: 'Example video', playlist_index: 1 }]
    });
    chooseButton('addDownloads.refreshMetadata').props.onClick();
    await waitForPostcondition(() => draftRows().some(row =>
      row.sourceUrl === entryUrl && row.status === 'ready'
    ));
    await startReviewedDownload();
    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    expect(testState.addDownload.mock.calls[0][0]).toMatchObject({ url: entryUrl, isMedia: true });
  });

  it('keeps Treat as File through a later media discovery URL replacement', async () => {
    const pageUrl = 'https://video.example/watch?id=1';
    const manifestUrl = 'https://cdn.example/master.m3u8';
    const initialContext = {
      version: 1,
      handoffId: 'media-handoff-1',
      referer: pageUrl,
      filename: '',
      headers: '',
      cookies: '',
      media: true,
      mediaMode: 'media'
    };
    Object.assign(testState.storeState, {
      pendingAddUrls: pageUrl,
      pendingAddMediaUrls: [pageUrl],
      pendingAddRequestContexts: { [pageUrl]: initialContext },
      pendingAddRequestVersion: 1
    });
    renderUntilStable();
    await waitForPostcondition(() => {
      const preview = previewRows()[0];
      return Boolean(preview && !textOf(preview.props.details).includes('addDownloads.fetching'));
    });

    previewRows()[0].props.onSelectDetails();
    renderUntilStable();
    const treatAsFile = chooseButton('addDownloads.treatAsFile');
    expect(treatAsFile).toBeDefined();
    treatAsFile.props.onClick();
    renderUntilStable();
    await waitForPostcondition(() => {
      const preview = previewRows()[0];
      return Boolean(preview && !textOf(preview.props.details).includes('addDownloads.fetching'));
    });
    const mediaMetadataCallCountBeforeDiscovery = testState.fetchMediaMetadata.mock.calls.length;

    Object.assign(testState.storeState, {
      pendingAddUrls: manifestUrl,
      pendingAddMediaUrls: [manifestUrl],
      pendingAddRequestContexts: {
        [manifestUrl]: {
          ...initialContext,
          version: 2,
          replacesUrl: pageUrl,
          referer: pageUrl
        }
      },
      pendingAddRequestVersion: 2
    });
    renderUntilStable();
    await waitForPostcondition(() => {
      const row = draftRows().find((candidate: any) => candidate.sourceUrl === manifestUrl);
      return Boolean(row && row.status !== 'loading' && row.mediaMode === 'file' && row.isMedia === false);
    });
    renderUntilStable();
    expect(previewRows()[0].props.file).toBe('sample.bin');

    expect(testState.fetchMediaMetadata).toHaveBeenCalledTimes(mediaMetadataCallCountBeforeDiscovery);
    await startReviewedDownload();

    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    const [download, action] = testState.addDownload.mock.calls[0];
    expect(download.url).toBe(manifestUrl);
    expect(download.isMedia).toBe(false);
    expect(download.isTorrent).toBe(false);
    expect(action).toEqual({ type: 'start-now' });
  });

  it('shows mirrors for a single normal download and hides them in batch mode', async () => {
    const primaryUrl = 'https://cdn1.example.test/archive.zip';
    const mirrorUrl = 'https://cdn2.example.test/archive.zip';
    await enterLink(primaryUrl);
    expect(previewRows()).toHaveLength(1);

    const advancedToggle = chooseButton('addDownloads.advancedTransfer');
    expect(advancedToggle).toBeDefined();
    advancedToggle.props.onClick();
    renderUntilStable();

    const mirrorsTextarea = elements(tree).find(element =>
      element.type === 'textarea' && element.props?.['aria-label'] === 'addDownloads.mirrors'
    );
    expect(mirrorsTextarea).toBeDefined();
    mirrorsTextarea.props.onChange({ target: { value: 'not-a-valid-mirror-url' } });
    renderUntilStable();
    expect(startButton().props.disabled).toBe(true);

    mirrorsTextarea.props.onChange({ target: { value: 'sftp:/missing-host.zip' } });
    renderUntilStable();
    expect(startButton().props.disabled).toBe(true);

    mirrorsTextarea.props.onChange({ target: { value: `  ${mirrorUrl}  ` } });
    renderUntilStable();
    expect(startButton().props.disabled).toBe(false);

    const mirrorEditor = () => elements(tree).find(element =>
      element.type === 'textarea' && element.props?.['aria-label'] === 'addDownloads.mirrors'
    );
    await enterLink('https://cdn1.example.test/second.zip');
    expect(mirrorEditor()?.props.value).toBe('');
    await enterLink(primaryUrl);
    expect(mirrorEditor()?.props.value.trim()).toBe(mirrorUrl);

    await startReviewedDownload();
    expect(testState.addDownload).toHaveBeenCalledTimes(1);
    expect(testState.addDownload.mock.calls[0][0].mirrors).toBe(mirrorUrl);

    // Switch to batch mode with two URLs: single-file mirrors editor should be hidden.
    testState.addDownload.mockClear();
    await enterLink(`${primaryUrl}\nhttps://cdn1.example.test/second.zip`);
    expect(previewRows()).toHaveLength(2);

    const batchMirrorsTextarea = elements(tree).find(element =>
      element.type === 'textarea' && element.props?.['aria-label'] === 'addDownloads.mirrors'
    );
    expect(batchMirrorsTextarea).toBeUndefined();
  });

  it('gives the discard confirmation alertdialog an accessible title via aria-labelledby', async () => {
    await enterLink('https://cdn1.example.test/archive.zip');
    expect(previewRows()).toHaveLength(1);

    const cancelButton = chooseButton('addDownloads.cancel');
    expect(cancelButton).toBeDefined();
    cancelButton.props.onClick();
    renderUntilStable();

    const confirmElement = elements(tree).find(element =>
      typeof element.type === 'function' && element.type.name === 'AddModalConfirmDialog'
    );
    expect(confirmElement).toBeDefined();
    expect(confirmElement.props.title).toBe('properties.discardChanges');

    // Render the dialog component directly in an isolated hook pass to verify its ARIA attributes.
    testState.resetHooks();
    testState.beginRender();
    const dialogTree = (confirmElement.type as (props: unknown) => unknown)(confirmElement.props);
    testState.finishRender();

    const alertDialog = elements(dialogTree).find(element => element.props?.role === 'alertdialog');
    expect(alertDialog).toBeDefined();
    expect(alertDialog.props['aria-modal']).toBe('true');
    const labelledBy = alertDialog.props['aria-labelledby'];
    expect(typeof labelledBy).toBe('string');
    expect(labelledBy.length).toBeGreaterThan(0);

    const heading = elements(alertDialog).find(element => element.props?.id === labelledBy);
    expect(heading).toBeDefined();
    expect(textOf(heading)).toContain('properties.discardChanges');
  });

  it('shows macOS browser-cookie permission guidance and Privacy & Security button when cookie access is blocked', async () => {
    const platformMod = await import('../utils/platform');
    vi.mocked(platformMod.getPlatformInfo).mockResolvedValue({ os: 'macos' } as never);
    testState.resetHooks();
    renderUntilStable();

    testState.fetchMediaMetadata.mockRejectedValue(
      new Error('MEDIA_COOKIE_PERMISSION_DENIED: Firelink does not have macOS permission to read Firefox cookies.')
    );

    await enterLink('https://www.youtube.com/watch?v=NC7cdxtXChU');
    expect(previewRows()).toHaveLength(1);
    previewRows()[0].props.onSelectDetails();
    await waitForPostcondition(() => Boolean(chooseButton('addDownloads.openPrivacySettings')));

    const rowDetailsText = textOf(previewRows()[0].props.details);
    expect(rowDetailsText).toContain('addDownloads.cookieBrowserPermissionDeniedMacos');
    expect(rowDetailsText).not.toContain('addDownloads.youtubeBotBlocked');

    const modalText = textOf(tree);
    expect(modalText).toContain('addDownloads.cookieBrowserPermissionDeniedMacos');

    const privacyButton = chooseButton('addDownloads.openPrivacySettings');
    expect(privacyButton).toBeDefined();
    await privacyButton.props.onClick();
    expect(testState.invoke).toHaveBeenCalledWith('open_browser_cookie_access_settings');

    vi.mocked(platformMod.getPlatformInfo).mockResolvedValue({ os: 'linux' } as never);
  });
});
