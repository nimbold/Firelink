import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import donateBadgeSvg from '../../.github/badges/donate.svg?raw';
import readme from '../../README.md?raw';
import enCatalog from '../i18n/catalogs/en';
import faCatalog from '../i18n/catalogs/fa';

let activeCatalog: typeof enCatalog | typeof faCatalog = enCatalog;

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: vi.fn(async () => undefined),
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (
        selector: (catalog: typeof enCatalog | typeof faCatalog) => string,
        vars?: Record<string, string>,
      ) => {
        let text = selector(activeCatalog);
        if (vars) {
          for (const [key, value] of Object.entries(vars)) {
            text = text.replace(`{{${key}}}`, value);
          }
        }
        return text;
      },
    }),
  };
});

import { copyDonateAddress, DONATE_ADDRESSES, DonateModal } from './DonateModal';
import { AboutSettingsTab } from './settings/AboutSettingsTab';

describe('DonateModal and README donate section', () => {
  it('preserves the exact checksummed and canonical receive addresses', () => {
    expect(DONATE_ADDRESSES).toEqual([
      { id: 'ethereum', address: '0x35C2985cC1Be1122E20817e87FCa49D8196f89B8' },
      { id: 'bitcoin', address: 'bc1qy7u658csk6ycza5ej5w0m4f3aqg677rtkvv2mx' },
      { id: 'tron', address: 'THAHkJXTsZPF9oTrq96khFJPsv6zLhPEb8' },
      { id: 'base', address: '0x35C2985cC1Be1122E20817e87FCa49D8196f89B8' },
    ]);
  });

  it('places the Donate badge in the README top row and ships the badge asset', () => {
    expect(readme).toContain('[![Donate](.github/badges/donate.svg)](#donate)');
    expect(donateBadgeSvg).toContain('<title>Donate</title>');
    expect(donateBadgeSvg).toContain('aria-label="Donate"');
  });

  it('places the README Donate section between Contributing and Credits with synced addresses', () => {
    const contributingIndex = readme.indexOf('## Contributing and support');
    const donateIndex = readme.indexOf('## Donate');
    const creditsIndex = readme.indexOf('## Credits');
    const licenseIndex = readme.indexOf('## License');

    expect(contributingIndex).toBeGreaterThan(-1);
    expect(donateIndex).toBeGreaterThan(contributingIndex);
    expect(creditsIndex).toBeGreaterThan(donateIndex);
    expect(licenseIndex).toBeGreaterThan(creditsIndex);

    const licenseTail = readme.slice(licenseIndex);
    expect(licenseTail).not.toContain('<details>');

    const donateSection = readme.slice(donateIndex, creditsIndex);
    const disclosure = donateSection.match(/<details>\s*\n<summary>[\s\S]*?<\/summary>([\s\S]*?)<\/details>/);
    expect(disclosure).not.toBeNull();

    const addresses = [...(disclosure?.[1] ?? '').matchAll(/`([a-zA-Z0-9]+)`/g)];
    expect(addresses.map(([, address]) => address)).toEqual(DONATE_ADDRESSES.map(({ address }) => address));
    expect(disclosure?.[1]).toContain(enCatalog.settings.about.donateUsdtNote);
  });

  it('orders rapid clipboard requests and continues after a native write fails', async () => {
    const [ethereum, bitcoin, tron] = DONATE_ADDRESSES;
    const mockWrite = vi.mocked(writeText);
    const clipboardError = new Error('clipboard unavailable');
    let reportFirstWriteStarted!: () => void;
    const firstWriteStarted = new Promise<void>(resolve => { reportFirstWriteStarted = resolve; });
    let finishFirstWrite!: () => void;
    const pendingFirstWrite = new Promise<void>(resolve => { finishFirstWrite = resolve; });
    mockWrite
      .mockImplementationOnce(() => {
        reportFirstWriteStarted();
        return pendingFirstWrite;
      })
      .mockRejectedValueOnce(clipboardError);

    const first = copyDonateAddress(ethereum.address);
    const failed = expect(copyDonateAddress(bitcoin.address)).rejects.toBe(clipboardError);
    const last = copyDonateAddress(tron.address);
    await firstWriteStarted;
    expect(mockWrite.mock.calls).toEqual([[ethereum.address]]);

    finishFirstWrite();
    await Promise.all([first, failed, last]);
    expect(mockWrite.mock.calls).toEqual([[ethereum.address], [bitcoin.address], [tron.address]]);
  });

  it('renders nothing when closed so addresses are not exposed before clicking Donate', () => {
    activeCatalog = enCatalog;
    const markup = renderToStaticMarkup(
      <DonateModal isOpen={false} onClose={() => undefined} showToast={() => undefined} />
    );

    expect(markup).toBe('');
  });

  it('renders the dialog, description, all 4 addresses, and USDT note when open', () => {
    activeCatalog = enCatalog;
    const markup = renderToStaticMarkup(
      <DonateModal isOpen={true} onClose={() => undefined} showToast={() => undefined} />
    );

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain(enCatalog.settings.about.donate);
    expect(markup).toContain(enCatalog.settings.about.donateDescription);
    expect(markup).toContain(enCatalog.settings.about.donateUsdtNote);
    for (const { address } of DONATE_ADDRESSES) {
      expect(markup).toContain(address);
    }
  });

  it('includes the USDT network note scoped strictly to Ethereum (ERC-20) and TRON (TRC-20)', () => {
    const note = enCatalog.settings.about.donateUsdtNote;
    expect(note).toContain('Tether (USDT)');
    expect(note).toContain('Ethereum (ERC-20)');
    expect(note).toContain('TRON (TRC-20)');
    expect(note).not.toContain('Bitcoin');
    expect(note).not.toContain('Base');
  });

  it('renders RTL copy cleanly when using a Persian catalog', () => {
    activeCatalog = faCatalog;
    const markup = renderToStaticMarkup(
      <DonateModal isOpen={true} onClose={() => undefined} showToast={() => undefined} />
    );

    expect(markup).toContain(faCatalog.settings.about.donate);
    expect(markup).toContain(faCatalog.settings.about.donateDescription);
    expect(markup).toContain(faCatalog.settings.about.donateUsdtNote);
  });

  it('renders the Donate button in AboutSettingsTab hero without exposing addresses', () => {
    activeCatalog = enCatalog;
    const markup = renderToStaticMarkup(
      <AboutSettingsTab
        appVersion="1.5.2"
        manualUpdateStatus={{ type: 'idle' }}
        isCheckingForUpdates={false}
        onCheckForUpdates={() => undefined}
        openExternalUrl={async () => undefined}
        onOpenDonate={() => undefined}
      />
    );

    expect(markup).toContain(enCatalog.settings.about.donate);
    expect(markup).toContain('app-button-donate');
    for (const { address } of DONATE_ADDRESSES) {
      expect(markup).not.toContain(address);
    }
  });
});
