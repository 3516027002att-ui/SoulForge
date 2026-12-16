import { mkdirSync, copyFileSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(root, 'apps', 'desktop', '.native', 'scene-build');
const output = join(root, 'apps', 'desktop', '.native', 'scene_engine.node');
const libName = {
  win32: 'soulforge_scene_addon.dll',
  linux: 'libsoulforge_scene_addon.so',
  darwin: 'libsoulforge_scene_addon.dylib',
}[process.platform];
if (!libName) throw new Error(`Native scene is unavailable on ${process.platform}`);
const manifest = join(root, 'native', 'scene-addon', 'Cargo.toml');
const result = spawnSync(process.env.CARGO || 'cargo',
  ['build', '--locked', '--release', '--manifest-path', manifest, '--target-dir', buildDir],
  { cwd: root, stdio: 'inherit', timeout: 12 * 60_000 });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
mkdirSync(dirname(output), { recursive: true });
const temp = `${output}.${process.pid}.tmp`;
copyFileSync(join(buildDir, 'release', libName), temp);
renameSync(temp, output);
console.log('Native scene module ready.');
