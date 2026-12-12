import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { NimiLocalAppIntegrationClient } from '@nimiplatform/sdk/app';
import { BOOK_CHUNK_BYTES } from '@/services/nimi/library-integration';
import { servePcLibrary } from '@/services/nimi/library-provider';
import { useLibraryStore } from '@/store/libraryStore';

const book = {
  hash: 'harbor',
  title: 'Harbor',
  format: 'EPUB' as const,
  author: '',
  createdAt: 1,
  updatedAt: 1,
};
let fileExists: boolean;
const exists = vi.fn(async (_path: string, _base: string) => fileExists);
const openFile = vi.fn(
  async () => new File([new Uint8Array(BOOK_CHUNK_BYTES), 'x'], 'Harbor.epub'),
);

beforeEach(() => {
  fileExists = true;
  exists.mockReset();
  openFile.mockClear();
});

vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  default: {
    getAppService: async () => ({
      exists,
      openFile,
      readDirectory: async () => [],
      loadLibraryBooks: async () => [
        { hash: 'harbor', title: 'Harbor', originalFilename: 'Harbor.txt', format: 'EPUB' },
        { hash: 'atlas', title: 'Atlas', originalFilename: 'Original atlas.PDF', format: 'PDF' },
      ],
    }),
  },
}));

async function requestLibrary(operation: string, input: object) {
  const stop = new AbortController();
  const completeProvider = vi.fn(async (_reply: { errorCode: string; resultJson: string }) =>
    stop.abort(),
  );
  const integration = {
    registerProvider: async () => ({ targetRef: 'test-library' }),
    unregisterProvider: async () => {},
    pollProvider: async () => ({
      calls: [
        {
          callId: 'list',
          targetRef: 'test-library',
          consumerRef: 'browser',
          operation,
          inputJson: JSON.stringify(input),
        },
      ],
    }),
    completeProvider,
  };
  await servePcLibrary(
    integration as unknown as NimiLocalAppIntegrationClient,
    stop.signal,
    () => {},
  );
  return completeProvider.mock.calls[0]![0];
}

it('lists the delivered format after conversion and preserves an original PDF filename', async () => {
  expect(await requestLibrary('library.books.list', { offset: 0 })).toEqual({
    callId: 'list',
    errorCode: '',
    resultJson: JSON.stringify([
      { hash: 'harbor', title: 'Harbor', filename: 'Harbor.epub' },
      { hash: 'atlas', title: 'Atlas', filename: 'Original atlas.PDF' },
    ]),
  });
});

it('omits a deleted book while its previous catalog is still on disk', async () => {
  const previous = useLibraryStore.getState();
  onTestFinished(() => useLibraryStore.setState(previous));
  previous.setLibrary([{ ...book, deletedAt: Date.now() }]);
  expect(await requestLibrary('library.books.list', { offset: 0 })).toMatchObject({
    errorCode: '',
    resultJson: '[]',
  });
});

it.each([
  'library.books.list',
  'library.book.read',
])('withholds an in-place book removed during the last file lookup for %s', async (operation) => {
  const previous = useLibraryStore.getState();
  onTestFinished(() => useLibraryStore.setState(previous));
  previous.setLibrary([{ ...book, filePath: '/books/Harbor.epub' }]);
  let opened = false;
  if (operation === 'library.book.read') {
    openFile.mockImplementationOnce(async () => {
      opened = true;
      return new File(['x'], 'Harbor.epub');
    });
  }
  exists.mockImplementation(async (_path, base) => {
    if (base === 'Books') return false;
    if (operation === 'library.books.list' || opened) previous.setLibrary([]);
    return true;
  });
  const listing = operation === 'library.books.list';
  const result = await requestLibrary(
    operation,
    listing ? { offset: 0 } : { hash: book.hash, offset: 0 },
  );
  expect(useLibraryStore.getState().getBookByHash(book.hash)).toBeUndefined();
  expect(result).toMatchObject(
    listing
      ? { errorCode: '', resultJson: '[]' }
      : { errorCode: 'READEST_LIBRARY_OPERATION_FAILED', resultJson: '' },
  );
});

