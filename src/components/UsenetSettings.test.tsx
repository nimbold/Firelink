import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import enCatalog from '../i18n/catalogs/en';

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
    useHarness: false,
    invoke: vi.fn(),
    openDialog: vi.fn(),
    settingsState: {
      keychainAccessReady: true,
      setKeychainAccessReady: vi.fn(),
      setShowKeychainModal: vi.fn(),
    } as Record<string, any>,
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
      for (const slot of slots) {
        if (slot.kind === 'effect') slot.cleanup?.();
      }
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
      return takeSlot('ref', () => ({ ref: { current: initial } })).ref;
    },
    useCallback(callback: Function, deps?: unknown[]) {
      const slot = takeSlot('callback', () => ({ callback, deps }));
      if (!sameDeps(slot.deps, deps)) {
        slot.callback = callback;
        slot.deps = deps;
      }
      return slot.callback;
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const slot = takeSlot('effect', () => ({ deps: undefined, cleanup: undefined }));
      if (slot.deps === undefined || !sameDeps(slot.deps, deps)) {
        slot.nextEffect = effect;
        slot.nextDeps = deps;
        pendingEffects.push(slot);
      }
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => (testState.useHarness ? testState.useState(initial) : actual.useState(initial as never)),
    useRef: (initial: unknown) => (testState.useHarness ? testState.useRef(initial) : actual.useRef(initial as never)),
    useCallback: (cb: Function, deps?: unknown[]) =>
      (testState.useHarness ? testState.useCallback(cb, deps) : actual.useCallback(cb as never, deps as never)),
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) =>
      (testState.useHarness ? testState.useEffect(effect, deps) : actual.useEffect(effect, deps as never)),
  };
});

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: (...args: unknown[]) => testState.openDialog(...args),
}));

vi.mock('../ipc', () => ({
  invokeCommand: (...args: unknown[]) => testState.invoke(...args),
}));

vi.mock('../store/useDownloadStore', () => ({
  getProxyArgs: vi.fn(async () => null),
  useDownloadStore: {
    getState: () => ({
      downloads: [],
      pauseDownload: vi.fn(async () => undefined),
    }),
  },
}));

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: {
    getState: () => testState.settingsState,
  },
}));

vi.mock('../store/downloadWorkBarrier', () => ({
  beginDownloadWork: () => () => undefined,
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (
        selector: (catalog: typeof enCatalog) => string,
        vars?: Record<string, string | number>,
      ) => {
        let text = selector(enCatalog);
        if (vars) {
          for (const [key, value] of Object.entries(vars)) {
            text = text.replace(`{{${key}}}`, String(value));
          }
        }
        return text;
      },
    }),
  };
});

import { UsenetSettings } from './UsenetSettings';

const READY_ENGINE = {
  version: '26.3',
  state: 'missing' as const,
  archiveBytes: 5_000_000,
  installedBytes: 15_000_000,
  portable: false,
  update: null,
};

const EMPTY_SETTINGS = {
  enabled: false,
  host: '',
  port: 563,
  username: '',
  connections: 8,
  hasCredentials: false,
  hasPendingCredentialCleanup: false,
  remoteServer: '',
  remoteUsername: '',
  remoteHasCredentials: false,
  remoteHasPendingCredentialCleanup: false,
};

function collectElements(node: ReactNode, result: ReactElement<any>[] = []): ReactElement<any>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, result);
  } else if (isValidElement(node)) {
    const element = node as ReactElement<any>;
    result.push(element);
    if (element.props?.children !== undefined) {
      collectElements(element.props.children, result);
    }
  }
  return result;
}

function elementText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(elementText).join('');
  if (isValidElement(node)) return elementText((node as ReactElement<any>).props?.children);
  return '';
}

function renderTree() {
  let tree: ReactNode = null;
  for (let pass = 0; pass < 8; pass++) {
    testState.beginRender();
    tree = UsenetSettings({});
    if (!testState.finishRender()) break;
  }
  return tree;
}

