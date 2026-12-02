import type { NimiAppSession } from '@nimiplatform/kit/core/app-session';

let activeSession: NimiAppSession | undefined;

export function attachReadestSession(session: NimiAppSession) {
  activeSession = session;
  return () => {
    if (activeSession === session) activeSession = undefined;
    session.dispose();
  };
}

export function getReadestNimiScope() {
  const runtime = activeSession?.getSnapshot().runtime;
  if (runtime?.status !== 'connected') throw new Error('Connect Readest to Nimi Home to use AI.');
  runtime.scope.signal.throwIfAborted();
  return runtime.scope;
}
