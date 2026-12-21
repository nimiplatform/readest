import { createNimiLocalAppVercelLanguageModel } from '@nimiplatform/sdk-adapter-vercel-ai';
import { md5Fingerprint } from '@/utils/md5';
import { getReadestNimiScope } from '@/services/nimi/session';
import { readerSelection, slotSignal } from '@/services/nimi/slots';

const MAIN_SLOT_ID = 'main';
const EMBED_SLOT_ID = 'embed';

/** Capture a single AIConfig revision for every model step in this turn. */
export async function getReadingModel(signal?: AbortSignal) {
  const scope = getReadestNimiScope();
  const abortSignal = AbortSignal.any([
    scope.signal,
    slotSignal('main'),
    ...(signal ? [signal] : []),
  ]);
  abortSignal.throwIfAborted();
  const snapshot = await scope.client.aiConfig.get({ slotId: MAIN_SLOT_ID });
  abortSignal.throwIfAborted();
  const selection = snapshot.effectiveSelections.find(
    (entry) => entry.capabilityContract === 'text.generate',
  );
  if (!snapshot.config || selection?.state !== 'ready') {
    throw new Error('Configure a text model in Nimi to use the reading assistant.');
  }
  const target = readerSelection(MAIN_SLOT_ID, snapshot.revision, selection);
  return {
    cacheKey: md5Fingerprint(JSON.stringify([scope.cacheNamespace, target])),
    model: createNimiLocalAppVercelLanguageModel({
      ai: scope.client.ai,
      executionMode: 'stream',
      selection: target,
    }),
    abortSignal,
    contextWindow: selection.capabilityProfile?.contextWindowTokens,
  };
}

export function captureBookEmbedding(signal?: AbortSignal) {
  const scope = getReadestNimiScope();
  const abortSignal = AbortSignal.any([
    scope.signal,
    slotSignal('embed'),
    ...(signal ? [signal] : []),
  ]);
  let spaceId: string | undefined;
  let dimension: number | undefined;
  return {
    get spaceId() {
      return spaceId;
    },
    get dimension() {
      return dimension;
    },
    signal: abortSignal,
    async embed(
      texts: string[],
      purpose: 'retrieval-document' | 'retrieval-query',
      signal?: AbortSignal,
    ) {
      const callSignal = signal ? AbortSignal.any([abortSignal, signal]) : abortSignal;
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += 16) {
        callSignal.throwIfAborted();
        const { output } = await scope.client.ai.scenario.execute(
          {
            type: 'text-embed',
            inputs: texts.slice(i, i + 16).map((text) => text.trim()),
            purpose,
          },
          {
            signal: callSignal,
            selection: { slotId: EMBED_SLOT_ID },
            // A book batch can include loading the local model before the first embedding.
            ...(purpose === 'retrieval-document' && { timeoutMs: 60_000 }),
          },
        );
        callSignal.throwIfAborted();
        if (output.type !== 'text-embed')
          throw new Error('Nimi returned an unexpected embedding result.');
        if (spaceId && spaceId !== output.spaceId)
          throw new Error('Embedding space changed. Re-index the book.');
        spaceId = output.spaceId;
        dimension = output.vectors[0]!.length;
        for (const vector of output.vectors) vectors.push([...vector]);
      }
      return vectors;
    },
  };
}
