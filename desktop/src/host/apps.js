// Installed apps the controller can launch.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let cache = { at: 0, apps: [] };
const TTL = 5 * 60_000;

async function walk(dir, depth, exts, out) {
  if (depth < 0) return;
  let items;
  try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) {
      if (exts.includes('.app') && it.name.endsWith('.app')) out.push(p);
      else await walk(p, depth - 1, exts, out);
    } else if (exts.includes(path.extname(it.name).toLowerCase())) {
      out.push(p);
    }
  }
}

async function windowsApps() {
  const dirs = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];
  const files = [];
  for (const d of dirs) await walk(d, 4, ['.lnk', '.url', '.appref-ms'], files);
  return files.map((f) => ({ id: f, name: path.basename(f, path.extname(f)) }))
    .filter((a) => !/uninstall|readme|help|release notes|website|documentation/i.test(a.name));
}

async function macApps() {
  const files = [];
  for (const d of ['/Applications', '/System/Applications', path.join(os.homedir(), 'Applications')]) await walk(d, 2, ['.app'], files);
  return files.map((f) => ({ id: f, name: path.basename(f, '.app') }));
}

async function linuxApps() {
  const files = [];
  const dirs = ['/usr/share/applications', '/usr/local/share/applications', path.join(os.homedir(), '.local/share/applications'), '/var/lib/flatpak/exports/share/applications'];
  for (const d of dirs) await walk(d, 1, ['.desktop'], files);
  const apps = [];
  for (const f of files) {
    try {
      const txt = await fs.readFile(f, 'utf8');
      if (/^NoDisplay=true/m.test(txt) || /^Hidden=true/m.test(txt)) continue;
      const name = /^Name=(.+)$/m.exec(txt)?.[1];
      if (name) apps.push({ id: f, name });
    } catch { /* unreadable */ }
  }
  return apps;
}

export async function listApps(platform = process.platform) {
  if (Date.now() - cache.at < TTL && cache.apps.length) return cache.apps;
  const raw = platform === 'win32' ? await windowsApps() : platform === 'darwin' ? await macApps() : await linuxApps();
  const seen = new Set();
  const apps = raw.filter((a) => { const k = a.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  cache = { at: Date.now(), apps };
  return apps;
}

// Only ids from the list we handed out can be launched.
export async function resolveApp(id) {
  const apps = await listApps();
  return apps.find((a) => a.id === id) || null;
}
