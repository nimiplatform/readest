import { clearCompletedSearchSnapshot } from '@/app/library/utils/searchSnapshot';
import { clearLibrarySearchHistory } from '@/app/library/utils/searchHistory';
import { aiStore } from '@/services/ai/storage/aiStore';
import { releaseContextDictionaryMemory } from '@/services/dictionaries/contextDictionary';
import {
  clearCache as clearTranslationCache,
  releaseTranslationMemory,
} from '@/services/translators/cache';
import { clearWebLibraryFiles } from '@/services/webAppService';
import { useAIChatStore } from '@/store/aiChatStore';
import { cancelPendingLibrarySave, useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useReaderStore } from '@/store/readerStore';
import { invalidateSlot } from './slots';

export const WEB_NIMI_ACCOUNT_STORAGE_KEY = 'nimi:readest:web-account';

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

/**
 * Clears account-scoped private reader, library, search, and AI state when a
 * Nimi session signs out, is revoked, or switches to another account.
 * User display/app preferences (`Data/settings.json` / `useSettingsStore`) are
 * intentionally preserved.
 */
export async function clearPrivateReadestState(options: {
  web: boolean;
  clearPersistedLibrary: boolean;
}): Promise<void> {
  const { web, clearPersistedLibrary } = options;

  invalidateSlot('main');
  invalidateSlot('speech');
  invalidateSlot('embed');
  releaseTranslationMemory();
  releaseContextDictionaryMemory();
  aiStore.clearMemoryCaches();
  clearCompletedSearchSnapshot();
  useAIChatStore.setState(useAIChatStore.getInitialState(), true);

  if (!web) return;

  cancelPendingLibrarySave();
  useBookDataStore.setState({ booksData: {} });
  useLibraryStore.setState(useLibraryStore.getInitialState(), true);
  useReaderStore.setState(useReaderStore.getInitialState(), true);
  clearLibrarySearchHistory('text');
  clearLibrarySearchHistory('books');

  if (!clearPersistedLibrary) return;

  clearStoredWebAccountId();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('demoBooksFetched');
    }
  } catch {
    // Ignore storage access errors.
  }

  await Promise.allSettled([clearWebLibraryFiles(), aiStore.clearAll(), clearTranslationCache()]);
}
