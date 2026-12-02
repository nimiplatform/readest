// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { nimiTextStream } from '@/__tests__/fixtures/nimiTextStream';
const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('@/services/ai/providers', () => ({ getReadingModel: capture }));

import {
  __clearContextCacheForTests,
  lookupInContext,
} from '@/services/dictionaries/contextDictionary';
import type { CustomTranslator } from '@/types/translation';
import { loadSDK } from '@/services/translators/custom/nimi';

const translator: CustomTranslator = {
  id: 'stream-test',
  type: 'openai-compatible',
  name: 'Local model',
  baseUrl: 'http://localhost:11434/v1',
  model: 'local',
  addedAt: 1,
  updatedAt: 1,
};
const input = { text: 'bank', before: 'river', after: '', targetLang: 'en' };

const responseStream = () => {
  const stream = nimiTextStream();
  capture.mockImplementationOnce(async (abortSignal: AbortSignal) => ({
    model: stream.model,
    abortSignal,
  }));
  return stream;
};

// Flush the real SDK's stream pipeline without advancing request timers.
const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

describe('context dictionary streaming (#7279)', () => {
  beforeEach(async () => {
    await loadSDK();
    vi.useFakeTimers();
    capture.mockReset();
    __clearContextCacheForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests SSE and publishes a partial JSON entry before generation finishes', async () => {
    const stream = responseStream();
    const onUpdate = vi.fn();
    const options = {
      onUpdate,
    };
    const pending = lookupInContext(translator, input, new AbortController().signal, options);
    await settle();
    expect(capture).toHaveBeenCalledOnce();
    stream.send('{"headword":"bank","definition":"the river');
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ definition: 'the river' }));
    stream.send(' side","examples":[],"synonyms":[]}');
    stream.finish();
    expect((await pending).definition).toBe('the river side');
  });

  it('keeps an active response alive beyond 60 seconds, including streamed text', async () => {
    const stream = responseStream();
    const pending = lookupInContext(translator, input, new AbortController().signal);
    const outcome = pending.then(
      (value) => value,
      (error) => error,
    );
    await settle();
    await vi.advanceTimersByTimeAsync(45_000);
    stream.send(' ');
    await settle();
    await vi.advanceTimersByTimeAsync(45_000);
    const signal = capture.mock.calls[0]![0] as AbortSignal;
    expect(signal.aborted).toBe(false);
    stream.send('{"definition":"river side"}');
    stream.finish();
    expect(await outcome).toMatchObject({ definition: 'river side' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signal.aborted).toBe(false);
  });

  it('streams custom Markdown while withholding an incomplete leading reasoning block', async () => {
    const stream = responseStream();
    const onUpdate = vi.fn();
    const options = {
      systemPrompt: 'Explain the meaning.',
      onUpdate,
    };
    const pending = lookupInContext(translator, input, new AbortController().signal, options);
    await settle();
    stream.send('<think>private reasoning');
    await settle();
    expect(onUpdate).not.toHaveBeenCalled();
    stream.send('</think>\n**River**');
    await settle();
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ markdown: '**River**' }));
    stream.finish();
    await pending;
  });

  it('times out an idle stream and still cancels when the popup closes', async () => {
    for (const closePopup of [false, true]) {
      const stream = responseStream();
      const caller = new AbortController();
      const pending = lookupInContext(translator, input, caller.signal);
      const assertion = expect(pending).rejects.toThrow();
      await settle();
      stream.send('{"definition":"partial');
      await settle();
      const signal = capture.mock.calls.at(-1)![0] as AbortSignal;
      if (closePopup) caller.abort();
      else await vi.advanceTimersByTimeAsync(60_001);
      expect(signal.aborted).toBe(true);
      stream.finish();
      await assertion;
    }
  });

  it('surfaces a Runtime stream failure and requests new output on an explicit retry', async () => {
    const stream = responseStream();
    const assertion = expect(
      lookupInContext(translator, input, new AbortController().signal),
    ).rejects.toThrow();
    await settle();
    stream.send('{"definition":"partial');
    await settle();
    stream.fail('connection lost');
    await assertion;
    const next = responseStream();
    const pending = lookupInContext(translator, input, new AbortController().signal);
    next.send('{"definition":"river side"}');
    next.finish();
    expect((await pending).definition).toBe('river side');
    expect(capture).toHaveBeenCalledTimes(2);
  });
});
