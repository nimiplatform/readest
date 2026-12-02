import path from 'node:path';
import type { NimiElectronCommandHandlerInput } from '@nimiplatform/kit/shell/electron/main';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, net, protocol, session, webContents } from 'electron';
import { configureNimiElectronAppHostProfile } from '@nimiplatform/kit/shell/electron/host-profile';

declare const __NIMI_ELECTRON_PRODUCTION__: boolean;

// Bind user data, session data and temp to the Host profile Nimi Desktop
// prepared under the selected data root, before any session or window and
// before the rest of Kit loads: a module that failed to load first would
// leave Electron on its default paths in the OS user's profile.
try {
  configureNimiElectronAppHostProfile(app);
} catch (error) {
  process.stderr.write(
    `[nimi-app-host-profile] ${error instanceof Error ? error.message : String(error)}\n`,
  );
  app.exit(78);
  throw error;
}

const {
  createNimiElectronAppChromeHost,
  createNimiElectronAppChromeWindowOptions,
  isAllowedElectronRendererUrl,
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  registerNimiElectronAppBridge,
} = await import('@nimiplatform/kit/shell/electron/main');

const APP_ID = 'io.github.nimiplatform.readest';
const NATIVE_BUNDLE_IDENTIFIER = 'ai.nimi.apps.io.github.nimiplatform.readest';
const IS_PRODUCTION_BUNDLE =
  typeof __NIMI_ELECTRON_PRODUCTION__ !== 'undefined' && __NIMI_ELECTRON_PRODUCTION__;
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(currentDir, '..');
const appIconPath = path.join(
  currentDir,
  process.platform === 'win32'
    ? 'app-icon.ico'
    : process.platform === 'darwin'
      ? 'app-icon-macos.png'
      : 'app-icon.png',
);
if (IS_PRODUCTION_BUNDLE && !existsSync(appIconPath))
  throw new Error('Packaged App icon is missing.');
const windowIcon = existsSync(appIconPath) ? appIconPath : undefined;
const helperName = process.platform === 'win32' ? 'readest-localsend.exe' : 'readest-localsend';
const localSend = (await import('./localsend.js')).createReadestLocalSend(
  path.join(
    IS_PRODUCTION_BUNDLE
      ? process.resourcesPath
      : path.join(appRoot, '.nimi/local/localsend-target/release'),
    helperName,
  ),
  app.getPath('userData'),
  app.getPath('temp'),
);
const preloadPath = path.join(currentDir, 'preload.cjs');
const productionRendererUrl = 'nimi-app://readest/';
const developmentRendererUrl = readDevelopmentRendererUrl();
const rendererUrl = developmentRendererUrl || productionRendererUrl;
// The Kit allows exact documents on a registered App scheme. Query strings
// carry book IDs, and the host serves only files from our packaged renderer.
const pages = [
  '',
  'library',
  'reader',
  'player',
  'opds',
  'send',
  's',
  'o',
  'link',
  'user',
  'user/subscription/success',
  'offline',
  'updater',
  'auth',
  'auth/callback',
  'auth/error',
  'auth/recovery',
  'auth/update',
  'gdrive-callback',
  'onedrive-callback',
  'hardcover/connect',
];
const allowedRendererUrls = pages.map((page) => new URL(page, rendererUrl).href);
const productWindows = new Set<BrowserWindow>();
let libraryWindow: BrowserWindow | undefined;
let pinProductWindows = false;
function senderWindow(event: NimiElectronCommandHandlerInput['event']) {
  for (const win of productWindows) {
    if (
      !win.isDestroyed() &&
      win.webContents === event.sender &&
      event.senderFrame === win.webContents.mainFrame
    )
      return win;
  }
  throw new Error('This operation requires the active Readest document.');
}
let resettingRenderer = false;
let quitting = false;

