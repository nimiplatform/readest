// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { indexBook } from '@/services/ai/ragService';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';

const { saveChunks, embed } = vi.hoisted(() => ({
  saveChunks: vi.fn(),
  embed: vi.fn(async (texts: string[]) => texts.map(() => [1])),
}));
vi.mock('@/services/ai/storage/aiStore', () => ({
  aiStore: { isIndexed: async () => false, saveChunks, saveBM25Index: vi.fn(), saveMeta: vi.fn() },
}));
vi.mock('@/services/ai/providers', () => ({
  captureBookEmbedding: () => ({ signal: new AbortController().signal, spaceId: 'test', embed }),
}));

it('indexes a short Chinese chapter and passes its actual words to the embedding model', async () => {
  const chapter = '第二章 信号旗。管理员升起一面黄色三角旗。';
  const doc = new DOMParser().parseFromString('<p>' + chapter + '</p>', 'text/html');
  await indexBook(
    {
      sections: [
        { id: 'two', size: chapter.length, linear: 'yes', createDocument: async () => doc },
      ],
    },
    'book',
    DEFAULT_AI_SETTINGS,
  );
  expect(embed).toHaveBeenCalledWith([chapter], 'retrieval-document');
  expect(saveChunks).toHaveBeenCalledWith([
    expect.objectContaining({ text: chapter, embedding: [1] }),
  ]);
});

it('describes zero-based progress using the page numbers displayed in the reader', async () => {
  const { buildSystemPrompt } = await import('@/services/ai/prompts');
  const passage = {
    id: 'c',
    bookHash: 'b',
    sectionIndex: 1,
    chapterTitle: '二',
    text: '黄旗',
    pageNumber: 1,
    score: 1,
    searchMethod: 'vector' as const,
  };
  const prompt = buildSystemPrompt('岛上图书馆', '', [passage], 1);
  expect(prompt).toContain('currently on page 2');
  expect(prompt).toContain('[二, Page 2]');
});