async function flushAndRender(rounds = 6) {
  let tree: ReactNode = null;
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    tree = renderTree();
  }
  return tree;
}

function findButton(tree: ReactNode, label: string) {
  return collectElements(tree).find(
    (el) => el.type === 'button' && elementText(el).includes(label),
  );
}

function findInputForLabel(tree: ReactNode, labelText: string) {
  const label = collectElements(tree).find(
    (el) => el.type === 'label' && elementText(el).includes(labelText),
  );
  if (!label) return undefined;
  return collectElements(label).find((el) => el.type === 'input');
}

describe('UsenetSettings', () => {
  beforeEach(() => {
    testState.useHarness = false;
    testState.resetHooks();
    testState.invoke.mockReset();
    testState.openDialog.mockReset();
    testState.settingsState = {
      keychainAccessReady: true,
      setKeychainAccessReady: vi.fn(),
      setShowKeychainModal: vi.fn(),
    };
  });

  it('renders the Engine-consistent card shell, heading, and initial checking state', () => {
    testState.invoke.mockResolvedValue(undefined);
    const markup = renderToStaticMarkup(<UsenetSettings />);

    expect(markup).toContain('Usenet downloads');
    expect(markup).toContain('Install NZBGet on demand or send NZBs to your own server.');
    expect(markup).toContain('NZBGet:');
    expect(markup).toContain('Checking...');
    expect(markup).toContain('border-border-modal rounded-lg p-4');
  });

  it('hydrates a saved existing server on restart, opens directly to Existing server, and reuses saved credentials', async () => {
    testState.useHarness = true;
    const savedSettings = {
      ...EMPTY_SETTINGS,
      remoteServer: 'https://nzb.home.example:6791',
      remoteUsername: 'nzbuser',
      remoteHasCredentials: true,
    };
    testState.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_usenet_settings') return savedSettings;
      if (command === 'manage_nzbget') return READY_ENGINE;
      if (command === 'external_nzbget') return '26.3';
      return undefined;
    });

    let tree = await flushAndRender();
    expect(elementText(tree)).toContain('https://nzb.home.example:6791');
    const editButton = findButton(tree, 'Edit Usenet');
    expect(editButton).toBeDefined();

    editButton!.props.onClick();
    tree = await flushAndRender();

    const existingTab = findButton(tree, 'Existing server');
    expect(existingTab?.props['aria-pressed']).toBe(true);
    expect(findInputForLabel(tree, 'NZBGet server URL')?.props.value).toBe('https://nzb.home.example:6791');
    expect(findInputForLabel(tree, 'Username')?.props.value).toBe('nzbuser');
    expect(findInputForLabel(tree, 'Password')?.props.value).toBe('');
    expect(findInputForLabel(tree, 'Password')?.props.placeholder).toBe('••••••••');
    expect(findButton(tree, 'Forget saved password')).toBeDefined();
    expect(findButton(tree, 'Clear server settings')).toBeDefined();

    findButton(tree, 'Test connection')!.props.onClick();
    tree = await flushAndRender();

    expect(testState.invoke).toHaveBeenCalledWith('external_nzbget', {
      server: 'https://nzb.home.example:6791',
      username: 'nzbuser',
      path: undefined,
    });
    expect(testState.invoke).not.toHaveBeenCalledWith('save_remote_usenet_settings', expect.anything());
    expect(elementText(tree)).toContain('Connected to NZBGet 26.3.');
  });

  it('persists existing server URL, username, and password after a successful NZB handoff', async () => {
    testState.useHarness = true;
    let currentSettings = { ...EMPTY_SETTINGS };
    testState.openDialog.mockResolvedValueOnce('/downloads/test.nzb');
    testState.invoke.mockImplementation(async (command: string, args: any) => {
      if (command === 'get_usenet_settings') return currentSettings;
      if (command === 'manage_nzbget') return READY_ENGINE;
      if (command === 'external_nzbget') return '42';
      if (command === 'save_remote_usenet_settings') {
        currentSettings = {
          ...currentSettings,
          remoteServer: args.server,
          remoteUsername: args.username,
          remoteHasCredentials: Boolean(args.password),
        };
        return undefined;
      }
      return undefined;
    });

    let tree = await flushAndRender();
    findButton(tree, 'Set up Usenet')!.props.onClick();
    tree = await flushAndRender();
    findButton(tree, 'Existing server')!.props.onClick();
    tree = await flushAndRender();

    findInputForLabel(tree, 'NZBGet server URL')!.props.onChange({
      target: { value: ' https://nzb.lan:6791 ' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Username')!.props.onChange({
      target: { value: ' alice ' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Password')!.props.onChange({
      target: { value: 's3cr3t' },
    });
    tree = renderTree();

    findButton(tree, 'Choose and send NZB')!.props.onClick();
    tree = await flushAndRender(10);

    expect(testState.invoke).toHaveBeenCalledWith('external_nzbget', {
      server: 'https://nzb.lan:6791',
      username: 'alice',
      password: 's3cr3t',
      path: '/downloads/test.nzb',
    });
    expect(testState.invoke).toHaveBeenCalledWith('save_remote_usenet_settings', {
      server: 'https://nzb.lan:6791',
      username: 'alice',
      password: 's3cr3t',
    });
    expect(findInputForLabel(tree, 'Password')?.props.value).toBe('');
    expect(findInputForLabel(tree, 'Password')?.props.placeholder).toBe('••••••••');
    expect(elementText(tree)).toContain('Server accepted job #42.');
  });

  it('saves explicitly via form submit, preserves acceptance notice if keychain save fails, and supports forget/clear', async () => {
    testState.useHarness = true;
    const originalWindow = globalThis.window;
    const confirmMock = vi.fn(() => true);
    (globalThis as any).window = { confirm: confirmMock };

    try {
      let currentSettings = { ...EMPTY_SETTINGS };
      let failRemoteSave = false;
      testState.invoke.mockImplementation(async (command: string, args: any) => {
        if (command === 'get_usenet_settings') return currentSettings;
        if (command === 'manage_nzbget') {
          if (args.action === 'forgetRemotePassword') {
            currentSettings = { ...currentSettings, remoteHasCredentials: false };
          } else if (args.action === 'resetRemoteServer') {
            currentSettings = { ...currentSettings, remoteServer: '', remoteUsername: '', remoteHasCredentials: false };
          }
          return READY_ENGINE;
        }
        if (command === 'external_nzbget') return '77';
        if (command === 'save_remote_usenet_settings') {
          if (failRemoteSave) {
            throw new Error('Credential-store access requires explicit user consent');
          }
          currentSettings = {
            ...currentSettings,
            remoteServer: args.server,
            remoteUsername: args.username,
            remoteHasCredentials: Boolean(args.password) || currentSettings.remoteHasCredentials,
          };
          return undefined;
        }
        return undefined;
      });

      let tree = await flushAndRender();
      findButton(tree, 'Set up Usenet')!.props.onClick();
      tree = await flushAndRender();
      findButton(tree, 'Existing server')!.props.onClick();
      tree = await flushAndRender();

      findInputForLabel(tree, 'NZBGet server URL')!.props.onChange({
        target: { value: 'https://saved.example:6791' },
      });
      tree = renderTree();
      findInputForLabel(tree, 'Username')!.props.onChange({
        target: { value: 'bob' },
      });
      tree = renderTree();
      findInputForLabel(tree, 'Password')!.props.onChange({
        target: { value: 'pw123' },
      });
      tree = renderTree();

      // Explicit Save server via form submit.
      const form = collectElements(tree).find((el) => el.type === 'form');
      expect(form).toBeDefined();
      form!.props.onSubmit({ preventDefault: vi.fn() });
      tree = await flushAndRender(10);

      expect(testState.invoke).toHaveBeenCalledWith('save_remote_usenet_settings', {
        server: 'https://saved.example:6791',
        username: 'bob',
        password: 'pw123',
      });
      expect(elementText(tree)).toContain('Server settings saved.');

      // Forget saved password keeps URL and username.
      findButton(tree, 'Forget saved password')!.props.onClick();
      tree = await flushAndRender(10);
      expect(testState.invoke).toHaveBeenCalledWith('manage_nzbget', expect.objectContaining({
        action: 'forgetRemotePassword',
      }));
      expect(findInputForLabel(tree, 'NZBGet server URL')?.props.value).toBe('https://saved.example:6791');
      expect(findInputForLabel(tree, 'Username')?.props.value).toBe('bob');
      expect(findButton(tree, 'Forget saved password')).toBeUndefined();

      // Clear server settings resets URL and username back to defaults.
      findButton(tree, 'Clear server settings')!.props.onClick();
      tree = await flushAndRender(10);
      expect(testState.invoke).toHaveBeenCalledWith('manage_nzbget', expect.objectContaining({
        action: 'resetRemoteServer',
      }));
      expect(findInputForLabel(tree, 'NZBGet server URL')?.props.value).toBe('http://127.0.0.1:6789');
      expect(findInputForLabel(tree, 'Username')?.props.value).toBe('');

      // If NZB handoff succeeds while keychain is locked, acceptance notice stays visible and keychain modal opens.
      failRemoteSave = true;
      testState.settingsState.keychainAccessReady = false;
      testState.openDialog.mockResolvedValueOnce('/downloads/accepted.nzb');
      findInputForLabel(tree, 'Password')!.props.onChange({ target: { value: 'temp-pass' } });
      tree = renderTree();
      findButton(tree, 'Choose and send NZB')!.props.onClick();
      tree = await flushAndRender(10);

      expect(elementText(tree)).toContain('Server accepted job #77.');
      expect(elementText(tree)).toContain('Credential-store access requires explicit user consent');
      expect(testState.settingsState.setShowKeychainModal).toHaveBeenCalledWith(true);
    } finally {
      (globalThis as any).window = originalWindow;
    }
  });

  it('still persists verified existing server config if the settings panel unmounts while handoff is in flight', async () => {
    testState.useHarness = true;
    let resolveHandoff!: (value: string) => void;
    const handoffPromise = new Promise<string>((resolve) => {
      resolveHandoff = resolve;
    });
    testState.openDialog.mockResolvedValueOnce('/downloads/in-flight.nzb');
    testState.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_usenet_settings') return EMPTY_SETTINGS;
      if (command === 'manage_nzbget') return READY_ENGINE;
      if (command === 'external_nzbget') return handoffPromise;
      if (command === 'save_remote_usenet_settings') return undefined;
      return undefined;
    });

    let tree = await flushAndRender();
    findButton(tree, 'Set up Usenet')!.props.onClick();
    tree = await flushAndRender();
    findButton(tree, 'Existing server')!.props.onClick();
    tree = await flushAndRender();

    findInputForLabel(tree, 'NZBGet server URL')!.props.onChange({
      target: { value: 'https://unmount.example:6791' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Username')!.props.onChange({
      target: { value: 'carol' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Password')!.props.onChange({
      target: { value: 'pw-unmount' },
    });
    tree = renderTree();

    findButton(tree, 'Choose and send NZB')!.props.onClick();
    await flushAndRender(4);

    // Simulate user closing Settings while external_nzbget is still uploading.
    testState.resetHooks();
    resolveHandoff('99');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(testState.invoke).toHaveBeenCalledWith('save_remote_usenet_settings', {
      server: 'https://unmount.example:6791',
      username: 'carol',
      password: 'pw-unmount',
    });
  });

  it('never persists after failed handoff and syncs partial crash-recovery state on save error without losing draft inputs', async () => {
    testState.useHarness = true;
    let diskSettings = { ...EMPTY_SETTINGS };
    testState.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_usenet_settings') return diskSettings;
      if (command === 'manage_nzbget') return READY_ENGINE;
      if (command === 'external_nzbget') throw new Error('NZBGet authentication failed.');
      if (command === 'save_remote_usenet_settings') {
        // Simulate partial write of pendingDeletion before keychain write failure.
        diskSettings = {
          ...diskSettings,
          remoteHasCredentials: false,
          remoteHasPendingCredentialCleanup: true,
        };
        throw new Error('Keychain unavailable');
      }
      return undefined;
    });

    let tree = await flushAndRender();
    findButton(tree, 'Set up Usenet')!.props.onClick();
    tree = await flushAndRender();
    findButton(tree, 'Existing server')!.props.onClick();
    tree = await flushAndRender();

    findInputForLabel(tree, 'NZBGet server URL')!.props.onChange({
      target: { value: 'https://partial.example:6791' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Username')!.props.onChange({
      target: { value: 'dave' },
    });
    tree = renderTree();
    findInputForLabel(tree, 'Password')!.props.onChange({
      target: { value: 'wrong-pass' },
    });
    tree = renderTree();

    // Failed Test connection must NOT overwrite saved settings.
    findButton(tree, 'Test connection')!.props.onClick();
    tree = await flushAndRender(8);
    expect(testState.invoke).not.toHaveBeenCalledWith('save_remote_usenet_settings', expect.anything());
    expect(elementText(tree)).toContain('NZBGet authentication failed.');

    // Partial save error still syncs saved state so Forget saved password appears while preserving draft inputs.
    const form = collectElements(tree).find((el) => el.type === 'form');
    form!.props.onSubmit({ preventDefault: vi.fn() });
    tree = await flushAndRender(10);

    expect(elementText(tree)).toContain('Keychain unavailable');
    expect(findInputForLabel(tree, 'NZBGet server URL')?.props.value).toBe('https://partial.example:6791');
    expect(findInputForLabel(tree, 'Username')?.props.value).toBe('dave');
    expect(findInputForLabel(tree, 'Password')?.props.value).toBe('wrong-pass');
    expect(findInputForLabel(tree, 'Password')?.props.placeholder).toBeUndefined();
    expect(findButton(tree, 'Forget saved password')).toBeDefined();
  });

  it('preserves draft password on failed rotation, syncs forced keychain unlock, and clears remote errors when switching back to Managed', async () => {
    testState.useHarness = true;
    const savedSettings = {
      ...EMPTY_SETTINGS,
      remoteServer: 'https://nzb.home.example:6791',
      remoteUsername: 'nzbuser',
      remoteHasCredentials: true,
    };
    testState.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_usenet_settings') return savedSettings;
      if (command === 'manage_nzbget') return READY_ENGINE;
      if (command === 'save_remote_usenet_settings') {
        throw new Error('Credential-store access requires explicit user consent');
      }
      return undefined;
    });

    let tree = await flushAndRender();
    findButton(tree, 'Edit Usenet')!.props.onClick();
    tree = await flushAndRender();

    // User types a new password to rotate an already-saved remote credential.
    findInputForLabel(tree, 'Password')!.props.onChange({
      target: { value: 'rotated-pass' },
    });
    tree = renderTree();

    const form = collectElements(tree).find((el) => el.type === 'form');
    form!.props.onSubmit({ preventDefault: vi.fn() });
    tree = await flushAndRender(10);

    // Failed rotation must preserve the typed new password and resync keychain modal
    // even when frontend previously thought keychainAccessReady was true.
    expect(findInputForLabel(tree, 'Password')?.props.value).toBe('rotated-pass');
    expect(testState.settingsState.setKeychainAccessReady).toHaveBeenCalledWith(false);
    expect(testState.settingsState.setShowKeychainModal).toHaveBeenCalledWith(true);
    expect(elementText(tree)).toContain('Credential-store access requires explicit user consent');

    // Switching back to Managed clears stale remote error banners.
    findButton(tree, 'Managed by Firelink')!.props.onClick();
    tree = await flushAndRender(6);
    expect(elementText(tree)).not.toContain('Credential-store access requires explicit user consent');
  });
});