app.setName('Readest');
if (process.platform === 'win32') {
  app.setAppUserModelId(
    IS_PRODUCTION_BUNDLE ? NATIVE_BUNDLE_IDENTIFIER : `ai.nimi.dev.apps.${APP_ID}`,
  );
}
const chromeHost = createNimiElectronAppChromeHost({
  metadata: { name: 'Readest', version: app.getVersion() },
  allowedRendererUrls,
  app,
  allowEntryQueryRouting: true,
  appCommands: [
    { id: 'app.nimi-account', menu: 'file', labels: { en: 'Nimi account', zh: 'Nimi 账号' } },
  ],
  menu: {
    buildFromTemplate: (template) =>
      Menu.buildFromTemplate(template as Electron.MenuItemConstructorOptions[]),
    setApplicationMenu: (menu) => Menu.setApplicationMenu(menu as Electron.Menu | null),
  },
});
protocol.registerSchemesAsPrivileged([
  NIMI_ELECTRON_APP_ASSET_PROTOCOL_REGISTRATION,
  {
    scheme: 'nimi-app',
    privileges: {
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

void app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !IS_PRODUCTION_BUNDLE && windowIcon)
    app.dock?.setIcon(windowIcon);
  if (!developmentRendererUrl) {
    const root = path.join(appRoot, 'dist');
    protocol.handle('nimi-app', async (request) => {
      const url = new URL(request.url);
      if (url.host !== 'readest' || !['GET', 'HEAD'].includes(request.method))
        return new Response(null, { status: 403 });
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        return new Response(null, { status: 400 });
      }
      if (
        pathname.includes('\\') ||
        pathname.includes('\0') ||
        pathname.includes(':') ||
        pathname.split('/').includes('..')
      ) {
        return new Response(null, { status: 400 });
      }
      const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
      const selected =
        pages.includes(pathname.slice(1)) && pathname !== '/' ? file + '.html' : file;
      if (!(await stat(selected).catch(() => null))?.isFile())
        return new Response(null, { status: 404 });
      const fileResponse = await net.fetch(pathToFileURL(selected).href, {
        method: request.method,
        headers: request.headers,
      });
      const headers = new Headers(fileResponse.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set(
        'Cross-Origin-Embedder-Policy',
        pathname === '/s' ? 'credentialless' : 'require-corp',
      );
      return new Response(fileResponse.body, { status: fileResponse.status, headers });
    });
  }
  registerNimiElectronAppBridge({
    chromeHost,
    appCommandHandlers: {
      ...(await import('./web-clipper.js')).createWebClipperCommands(),
      ...localSend.handlers,
      'readest.window.openReader': async ({ event, payload }) => {
        senderWindow(event);
        if (typeof payload.query !== 'string') throw new Error('Book selection required.');
        const url = new URL('/reader', rendererUrl);
        url.search = payload.query;
        if (!url.searchParams.get('ids')) throw new Error('Book selection required.');
        url.searchParams.set('readerWindow', '1');
        await createMainWindow(url.href);
      },
      'readest.window.returnToLibrary': async ({ event }) => {
        const source = senderWindow(event);
        if (source === libraryWindow) return false;
        if (!libraryWindow) await createMainWindow();
        libraryWindow?.restore();
        libraryWindow?.show();
        libraryWindow?.focus();
        setImmediate(() => {
          if (!source.isDestroyed()) source.close();
        });
        return true;
      },
      'readest.window.pin': ({ event, payload }) => {
        senderWindow(event);
        if (typeof payload.pinned !== 'boolean') throw new Error('Window setting must be boolean.');
        pinProductWindows = payload.pinned;
        for (const win of productWindows) win.setAlwaysOnTop(pinProductWindows);
      },
      'readest.window.isPinned': ({ event }) => senderWindow(event).isAlwaysOnTop(),
    },
    appId: APP_ID,
    allowedRendererUrls,
    assetMediaPlatform: { protocol, webRequest: session.defaultSession.webRequest, webContents },
    ipcMain,
    onSessionInvalidated: resetAccountScopedRenderer,
  });
  await createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createMainWindow();
  });
});

app.on('window-all-closed', () => {
  if (
    process.platform !== 'darwin' &&
    !resettingRenderer &&
    BrowserWindow.getAllWindows().length === 0
  )
    app.quit();
});
app.on('before-quit', () => {
  quitting = true;
  localSend.stop();
});

// A revoked/account-changed scope must not leave renderer timers or queued
// promises alive to use the rebound Host. This does not run on normal renewal.
function resetAccountScopedRenderer(): void {
  localSend.stop();
  const windows = BrowserWindow.getAllWindows();
  if (quitting || windows.length === 0) return;
  resettingRenderer = true;
  try {
    for (const window of windows) window.destroy();
    void createMainWindow().catch((error: unknown) => {
      process.stderr.write(
        `[nimi-app-session-reset] ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
  } finally {
    resettingRenderer = false;
  }
}

async function createMainWindow(url = rendererUrl): Promise<void> {
  const window = new BrowserWindow({
    ...createNimiElectronAppChromeWindowOptions(),
    width: 1180,
    height: 780,
    minWidth: 360,
    minHeight: 560,
    title: 'Readest',
    icon: windowIcon,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (url === rendererUrl) libraryWindow = window;
  productWindows.add(window);
  window.setAlwaysOnTop(pinProductWindows);
  window.on('closed', () => {
    productWindows.delete(window);
    if (libraryWindow === window) libraryWindow = undefined;
  });
  chromeHost.bindWindow(window);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedElectronRendererUrl(url, allowedRendererUrls)) event.preventDefault();
  });
  try {
    await window.loadURL(url);
  } catch (error) {
    if (!window.isDestroyed()) throw error;
  }
}

function readDevelopmentRendererUrl(): string {
  const flag = '--nimi-dev-renderer-url';
  const prefix = '--nimi-dev-renderer-url=';
  const hasDevelopmentRendererArgument = process.argv.some(
    (value) => value === flag || value.startsWith(prefix),
  );
  if (IS_PRODUCTION_BUNDLE && hasDevelopmentRendererArgument) {
    throw new Error('The production Electron bundle rejects --nimi-dev-renderer-url.');
  }
  if (process.argv.includes(flag)) throw new Error('Nimi development renderer URL is missing.');
  const values = process.argv.filter((value) => value.startsWith(prefix));
  if (values.length === 0) return '';
  if (values.length !== 1) throw new Error('Nimi development renderer URL must be singular.');
  const selected = values[0];
  if (!selected) throw new Error('Nimi development renderer URL is missing.');
  const raw = selected.slice(prefix.length);
  const parsed = new URL(raw);
  if (
    parsed.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase()) ||
    !parsed.port ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Nimi development renderer URL must be exact loopback.');
  }
  return parsed.origin;
}
