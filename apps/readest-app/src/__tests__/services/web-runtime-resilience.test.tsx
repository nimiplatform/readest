// @vitest-environment jsdom
import { render, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';

const tursoConnectMock = vi.fn();

vi.mock('@readest/turso-database-wasm/webpack', () => ({
  connect: (...args: unknown[]) => tursoConnectMock(...args),
}));

import { WebDatabaseService } from '@/services/database/webDatabaseService';
import { PrivateStorageSessionAbortError, WebAppService } from '@/services/webAppService';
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
  });

  afterEach(() => {
    cleanup();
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

    await expect(WebDatabaseService.open('Readest_Books_abc_search.db')).rejects.toThrow(
      /cross-origin isolation \(SharedArrayBuffer\)/i,
    );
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
