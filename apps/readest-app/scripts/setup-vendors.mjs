import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import nested from 'postcss-nested';

const app = path.resolve(import.meta.dirname, '..');
const foliate = path.resolve(app, '../../packages/foliate-js');
const pdfjs = path.join(foliate, 'node_modules/pdfjs-dist');
const destination = path.join(app, 'public/vendor/pdfjs');

export async function prepareReaderAssets() {
  await mkdir(destination, { recursive: true });
  await cp(path.join(pdfjs, 'legacy/build/pdf.worker.min.mjs'), path.join(destination, 'pdf.worker.min.mjs'));
  for (const name of await readdir(path.join(pdfjs, 'wasm'))) {
    await cp(path.join(pdfjs, 'wasm', name), path.join(destination, name));
  }
  for (const name of ['cmaps', 'standard_fonts']) {
    await cp(path.join(pdfjs, name), path.join(destination, name), { recursive: true });
  }
  for (const name of ['text_layer_builder.css', 'annotation_layer_builder.css']) {
    const from = path.join(foliate, 'vendor/pdfjs', name);
    const css = await postcss([nested]).process(await readFile(from, 'utf8'), { from, map: false });
    await writeFile(path.join(destination, name), css.css);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await prepareReaderAssets();
