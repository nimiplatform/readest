import type { NimiAppScope } from '@nimiplatform/kit/core/app-session';

export const LIBRARY_INTEGRATION = 'io.github.nimiplatform.readest.library.v1';
export const BOOK_CHUNK_BYTES = 96 * 1024;
export interface PcBook {
  hash: string;
  title: string;
  filename: string;
}

export async function invokeLibrary(
  scope: NimiAppScope,
  targetRef: string,
  operation: string,
  input: unknown,
) {
  const api = scope.client.integration;
  scope.signal.throwIfAborted();
  let call = await api.invoke({ targetRef, operation, inputJson: JSON.stringify(input) });
  while (call.status === 'accepted') {
    scope.signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 100));
    call = await api.getCall({ callId: call.callId });
  }
  scope.signal.throwIfAborted();
  if (call.status !== 'completed') throw new Error(call.errorCode || call.status);
  return JSON.parse(call.resultJson) as unknown;
}

export async function getPcBooks(scope: NimiAppScope, targetRef: string) {
  const books: PcBook[] = [];
  for (;;) {
    const page = await invokeLibrary(scope, targetRef, 'library.books.list', {
      offset: books.length,
    });
    if (
      !Array.isArray(page) ||
      page.length > 40 ||
      page.some(
        (book) =>
          !book ||
          typeof book.hash !== 'string' ||
          typeof book.title !== 'string' ||
          typeof book.filename !== 'string',
      )
    )
      throw new Error('Invalid PC library listing.');
    books.push(...page);
    if (page.length < 40) return books;
  }
}

export async function readPcBook(scope: NimiAppScope, targetRef: string, book: PcBook) {
  const chunks: ArrayBuffer[] = [];
  let offset = 0;
  for (;;) {
    const result = await invokeLibrary(scope, targetRef, 'library.book.read', {
      hash: book.hash,
      offset,
    });
    if (
      !result ||
      typeof result !== 'object' ||
      !('data' in result) ||
      typeof result.data !== 'string' ||
      result.data.length > (BOOK_CHUNK_BYTES / 3) * 4 ||
      !('eof' in result) ||
      typeof result.eof !== 'boolean'
    )
      throw new Error('Invalid book data from PC.');
    const chunk = Uint8Array.from(atob(result.data), (char) => char.charCodeAt(0));
    chunks.push(chunk.buffer);
    offset += chunk.byteLength;
    if (result.eof) return new File(chunks, book.filename);
    if (chunk.byteLength !== BOOK_CHUNK_BYTES) throw new Error('Incomplete book data from PC.');
  }
}
