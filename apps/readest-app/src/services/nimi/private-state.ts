import { clearCompletedSearchSnapshot } from '@/app/library/utils/searchSnapshot';
import { clearLibrarySearchHistory } from '@/app/library/utils/searchHistory';
import { clearMedianPageDurationsCache } from '@/hooks/useMedianPageDurationSecs';
import { aiStore } from '@/services/ai/storage/aiStore';
import { releaseContextDictionaryMemory } from '@/services/dictionaries/contextDictionary';
import environmentConfig, { getInitializedAppService } from '@/services/environment';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import {
  clearCache as clearTranslationCache,
  releaseTranslationMemory,
} from '@/services/translators/cache';
import { resetXRayStore } from '@/services/xray/store';
import {
  clearWebPrivateLibraryFiles,
  flushDetachedWebPrivateLibraryBooks,
  getActiveWebAccountId,
  setActiveWebAccountId,
} from '@/services/webAppService';
import { resetAIChatStore } from '@/store/aiChatStore';
import {
  flushPendingDeviceLibrarySave,
  flushPendingSessionLibrarySave,
  useBookDataStore,
} from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useNotebookDocumentStore } from '@/store/notebookDocumentStore';
import { useReaderProgressStore } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import type { Book } from '@/types/book';
import { invalidateSlot } from './slots';

export const WEB_NIMI_ACCOUNT_STORAGE_KEY = 'nimi:readest:web-account';
const NOTEBOOK_RECOVERY_KEY_PREFIX = 'readest:notebook-recovery:';

export type PrivateStatePersistedScope = 'caches-only' | 'none';

let cancelPendingHydration: (() => void) | null = null;
let clearStateSequence = 0;
let inFlightClearState: Promise<void> | null = null;

export function cancelPendingWebAccountLibraryHydration(): void {
  cancelPendingHydration?.();
  cancelPendingHydration = null;
}

export function readStoredWebAccountId(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const value = localStorage.getItem(WEB_NIMI_ACCOUNT_STORAGE_KEY);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function writeStoredWebAccountId(accountId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(WEB_NIMI_ACCOUNT_STORAGE_KEY, accountId);
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function clearStoredWebAccountId(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(WEB_NIMI_ACCOUNT_STORAGE_KEY);
  } catch {
    // Ignore storage access errors.
  }
}

function clearPrivateNotebookRecovery(
  accountId: string,
  bookHashes: readonly string[],
  preserveDeviceHashes: ReadonlySet<string>,
  clearLegacyUnscoped: boolean,
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const anyAccountMarker = encodeURIComponent(':nimi:');
    const accountMarker = `${encodeURIComponent(`:nimi:${accountId}`)}:`;
    const unsharedSuffixes = clearLegacyUnscoped
      ? bookHashes.filter((hash) => !preserveDeviceHashes.has(hash)).map((hash) => `:${hash}`)
      : [];
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(NOTEBOOK_RECOVERY_KEY_PREFIX)) continue;
      if (key.includes(accountMarker)) {
        keysToRemove.push(key);
      } else if (
        clearLegacyUnscoped &&
        !key.includes(anyAccountMarker) &&
        unsharedSuffixes.some((suffix) => key.endsWith(suffix))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors.
  }
}

