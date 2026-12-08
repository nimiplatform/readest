import {
  ensureNimiShellMounted,
  listenShell,
  type NimiShellElement,
} from '@nimiplatform/app-shell/runtime';
import { installNimiShellRuntimeBridge } from '@nimiplatform/kit/shell/renderer/bridge';
import { stopLibrarySharing } from './library-sharing';

export async function initReadestDesktopShell(): Promise<{
  shell: NimiShellElement;
  dispose: () => void;
}> {
  installNimiShellRuntimeBridge();
  if (
    typeof document !== 'undefined' &&
    !document.getElementById('nimi-shell-bootstrap') &&
    typeof __NIMI_APP_SHELL_BOOTSTRAP__ !== 'undefined'
  ) {
    const script = document.createElement('script');
    script.id = 'nimi-shell-bootstrap';
    script.type = 'application/json';
    script.textContent = JSON.stringify(__NIMI_APP_SHELL_BOOTSTRAP__);
    (document.head ?? document.documentElement).appendChild(script);
  }
  const shell = ensureNimiShellMounted(document);
  if (!shell) throw new Error('Nimi shell failed to mount.');
  const unlistenMenu = await listenShell('nimi.chrome.command', (event) => {
    const payload = event?.payload as { commandId?: string } | undefined;
    if (
      payload?.commandId === 'app.nimi-account' &&
      shell.session?.account.kind === 'home-managed'
    ) {
      void shell.session.account.openAccountOwner();
    }
  }).catch(() => () => undefined);
  return {
    shell,
    dispose() {
      unlistenMenu();
      stopLibrarySharing();
    },
  };
}
