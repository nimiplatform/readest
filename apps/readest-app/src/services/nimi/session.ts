import { getNimiShell, type NimiAppScope, type NimiShellElement } from '@nimiplatform/app-shell';

let activeShell: NimiShellElement | null = null;

export function attachReadestShell(shell: NimiShellElement | null) {
  activeShell = shell;
  return () => {
    if (activeShell === shell) activeShell = null;
  };
}

export function getReadestNimiScope(): NimiAppScope {
  const shell = activeShell ?? getNimiShell();
  const scope = shell?.scope;
  if (!scope) throw new Error('Connect Readest to Nimi Home to use AI.');
  scope.signal.throwIfAborted();
  return scope;
}
