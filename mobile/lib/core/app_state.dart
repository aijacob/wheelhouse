import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:permission_handler/permission_handler.dart';

import 'api.dart';
import 'host_platform.dart';
import 'identity.dart';
import 'models.dart';
import 'purchases.dart';
import 'session.dart';
import 'signal.dart';
import 'trust.dart';

/// Everything the UI needs: account, this device, the roster, the signaling
/// socket, and (on phones that share their screen) the host side.
class AppState extends ChangeNotifier {
  final api = Api.instance;
  late Identity identity;
  Signal? signal;
  Roster roster = Roster.empty();
  Device? me;
  String connection = 'idle';
  final _subs = <StreamSubscription>[];

  /// Set by the UI to ask the person whether to accept a connection.
  Future<bool> Function(Map<String, dynamic> from, String mode)? askToAccept;
  final pendingApprovals = StreamController<Device>.broadcast();

  // Hosting (this phone being viewed/controlled).
  bool sharing = false;
  bool inputEnabled = false;
  MediaStream? _screen;
  final hostSessions = <String, HostSession>{};

  Future<void> boot() async {
    await api.load();
    identity = await Identity.load();
    // App Store and Google Play deliver unfinished purchases at launch.
    Purchases.instance.onPlanChanged = (_) => notifyListeners();
    Purchases.instance.start();
    if (!api.signedIn) return;
    await ensureDevice();
    _connect();
  }

  static Caps get localCaps => Platform.isAndroid
      ? Caps(host: true, control: true, input: 'touch', clipboard: true, files: true, apps: true)
      : Caps(host: true, control: true, input: 'none', clipboard: true, files: true, apps: false);

  Future<void> ensureDevice() async {
    final d = api.myDevice;
    if (api.deviceToken != null && d?.publicKey == identity.publicKey) return;
    final r = await api.post('/devices', {
      'name': Platform.isAndroid ? 'Android phone' : 'iPhone',
      'platform': Platform.isAndroid ? 'android' : 'ios',
      'caps': localCaps.toJson(),
      'publicKey': identity.publicKey,
    });
    await api.saveDevice({'device': r['device'], 'deviceToken': r['deviceToken']});
    await Trust.instance.pin((r['device'] as Map)['id'] as String, identity.publicKey);
  }

  void _connect() {
    final s = Signal(api.deviceToken!);
    signal = s;
    _subs.add(s.states.listen((st) async {
      connection = st;
      notifyListeners();
      if (st == 'revoked') {
        // Removed from the account on another device.
        await api.saveDevice(null);
        await signOut(local: true);
      } else if (st == 'unauthorized' && api.signedIn) {
        // Device token no longer valid: register again (needs approval).
        await api.saveDevice(null);
        await Trust.instance.clear();
        for (final x in _subs) {
          await x.cancel();
        }
        _subs.clear();
        signal?.close();
        await ensureDevice();
        _connect();
      }
    }));
    _subs.add(s.messages.listen(_onMessage));
    s.connect();
  }

  void nudge() => signal?.nudge();

  Future<void> _onMessage(Map<String, dynamic> m) async {
    switch (m['type']) {
      case 'hello':
        roster = Roster.fromJson(m);
        me = Device.fromJson((m['device'] as Map).cast<String, dynamic>());
        notifyListeners();
        break;
      case 'presence':
        for (final d in roster.devices) {
          if (d.id == m['deviceId']) {
            d.online = m['online'] == true;
            if (!d.online) d.lastSeenAt = DateTime.now().millisecondsSinceEpoch;
          }
        }
        notifyListeners();
        break;
      case 'account.changed':
        refreshUser();
        break;
      case 'devices.changed':
      case 'device.trusted':
        await refresh();
        break;
      case 'device.pending':
        if (me?.trusted == true) pendingApprovals.add(Device.fromJson((m['device'] as Map).cast<String, dynamic>()));
        await refresh();
        break;
      case 'session.incoming':
        await _onIncoming(m);
        break;
    }
  }

  /// The plan can change from a store, the website or the server.
  Future<void> refreshUser() async {
    try {
      final r = await api.get('/me');
      await api.setUser((r['user'] as Map).cast<String, dynamic>());
      notifyListeners();
    } catch (_) {}
  }

  Future<void> refresh() async {
    try {
      final r = await api.get('/devices', as: As.device);
      roster = Roster.fromJson(r);
      me = roster.devices.where((d) => d.id == api.myDevice?.id).firstOrNull ?? me;
      notifyListeners();
    } catch (_) {}
  }

  List<dynamic> get iceServers => (signal?.hello?['iceServers'] as List?) ?? [];

  Future<List<dynamic>> freshIce() async {
    try {
      return (await api.get('/ice', as: As.device))['iceServers'] as List;
    } catch (_) {
      return iceServers;
    }
  }

