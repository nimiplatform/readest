import { NimiSpeechProvider } from './providers/nimi';
import { slotSignal } from '@/services/nimi/slots';
import { AppService } from '@/types/system';
import { genSSMLRaw } from '@/utils/ssml';
import { TTSClient } from './TTSClient';
import { NativeTTSClient } from './NativeTTSClient';
import { WebSpeechClient } from './WebSpeechClient';
import { WebAudioPlayer } from './WebAudioPlayer';
import type { TTSAudioContext } from './WebAudioPlayer';

export type PronounceStatus = 'playing' | 'ended' | 'error';

export interface PronounceWordOptions {
  appService?: AppService | null;
}

// A dedicated context, isolated from the reader's shared-context TTS so
// pronouncing a word can never resume/suspend or overlap an active read-aloud
// session. Created lazily on first use inside a user gesture (see warmWordAudio).
let dedicatedPlayer: WebAudioPlayer | null = null;
const getPlayer = (): WebAudioPlayer | null => {
  if (typeof AudioContext === 'undefined') return null;
  if (!dedicatedPlayer) {
    dedicatedPlayer = new WebAudioPlayer(() => new AudioContext() as unknown as TTSAudioContext);
  }
  return dedicatedPlayer;
};

// Bumped on every new request so a slower in-flight synth/fetch can detect it
// has been superseded and bail before touching the player or status.
let requestToken = 0;
let fallbackAbort: AbortController | null = null;
let fallbackClient: TTSClient | null = null;

const stopFallback = (): void => {
  fallbackAbort?.abort();
  fallbackAbort = null;
  const client = fallbackClient;
  fallbackClient = null;
  if (client) void client.shutdown().catch(() => {});
};

// Warm (create + resume) the dedicated audio context. MUST be called
// synchronously from the click handler: pronounceWord resumes the context only
// after a network await, outside WebKit's user-gesture window, where resume()
// is rejected by autoplay policy.
export const warmWordAudio = (): void => {
  const player = getPlayer();
  if (player) void player.ensureContext().catch(() => {});
};

export const cancelWordPronounce = (): void => {
  requestToken++;
  getPlayer()?.abortSession();
  stopFallback();
};

const speakViaFallback = async (
  word: string,
  lang: string,
  options: PronounceWordOptions,
  token: number,
  emit: (status: PronounceStatus) => void,
): Promise<void> => {
  // Web Speech is the reader's built-in engine on desktop/web; on the mobile
  // app the native TTS plugin is what actually produces audio.
  const client: TTSClient = options.appService?.isMobile
    ? new NativeTTSClient()
    : new WebSpeechClient();
  fallbackClient = client;
  const controller = new AbortController();
  fallbackAbort = controller;
  try {
    const ready = await client.init();
    if (!ready || token !== requestToken) {
      emit('error');
      return;
    }
    client.setPrimaryLang(lang);
    emit('playing');
    for await (const ev of client.speak(genSSMLRaw(word), controller.signal)) {
      if (ev.code === 'error') {
        emit('error');
        return;
      }
    }
    emit('ended');
  } catch {
    emit('error');
  } finally {
    if (fallbackClient === client) fallbackClient = null;
    if (fallbackAbort === controller) fallbackAbort = null;
    void client.shutdown().catch(() => {});
  }
};

export const pronounceWord = async (
  word: string,
  lang: string | undefined,
  options: PronounceWordOptions,
  onStatus?: (status: PronounceStatus) => void,
): Promise<void> => {
  const token = ++requestToken;
  const emit = (status: PronounceStatus) => {
    if (token === requestToken) onStatus?.(status);
  };

  const trimmed = word.trim();
  if (!trimmed) {
    emit('ended');
    return;
  }
  const voiceLang = lang && lang.length ? lang : 'en';

  // Stop whatever is currently playing (Edge session or fallback client).
  getPlayer()?.abortSession();
  stopFallback();

  const player = getPlayer();
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (player && !isOffline) {
    const speech = slotSignal('speech');
    try {
      const provider = new NimiSpeechProvider();
      const controller = new AbortController();
      fallbackAbort = controller;
      const { audio: data } = await provider.synthesize(
        {
          lang: voiceLang,
          text: trimmed,
          voice: provider.fallbackVoiceId,
          pitch: 1,
        },
        controller.signal,
      );
      if (token !== requestToken || speech.aborted) return;
      const buffer = await player.decode(data);
      if (token !== requestToken || speech.aborted) return;
      const generation = player.startSession((event) => {
        if (event.type === 'session-end') emit('ended');
        else if (event.type === 'context-error') emit('error');
      });
      player.scheduleChunk(generation, buffer, { trimStartSec: 0, mediaScale: 1, gapSec: 0 });
      player.endSession(generation);
      emit('playing');
      return;
    } catch (err) {
      if (token !== requestToken || speech.aborted) return;
      console.warn('[dict-tts] Nimi pronunciation failed, falling back', err);
    }
  }

  if (token !== requestToken) return;
  await speakViaFallback(trimmed, voiceLang, options, token, emit);
};
