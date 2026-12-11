// Windows installer: electron-builder lays out the app (dist/win-unpacked),
// then NSIS packages it with build/installer.nsi. Works on Windows, macOS and
// Linux; needs makensis (NSIS 3) on the PATH or in its usual Windows folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });

const makensis = ['makensis', 'C:\\Program Files (x86)\\NSIS\\makensis.exe', 'C:\\Program Files\\NSIS\\makensis.exe']
  .find((p) => { try { execFileSync(p, ['-VERSION'], { stdio: 'ignore' }); return true; } catch { return false; } });
if (!makensis) {
  console.error('makensis not found. Install NSIS 3 (https://nsis.sourceforge.io, or apt/brew install nsis).');
  process.exit(1);
}

run('node', ['scripts/copy-web.mjs']);
run('npx', ['electron-builder', '--win', 'dir', '--x64', '--publish', 'never']);

const out = path.join(root, 'dist', `Wheelhouse-Setup-${version}-x64.exe`);
execFileSync(makensis, ['-V2', `-DVERSION=${version}`, `-DSRC=${path.join(root, 'dist', 'win-unpacked')}`, `-DOUT=${out}`, path.join(root, 'build', 'installer.nsi')], { stdio: 'inherit' });
console.log(`\nInstaller: ${path.relative(root, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
