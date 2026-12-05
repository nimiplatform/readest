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
      calls: [{ callId: 'list', operation: 'library.books.list', inputJson: '{"offset":0}' }],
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
