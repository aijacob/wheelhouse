import 'dart:convert';

import 'identity.dart';
import 'models.dart';
import 'store.dart';

class TrustError implements Exception {
  TrustError(this.message, this.code);
  final String message;
  final String code;
  @override
  String toString() => message;
}

/// Chain of trust for device keys; mirrors web/js/trust.js.
/// A key is accepted only if pinned here, or endorsed by a pinned key.
class Trust {
  Trust._();
  static final Trust instance = Trust._();
  static const _key = 'wh.pins';

  Future<Map<String, String>> _load() async {
    final raw = await SecureStore.instance.read(_key);
    if (raw == null) return {};
    try {
      return Map<String, String>.from(jsonDecode(raw) as Map);
    } catch (_) {
      return {};
    }
  }

  Future<void> _save(Map<String, String> pins) => SecureStore.instance.write(_key, jsonEncode(pins));

  Future<void> pin(String deviceId, String key) async {
    final p = await _load();
    p[deviceId] = key;
    await _save(p);
  }

  Future<void> clear() => SecureStore.instance.write(_key, null);

  Future<String> keyFor(String deviceId, Roster roster) async {
    if (!roster.devices.any((d) => d.id == deviceId)) {
      throw TrustError('That device has been removed', 'unknown');
    }
    final pins = await _load();
    final all = [...roster.devices, ...roster.revokedKeys];
    final key = await _verify(deviceId, all, pins, <String>{});
    await _save(pins);
    return key;
  }

  Future<String> _verify(String id, List<Device> all, Map<String, String> pins, Set<String> seen) async {
    final dev = all.where((d) => d.id == id).firstOrNull;
    if (dev == null) throw TrustError('Device is not on this account', 'unknown');
    final pinned = pins[id];
    if (pinned != null) {
      if (pinned != dev.publicKey) {
        throw TrustError('The security key for "${dev.name}" has changed. If you reinstalled Wheelhouse there, remove it and add it again.', 'key_changed');
      }
      return dev.publicKey;
    }
    if (!dev.trusted) throw TrustError('"${dev.name}" is waiting for approval', 'untrusted');
    if (!seen.add(id)) throw TrustError('Approval chain loops', 'loop');
    if (dev.endorsedBy != null) {
      final approverKey = await _verify(dev.endorsedBy!, all, pins, seen);
      final ok = await Identity.verify(approverKey, endorsementMessage(dev.id, dev.publicKey), dev.endorsement);
      if (!ok) throw TrustError('The approval for "${dev.name}" does not check out', 'bad_endorsement');
    } else if (pins.isNotEmpty && all.any((d) => d.endorsedBy == null && pins.containsKey(d.id) && d.id != id)) {
      throw TrustError('"${dev.name}" has no valid approval', 'no_endorsement');
    }
    pins[id] = dev.publicKey;
    return dev.publicKey;
  }
}
