import {
  getNimiShell,
  type NimiAppScope,
  type NimiShellElement,
  type NimiShellEvents,
} from '@nimiplatform/app-shell';
import { releaseTranslationMemory } from '@/services/translators/cache';
import { invalidateSlot } from './slots';

let activeShell: NimiShellElement | null = null;

export function readAdmittedWebView(shell: NimiShellElement) {
  const { identity, pendingRevocation, webView } = shell.snapshot;
  return !pendingRevocation && identity.status === 'signed-in' ? webView : null;
}

export function attachReadestShell(shell: NimiShellElement) {
  activeShell = shell;
  let current = shell.scope;
  const release = () => {
    invalidateSlot('main');
    invalidateSlot('speech');
    invalidateSlot('embed');
    releaseTranslationMemory();
  };
  const sync = () => {
    const next = shell.snapshot.pendingRevocation ? null : shell.scope;
    if (!readAdmittedWebView(shell) && !next) admission = undefined;
    if (next === current) return;
    current = next;
    release();
  };
  const changed = ({ detail: { slotId } }: NimiShellEvents['nimi:slot-change']) => {
    if (slotId === 'main' || slotId === 'speech' || slotId === 'embed') invalidateSlot(slotId);
    if (slotId === 'main') releaseTranslationMemory();
  };
  shell.addEventListener('nimi:scope-change', sync);
  shell.addEventListener('nimi:state-change', sync);
  shell.addEventListener('nimi:slot-change', changed);
  return () => {
    shell.removeEventListener('nimi:scope-change', sync);
    shell.removeEventListener('nimi:state-change', sync);
    shell.removeEventListener('nimi:slot-change', changed);
    if (activeShell === shell) {
      activeShell = null;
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
  if (!shell || shell.snapshot.pendingRevocation || shell.snapshot.identity.status !== 'signed-in')
    throw new Error('Connect Readest to Nimi Home to use AI.');
  const web = shell.bootstrap.carrier === 'hosted-web';
  const scope = web ? readAdmittedWebView(shell)?.scope : shell.scope;
  if (!scope) throw new Error('Connect Readest to Nimi Home to use AI.');
  scope.signal.throwIfAborted();
  const key = shell.snapshot.webView?.viewKey ?? shell.snapshot.identity.viewKey;
  if (admission?.key !== key) {
    const account = shell.snapshot.identity.user?.accountId;
    admission = { key, namespace: !web && account ? account : crypto.randomUUID() };
  }
  return { ...scope, cacheNamespace: admission.namespace };
}
