// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: new AbortController(),
  execute: vi.fn(),
  isIndexed: vi.fn(async () => false),
  getMeta: vi.fn(),
  hybridSearch: vi.fn(),
  saveChunks: vi.fn(async () => undefined),
  saveBM25Index: vi.fn(async () => undefined),
  saveMeta: vi.fn(async () => undefined),
}));

vi.mock('@/services/nimi/session', () => ({
  getReadestNimiScope: () => ({
    client: { ai: { scenario: { execute: h.execute } } },
    signal: h.session.signal,
  }),
}));

vi.mock('@/services/ai/storage/aiStore', () => ({
  aiStore: {
    isIndexed: h.isIndexed,
    getMeta: h.getMeta,
    hybridSearch: h.hybridSearch,
    saveChunks: h.saveChunks,
    saveBM25Index: h.saveBM25Index,
    saveMeta: h.saveMeta,
  },
}));

import { hybridSearch, indexBook } from '@/services/ai/ragService';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';

describe('ragService session boundary', () => {
  beforeEach(() => {
    h.session = new AbortController();
    h.execute.mockReset();
    h.isIndexed.mockReset().mockResolvedValue(false);
    h.getMeta.mockReset().mockResolvedValue({ embeddingModel: 'space-1' });
    h.hybridSearch.mockReset();
    h.saveChunks.mockReset().mockResolvedValue(undefined);
    h.saveBM25Index.mockReset().mockResolvedValue(undefined);
    h.saveMeta.mockReset().mockResolvedValue(undefined);
  });

  it('drops late hybridSearch results if the Nimi session aborts during store lookup', async () => {
    h.execute.mockResolvedValueOnce({
      output: { type: 'text-embed', vectors: [[0.5, 0.5]], spaceId: 'space-1' },
    });
    h.hybridSearch.mockImplementationOnce(async () => {
      h.session.abort();
      return [
        {
          id: 'stale-chunk',
          bookHash: 'book-1',
          sectionIndex: 0,
          pageNumber: 1,
          text: 'Private passage',
          score: 0.9,
          searchMethod: 'hybrid',
        },
      ];
    });

    await expect(hybridSearch('book-1', 'harbor', DEFAULT_AI_SETTINGS, 5)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('stops saving index metadata if the Nimi session aborts mid-save', async () => {
    h.execute.mockResolvedValueOnce({
      output: { type: 'text-embed', vectors: [[0.5, 0.5]], spaceId: 'space-1' },
    });
    h.saveChunks.mockImplementationOnce(async () => {
      h.session.abort();
    });

    const parser = new DOMParser();
    const fakeDoc = parser.parseFromString(
      '<!DOCTYPE html><html><body><p>A quiet harbor signal shines across the bay in the evening wind.</p></body></html>',
      'text/html',
    );

    await expect(
      indexBook(
        {
          sections: [
            {
              id: 's1',
              size: 100,
              linear: 'yes',
              createDocument: async () => fakeDoc,
            },
          ],
          toc: [{ id: 0, label: 'Chapter 1' }],
          metadata: { title: 'Harbor' },
        },
        'book-1',
        DEFAULT_AI_SETTINGS,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(h.saveChunks).toHaveBeenCalledTimes(1);
    expect(h.saveBM25Index).not.toHaveBeenCalled();
    expect(h.saveMeta).not.toHaveBeenCalled();
  });
});
