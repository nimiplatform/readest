// @vitest-environment happy-dom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NimiShellElement } from '@nimiplatform/app-shell';

const mocks = vi.hoisted(() => ({
  shell: null as NimiShellElement | null,
  activeWebAccountId: null as string | null,
  clearWebPrivateLibraryFiles: vi.fn(async () => [] as string[]),
  clearAllAi: vi.fn(async () => undefined),
  clearMemoryCachesAi: vi.fn(),
  clearTranslationCache: vi.fn(async () => 0),
  releaseTranslationMemory: vi.fn(),
}));

vi.mock('@/services/nimi/web', () => ({
  initReadestWebShell: vi.fn(async () => ({
    shell: mocks.shell!,
    dispose: vi.fn(),
  })),
}));

vi.mock('@/services/webAppService', () => ({
  clearWebPrivateLibraryFiles: mocks.clearWebPrivateLibraryFiles,
  getActiveWebAccountId: () => mocks.activeWebAccountId,
  setActiveWebAccountId: (accountId: string | null) => {
    mocks.activeWebAccountId = accountId && accountId.trim() ? accountId : null;
  },
}));

vi.mock('@/services/ai/storage/aiStore', () => ({
  aiStore: {
    clearMemoryCaches: mocks.clearMemoryCachesAi,
    clearAll: mocks.clearAllAi,
  },
}));

vi.mock('@/services/translators/cache', () => ({
  clearCache: mocks.clearTranslationCache,
  releaseTranslationMemory: mocks.releaseTranslationMemory,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (text: string) => text,
}));

vi.mock('@/i18n/i18n', () => ({
  default: { language: 'en' },
}));

vi.mock('@/components/Dialog', () => ({
  default: ({ title, children }: { title?: string; children?: React.ReactNode }) => (
    <div role='dialog' aria-label={title}>
      {children}
    </div>
  ),
}));

import NimiReaderSession from '@/components/NimiReaderSession';
import PcLibraryDialog from '@/app/library/components/PcLibraryDialog';
import {
  getCompletedSearchSnapshot,
  setCompletedSearchSnapshot,
} from '@/app/library/utils/searchSnapshot';
import {
  addLibrarySearchHistory,
  loadLibrarySearchHistory,
} from '@/app/library/utils/searchHistory';
import { slotSignal } from '@/services/nimi/slots';
import { WEB_NIMI_ACCOUNT_STORAGE_KEY } from '@/services/nimi/private-state';
import { requireReadestNimiRuntime } from '@/services/nimi/session';
import { ReadestWebViewContext } from '@/services/nimi/web-view';
import { useAIChatStore } from '@/store/aiChatStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book } from '@/types/book';

const sampleBook: Book = {
  hash: 'private-book-1',
  title: 'Private PC Book',
  format: 'EPUB',
  author: 'Author A',
  createdAt: 1,
  updatedAt: 1,
};

function createMockShell(initial: {
  identity: Record<string, unknown>;
  webView: {
    viewKey: string;
    scope: { signal: AbortSignal; viewKey: string; client?: unknown } | null;
  } | null;
  pendingRevocation?: boolean;
}) {
  const openCenter = vi.fn();
  const requireRuntime = vi.fn(() => ({
    ok: false as const,
    reason: 'signed-out' as const,
    reasonCode: 'NIMI_CONNECTION_REQUIRED' as const,
    prompted: true,
  }));
  const setDeclaredSlots = vi.fn();
  const snapshot = {
    identity: initial.identity,
    webView: initial.webView,
    pendingRevocation: initial.pendingRevocation ?? false,
    runtime: { status: initial.webView?.scope ? 'connected' : 'disconnected' },
    busy: 'none',
    issue: null,
  };
  const shell = Object.assign(new EventTarget(), {
    bootstrap: { carrier: 'hosted-web', accessMode: 'guest-preview', aiSlots: [] },
    scope: initial.webView?.scope ?? null,
    snapshot,
    openCenter,
    requireRuntime,
    setDeclaredSlots,
  });
  return { shell: shell as unknown as NimiShellElement, snapshot, openCenter, requireRuntime };
}

