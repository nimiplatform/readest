import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createNimiLocalWebDevServer } from '@nimiplatform/app-tools/web';
import { prepareReaderAssets, root } from './readest-renderer.mjs';

const product = path.join(root, 'apps/readest-app');
const dev = await createNimiLocalWebDevServer({ root, publicDir: path.join(product, 'public') });
process.env.NODE_ENV = 'development';
process.env.NEXT_PUBLIC_APP_PLATFORM = 'web';
process.env.NEXT_PUBLIC_NIMI_CARRIER = 'web';
process.env.NIMI_READER_WEB_CONFIG = JSON.stringify(dev.config);

await prepareReaderAssets();
const next = createRequire(path.join(product, 'package.json'))('next');
const app = next({ dev: true, webpack: true, dir: product, hostname: dev.host, port: dev.port });
await app.prepare();
const handle = app.getRequestHandler();
const server = http.createServer((req, res) => dev.middleware(req, res, () => handle(req, res)));
server.listen(dev.port, dev.host);