it('reads from the disk catalog while the active library is still loading', async () => {
  openFile.mockResolvedValueOnce(new File(['x'], 'Harbor.epub'));
  const result = await requestLibrary('library.book.read', { hash: book.hash, offset: 0 });
  expect(JSON.parse(result.resultJson)).toEqual({ data: btoa('x'), eof: true });
});

it.each(['open', 'encode'])('withholds a chunk removed during %s', async (stage) => {
  const previous = useLibraryStore.getState();
  onTestFinished(() => useLibraryStore.setState(previous));
  previous.setLibrary([book]);
  if (stage === 'open') {
    openFile.mockImplementationOnce(async () => {
      previous.setLibrary([]);
      return new File(['x'], 'Harbor.epub');
    });
  } else {
    openFile.mockResolvedValueOnce(new File(['x'], 'Harbor.epub'));
    const read = FileReader.prototype.readAsDataURL;
    const spy = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementationOnce(function (
      this: FileReader,
      blob,
    ) {
      read.call(this, blob);
      fileExists = false;
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
  }
  expect(await requestLibrary('library.book.read', { hash: book.hash, offset: 0 })).toMatchObject({
    errorCode: 'READEST_LIBRARY_OPERATION_FAILED',
    resultJson: '',
  });
});

it.each([
  'book deleted',
  'book unlisted',
  'local copy removed',
  'still available',
])('checks the local book before continuing a cached transfer (%s)', async (change) => {
  const previous = useLibraryStore.getState();
  onTestFinished(() => useLibraryStore.setState(previous));
  previous.setLibrary([book]);
  const stop = new AbortController();
  const replies: { resultJson: string; errorCode: string }[] = [];
  const integration = {
    registerProvider: async () => ({ targetRef: 'test-library' }),
    unregisterProvider: async () => {},
    pollProvider: async () => ({
      calls: [0, BOOK_CHUNK_BYTES].map((offset) => ({
        callId: String(offset),
        targetRef: 'test-library',
        consumerRef: 'browser',
        operation: 'library.book.read',
        inputJson: JSON.stringify({ hash: 'harbor', offset }),
      })),
    }),
    completeProvider: async (reply: (typeof replies)[number]) => {
      replies.push(reply);
      if (change === 'book deleted') previous.setLibrary([{ ...book, deletedAt: Date.now() }]);
      if (change === 'book unlisted') previous.setLibrary([]);
      if (change === 'local copy removed') fileExists = false;
      if (replies.length === 2) stop.abort();
    },
  };
  await servePcLibrary(
    integration as unknown as NimiLocalAppIntegrationClient,
    stop.signal,
    () => {},
  );
  expect(JSON.parse(replies[0]!.resultJson).eof).toBe(false);
  expect(openFile).toHaveBeenCalledTimes(1);
  if (change === 'still available') {
    expect(JSON.parse(replies[1]!.resultJson)).toEqual({ data: btoa('x'), eof: true });
  } else {
    expect(replies[1]).toMatchObject({
      errorCode: 'READEST_LIBRARY_OPERATION_FAILED',
      resultJson: '',
    });
  }
});

it.each([
  ['previous-library', 'browser'],
  ['test-library', ''],
])('does not disclose the book list to an unrelated request (%s, %s)', async (targetRef, consumerRef) => {
  const stop = new AbortController();
  const completeProvider = vi.fn(async () => stop.abort());
  const integration = {
    registerProvider: async () => ({ targetRef: 'test-library' }),
    unregisterProvider: async () => {},
    pollProvider: async () => ({
      calls: [
        {
          callId: 'request',
          targetRef,
          consumerRef,
          operation: 'library.books.list',
          inputJson: '{"offset":0}',
        },
      ],
    }),
    completeProvider,
  };
  await servePcLibrary(
    integration as unknown as NimiLocalAppIntegrationClient,
    stop.signal,
    () => {},
  );
  expect(completeProvider).toHaveBeenCalledWith({
    callId: 'request',
    errorCode: 'READEST_LIBRARY_OPERATION_FAILED',
    resultJson: '',
  });
});
