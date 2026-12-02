import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { app, BrowserWindow, Menu, session } from 'electron';
import type { NimiElectronCommandHandler } from '@nimiplatform/kit/shell/electron/main';

function webUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('A web page URL is required.');
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid web page URL.');
  return url.href;
}

// The browsing session has its own cookie jar. Remote pages never receive a
// protected preload, the reader's cookies, or access to App commands.
export function createWebClipperCommands(): Record<string, NimiElectronCommandHandler> {
  // Grants are bound to the reader webContents, and are lost on session reset.
  // The user grants a specific site's signed-in pages by choosing Clip Page.
  const granted = new WeakMap<object, Set<string>>();
  const downloads = new Map<string, { owner: object; file: string; close: () => Promise<void> }>();
  return {
    'readest.browser.download.read': async ({ payload, event }) => {
      const id = String(payload.id);
      const download = downloads.get(id);
      if (!download || download.owner !== event.sender)
        throw new Error('Download is no longer available.');
      const offset = payload.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        throw new Error('Invalid download offset.');
      const file = await open(download.file, 'r');
      try {
        const buffer = Buffer.alloc(96 * 1024);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        const end = offset + bytesRead >= (await file.stat()).size;
        return { bytes: buffer.subarray(0, bytesRead).toString('base64'), end };
      } finally {
        await file.close();
      }
    },
    'readest.browser.download.close': async ({ payload, event }) => {
      const id = String(payload.id);
      const download = downloads.get(id);
      if (download?.owner !== event.sender || !download) return;
      await download.close();
    },
    'readest.browser.fetch': async ({ payload, event }) => {
      const url = new URL(webUrl(payload.url));
      if (!event.sender || !granted.get(event.sender)?.has(url.origin))
        return { authorized: false };
      const external = session.fromPartition('persist:readest-browser');
      const response = await external.fetch(url.href, {
        credentials: 'include',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (reader) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 20 * 1024 * 1024) {
          await reader.cancel();
          throw new Error('The page exceeds the 20 MiB clipping limit.');
        }
        chunks.push(next.value);
      }
      return {
        authorized: true,
        url: response.url,
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        body: Buffer.concat(chunks).toString('base64'),
      };
    },
    'readest.browser.render': async ({ payload, event }) => {
      const url = new URL(webUrl(payload.url));
      if (!event.sender || !granted.get(event.sender)?.has(url.origin))
        throw new Error('Open the site in the Readest browser and choose Use Chapter List first.');
      const browser = new BrowserWindow({
        show: false,
        webPreferences: {
          partition: 'persist:readest-browser',
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
        },
      });
      const wc = browser.webContents;
      const sameSite = (dest: string) => {
        try {
          return new URL(dest).origin === url.origin;
        } catch {
          return false;
        }
      };
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-redirect', (event, to) => {
        if (!sameSite(to)) event.preventDefault();
      });
      wc.on('will-navigate', (event, to) => {
        if (!sameSite(to)) event.preventDefault();
      });
      const timeout = setTimeout(() => {
        if (!browser.isDestroyed()) browser.destroy();
      }, 30000);
      try {
        await browser.loadURL(url.href);
        if (!sameSite(wc.getURL())) throw new Error('The chapter moved to a different site.');
        return await wc.executeJavaScriptInIsolatedWorld(1, [
          { code: '({ finalUrl: location.href, html: document.documentElement.outerHTML })' },
        ]);
      } finally {
        clearTimeout(timeout);
        if (!browser.isDestroyed()) browser.destroy();
      }
    },
    'readest.browser.open': async ({ payload, event }) => {
      const url = webUrl(payload.url);
      const parent = BrowserWindow.getAllWindows().find(
        (win) => win.webContents.id === event.sender?.id,
      );
      if (!parent) throw new Error('Reader window closed.');
      const clipLabel = String(payload.clipLabel || 'Clip page');
      const accepted = Array.isArray(payload.extensions) ? payload.extensions : [];
      const temp = await mkdtemp(path.join(app.getPath('temp'), 'readest-book-'));
      let keepDownload = false;
      const external = session.fromPartition('persist:readest-browser');
      external.setPermissionRequestHandler((_webContents, _permission, done) => done(false));
      const browser = new BrowserWindow({
        parent,
        width: 960,
        height: 720,
        title: 'Readest',
        webPreferences: {
          session: external,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      const wc = browser.webContents;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (e, url) => {
        if (!/^https?:\/\//i.test(url)) e.preventDefault();
      });
      wc.on('will-redirect', (e, url) => {
        if (!/^https?:\/\//i.test(url)) e.preventDefault();
      });
      const priorMenu = Menu.getApplicationMenu();
      return new Promise((resolve, reject) => {
        let pendingDownload: Electron.DownloadItem | undefined;
        const receive = (
          e: Electron.Event,
          item: Electron.DownloadItem,
          sender: Electron.WebContents,
        ) => {
          if (sender !== wc) return;
          const name = path.basename(item.getFilename());
          if (pendingDownload || !accepted.includes(path.extname(name).slice(1).toLowerCase())) {
            e.preventDefault();
            return;
          }
          pendingDownload = item;
          const file = path.join(temp, 'book');
          item.setSavePath(file);
          item.once('done', (_e, state) => {
            pendingDownload = undefined;
            if (
              state !== 'completed' ||
              browser.isDestroyed() ||
              parent.isDestroyed() ||
              !event.sender
            )
              return;
            const id = randomUUID();
            keepDownload = true;
            const reader = parent.webContents;
            const close = async () => {
              if (!downloads.delete(id)) return;
              reader.off('destroyed', close);
              await rm(temp, { recursive: true, force: true });
            };
            downloads.set(id, { owner: event.sender, file, close });
            reader.once('destroyed', close);
            resolve({ download: { id, name } });
            browser.close();
          });
        };
        external.on('will-download', receive);
        const clip = async () => {
          try {
            // One isolated-world evaluation captures the URL and document from
            // the same navigation, including content visible after sign-in.
            const page = await wc.executeJavaScriptInIsolatedWorld(1, [
              {
                code: '({url: location.href, html: document.documentElement.outerHTML})',
              },
            ]);
            const selectedOrigin = new URL(webUrl(page.url)).origin;
            if (event.sender) {
              const allowed = granted.get(event.sender) ?? new Set<string>();
              allowed.add(selectedOrigin);
              granted.set(event.sender, allowed);
            }
            resolve({ page });
          } catch (error) {
            reject(error);
          }
          browser.close();
        };
        const menu = Menu.buildFromTemplate([
          {
            label: 'Readest',
            submenu: [
              { label: clipLabel, accelerator: 'CmdOrCtrl+Shift+S', click: () => void clip() },
              { role: 'reload' },
              { role: 'close' },
            ],
          },
          { role: 'editMenu' },
        ]);
        const contextMenu = Menu.buildFromTemplate([
          { label: clipLabel, click: () => void clip() },
        ]);
        if (process.platform === 'darwin') {
          browser.on('focus', () => Menu.setApplicationMenu(menu));
          browser.on('blur', () => Menu.setApplicationMenu(priorMenu));
          Menu.setApplicationMenu(menu);
        } else browser.setMenu(menu);
        wc.on('context-menu', () => contextMenu.popup({ window: browser }));
        wc.on('page-title-updated', (e) => {
          e.preventDefault();
          browser.setTitle(
            `Readest — ${clipLabel} (⇧${process.platform === 'darwin' ? '⌘' : 'Ctrl+'}S)`,
          );
        });
        browser.once('closed', () => {
          external.removeListener('will-download', receive);
          pendingDownload?.cancel();
          if (!keepDownload) void rm(temp, { recursive: true, force: true });
          if (process.platform === 'darwin') Menu.setApplicationMenu(priorMenu);
          resolve({});
        });
        browser.loadURL(url).catch((error) => {
          reject(error);
          if (!browser.isDestroyed()) browser.close();
        });
      });
    },
  };
}
