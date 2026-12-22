import fs from 'node:fs';
import path from 'node:path';
import { useEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NimiShellElement } from '@nimiplatform/app-shell';

interface FakeIDBKeyRange {
  lower: string | undefined;
  upper: string | undefined;
  lowerOpen: boolean;
  upperOpen: boolean;
}

function matchesKeyRange(key: string, query?: string | FakeIDBKeyRange): boolean {
  if (query === undefined) return true;
  if (typeof query === 'string') return key === query;
  if (query.lower !== undefined) {
    if (query.lowerOpen ? key <= query.lower : key < query.lower) return false;
  }
  if (query.upper !== undefined) {
    if (query.upperOpen ? key >= query.upper : key > query.upper) return false;
  }
  return true;
}

function createInMemoryIndexedDB() {
  interface StoreState {
    keyPath: string;
    records: Map<string, Record<string, unknown>>;
    indexes: Map<string, string>;
  }
  interface DbState {
    version: number;
    stores: Map<string, StoreState>;
  }

  const databases = new Map<string, DbState>();
  let failClearStore: string | undefined;

  const schedule = (fn: () => void) => {
    queueMicrotask(fn);
  };

  class FakeIDBKeyRangeImpl implements FakeIDBKeyRange {
    constructor(
      public lower: string | undefined,
      public upper: string | undefined,
      public lowerOpen: boolean,
      public upperOpen: boolean,
    ) {}
    static bound(lower: string, upper: string, lowerOpen = false, upperOpen = false) {
      return new FakeIDBKeyRangeImpl(lower, upper, lowerOpen, upperOpen);
    }
    static only(value: string) {
      return new FakeIDBKeyRangeImpl(value, value, false, false);
    }
  }

  function createDatabaseHandle(dbState: DbState) {
    return {
      objectStoreNames: {
        contains: (name: string) => dbState.stores.has(name),
      },
      createObjectStore: (name: string, options?: { keyPath?: string }) => {
        const storeState: StoreState = {
          keyPath: options?.keyPath ?? 'id',
          records: new Map(),
          indexes: new Map(),
        };
        dbState.stores.set(name, storeState);
        return {
          createIndex: (indexName: string, keyPath: string) => {
            storeState.indexes.set(indexName, keyPath);
          },
        };
      },
      deleteObjectStore: (name: string) => {
        dbState.stores.delete(name);
      },
      close: () => {},
      transaction: (storeNames: string | string[]) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const name of names) {
          if (!dbState.stores.has(name)) {
            throw new Error(`Object store not found: ${name}`);
          }
        }
        let pending = 0;
        let finished = false;
        const tx = {
          error: null as Error | null,
          oncomplete: null as (() => void) | null,
          onerror: null as ((event?: unknown) => void) | null,
          objectStore: (name: string) => {
            const storeState = dbState.stores.get(name)!;
            const track = <T,>(run: () => T) => {
              pending++;
              const req: {
                result: T | undefined;
                error: Error | null;
                onsuccess: ((event: { target: unknown }) => void) | null;
                onerror: ((event: { target: unknown }) => void) | null;
              } = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              schedule(() => {
                try {
                  req.result = run();
                  req.onsuccess?.({ target: req });
                } catch (error) {
                  req.error = error as Error;
                  tx.error = error as Error;
                  req.onerror?.({ target: req });
                  tx.onerror?.({ target: tx });
                } finally {
                  pending--;
                  maybeComplete();
                }
              });
              return req;
            };

            const openCursorOver = (entries: Array<[string, Record<string, unknown>]>) => {
              let idx = 0;
              pending++;
              const req: {
                result: {
                  key: string;
                  value: Record<string, unknown>;
                  delete: () => void;
                  continue: () => void;
                } | null;
                error: Error | null;
                onsuccess: ((event: { target: unknown }) => void) | null;
                onerror: ((event: { target: unknown }) => void) | null;
              } = {
                result: null,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              const step = () => {
                if (idx >= entries.length) {
                  req.result = null;
                  req.onsuccess?.({ target: req });
                  pending--;
                  maybeComplete();
                  return;
                }
                const [key, value] = entries[idx++]!;
                req.result = {
                  key,
                  value,
                  delete: () => {
                    storeState.records.delete(key);
                  },
                  continue: () => {
                    schedule(step);
                  },
                };
                req.onsuccess?.({ target: req });
              };
              schedule(step);
              return req;
            };

            const sortedEntries = (query?: string | FakeIDBKeyRange) =>
              Array.from(storeState.records.entries())
                .filter(([key]) => matchesKeyRange(key, query))
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

            return {
              put: (value: Record<string, unknown>) =>
                track(() => {
                  const key = String(value[storeState.keyPath]);
                  storeState.records.set(key, value);
                  return key;
                }),
              get: (key: string) => track(() => storeState.records.get(key)),
              getKey: (key: string) => track(() => (storeState.records.has(key) ? key : undefined)),
              getAll: (query?: string | FakeIDBKeyRange) =>
                track(() => sortedEntries(query).map(([, value]) => value)),
              count: () => track(() => storeState.records.size),
              delete: (key: string) =>
                track(() => {
                  storeState.records.delete(key);
                  return undefined;
                }),
              clear: () =>
                track(() => {
                  if (name === failClearStore) {
                    failClearStore = undefined;
                    throw new Error('Cache clear failed');
                  }
                  storeState.records.clear();
                  return undefined;
                }),
              openCursor: (query?: string | FakeIDBKeyRange) =>
                openCursorOver(sortedEntries(query)),
              index: (indexName: string) => {
                const indexKeyPath = storeState.indexes.get(indexName);
                if (!indexKeyPath) {
                  throw new Error(`Index not found: ${indexName}`);
                }
                const matching = (query?: string) =>
                  Array.from(storeState.records.entries()).filter(([, value]) =>
                    query === undefined ? true : String(value[indexKeyPath]) === query,
                  );
                return {
                  getAll: (query?: string) =>
                    track(() => matching(query).map(([, value]) => value)),
                  openCursor: (query?: string) => openCursorOver(matching(query)),
                };
              },
            };
          },
        };

        const maybeComplete = () => {
          if (finished || pending > 0) return;
          finished = true;
          schedule(() => {
            if (!tx.error) tx.oncomplete?.();
          });
        };

        schedule(() => {
          maybeComplete();
        });

        return tx;
      },
    };
  }

  const factory = {
    open: (name: string, version = 1) => {
      const req: {
        result: ReturnType<typeof createDatabaseHandle> | null;
        error: Error | null;
        onupgradeneeded: ((event: { target: unknown; oldVersion: number }) => void) | null;
        onsuccess: ((event: { target: unknown }) => void) | null;
        onerror: ((event: { target: unknown }) => void) | null;
      } = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      schedule(() => {
        let dbState = databases.get(name);
        const oldVersion = dbState?.version ?? 0;
        if (!dbState) {
          dbState = { version, stores: new Map() };
          databases.set(name, dbState);
        }
        const handle = createDatabaseHandle(dbState);
        req.result = handle;
        if (oldVersion < version) {
          dbState.version = version;
          req.onupgradeneeded?.({ target: req, oldVersion });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return {
    factory,
    KeyRange: FakeIDBKeyRangeImpl,
    reset() {
      databases.clear();
      failClearStore = undefined;
    },
    failNextClear(store: string) {
      failClearStore = store;
    },
    dumpPaths(dbName: string, storeName: string): string[] {
      const store = databases.get(dbName)?.stores.get(storeName);
      return store ? Array.from(store.records.keys()).sort() : [];
    },
  };
}

const idbHarness = vi.hoisted(() => {
  const harness = createInMemoryIndexedDB();
  Object.defineProperty(globalThis, 'indexedDB', {
    value: harness.factory,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    value: harness.KeyRange,
    configurable: true,
    writable: true,
  });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'indexedDB', {
      value: harness.factory,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'IDBKeyRange', {
      value: harness.KeyRange,
      configurable: true,
      writable: true,
    });
  }
  return harness;
});

const shellMocks = vi.hoisted(() => ({
  shell: null as NimiShellElement | null,
}));

vi.mock('@/services/nimi/web', () => ({
  initReadestWebShell: vi.fn(async () => ({
    shell: shellMocks.shell!,
    dispose: vi.fn(),
  })),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (text: string) => text,
}));

vi.mock('@/i18n/i18n', () => ({
  default: { language: 'en' },
}));

import NimiReaderSession from '@/components/NimiReaderSession';
import {
  addLibrarySearchHistory,
  loadLibrarySearchHistory,
} from '@/app/library/utils/searchHistory';
import {
  getCompletedSearchSnapshot,
  setCompletedSearchSnapshot,
} from '@/app/library/utils/searchSnapshot';
import { aiStore } from '@/services/ai/storage/aiStore';
import { ingestFile } from '@/services/ingestService';
import {
  clearCurrentAccountLocalLibrary,
  clearPrivateReadestState,
  hydrateActiveWebAccountLibrary,
  WEB_NIMI_ACCOUNT_STORAGE_KEY,
} from '@/services/nimi/private-state';
import { getFromCache, storeInCache } from '@/services/translators/cache';
import {
  clearWebPrivateLibraryFiles,
  getActiveWebAccountId,
  PrivateStorageSessionAbortError,
  setActiveWebAccountId,
  WebAppService,
} from '@/services/webAppService';
import { useAIChatStore } from '@/store/aiChatStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';

const FIXTURES_DIR = path.resolve(__dirname, '../fixtures/data');

function loadFixtureFile(filename: string): File {
  const bytes = fs.readFileSync(path.join(FIXTURES_DIR, filename));
  return new File([bytes], filename, { type: 'application/epub+zip' });
}

function createMockShell(initial: {
  identity: Record<string, unknown>;
  webView: {
    viewKey: string;
    scope: { signal: AbortSignal; viewKey: string; client?: unknown } | null;
  } | null;
  pendingRevocation?: boolean;
}) {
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
    openCenter: vi.fn(),
    requireRuntime: vi.fn(),
    setDeclaredSlots: vi.fn(),
  });
  return { shell: shell as unknown as NimiShellElement, snapshot };
}

/**
 * Mirrors real LibraryPage / useLibrary remount behavior: when NimiReaderSession
 * mounts or bumps workspaceEpoch, reloads the library from real WebAppService.
 */
function RealLibraryProbe({ service }: { service: WebAppService }) {
  const library = useLibraryStore((s) => s.library);
  const libraryLoaded = useLibraryStore((s) => s.libraryLoaded);
  const setLibrary = useLibraryStore((s) => s.setLibrary);

  useEffect(() => {
    let active = true;
    void service.loadLibraryBooks().then((books) => {
      if (active) setLibrary(books);
    });
    return () => {
      active = false;
    };
  }, [service, setLibrary]);

  return (
    <div data-testid='library-probe' data-loaded={String(libraryLoaded)}>
      {library
        .filter((book) => !book.deletedAt)
        .map((book) => (
          <span key={book.hash} data-testid={`book-${book.hash}`}>
            {book.title}
          </span>
        ))}
    </div>
  );
}

describe('Nimi Web in-memory IndexedDB storage ownership & session boundaries', () => {
  let service: WebAppService;
  let envConfig: EnvConfigType;

  beforeEach(async () => {
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'web');
    localStorage.clear();
    idbHarness.reset();
    setActiveWebAccountId(null);
    await aiStore.recoverFromError();
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    useBookDataStore.setState({ booksData: {} });
    useAIChatStore.setState(useAIChatStore.getInitialState(), true);
    setCompletedSearchSnapshot(null);

    service = new WebAppService();
    await service.init();
    envConfig = { getAppService: async () => service };
  });

  afterEach(() => {
    cleanup();
    setActiveWebAccountId(null);
    vi.unstubAllEnvs();
    shellMocks.shell = null;
  });

  it('preserves device books and account-isolated private works/annotations/pending progress across sign-out, reload, and re-sign-in while isolating private storage and clearing session caches', async () => {
    const settings = await service.loadSettings();
    settings.globalViewSettings.defaultFontSize = 21;
    await service.saveSettings(settings);
    useSettingsStore.getState().setSettings(settings);
    localStorage.setItem('demoBooksFetched', 'true');

    // 1. Guest imports a real EPUB and persists highlights, notebook note, and reading progress.
    const guestLibrary: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestLibrary);
    expect(guestBook).not.toBeNull();
    expect(guestBook!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(guestLibrary);

    const guestHighlight: BookNote = {
      id: 'guest-hl-1',
      type: 'annotation',
      cfi: 'epubcfi(/6/4!/4/2/1:0)',
      text: 'Important guest passage',
      note: 'My personal study note',
      style: 'highlight',
      color: 'yellow',
      createdAt: 1000,
      updatedAt: 1000,
    };
    const guestNotebook: BookNote = {
      id: 'notebook',
      type: 'notebook',
      cfi: 'epubcfi(/6/4!/4/2/1:0)',
      note: '# Reading Journal\nKey takeaway from chapter 1.',
      createdAt: 1100,
      updatedAt: 1100,
    };
    const guestConfig: BookConfig = {
      ...(await service.loadBookConfig(guestBook!, settings)),
      location: 'epubcfi(/6/4!/4/2/1:0)',
      progress: [14, 40],
      booknotes: [guestHighlight, guestNotebook],
      updatedAt: 1200,
    };
    await service.saveBookConfig(guestBook!, guestConfig, settings);
    guestBook!.progress = [14, 40];
    await service.saveLibraryBooks([guestBook!]);

    // 2. Mount NimiReaderSession as guest -> guest book loads cleanly.
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-out' },
      webView: null,
    });
    shellMocks.shell = shell;

    render(
      <NimiReaderSession>
        <RealLibraryProbe service={service} />
      </NimiReaderSession>,
    );

    await waitFor(() =>
      expect(screen.getByTestId(`book-${guestBook!.hash}`).textContent).toBe(guestBook!.title),
    );

    // 3. Sign in as Account A -> guest book remains accessible.
    const scopeA = { signal: new AbortController().signal, viewKey: 'conn-A' };
    act(() => {
      (shell as unknown as { scope: typeof scopeA }).scope = scopeA;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-A',
        user: { accountId: 'account-A' },
      };
      snapshot.webView = { viewKey: 'view-A', scope: scopeA };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    await waitFor(() => expect(getActiveWebAccountId()).toBe('account-A'));
    expect(screen.getByTestId(`book-${guestBook!.hash}`)).toBeTruthy();

    // 4. While signed in as Account A:
    //    a) Import a second local device book -> Readest/Books.
    //    b) Import a private PC library book -> Readest/NimiPrivate/account-A/Books.
    //    c) Update pending throttled progress on BOTH guestBook and pcBook via useBookDataStore.saveConfig.
    //    d) Add private highlight, AI chat, translation cache, and search history.
    const liveLibrary = [...useLibraryStore.getState().library];
    const secondLocalBook = await service.importBook(
      loadFixtureFile('repro-4379.epub'),
      liveLibrary,
    );
    expect(secondLocalBook!.nimiAccountId).toBeUndefined();

    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), liveLibrary, {
      nimiAccountId: 'account-A',
    });
    expect(pcBook!.nimiAccountId).toBe('account-A');
    await useLibraryStore.getState().updateBooks(envConfig, [secondLocalBook!, pcBook!]);

    const pcHighlight: BookNote = {
      id: 'pc-hl-1',
      type: 'annotation',
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      text: 'Private PC passage',
      note: 'Confidential Account A note',
      style: 'highlight',
      color: 'blue',
      createdAt: 2000,
      updatedAt: 2000,
    };
    const pcBaseConfig: BookConfig = {
      ...(await service.loadBookConfig(pcBook!, settings)),
      location: 'epubcfi(/6/2!/4/2/1:0)',
      progress: [3, 12],
      booknotes: [pcHighlight],
      updatedAt: 2000,
    };
    await service.saveBookConfig(pcBook!, pcBaseConfig, settings);

    // Queue throttled library.json saves for BOTH device and account-private progress!
    useBookDataStore.setState({
      booksData: {
        [guestBook!.hash]: {
          id: guestBook!.hash,
          book: guestBook!,
          file: null,
          config: guestConfig,
          bookDoc: null,
          isFixedLayout: false,
        },
        [pcBook!.hash]: {
          id: pcBook!.hash,
          book: pcBook!,
          file: null,
          config: pcBaseConfig,
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });
    await useBookDataStore
      .getState()
      .saveConfig(
        envConfig,
        `${guestBook!.hash}-v1`,
        { ...guestConfig, location: 'epubcfi(/6/4!/4/8/1:0)', progress: [21, 40] },
        settings,
      );
    await useBookDataStore
      .getState()
      .saveConfig(
        envConfig,
        `${pcBook!.hash}-v1`,
        { ...pcBaseConfig, location: 'epubcfi(/6/2!/4/6/1:0)', progress: [7, 12] },
        settings,
      );

    await aiStore.saveConversation({
      id: 'conv-A',
      bookHash: guestBook!.hash,
      title: 'Private AI Chat A',
      createdAt: 2100,
      updatedAt: 2100,
    });
    await aiStore.saveMessage({
      id: 'msg-A1',
      conversationId: 'conv-A',
      role: 'user',
      content: 'Summarize chapter 1',
      createdAt: 2101,
    });
    await storeInCache('secret passage', 'translated passage', 'en', 'zh', 'custom:nimi');
    addLibrarySearchHistory('secret query', 'text');
    setCompletedSearchSnapshot({ searchKey: 'secret-key' });

    // Confirm storage separation before sign-out.
    const pathsBeforeSignOut = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(pathsBeforeSignOut.some((p) => p.startsWith(`Readest/Books/${guestBook!.hash}/`))).toBe(
      true,
    );
    expect(
      pathsBeforeSignOut.some((p) => p.startsWith(`Readest/Books/${secondLocalBook!.hash}/`)),
    ).toBe(true);
    expect(pathsBeforeSignOut.some((p) => p.startsWith(`Readest/Books/${pcBook!.hash}/`))).toBe(
      false,
    );
    expect(
      pathsBeforeSignOut.some((p) =>
        p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcBook!.hash}/`),
      ),
    ).toBe(true);

    // 5. Account A signs out -> stops private access & clears session/AI/translation/search caches,
    //    while preserving BOTH device books AND Account A's isolated private works on disk!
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

    await waitFor(() => {
      const probe = screen.queryByTestId('library-probe');
      expect(probe?.getAttribute('data-loaded')).toBe('true');
      expect(screen.queryByTestId(`book-${guestBook!.hash}`)).not.toBeNull();
    });

    // Private access is stopped and volatile/AI/translation/search caches are cleared.
    expect(getActiveWebAccountId()).toBeNull();
    expect(screen.queryByTestId(`book-${pcBook!.hash}`)).toBeNull();
    expect(screen.getByTestId(`book-${secondLocalBook!.hash}`)).toBeTruthy();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem('demoBooksFetched')).toBe('true');
    expect(loadLibrarySearchHistory('text')).toEqual([]);
    expect(getCompletedSearchSnapshot()).toBeNull();
    expect(await aiStore.getConversations(guestBook!.hash)).toEqual([]);
    expect(await aiStore.getMessages('conv-A')).toEqual([]);
    expect(await getFromCache('secret passage', 'en', 'zh', 'custom:nimi')).toBeNull();
    expect(idbHarness.dumpPaths('readest-ai', 'conversations')).toEqual([]);
    expect(idbHarness.dumpPaths('TranslationCache', 'translations')).toEqual([]);

    // Account A's persisted files remain isolated on disk and strictly inaccessible while signed out!
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcBook!.hash}/`)),
    ).toBe(true);
    expect(await service.isBookAvailable(pcBook!)).toBe(false);
    await expect(service.loadBookContent(pcBook!)).rejects.toThrow();
    expect((await service.loadBookConfig(pcBook!, settings)).booknotes ?? []).toEqual([]);
    await expect(
      service.fs.readFile(
        `Readest/NimiPrivate/account-A/Books/${pcBook!.hash}/config.json`,
        'None',
        'text',
      ),
    ).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);

    // 6. Simulate full page reload as guest -> device books, highlights, notes, flushed progress [21, 40], and settings survive.
    const reloadedService = new WebAppService();
    await reloadedService.init();
    const reloadedLibrary = await reloadedService.loadLibraryBooks();
    expect(reloadedLibrary.map((b) => b.hash).sort()).toEqual(
      [guestBook!.hash, secondLocalBook!.hash].sort(),
    );
    const reloadedGuest = reloadedLibrary.find((b) => b.hash === guestBook!.hash)!;
    expect(reloadedGuest.progress).toEqual([21, 40]);
    const reloadedConfig = await reloadedService.loadBookConfig(reloadedGuest, settings);
    expect(reloadedConfig.location).toBe('epubcfi(/6/4!/4/8/1:0)');
    expect(reloadedConfig.booknotes?.find((n) => n.id === 'guest-hl-1')?.note).toBe(
      'My personal study note',
    );
    expect(reloadedConfig.booknotes?.find((n) => n.id === 'notebook')?.note).toBe(
      '# Reading Journal\nKey takeaway from chapter 1.',
    );
    expect((await reloadedService.loadSettings()).globalViewSettings.defaultFontSize).toBe(21);

    // 7. Account A signs back in -> recovers its browser-persisted PC book, highlight, AND flushed reading progress [7, 12]!
    act(() => {
      (shell as unknown as { scope: typeof scopeA }).scope = scopeA;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-A',
        user: { accountId: 'account-A' },
      };
      snapshot.webView = { viewKey: 'view-A', scope: scopeA };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    await waitFor(() => expect(screen.queryByTestId(`book-${pcBook!.hash}`)).not.toBeNull());
    const restoredLibrary = await service.loadLibraryBooks();
    const restoredPcBook = restoredLibrary.find((b) => b.hash === pcBook!.hash)!;
    expect(restoredPcBook.nimiAccountId).toBe('account-A');
    expect(restoredPcBook.progress).toEqual([7, 12]);
    const restoredPcConfig = await service.loadBookConfig(restoredPcBook, settings);
    expect(restoredPcConfig.location).toBe('epubcfi(/6/2!/4/6/1:0)');
    expect(restoredPcConfig.progress).toEqual([7, 12]);
    expect(restoredPcConfig.booknotes?.find((n) => n.id === 'pc-hl-1')?.note).toBe(
      'Confidential Account A note',
    );
  });

  it('isolates Account A private content during temporary unavailable without destroying persisted works, and restores on Account A recovery', async () => {
    const settings = await service.loadSettings();

    // Seed guest device book + highlight.
    const books: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), books);
    await service.saveLibraryBooks(books);
    await service.saveBookConfig(
      guestBook!,
      {
        ...(await service.loadBookConfig(guestBook!, settings)),
        location: 'epubcfi(/6/4!/4/2/1:0)',
        progress: [5, 20],
        booknotes: [
          {
            id: 'hl-guest',
            type: 'annotation',
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            text: 'Guest quote',
            note: 'Guest note',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        updatedAt: 100,
      },
      settings,
    );

    const scopeA = { signal: new AbortController().signal, viewKey: 'conn-A' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope: scopeA },
    });
    shellMocks.shell = shell;

    render(
      <NimiReaderSession>
        <RealLibraryProbe service={service} />
      </NimiReaderSession>,
    );

    await waitFor(() => expect(getActiveWebAccountId()).toBe('account-A'));
    await waitFor(() => expect(screen.getByTestId(`book-${guestBook!.hash}`)).toBeTruthy());

    // Account A imports a private PC book + adds a private highlight + AI chat.
    const liveBooks = [...useLibraryStore.getState().library];
    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), liveBooks, {
      nimiAccountId: 'account-A',
    });
    await useLibraryStore.getState().updateBooks(envConfig, [pcBook!]);
    await service.saveBookConfig(
      pcBook!,
      {
        ...(await service.loadBookConfig(pcBook!, settings)),
        location: 'epubcfi(/6/2!/4/2/1:0)',
        progress: [2, 10],
        booknotes: [
          {
            id: 'hl-pc',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            text: 'Account A secret quote',
            note: 'Account A private note',
            createdAt: 200,
            updatedAt: 200,
          },
        ],
        updatedAt: 200,
      },
      settings,
    );
    await aiStore.saveConversation({
      id: 'conv-unavail',
      bookHash: pcBook!.hash,
      title: 'Private Chat',
      createdAt: 200,
      updatedAt: 200,
    });

    // Transition to temporary `unavailable`.
    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.identity = { status: 'unavailable' };
      snapshot.webView = null;
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('library-probe')?.getAttribute('data-loaded')).toBe('true');
      expect(screen.queryByTestId(`book-${guestBook!.hash}`)).not.toBeNull();
    });

    // While unavailable: private access is stopped, AI cache is cleared, PC book is isolated/inaccessible,
    // and guest book + highlights remain 100% accessible.
    expect(getActiveWebAccountId()).toBeNull();
    expect(screen.queryByTestId(`book-${pcBook!.hash}`)).toBeNull();
    expect(await service.isBookAvailable(pcBook!)).toBe(false);
    await expect(service.loadBookContent(pcBook!)).rejects.toThrow();
    expect(await aiStore.getConversations(pcBook!.hash)).toEqual([]);
    const guestConfigWhileUnavailable = await service.loadBookConfig(guestBook!, settings);
    expect(guestConfigWhileUnavailable.booknotes?.[0]?.note).toBe('Guest note');

    // Recover as Account A -> Account A regains access to their PC book and highlight!
    act(() => {
      (shell as unknown as { scope: typeof scopeA }).scope = scopeA;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-A',
        user: { accountId: 'account-A' },
      };
      snapshot.webView = { viewKey: 'view-A', scope: scopeA };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => expect(screen.queryByTestId(`book-${pcBook!.hash}`)).not.toBeNull());
    const recoveredPcConfig = await service.loadBookConfig(pcBook!, settings);
    expect(recoveredPcConfig.booknotes?.[0]?.note).toBe('Account A private note');
  });

  it('prevents cross-user leakage when guest imports the same EPUB hash while signed out, and restores Account A private copy on re-sign-in', async () => {
    const settings = await service.loadSettings();
    setActiveWebAccountId('account-A');

    const accountBooks: Book[] = [];
    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), accountBooks, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(accountBooks);
    await service.saveBookConfig(
      pcBook!,
      {
        ...(await service.loadBookConfig(pcBook!, settings)),
        booknotes: [
          {
            id: 'secret-note',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            text: 'Secret',
            note: 'Account A secret highlight',
            createdAt: 500,
            updatedAt: 500,
          },
        ],
        updatedAt: 500,
      },
      settings,
    );

    // Detach session (Account A's NimiPrivate remains isolated on disk).
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    expect(getActiveWebAccountId()).toBeNull();

    // Guest imports the exact same file locally -> lands in Readest/Books/<hash>/ with ZERO leaked notes!
    const guestBooks = await service.loadLibraryBooks();
    expect(guestBooks).toEqual([]);
    const guestCopy = await service.importBook(loadFixtureFile('repro-3688.epub'), guestBooks);
    expect(guestCopy!.hash).toBe(pcBook!.hash);
    expect(guestCopy!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(guestBooks);
    const guestConfig = await service.loadBookConfig(guestCopy!, settings);
    expect(guestConfig.booknotes ?? []).toEqual([]);

    // Account A signs back in -> Account A's private copy takes precedence on Account A's shelf!
    useLibraryStore.getState().setLibrary(guestBooks);
    setActiveWebAccountId('account-A');
    await hydrateActiveWebAccountLibrary('account-A');
    const shelfA = useLibraryStore.getState().library;
    const activeA = shelfA.find((b) => b.hash === pcBook!.hash)!;
    expect(activeA.nimiAccountId).toBe('account-A');
    expect((await service.loadBookConfig(activeA, settings)).booknotes?.[0]?.note).toBe(
      'Account A secret highlight',
    );
  });

  it('isolates Account A and Account B across switches and revocation, and deletes ONLY Account A on explicit targeted clear', async () => {
    const settings = await service.loadSettings();
    const guestBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestBooks);
    await service.saveLibraryBooks(guestBooks);
    await service.saveBookConfig(
      guestBook!,
      {
        ...(await service.loadBookConfig(guestBook!, settings)),
        location: 'epubcfi(/6/4!/4/6/1:0)',
        progress: [8, 20],
        booknotes: [
          {
            id: 'guest-rev-hl',
            type: 'annotation',
            cfi: 'epubcfi(/6/4!/4/6/1:0)',
            text: 'Keep me forever',
            note: 'Survives revocation and switch',
            createdAt: 300,
            updatedAt: 300,
          },
        ],
        updatedAt: 300,
      },
      settings,
    );
    localStorage.setItem(
      `readest:notebook-recovery:anonymous-profile:${guestBook!.hash}`,
      '{"version":1}',
    );

    // Account A signs in and imports a private PC book with highlight + TTS cache + scoped notebook recovery.
    const scopeA = { signal: new AbortController().signal, viewKey: 'conn-A' };
    const { shell, snapshot } = createMockShell({
      identity: { status: 'signed-in', viewKey: 'id-A', user: { accountId: 'account-A' } },
      webView: { viewKey: 'view-A', scope: scopeA },
    });
    shellMocks.shell = shell;

    render(
      <NimiReaderSession>
        <RealLibraryProbe service={service} />
      </NimiReaderSession>,
    );
    await waitFor(() => expect(getActiveWebAccountId()).toBe('account-A'));

    const pcBookA = await service.importBook(
      loadFixtureFile('repro-3688.epub'),
      [...useLibraryStore.getState().library],
      { nimiAccountId: 'account-A' },
    );
    await useLibraryStore.getState().updateBooks(envConfig, [pcBookA!]);
    await service.saveBookConfig(
      pcBookA!,
      {
        ...(await service.loadBookConfig(pcBookA!, settings)),
        booknotes: [
          {
            id: 'hl-A',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            text: 'A text',
            note: 'Account A secret note',
            createdAt: 300,
            updatedAt: 300,
          },
        ],
        updatedAt: 300,
      },
      settings,
    );
    await service.writeFile(`tts-cache/${pcBookA!.hash}/chunk.mp3`, 'Cache', 'audio');
    localStorage.setItem(
      `readest:notebook-recovery:${encodeURIComponent('anonymous-profile:nimi:account-A')}:${pcBookA!.hash}`,
      '{"version":1}',
    );
    await aiStore.saveConversation({
      id: 'conv-switch-A',
      bookHash: pcBookA!.hash,
      title: 'Account A Chat',
      createdAt: 300,
      updatedAt: 300,
    });

    // Switch live from Account A to Account B.
    const scopeB = { signal: new AbortController().signal, viewKey: 'conn-B' };
    act(() => {
      (shell as unknown as { scope: typeof scopeB }).scope = scopeB;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-B',
        user: { accountId: 'account-B' },
      };
      snapshot.webView = { viewKey: 'view-B', scope: scopeB };
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'session-changed' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => {
      expect(getActiveWebAccountId()).toBe('account-B');
      expect(screen.queryByTestId('library-probe')?.getAttribute('data-loaded')).toBe('true');
      expect(screen.queryByTestId(`book-${guestBook!.hash}`)).not.toBeNull();
    });

    // Account B CANNOT see or read Account A's private PC book or AI chat,
    // while Account A's isolated files stay safely preserved on disk for Account A!
    expect(screen.queryByTestId(`book-${pcBookA!.hash}`)).toBeNull();
    expect(await service.isBookAvailable(pcBookA!)).toBe(false);
    await expect(service.loadBookContent(pcBookA!)).rejects.toThrow();
    await expect(
      service.fs.readFile(
        `Readest/NimiPrivate/account-A/Books/${pcBookA!.hash}/config.json`,
        'None',
        'text',
      ),
    ).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);
    expect(await aiStore.getConversations(pcBookA!.hash)).toEqual([]);
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcBookA!.hash}/`)),
    ).toBe(true);

    // Account B imports its own private PC book + note, then hits revocation.
    const pcBookB = await service.importBook(
      loadFixtureFile('repro-4379.epub'),
      [...useLibraryStore.getState().library],
      { nimiAccountId: 'account-B' },
    );
    await useLibraryStore.getState().updateBooks(envConfig, [pcBookB!]);
    await service.saveBookConfig(
      pcBookB!,
      {
        ...(await service.loadBookConfig(pcBookB!, settings)),
        booknotes: [
          {
            id: 'hl-B',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            text: 'B text',
            note: 'Account B private note',
            createdAt: 400,
            updatedAt: 400,
          },
        ],
        updatedAt: 400,
      },
      settings,
    );

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.pendingRevocation = true;
      snapshot.webView = null;
      shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }));
    });

    expect(screen.queryByTestId('library-probe')).toBeNull();
    expect(getActiveWebAccountId()).toBeNull();
    // Revocation stops access without wiping persisted isolated account folders or device books.
    const afterRevokeBooks = await service.loadLibraryBooks();
    expect(afterRevokeBooks.map((b) => b.hash)).toEqual([guestBook!.hash]);
    expect(
      (await service.loadBookConfig(afterRevokeBooks[0]!, settings)).booknotes?.[0]?.note,
    ).toBe('Survives revocation and switch');

    // Account A signs back in -> recovers pcBookA + note, CANNOT see pcBookB.
    setActiveWebAccountId('account-A');
    const signedInAgainA = await service.loadLibraryBooks();
    expect(signedInAgainA.map((b) => b.hash).sort()).toEqual(
      [guestBook!.hash, pcBookA!.hash].sort(),
    );
    expect((await service.loadBookConfig(pcBookA!, settings)).booknotes?.[0]?.note).toBe(
      'Account A secret note',
    );
    expect(await service.isBookAvailable(pcBookB!)).toBe(false);

    // Account A explicitly triggers "Clear this device's account copies":
    // deletes ONLY Readest/NimiPrivate/account-A, preserving Readest/Books AND Readest/NimiPrivate/account-B!
    const removedHashes = await clearCurrentAccountLocalLibrary('account-A');
    expect(removedHashes).toContain(pcBookA!.hash);
    const pathsAfterExplicitClearA = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(
      pathsAfterExplicitClearA.some((p) => p.startsWith('Readest/NimiPrivate/account-A')),
    ).toBe(false);
    expect(
      pathsAfterExplicitClearA.some((p) => p.startsWith(`Cache/tts-cache/${pcBookA!.hash}`)),
    ).toBe(false);
    expect(
      localStorage.getItem(
        `readest:notebook-recovery:${encodeURIComponent('anonymous-profile:nimi:account-A')}:${pcBookA!.hash}`,
      ),
    ).toBeNull();
    expect(
      localStorage.getItem(`readest:notebook-recovery:anonymous-profile:${guestBook!.hash}`),
    ).toBe('{"version":1}');
    expect(
      pathsAfterExplicitClearA.some((p) => p.startsWith(`Readest/Books/${guestBook!.hash}/`)),
    ).toBe(true);
    expect(
      pathsAfterExplicitClearA.some((p) =>
        p.startsWith(`Readest/NimiPrivate/account-B/Books/${pcBookB!.hash}/`),
      ),
    ).toBe(true);

    // Account A's live shelf now shows only the device book; Account B still recovers pcBookB + note intact!
    expect(useLibraryStore.getState().library.map((b) => b.hash)).toEqual([guestBook!.hash]);
    setActiveWebAccountId('account-B');
    const signedInAgainB = await service.loadLibraryBooks();
    expect(signedInAgainB.map((b) => b.hash).sort()).toEqual(
      [guestBook!.hash, pcBookB!.hash].sort(),
    );
    expect((await service.loadBookConfig(pcBookB!, settings)).booknotes?.[0]?.note).toBe(
      'Account B private note',
    );
  });

  it.each([
    'conversations',
    'translations',
  ])('blocks access after a failed %s clear until cleanup succeeds', async (store) => {
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    setActiveWebAccountId('account-A');
    await aiStore.saveConversation({
      id: 'conv-A',
      bookHash: 'same-book',
      title: 'Private chat',
      createdAt: 1,
      updatedAt: 1,
    });
    await storeInCache('passage', 'private translation', 'en', 'zh', 'custom:nimi');
    idbHarness.failNextClear(store);
    await expect(
      clearPrivateReadestState({ web: true, persistedScope: 'caches-only' }),
    ).rejects.toThrow('Cache clear failed');
    expect(getActiveWebAccountId()).toBeNull();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-A');
    const db = store === 'translations' ? 'TranslationCache' : 'readest-ai';
    expect(idbHarness.dumpPaths(db, store)).toHaveLength(1);
    // A lookup from the departing workspace can finish after memory was cleared
    // but before IndexedDB commits the deletion.
    const staleReads = Promise.all([
      aiStore.getConversations('same-book'),
      getFromCache('passage', 'en', 'zh', 'custom:nimi'),
    ]);
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    await staleReads;
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(idbHarness.dumpPaths(db, store)).toEqual([]);
    expect(await aiStore.getConversations('same-book')).toEqual([]);
    expect(await getFromCache('passage', 'en', 'zh', 'custom:nimi')).toBeNull();
  });

  it.each([
    'during cleanup',
    'after switching',
  ])('discards chat history returned %s for the same book', async (timing) => {
    setActiveWebAccountId('account-A');
    await aiStore.saveConversation({
      id: 'chat-A',
      bookHash: 'shared',
      title: 'Private chat',
      createdAt: 1,
      updatedAt: 1,
    });
    await aiStore.saveMessage({
      id: 'message-A',
      conversationId: 'chat-A',
      role: 'user',
      content: 'Private message',
      createdAt: 1,
    });
    const gate = Promise.withResolvers<void>();
    const getConversations = aiStore.getConversations.bind(aiStore);
    const getMessages = aiStore.getMessages.bind(aiStore);
    const conversations = vi
      .spyOn(aiStore, 'getConversations')
      .mockImplementationOnce(async (hash) => {
        const data = await getConversations(hash);
        await gate.promise;
        return data;
      });
    const messages = vi.spyOn(aiStore, 'getMessages').mockImplementationOnce(async (id) => {
      const data = await getMessages(id);
      await gate.promise;
      return data;
    });
    const chat = useAIChatStore.getState();
    const reads = Promise.all([
      chat.loadConversations('shared'),
      chat.setActiveConversation('chat-A'),
    ]);
    const clearing = clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    if (timing === 'during cleanup') gate.resolve();
    await clearing;
    setActiveWebAccountId('account-B');
    gate.resolve();
    await reads;
    conversations.mockRestore();
    messages.mockRestore();
    expect(await aiStore.getConversations('shared')).toEqual([]);
    expect(await aiStore.getMessages('chat-A')).toEqual([]);
    await useAIChatStore.getState().loadConversations('shared');
    expect(useAIChatStore.getState()).toMatchObject({
      conversations: [],
      messages: [],
      activeConversationId: null,
      isLoadingHistory: false,
    });
  });

  it('keeps the new chat intact when old message loads fail or saves finish after an explicit clear', async () => {
    setActiveWebAccountId('account-A');
    const chat = useAIChatStore.getState();
    const id = await chat.createConversation('shared', 'Old chat');
    const load = Promise.withResolvers<never>();
    const save = Promise.withResolvers<void>();
    const reads = vi.spyOn(aiStore, 'getMessages').mockReturnValueOnce(load.promise);
    const writes = vi.spyOn(aiStore, 'saveMessage').mockReturnValueOnce(save.promise);
    const pending = Promise.all([
      chat.setActiveConversation(id),
      chat.addMessage({ conversationId: id, role: 'user', content: 'Old message' }),
    ]);
    await clearCurrentAccountLocalLibrary('account-A');
    const newId = await useAIChatStore.getState().createConversation('shared', 'New chat');
    load.reject(new Error('Old request aborted'));
    save.resolve();
    await pending;
    reads.mockRestore();
    writes.mockRestore();
    expect(useAIChatStore.getState()).toMatchObject({
      conversations: [{ id: newId, title: 'New chat' }],
      messages: [],
      activeConversationId: newId,
    });
  });

  it('preserves both shelves and their annotations on a device re-import behind a private copy', async () => {
    const settings = await service.loadSettings();
    const file = loadFixtureFile('repro-3688.epub');
    const saveNote = async (book: Book, note: string) => {
      await service.saveBookConfig(
        book,
        {
          ...(await service.loadBookConfig(book, settings)),
          booknotes: [
            {
              id: note,
              type: 'annotation',
              note,
              cfi: 'epubcfi(/6/2!/4/4/1:0)',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        settings,
      );
    };
    setActiveWebAccountId('account-A');
    const privateShelf: Book[] = [];
    const privateBook = await service.importBook(file, privateShelf, {
      nimiAccountId: 'account-A',
    });
    privateBook!.groupId = 'private-group';
    await service.saveLibraryBooks(privateShelf);
    await saveNote(privateBook!, 'private');

    setActiveWebAccountId(null);
    const deviceShelf: Book[] = [];
    const deviceBook = await service.importBook(file, deviceShelf);
    const deviceMetadata = {
      readingStatus: 'finished',
      groupId: 'device-group',
      groupName: 'Device',
      progress: [12, 12],
      title: 'Device title',
      tags: ['device-tag'],
      createdAt: 5,
      updatedAt: 6,
    };
    Object.assign(deviceBook!, deviceMetadata);
    await service.saveLibraryBooks(deviceShelf);
    await saveNote(deviceBook!, 'device');

    setActiveWebAccountId('account-A');
    const books = await service.loadLibraryBooks();
    await ingestFile(
      { file, books, groupId: 'local-target' },
      { appService: service, settings, isLoggedIn: false },
    );
    await service.saveLibraryBooks(books);
    const [active] = await service.loadLibraryBooks();
    expect((await service.loadBookConfig(active!, settings)).booknotes?.[0]?.note).toBe('private');
    expect.soft(active).toMatchObject({ nimiAccountId: 'account-A', groupId: 'private-group' });
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    const [device] = await service.loadLibraryBooks();
    expect((await service.loadBookConfig(device!, settings)).booknotes?.[0]?.note).toBe('device');
    expect(device).toMatchObject(deviceMetadata);
  });

  it('preserves Account A private annotations without leaking to Guest or Account B when the same EPUB is re-imported locally', async () => {
    const settings = await service.loadSettings();

    // 1. Account A imports book X from PC library and adds private highlight "Secret Note".
    setActiveWebAccountId('account-A');
    const shelfA: Book[] = [];
    const pcCopy = await service.importBook(loadFixtureFile('repro-3688.epub'), shelfA, {
      nimiAccountId: 'account-A',
    });
    expect(pcCopy).not.toBeNull();
    expect(pcCopy!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(shelfA);
    await service.saveBookConfig(
      pcCopy!,
      {
        ...(await service.loadBookConfig(pcCopy!, settings)),
        location: 'epubcfi(/6/2!/4/4/1:0)',
        progress: [5, 12],
        booknotes: [
          {
            id: 'secret-hl',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/4/1:0)',
            text: 'Private passage',
            note: 'Secret Note',
            createdAt: 900,
            updatedAt: 900,
          },
        ],
        updatedAt: 900,
      },
      settings,
    );

    // 2. While signed in as Account A, user imports the exact same EPUB from local disk (!nimiAccountId).
    //    Must write clean device copy to Readest/Books/<hash> WITHOUT deleting or mutating NimiPrivate/<A>!
    const localReimport = await service.importBook(loadFixtureFile('repro-3688.epub'), shelfA);
    expect(localReimport).not.toBeNull();
    expect(localReimport!.hash).toBe(pcCopy!.hash);
    expect(localReimport!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(shelfA);

    // Both isolated namespaces exist cleanly on disk.
    const paths = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(paths.some((p) => p.startsWith(`Readest/Books/${pcCopy!.hash}/`))).toBe(true);
    expect(
      paths.some((p) => p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcCopy!.hash}/`)),
    ).toBe(true);

    // 3. While signed in as Account A (including after reload), Account A keeps "Secret Note" 100% intact!
    const reloadedSignedInA = await service.loadLibraryBooks();
    expect(reloadedSignedInA).toHaveLength(1);
    expect(reloadedSignedInA[0]!.nimiAccountId).toBe('account-A');
    const activeConfigA = await service.loadBookConfig(reloadedSignedInA[0]!, settings);
    expect(activeConfigA.progress).toEqual([5, 12]);
    expect(activeConfigA.booknotes?.find((n) => n.id === 'secret-hl')?.note).toBe('Secret Note');

    // 4. Account A signs out -> Guest sees ONLY the clean local device book in Readest/Books/<hash> (ZERO leak!).
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    const guestLibrary = await service.loadLibraryBooks();
    expect(guestLibrary).toHaveLength(1);
    expect(guestLibrary[0]!.hash).toBe(pcCopy!.hash);
    expect(guestLibrary[0]!.nimiAccountId).toBeUndefined();
    expect((await service.loadBookContent(guestLibrary[0]!)).file.size).toBeGreaterThan(0);
    const guestConfig = await service.loadBookConfig(guestLibrary[0]!, settings);
    expect(guestConfig.booknotes ?? []).toEqual([]);

    // 5. Account B signs in -> Account B ALSO sees ONLY the clean local device copy (ZERO leak!).
    setActiveWebAccountId('account-B');
    const libraryB = await service.loadLibraryBooks();
    expect(libraryB).toHaveLength(1);
    expect(libraryB[0]!.nimiAccountId).toBeUndefined();
    expect((await service.loadBookConfig(libraryB[0]!, settings)).booknotes ?? []).toEqual([]);

    // 6. Account A signs back in -> Account A STILL has "Secret Note" 100% intact!
    setActiveWebAccountId('account-A');
    const libraryAAgain = await service.loadLibraryBooks();
    expect(libraryAAgain).toHaveLength(1);
    expect(libraryAAgain[0]!.nimiAccountId).toBe('account-A');
    expect((await service.loadBookConfig(libraryAAgain[0]!, settings)).booknotes?.[0]?.note).toBe(
      'Secret Note',
    );

    // 7. Account A explicitly clears its device account copies -> cleanly falls back to the local device copy!
    await clearCurrentAccountLocalLibrary('account-A');
    const fallbackA = await service.loadLibraryBooks();
    expect(fallbackA).toHaveLength(1);
    expect(fallbackA[0]!.hash).toBe(pcCopy!.hash);
    expect(fallbackA[0]!.nimiAccountId).toBeUndefined();
    expect((await service.loadBookConfig(fallbackA[0]!, settings)).booknotes ?? []).toEqual([]);
  });

  it('preserves pre-migration untagged browser books losslessly on sign-in -> PC re-import of same hash -> sign-out', async () => {
    const settings = await service.loadSettings();

    // Seed a legacy pre-migration browser library directly under Readest/Books (no nimiAccountId field anywhere).
    const preMigrationBooks: Book[] = [];
    const legacyBook = await service.importBook(
      loadFixtureFile('repro-3683.epub'),
      preMigrationBooks,
    );
    expect(legacyBook).not.toBeNull();
    const rawLegacyRecord = {
      hash: legacyBook!.hash,
      metaHash: legacyBook!.metaHash,
      format: legacyBook!.format,
      title: legacyBook!.title,
      sourceTitle: legacyBook!.sourceTitle,
      author: legacyBook!.author,
      createdAt: legacyBook!.createdAt,
      updatedAt: legacyBook!.updatedAt,
      progress: [11, 40] as [number, number],
    };
    await service.writeFile('library.json', 'Books', JSON.stringify([rawLegacyRecord]));
    await service.writeFile('library.json.bak', 'Books', JSON.stringify([rawLegacyRecord]));
    await service.saveBookConfig(
      legacyBook!,
      {
        ...(await service.loadBookConfig(legacyBook!, settings)),
        location: 'epubcfi(/6/4!/4/4/1:0)',
        progress: [11, 40],
        booknotes: [
          {
            id: 'legacy-hl-1',
            type: 'annotation',
            cfi: 'epubcfi(/6/4!/4/4/1:0)',
            text: 'Pre-migration highlight',
            note: 'Must never be lost',
            createdAt: 50,
            updatedAt: 50,
          },
        ],
        updatedAt: 50,
      },
      settings,
    );

    // Sign in as Account A and re-import the exact same EPUB from PC library -> device book stays device-owned.
    setActiveWebAccountId('account-A');
    const loadedSignedIn = await service.loadLibraryBooks();
    expect(loadedSignedIn).toHaveLength(1);
    expect(loadedSignedIn[0]!.nimiAccountId).toBeUndefined();

    const reimported = await service.importBook(
      loadFixtureFile('repro-3683.epub'),
      loadedSignedIn,
      { nimiAccountId: 'account-A' },
    );
    expect(reimported!.hash).toBe(legacyBook!.hash);
    expect(reimported!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(loadedSignedIn);

    // Sign out -> pre-migration book + highlights + progress stay 100% intact!
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });

    const reloaded = await service.loadLibraryBooks();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]!.hash).toBe(legacyBook!.hash);
    expect(reloaded[0]!.progress).toEqual([11, 40]);
    const reloadedConfig = await service.loadBookConfig(reloaded[0]!, settings);
    expect(reloadedConfig.booknotes?.[0]?.note).toBe('Must never be lost');
    expect((await service.loadBookContent(reloaded[0]!)).file.size).toBeGreaterThan(0);
  });

  it('does not auto-merge or delete a device book when Account A imports a PC book with the same metaHash', async () => {
    const settings = await service.loadSettings();

    const library: Book[] = [];
    const deviceBook = await service.importBook(loadFixtureFile('repro-3683.epub'), library);
    const probeBooks: Book[] = [];
    const probePc = await service.importBook(loadFixtureFile('repro-3688.epub'), probeBooks);
    const sharedMetaHash = probePc!.metaHash!;
    await service.deleteDir(probePc!.hash, 'Books', true);

    deviceBook!.metaHash = sharedMetaHash;
    await service.saveLibraryBooks([deviceBook!], { replace: true });
    await service.saveBookConfig(
      deviceBook!,
      {
        ...(await service.loadBookConfig(deviceBook!, settings)),
        booknotes: [
          {
            id: 'device-meta-hl',
            type: 'annotation',
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            text: 'Device edition text',
            note: 'Keep device edition untouched',
            createdAt: 400,
            updatedAt: 400,
          },
        ],
        updatedAt: 400,
      },
      settings,
    );

    setActiveWebAccountId('account-A');
    const signedInLibrary = await service.loadLibraryBooks();
    const pcImported = await service.importBook(
      loadFixtureFile('repro-3688.epub'),
      signedInLibrary,
      { nimiAccountId: 'account-A' },
    );
    expect(pcImported!.hash).not.toBe(deviceBook!.hash);
    expect(pcImported!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(signedInLibrary);

    const deviceRow = signedInLibrary.find((b) => b.hash === deviceBook!.hash);
    expect(deviceRow?.deletedAt).toBeFalsy();
    expect(deviceRow?.nimiAccountId).toBeUndefined();

    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    const afterSignOut = await service.loadLibraryBooks();
    expect(afterSignOut.filter((b) => !b.deletedAt).map((b) => b.hash)).toEqual([deviceBook!.hash]);
    const deviceConfig = await service.loadBookConfig(afterSignOut[0]!, settings);
    expect(deviceConfig.booknotes?.[0]?.note).toBe('Keep device edition untouched');
  });

  it('isolates Account A private PC books on cold reload when Account B signs in while clearing shared AI caches and preserving Account A files on disk', async () => {
    const settings = await service.loadSettings();

    const deviceBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), deviceBooks);
    await service.saveLibraryBooks(deviceBooks);
    await service.saveBookConfig(
      guestBook!,
      {
        ...(await service.loadBookConfig(guestBook!, settings)),
        progress: [6, 20],
        booknotes: [
          {
            id: 'cold-guest-hl',
            type: 'annotation',
            cfi: 'epubcfi(/6/4!/4/2/1:0)',
            text: 'Cold reload guest highlight',
            note: 'Preserved across cold switch',
            createdAt: 600,
            updatedAt: 600,
          },
        ],
        updatedAt: 600,
      },
      settings,
    );

    setActiveWebAccountId('account-A');
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, 'account-A');
    const signedInA = await service.loadLibraryBooks();
    const pcBookA = await service.importBook(loadFixtureFile('repro-3688.epub'), signedInA, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(signedInA);
    await aiStore.saveConversation({
      id: 'cold-conv-A',
      bookHash: pcBookA!.hash,
      title: 'Cold Account A Chat',
      createdAt: 600,
      updatedAt: 600,
    });

    // Simulate cold page reload where identity starts in 'checking', then resolves as Account B.
    setActiveWebAccountId(null);
    useLibraryStore.setState(useLibraryStore.getInitialState(), true);
    const { shell, snapshot } = createMockShell({
      identity: { status: 'checking' },
      webView: null,
    });
    shellMocks.shell = shell;

    render(
      <NimiReaderSession>
        <RealLibraryProbe service={service} />
      </NimiReaderSession>,
    );

    expect(screen.queryByTestId('library-probe')).toBeNull();

    const scopeB = { signal: new AbortController().signal, viewKey: 'conn-B' };
    act(() => {
      (shell as unknown as { scope: typeof scopeB }).scope = scopeB;
      snapshot.identity = {
        status: 'signed-in',
        viewKey: 'id-B',
        user: { accountId: 'account-B' },
      };
      snapshot.webView = { viewKey: 'view-B', scope: scopeB };
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });

    await waitFor(() => {
      expect(getActiveWebAccountId()).toBe('account-B');
      expect(screen.queryByTestId('library-probe')?.getAttribute('data-loaded')).toBe('true');
      expect(screen.queryByTestId(`book-${guestBook!.hash}`)).not.toBeNull();
    });

    expect(screen.queryByTestId(`book-${pcBookA!.hash}`)).toBeNull();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBe('account-B');
    expect(idbHarness.dumpPaths('readest-ai', 'conversations')).toEqual([]);
    // Account A's isolated private files stay preserved on disk (inaccessible to Account B).
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/NimiPrivate/account-A/')),
    ).toBe(true);
    expect(await service.isBookAvailable(pcBookA!)).toBe(false);

    const guestConfig = await service.loadBookConfig(guestBook!, settings);
    expect(guestConfig.progress).toEqual([6, 20]);
    expect(guestConfig.booknotes?.[0]?.note).toBe('Preserved across cold switch');
  });

  it('fails closed when a private PC import races with sign-out or mid-flight writeFile, and keeps Desktop carrier untouched', async () => {
    // 1. Fail closed when session already signed out before saving a PC book.
    setActiveWebAccountId(null);
    await expect(
      service.importBook(loadFixtureFile('repro-3688.epub'), [], { nimiAccountId: 'account-A' }),
    ).rejects.toThrow('Nimi session changed');
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/Books/') && !p.endsWith('library.json')),
    ).toBe(false);

    // 2. Mid-flight sign-out between createDir and writeFile inside importBook aborts cleanly.
    setActiveWebAccountId('account-A');
    const realCreateDir = service.fs.createDir.bind(service.fs);
    const createDirSpy = vi
      .spyOn(service.fs, 'createDir')
      .mockImplementationOnce(async (...args) => {
        await realCreateDir(...args);
        setActiveWebAccountId(null);
        await clearWebPrivateLibraryFiles({ onlyAccountId: 'account-A' });
      });

    await expect(
      service.importBook(loadFixtureFile('repro-3688.epub'), [], { nimiAccountId: 'account-A' }),
    ).rejects.toThrow('Nimi session changed');
    createDirSpy.mockRestore();

    // 3. Late writeFile targeting Readest/NimiPrivate/<A> after sign-out rejects cleanly.
    setActiveWebAccountId('account-A');
    let releaseBytes!: (buf: ArrayBuffer) => void;
    const delayedFile = new File(['secret'], 'late.epub');
    vi.spyOn(delayedFile, 'arrayBuffer').mockImplementation(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          releaseBytes = resolve;
        }),
    );

    const lateWritePromise = service.fs.writeFile(
      'Readest/NimiPrivate/account-A/Books/late-hash/late.epub',
      'None',
      delayedFile,
    );
    setActiveWebAccountId(null);
    releaseBytes(new TextEncoder().encode('secret bytes').buffer);
    await expect(lateWritePromise).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);

    // 4. Desktop carrier library stays untouched when clearing in-memory account caches.
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'desktop');
    const desktopBooks: Book[] = [];
    const desktopBook = await service.importBook(loadFixtureFile('repro-3683.epub'), desktopBooks);
    await service.saveLibraryBooks(desktopBooks);
    useLibraryStore.getState().setLibrary(desktopBooks);
    useAIChatStore.setState({ currentBookHash: desktopBook!.hash, activeConversationId: 'conv-d' });

    await clearPrivateReadestState({ web: false, persistedScope: 'none' });
    expect(useAIChatStore.getState().currentBookHash).toBeNull();
    expect(useLibraryStore.getState().library.map((b) => b.hash)).toEqual([desktopBook!.hash]);
  });

  it('does not let a soft-deleted device tombstone hijack a private PC library import into public Readest/Books', async () => {
    const settings = await service.loadSettings();

    const guestBooks: Book[] = [];
    const deviceBook = await service.importBook(loadFixtureFile('repro-3688.epub'), guestBooks);
    await service.saveBookConfig(
      deviceBook!,
      {
        ...(await service.loadBookConfig(deviceBook!, settings)),
        booknotes: [
          {
            id: 'old-device-hl',
            type: 'annotation',
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            text: 'Old device text',
            note: 'Old deleted device note',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        updatedAt: 100,
      },
      settings,
    );
    await service.deleteBook(deviceBook!, 'both');
    deviceBook!.deletedAt = 1234;
    await service.saveLibraryBooks([deviceBook!]);

    setActiveWebAccountId('account-A');
    const loadedSignedIn = await service.loadLibraryBooks();
    const pcImport = await service.importBook(loadFixtureFile('repro-3688.epub'), loadedSignedIn, {
      nimiAccountId: 'account-A',
    });
    expect(pcImport!.hash).toBe(deviceBook!.hash);
    expect(pcImport!.nimiAccountId).toBe('account-A');
    expect(pcImport!.deletedAt).toBeNull();
    await service.saveLibraryBooks(loadedSignedIn);

    const paths = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(
      paths.some((p) => p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcImport!.hash}/`)),
    ).toBe(true);
    expect(
      paths.some((p) => p.startsWith(`Readest/Books/${pcImport!.hash}/`) && p.endsWith('.epub')),
    ).toBe(false);
    expect((await service.loadBookConfig(pcImport!, settings)).booknotes ?? []).toEqual([]);

    // Sign out -> device library stays soft-deleted (not resurrected publicly!), while Account A keeps its private copy.
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    const afterSignOut = await service.loadLibraryBooks();
    expect(afterSignOut.filter((b) => !b.deletedAt)).toEqual([]);
    expect(afterSignOut.find((b) => b.hash === deviceBook!.hash)?.deletedAt).toBe(1234);
  });

  it('hydrates Account A private books when recovery arrives while remounted library load is still in flight, and respects explicit deletion', async () => {
    const guestBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestBooks);
    await service.saveLibraryBooks(guestBooks);

    setActiveWebAccountId('account-A');
    const signedInBooks = await service.loadLibraryBooks();
    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), signedInBooks, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(signedInBooks);

    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    expect(useLibraryStore.getState().libraryLoaded).toBe(false);

    setActiveWebAccountId('account-A');
    await hydrateActiveWebAccountLibrary('account-A');
    useLibraryStore.getState().setLibrary([guestBook!]);

    await waitFor(() =>
      expect(
        useLibraryStore
          .getState()
          .library.map((b) => b.hash)
          .sort(),
      ).toEqual([guestBook!.hash, pcBook!.hash].sort()),
    );

    // Explicit deletion of Account A's private book stays deleted on reload.
    await service.deleteBook(pcBook!, 'both');
    pcBook!.deletedAt = Date.now();
    await service.saveLibraryBooks([guestBook!, pcBook!]);
    const reloaded = await service.loadLibraryBooks();
    expect(reloaded.filter((b) => !b.deletedAt).map((b) => b.hash)).toEqual([guestBook!.hash]);
  });

  it('strips leaked account rows only for the targeted account during explicit clear without touching device rows or other accounts', async () => {
    const guestBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestBooks);
    await service.saveLibraryBooks(guestBooks);

    const leakedA: Book = {
      hash: 'leaked-A',
      format: 'EPUB',
      title: 'Leaked A',
      author: 'A',
      createdAt: 1,
      updatedAt: 1,
      nimiAccountId: 'account-A',
    };
    const leakedB: Book = {
      hash: 'leaked-B',
      format: 'EPUB',
      title: 'Leaked B',
      author: 'B',
      createdAt: 1,
      updatedAt: 1,
      nimiAccountId: 'account-B',
    };
    await service.writeFile(
      'library.json',
      'Books',
      JSON.stringify([guestBook!, leakedA, leakedB]),
    );
    await service.writeFile(
      'library.json.bak',
      'Books',
      JSON.stringify([guestBook!, leakedA, leakedB]),
    );

    await clearWebPrivateLibraryFiles({ onlyAccountId: 'account-A' });

    const rawLibrary = JSON.parse(
      (await service.readFile('library.json', 'Books', 'text')) as string,
    ) as Book[];
    expect(rawLibrary.map((b) => b.hash)).toEqual([guestBook!.hash, 'leaked-B']);
  });

  it('preserves Account B scoped notebook recovery keys and Guest unscoped keys when Account A clears copies (including when loadLibraryBooks fails)', async () => {
    // Both Account A and Account B own private copies of the exact same EPUB hash.
    setActiveWebAccountId('account-A');
    const shelfA: Book[] = [];
    const pcBookA = await service.importBook(loadFixtureFile('repro-3688.epub'), shelfA, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(shelfA);

    setActiveWebAccountId('account-B');
    const shelfB: Book[] = [];
    const pcBookB = await service.importBook(loadFixtureFile('repro-3688.epub'), shelfB, {
      nimiAccountId: 'account-B',
    });
    expect(pcBookB!.hash).toBe(pcBookA!.hash);
    await service.saveLibraryBooks(shelfB);

    const sharedHash = pcBookA!.hash;
    const keyA = `readest:notebook-recovery:${encodeURIComponent('anonymous-profile:nimi:account-A')}:${sharedHash}`;
    const keyB = `readest:notebook-recovery:${encodeURIComponent('anonymous-profile:nimi:account-B')}:${sharedHash}`;
    const guestKey = `readest:notebook-recovery:anonymous-profile:${sharedHash}`;

    // 1. Normal reload: Account A clears its copies -> removes Account A's key, preserves Account B's key!
    localStorage.setItem(keyA, '{"version":1,"content":"A"}');
    localStorage.setItem(keyB, '{"version":1,"content":"B"}');
    setActiveWebAccountId('account-A');
    await clearCurrentAccountLocalLibrary('account-A');
    expect(localStorage.getItem(keyA)).toBeNull();
    expect(localStorage.getItem(keyB)).toBe('{"version":1,"content":"B"}');

    // 2. When loadLibraryBooks() fails during clear -> removes Account A's scoped key,
    //    preserves BOTH Account B's scoped key AND Guest's unscoped key!
    const shelfA2: Book[] = [];
    await service.importBook(loadFixtureFile('repro-3688.epub'), shelfA2, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(shelfA2);
    localStorage.setItem(keyA, '{"version":1,"content":"A2"}');
    localStorage.setItem(keyB, '{"version":1,"content":"B"}');
    localStorage.setItem(guestKey, '{"version":1,"content":"Guest"}');

    const loadSpy = vi
      .spyOn(WebAppService.prototype, 'loadLibraryBooks')
      .mockRejectedValueOnce(new Error('transient IDB read failure'));
    await clearCurrentAccountLocalLibrary('account-A');
    loadSpy.mockRestore();

    expect(localStorage.getItem(keyA)).toBeNull();
    expect(localStorage.getItem(keyB)).toBe('{"version":1,"content":"B"}');
    expect(localStorage.getItem(guestKey)).toBe('{"version":1,"content":"Guest"}');
  });
});
