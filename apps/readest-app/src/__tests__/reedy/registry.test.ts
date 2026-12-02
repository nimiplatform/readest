import { expect, it, vi } from 'vitest';
import { createReedyEmbeddingModel } from '@/services/reedy/models/registry';

vi.mock('@/services/ai/providers', () => ({
  captureBookEmbedding: () => ({
    spaceId: 'book-space',
    dimension: 2,
    embed: async () => [[0.2, 0.8]],
  }),
}));

it('records the vector space and width reported by Runtime', async () => {
  const model = createReedyEmbeddingModel();
  expect(await model.embed(['book'])).toEqual([[0.2, 0.8]]);
  expect(model.id).toBe('book-space');
  expect(model.dim).toBe(2);
});
