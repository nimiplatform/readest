import { beforeEach, expect, it, vi } from 'vitest';
import { nimiTextStream } from '@/__tests__/fixtures/nimiTextStream';
import { NIMI_TRANSLATOR } from '@/services/translators/custom/constants';
import { generateChatText } from '@/services/translators/custom/nimi';

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('@/services/ai/providers', () => ({ getReadingModel: capture }));
beforeEach(() => capture.mockReset());

it('uses the Runtime selection even when an imported translator stores vendor-specific options', async () => {
  const stream = nimiTextStream();
  capture.mockImplementation(async (abortSignal: AbortSignal) => ({
    model: stream.model,
    abortSignal,
  }));
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  try {
    const pending = generateChatText(
      { ...NIMI_TRANSLATOR, baseUrl: 'http://unused.invalid', thinking: 'off' },
      {
        system: 'Translate',
        prompt: '你好',
        maxRetries: 0,
        abortSignal: new AbortController().signal,
        onText: () => {},
      },
    );
    stream.send('Hello');
    stream.finish();
    expect(await pending).toBe('Hello');
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});