async function clearSessionCaches(): Promise<void> {
  // Both transactions must finish before another account can use the same stores.
  const results = await Promise.allSettled([
    aiStore.clearAll(),
    clearTranslationCache(undefined, { requirePersistence: true }),
  ]);
  // Earlier reads may have repopulated memory while the transactions were pending.
  aiStore.clearMemoryCaches();
  releaseTranslationMemory();
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

/**
 * Stops active access to account-private browser storage and clears volatile /
 * AI / translation / search session caches on sign-out, account switch,
 * temporary unavailability, or revocation.
 *
 * Persisted works are NEVER deleted automatically here:
 * - Guest/device books, annotations, and progress under `Readest/Books` stay intact.
 * - Account-isolated copies, annotations, and progress under
 *   `Readest/NimiPrivate/<encodedAccountId>/Books` stay durably isolated on disk
 *   (inaccessible to guest or other accounts) so signing back into the same
 *   account restores all browser-local reading works.
 * - Explicit user-confirmed deletion goes through `clearCurrentAccountLocalLibrary`.
 */
export async function clearPrivateReadestState(options: {
  web: boolean;
  persistedScope: PrivateStatePersistedScope;
}): Promise<void> {
  const { web, persistedScope } = options;

  invalidateSlot('main');
  invalidateSlot('speech');
  invalidateSlot('embed');
  releaseTranslationMemory();
  releaseContextDictionaryMemory();
  aiStore.clearMemoryCaches();
  clearCompletedSearchSnapshot();
  resetAIChatStore();

  if (!web) return;

  const sequence = ++clearStateSequence;

  // Capture any pending throttled library.json progress updates for BOTH device
  // books and the detaching account's private books before immediately revoking
  // private namespace access and resetting in-memory stores.
  const detachingAccountId = getActiveWebAccountId();
  const flushTask = flushPendingSessionLibrarySave(
    detachingAccountId,
    flushDetachedWebPrivateLibraryBooks,
  );

  cancelPendingWebAccountLibraryHydration();
  setActiveWebAccountId(null);
  clearMedianPageDurationsCache();
  // Release active per-account OPFS SQLite handles immediately (persisted
  // account DB files remain isolated on disk for Plan A sign-back-in).
  const pendingDbCloses = [StatisticsDb.reset(), resetXRayStore()].filter(
    (task): task is Promise<void> => task !== null,
  );
  const closePrivateDatabasesTask =
    pendingDbCloses.length > 0 ? Promise.allSettled(pendingDbCloses) : null;

  useBookDataStore.setState({ booksData: {} });
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useReaderStore.setState(useReaderStore.getInitialState(), true);
  useReaderProgressStore.setState({ progresses: {}, previews: {} });
  useNotebookDocumentStore.getState().reset();
  clearLibrarySearchHistory('text');
  clearLibrarySearchHistory('books');

  const previousClear = inFlightClearState;
  const runAsyncPhase = async () => {
    if (previousClear) {
      await previousClear.catch(() => {});
    }
    if (flushTask) {
      await flushTask;
    }
    if (closePrivateDatabasesTask) {
      await closePrivateDatabasesTask;
    }

    if (persistedScope === 'none') {
      return;
    }

    if (clearStateSequence !== sequence || getActiveWebAccountId() !== null) {
      return;
    }

    await clearSessionCaches();
    if (clearStateSequence === sequence && getActiveWebAccountId() === null) {
      // Invalidate lookups started while the old workspace was detaching.
      resetAIChatStore();
      clearStoredWebAccountId();
    }
  };

  const queued = runAsyncPhase();
  const tracked = queued
    .catch(() => {})
    .finally(() => {
      if (inFlightClearState === tracked) {
        inFlightClearState = null;
      }
    });
  inFlightClearState = tracked;
  await queued;
}

/**
 * Explicitly clears ONLY the currently signed-in account's isolated private
 * copies (`Readest/NimiPrivate/<encodedAccountId>/...`) and session AI/translation
 * caches on this device, e.g. when a user finishes on a shared browser.
 *
 * Device books under `Readest/Books` and other accounts' isolated folders are
 * never deleted.
 */
export async function clearCurrentAccountLocalLibrary(accountId: string): Promise<string[]> {
  const normalized = accountId.trim();
  const assertCurrentAccount = () => {
    if (!normalized || getActiveWebAccountId() !== normalized) {
      throw new Error('Sign in with this account before clearing its copies on this device.');
    }
  };
  assertCurrentAccount();

  cancelPendingWebAccountLibraryHydration();
  const flushDeviceTask = flushPendingDeviceLibrarySave();

  if (flushDeviceTask) {
    await flushDeviceTask;
    assertCurrentAccount();
  }
  await clearSessionCaches();
  assertCurrentAccount();

  releaseContextDictionaryMemory();
  clearCompletedSearchSnapshot();
  clearLibrarySearchHistory('text');
  clearLibrarySearchHistory('books');
  clearMedianPageDurationsCache();
  resetAIChatStore();
  useBookDataStore.setState({ booksData: {} });
  useReaderStore.setState(useReaderStore.getInitialState(), true);
  useReaderProgressStore.setState({ progresses: {}, previews: {} });
  useNotebookDocumentStore.getState().reset();

  const pendingDbCloses = [StatisticsDb.reset(), resetXRayStore()].filter(
    (task): task is Promise<void> => task !== null,
  );
  if (pendingDbCloses.length > 0) {
    await Promise.allSettled(pendingDbCloses);
    assertCurrentAccount();
  }

  const removedHashes = await clearWebPrivateLibraryFiles({ onlyAccountId: normalized });

  let survivingDeviceHashes = new Set<string>();
  let reloadSucceeded = false;
  try {
    const appService = getInitializedAppService() ?? (await environmentConfig.getAppService());
    const reloaded = await appService.loadLibraryBooks();
    reloadSucceeded = true;
    survivingDeviceHashes = new Set(
      reloaded.filter((book) => !book.nimiAccountId && !book.deletedAt).map((book) => book.hash),
    );
    if (getActiveWebAccountId() === normalized) {
      useLibraryStore.getState().setLibrary(reloaded);
    }
  } catch {
    if (getActiveWebAccountId() === normalized) {
      const remaining = useLibraryStore
        .getState()
        .library.filter((book) => book.nimiAccountId !== normalized);
      useLibraryStore.getState().setLibrary(remaining);
    }
  }

  clearPrivateNotebookRecovery(normalized, removedHashes, survivingDeviceHashes, reloadSucceeded);
  return removedHashes;
}

async function mergeActiveWebAccountLibrary(accountId: string): Promise<void> {
  if (getActiveWebAccountId() !== accountId) return;
  try {
    const appService = getInitializedAppService() ?? (await environmentConfig.getAppService());
    if (getActiveWebAccountId() !== accountId) return;
    const loaded = await appService.loadLibraryBooks();
    if (getActiveWebAccountId() !== accountId) return;
    const privateBooks = loaded.filter(
      (book) => book.nimiAccountId === accountId && !book.deletedAt,
    );
    if (privateBooks.length === 0) return;
    const current = useLibraryStore.getState().library;
    const currentPrivateHashes = new Set(
      current
        .filter((book) => book.nimiAccountId === accountId && !book.deletedAt)
        .map((book) => book.hash),
    );
    if (privateBooks.every((book) => currentPrivateHashes.has(book.hash))) return;
    const merged = new Map<string, Book>();
    for (const book of current) {
      if (!book.nimiAccountId || book.nimiAccountId === accountId) {
        merged.set(book.hash, book);
      }
    }
    const shadowedDeviceHashes: string[] = [];
    for (const book of loaded) {
      if (book.nimiAccountId === accountId) {
        const previous = merged.get(book.hash);
        if (previous && !previous.nimiAccountId) {
          shadowedDeviceHashes.push(book.hash);
        }
        merged.set(book.hash, book);
      } else if (!merged.has(book.hash)) {
        merged.set(book.hash, book);
      }
    }
    for (const hash of shadowedDeviceHashes) {
      useBookDataStore.getState().clearBookData(hash);
    }
    useLibraryStore.getState().setLibrary(Array.from(merged.values()));
  } catch {
    // Best-effort hydration; initial loads and explicit refreshes still read from storage.
  }
}

/**
 * When an admitted Nimi Web account signs in or recovers from temporary
 * unavailability, merges that account's isolated private books (if any) into
 * `useLibraryStore` — either immediately when the library is already loaded, or
 * as soon as an in-flight initial load commits `libraryLoaded = true`.
 */
export async function hydrateActiveWebAccountLibrary(accountId: string): Promise<void> {
  cancelPendingWebAccountLibraryHydration();
  if (getActiveWebAccountId() !== accountId) return;
  if (useLibraryStore.getState().libraryLoaded) {
    await mergeActiveWebAccountLibrary(accountId);
    return;
  }
  const unsubscribe = useLibraryStore.subscribe((state) => {
    if (getActiveWebAccountId() !== accountId) {
      cancelPendingWebAccountLibraryHydration();
      return;
    }
    if (!state.libraryLoaded) return;
    cancelPendingWebAccountLibraryHydration();
    void mergeActiveWebAccountLibrary(accountId);
  });
  cancelPendingHydration = unsubscribe;
}
