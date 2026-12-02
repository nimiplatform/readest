import { invoke as invokeTauri } from '@tauri-apps/api/core';
import { isNimiDesktop } from '@/services/localsend/platform';
import type { LocalSendDevice, LocalSendStatus, SendFileInput } from './types';

const desktopMethods: Record<string, string> = {
  localsend_start: 'Start',
  localsend_stop: 'Stop',
  localsend_get_status: 'Status',
  localsend_list_devices: 'Devices',
  localsend_announce: 'Announce',
  localsend_is_alive: 'Alive',
  localsend_set_discoverable: 'Discoverable',
  localsend_respond: 'Respond',
  localsend_cancel_receive: 'CancelReceive',
  localsend_send_files: 'Send',
  localsend_cancel_send: 'CancelSend',
};
const chunkSize = 512 * 1024;

async function invoke<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!isNimiDesktop()) return invokeTauri(method, args);
  const { invokeShell } = await import('@nimiplatform/kit/shell/renderer/bridge');
  return invokeShell('readest.localsend.command', { command: desktopMethods[method], ...args });
}

export async function listenLocalSend<T>(
  name: string,
  handler: (event: { payload: T }) => void,
): Promise<() => void> {
  if (!isNimiDesktop()) return (await import('@tauri-apps/api/event')).listen<T>(name, handler);
  const { listenShell } = await import('@nimiplatform/kit/shell/renderer/bridge');
  return listenShell(name, (event) => handler({ payload: event.payload as T }));
}

export async function readReceivedBook(handle: string, name: string) {
  const { invokeShell } = await import('@nimiplatform/kit/shell/renderer/bridge');
  const chunks: ArrayBuffer[] = [];
  let offset = 0;
  try {
    for (;;) {
      const encoded = await invokeShell<string>('readest.localsend.read', { handle, offset });
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      chunks.push(bytes.buffer);
      if (bytes.length < chunkSize) break;
      offset += bytes.length;
    }
    return new File(chunks, name);
  } finally {
    await invokeShell('readest.localsend.release', { handle, direction: 'incoming' });
  }
}

export async function startLocalSend(alias: string, deviceModel: string): Promise<LocalSendStatus> {
  return invoke<LocalSendStatus>('localsend_start', { alias, deviceModel });
}

export async function stopLocalSend(): Promise<void> {
  await invoke('localsend_stop');
}

export async function getLocalSendStatus(): Promise<LocalSendStatus> {
  return invoke<LocalSendStatus>('localsend_get_status');
}

export async function listLocalSendDevices(): Promise<LocalSendDevice[]> {
  return invoke<LocalSendDevice[]>('localsend_list_devices');
}

export async function announceLocalSend(scan: boolean): Promise<void> {
  await invoke('localsend_announce', { scan });
}

/**
 * Whether the running service can still accept connections.
 *
 * iOS reclaims a suspended app's listening socket without ever failing the
 * accept loop, so the service keeps reporting `running: true` while no peer
 * can reach it. Probe this on the way back to the foreground rather than
 * trusting the stored status.
 */
export async function isLocalSendAlive(): Promise<boolean> {
  return await invoke<boolean>('localsend_is_alive');
}

/**
 * Presence gate (not a connection): when this device's screen locks or the app
 * is backgrounded, `active = false` stops it answering announcements, so peers
 * age it out of their pickers within a few seconds. `active = true` makes it
 * answer again and announce once, so open pickers re-list it immediately.
 */
export async function setLocalSendDiscoverable(active: boolean): Promise<void> {
  await invoke('localsend_set_discoverable', { active });
}

/**
 * Answer a pending receive request. `acceptFileIds` empty/null declines.
 * Returns whether this call claimed the request; a `false` means another
 * window answered first (or the sender aborted) and the caller must not
 * treat the session as its own.
 */
export async function respondLocalSend(
  sessionId: string,
  acceptFileIds: string[] | null,
): Promise<boolean> {
  return invoke<boolean>('localsend_respond', { sessionId, acceptFileIds });
}

export async function cancelLocalSendReceive(sessionId: string): Promise<void> {
  await invoke('localsend_cancel_receive', { sessionId });
}

export async function sendLocalSendFiles(
  fingerprint: string,
  files: SendFileInput[],
): Promise<void> {
  if (!isNimiDesktop()) return invoke('localsend_send_files', { fingerprint, files });
  const { invokeShell } = await import('@nimiplatform/kit/shell/renderer/bridge');
  const staged: SendFileInput[] = [];
  try {
    for (const { file, ...metadata } of files) {
      if (!file) throw new Error('The selected book is unavailable.');
      let handle = '';
      for (let offset = 0; offset === 0 || offset < file.size; offset += chunkSize) {
        const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        handle = await invokeShell<string>('readest.localsend.stage', {
          handle,
          bytes: btoa(binary),
        });
        if (!offset) staged.push({ ...metadata, path: handle });
      }
    }
    await invoke('localsend_send_files', { fingerprint, files: staged });
  } catch (error) {
    await Promise.all(
      staged.map((file) =>
        invokeShell('readest.localsend.release', { handle: file.path, direction: 'outgoing' }),
      ),
    );
    throw error;
  }
}

export async function cancelLocalSendSend(): Promise<void> {
  await invoke('localsend_cancel_send');
}
