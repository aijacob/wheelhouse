import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:wheelhouse/core/identity.dart';

// Vectors produced by the server (Node crypto) so all three clients agree.
const pub = '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw';
const sig = 'UlAfEe8qspQAgqwani09DCQY0k8Atyg3AzwJHilVqK3rP0q68qz_8dyX1RbrsGtYUzfBhMmc_B_zG4188-V6Cg';

void main() {
  test('pair code matches the server', () async {
    expect(await pairCode(pub), '6987 8290');
  });

  test('verifies a signature made by Node', () async {
    expect(await Identity.verify(pub, endorsementMessage('dev-1', pub), sig), isTrue);
    expect(await Identity.verify(pub, endorsementMessage('dev-2', pub), sig), isFalse);
  });

  test('a key from the same seed gives the same public key', () async {
    final kp = await Ed25519().newKeyPairFromSeed(List.filled(32, 7));
    expect(b64u((await kp.extractPublicKey()).bytes), pub);
  });

  test('DTLS fingerprints are normalised and sorted', () {
    const sdp = 'v=0\r\na=fingerprint:SHA-256 ab:cd\r\na=fingerprint:sha-256 AB:CD\r\na=fingerprint:sha-1 00:11\r\n';
    expect(sdpFingerprints(sdp), 'sha-1 00:11,sha-256 AB:CD');
    expect(handshakeMessage('s1', 'offer', sdp), 'wheelhouse/dtls/v1|s1|offer|sha-1 00:11,sha-256 AB:CD');
  });
}
