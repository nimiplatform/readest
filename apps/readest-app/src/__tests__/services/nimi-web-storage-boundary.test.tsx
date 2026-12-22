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
import {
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

describe('Nimi Web real IndexedDB storage ownership & session boundaries', () => {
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

  it('preserves guest/device books, highlights, notes, and reading progress across sign-in, PC library import, sign-out, and reload while purging Account A private state', async () => {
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
    localStorage.setItem(
      `readest:notebook-recovery:anonymous-profile:${guestBook!.hash}`,
      '{"version":1}',
    );

    // 2. Mount real NimiReaderSession as guest -> guest book loads cleanly.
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

    // 3. Sign in as Account A -> guest book + highlights/notes/progress remain accessible.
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
    //    a) Import a second local device book (no nimiAccountId) -> stays in Readest/Books.
    //    b) Import a private PC library book (nimiAccountId: 'account-A') -> stored in Readest/NimiPrivate/account-A/Books.
    //    c) Update guest book progress via useBookDataStore.saveConfig (creating a pending throttled library.json save!).
    //    d) Add private PC book highlight, AI conversation/messages, translation cache, TTS cache, notebook recovery, and search history.
    const liveLibrary = [...useLibraryStore.getState().library];
    const secondLocalBook = await service.importBook(
      loadFixtureFile('repro-4379.epub'),
      liveLibrary,
    );
    expect(secondLocalBook).not.toBeNull();
    expect(secondLocalBook!.nimiAccountId).toBeUndefined();

    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), liveLibrary, {
      nimiAccountId: 'account-A',
    });
    expect(pcBook).not.toBeNull();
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
    await service.saveBookConfig(
      pcBook!,
      {
        ...(await service.loadBookConfig(pcBook!, settings)),
        location: 'epubcfi(/6/2!/4/2/1:0)',
        progress: [3, 12],
        booknotes: [pcHighlight],
        updatedAt: 2000,
      },
      settings,
    );
    await service.writeFile(`tts-cache/${pcBook!.hash}/chunk.mp3`, 'Cache', 'audio');
    localStorage.setItem(
      `readest:notebook-recovery:anonymous-profile:${pcBook!.hash}`,
      '{"version":1}',
    );

    // Update guest book reading progress via store (leaves a throttled library.json save pending).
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

    // Populate real Account A AI chat, translation cache, and search history.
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

    // Confirm storage separation before sign-out (AppFileSystem, readest-ai, TranslationCache).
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
    expect(idbHarness.dumpPaths('readest-ai', 'conversations')).toEqual(['conv-A']);
    expect(idbHarness.dumpPaths('readest-ai', 'messages')).toEqual(['msg-A1']);
    expect(idbHarness.dumpPaths('TranslationCache', 'translations')).toHaveLength(1);

    // 5. Account A signs out -> workspace clears private state and remounts.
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

    // Account A's private PC book, AI chat, translation cache, TTS cache, and search history are purged.
    expect(screen.queryByTestId(`book-${pcBook!.hash}`)).toBeNull();
    expect(screen.getByTestId(`book-${secondLocalBook!.hash}`)).toBeTruthy();
    expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem('demoBooksFetched')).toBe('true');
    expect(
      localStorage.getItem(`readest:notebook-recovery:anonymous-profile:${pcBook!.hash}`),
    ).toBeNull();
    expect(
      localStorage.getItem(`readest:notebook-recovery:anonymous-profile:${guestBook!.hash}`),
    ).toBe('{"version":1}');
    expect(loadLibrarySearchHistory('text')).toEqual([]);
    expect(getCompletedSearchSnapshot()).toBeNull();
    expect(await aiStore.getConversations(guestBook!.hash)).toEqual([]);
    expect(await aiStore.getMessages('conv-A')).toEqual([]);
    expect(await getFromCache('secret passage', 'en', 'zh', 'custom:nimi')).toBeNull();

    const pathsAfterSignOut = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(pathsAfterSignOut.some((p) => p.startsWith('Readest/NimiPrivate'))).toBe(false);
    expect(pathsAfterSignOut.some((p) => p.startsWith(`Cache/tts-cache/${pcBook!.hash}`))).toBe(
      false,
    );
    expect(idbHarness.dumpPaths('readest-ai', 'conversations')).toEqual([]);
    expect(idbHarness.dumpPaths('readest-ai', 'messages')).toEqual([]);
    expect(idbHarness.dumpPaths('TranslationCache', 'translations')).toEqual([]);

    // 6. Simulate full page reload with a brand-new WebAppService instance.
    const reloadedService = new WebAppService();
    await reloadedService.init();
    const reloadedLibrary = await reloadedService.loadLibraryBooks();
    expect(reloadedLibrary.map((b) => b.hash).sort()).toEqual(
      [guestBook!.hash, secondLocalBook!.hash].sort(),
    );

    const reloadedGuest = reloadedLibrary.find((b) => b.hash === guestBook!.hash)!;
    // Pending throttled progress update [21, 40] was flushed to library.json before sign-out!
    expect(reloadedGuest.progress).toEqual([21, 40]);

    const reloadedContent = await reloadedService.loadBookContent(reloadedGuest);
    expect(reloadedContent.file.size).toBeGreaterThan(0);

    const reloadedConfig = await reloadedService.loadBookConfig(reloadedGuest, settings);
    expect(reloadedConfig.location).toBe('epubcfi(/6/4!/4/8/1:0)');
    expect(reloadedConfig.progress).toEqual([21, 40]);
    expect(reloadedConfig.booknotes).toHaveLength(2);
    expect(reloadedConfig.booknotes?.find((n) => n.id === 'guest-hl-1')?.note).toBe(
      'My personal study note',
    );
    expect(reloadedConfig.booknotes?.find((n) => n.id === 'notebook')?.note).toBe(
      '# Reading Journal\nKey takeaway from chapter 1.',
    );

    const reloadedSettings = await reloadedService.loadSettings();
    expect(reloadedSettings.globalViewSettings.defaultFontSize).toBe(21);
  });

  it('isolates Account A private content during temporary identity unavailable without destroying persisted works, and purges on later sign-out', async () => {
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

    // Transition to temporary `unavailable` using the exact real <nimi-shell> event order:
    // nimi:scope-change ({ reason: 'session-changed', retained: false }) BEFORE nimi:state-change.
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

    // Persisted Account A PC book was NOT destroyed during temporary unavailable:
    // if identity recovers as Account A, Account A regains access to their PC book and highlight!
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

    // Now go unavailable -> signed-out: persisted Account A private books MUST be purged,
    // while guest book + highlights remain intact.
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
    await waitFor(() => expect(screen.queryByTestId(`book-${pcBook!.hash}`)).toBeNull());

    act(() => {
      snapshot.identity = { status: 'signed-out' };
      shell.dispatchEvent(
        new CustomEvent('nimi:scope-change', {
          detail: { scope: null, viewKey: null, retained: false, reason: 'signed-out' },
        }),
      );
      shell.dispatchEvent(new CustomEvent('nimi:state-change', { detail: { snapshot } }));
    });
    await waitFor(() => expect(localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY)).toBeNull());
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/NimiPrivate')),
    ).toBe(false);
    const finalBooks = await service.loadLibraryBooks();
    expect(finalBooks.map((b) => b.hash)).toEqual([guestBook!.hash]);
  });

  it('prevents cross-user leakage when guest imports the same EPUB hash during temporary unavailable', async () => {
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

    // Suspend on unavailable (persisted NimiPrivate stays isolated).
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    expect(getActiveWebAccountId()).toBeNull();

    // Guest imports the exact same file locally -> lands in Readest/Books/<hash>/ with ZERO leaked notes!
    const guestBooks = await service.loadLibraryBooks();
    expect(guestBooks).toEqual([]);
    const guestCopy = await service.importBook(loadFixtureFile('repro-3688.epub'), guestBooks);
    expect(guestCopy!.hash).toBe(pcBook!.hash);
    expect(guestCopy!.nimiAccountId).toBeUndefined();
    const guestConfig = await service.loadBookConfig(guestCopy!, settings);
    expect(guestConfig.booknotes ?? []).toEqual([]);
  });

  it('preserves device books across revocation and Account A -> Account B switch while isolating Account A private PC books', async () => {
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

    // Account A signs in and imports a private PC book.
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
    await aiStore.saveConversation({
      id: 'conv-switch-A',
      bookHash: pcBookA!.hash,
      title: 'Account A Chat',
      createdAt: 300,
      updatedAt: 300,
    });

    // Switch live from Account A to Account B using real <nimi-shell> event order.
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

    // Account A's private PC book & AI chat are completely gone; Account B sees guest device book intact.
    expect(screen.queryByTestId(`book-${pcBookA!.hash}`)).toBeNull();
    expect(await aiStore.getConversations(pcBookA!.hash)).toEqual([]);
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/NimiPrivate/account-A/')),
    ).toBe(false);

    // Account B imports its own private PC book, then hits revocation.
    const pcBookB = await service.importBook(
      loadFixtureFile('repro-4379.epub'),
      [...useLibraryStore.getState().library],
      { nimiAccountId: 'account-B' },
    );
    await useLibraryStore.getState().updateBooks(envConfig, [pcBookB!]);

    act(() => {
      (shell as unknown as { scope: null }).scope = null;
      snapshot.pendingRevocation = true;
      snapshot.webView = null;
      shell.dispatchEvent(new CustomEvent('nimi:revoked', { detail: { reasonCode: 'REVOKED' } }));
    });

    expect(screen.queryByTestId('library-probe')).toBeNull();
    await waitFor(() =>
      expect(
        idbHarness
          .dumpPaths('AppFileSystem', 'files')
          .some((p) => p.startsWith('Readest/NimiPrivate')),
      ).toBe(false),
    );

    // Guest device book, highlights, and progress are STILL 100% intact in IndexedDB after revocation!
    const afterRevokeService = new WebAppService();
    await afterRevokeService.init();
    const afterRevokeBooks = await afterRevokeService.loadLibraryBooks();
    expect(afterRevokeBooks.map((b) => b.hash)).toEqual([guestBook!.hash]);
    const afterRevokeConfig = await afterRevokeService.loadBookConfig(
      afterRevokeBooks[0]!,
      settings,
    );
    expect(afterRevokeConfig.progress).toEqual([8, 20]);
    expect(afterRevokeConfig.booknotes?.[0]?.note).toBe('Survives revocation and switch');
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

    // Sign in as Account A.
    setActiveWebAccountId('account-A');
    const loadedSignedIn = await service.loadLibraryBooks();
    expect(loadedSignedIn).toHaveLength(1);
    expect(loadedSignedIn[0]!.nimiAccountId).toBeUndefined();

    // Account A attempts to import the EXACT same EPUB from their PC library ->
    // existing device book MUST stay device-owned (not hijacked by Account A).
    const reimported = await service.importBook(
      loadFixtureFile('repro-3683.epub'),
      loadedSignedIn,
      { nimiAccountId: 'account-A' },
    );
    expect(reimported!.hash).toBe(legacyBook!.hash);
    expect(reimported!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(loadedSignedIn);

    // Account A signs out -> pre-migration book + highlights + progress stay 100% intact!
    await clearPrivateReadestState({ web: true, persistedScope: 'all' });

    const reloaded = await service.loadLibraryBooks();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]!.hash).toBe(legacyBook!.hash);
    expect(reloaded[0]!.progress).toEqual([11, 40]);
    const reloadedConfig = await service.loadBookConfig(reloaded[0]!, settings);
    expect(reloadedConfig.booknotes?.[0]?.note).toBe('Must never be lost');
    const reloadedContent = await service.loadBookContent(reloaded[0]!);
    expect(reloadedContent.file.size).toBeGreaterThan(0);
  });

  it('does not auto-merge or delete a device book when Account A imports a PC book with the same metaHash', async () => {
    const settings = await service.loadSettings();

    // Guest imports a real device book (repro-3683.epub).
    const library: Book[] = [];
    const deviceBook = await service.importBook(loadFixtureFile('repro-3683.epub'), library);
    expect(deviceBook).not.toBeNull();
    // Simulate a second file with identical metaHash imported from Account A's PC library by
    // assigning repro-3688's metaHash onto a separate device book row.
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

    // Sign in as Account A and import repro-3688.epub from PC library (same metaHash, different hash).
    setActiveWebAccountId('account-A');
    const signedInLibrary = await service.loadLibraryBooks();
    const pcImported = await service.importBook(
      loadFixtureFile('repro-3688.epub'),
      signedInLibrary,
      { nimiAccountId: 'account-A' },
    );
    expect(pcImported).not.toBeNull();
    expect(pcImported!.hash).not.toBe(deviceBook!.hash);
    expect(pcImported!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(signedInLibrary);

    // Device book was NOT tombstoned or merged away!
    const deviceRow = signedInLibrary.find((b) => b.hash === deviceBook!.hash);
    expect(deviceRow?.deletedAt).toBeFalsy();
    expect(deviceRow?.nimiAccountId).toBeUndefined();

    // Sign out -> PC copy is cleared, device book and its highlights remain completely untouched!
    await clearPrivateReadestState({ web: true, persistedScope: 'all' });
    const afterSignOut = await service.loadLibraryBooks();
    expect(afterSignOut.filter((b) => !b.deletedAt).map((b) => b.hash)).toEqual([deviceBook!.hash]);
    const deviceConfig = await service.loadBookConfig(afterSignOut[0]!, settings);
    expect(deviceConfig.booknotes?.[0]?.note).toBe('Keep device edition untouched');
  });

  it('clears prior Account A private PC books on cold reload when Account B signs in while preserving guest device books', async () => {
    const settings = await service.loadSettings();

    // Seed guest device book + highlight + Account A PC book + storedAccount = 'account-A'.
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

    // Held unmounted while checking with a stored prior account.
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
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/NimiPrivate/account-A/')),
    ).toBe(false);

    const guestConfig = await service.loadBookConfig(guestBook!, settings);
    expect(guestConfig.progress).toEqual([6, 20]);
    expect(guestConfig.booknotes?.[0]?.note).toBe('Preserved across cold switch');
  });

  it('fails closed when a private PC import races with sign-out and promotes a private book to device-owned if explicitly imported locally', async () => {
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

    // 2. Account A imports from PC library, then user explicitly imports the same file from local disk.
    setActiveWebAccountId('account-A');
    const books: Book[] = [];
    const pcCopy = await service.importBook(loadFixtureFile('repro-3688.epub'), books, {
      nimiAccountId: 'account-A',
    });
    expect(pcCopy!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(books);

    const promoted = await service.importBook(loadFixtureFile('repro-3688.epub'), books);
    expect(promoted!.hash).toBe(pcCopy!.hash);
    expect(promoted!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(books);

    // Signing out clears NimiPrivate but preserves the user's explicit local import in Readest/Books.
    await clearPrivateReadestState({ web: true, persistedScope: 'all' });
    const reloaded = await service.loadLibraryBooks();
    expect(reloaded.map((b) => b.hash)).toEqual([pcCopy!.hash]);
    expect((await service.loadBookContent(reloaded[0]!)).file.size).toBeGreaterThan(0);
  });

  it('keeps Desktop carrier library untouched when clearing in-memory account caches', async () => {
    vi.stubEnv('NEXT_PUBLIC_NIMI_CARRIER', 'desktop');
    const books: Book[] = [];
    const desktopBook = await service.importBook(loadFixtureFile('repro-3683.epub'), books);
    await service.saveLibraryBooks(books);
    useLibraryStore.getState().setLibrary(books);
    useAIChatStore.setState({ currentBookHash: desktopBook!.hash, activeConversationId: 'conv-d' });

    await clearPrivateReadestState({ web: false, persistedScope: 'none' });

    expect(useAIChatStore.getState().currentBookHash).toBeNull();
    expect(useLibraryStore.getState().library.map((b) => b.hash)).toEqual([desktopBook!.hash]);
    expect((await service.loadLibraryBooks()).map((b) => b.hash)).toEqual([desktopBook!.hash]);
  });

  it('does not let a soft-deleted device tombstone hijack a private PC library import into public Readest/Books', async () => {
    const settings = await service.loadSettings();

    // 1. Guest imports repro-3688.epub, adds a device highlight, then soft-deletes it (tombstone stays in Readest/Books).
    const guestBooks: Book[] = [];
    const deviceBook = await service.importBook(loadFixtureFile('repro-3688.epub'), guestBooks);
    expect(deviceBook).not.toBeNull();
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

    // 2. Account A signs in and imports the same repro-3688.epub from PC library.
    setActiveWebAccountId('account-A');
    const loadedSignedIn = await service.loadLibraryBooks();
    const pcImport = await service.importBook(loadFixtureFile('repro-3688.epub'), loadedSignedIn, {
      nimiAccountId: 'account-A',
    });
    expect(pcImport).not.toBeNull();
    expect(pcImport!.hash).toBe(deviceBook!.hash);
    expect(pcImport!.nimiAccountId).toBe('account-A');
    expect(pcImport!.deletedAt).toBeNull();
    await service.saveLibraryBooks(loadedSignedIn);

    // Private copy lives strictly in Readest/NimiPrivate/account-A/Books, NOT in Readest/Books,
    // and does NOT inherit the tombstoned device config.json highlights.
    const paths = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(
      paths.some((p) => p.startsWith(`Readest/NimiPrivate/account-A/Books/${pcImport!.hash}/`)),
    ).toBe(true);
    expect(
      paths.some((p) => p.startsWith(`Readest/Books/${pcImport!.hash}/`) && p.endsWith('.epub')),
    ).toBe(false);
    const pcConfig = await service.loadBookConfig(pcImport!, settings);
    expect(pcConfig.booknotes ?? []).toEqual([]);

    // 3. Account A signs out -> private PC copy is purged; device library stays soft-deleted (not resurrected publicly!).
    await clearPrivateReadestState({ web: true, persistedScope: 'all' });
    const afterSignOut = await service.loadLibraryBooks();
    expect(afterSignOut.filter((b) => !b.deletedAt)).toEqual([]);
    expect(afterSignOut.find((b) => b.hash === deviceBook!.hash)?.deletedAt).toBe(1234);
  });

  it('fails closed mid-flight if sign-out occurs during PC import or while a private writeFile is pending', async () => {
    // 1. Mid-flight sign-out between createDir and writeFile inside importBook must abort without writing to Readest/Books.
    setActiveWebAccountId('account-A');
    const realCreateDir = service.fs.createDir.bind(service.fs);
    const createDirSpy = vi
      .spyOn(service.fs, 'createDir')
      .mockImplementationOnce(async (...args) => {
        await realCreateDir(...args);
        setActiveWebAccountId(null);
        await clearWebPrivateLibraryFiles();
      });

    await expect(
      service.importBook(loadFixtureFile('repro-3688.epub'), [], { nimiAccountId: 'account-A' }),
    ).rejects.toThrow('Nimi session changed');
    createDirSpy.mockRestore();

    const pathsAfterImportAbort = idbHarness.dumpPaths('AppFileSystem', 'files');
    expect(
      pathsAfterImportAbort.some(
        (p) => p.startsWith('Readest/Books/') && !p.includes('library.json'),
      ),
    ).toBe(false);
    expect(pathsAfterImportAbort.some((p) => p.startsWith('Readest/NimiPrivate'))).toBe(false);

    // 2. Late writeFile targeting Readest/NimiPrivate/<A> whose File.arrayBuffer() resolves after sign-out & clear must reject and leave zero files.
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
    // Sign out and clear while writeFile is awaiting arrayBuffer().
    setActiveWebAccountId(null);
    await clearWebPrivateLibraryFiles();
    releaseBytes(new TextEncoder().encode('secret bytes').buffer);

    await expect(lateWritePromise).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);
    expect(
      idbHarness
        .dumpPaths('AppFileSystem', 'files')
        .some((p) => p.startsWith('Readest/NimiPrivate')),
    ).toBe(false);
  });

  it('hydrates Account A private books even when recovery arrives while remounted library load is still in flight', async () => {
    const guestBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestBooks);
    await service.saveLibraryBooks(guestBooks);

    setActiveWebAccountId('account-A');
    const signedInBooks = await service.loadLibraryBooks();
    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), signedInBooks, {
      nimiAccountId: 'account-A',
    });
    await service.saveLibraryBooks(signedInBooks);

    // Simulate unavailable -> store reset (`libraryLoaded: false`) while a guest load returned only [guestBook]
    // before committing `setLibrary([guestBook])`.
    await clearPrivateReadestState({ web: true, persistedScope: 'caches-only' });
    expect(useLibraryStore.getState().libraryLoaded).toBe(false);

    // Recovery happens BEFORE `setLibrary([guestBook])` commits!
    setActiveWebAccountId('account-A');
    await hydrateActiveWebAccountLibrary('account-A');

    // Now the stale guest load commits `libraryLoaded = true` with only `[guestBook]`.
    useLibraryStore.getState().setLibrary([guestBook!]);

    await waitFor(() =>
      expect(
        useLibraryStore
          .getState()
          .library.map((b) => b.hash)
          .sort(),
      ).toEqual([guestBook!.hash, pcBook!.hash].sort()),
    );
  });

  it('removes stale private copy when a private PC book is promoted locally so deleting it never resurrects the private row', async () => {
    setActiveWebAccountId('account-A');
    const books: Book[] = [];
    const pcBook = await service.importBook(loadFixtureFile('repro-3688.epub'), books, {
      nimiAccountId: 'account-A',
    });
    expect(pcBook!.nimiAccountId).toBe('account-A');
    await service.saveLibraryBooks(books);

    // User explicitly imports the same file locally -> promoted to device book and stale private row/files removed.
    const promoted = await service.importBook(loadFixtureFile('repro-3688.epub'), books);
    expect(promoted!.hash).toBe(pcBook!.hash);
    expect(promoted!.nimiAccountId).toBeUndefined();
    await service.saveLibraryBooks(books);

    // Delete the promoted device book while still signed in as Account A.
    await service.deleteBook(promoted!, 'both');
    promoted!.deletedAt = Date.now();
    await service.saveLibraryBooks([promoted!]);

    // Reloading while still signed in as Account A must NOT resurrect the deleted book from NimiPrivate!
    const reloaded = await service.loadLibraryBooks();
    expect(reloaded.filter((b) => !b.deletedAt)).toEqual([]);
  });

  it('flushes device progress sequentially before clear and strips any leaked nimiAccountId row from Readest/Books/library.json', async () => {
    const settings = await service.loadSettings();
    const guestBooks: Book[] = [];
    const guestBook = await service.importBook(loadFixtureFile('repro-3683.epub'), guestBooks);
    await service.saveLibraryBooks(guestBooks);

    // Inject a leaked account-owned row into Readest/Books/library.json to verify defense-in-depth cleanup.
    const leakedRow: Book = {
      hash: 'leaked-private-hash',
      format: 'EPUB',
      title: 'Leaked',
      author: 'A',
      createdAt: 1,
      updatedAt: 1,
      nimiAccountId: 'account-A',
    };
    await service.writeFile('library.json', 'Books', JSON.stringify([guestBook!, leakedRow]));
    await service.writeFile('library.json.bak', 'Books', JSON.stringify([guestBook!, leakedRow]));

    // Trigger a pending throttled device book save via useBookDataStore.saveConfig.
    const guestConfig = await service.loadBookConfig(guestBook!, settings);
    useLibraryStore.getState().setLibrary([guestBook!]);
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
      },
    });
    await useBookDataStore
      .getState()
      .saveConfig(
        envConfig,
        `${guestBook!.hash}-v1`,
        { ...guestConfig, location: 'epubcfi(/6/4!/4/10/1:0)', progress: [33, 40] },
        settings,
      );

    await clearPrivateReadestState({ web: true, persistedScope: 'all' });

    const rawLibrary = JSON.parse(
      (await service.readFile('library.json', 'Books', 'text')) as string,
    ) as Book[];
    expect(rawLibrary.map((b) => b.hash)).toEqual([guestBook!.hash]);
    expect(rawLibrary[0]!.progress).toEqual([33, 40]);
  });
});
