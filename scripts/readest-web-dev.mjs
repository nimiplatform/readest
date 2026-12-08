import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';
import {
  DEV_SHELL_JS_PATH,
  DEV_SHELL_PRELOAD_PATH,
  buildDevInjectedHeadHtml,
  createNimiLocalWebDevServer,
  resolveAppShellBrowserDir,
} from '@nimiplatform/app-tools/web';
import { prepareReaderAssets, root } from './readest-renderer.mjs';

const product = path.join(root, 'apps/readest-app');
const dev = await createNimiLocalWebDevServer({ root, publicDir: path.join(product, 'public') });
const manifest = parseYaml(readFileSync(path.join(root, 'nimi.app.yaml'), 'utf8'));
const shellDir = resolveAppShellBrowserDir(root);
const bootstrap = {
  appId: manifest.app_id,
  slug: manifest.public_slug,
  displayName: manifest.locales?.en?.display_name ?? 'Readest',
  clientId: dev.config.clientId,
  officialWebBaseUrl: dev.config.officialWebBaseUrl,
  realmEnvironmentId: dev.config.realmEnvironmentId,
  realmBaseUrl: dev.config.realmBaseUrl,
  redirectUri: dev.config.redirectUri,
  credentialMode: dev.config.credentialMode,
  localDev: true,
  accessMode: manifest.access_mode === 'guest-preview' ? 'guest-preview' : 'auth-required',
  surfaceTone: manifest.surface_tone ?? 'auto',
  carrier: 'hosted-web',
  shellVersion: 'dev',
  aiSlots: (manifest.ai_slots ?? []).map((slot) => ({
    slotId: slot.slot_id,
    capabilityContract: slot.capability_contract,
    ...(slot.label !== undefined ? { label: slot.label } : {}),
    ...(slot.description !== undefined ? { description: slot.description } : {}),
    ...(slot.required !== undefined ? { required: slot.required } : {}),
  })),
};
const devHeadHtml = buildDevInjectedHeadHtml(bootstrap, { includeShellModule: true });

process.env.NODE_ENV = 'development';
process.env.NEXT_PUBLIC_APP_PLATFORM = 'web';
process.env.NEXT_PUBLIC_NIMI_CARRIER = 'web';

await prepareReaderAssets();
const next = createRequire(path.join(product, 'package.json'))('next');
const app = next({ dev: true, webpack: true, dir: product, hostname: dev.host, port: dev.port });
await app.prepare();
const handle = app.getRequestHandler();

function serveDevShellAsset(req, res) {
  const pathname = (req.url || '/').split('?')[0];
  if (!pathname.startsWith('/__nimi/') && pathname !== '/__nimi') return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  const targetFile =
    pathname === DEV_SHELL_JS_PATH
      ? 'shell.js'
      : pathname === DEV_SHELL_PRELOAD_PATH
        ? 'shell-preload.js'
        : null;
  const fullPath = targetFile && shellDir ? path.join(shellDir, targetFile) : null;
  if (!fullPath || !existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not found.');
    return true;
  }
  const bytes = readFileSync(fullPath);
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': String(bytes.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Nimi-Shell-Version': 'dev',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(bytes);
  return true;
}

const server = http.createServer((req, res) => {
  if (serveDevShellAsset(req, res)) return;
  dev.middleware(req, res, () => {
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let injected = false;
    const tryInject = (chunk) => {
      if (injected || chunk == null) return chunk;
      const ct = String(res.getHeader('content-type') || '');
      if (!ct.includes('text/html')) return chunk;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (/<head(?:\s[^>]*)?>/i.test(text)) {
        injected = true;
        res.removeHeader('content-length');
        return text.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n    ${devHeadHtml}`);
      }
      return chunk;
    };
    res.write = (chunk, ...args) => origWrite(tryInject(chunk), ...args);
    res.end = (chunk, ...args) => origEnd(tryInject(chunk), ...args);
    return handle(req, res);
  });
});
server.listen(dev.port, dev.host);
