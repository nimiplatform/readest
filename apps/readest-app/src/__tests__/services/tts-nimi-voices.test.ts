// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { NimiSpeechProvider } from '@/services/tts/providers/nimi';
import { MULTILINGUAL_LANG } from '@/services/tts/types';

const h = vi.hoisted(() => ({
  config: vi.fn(),
  submit: vi.fn(),
  voices: vi.fn(),
  signal: new AbortController().signal,
}));
vi.mock('@/services/nimi/session', () => ({
  getReadestNimiScope: () => ({
    client: {
      aiConfig: { get: h.config, listOptions: h.voices },
      ai: { scenarioJobs: { submit: h.submit } },
    },
    signal: h.signal,
  }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  h.config.mockResolvedValue({
    config: {},
    revision: '1',
    effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }],
  });
  h.voices.mockResolvedValue({
    kind: 'preset-voices',
    options: [
      { voiceId: 'local-one', name: 'Reader', supportedLangs: ['de-DE', 'en-US'] },
      { voiceId: 'global', name: 'Polyglot', supportedLangs: [] },
    ],
  });
});

it('lists the active preset voices with their available languages', async () => {
  const provider = new NimiSpeechProvider();
  const voices = await provider.getAllVoices();
  expect(h.voices).toHaveBeenCalledWith({ kind: 'preset-voices', slotId: 'speech' });
  expect(voices.map((v) => [v.id, v.lang])).toEqual([
    [provider.fallbackVoiceId, MULTILINGUAL_LANG],
    ['local-one', 'de-DE'],
    ['local-one', 'en-US'],
    ['global', MULTILINGUAL_LANG],
  ]);
  expect(provider.groupVoices(voices)).toEqual([{ id: 'nimi-tts', name: 'Nimi', voices }]);
  expect(provider.pickDefaultVoice(voices)).toBe(provider.fallbackVoiceId);
});

it('sends the captured speech selection through Kit and the SDK job adapter', async () => {
  h.config.mockResolvedValue({
    config: {},
    revision: '6',
    effectiveSelections: [
      {
        capabilityContract: 'audio.synthesize',
        state: 'ready',
        resource: { oneofKind: 'local', local: { loadoutRef: 'reader' } },
        localLoadoutRevision: '9',
      },
    ],
  });
  h.submit.mockRejectedValue(new Error('test submission stopped'));
  const provider = new NimiSpeechProvider();
  await provider.getAllVoices();
  await expect(
    provider.synthesize({ text: 'A line.', voice: 'local-one', pitch: 1, lang: 'en-US' }, h.signal),
  ).rejects.toThrow();
  expect(h.submit).toHaveBeenCalledTimes(1);
  expect(h.submit.mock.calls[0]?.[1]).toMatchObject({
    selection: {
      slotId: 'speech',
      expectedRevision: '6',
      expectedLocalLoadoutRef: 'reader',
      expectedLocalLoadoutRevision: '9',
    },
  });
});

it('shows a failed catalog request and reloads it on the next explicit lookup', async () => {
  const provider = new NimiSpeechProvider();
  h.voices.mockRejectedValueOnce(new Error('Connection closed'));
  await expect(provider.getAllVoices()).rejects.toThrow('Connection closed');
  expect(await provider.getAllVoices()).toHaveLength(4);
  expect(h.voices).toHaveBeenCalledTimes(2);
});

it('requires a new speech session after its model selection changes', async () => {
  const provider = new NimiSpeechProvider();
  await provider.getAllVoices();
  h.config.mockResolvedValue({
    config: {},
    revision: '2',
    effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'ready' }],
  });
  await expect(
    provider.synthesize({ text: 'A line.', voice: 'local-one', pitch: 1, lang: 'en-US' }, h.signal),
  ).rejects.toThrow('Speech settings changed');
});

it('leaves local system narration available when the Nimi speech model is not ready', async () => {
  const provider = new NimiSpeechProvider();
  h.config.mockResolvedValue({
    config: {},
    revision: '2',
    effectiveSelections: [{ capabilityContract: 'audio.synthesize', state: 'missing' }],
  });
  expect(await provider.getAllVoices()).toEqual([]);
  expect(await provider.init()).toBe(false);
  expect(h.voices).not.toHaveBeenCalled();
});
