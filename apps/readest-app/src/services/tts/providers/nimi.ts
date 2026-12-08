import type { NimiAIConfigSnapshot } from '@nimiplatform/sdk/ai';
import { createNimiLocalAppRuntimeScenarioJobClient } from '@nimiplatform/sdk/app';
import { runRuntimeSpeechSynthesize } from '@nimiplatform/kit/features/generation/runtime';
import { getReadestNimiScope } from '@/services/nimi/session';
import { MULTILINGUAL_LANG, type TTSVoice } from '../types';
import {
  SpeechSynthesisFatalError,
  type SpeechProvider,
  type SpeechSynthesisRequest,
} from './types';

const SPEECH_SLOT_ID = 'speech';

function voiceConfiguration(snapshot: NimiAIConfigSnapshot) {
  const selection = snapshot.effectiveSelections.find(
    (entry) => entry.capabilityContract === 'audio.synthesize',
  );
  return snapshot.config && selection?.state === 'ready'
    ? [
        snapshot.record?.slotId ?? SPEECH_SLOT_ID,
        snapshot.revision,
        selection.localLoadoutRevision ?? '',
      ].join('/')
    : '';
}

export class NimiSpeechProvider implements SpeechProvider {
  readonly id = 'nimi-tts';
  readonly label = 'Nimi';
  readonly fallbackVoiceId = 'nimi:default';
  private revision = '';
  private scope?: ReturnType<typeof getReadestNimiScope>;

  constructor(private readonly wordHighlighting: () => boolean = () => false) {}

  async init() {
    return this.revision !== '';
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    const scope = getReadestNimiScope();
    const config = await scope.client.aiConfig.get({ slotId: SPEECH_SLOT_ID });
    scope.signal.throwIfAborted();
    const revision = voiceConfiguration(config);
    if (!revision) {
      this.revision = '';
      this.scope = undefined;
      return [];
    }
    const voices = await scope.client.aiConfig.listOptions({
      kind: 'preset-voices',
      slotId: SPEECH_SLOT_ID,
    });
    scope.signal.throwIfAborted();
    if (voices.kind !== 'preset-voices') throw new Error('Nimi did not return speech voices.');
    this.revision = revision;
    this.scope = scope;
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

  pickDefaultVoice(voices: TTSVoice[]) {
    return voices.find((voice) => voice.id !== this.fallbackVoiceId)?.id ?? this.fallbackVoiceId;
  }

  groupVoices(voices: TTSVoice[]) {
    return [{ id: this.id, name: this.label, voices }];
  }

  cacheScope() {
    return `${this.revision}/${this.wordHighlighting() ? 'word' : 'sentence'}`;
  }

  async synthesize(request: SpeechSynthesisRequest, signal: AbortSignal) {
    const scope = this.scope ?? getReadestNimiScope();
    const active = AbortSignal.any([scope.signal, signal]);
    active.throwIfAborted();
    const config = await scope.client.aiConfig.get({ slotId: SPEECH_SLOT_ID });
    active.throwIfAborted();
    const revision = voiceConfiguration(config);
    if (!revision)
      throw new SpeechSynthesisFatalError('Configure a speech model in Nimi to read aloud.');
    if (this.revision && this.revision !== revision) {
      throw new SpeechSynthesisFatalError('Speech settings changed. Restart Read Aloud.');
    }
    const result = await runRuntimeSpeechSynthesize({
      runtime: {
        ai: createNimiLocalAppRuntimeScenarioJobClient(scope.client.ai, {
          slotId: config.record?.slotId ?? SPEECH_SLOT_ID,
        }),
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
