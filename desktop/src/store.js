// Encrypted local vault (OS keychain via Electron safeStorage: DPAPI on
// Windows, Keychain on macOS, libsecret on Linux) for sign-in tokens, the
// device token, pinned peer keys and this device's private signing key.

import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

let data = null;
const file = () => path.join(app.getPath('userData'), 'vault.bin');

function canEncrypt() {
  try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
}

function load() {
  if (data) return data;
  try {
    const buf = fs.readFileSync(file());
    const text = buf.subarray(0, 4).toString() === 'PLN:' ? buf.subarray(4).toString('utf8') : safeStorage.decryptString(buf);
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  return data;
}

function persist() {
  const json = JSON.stringify(data);
  // Without an OS keyring (some Linux setups) fall back to a 0600 file.
  const out = canEncrypt() ? safeStorage.encryptString(json) : Buffer.concat([Buffer.from('PLN:'), Buffer.from(json)]);
  const tmp = `${file()}.tmp`;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(tmp, out, { mode: 0o600 });
  fs.renameSync(tmp, file());
}

export const store = {
  get: (k) => load()[k] ?? null,
  set(k, v) {
    load();
    if (v === null || v === undefined) delete data[k];
    else data[k] = v;
    persist();
  },
  encrypted: () => canEncrypt(),
};

let identity = null;
export function getIdentity() {
  if (identity) return identity;
  let pem = store.get('identityKey');
  if (!pem) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    store.set('identityKey', pem);
  }
  const key = crypto.createPrivateKey(pem);
  const publicKey = crypto.createPublicKey(key).export({ format: 'jwk' }).x;
  identity = {
    publicKey,
    sign: (message) => crypto.sign(null, Buffer.from(String(message), 'utf8'), key).toString('base64url'),
  };
  return identity;
}

export function resetIdentity() {
  identity = null;
  store.set('identityKey', null);
}
