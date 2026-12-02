import { createNimiLocalAppVercelLanguageModel } from '@nimiplatform/sdk-adapter-vercel-ai';
import { getReadestNimiScope } from '@/services/nimi/session';

/** Capture a single AIConfig revision for every model step in this turn. */
export async function getReadingModel(signal?: AbortSignal) {
  const scope = getReadestNimiScope();
  const abortSignal = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
  abortSignal.throwIfAborted();
  const snapshot = await scope.client.aiConfig.get();
  abortSignal.throwIfAborted();
  const selection = snapshot.effectiveSelections.find(
    (entry) => entry.capabilityContract === 'text.generate',
  );
  if (!snapshot.config || selection?.state !== 'ready') {
    throw new Error('Configure a text model in Nimi to use the reading assistant.');
  }
  return {
    model: createNimiLocalAppVercelLanguageModel({
      ai: scope.client.ai,
      executionMode: 'stream',
      configuration: {
        configRef: snapshot.record?.configRef ?? 'main',
        expectedRevision: snapshot.revision,
        ...(selection.resource?.oneofKind === 'local' && selection.localLoadoutRevision
          ? {
              expectedLocalLoadoutRef: selection.resource.local.loadoutRef,
              expectedLocalLoadoutRevision: selection.localLoadoutRevision,
            }
          : {}),
      },
    }),
    abortSignal,
    contextWindow: selection.contextWindowTokens,
  };
}

export function captureBookEmbedding(signal?: AbortSignal) {
  const scope = getReadestNimiScope();
  const abortSignal = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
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
          { signal: callSignal },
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
