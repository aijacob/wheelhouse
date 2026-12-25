import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { libnutKey } from '../src/host/keymap.js';
import { list, cleanName, FileHandles } from '../src/host/files.js';

test('key codes map to libnut keys', () => {
  assert.equal(libnutKey('KeyQ'), 'q');
  assert.equal(libnutKey('Digit7'), '7');
  assert.equal(libnutKey('Numpad3'), 'numpad_3');
  assert.equal(libnutKey('F12'), 'f12');
  assert.equal(libnutKey('ArrowLeft'), 'left');
  assert.equal(libnutKey('Backquote'), '`');
  assert.equal(libnutKey('ShiftRight'), 'right_shift');
  assert.equal(libnutKey('MetaLeft', 'win32'), 'win');
  assert.equal(libnutKey('MetaLeft', 'darwin'), 'cmd');
  assert.equal(libnutKey('MetaLeft', 'linux'), 'meta');
  assert.equal(libnutKey('Fn'), null);
  assert.equal(libnutKey('constructor'), null);
  assert.equal(libnutKey({}), null);
});

test('incoming file names are made safe', () => {
  assert.equal(cleanName('../../etc/passwd'), 'passwd');
  assert.equal(cleanName('C:\\Windows\\evil.exe'), 'C__Windows_evil.exe'.split(/[\\/]/).pop());
  assert.equal(cleanName('a<b>:c?.txt'), 'a_b__c_.txt');
  assert.match(cleanName('CON'), /^file-\d+$/);
  assert.match(cleanName('...'), /^file-\d+$/);
});

test('listing hides dotfiles and sorts folders first', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-'));
  await fs.mkdir(path.join(dir, 'zeta'));
  await fs.writeFile(path.join(dir, 'alpha.txt'), 'x');
  await fs.writeFile(path.join(dir, '.secret'), 'x');
  const r = await list(dir);
  assert.deepEqual(r.entries.map((e) => e.name), ['zeta', 'alpha.txt']);
  assert.equal(r.parent, path.dirname(dir));
  await assert.rejects(list(path.join(dir, 'missing')), /doesn’t exist/);
});

test('uploads never overwrite and reject oversized writes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-'));
  await fs.writeFile(path.join(dir, 'a.txt'), 'old');
  const fh = new FileHandles();
  const { id } = await fh.openWrite(dir, 'a.txt', 3);
  await fh.write(id, new Uint8Array([110, 101, 119]));
  await assert.rejects(fh.write(id, new Uint8Array([1])), /More data/);
  const p = await fh.commit(id);
  assert.equal(path.basename(p), 'a (1).txt');
  assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'old');
  assert.equal(await fs.readFile(p, 'utf8'), 'new');

  const r = await fh.openRead(p);
  const chunk = await fh.read(r.id, 1, 10);
  assert.equal(Buffer.from(chunk).toString(), 'ew');
  await fh.close(r.id);
});

test('a file handle only works in the session that opened it', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-'));
  await fs.writeFile(path.join(dir, 'private.txt'), 'secret');
  const fh = new FileHandles();
  const r = await fh.openRead(path.join(dir, 'private.txt'), 'one');
  const w = await fh.openWrite(dir, 'new.txt', 1, 'one');
  await assert.rejects(fh.read(r.id, 0, 6, 'two'), /not found/);
  await assert.rejects(fh.write(w.id, new Uint8Array([1]), 'two'), /not found/);
  await assert.rejects(fh.commit(w.id, 'two'), /not found/);
  await fh.close(r.id, 'two');
  await fh.closeAll('two');
  assert.equal(Buffer.from(await fh.read(r.id, 0, 6, 'one')).toString(), 'secret');
  await fh.closeAll('one');
  await assert.rejects(fh.read(r.id, 0, 6, 'one'), /not found/);
  assert.deepEqual(await fs.readdir(dir), ['private.txt']);
});

test('the app refuses file calls from a session that is waiting or view only', async () => {
  const main = await fs.readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  for (const line of main.split('\n').filter((l) => /files\.(openRead|read|close|openWrite|write|commit)\(/.test(l))) {
    assert.match(line, /fileSession\(e\)/);
  }
});
