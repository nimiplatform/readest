import { describe, expect, it, vi } from 'vitest';
import { extractXRay } from '@/services/xray/extract';
import { NIMI_TRANSLATOR } from '@/services/translators/custom/constants';
import { nimiTextStream } from '@/__tests__/fixtures/nimiTextStream';

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('@/services/ai/providers', () => ({ getReadingModel: capture }));

describe('X-Ray', () => {
  it('requests structured output and keeps only quotes backed by passages', async () => {
    const stream = nimiTextStream();
    capture.mockImplementationOnce(async (abortSignal: AbortSignal) => ({
      model: stream.model,
      abortSignal,
    }));
    const pending = extractXRay(
      NIMI_TRANSLATOR,
      [{ position: 0, text: 'Soon Anna met Boris.', cfiAt: () => 'source' }],
      [],
      { bookTitle: 'Sea', bookAuthor: 'A', sourceLang: 'en', targetLang: 'de' },
      new AbortController().signal,
    );
    stream.send(
      JSON.stringify({
        entities: [
          { name: 'Anna', type: 'character', quotes: [{ passage: 0, text: 'Anna' }] },
          { name: 'Eric', type: 'character', quotes: [{ passage: 0, text: 'Eric' }] },
        ],
      }),
    );
    stream.finish();
    expect((await pending).entities.map((entity) => entity.name)).toEqual(['Anna']);
    expect(stream.inputs[0]?.responseFormat).toBeDefined();
  });
});
