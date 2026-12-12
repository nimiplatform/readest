import type { NimiLocalAppIntegrationClient } from '@nimiplatform/sdk/app';
import { resolveBookContentSource } from '@/services/bookContent';
import type { PcBook } from './library-integration';
import environmentConfig from '@/services/environment';
import { getFileExtension, getFilename } from '@/utils/path';
import { BOOK_CHUNK_BYTES, LIBRARY_INTEGRATION } from './library-integration';

const offset = { type: 'integer', minimum: 0 };
const string = { type: 'string' };
function object(properties: Record<string, unknown>) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}
function operation(name: string, displayName: string, input: object, output: object) {
  return {
    name,
    displayName,
    description: displayName,
    inputSchemaJson: JSON.stringify(input),
    outputSchemaJson: JSON.stringify(output),
    effect: 'read',
    supportsCancel: false,
    retryPolicy: 'none',
  };
}

export async function servePcLibrary(
  integration: NimiLocalAppIntegrationClient,
  signal: AbortSignal,
  onReady: () => void,
) {
  const app = await environmentConfig.getAppService();
  const files = { exists: app.exists.bind(app), readDir: app.readDirectory.bind(app) };
  signal.throwIfAborted();
  const target = await integration.registerProvider({
    integrationId: LIBRARY_INTEGRATION,
    displayName: 'Readest library on this PC',
    skill:
      'Browse or import books from this Readest library. A permitted consumer can read book titles and complete book contents.',
    operations: [
      operation('library.books.list', 'List books', object({ offset }), {
        type: 'array',
        maxItems: 40,
        items: object({ hash: string, title: string, filename: string }),
      }),
      operation(
        'library.book.read',
        'Read a book',
        object({ hash: string, offset }),
        object({ data: string, eof: { type: 'boolean' } }),
      ),
    ],
  });
  const unregister = () =>
    void integration.unregisterProvider({ targetRef: target.targetRef }).catch(() => undefined);
  if (signal.aborted) {
    unregister();
    return;
  }
  signal.addEventListener('abort', unregister, { once: true });
  onReady();
  const opened = new Map<string, { hash: string; file: File }>();
  try {
    while (!signal.aborted) {
      const batch = await integration.pollProvider({ waitMs: 25000 });
      for (const call of batch.calls) {
        signal.throwIfAborted();
        let result: unknown;
        let errorCode = '';
        try {
          if (call.targetRef !== target.targetRef || !call.consumerRef) {
            throw new Error('The library request is no longer active.');
          }
          const input = JSON.parse(call.inputJson);
          if (call.operation === 'library.books.list') {
            const listed: PcBook[] = [];
            let local = 0;
            for (const book of await app.loadLibraryBooks()) {
              signal.throwIfAborted();
              if (book.deletedAt) continue;
              const source = await resolveBookContentSource(files, book);
              if (source.kind !== 'managed' && source.kind !== 'external') continue;
              if (local++ < input.offset) continue;
              const storedName = getFilename(source.path);
              const original = book.originalFilename;
              listed.push({
                hash: book.hash,
                title: book.title,
                // A converted import keeps its original name in the catalog, but sends the stored bytes.
                filename:
                  original && getFileExtension(original) === getFileExtension(storedName)
                    ? original
                    : storedName,
              });
              if (listed.length === 40) break;
            }
            result = listed;
          } else if (call.operation === 'library.book.read') {
            let transfer = opened.get(call.consumerRef);
            if (!transfer || input.offset === 0 || transfer.hash !== input.hash) {
              const book = (await app.loadLibraryBooks()).find(
                (book) => book.hash === input.hash && !book.deletedAt,
              );
              if (!book) throw new Error('Book unavailable.');
              const source = await resolveBookContentSource(files, book);
              if (source.kind !== 'managed' && source.kind !== 'external')
                throw new Error('Book unavailable on this PC.');
              transfer = { hash: book.hash, file: await app.openFile(source.path, source.base) };
              opened.set(call.consumerRef, transfer);
            }
            const data = transfer.file.slice(input.offset, input.offset + BOOK_CHUNK_BYTES);
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onerror = () => reject(reader.error);
              reader.onload = () => resolve(String(reader.result));
              reader.readAsDataURL(data);
            });
            const eof = input.offset + data.size >= transfer.file.size;
            result = { data: dataUrl.slice(dataUrl.indexOf(',') + 1), eof };
            if (eof) opened.delete(call.consumerRef);
          } else throw new Error('Unknown operation.');
        } catch {
          errorCode = 'READEST_LIBRARY_OPERATION_FAILED';
        }
        signal.throwIfAborted();
        await integration.completeProvider({
          callId: call.callId,
          resultJson: errorCode ? '' : JSON.stringify(result),
          errorCode,
        });
      }
    }
  } finally {
    opened.clear();
    signal.removeEventListener('abort', unregister);
    if (!signal.aborted) unregister();
  }
}
