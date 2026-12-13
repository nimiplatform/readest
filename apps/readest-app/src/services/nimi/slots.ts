import type { NimiAIConfigEffectiveSelection } from '@nimiplatform/sdk/ai';

type ReaderSlot = 'main' | 'speech' | 'embed';
const requests = {
  main: new AbortController(),
  speech: new AbortController(),
  embed: new AbortController(),
};

export const slotSignal = (slot: ReaderSlot) => requests[slot].signal;

export function invalidateSlot(slot: ReaderSlot) {
  const previous = requests[slot];
  requests[slot] = new AbortController();
  previous.abort();
}

export function readerSelection(
  slotId: 'main' | 'speech',
  expectedRevision: string,
  selected: NimiAIConfigEffectiveSelection,
) {
  return {
    slotId,
    expectedRevision,
    ...(selected.resource?.oneofKind === 'local' && selected.localLoadoutRevision
      ? {
          expectedLocalLoadoutRef: selected.resource.local.loadoutRef,
          expectedLocalLoadoutRevision: selected.localLoadoutRevision,
        }
      : {}),
  };
}
