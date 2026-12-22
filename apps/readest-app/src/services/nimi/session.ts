import {
  getNimiShell,
  requireNimiRuntime,
  type NimiAppScope,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellEvents,
  type NimiShellRequireRuntimeOptions,
} from '@nimiplatform/app-shell';
import { releaseTranslationMemory } from '@/services/translators/cache';
import { invalidateSlot } from './slots';

let activeShell: NimiShellElement | null = null;
let sessionRevoked = false;

export interface AttachReadestShellCallbacks {
  onSessionCleared?: (detail: { reason: NimiScopeChangeReason; retained: boolean }) => void;
  onRevoked?: () => void;
}

export function readAdmittedWebView(shell: NimiShellElement) {
  const { identity, revoked, view } = shell.snapshot;
  return !revoked && identity.status === 'signed-in' ? view : null;
}

export function isReadestSessionRevoked(): boolean {
  return sessionRevoked;
}

export function attachReadestShell(
  shell: NimiShellElement,
  callbacks?: AttachReadestShellCallbacks,
) {
  activeShell = shell;
  sessionRevoked = shell.snapshot.revoked;
  let current = readAdmittedWebView(shell)?.scope ?? null;
  const release = () => {
    invalidateSlot('main');
    invalidateSlot('speech');
    invalidateSlot('embed');
    releaseTranslationMemory();
  };
  const sync = () => {
    sessionRevoked = shell.snapshot.revoked;
    const view = readAdmittedWebView(shell);
    const next = view?.scope ?? null;
    if (!view) admission = undefined;
    if (next === current) return;
    current = next;
    release();
  };
  const onScopeChange = ({
    detail: { scope, retained, reason },
  }: NimiShellEvents['nimi:scope-change']) => {
    if (reason === 'revoked') {
      const alreadyRevoked = sessionRevoked;
      sessionRevoked = true;
      admission = undefined;
      current = null;
      release();
      if (!alreadyRevoked) {
        callbacks?.onSessionCleared?.({ reason, retained: false });
        callbacks?.onRevoked?.();
      }
      return;
    }
    if (scope && !shell.snapshot.revoked) {
      sessionRevoked = false;
    }
    if (!retained && (reason === 'signed-out' || reason === 'session-changed')) {
      sessionRevoked = false;
      admission = undefined;
      current = null;
      release();
      callbacks?.onSessionCleared?.({ reason, retained: false });
      return;
    }
    // Transient disconnects retain the admitted view and cache namespace
    // while aborting in-flight slot requests.
    if (retained && scope === null) {
      if (current !== null) {
        current = null;
        release();
      }
      return;
    }
    sync();
  };
  const onRevoked = () => {
    const alreadyRevoked = sessionRevoked;
    sessionRevoked = true;
    admission = undefined;
    current = null;
    release();
    if (!alreadyRevoked) {
      callbacks?.onSessionCleared?.({ reason: 'revoked', retained: false });
      callbacks?.onRevoked?.();
    }
  };
  const changed = ({ detail: { slotId } }: NimiShellEvents['nimi:slot-change']) => {
    if (slotId === 'main' || slotId === 'speech' || slotId === 'embed') invalidateSlot(slotId);
    if (slotId === 'main') releaseTranslationMemory();
  };
  shell.addEventListener('nimi:scope-change', onScopeChange);
  shell.addEventListener('nimi:state-change', sync);
  shell.addEventListener('nimi:slot-change', changed);
  shell.addEventListener('nimi:revoked', onRevoked);
  return () => {
    shell.removeEventListener('nimi:scope-change', onScopeChange);
    shell.removeEventListener('nimi:state-change', sync);
    shell.removeEventListener('nimi:slot-change', changed);
    shell.removeEventListener('nimi:revoked', onRevoked);
    if (activeShell === shell) {
      activeShell = null;
      sessionRevoked = false;
      admission = undefined;
      release();
    }
  };
}

// A Web admission identifies a particular PC binding. Shell view keys are
// session-local counters, so keep an independent cache namespace per admission.
let admission: { key: string; namespace: string } | undefined;

export function getReadestNimiScope(): NimiAppScope & { cacheNamespace: string } {
  const shell = activeShell ?? getNimiShell();
  if (
    !shell ||
    sessionRevoked ||
    shell.snapshot.revoked ||
    shell.snapshot.identity.status !== 'signed-in'
  )
    throw new Error('Connect Readest to Nimi Home to use AI.');
  const web = shell.bootstrap.carrier === 'hosted-web';
  const view = shell.snapshot.view;
  if (!view?.scope) throw new Error('Connect Readest to Nimi Home to use AI.');
  const { scope, viewKey: key } = view;
  scope.signal.throwIfAborted();
  if (admission?.key !== key) {
    const account = shell.snapshot.identity.user?.accountId;
    admission = { key, namespace: !web && account ? account : crypto.randomUUID() };
  }
  return { ...scope, cacheNamespace: admission.namespace };
}

export async function requireReadestNimiRuntime(
  options: NimiShellRequireRuntimeOptions = {},
): Promise<NimiRequireRuntimeResult> {
  const shell = activeShell ?? getNimiShell();
  if (shell && typeof shell.requireRuntime === 'function') {
    return shell.requireRuntime(options);
  }
  return requireNimiRuntime(options);
}
