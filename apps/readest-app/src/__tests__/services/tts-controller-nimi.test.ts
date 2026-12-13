// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { TTSGranularity } from '@/services/tts/types';
import type { FoliateView } from '@/types/view';
import type { AppService } from '@/types/system';

const h = vi.hoisted(() => ({
  bufferedArgs: [] as unknown[][],
  client: null as TTSClient | null,
  store: { get: async () => null, put: async () => {} },
  available: true,
  hang: false,
}));

function mockClient(name: string): TTSClient {
  return {
    name,
    initialized: false,
    init: vi.fn().mockImplementation(async function (this: { initialized: boolean }) {
      this.initialized = true;
      return true;
    }),
    shutdown: vi.fn().mockResolvedValue(undefined),
    speak: vi.fn().mockImplementation(async function* (): AsyncGenerator<TTSMessageEvent> {
      yield { code: 'end' };
    }),
    pause: vi.fn().mockResolvedValue(true),
    resume: vi.fn().mockResolvedValue(true),
    stop: vi.fn().mockResolvedValue(undefined),
    setPrimaryLang: vi.fn(),
    setRate: vi.fn().mockResolvedValue(undefined),
    setPitch: vi.fn().mockResolvedValue(undefined),
    setVoice: vi.fn().mockResolvedValue(undefined),
    getAllVoices: vi.fn().mockResolvedValue([]),
    getVoices: vi.fn().mockResolvedValue([]),
    getGranularities: vi.fn().mockReturnValue(['sentence'] as TTSGranularity[]),
    getCapabilities: vi.fn().mockReturnValue({
      wordBoundaries: true,
      mediaClock: true,
      gapControl: true,
      liveRateChange: false,
    }),
    getVoiceId: vi.fn().mockReturnValue('voice-1'),
    getSpeakingLang: vi.fn().mockReturnValue('en'),
  };
}

const bufferedExtras = () => ({
  setSentenceGap: vi.fn(),
  setParagraphGap: vi.fn(),
  canDownload: vi.fn().mockReturnValue(true),
  getSectionCacheStatuses: vi.fn().mockResolvedValue(new Map()),
  getCacheBytes: vi.fn().mockResolvedValue(0),
  beginDownloadSections: vi.fn(),
  completeDownloadSections: vi.fn(),
  cancelDownloadSections: vi.fn(),
  clearDownloads: vi.fn(),
});

vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, mockClient('web-speech'));
  }),
}));
vi.mock('@/services/tts/NativeTTSClient', () => ({
  NativeTTSClient: vi.fn(),
}));
vi.mock('@/services/tts/BufferedTTSClient', () => ({
  BufferedTTSClient: vi.fn().mockImplementation(function (
    this: Record<string, unknown>,
    ...args: unknown[]
  ) {
    h.bufferedArgs.push(args);
    Object.assign(this, mockClient('nimi-tts'), bufferedExtras());
    (this['init'] as ReturnType<typeof vi.fn>).mockImplementation(async function (this: {
      initialized: boolean;
    }) {
      if (h.hang) return new Promise<boolean>(() => {});
      this.initialized = h.available;
      return h.available;
    });
    (this['getAllVoices'] as ReturnType<typeof vi.fn>).mockImplementation(() =>
      h.hang ? new Promise(() => {}) : Promise.resolve(VOICES),
    );
    h.client = this as unknown as TTSClient;
  }),
}));
vi.mock('@/services/tts/providers/bookCacheStore', async (orig) => ({
  ...(await orig<typeof import('@/services/tts/providers/bookCacheStore')>()),
  createBookTTSCacheStore: vi.fn(() => h.store),
}));
vi.mock('@/services/tts/TTSUtils', () => ({
  TTSUtils: {
    getPreferredClient: vi.fn().mockReturnValue(null),
    getPreferredClientForLang: vi.fn().mockReturnValue(null),
    setPreferredClient: vi.fn(),
    setPreferredVoice: vi.fn(),
    getPreferredVoice: vi.fn().mockReturnValue(null),
  },
}));
vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: 'highlightFn' } }));
vi.mock('@/utils/node', () => ({ createRejectFilter: vi.fn(() => () => 1) }));

import { TTSController } from '@/services/tts/TTSController';
import { invalidateSlot } from '@/services/nimi/slots';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { CachingProvider } from '@/services/tts/providers/cache';
import { createBookTTSCacheStore } from '@/services/tts/providers/bookCacheStore';

const VOICES = [{ id: 'reader-a', name: 'Reader A', lang: 'en-US' }];
const view = {
  renderer: { primaryIndex: 0, getContents: vi.fn().mockReturnValue([]) },
  book: { sections: [] },
  language: { isCJK: false },
  tts: null,
} as unknown as FoliateView;
const appService = { isAndroidApp: false, isIOSApp: false } as unknown as AppService;

let controller: TTSController;
const nimi = () => h.client as TTSClient & ReturnType<typeof bufferedExtras>;

