import type { NimiAIConfigSnapshot } from '@nimiplatform/sdk/ai';
import { createNimiLocalAppRuntimeScenarioJobClient } from '@nimiplatform/sdk/app';
import { runRuntimeSpeechSynthesize } from '@nimiplatform/kit/features/generation/runtime';
import { getReadestNimiScope } from '@/services/nimi/session';
import { readerSelection, slotSignal } from '@/services/nimi/slots';
import { MULTILINGUAL_LANG, type TTSVoice } from '../types';
import { TTSUtils } from '../TTSUtils';
import {
  SpeechSynthesisFatalError,
  type SpeechProvider,
  type SpeechSynthesisRequest,
} from './types';

const SPEECH_SLOT_ID = 'speech';

function voiceConfiguration(snapshot: NimiAIConfigSnapshot, namespace: string) {
  const selected = snapshot.effectiveSelections.find(
    (entry) => entry.capabilityContract === 'audio.synthesize',
  );
  if (!snapshot.config || selected?.state !== 'ready') return null;
  const selection = readerSelection(SPEECH_SLOT_ID, snapshot.revision, selected);
  return { selection, key: JSON.stringify([namespace, selection]) };
}

export class NimiSpeechProvider implements SpeechProvider {
  readonly id = 'nimi-tts';
  readonly label = 'Nimi';
  readonly fallbackVoiceId = 'nimi:default';
  private revision = '';
  private sessionSignal?: AbortSignal;

  constructor(private readonly wordHighlighting: () => boolean = () => false) {}

  async init() {
    return this.revision !== '';
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    const scope = getReadestNimiScope();
    const active = AbortSignal.any([scope.signal, slotSignal('speech')]);
    this.revision = '';
    this.sessionSignal = active;
    const config = await scope.client.aiConfig.get({ slotId: SPEECH_SLOT_ID });
    active.throwIfAborted();
    const current = voiceConfiguration(config, scope.cacheNamespace);
    if (!current) return [];
    const voices = await scope.client.aiConfig.listOptions({
      kind: 'preset-voices',
      slotId: SPEECH_SLOT_ID,
    });
    active.throwIfAborted();
    if (voices.kind !== 'preset-voices') throw new Error('Nimi did not return speech voices.');
    this.revision = current.key;
    return [
      { id: this.fallbackVoiceId, name: 'Default', lang: MULTILINGUAL_LANG },
      ...voices.options.flatMap((voice) =>
        (voice.supportedLangs.length ? voice.supportedLangs : [MULTILINGUAL_LANG]).map((lang) => ({
          id: voice.voiceId,
          name: voice.name,
          lang,
          literalName: true,
        })),
      ),
    ];
  }

  pickDefaultVoice(_voices: TTSVoice[]) {
    return this.fallbackVoiceId;
  }

  groupVoices(voices: TTSVoice[]) {
    return [{ id: this.id, name: this.label, voices }];
  }

  cacheScope() {
    return `${this.revision}/${this.wordHighlighting() ? 'word' : 'sentence'}`;
  }

  get cacheSignal() {
    return this.sessionSignal;
  }

  get downloadScope() {
    return JSON.stringify([this.cacheScope(), TTSUtils.getVoicePreferences(this.id)]);
  }

  private async capture(signal: AbortSignal) {
    this.sessionSignal?.throwIfAborted();
    const scope = getReadestNimiScope();
    const active = AbortSignal.any([scope.signal, slotSignal('speech'), signal]);
    active.throwIfAborted();
    const config = await scope.client.aiConfig.get({ slotId: SPEECH_SLOT_ID });
    active.throwIfAborted();
    const current = voiceConfiguration(config, scope.cacheNamespace);
    if (!current)
      throw new SpeechSynthesisFatalError('Configure a speech model in Nimi to read aloud.');
    if (this.sessionSignal && this.revision !== current.key) {
      throw new SpeechSynthesisFatalError('Speech settings changed. Restart Read Aloud.');
    }
    return { scope, active, selection: current.selection };
  }

  async validateCache(signal: AbortSignal) {
    await this.capture(signal);
  }

  async synthesize(request: SpeechSynthesisRequest, signal: AbortSignal) {
    const { scope, active, selection } = await this.capture(signal);
    const result = await runRuntimeSpeechSynthesize({
      runtime: {
        ai: createNimiLocalAppRuntimeScenarioJobClient(scope.client.ai, { selection }),
      },
      appId: 'io.github.nimiplatform.readest',
      scenarioId: crypto.randomUUID(),
      surfaceId: 'read-aloud',
      text: request.text.trim(),
      language: request.lang,
      ...(request.voice && request.voice !== this.fallbackVoiceId
        ? { voiceRef: { kind: 'preset_voice_id', presetVoiceId: request.voice } as const }
        : {}),
      ...(request.pitch !== 1 ? { pitch: request.pitch } : {}),
      timingMode: this.wordHighlighting() ? 'word' : 'none',
      signal: active,
    });
    active.throwIfAborted();
    if (!result.ok) {
      if (this.wordHighlighting() && result.error.reasonCode === 'AI_MEDIA_OPTION_UNSUPPORTED') {
        throw new SpeechSynthesisFatalError(
          `${result.message} Choose sentence highlighting to request speech without word timings.`,
        );
      }
      throw new SpeechSynthesisFatalError(result.message);
    }
    const artifact = result.output.artifacts.find((entry) => entry.mimeType.startsWith('audio/'));
    if (!artifact?.artifactId) throw new Error('Nimi returned no readable audio.');
    const { bytes } = await scope.client.ai.artifacts.read(artifact.artifactId);
    active.throwIfAborted();
    return {
      audio: Uint8Array.from(bytes).buffer,
      boundaries: (artifact.speechAlignment?.tokens ?? []).map((token) => ({
        text: token.token,
        offset: Number(token.startMs) * 10_000,
        duration: (Number(token.endMs) - Number(token.startMs)) * 10_000,
      })),
    };
  }
}
