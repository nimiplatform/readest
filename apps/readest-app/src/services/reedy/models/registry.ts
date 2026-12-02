import { captureBookEmbedding, getReadingModel } from '@/services/ai/providers';
import type { ChatModel } from './ChatModel';
import type { EmbeddingModel } from './EmbeddingModel';

export function createReedyEmbeddingModel(): EmbeddingModel {
  let spaceId = '';
  let dimension = 0;
  return {
    get id() {
      return spaceId;
    },
    get dim() {
      return dimension;
    },
    batchSize: 16,
    async embed(texts, options) {
      const capture = captureBookEmbedding(options?.signal);
      const vectors = await capture.embed(texts, options?.purpose ?? 'retrieval-document');
      if (capture.spaceId) {
        spaceId = capture.spaceId;
        dimension = capture.dimension!;
      }
      return vectors;
    },
  };
}

export function createReedyModels(): { chat: ChatModel; embedding: EmbeddingModel } {
  return {
    chat: {
      id: 'text.generate',
      contextWindow: 8192,
      reservedOutput: 1024,
      supportsTools: true,
      capture: getReadingModel,
    },
    embedding: createReedyEmbeddingModel(),
  };
}
