import { waitForNimiShell, type NimiShellElement } from '@nimiplatform/app-shell';

export async function initReadestWebShell(
  signal?: AbortSignal,
): Promise<{ shell: NimiShellElement; dispose: () => void }> {
  const shell = await waitForNimiShell({ signal });
  return {
    shell,
    dispose() {
      // Host-injected <nimi-shell> owns its own lifecycle across Next.js navigations.
    },
  };
}