  // ---------- approvals ----------
  Future<void> approve(Device d) async {
    final sig = await identity.sign(endorsementMessage(d.id, d.publicKey));
    await api.post('/devices/${d.id}/approve', {'signature': sig}, as: As.device);
    await Trust.instance.pin(d.id, d.publicKey);
    await refresh();
  }

  Future<void> remove(Device d) async {
    // An approved phone removes devices with its own device key; this works
    // without re-entering the password.
    await api.delete('/devices/${d.id}', as: me?.trusted == true ? As.device : As.user);
    await refresh();
  }

  Future<void> rename(Device d, String name) async {
    await api.patch('/devices/${d.id}', {'name': name});
    await refresh();
  }

  Future<void> setAccess(Device d, {bool? allowControl, bool? requireApproval}) async {
    await api.patch('/devices/${d.id}', {
      if (allowControl != null) 'allowControl': allowControl,
      if (requireApproval != null) 'requireApproval': requireApproval,
    });
    await refresh();
  }

  // ---------- hosting ----------
  Future<void> refreshInputStatus() async {
    inputEnabled = await HostChannel.inputEnabled();
    notifyListeners();
  }

  /// Start sharing this phone's screen with your other devices. Android asks
  /// once for screen capture consent, then keeps it alive in a foreground
  /// service (a notification stays visible). iOS uses a screen broadcast.
  Future<void> startSharing() async {
    if (sharing) return;
    if (Platform.isAndroid) {
      // Android 13+: the sharing notification needs this to show.
      await Permission.notification.request();
      final ok = await Helper.requestCapturePermission();
      if (!ok) throw SessionError('Screen sharing permission was not given', 'denied');
      await HostChannel.startService();
      _screen = await navigator.mediaDevices.getDisplayMedia({'video': {'frameRate': 30}, 'audio': false});
    } else {
      _screen = await navigator.mediaDevices.getDisplayMedia({'video': {'deviceId': 'broadcast', 'frameRate': 30}, 'audio': false});
    }
    _screen!.getVideoTracks().first.onEnded = () => stopSharing();
    sharing = true;
    await refreshInputStatus();
    notifyListeners();
  }

  Future<void> stopSharing() async {
    for (final s in hostSessions.values.toList()) {
      s.end('host-stopped');
    }
    hostSessions.clear();
    for (final t in _screen?.getTracks() ?? <MediaStreamTrack>[]) {
      await t.stop();
    }
    _screen = null;
    sharing = false;
    await HostChannel.stopService();
    notifyListeners();
  }

  Future<void> _onIncoming(Map<String, dynamic> m) async {
    final sid = m['sessionId'] as String;
    final from = (m['from'] as Map).cast<String, dynamic>();
    final mode = (m['mode'] as String?) ?? 'control';
    void reject(String reason) => signal?.send({'type': 'session.reject', 'sessionId': sid, 'reason': reason});
    if (!sharing || _screen == null) return reject('not-sharing');
    await refresh();
    final mine = me;
    if (mine == null || !mine.allowControl) return reject('disabled');

    String peerKey;
    try {
      peerKey = await Trust.instance.keyFor(from['id'] as String, roster);
    } catch (_) {
      return reject('security');
    }
    if (mine.requireApproval) {
      await HostChannel.bringToFront();
      final ok = await (askToAccept?.call(from, mode) ?? Future.value(false));
      if (!ok) return reject('declined');
    }
    signal!.send({'type': 'session.accept', 'sessionId': sid});
    final host = HostSession(
      signal: signal!,
      identity: identity,
      iceServers: await freshIce(),
      sessionId: sid,
      peerKey: peerKey,
      stream: _screen!,
      mode: mode,
      handlers: PhoneHostHandlers(deviceName: mine.name, control: mode == 'control'),
    );
    hostSessions[sid] = host;
    host.events.listen((e) {
      if (e['type'] == 'end') {
        hostSessions.remove(sid);
        notifyListeners();
      }
      if (e['type'] == 'verified') notifyListeners();
    });
    notifyListeners();
    await host.start();
  }

  // ---------- account ----------
  Future<void> signIn(String email, String password, {String? totp}) async {
    await api.login(email, password, totp: totp);
    await ensureDevice();
    _connect();
    notifyListeners();
  }

  Future<void> signUp(String email, String password, String? name) async {
    await api.signup(email, password, name);
    await ensureDevice();
    _connect();
    notifyListeners();
  }

  /// Erases the account on the server, then clears everything on this phone.
  Future<void> deleteAccount({required String password, String? code}) async {
    await api.delete('/me', body: {'password': password, if (code != null && code.isNotEmpty) 'totp': code});
    await signOut();
  }

  Future<void> signOut({bool local = false}) async {
    await stopSharing();
    for (final s in _subs) {
      await s.cancel();
    }
    _subs.clear();
    signal?.close();
    signal = null;
    await api.logout(); // best effort; clears local tokens either way
    await Trust.instance.clear();
    await Identity.reset();
    identity = await Identity.load();
    roster = Roster.empty();
    me = null;
    notifyListeners();
  }
}
