// @vitest-environment jsdom
import { render, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';

const tursoConnectMock = vi.fn();

vi.mock('@readest/turso-database-wasm/webpack', () => ({
  connect: (...args: unknown[]) => tursoConnectMock(...args),
}));

import {
  CrossOriginIsolationRequiredError,
  isCrossOriginIsolationRequiredError,
  WebDatabaseService,
} from '@/services/database/webDatabaseService';
import {
  PrivateStorageSessionAbortError,
  WebAppService,
  clearWebPrivateLibraryFiles,
  registerActiveWebPrivateBookHash,
  setActiveWebAccountId,
} from '@/services/webAppService';
import { StatisticsDb } from '@/services/statistics/statisticsDb';
import { generateCoverImageUrl } from '@/services/bookService';
import BookCover from '@/components/BookCover';

describe('Web runtime resilience (non-COI OPFS DB & coverless EPUBs)', () => {
  const originalCrossOriginIsolated = Object.getOwnPropertyDescriptor(
    globalThis,
    'crossOriginIsolated',
  );
  const originalSharedArrayBuffer = Object.getOwnPropertyDescriptor(
    globalThis,
    'SharedArrayBuffer',
  );

  beforeEach(() => {
    vi.clearAllMocks();
    setActiveWebAccountId(null);
  });

  afterEach(async () => {
    cleanup();
    setActiveWebAccountId(null);
    await StatisticsDb.reset();
    if (originalCrossOriginIsolated) {
      Object.defineProperty(globalThis, 'crossOriginIsolated', originalCrossOriginIsolated);
    } else {
      delete (globalThis as Record<string, unknown>)['crossOriginIsolated'];
    }
    if (originalSharedArrayBuffer) {
      Object.defineProperty(globalThis, 'SharedArrayBuffer', originalSharedArrayBuffer);
    } else {
      delete (globalThis as Record<string, unknown>)['SharedArrayBuffer'];
    }
    vi.restoreAllMocks();
  });

  it('fails fast in WebDatabaseService.open without loading Turso WASM when crossOriginIsolated is false', async () => {
    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      configurable: true,
      value: false,
    });

    const err = await WebDatabaseService.open('Readest_Books_abc_search.db').catch((e) => e);
    expect(err).toBeInstanceOf(CrossOriginIsolationRequiredError);
    expect(isCrossOriginIsolationRequiredError(err)).toBe(true);
    expect(err.message).toMatch(/cross-origin isolation \(SharedArrayBuffer\)/i);
    expect(tursoConnectMock).not.toHaveBeenCalled();
  });

  it('opens Turso WASM database in browser when crossOriginIsolated is true and SharedArrayBuffer is available', async () => {
    const fakeDb = {
      run: vi.fn(),
      all: vi.fn(),
      exec: vi.fn(),
      close: vi.fn(),
    };
    tursoConnectMock.mockResolvedValueOnce(fakeDb);
    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      configurable: true,
      value: true,
    });
    if (typeof globalThis.SharedArrayBuffer === 'undefined') {
      Object.defineProperty(globalThis, 'SharedArrayBuffer', {
        configurable: true,
        value: ArrayBuffer,
      });
    }

    const service = await WebDatabaseService.open('Readest_Books_abc_search.db');
    expect(service).toBeInstanceOf(WebDatabaseService);
    expect(tursoConnectMock).toHaveBeenCalledWith('Readest_Books_abc_search.db', undefined);
  });

  it('isolates Web OPFS SQLite database names per Nimi account without underscore prefix collision and aborts on mid-flight session change', async () => {
    const makeFakeDb = () => ({
      run: vi.fn(async () => ({ changes: 0, lastInsertRowid: 0 })),
      all: vi.fn(async () => []),
      exec: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    });

    Object.defineProperty(globalThis, 'crossOriginIsolated', {
      configurable: true,
      value: true,
    });
    if (typeof globalThis.SharedArrayBuffer === 'undefined') {
      Object.defineProperty(globalThis, 'SharedArrayBuffer', {
        configurable: true,
        value: ArrayBuffer,
      });
    }

    const service = new WebAppService();

    // Guest opens device statistics.db
    tursoConnectMock.mockResolvedValueOnce(makeFakeDb());
    const guestDb = await service.openDatabase('statistics', 'statistics.db', 'Data');
    expect(tursoConnectMock).toHaveBeenLastCalledWith('Readest_statistics.db', undefined);
    await guestDb.close();

    // Account with underscore gets collision-free private OPFS name for Data, Books, and Cache
    setActiveWebAccountId('acct_1');
    registerActiveWebPrivateBookHash('acct_1', 'hash-priv');

    tursoConnectMock.mockResolvedValueOnce(makeFakeDb());
    const acctStatsDb = await service.openDatabase('statistics', 'statistics.db', 'Data');
    expect(tursoConnectMock).toHaveBeenLastCalledWith(
      'Readest_NimiPrivate_acct%5F1_Data_statistics.db',
      undefined,
    );
    await acctStatsDb.close();

    tursoConnectMock.mockResolvedValueOnce(makeFakeDb());
    const acctSearchDb = await service.openDatabase(
      'library-search',
      'hash-priv/search.db',
      'Books',
    );
    expect(tursoConnectMock).toHaveBeenLastCalledWith(
      'Readest_NimiPrivate_acct%5F1_Books_hash-priv_search.db',
      undefined,
    );
    await acctSearchDb.close();

    // Account B ('acct_1_extra') gets distinct OPFS name that cannot collide with 'acct_1'
    setActiveWebAccountId('acct_1_extra');
    tursoConnectMock.mockResolvedValueOnce(makeFakeDb());
    const acctBStatsDb = await service.openDatabase('statistics', 'statistics.db', 'Data');
    expect(tursoConnectMock).toHaveBeenLastCalledWith(
      'Readest_NimiPrivate_acct%5F1%5Fextra_Data_statistics.db',
      undefined,
    );
    await acctBStatsDb.close();

    // Mid-flight sign-out while private DB is opening closes DB and throws PrivateStorageSessionAbortError
    setActiveWebAccountId('acct_1');
    const abortedFakeDb = makeFakeDb();
    let resolveConnect!: (db: ReturnType<typeof makeFakeDb>) => void;
    let markConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      markConnectStarted = resolve;
    });
    tursoConnectMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
          markConnectStarted();
        }),
    );
    const pendingOpen = service.openDatabase('statistics', 'statistics.db', 'Data');
    await connectStarted;
    setActiveWebAccountId(null);
    resolveConnect(abortedFakeDb);
    await expect(pendingOpen).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);
    expect(abortedFakeDb.close).toHaveBeenCalledTimes(1);
  });

  it('closes and resets the shared StatisticsDb singleton cleanly on StatisticsDb.reset()', async () => {
    const close = vi.fn(async () => undefined);
    const execute = vi.fn(async () => ({ rowsAffected: 0, lastInsertId: 0 }));
    const openDatabase = vi.fn(async () => ({
      execute,
      select: vi.fn(async () => []),
      batch: vi.fn(async () => undefined),
      close,
    }));

    const first = await StatisticsDb.open({ openDatabase } as never);
    const second = await StatisticsDb.open({ openDatabase } as never);
    expect(first).toBe(second);
    expect(openDatabase).toHaveBeenCalledTimes(1);

    await StatisticsDb.reset();
    expect(close).toHaveBeenCalledTimes(1);

    const reopened = await StatisticsDb.open({ openDatabase } as never);
    expect(reopened).not.toBe(first);
    expect(openDatabase).toHaveBeenCalledTimes(2);
  });

  it('removes ONLY the targeted account OPFS databases on clearWebPrivateLibraryFiles without touching Guest or sibling underscore accounts', async () => {
    const opfsEntries = new Set<string>([
      'Readest_statistics.db',
      'Readest_Books_guest-hash_search.db',
      'Readest_NimiPrivate_acct%5F1_Data_statistics.db',
      'Readest_NimiPrivate_acct%5F1_Data_statistics.db-wal',
      'Readest_NimiPrivate_acct%5F1_Books_priv-hash_search.db',
      'Readest_NimiPrivate_acct%5F1%5Fextra_Data_statistics.db',
    ]);
    const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    const originalKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');

    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          async *entries() {
            for (const name of Array.from(opfsEntries)) {
              yield [name, { kind: 'file' }] as const;
            }
          },
          removeEntry: async (name: string) => {
            opfsEntries.delete(name);
          },
        }),
      },
    });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      configurable: true,
      value: { bound: () => ({}) },
    });
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: {
        open: () => {
          const req: Record<string, unknown> = {};
          queueMicrotask(() => {
            const db = {
              objectStoreNames: { contains: () => true },
              close: () => {},
              transaction: () => {
                const tx: Record<string, unknown> = {
                  objectStore: () => ({
                    delete: () => {},
                    get: () => {
                      const r: Record<string, unknown> = {};
                      queueMicrotask(() => (r['onsuccess'] as (() => void) | undefined)?.());
                      return r;
                    },
                    openCursor: () => {
                      const r: Record<string, unknown> = { result: null };
                      queueMicrotask(() => (r['onsuccess'] as (() => void) | undefined)?.());
                      return r;
                    },
                  }),
                };
                queueMicrotask(() => (tx['oncomplete'] as (() => void) | undefined)?.());
                return tx;
              },
            };
            req['result'] = db;
            (req['onsuccess'] as (() => void) | undefined)?.();
          });
          return req;
        },
      },
    });

    try {
      await clearWebPrivateLibraryFiles({ onlyAccountId: 'acct_1' });
      expect(Array.from(opfsEntries).sort()).toEqual([
        'Readest_Books_guest-hash_search.db',
        'Readest_NimiPrivate_acct%5F1%5Fextra_Data_statistics.db',
        'Readest_statistics.db',
      ]);
    } finally {
      if (originalStorage) Object.defineProperty(navigator, 'storage', originalStorage);
      else delete (navigator as unknown as Record<string, unknown>)['storage'];
      if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
      else delete (globalThis as Record<string, unknown>)['indexedDB'];
      if (originalKeyRange) Object.defineProperty(globalThis, 'IDBKeyRange', originalKeyRange);
      else delete (globalThis as Record<string, unknown>)['IDBKeyRange'];
    }
  });

  it('returns empty string from getBlobURL when cover file is missing in IndexedDB, avoiding 404 URLs', async () => {
    const service = new WebAppService();
    vi.spyOn(service.fs, 'readFile').mockRejectedValueOnce(
      new Error('File not found: Readest/Books/coverless-hash/cover.png'),
    );

    const coverUrl = await generateCoverImageUrl(
      {
        fs: service.fs,
        appPlatform: 'web',
        localBooksDir: 'Readest/Books',
      },
      {
        hash: 'coverless-hash',
        format: 'EPUB',
        title: 'Nimi Harbor Chronicles',
        author: 'Test Author',
        createdAt: 1,
        updatedAt: 1,
      },
    );

    expect(coverUrl).toBe('');
  });

  it('returns blob URL when cover exists, passes through valid URLs, and rethrows PrivateStorageSessionAbortError', async () => {
    const service = new WebAppService();
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:https://example.test/cover-1');
    vi.spyOn(service.fs, 'readFile').mockResolvedValueOnce(new ArrayBuffer(8));

    await expect(service.fs.getBlobURL('Readest/Books/with-cover/cover.png', 'None')).resolves.toBe(
      'blob:https://example.test/cover-1',
    );
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);

    await expect(service.fs.getBlobURL('https://cdn.example.test/cover.png', 'None')).resolves.toBe(
      'https://cdn.example.test/cover.png',
    );

    vi.spyOn(service.fs, 'readFile').mockRejectedValueOnce(new PrivateStorageSessionAbortError());
    await expect(
      service.fs.getBlobURL('Readest/NimiPrivate/acct/Books/h/cover.png', 'None'),
    ).rejects.toBeInstanceOf(PrivateStorageSessionAbortError);
  });

  it('renders fallback cover with zero <img> tags when a coverless web book has empty coverImageUrl', () => {
    const book: Book = {
      hash: 'coverless-hash',
      format: 'EPUB',
      title: 'Nimi Harbor Chronicles',
      author: 'Harbor Author',
      createdAt: 1,
      updatedAt: 1,
      coverImageUrl: '',
    };

    const { container } = render(<BookCover book={book} />);
    expect(container.querySelector('img')).toBeNull();
    const fallback = container.querySelector('.fallback-cover');
    expect(fallback).not.toBeNull();
    expect(fallback?.classList.contains('invisible')).toBe(false);
    expect(fallback?.textContent).toContain('Nimi Harbor Chronicles');
  });
});
