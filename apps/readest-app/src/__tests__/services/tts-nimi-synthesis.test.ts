// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { NimiSpeechProvider } from '@/services/tts/providers/nimi';
import { CachingProvider } from '@/services/tts/providers/cache';

const h = vi.hoisted(() => ({
  config: vi.fn(),
  list: vi.fn(),
  job: vi.fn(),
  read: vi.fn(),
  scope: new AbortController(),
}));
vi.mock('@/services/nimi/session', () => ({
  getReadestNimiScope: () => ({
    client: {
      aiConfig: { get: h.config, listOptions: h.list },
      ai: { artifacts: { read: h.read } },
    },
    signal: h.scope.signal,
  }),
}));
vi.mock('@nimiplatform/kit/features/generation/runtime', () => ({
  runRuntimeSpeechSynthesize: h.job,
}));

const req = { text: '  春天  ', voice: 'reader-voice', lang: 'zh', pitch: 1 };
function selectRevision(revision: string) {
  h.config.mockResolvedValue({
    config: {},
    revision,
    effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }],
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.scope = new AbortController();
  selectRevision('1');
  h.list.mockResolvedValue({
    kind: 'preset-voices',
    options: [{ voiceId: 'reader-voice', name: 'Voice', supportedLangs: ['zh'] }],
  });
  h.job.mockResolvedValue({
    ok: true,
    output: {
      artifacts: [
        {
          artifactId: 'speech',
          mimeType: 'audio/wav',
          speechAlignment: { tokens: [{ token: '春天', startMs: 10, endMs: 65 }] },
        },
      ],
    },
  });
  h.read.mockResolvedValue({ bytes: new Uint8Array([10, 20]) });
});

it('uses the selected voice and maps the returned audio and word times into reader units', async () => {
  const speech = new NimiSpeechProvider(() => true);
  await speech.getAllVoices();
  const result = await speech.synthesize(req, new AbortController().signal);
  expect(h.job).toHaveBeenCalledWith(
    expect.objectContaining({
      text: '春天',
      language: 'zh',
      timingMode: 'word',
      voiceRef: { kind: 'preset_voice_id', presetVoiceId: 'reader-voice' },
    }),
  );
  expect(h.read).toHaveBeenCalledWith('speech');
  expect(Array.from(new Uint8Array(result.audio))).toEqual([10, 20]);
  expect(result.boundaries).toEqual([{ text: '春天', offset: 100_000, duration: 550_000 }]);
});

it('identifies unsupported word timings without exposing the Runtime error', async () => {
  h.job.mockResolvedValue({
    ok: false,
    error: { reasonCode: 'AI_MEDIA_OPTION_UNSUPPORTED' },
    message: 'Runtime details',
  });
  const speech = new NimiSpeechProvider(() => true);
  await expect(speech.synthesize(req, h.scope.signal)).rejects.toMatchObject({
    name: 'SpeechSynthesisFatalError',
    message: 'NIMI_WORD_HIGHLIGHT_UNSUPPORTED',
  });
  await expect(new NimiSpeechProvider().synthesize(req, h.scope.signal)).rejects.toThrow(
    'Runtime details',
  );
});

it('passes the default voice and sentence highlights to the configured Runtime route', async () => {
  const speech = new NimiSpeechProvider();
  await speech.getAllVoices();
  await speech.synthesize({ ...req, voice: speech.fallbackVoiceId }, new AbortController().signal);
  const call = h.job.mock.calls[0]![0];
  expect(call.timingMode).toBe('none');
  expect(call).not.toHaveProperty('voiceRef');
});

it('never publishes late audio after session invalidation during artifact read', async () => {
  const speech = new NimiSpeechProvider();
  await speech.getAllVoices();
  h.read.mockImplementationOnce(async () => {
    h.scope.abort();
    return { bytes: new Uint8Array([4]) };
  });
  await expect(speech.synthesize(req, new AbortController().signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
});

it('reuses cached speech only for the same selected route, voice and timing mode', async () => {
  let words = false;
  const provider = new NimiSpeechProvider(() => words);
  const cached = new CachingProvider(provider, { get: async () => null, put: async () => {} });
  const signal = new AbortController().signal;
  await cached.getAllVoices();
  await cached.synthesize(req, signal);
  await cached.synthesize(req, signal);
  expect(h.job).toHaveBeenCalledTimes(1);
  words = true;
  await cached.synthesize(req, signal);
  await cached.synthesize({ ...req, voice: 'second-voice' }, signal);
  selectRevision('2');
  await cached.getAllVoices();
  await cached.synthesize(req, signal);
  expect(h.job).toHaveBeenCalledTimes(4);
});

it('validates cached narration on a revision-only change without a voice lookup', async () => {
  const cached = new CachingProvider(new NimiSpeechProvider(), {
    get: async () => null,
    put: async () => {},
  });
  const signal = new AbortController().signal;
  await cached.getAllVoices();
  await cached.synthesize(req, signal);
  selectRevision('2');
  await expect(cached.synthesize(req, signal)).rejects.toThrow('Speech settings changed');
  expect(h.job).toHaveBeenCalledTimes(1);
  await cached.getAllVoices();
  await cached.synthesize(req, signal);
  expect(h.job).toHaveBeenCalledTimes(2);
});

it('rejects a persistent cache hit that arrives after revocation', async () => {
  const cached = new CachingProvider(new NimiSpeechProvider(), {
    get: async () => {
      h.scope.abort();
      return { audio: new ArrayBuffer(4), boundaries: [] };
    },
    put: async () => {},
  });
  await cached.getAllVoices();
  await expect(cached.synthesize(req, new AbortController().signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(h.job).not.toHaveBeenCalled();
});
