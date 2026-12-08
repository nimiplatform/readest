import { prepareReaderAssets } from '../apps/readest-app/scripts/setup-vendors.mjs';
export { prepareReaderAssets };
import { spawn } from 'node:child_process';
import { cp, mkdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(import.meta.dirname, '..');
const product = path.join(root, 'apps/readest-app');
const requireProduct = createRequire(path.join(product, 'package.json'));

export function runNext(command, cwd, env, args = []) {
  return spawn(process.execPath, [requireProduct.resolve('next/dist/bin/next'), command, '--webpack', ...args], {
    cwd, env: { ...process.env, ...env }, stdio: 'inherit', windowsHide: true,
  });
}

export async function prepareReaderProject(carrier) {
  // Export the actual App Router pages. Dynamic upstream API handlers belong to
  // the upstream service and cannot be shipped in a static Nimi application.
  const workspace = path.join(root, '.nimi/local/renderer', carrier);
  const stage = path.join(workspace, 'apps/readest-app');
  await mkdir(stage, { recursive: true });
  for (const [target, source] of [
    [path.join(workspace, 'packages'), path.join(root, 'packages')],
    [path.join(workspace, 'node_modules'), path.join(root, 'node_modules')],
    [path.join(stage, 'node_modules'), path.join(product, 'node_modules')],
    [path.join(stage, 'src-tauri'), path.join(product, 'src-tauri')],
  ]) {
    try { await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  await cp(path.join(root, 'nimi.app.yaml'), path.join(workspace, 'nimi.app.yaml'));
  for (const name of ['.env', 'package.json', 'i18n-langs.json', 'postcss.config.mjs', 'tsconfig.json', 'next.config.mjs', 'raw-loader.d.ts', 'pdfjs.d.ts']) {
    await cp(path.join(product, name), path.join(stage, name));
  }
  await mkdir(path.join(stage, 'scripts'), { recursive: true });
  await cp(path.join(product, 'scripts/reader-browser-url.cjs'), path.join(stage, 'scripts/reader-browser-url.cjs'));
  for (const dir of ['src', 'public', 'data']) {
    await rm(path.join(stage, dir), { recursive: true, force: true });
    await cp(path.join(product, dir), path.join(stage, dir), {
      recursive: true,
      filter(file) {
        const rel = path.relative(product, file).split(path.sep).join('/');
        return !rel.split('/').includes('__tests__') && !['src/app/api','src/pages','src/middleware.ts','src/app/runtime-config.js','src/sw.ts','public/sw.js'].includes(rel);
      },
    });
  }
  return stage;
}

export async function buildReader(carrier, env = {}) {
  await prepareReaderAssets();
  const cwd = await prepareReaderProject(carrier);
  const child = runNext('build', cwd, {
    // Match the memory budget of Readest's production Web build.
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=12288',
    NEXT_PUBLIC_NIMI_CARRIER: carrier, NEXT_PUBLIC_APP_PLATFORM: 'web', ...env,
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Readest build failed (${signal || code})`)));
  });
  return path.join(cwd, 'out');
}

function runNode(args) {
  const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Readest command failed (${signal || code}): ${args[0]}`)));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [, , command, carrier, target] = process.argv;
  if (carrier !== 'desktop') throw new Error('Expected desktop renderer');
  if (command === 'dev') {
    await prepareReaderAssets();
    const child = runNext('dev', product, { NEXT_PUBLIC_NIMI_CARRIER: carrier, NEXT_PUBLIC_APP_PLATFORM: 'web' }, ['--hostname', '127.0.0.1', '--port', '5787']);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
    child.once('exit', code => { process.exitCode = code ?? 1; });
  } else if (command === 'build' || command === 'production') {
    if (command === 'production') {
      const nativeTarget = process.platform === 'darwin' && process.arch === 'arm64' ? 'macos-aarch64'
        : process.platform === 'win32' && process.arch === 'x64' ? 'windows-x86_64' : undefined;
      if (!nativeTarget || (target && target !== nativeTarget)) throw new Error(`Build ${target || 'Readest'} on its matching macOS arm64 or Windows x64 host.`);
    }
    const output = await buildReader(carrier);
    const dist = path.join(root, 'dist/renderer');
    await rm(dist, { recursive: true, force: true });
    await cp(output, dist, { recursive: true });
    if (command === 'production') {
      await runNode(['scripts/build-localsend.mjs']);
      const requireRoot = createRequire(path.join(root, 'package.json'));
      await runNode([requireRoot.resolve('typescript/bin/tsc'), '-p', 'tsconfig.electron.json']);
      await runNode(['scripts/bundle-electron-preload.mjs']);
      await runNode(['scripts/package-electron-production.mjs']);
    }
  } else throw new Error('Expected build or dev');
}
