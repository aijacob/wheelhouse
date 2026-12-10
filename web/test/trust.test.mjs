// Client-side trust checks, run with: node --test web/test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTrust } from '../js/trust.js';
import { endorsementMessage, handshakeMessage, verifySignature, pairCode } from '../js/identity.js';

const memStore = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
function key() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ format: 'jwk' }).x, sign: (m) => crypto.sign(null, Buffer.from(m), privateKey).toString('base64url') };
}
const dev = (id, k, extra = {}) => ({ id, name: id, publicKey: k.pub, trusted: true, ...extra });

test('accepts an approval chain from a pinned root', async () => {
  const a = key(); const b = key(); const c = key();
  const roster = { devices: [
    dev('laptop', a),
    dev('phone', b, { endorsedBy: 'laptop', endorsement: a.sign(endorsementMessage('phone', b.pub)) }),
    dev('tablet', c, { endorsedBy: 'phone', endorsement: b.sign(endorsementMessage('tablet', c.pub)) }),
  ], revokedKeys: [] };
  const t = createTrust({ storage: memStore() });
  assert.equal(await t.keyFor('tablet', roster), c.pub);
  assert.equal(t.isPinned('laptop'), true);
});

test('rejects a forged approval, a swapped key and a second root', async () => {
  const a = key(); const b = key(); const evil = key();
  const storage = memStore();
  const t = createTrust({ storage });
  const good = { devices: [dev('laptop', a), dev('phone', b, { endorsedBy: 'laptop', endorsement: a.sign(endorsementMessage('phone', b.pub)) })], revokedKeys: [] };
  await t.keyFor('phone', good);

  // Server claims a new device approved by the laptop, but signed with another key.
  const forged = { devices: [...good.devices, dev('intruder', evil, { endorsedBy: 'laptop', endorsement: evil.sign(endorsementMessage('intruder', evil.pub)) })], revokedKeys: [] };
  await assert.rejects(t.keyFor('intruder', forged), /does not check out/);

  // Server swaps the phone's key.
  const swapped = { devices: [good.devices[0], dev('phone', evil, { endorsedBy: 'laptop', endorsement: 'x' })], revokedKeys: [] };
  await assert.rejects(t.keyFor('phone', swapped), /has changed/);

  // Server invents another "first device" with no approval.
  const root2 = { devices: [...good.devices, dev('fake-root', evil)], revokedKeys: [] };
  await assert.rejects(t.keyFor('fake-root', root2), /no valid approval/);
});

test('approvals from a removed device still verify', async () => {
  const a = key(); const b = key();
  const t = createTrust({ storage: memStore() });
  t.pin('laptop', a.pub);
  const roster = { devices: [dev('phone', b, { endorsedBy: 'laptop', endorsement: a.sign(endorsementMessage('phone', b.pub)) })],
    revokedKeys: [{ ...dev('laptop', a), revoked: true }] };
  assert.equal(await t.keyFor('phone', roster), b.pub);
  await assert.rejects(t.keyFor('laptop', roster), /removed/);
});

test('handshake signature binds the DTLS fingerprint', async () => {
  const a = key();
  const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n';
  const sig = a.sign(handshakeMessage('s1', 'offer', sdp));
  assert.equal(await verifySignature(a.pub, handshakeMessage('s1', 'offer', sdp), sig), true);
  const mitm = 'v=0\r\na=fingerprint:sha-256 CC:DD\r\n';
  assert.equal(await verifySignature(a.pub, handshakeMessage('s1', 'offer', mitm), sig), false);
  assert.equal(await verifySignature(a.pub, handshakeMessage('s2', 'offer', sdp), sig), false);
});

test('pair code matches the server and the phone app', async () => {
  assert.equal(await pairCode('6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw'), '6987 8290');
});
