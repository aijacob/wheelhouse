import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import 'store.dart';

/// This device's Ed25519 identity. The 32-byte seed lives only in the
/// platform keystore. Message formats and codes match web/js/identity.js.
class Identity {
  Identity._(this._keyPair, this.publicKey);

  final SimpleKeyPair _keyPair;
  final String publicKey; // raw 32 bytes, base64url without padding

  static final _ed = Ed25519();
  static Identity? _cached;

  static Future<Identity> load() async {
    if (_cached != null) return _cached!;
    final store = SecureStore.instance;
    var seedB64 = await store.read('identity.seed');
    if (seedB64 == null) {
      final rnd = Random.secure();
      final seed = Uint8List.fromList(List.generate(32, (_) => rnd.nextInt(256)));
      seedB64 = base64Url.encode(seed);
      await store.write('identity.seed', seedB64);
    }
    final kp = await _ed.newKeyPairFromSeed(base64Url.decode(seedB64));
    final pub = await kp.extractPublicKey();
    _cached = Identity._(kp, b64u(pub.bytes));
    return _cached!;
  }

  static Future<void> reset() async {
    _cached = null;
    await SecureStore.instance.write('identity.seed', null);
  }

  /// Signs only Wheelhouse approval and handshake messages.
  Future<String> sign(String message) async {
    if (!RegExp(r'^wheelhouse/(endorse|dtls)/v1\|').hasMatch(message)) {
      throw StateError('Refusing to sign an unknown message');
    }
    final sig = await _ed.sign(utf8.encode(message), keyPair: _keyPair);
    return b64u(sig.bytes);
  }

  static Future<bool> verify(String publicKeyB64u, String message, String? signatureB64u) async {
    if (signatureB64u == null) return false;
    try {
      final pk = SimplePublicKey(fromB64u(publicKeyB64u), type: KeyPairType.ed25519);
      return await _ed.verify(utf8.encode(message), signature: Signature(fromB64u(signatureB64u), publicKey: pk));
    } catch (_) {
      return false;
    }
  }
}

String b64u(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');
Uint8List fromB64u(String s) => base64Url.decode(base64Url.normalize(s));

String endorsementMessage(String deviceId, String publicKey) => 'wheelhouse/endorse/v1|$deviceId|$publicKey';

String sdpFingerprints(String sdp) {
  final out = <String>{};
  final re = RegExp(r'^a=fingerprint:(\S+)\s+(\S+)');
  for (final line in sdp.split(RegExp(r'\r?\n'))) {
    final m = re.firstMatch(line.trim());
    if (m != null) out.add('${m.group(1)!.toLowerCase()} ${m.group(2)!.toUpperCase()}');
  }
  final list = out.toList()..sort();
  return list.join(',');
}

String handshakeMessage(String sessionId, String role, String sdp) =>
    'wheelhouse/dtls/v1|$sessionId|$role|${sdpFingerprints(sdp)}';

Future<int> _first32(List<int> data) async {
  final h = (await Sha256().hash(data)).bytes;
  return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) & 0xffffffff;
}

/// 8-digit approval code, same as the web and server implementations.
Future<String> pairCode(String publicKeyB64u) async {
  final n = await _first32(fromB64u(publicKeyB64u));
  final s = (n % 100000000).toString().padLeft(8, '0');
  return '${s.substring(0, 4)} ${s.substring(4)}';
}

Future<String> linkCode(String offerSdp, String answerSdp) async {
  final n = await _first32(utf8.encode('${sdpFingerprints(offerSdp)}|${sdpFingerprints(answerSdp)}'));
  final s = (n % 1000000).toString().padLeft(6, '0');
  return '${s.substring(0, 3)} ${s.substring(3)}';
}