function StatefulReaderProbe() {
  const [page, setPage] = useState(1);
  return (
    <div>
      <span data-testid='reading-page'>Page {page}</span>
      <button type='button' onClick={() => setPage((p) => p + 1)}>
        Next Page
      </button>
      <button
        type='button'
        onClick={() => void requireReadestNimiRuntime({ feature: 'From PC library' })}
      >
        Open PC Library
      </button>
    </div>
  );
}

describe('NimiReaderSession guest preview & account boundaries', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'web');
    localStorage.clear();
    mocks.activeWebAccountId = null;
    mocks.clearWebPrivateLibraryFiles.mockClear();
    mocks.clearAllAi.mockClear();
    mocks.clearMemoryCachesAi.mockClear();
    mocks.clearTranslationCache.mockClear();
    mocks.releaseTranslationMemory.mockClear();
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useBookDataStore.setState({ booksData: {} });
    useAIChatStore.setState(useAIChatStore.getInitialState(), true);
    setCompletedSearchSnapshot(null);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    mocks.shell = null;
  });

  it('renders guest reader without blocking login and preserves reading position when login is cancelled', async () => {
    const { shell, openCenter, requireRuntime } = createMockShell({
      identity: { status: 'signed-out' },
      webView: null,
    });
    mocks.shell = shell;

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(openCenter).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');

    // User triggers PC library while signed out -> prompts runtime -> cancels login.
    fireEvent.click(screen.getByText('Open PC Library'));
    await waitFor(() =>
      expect(requireRuntime).toHaveBeenCalledWith({ feature: 'From PC library' }),
    );
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('preserves reading state and library across transient-disconnect (retained: true)', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;

    useLibraryStore.getState().setLibrary([sampleBook]);
    useAIChatStore.setState({ currentBookHash: sampleBook.hash });

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.webView = { viewKey: 'view-A', scope: null };
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: {
            scope: null,
            viewKey: 'view-A',
            retained: true,
            reason: 'transient-disconnect',
          },
        }),
      );
    });

    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(useLibraryStore.getState().library).toHaveLength(1);
    expect(useAIChatStore.getState().currentBookHash).toBe(sampleBook.hash);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('clears private library, book data, search cache, and AI chat on signed-out (retained: false) while keeping settings', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;

    useLibraryStore.getState().setLibrary([sampleBook]);
    useBookDataStore.setState({
      booksData: {
        [sampleBook.hash]: {
          id: sampleBook.hash,
          book: sampleBook,
          file: null,
          config: null,
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });
    useAIChatStore.setState({ currentBookHash: sampleBook.hash, activeConversationId: 'conv-1' });
    setCompletedSearchSnapshot({ searchKey: 'secret-query' });
    addLibrarySearchHistory('secret passage', 'text');
    const previousSettings = useSettingsStore.getState().settings;
    useSettingsStore.getState().setSettings({
      ...previousSettings,
      globalViewSettings: { ...previousSettings.globalViewSettings, defaultFontSize: 22 },
    });

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.identity = { status: 'signed-out' };
      snapshot.webView = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId('reading-page').textContent).toBe('Page 1'));
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(useBookDataStore.getState().booksData).toEqual({});
    expect(useAIChatStore.getState().currentBookHash).toBeNull();
    expect(useAIChatStore.getState().activeConversationId).toBeNull();
    expect(getCompletedSearchSnapshot()).toBeNull();
    expect(loadLibrarySearchHistory('text')).toEqual([]);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1);
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().settings.globalViewSettings.defaultFontSize).toBe(22);
  });

  it('suspends private access on temporary unavailable without deleting persisted account books, then clears on signed-out', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;
    useLibraryStore.getState().setLibrary([{ ...sampleBook, nimiAccountId: 'account-A' }]);
    useAIChatStore.setState({ currentBookHash: sampleBook.hash, activeConversationId: 'conv-1' });

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(mocks.activeWebAccountId).toBe('account-A');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.identity = { status: 'unavailable' };
      snapshot.webView = null;
      // Match real <nimi-shell> order: scope-change ('session-changed', retained: false) BEFORE state-change.
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => expect(screen.getByTestId('reading-page').textContent).toBe('Page 1'));
    expect(mocks.activeWebAccountId).toBeNull();
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(useAIChatStore.getState().currentBookHash).toBeNull();
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(1);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');

    // Repeated unavailable state changes must not disrupt ongoing guest reading.
    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    act(() => {
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);

    // Explicit sign-out afterward purges the previously suspended account's persisted private copies.
    act(() => {
      snapshot.identity = { status: 'signed-out' };
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    await waitFor(() => expect(screen.getByTestId('reading-page').textContent).toBe('Page 1'));
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
  });

  it('drops runtime slots and webView without wiping private library on non-retained PC disconnect while still signed-in as same account', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;
    useLibraryStore.getState().setLibrary([{ ...sampleBook, nimiAccountId: 'account-A' }]);

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    const mainSignal = slotSignal('main');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.webView = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    expect(mainSignal.aborted).toBe(true);
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(mocks.activeWebAccountId).toBe('account-A');
    expect(useLibraryStore.getState().library).toHaveLength(1);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('keeps stored account marker when clearWebPrivateLibraryFiles rejects so next reload retries cleanup', async () => {
    mocks.clearWebPrivateLibraryFiles.mockRejectedValueOnce(new Error('IndexedDB write failed'));
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.identity = { status: 'signed-out' };
      snapshot.webView = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => expect(screen.getByTestId('reading-page').textContent).toBe('Page 1'));
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');
  });

  it('clears previous account state before mounting a different account on Web', async () => {
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    useLibraryStore.getState().setLibrary([sampleBook]);
    const scopeB = { signal: new AbortController().signal, viewKey: 'conn-B' };
    const { shell } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-B', user: { accountId: 'account-B' } },
      webView: { viewKey: 'view-B', scope: scopeB },
    });
    mocks.shell = shell;

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1);
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledWith({ keepAccountId: 'account-B' });
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-B');
    expect(mocks.activeWebAccountId).toBe('account-B');
  });

  it('hides workspace immediately and clears private state on revocation', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope },
    });
    mocks.shell = shell;
    useLibraryStore.getState().setLibrary([sampleBook]);

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.pendingRevocation = true;
      snapshot.webView = null;
      shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }));
    });

    expect(screen.queryByTestId('reading-page')).toBeNull();
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1);
  });

  it('drops stale PC library catalog responses when scope aborts mid-request and states copies do not live-sync', async () => {
    const controller = new AbortController();
    let resolveCatalog!: (rows: unknown[]) => void;
    const listCatalog = vi.fn(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveCatalog = resolve;
        }),
    );
    const scope = {
      signal: controller.signal,
      viewKey: 'view-A',
      client: { integration: { listCatalog } },
    };

    render(
      <ReadestWebViewContext.Provider value={{ viewKey: 'view-A', scope } as never}>
        <PcLibraryDialog onClose={vi.fn()} onImport={vi.fn(async () => {})} />
      </ReadestWebViewContext.Provider>,
    );

    expect(
      screen.getByText(
        'Imported copies stay in this browser and do not live-sync with your PC library.',
      ),
    ).toBeTruthy();

    controller.abort();
    await act(async () => {
      resolveCatalog([
        {
          targetRef: 'target-1',
          integrationId: 'io.github.nimiplatform.readest.library.v1',
          displayName: 'Stale PC',
          available: true,
          permittedOperations: ['library.books.list', 'library.book.read'],
        },
      ]);
      await Promise.resolve();
    });

    expect(screen.queryByText('Stale PC')).toBeNull();
  });
});
