import {
  ensureNimiShellMounted,
  listenShell,
  type NimiShellBootstrap,
  type NimiShellElement,
} from '@nimiplatform/app-shell/runtime';
import { installNimiShellRuntimeBridge } from '@nimiplatform/kit/shell/renderer/bridge';
import { stopLibrarySharing } from './library-sharing';

const DESKTOP_SHELL_BOOTSTRAP: NimiShellBootstrap = {
  appId: 'io.github.nimiplatform.readest',
  slug: 'readest',
  displayName: 'Readest',
  surfaceTone: 'auto',
  accessMode: 'auth-required',
  carrier: 'native',
  aiSlots: [
    {
      slotId: 'main',
      capabilityContract: 'text.generate',
      label: 'Reading Assistant',
      description: 'Model for book chat, passage explanations, and translation.',
      required: false,
    },
    {
      slotId: 'embed',
      capabilityContract: 'text.embed',
      label: 'Book Embeddings',
      description: 'Embedding model for indexing and searching book passages.',
      required: false,
    },
    {
      slotId: 'speech',
      capabilityContract: 'audio.synthesize',
      label: 'Read-Aloud Speech',
      description: 'Speech synthesis model and voice for reading books aloud.',
      required: false,
    },
  ],
};

export async function initReadestDesktopShell(): Promise<{
  shell: NimiShellElement;
  dispose: () => void;
}> {
  installNimiShellRuntimeBridge();
  if (typeof document !== 'undefined' && !document.getElementById('nimi-shell-bootstrap')) {
    const script = document.createElement('script');
    script.id = 'nimi-shell-bootstrap';
    script.type = 'application/json';
    script.textContent = JSON.stringify(DESKTOP_SHELL_BOOTSTRAP);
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