beforeEach(() => {
  h.bufferedArgs = [];
  h.available = true;
  vi.mocked(TTSUtils.getPreferredClient).mockReturnValue(null);
  vi.mocked(TTSUtils.getPreferredClientForLang).mockReturnValue(null);
  vi.mocked(createBookTTSCacheStore).mockClear();
  controller = new TTSController(appService, view, true);
});

afterEach(() => vi.clearAllMocks());

describe('construction', () => {
  test('a speech change stops the old reader and refreshes voices without restarting it', async () => {
    await controller.init();
    const reader = nimi();
    invalidateSlot('main');
    expect(reader.stop).not.toHaveBeenCalled();
    invalidateSlot('speech');
    await vi.waitFor(() => expect(reader.init).toHaveBeenCalledTimes(2));
    expect(reader.stop).toHaveBeenCalledOnce();
    expect(reader.speak).not.toHaveBeenCalled();
    await controller.shutdown();
    invalidateSlot('speech');
    expect(reader.init).toHaveBeenCalledTimes(2);
  });

  test('Nimi speech uses the book cache when available', () => {
    expect(createBookTTSCacheStore).toHaveBeenCalledTimes(1);
    const provider = h.bufferedArgs[0]![0];
    expect(provider).toBeInstanceOf(CachingProvider);
    expect((provider as CachingProvider).id).toBe('nimi-tts');
  });

  test('without a cache store the provider is used directly', () => {
    vi.mocked(createBookTTSCacheStore).mockReturnValueOnce(null);
    h.bufferedArgs = [];
    new TTSController(appService, view, true);
    expect(h.bufferedArgs[0]![0]).not.toBeInstanceOf(CachingProvider);
  });
});

describe('init', () => {
  test('an engine that never answers does not hold up init or the other engines', async () => {
    vi.useFakeTimers();
    h.hang = true;
    try {
      vi.mocked(TTSUtils.getPreferredClient).mockReturnValue('nimi-tts');
      let done = false;
      void controller.init().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(done).toBe(true);
      expect(controller.ttsClient.name).toBe('web-speech');
    } finally {
      h.hang = false;
      vi.useRealTimers();
    }
  });

  test('Nimi speech is selected when the Runtime voice service is available', async () => {
    await controller.init();
    expect(nimi().init).toHaveBeenCalled();
    expect(controller.ttsClient).toBe(nimi());
    expect(controller.ttsNimiVoices).toEqual(VOICES);
  });

  test('a remembered system speech preference wins over Nimi', async () => {
    vi.mocked(TTSUtils.getPreferredClient).mockReturnValue('web-speech');
    await controller.init();
    expect(controller.ttsClient).toBe(controller.ttsWebClient);
  });
});

test('the voice picker combines the Runtime and platform catalogs', async () => {
  await controller.init();
  vi.mocked(nimi().getVoices).mockResolvedValue([{ id: 'nimi-tts', name: 'Nimi', voices: VOICES }]);
  vi.mocked(controller.ttsWebClient.getVoices).mockResolvedValue([
    { id: 'web-speech', name: 'Web Speech', voices: [] },
  ]);
  expect((await controller.getVoices('en')).map((group) => group.id)).toEqual([
    'nimi-tts',
    'web-speech',
  ]);
});

test('choosing voices switches their engine and saves the per-language preference', async () => {
  await controller.init();
  await controller.setLang('en-GB');
  await controller.setVoice('system-voice', 'en');
  expect(controller.ttsClient).toBe(controller.ttsWebClient);
  await controller.setVoice('reader-a', 'en');
  expect(controller.ttsClient).toBe(nimi());
  expect(TTSUtils.setPreferredClient).toHaveBeenCalledWith('nimi-tts', 'en-GB');
  expect(nimi().setVoice).toHaveBeenCalledWith('reader-a');
});

test('uses the remembered language engine when it is available', async () => {
  await controller.init();
  vi.mocked(TTSUtils.getPreferredClientForLang).mockReturnValue('web-speech');
  await controller.setLang('fr');
  expect(controller.ttsClient).toBe(controller.ttsWebClient);
});
describe('speech output settings', () => {
  test('primary language, gaps and shutdown', async () => {
    await controller.init();
    await controller.setPrimaryLang('en');
    controller.setSentenceGap(0.2);
    controller.setParagraphGap(0.5);
    await controller.shutdown();
    expect(nimi().setPrimaryLang).toHaveBeenCalledWith('en');
    expect(nimi().setSentenceGap).toHaveBeenCalledWith(0.2);
    expect(nimi().setParagraphGap).toHaveBeenCalledWith(0.5);
    expect(nimi().shutdown).toHaveBeenCalled();
  });
});

test('downloads use the Nimi speech cache', async () => {
  await controller.init();
  await controller.clearDownloads();
  await controller.beginDownloadSections([1]);
  expect(nimi().clearDownloads).toHaveBeenCalledTimes(1);
  expect(nimi().beginDownloadSections).toHaveBeenCalledWith([1]);
  expect(controller.canDownload()).toBe(true);
});
