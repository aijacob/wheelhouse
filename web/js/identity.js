// Device identity: an Ed25519 key pair that is created on this device and
// never leaves it. In a browser the private key is a non-extractable
// WebCrypto key kept in IndexedDB. The desktop and mobile apps provide the
// same interface from native secure storage.

import { b64u, fromB64u, utf8, sha256 } from './util.js';

const DB = 'wheelhouse-identity';
const STORE = 'keys';

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbOp(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

let cached;

export async function getIdentity() {
  if (window.wheelhouseNative?.identity) return window.wheelhouseNative.identity;
  if (cached) return cached;
  if (!crypto?.subtle) throw new Error('This browser needs a secure (https) connection to create a device key.');
  let kp = await idbOp('readonly', (s) => s.get('device'));
  if (!kp) {
    try {
      kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
    } catch {
      throw new Error('This browser does not support Ed25519 keys. Update it, or use Chrome, Edge, Firefox or Safari 17+.');
    }
    await idbOp('readwrite', (s) => s.put(kp, 'device'));
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  cached = {
    publicKey: b64u(raw),
    sign: async (message) => b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, utf8(message)))),
  };
  return cached;
}

export async function resetIdentity() {
  cached = null;
  if (window.wheelhouseNative?.resetIdentity) return window.wheelhouseNative.resetIdentity();
  await idbOp('readwrite', (s) => s.delete('device'));
}

export async function verifySignature(publicKeyB64u, message, signatureB64u) {
  try {
    const key = await crypto.subtle.importKey('raw', fromB64u(publicKeyB64u), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64u(signatureB64u), utf8(message));
  } catch {
    return false;
  }
}

// 8-digit code shown on both devices while approving. Must match the
// server's pairCode() and the mobile app's implementation.
export async function pairCode(publicKeyB64u) {
  const h = await sha256(fromB64u(publicKeyB64u));
  const n = ((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
  const s = String(n % 1e8).padStart(8, '0');
  return `${s.slice(0, 4)} ${s.slice(4)}`;
}

export const endorsementMessage = (deviceId, publicKey) => `wheelhouse/endorse/v1|${deviceId}|${publicKey}`;

// DTLS fingerprints from an SDP blob, normalised so both sides compute the
// same string.
export function sdpFingerprints(sdp) {
  const out = new Set();
  for (const line of String(sdp).split(/\r?\n/)) {
    const m = /^a=fingerprint:(\S+)\s+(\S+)/.exec(line.trim());
    if (m) out.add(`${m[1].toLowerCase()} ${m[2].toUpperCase()}`);
  }
  return [...out].sort().join(',');
}

// What each side signs during the handshake. Binding the DTLS certificate
// fingerprint to the device key means nobody in the middle (including the
// signaling server) can substitute their own certificate.
export const handshakeMessage = (sessionId, role, sdp) => `wheelhouse/dtls/v1|${sessionId}|${role}|${sdpFingerprints(sdp)}`;

// Short code both people can compare to confirm they share one encrypted link.
export async function linkCode(offerSdp, answerSdp) {
  const h = await sha256(utf8(`${sdpFingerprints(offerSdp)}|${sdpFingerprints(answerSdp)}`));
  const n = ((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3];
  const s = String(n % 1e6).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}
