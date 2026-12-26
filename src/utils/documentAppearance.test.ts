import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyDocumentAppearance, createFontLoader, loadBundledFont } from './documentAppearance';

afterEach(() => {
  vi.unstubAllGlobals();
});

const fakeDocument = () => {
  const classes = new Set<string>(['theme-light', 'dark']);
  const root = {
    classList: {
      add: (...values: string[]) => values.forEach(value => classes.add(value)),
      remove: (...values: string[]) => values.forEach(value => classes.delete(value)),
    },
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    lang: '',
    dir: '',
  };
  return {
    classes,
    root,
    document: { documentElement: root } as unknown as Document,
  };
};

describe('document appearance synchronization', () => {
  it('applies a complete dark RTL projection without retaining stale theme classes', () => {
    const target = fakeDocument();
    applyDocumentAppearance(target.document, {
      theme: 'nord',
      fontFamily: 'vazirmatn',
      appFontSize: 'large',
      listRowDensity: 'compact',
      locale: 'fa',
    }, false);

    expect([...target.classes].sort()).toEqual(['dark', 'theme-nord']);
    expect(target.root.dataset).toEqual({
      resolvedTheme: 'dark',
      fontFamily: 'vazirmatn',
      fontSize: 'large',
      listDensity: 'compact',
    });
    expect(target.root.style.colorScheme).toBe('dark');
    expect(target.root.lang).toBe('fa');
    expect(target.root.dir).toBe('rtl');
  });

  it('resolves system appearance while preserving an LTR locale', () => {
    const target = fakeDocument();
    applyDocumentAppearance(target.document, {
      theme: 'system',
      fontFamily: 'system',
      appFontSize: 'standard',
      listRowDensity: 'standard',
      locale: 'en',
    }, false);

    expect([...target.classes]).toEqual(['theme-light']);
    expect(target.root.dataset.resolvedTheme).toBe('light');
    expect(target.root.style.colorScheme).toBe('light');
    expect(target.root.lang).toBe('en');
    expect(target.root.dir).toBe('ltr');
  });

  it('resolves every bundled Fontsource v6 font stylesheet when document is present', async () => {
    const target = fakeDocument();
    vi.stubGlobal('document', target.document);

    for (const fontFamily of ['inter', 'outfit', 'roboto', 'vazirmatn', 'noto-sans-hebrew'] as const) {
      applyDocumentAppearance(target.document, {
        theme: 'dark',
        fontFamily,
        appFontSize: 'standard',
        listRowDensity: 'standard',
        locale: 'en',
      }, true);
      expect(target.root.dataset.fontFamily).toBe(fontFamily);
      expect(await loadBundledFont(fontFamily)).toBe(true);
    }
  });

  it('deduplicates in-flight font loads and retries cleanly after async rejections or sync throws', async () => {
    const target = fakeDocument();
    vi.stubGlobal('document', target.document);

    let releaseLoad!: () => void;
    let attempts = 0;
    const loader = createFontLoader({
      inter: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('sync loader failure');
        if (attempts === 2) return Promise.reject(new Error('async loader failure'));
        return new Promise<void>(resolve => {
          releaseLoad = resolve;
        });
      },
    });

    expect(await loader('inter')).toBe(false);
    expect(await loader('inter')).toBe(false);

    const first = loader('inter');
    const concurrent = loader('inter');
    expect(concurrent).toBe(first);
    expect(attempts).toBe(3);

    releaseLoad();
    expect(await first).toBe(true);
    expect(await loader('inter')).toBe(true);
    expect(attempts).toBe(3);
  });
});
