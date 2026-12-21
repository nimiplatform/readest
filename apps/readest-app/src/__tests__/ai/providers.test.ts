import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureBookEmbedding } from '@/services/ai/providers';

const h = vi.hoisted(() => ({ execute: vi.fn(), session: new AbortController() }));
vi.mock('@/services/nimi/session', () => ({
  getReadestNimiScope: () => ({
    client: { ai: { scenario: { execute: h.execute } } },
    signal: h.session.signal,
  }),
}));

describe('Book embeddings', () => {
  beforeEach(() => {
    h.session = new AbortController();
    h.execute.mockReset();
  });
  it('sends the document purpose and refuses to combine batches from different spaces', async () => {
    h.execute.mockResolvedValueOnce({
      output: { type: 'text-embed', vectors: Array(16).fill([1, 0]), spaceId: 'a' },
    });
    h.execute.mockResolvedValueOnce({
      output: { type: 'text-embed', vectors: [[0, 1]], spaceId: 'b' },
    });
    const input = Array.from({ length: 17 }, (_, i) => String(i));
    await expect(captureBookEmbedding().embed(input, 'retrieval-document')).rejects.toThrow(
      'Embedding space changed',
    );
    expect(h.execute.mock.calls[0]![0]).toEqual({
      type: 'text-embed',
      inputs: input.slice(0, 16),
      purpose: 'retrieval-document',
    });
    for (const [, options] of h.execute.mock.calls) {
      expect(options).toMatchObject({ selection: { slotId: 'embed' }, timeoutMs: 60_000 });
    }
  });
  it('discards a response when its originating session disconnects', async () => {
    h.execute.mockImplementation(async () => {
      h.session.abort();
      return { output: { type: 'text-embed', vectors: [[1]], spaceId: 'a' } };
    });
    await expect(captureBookEmbedding().embed(['你好'], 'retrieval-query')).rejects.toThrow();
    expect(h.execute.mock.calls[0]![1].timeoutMs).toBeUndefined();
  });
});
