import { expect, it, vi } from 'vitest';
import type { NimiLocalAppIntegrationClient } from '@nimiplatform/sdk/app';
import { servePcLibrary } from '@/services/nimi/library-provider';

vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  default: {
    getAppService: async () => ({
      exists: async () => true,
      readDirectory: async () => [],
      loadLibraryBooks: async () => [
        { hash: 'harbor', title: 'Harbor', originalFilename: 'Harbor.txt', format: 'EPUB' },
        { hash: 'atlas', title: 'Atlas', originalFilename: 'Original atlas.PDF', format: 'PDF' },
      ],
    }),
  },
}));

it('lists the delivered format after conversion and preserves an original PDF filename', async () => {
  const stop = new AbortController();
  const completeProvider = vi.fn(async () => stop.abort());
  const integration = {
    registerProvider: async () => ({ targetRef: 'test-library' }),
    unregisterProvider: async () => {},
    pollProvider: async () => ({
      calls: [
        {
          callId: 'list',
          targetRef: 'test-library',
          consumerRef: 'browser',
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
    callId: 'list',
    errorCode: '',
    resultJson: JSON.stringify([
      { hash: 'harbor', title: 'Harbor', filename: 'Harbor.epub' },
      { hash: 'atlas', title: 'Atlas', filename: 'Original atlas.PDF' },
    ]),
  });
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
