// @vitest-environment happy-dom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NimiShellElement } from '@nimiplatform/app-shell';

const mocks = vi.hoisted(() => ({
  shell: null as NimiShellElement | null,
  activeWebAccountId: null as string | null,
  ask: vi.fn(async () => true),
  clearWebPrivateLibraryFiles: vi.fn(async () => [] as string[]),
  flushDetachedWebPrivateLibraryBooks: vi.fn(async (): Promise<void> => {}),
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
  flushDetachedWebPrivateLibraryBooks: mocks.flushDetachedWebPrivateLibraryBooks,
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

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {
      getAppService: async () => ({
        saveBookConfig: vi.fn(async () => undefined),
        saveLibraryBooks: vi.fn(async () => undefined),
      }),
    },
    appService: { ask: mocks.ask },
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));
vi.mock('@/hooks/useAppRouter', () => ({ useAppRouter: () => ({}) }));
vi.mock('@/hooks/useUserActions', () => ({ useUserActions: () => ({}) }));
vi.mock('@/hooks/useCloudSyncStatus', () => ({ useCloudSyncStatus: () => ({ providers: [] }) }));
vi.mock('@/hooks/useTransferQueue', () => ({ useTransferQueue: () => ({ stats: {} }) }));

import NimiReaderSession from '@/components/NimiReaderSession';
import PcLibraryDialog from '@/app/library/components/PcLibraryDialog';
import SettingsMenu from '@/app/library/components/SettingsMenu';
import { useNotebookDocumentCoordinator } from '@/app/reader/hooks/useNotebookDocumentCoordinator';
import { getNotebookRecoveryKey } from '@/app/reader/utils/notebookRecovery';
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
import { ReadestWebAccountContext, ReadestWebViewContext } from '@/services/nimi/web-view';
import { LIBRARY_INTEGRATION } from '@/services/nimi/library-integration';
import { useAIChatStore } from '@/store/aiChatStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useNotebookDocumentStore } from '@/store/notebookDocumentStore';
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
  view: {
    viewKey: string;
    scope: { signal: AbortSignal; viewKey: string; client?: unknown } | null;
  } | null;
  revoked?: boolean;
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
    view: initial.view,
    revoked: initial.revoked ?? false,
    runtime: { status: initial.view?.scope ? 'connected' : 'disconnected' },
    busy: 'none',
    issue: null,
  };
  const shell = Object.assign(new EventTarget(), {
    bootstrap: { carrier: 'hosted-web', accessMode: 'guest-preview', aiSlots: [] },
    scope: initial.view?.scope ?? null,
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

function pcLibrary(onImport: (file: File) => Promise<void>) {
  const scope = {
    signal: new AbortController().signal,
    client: {
      integration: {
        listCatalog: async () => [
          {
            targetRef: 'target-1',
            integrationId: LIBRARY_INTEGRATION,
            displayName: 'PC',
            available: true,
            permittedOperations: ['library.books.list', 'library.book.read'],
          },
        ],
        invoke: async ({ operation }: { operation: string }) => ({
          status: 'completed',
          resultJson: JSON.stringify(
            operation === 'library.books.list'
              ? [{ hash: 'book', title: 'Read from PC', filename: 'book.epub' }]
              : { data: 'YQ==', eof: true },
          ),
        }),
      },
    },
  };
  return (
    <ReadestWebViewContext.Provider value={{ viewKey: 'view-A', scope } as never}>
      <PcLibraryDialog onClose={vi.fn()} onImport={onImport} />
    </ReadestWebViewContext.Provider>
  );
}

function accountSettings() {
  return (
    <ReadestWebAccountContext.Provider value='account-A'>
      <SettingsMenu onPullLibrary={vi.fn()} />
    </ReadestWebAccountContext.Provider>
  );
}

describe('NimiReaderSession guest preview & account boundaries', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'web');
    localStorage.clear();
    mocks.activeWebAccountId = null;
    mocks.ask.mockClear();
    mocks.clearWebPrivateLibraryFiles.mockClear();
    mocks.flushDetachedWebPrivateLibraryBooks.mockClear();
    mocks.clearAllAi.mockClear();
    mocks.clearMemoryCachesAi.mockClear();
    mocks.clearTranslationCache.mockClear();
    mocks.releaseTranslationMemory.mockClear();
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useBookDataStore.setState({ booksData: {} });
    useAIChatStore.setState(useAIChatStore.getInitialState(), true);
    useNotebookDocumentStore.getState().reset();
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
      view: null,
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
      view: { viewKey: 'view-A', scope },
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
      snapshot.view = { viewKey: 'view-A', scope: null };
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

  it('clears in-memory library, book data, search cache, and AI chat on signed-out (retained: false) without deleting persisted account files, while keeping settings', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope },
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
      snapshot.view = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId('reading-page').textContent).toBe('Page 1'));
    expect(mocks.activeWebAccountId).toBeNull();
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(useBookDataStore.getState().booksData).toEqual({});
    expect(useAIChatStore.getState().currentBookHash).toBeNull();
    expect(useAIChatStore.getState().activeConversationId).toBeNull();
    expect(getCompletedSearchSnapshot()).toBeNull();
    expect(loadLibrarySearchHistory('text')).toEqual([]);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().settings.globalViewSettings.defaultFontSize).toBe(22);
  });

  it('suspends private access on temporary unavailable without deleting persisted account books and does not disrupt guest reading on later sign-out', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope },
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
      snapshot.view = null;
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
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();

    // Repeated unavailable state changes and later sign-out do not disrupt ongoing guest reading.
    fireEvent.click(screen.getByText('Next Page'));
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    act(() => {
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);

    act(() => {
      snapshot.identity = { status: 'signed-out' };
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    expect(screen.getByTestId('reading-page').textContent).toBe('Page 2');
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('drops runtime slots and view without wiping private library on non-retained PC disconnect while still signed-in as same account', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope },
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
      snapshot.view = null;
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

  it('keeps guests out of the previous AI cache until a failed sign-out cleanup is retried', async () => {
    mocks.clearAllAi.mockRejectedValueOnce(new Error('IndexedDB write failed'));
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope },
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
      snapshot.view = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await screen.findByRole('alert');
    expect(screen.queryByTestId('reading-page')).toBeNull();
    expect(mocks.activeWebAccountId).toBeNull();
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('reading-page');
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(mocks.activeWebAccountId).toBeNull();
  });

  it('keeps the previous marker through overlapping switches and retries for the latest identity only', async () => {
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', user: { accountId: 'account-B' } },
      view: null,
    });
    mocks.shell = shell;
    let rejectClear!: (reason: Error) => void;
    mocks.clearTranslationCache.mockImplementationOnce(
      () =>
        new Promise<number>((_, reject) => {
          rejectClear = reject;
        }),
    );
    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );
    await waitFor(() => expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(1));
    await act(async () => {
      snapshot.identity = { status: 'signed-in', user: { accountId: 'account-C' } };
      shell.dispatchEvent(new CustomEvent('nimi:state-change'));
      rejectClear(new Error('Translation cache failed'));
    });
    expect(mocks.activeWebAccountId).toBeNull();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');
    expect(screen.queryByTestId('reading-page')).toBeNull();
    act(() => {
      snapshot.identity = { status: 'signed-in', user: { accountId: 'account-B' } };
      shell.dispatchEvent(new CustomEvent('nimi:state-change'));
    });
    expect(mocks.activeWebAccountId).toBeNull();
    expect(screen.queryByTestId('reading-page')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('reading-page');
    expect(mocks.activeWebAccountId).toBe('account-B');
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-B');
    expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(2);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('clears previous account session caches before mounting a different account on Web without deleting persisted account files', async () => {
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    useLibraryStore.getState().setLibrary([sampleBook]);
    const scopeB = { signal: new AbortController().signal, viewKey: 'conn-B' };
    const { shell } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-B', user: { accountId: 'account-B' } },
      view: { viewKey: 'view-B', scope: scopeB },
    });
    mocks.shell = shell;

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-B');
    expect(mocks.activeWebAccountId).toBe('account-B');
  });

  it('isolates a revoked account on first mount and restores only the guest reader on sign-out', async () => {
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: null,
      revoked: true,
    });
    mocks.shell = shell;
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );
    await waitFor(() => expect(mocks.clearAllAi).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('reading-page')).toBeNull();
    expect(mocks.activeWebAccountId).toBeNull();
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();

    // Signing out after revocation has no live scope left to change.
    act(() => {
      snapshot.revoked = false;
      snapshot.identity = { status: 'signed-out' };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(mocks.activeWebAccountId).toBeNull();
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
  });

  it('hides workspace immediately and clears session caches on revocation without deleting persisted account files', async () => {
    const scope = { signal: new AbortController().signal, viewKey: 'conn-1' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope },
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
      snapshot.revoked = true;
      snapshot.view = null;
      shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }));
    });

    expect(screen.queryByTestId('reading-page')).toBeNull();
    expect(mocks.activeWebAccountId).toBeNull();
    expect(useLibraryStore.getState().library).toEqual([]);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
  });

  it('drops stale PC library catalog responses when scope aborts mid-request and requires explicit confirmation to clear account copies on this device', async () => {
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
    mocks.activeWebAccountId = 'account-A';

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

    // Explicit user-confirmed clear removes ONLY the active account's local copies.
    const clearTrigger = screen.getByRole('button', {
      name: 'Clear account copies on this device',
    });
    expect((clearTrigger as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(clearTrigger);
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Clear account copies on this device' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Clear' }));

    await waitFor(() =>
      expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledWith({
        onlyAccountId: 'account-A',
      }),
    );
    expect(
      await screen.findByText("Cleared this account's copies from this browser."),
    ).toBeTruthy();
  });

  it('prevents clearing from either entry until a PC import finishes even after closing the dialog', async () => {
    mocks.activeWebAccountId = 'account-A';
    let finish!: () => void;
    const onImport = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(pcLibrary(onImport));
    fireEvent.click(await screen.findByRole('button', { name: 'Read from PC' }));
    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
    const clear = screen.getByRole('button', { name: 'Clear account copies on this device' });
    expect.soft((clear as HTMLButtonElement).disabled).toBe(true);
    view.rerender(accountSettings());
    fireEvent.click(screen.getByText('Advanced Settings'));
    const menuClear = screen.getByText('Clear Account Copies on This Device…');
    fireEvent.click(menuClear);
    expect.soft(mocks.ask).not.toHaveBeenCalled();
    await act(async () => {
      finish();
    });
    expect(mocks.clearWebPrivateLibraryFiles).not.toHaveBeenCalled();
    fireEvent.click(menuClear);
    await waitFor(() => expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1));
    expect(mocks.ask).toHaveBeenCalledTimes(1);
  });

  it.each([
    'settings',
    'dialog',
  ])('prevents a new PC import during a clear started from %s', async (from) => {
    mocks.activeWebAccountId = 'account-A';
    let finish!: (hashes: string[]) => void;
    mocks.clearWebPrivateLibraryFiles.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
        }),
    );
    const onImport = vi.fn(async () => {});
    const view = render(from === 'settings' ? accountSettings() : pcLibrary(onImport));
    if (from === 'settings') {
      fireEvent.click(screen.getByText('Advanced Settings'));
      fireEvent.click(screen.getByText('Clear Account Copies on This Device…'));
    } else {
      await screen.findByRole('button', { name: 'Read from PC' });
      fireEvent.click(screen.getByText('Clear account copies on this device'));
      fireEvent.click(screen.getByText('Confirm Clear'));
    }
    await waitFor(() => expect(mocks.clearWebPrivateLibraryFiles).toHaveBeenCalledTimes(1));
    view.unmount();
    render(pcLibrary(onImport));
    const importButton = await screen.findByRole('button', { name: 'Read from PC' });
    fireEvent.click(importButton);
    await act(async () => {
      finish([]);
    });
    expect(onImport).not.toHaveBeenCalled();
    fireEvent.click(importButton);
    await waitFor(() => expect(onImport).toHaveBeenCalledTimes(1));
  });

  it('serializes Account B activation behind an in-flight Account A detach flush without wiping Account B marker or caches', async () => {
    let releaseFlushA!: () => void;
    mocks.flushDetachedWebPrivateLibraryBooks.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFlushA = resolve;
        }),
    );

    const scopeA = { signal: new AbortController().signal, viewKey: 'conn-A' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      view: { viewKey: 'view-A', scope: scopeA },
    });
    mocks.shell = shell;

    render(
      <NimiReaderSession>
        <StatefulReaderProbe />
      </NimiReaderSession>,
    );

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(mocks.activeWebAccountId).toBe('account-A');

    // Queue a pending throttled save for Account A's private book so detach suspends on flush.
    const privateBookA: Book = { ...sampleBook, hash: 'privatebook1', nimiAccountId: 'account-A' };
    useLibraryStore.getState().setLibrary([privateBookA]);
    useBookDataStore.setState({
      booksData: {
        [privateBookA.hash]: {
          id: privateBookA.hash,
          book: privateBookA,
          file: null,
          config: { updatedAt: 1 },
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });
    await useBookDataStore.getState().saveConfig(
      {
        getAppService: async () =>
          ({
            saveBookConfig: vi.fn(async () => undefined),
            saveLibraryBooks: vi.fn(async () => undefined),
          }) as never,
      },
      `${privateBookA.hash}-v1`,
      { progress: [3, 10], updatedAt: 2 },
      useSettingsStore.getState().settings,
    );

    // 1. Account A signs out -> detach flush starts and pauses before completing.
    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.identity = { status: 'signed-out' };
      snapshot.view = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
    });
    expect(mocks.flushDetachedWebPrivateLibraryBooks).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('reading-page')).toBeNull();

    // 2. Account B signs in immediately while Account A's detach flush is still paused.
    const scopeB = { signal: new AbortController().signal, viewKey: 'conn-B' };
    act(() => {
      (shell as unknown as { scope: typeof scopeB }).scope = scopeB;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-B',
        user: { accountId: 'account-B' },
      };
      snapshot.view = { viewKey: 'view-B', scope: scopeB };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    // Account B MUST wait for Account A's flush before mounting or activating.
    await Promise.resolve();
    expect(screen.queryByTestId('reading-page')).toBeNull();
    expect(mocks.activeWebAccountId).toBeNull();

    // 3. Release Account A's flush -> caches clear once, THEN Account B activates cleanly.
    await act(async () => {
      releaseFlushA();
      await Promise.resolve();
    });

    expect((await screen.findByTestId('reading-page')).textContent).toBe('Page 1');
    expect(mocks.activeWebAccountId).toBe('account-B');
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-B');
    expect(mocks.clearAllAi).toHaveBeenCalledTimes(1);
    expect(mocks.clearTranslationCache).toHaveBeenCalledTimes(1);
  });

  it('scopes useNotebookDocumentCoordinator recovery keys reactively when booksData populates asynchronously or via library fallback', () => {
    const privateBookA: Book = {
      ...sampleBook,
      hash: 'asyncprivatehash',
      nimiAccountId: 'account-A',
    };
    const bookKey = `${privateBookA.hash}-split`;

    function NotebookHookProbe() {
      useNotebookDocumentCoordinator(bookKey);
      return null;
    }

    // Mount with booksData and library initially empty (split/parallel load race).
    render(<NotebookHookProbe />);

    // Populate booksData asynchronously -> hook must re-subscribe with :nimi:account-A scope.
    act(() => {
      useBookDataStore.setState({
        booksData: {
          [privateBookA.hash]: {
            id: privateBookA.hash,
            book: privateBookA,
            file: null,
            config: { location: 'epubcfi(/6/2!/4/2/1:0)', booknotes: [], updatedAt: 1 },
            bookDoc: null,
            isFixedLayout: false,
          },
        },
      });
    });

    act(() => {
      useNotebookDocumentStore.getState().mutate(privateBookA.hash, 'Secret Account A draft');
    });

    const scopedKeyA = getNotebookRecoveryKey(
      'anonymous-profile:nimi:account-A',
      privateBookA.hash,
    );
    const guestKey = getNotebookRecoveryKey('anonymous-profile', privateBookA.hash);
    expect(localStorage.getItem(scopedKeyA)).toContain('Secret Account A draft');
    expect(localStorage.getItem(guestKey)).toBeNull();

    // Also verify immediate fallback via useLibraryStore when booksData is still empty.
    cleanup();
    localStorage.clear();
    useBookDataStore.setState({ booksData: {} });
    useNotebookDocumentStore.getState().reset();
    useLibraryStore.getState().setLibrary([privateBookA]);

    render(<NotebookHookProbe />);
    act(() => {
      useNotebookDocumentStore.getState().mutate(privateBookA.hash, 'Library fallback draft');
    });
    expect(localStorage.getItem(scopedKeyA)).toContain('Library fallback draft');
    expect(localStorage.getItem(guestKey)).toBeNull();
  });
});
