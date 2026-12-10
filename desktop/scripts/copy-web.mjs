// Copies the shared web UI into the desktop app so it is served locally
// (wheelhouse://app) instead of being loaded from the internet.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', '..', 'web');
const dest = path.join(here, '..', 'web-bundle');
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
console.log(`web UI copied to ${path.relative(process.cwd(), dest)}`);
