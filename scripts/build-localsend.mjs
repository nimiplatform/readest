import { spawnSync } from 'node:child_process';
import path from 'node:path';
const result = spawnSync('cargo', ['build', '--locked', '--release', '--manifest-path', 'src-electron/localsend/Cargo.toml'], {
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: path.resolve('.nimi/local/localsend-target') },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
