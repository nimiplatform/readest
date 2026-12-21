import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadEnv } from 'vite';
import {
  createDevShellAssetMiddleware,
  parseAppManifestV2,
  projectShellBootstrapFromManifest,
} from '@nimiplatform/app-tools/vite';
import {
  DEV_SHELL_JS_PATH,
  createCoordinationMiddleware,
  createNimiLocalWebDevServer,
  readWebDevelopment,
  serializeSafeJsonForScript,
  webOriginGuard,
} from '@nimiplatform/app-tools/web';
import { prepareReaderAssets, root } from './readest-renderer.mjs';

const product = path.join(root, 'apps/readest-app');
const publicDir = path.join(product, 'public');
const manifest = parseAppManifestV2(readFileSync(path.join(root, 'nimi.app.yaml'), 'utf8'));

function createRealmWebDevServer() {
  const { site, realm, config } = readWebDevelopment(manifest);
  const { NIMI_WEB_TLS_KEY: key, NIMI_WEB_TLS_CERT: cert } = loadEnv('development', root, 'NIMI_WEB_');
  if (!key || !cert) {
    throw new Error(
      `Set NIMI_WEB_TLS_KEY and NIMI_WEB_TLS_CERT for ${site.origin} in the project root .env.local or environment.`,
    );
  }
  const tlsFiles = [path.resolve(root, key), path.resolve(root, cert)];
  const guard = webOriginGuard(site);
  const serveShell = createDevShellAssetMiddleware(root);
  const coordinate = createCoordinationMiddleware(site, realm, config, root, publicDir, tlsFiles);
  return {
    host: '127.0.0.1',
    port: Number(site.port || 443),
    config: { ...config, credentialMode: 'same-origin-cookie' },
    tls: { key: readFileSync(tlsFiles[0]), cert: readFileSync(tlsFiles[1]) },
    middleware(req, res, next) {
      guard(req, res, () => serveShell(req, res, () => coordinate(req, res, next)));
    },
  };
}

const dev = process.env.NIMI_WEB_LOCAL_DEV === '1' || !process.env.NIMI_DEV_REALM
  ? await createNimiLocalWebDevServer({ root, publicDir })
  : createRealmWebDevServer();
const bootstrap = projectShellBootstrapFromManifest(manifest, {
  ...dev.config,
  carrier: 'hosted-web',
  shellVersion: 'dev',
});
process.env.NIMI_READEST_DEV_BOOTSTRAP = serializeSafeJsonForScript(bootstrap);
process.env.NIMI_READEST_DEV_SHELL_MODULE = DEV_SHELL_JS_PATH;

process.env.NODE_ENV = 'development';
process.env.NEXT_PUBLIC_APP_PLATFORM = 'web';
process.env.NEXT_PUBLIC_NIMI_CARRIER = 'web';

await prepareReaderAssets();
const next = createRequire(path.join(product, 'package.json'))('next');
const app = next({ dev: true, webpack: true, dir: product, hostname: dev.host, port: dev.port });
await app.prepare();
const handle = app.getRequestHandler();

function handleRequest(req, res) {
  dev.middleware(req, res, () => handle(req, res));
}

const server = dev.tls ? https.createServer(dev.tls, handleRequest) : http.createServer(handleRequest);
server.listen(dev.port, dev.host);
