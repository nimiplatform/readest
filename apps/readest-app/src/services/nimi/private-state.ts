import { clearCompletedSearchSnapshot } from '@/app/library/utils/searchSnapshot';
import { clearLibrarySearchHistory } from '@/app/library/utils/searchHistory';
import { aiStore } from '@/services/ai/storage/aiStore';
import { releaseContextDictionaryMemory } from '@/services/dictionaries/contextDictionary';
import environmentConfig, { getInitializedAppService } from '@/services/environment';
import {
  clearCache as clearTranslationCache,
  releaseTranslationMemory,
} from '@/services/translators/cache';
import {
  clearWebPrivateLibraryFiles,
  getActiveWebAccountId,
  setActiveWebAccountId,
} from '@/services/webAppService';
import { useAIChatStore } from '@/store/aiChatStore';
import { flushPendingDeviceLibrarySave, useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useNotebookDocumentStore } from '@/store/notebookDocumentStore';
import { useReaderProgressStore } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import type { Book } from '@/types/book';
import { invalidateSlot } from './slots';

export const WEB_NIMI_ACCOUNT_STORAGE_KEY = 'nimi:readest:web-account';
const NOTEBOOK_RECOVERY_KEY_PREFIX = 'readest:notebook-recovery:';

export type PrivateStatePersistedScope = 'all' | 'caches-only' | 'none';

let cancelPendingHydration: (() => void) | null = null;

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

function clearPrivateNotebookRecovery(bookHashes: readonly string[]): void {
  if (bookHashes.length === 0) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const suffixes = bookHashes.map((hash) => `:${hash}`);
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        key.startsWith(NOTEBOOK_RECOVERY_KEY_PREFIX) &&
        suffixes.some((suffix) => key.endsWith(suffix))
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

/**
 * Clears account-scoped private caches and (when `persistedScope === 'all'`)
 * account-owned private copies imported from a Nimi PC library.
 *
 * Guest/device books, highlights, annotations, notes, reading progress under
 * `Readest/Books`, and user display/app preferences (`settings.json` /
 * `useSettingsStore`) are always preserved.
 */
export async function clearPrivateReadestState(options: {
  web: boolean;
  persistedScope: PrivateStatePersistedScope;
  keepAccountId?: string;
}): Promise<void> {
  const { web, persistedScope, keepAccountId } = options;

  invalidateSlot('main');
  invalidateSlot('speech');
  invalidateSlot('embed');
  releaseTranslationMemory();
  releaseContextDictionaryMemory();
  aiStore.clearMemoryCaches();
  clearCompletedSearchSnapshot();
  useAIChatStore.setState(useAIChatStore.getInitialState(), true);

  if (!web) return;

  // Stop all access to account-private storage before flushing or resetting stores.
  cancelPendingWebAccountLibraryHydration();
  setActiveWebAccountId(null);

  // Capture any pending throttled library.json progress update for device books
  // before resetting in-memory library state so device reading progress is never lost.
  const flushDeviceTask = flushPendingDeviceLibrarySave();

  useBookDataStore.setState({ booksData: {} });
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useReaderStore.setState(useReaderStore.getInitialState(), true);
  useReaderProgressStore.setState({ progresses: {}, previews: {} });
  useNotebookDocumentStore.getState().reset();
  clearLibrarySearchHistory('text');
  clearLibrarySearchHistory('books');

  if (flushDeviceTask) {
    await flushDeviceTask;
  }

  if (persistedScope === 'none') {
    return;
  }

  if (persistedScope === 'caches-only') {
    // Temporary identity unavailability: stop private account access and clear
    // volatile/persisted AI and translation caches without destroying persisted
    // user books or annotations.
    await Promise.allSettled([aiStore.clearAll(), clearTranslationCache()]);
    return;
  }

  const clearPrivateFilesTask = clearWebPrivateLibraryFiles(
    keepAccountId ? { keepAccountId } : undefined,
  );
  const [privateFilesResult] = await Promise.allSettled([
    clearPrivateFilesTask,
    aiStore.clearAll(),
    clearTranslationCache(),
  ]);
  if (privateFilesResult.status === 'fulfilled') {
    clearPrivateNotebookRecovery(privateFilesResult.value);
    clearStoredWebAccountId();
  }
}

async function mergeActiveWebAccountLibrary(accountId: string): Promise<void> {
  if (getActiveWebAccountId() !== accountId) return;
  try {
    const appService = getInitializedAppService() ?? (await environmentConfig.getAppService());
    if (getActiveWebAccountId() !== accountId) return;
    const loaded = await appService.loadLibraryBooks();
    if (getActiveWebAccountId() !== accountId) return;
    const privateBooks = loaded.filter((book) => book.nimiAccountId === accountId);
    if (privateBooks.length === 0) return;
    const current = useLibraryStore.getState().library;
    const currentPrivateHashes = new Set(
      current.filter((book) => book.nimiAccountId === accountId).map((book) => book.hash),
    );
    if (privateBooks.every((book) => currentPrivateHashes.has(book.hash))) return;
    const merged = new Map<string, Book>();
    for (const book of loaded) {
      merged.set(book.hash, book);
    }
    for (const book of current) {
      if (!book.nimiAccountId || book.nimiAccountId === accountId) {
        merged.set(book.hash, book);
      }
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
