import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Keychain (iOS) / Keystore-backed EncryptedSharedPreferences (Android)
/// storage for tokens, pinned keys and the device's private key seed.
class SecureStore {
  SecureStore._();
  static final SecureStore instance = SecureStore._();

  final _s = const FlutterSecureStorage(
    iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device),
  );

  Future<String?> read(String key) => _s.read(key: key);
  Future<void> write(String key, String? value) =>
      value == null ? _s.delete(key: key) : _s.write(key: key, value: value);

  Future<Map<String, dynamic>?> readJson(String key) async {
    final v = await read(key);
    if (v == null) return null;
    try {
      return jsonDecode(v) as Map<String, dynamic>;
    } catch (_) {
      return null;
    }
  }

  Future<void> writeJson(String key, Map<String, dynamic>? value) =>
      write(key, value == null ? null : jsonEncode(value));
}
