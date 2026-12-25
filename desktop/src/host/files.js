// File browsing and transfer on the host computer.

import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_ENTRIES = 3000;
const HIDDEN_WIN = new Set(['desktop.ini', 'thumbs.db', '$recycle.bin', 'system volume information', 'ntuser.dat']);

export async function roots(platform = process.platform) {
  const home = os.homedir();
  const out = [];
  const add = async (name, p) => { try { if ((await fs.stat(p)).isDirectory()) out.push({ name, path: p }); } catch { /* missing */ } };
  await add('Home', home);
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music']) await add(n, path.join(home, n));
  if (platform === 'win32') {
    for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const p = `${l}:\\`;
      if (fss.existsSync(p)) out.push({ name: `Drive ${l}:`, path: p });
    }
  } else if (platform === 'darwin') {
    try { for (const v of await fs.readdir('/Volumes')) out.push({ name: v, path: path.join('/Volumes', v) }); } catch { /* none */ }
  } else {
    out.push({ name: 'Computer', path: '/' });
    for (const base of ['/media', '/mnt']) {
      try { for (const v of await fs.readdir(base)) await add(v, path.join(base, v)); } catch { /* none */ }
    }
  }
  return out;
}

export async function list(dir) {
  if (typeof dir !== 'string' || !dir) throw new Error('Choose a folder');
  const abs = path.resolve(dir);
  const dirents = await fs.readdir(abs, { withFileTypes: true }).catch((e) => { throw new Error(friendly(e, abs)); });
  const entries = [];
  for (const d of dirents.slice(0, MAX_ENTRIES)) {
    if (d.name.startsWith('.') || HIDDEN_WIN.has(d.name.toLowerCase())) continue;
    const p = path.join(abs, d.name);
    let st;
    try { st = await fs.stat(p); } catch { continue; }
    entries.push({ name: d.name, path: p, dir: st.isDirectory(), size: st.isDirectory() ? null : st.size, mtime: st.mtimeMs });
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? null : parent, entries };
}

function friendly(e, p) {
  if (e.code === 'ENOENT') return `${p} doesn’t exist any more`;
  if (e.code === 'EACCES' || e.code === 'EPERM') return `No permission to open ${p}`;
  if (e.code === 'ENOTDIR') return `${p} is not a folder`;
  return e.message;
}

// Safe file name for something arriving from another device.
export function cleanName(name) {
  let n = path.basename(String(name)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  n = n.replace(/^\.+/, '').slice(0, 200);
  if (!n || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `file-${Date.now()}`;
  return n;
}

async function freePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try { await fs.access(candidate); } catch { return candidate; }
  }
  throw new Error('Too many files with that name');
}

// Open files, each tied to the session (`owner`) that opened it.
export class FileHandles {
  constructor() { this.handles = new Map(); }

  async openRead(p, owner) {
    const abs = path.resolve(String(p));
    const st = await fs.stat(abs).catch((e) => { throw new Error(friendly(e, abs)); });
    if (st.isDirectory()) throw new Error('Folders can’t be downloaded yet. Zip it first.');
    const fh = await fs.open(abs, 'r');
    const id = crypto.randomUUID();
    this.handles.set(id, { kind: 'read', fh, owner });
    return { id, name: path.basename(abs), size: st.size };
  }

  async read(id, offset, length, owner) {
    const h = this.#get(id, 'read', owner);
    const len = Math.max(0, Math.min(Number(length) || 0, 64 * 1024));
    const buf = Buffer.alloc(len);
    const { bytesRead } = await h.fh.read(buf, 0, len, Number(offset) || 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  }

  async openWrite(dir, name, size, owner) {
    const target = path.resolve(String(dir || path.join(os.homedir(), 'Downloads')));
    const st = await fs.stat(target).catch(() => null);
    if (!st?.isDirectory()) throw new Error('That folder doesn’t exist');
    const final = await freePath(target, cleanName(name));
    const tmp = `${final}.wheelhouse-part`;
    const fh = await fs.open(tmp, 'w');
    const id = crypto.randomUUID();
    this.handles.set(id, { kind: 'write', fh, tmp, final, size: Number(size) || 0, written: 0, owner });
    return { id };
  }

  async write(id, chunk, owner) {
    const h = this.#get(id, 'write', owner);
    const buf = Buffer.from(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength ?? chunk.length);
    if (h.written + buf.length > h.size) throw new Error('More data than announced');
    await h.fh.write(buf, 0, buf.length, h.written);
    h.written += buf.length;
  }

  async commit(id, owner) {
    const h = this.#get(id, 'write', owner);
    this.handles.delete(id);
    await h.fh.close();
    if (h.written !== h.size) { await fs.rm(h.tmp, { force: true }); throw new Error('Transfer incomplete'); }
    await fs.rename(h.tmp, h.final);
    return h.final;
  }

  async close(id, owner) {
    const h = this.handles.get(id);
    if (!h || h.owner !== owner) return;
    this.handles.delete(id);
    await h.fh.close().catch(() => {});
    if (h.kind === 'write') await fs.rm(h.tmp, { force: true }).catch(() => {});
  }

  // Everything one session has open.
  async closeAll(owner) { for (const [id, h] of [...this.handles]) if (h.owner === owner) await this.close(id, owner); }

  #get(id, kind, owner) {
    const h = this.handles.get(id);
    if (!h || h.kind !== kind || h.owner !== owner) throw new Error('Transfer not found');
    return h;
  }
}
