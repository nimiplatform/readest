import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig, loadEnv, mergeConfig, type Plugin } from 'vite';
import { nimiWebViteConfig } from '@nimiplatform/app-tools/web';
import { buildReader, prepareReaderAssets, root } from './scripts/readest-renderer.mjs';

const product = path.join(root, 'apps/readest-app');
const requireProduct = createRequire(path.join(product, 'package.json'));
const input = 'virtual:readest-export';

// Next owns the product's routes and rendering. Vite owns the official HTTPS
// coordination middleware and emits the versioned, immutable release archive.
export default defineConfig(({ command, mode }) => {
  const source = nimiWebViteConfig({
    credentialMode: 'same-origin-cookie',
    root,
    env: { ...loadEnv(mode, root, ''), ...process.env },
    serve: command === 'serve',
    release: mode === 'web-release',
  });
  const config = source.define.__NIMI_APP_WEB_CONFIG__;
  const prefix = mode === 'web-release' ? '/' + source.build.assetsDir : '';
  const renderer: Plugin = {
    name: 'readest-product',
    resolveId(id) {
      if (id === input) return '\0' + input;
    },
    load(id) {
      if (id === '\0' + input) return 'export {}';
    },
    async configureServer(server) {
      await prepareReaderAssets();
      process.env.NEXT_PUBLIC_NIMI_CARRIER = 'web';
      process.env.NEXT_PUBLIC_APP_PLATFORM = 'web';
      process.env.NIMI_READER_WEB_CONFIG = config;
      const next = requireProduct('next');
      const app = next({ dev: true, webpack: true, dir: product, hostname: '127.0.0.1' });
      await app.prepare();
      const serve = app.getRequestHandler();
      server.httpServer?.once('close', () => void app.close());
      server.middlewares.use((req, res, nextMiddleware) => {
        if (new URL(req.url || '/', 'http://localhost').pathname.startsWith('/api/')) {
          res.statusCode = 404;
          res.end();
          return;
        }
        void serve(req, res).catch(nextMiddleware);
      });
    },
    async generateBundle(_, bundle) {
      for (const [key, output] of Object.entries(bundle)) {
        if (output.type === 'chunk' && output.facadeModuleId === '\0' + input) delete bundle[key];
      }
      const output = await buildReader('web', {
        NIMI_READER_WEB_CONFIG: config,
        NIMI_READER_ASSET_PREFIX: prefix,
      });
      const entries = await readdir(output, { recursive: true, withFileTypes: true });
      const insertedScripts = new Set<string>();
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.endsWith('.map')) continue;
        const filename = path.join(entry.parentPath, entry.name);
        const relative = path.relative(output, filename).split(path.sep).join('/');
        if (relative.startsWith('_next/') && !relative.startsWith('_next/static/')) continue;
        const versioned = prefix && /^(?:_next\/static|workers|vendor)\//.test(relative);
        const fileName = versioned ? prefix.slice(1) + '/' + relative : relative;
        const bytes = await readFile(filename);
        // The foliate submodule and Readest both use absolute URLs for PDF.js
        // and the library-search worker. Move their entire trees together.
        let source =
          prefix && /\.(?:[cm]?js|html|txt|css)$/.test(relative)
            ? bytes
                .toString('utf8')
                .replaceAll('/vendor/pdfjs/', prefix + '/vendor/pdfjs/')
                .replaceAll('/workers/library-search.', prefix + '/workers/library-search.')
            : bytes;
        if (prefix && relative.endsWith('.html') && typeof source === 'string') {
          // Hosted Web disallows inline JavaScript. Keep the order and bytes
          // of Next's generated hydration scripts, including their Flight data.
          source = source.replace(
            /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
            (tag, attributes: string, body: string) => {
              if (!body.trim() || /\bsrc\s*=|application\/(?:ld\+)?json/i.test(attributes))
                return tag;
              const hash = createHash('sha256').update(body).digest('hex');
              const scriptName = prefix.slice(1) + '/hydrate-' + hash + '.js';
              if (!insertedScripts.has(scriptName)) {
                this.emitFile({ type: 'asset', fileName: scriptName, source: body });
                insertedScripts.add(scriptName);
              }
              return '<script' + attributes + ' src="/' + scriptName + '"></script>';
            },
          );
        }
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  };
  return mergeConfig(
    {
      appType: 'custom',
      publicDir: false,
      plugins: [renderer],
      build: {
        outDir: 'dist-web',
        emptyOutDir: true,
        rollupOptions: { input },
      },
    },
    source,
  );
});
