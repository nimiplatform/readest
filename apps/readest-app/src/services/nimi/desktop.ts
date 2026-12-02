import { createDesktopNimiAppSession } from '@nimiplatform/kit/auth/app/desktop';
import { installNimiShellRuntimeBridge } from '@nimiplatform/kit/shell/renderer/bridge';
import { servePcLibrary } from './library-provider';

let desktop: ReturnType<typeof createDesktopNimiAppSession> | undefined;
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
  const runtime = desktop?.getSnapshot().runtime;
  if (runtime?.status !== 'connected') {
    announce('Connect Readest to Nimi Home first.');
    return;
  }
  if (sharing) return;
  const owner = new AbortController();
  sharing = owner;
  const signal = AbortSignal.any([runtime.scope.signal, owner.signal]);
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
  void servePcLibrary(runtime.scope.client.integration, signal, () => announce('sharing')).catch(
    (error) => {
      if (sharing === owner) {
        sharing = undefined;
        announce(String(error));
      }
    },
  );
}

export function createReadestSession() {
  installNimiShellRuntimeBridge();
  const session = createDesktopNimiAppSession();
  desktop = session;
  return {
    ...session,
    dispose() {
      if (desktop === session) {
        stopLibrarySharing();
        desktop = undefined;
      }
      session.dispose();
    },
  };
}
