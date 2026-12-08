import { getNimiShell, type NimiAppScope } from '@nimiplatform/app-shell';
import type { NimiLocalAppClient } from '@nimiplatform/sdk/app';
import { servePcLibrary } from './library-provider';

let sharing: AbortController | undefined;
let status = '';
const listeners = new Set<() => void>();
function announce(next: string) {
  status = next;
  for (const fn of listeners) fn();
}
export const getLibrarySharingStatus = () => status;
export const subscribeLibrarySharing = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function stopLibrarySharing() {
  sharing?.abort();
  sharing = undefined;
  announce('');
}

export function startLibrarySharing() {
  const scope = getNimiShell()?.scope as NimiAppScope<NimiLocalAppClient> | null | undefined;
  if (!scope) {
    announce('Connect Readest to Nimi Home first.');
    return;
  }
  if (sharing) return;
  const owner = new AbortController();
  sharing = owner;
  const signal = AbortSignal.any([scope.signal, owner.signal]);
  signal.addEventListener(
    'abort',
    () => {
      if (sharing === owner) {
        sharing = undefined;
        announce('');
      }
    },
    { once: true },
  );
  announce('starting');
  void servePcLibrary(scope.client.integration, signal, () => announce('sharing')).catch(
    (error) => {
      if (sharing === owner) {
        sharing = undefined;
        announce(String(error));
      }
    },
  );
}
