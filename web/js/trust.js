// Chain of trust for device keys.
//
// The server hands out each device's public key, but a client does not take
// that on faith. A key is accepted only if it is already pinned on this
// device, or if it carries an endorsement signed by a key that is (directly
// or through a chain of approvals). The first device on an account has no
// endorser and is pinned the first time it is seen (trust on first use).
// After that, a compromised server cannot slip in a device or swap a key
// without this check failing.
//
// `roster` is { devices, revokedKeys } as returned by GET /api/devices or the
// signaling hello. Removed devices stay in revokedKeys so approvals they
// signed earlier can still be checked; they can never be a session peer.

import { verifySignature, endorsementMessage } from './identity.js';

const PIN_KEY = 'wh.pins';

export class TrustError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export function createTrust({ storage = window.wheelhouseNative?.pinStore || localStorage } = {}) {
  const load = () => {
    try { return JSON.parse(storage.getItem(PIN_KEY) || '{}'); } catch { return {}; }
  };
  const save = (pins) => storage.setItem(PIN_KEY, JSON.stringify(pins));

  async function verifyChain(deviceId, all, pins, seen) {
    const dev = all.find((d) => d.id === deviceId);
    if (!dev) throw new TrustError('Device is not on this account', 'unknown');
    if (pins[deviceId]) {
      if (pins[deviceId] !== dev.publicKey) {
        throw new TrustError(`The security key for "${dev.name}" has changed. If you reinstalled Wheelhouse there, remove that device and add it again.`, 'key_changed');
      }
      return dev.publicKey;
    }
    if (!dev.trusted) throw new TrustError(`"${dev.name}" is waiting for approval`, 'untrusted');
    if (seen.has(deviceId)) throw new TrustError('Approval chain loops back on itself', 'loop');
    seen.add(deviceId);
    if (dev.endorsedBy) {
      const approverKey = await verifyChain(dev.endorsedBy, all, pins, seen);
      const ok = await verifySignature(approverKey, endorsementMessage(dev.id, dev.publicKey), dev.endorsement);
      if (!ok) throw new TrustError(`The approval for "${dev.name}" does not check out`, 'bad_endorsement');
    } else if (Object.keys(pins).length > 0) {
      // A second "first device" appearing after we already pinned keys for
      // this account would be the server inventing a root. Refuse it.
      const pinnedRoot = all.some((d) => !d.endorsedBy && pins[d.id] && d.id !== deviceId);
      if (pinnedRoot) throw new TrustError(`"${dev.name}" has no valid approval`, 'no_endorsement');
    }
    pins[deviceId] = dev.publicKey;
    return dev.publicKey;
  }

  return {
    // Verified public key for an active device, pinning it (and any
    // approvers) on success.
    async keyFor(deviceId, roster) {
      const active = roster.devices.find((d) => d.id === deviceId);
      if (!active) throw new TrustError('That device has been removed', 'unknown');
      const pins = load();
      const key = await verifyChain(deviceId, [...roster.devices, ...(roster.revokedKeys || [])], pins, new Set());
      save(pins);
      return key;
    },
    pin(deviceId, key) { const p = load(); p[deviceId] = key; save(p); },
    isPinned: (deviceId) => !!load()[deviceId],
    // Verify every approved device. Returns [{id, error}] for failures.
    async check(roster) {
      const bad = [];
      for (const d of roster.devices) {
        if (!d.trusted) continue;
        try { await this.keyFor(d.id, roster); } catch (e) { bad.push({ id: d.id, error: e }); }
      }
      return bad;
    },
    clear() { storage.removeItem(PIN_KEY); },
  };
}
