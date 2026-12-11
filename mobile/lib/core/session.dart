import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'identity.dart';
import 'models.dart';
import 'signal.dart';

/// WebRTC sessions, both ends. Mirrors web/js/session.js: same signaling
/// flow, same signed handshake, same data-channel protocol.

const _chunk = 16 * 1024;
const _highWater = 1024 * 1024;

class SessionError implements Exception {
  SessionError(this.message, this.code);
  final String message;
  final String code;
  @override
  String toString() => message;
}

String rejectText(String? reason) => const {
      'declined': 'The request was declined on that device.',
      'timeout': 'Nobody answered on that device.',
      'offline': 'That device is offline.',
      'disabled': 'Remote access is turned off on that device.',
      'untrusted_source': 'Approve this phone from one of your other devices first.',
      'untrusted_target': 'That device is waiting for approval.',
      'peer-disconnected': 'The other device disconnected.',
      'connection-failed': 'The connection dropped.',
      'connect-timeout': 'Couldn’t establish a link in time.',
      'security-check-failed': 'The security check failed, so the session was stopped.',
      'host-stopped': 'The session was ended on the other device.',
      'not-sharing': 'Sharing is turned off on that phone.',
      'security': 'That device couldn’t verify this one, so it refused the connection.',
      'screen-capture-failed': 'That computer couldn’t capture its screen.',
      'ended': 'Session ended.',
      'plan-time-limit': 'Your plan’s session time limit was reached. Reconnect to start a new session.',
    }[reason] ??
    'Session ended (${reason ?? 'unknown'}).';

Uint8List _frame(int xid, Uint8List chunk) {
  final out = Uint8List(4 + chunk.length);
  ByteData.view(out.buffer).setUint32(0, xid);
  out.setRange(4, out.length, chunk);
  return out;
}

Future<void> _sendStream(RTCDataChannel dc, int xid, int size, Future<Uint8List> Function(int off, int len) read,
    {void Function(int, int)? onProgress}) async {
  var off = 0;
  while (off < size) {
    if (dc.state != RTCDataChannelState.RTCDataChannelOpen) throw SessionError('Connection closed during transfer', 'closed');
    while ((dc.bufferedAmount ?? 0) > _highWater) {
      await Future<void>.delayed(const Duration(milliseconds: 8));
    }
    final chunk = await read(off, min(_chunk, size - off));
    if (chunk.isEmpty) throw SessionError('File ended early', 'short_read');
    await dc.send(RTCDataChannelMessage.fromBinary(_frame(xid, chunk)));
    off += chunk.length;
    onProgress?.call(off, size);
  }
}

abstract class _Base {
  _Base(this.signal, this.identity, this.iceServers);
  final Signal signal;
  final Identity identity;
  final List<dynamic> iceServers;
  late String sessionId;
  String? peerKey;
  RTCPeerConnection? pc;
  final channels = <String, RTCDataChannel>{};
  final _pending = <RTCIceCandidate>[];
  bool _remoteSet = false;
  bool closed = false;
  String? linkCodeValue;
  final _subs = <StreamSubscription>[];
  final _events = StreamController<Map<String, dynamic>>.broadcast();
  Stream<Map<String, dynamic>> get events => _events.stream;
  void emit(String type, [Object? detail]) => _events.add({'type': type, 'detail': detail});

  Future<RTCPeerConnection> makePc() async {
    final p = await createPeerConnection({'iceServers': iceServers, 'bundlePolicy': 'max-bundle', 'sdpSemantics': 'unified-plan'});
    p.onIceCandidate = (c) {
      if (c.candidate == null) return;
      signal.send({'type': 'signal', 'sessionId': sessionId, 'data': {'candidate': c.toMap()}});
    };
    p.onConnectionState = (s) {
      emit('connection', s.name);
      if (s == RTCPeerConnectionState.RTCPeerConnectionStateFailed) end('connection-failed');
    };
    pc = p;
    return p;
  }

  Future<void> addCandidate(Map c) async {
    final cand = RTCIceCandidate(c['candidate'] as String?, c['sdpMid'] as String?, c['sdpMLineIndex'] as int?);
    if (!_remoteSet) {
      _pending.add(cand);
      return;
    }
    try {
      await pc!.addCandidate(cand);
    } catch (_) {}
  }

  Future<void> flush() async {
    _remoteSet = true;
    for (final c in List.of(_pending)) {
      try {
        await pc!.addCandidate(c);
      } catch (_) {}
    }
    _pending.clear();
  }

  void sendCtl(Map<String, dynamic> obj) {
    final dc = channels['ctl'];
    if (dc?.state == RTCDataChannelState.RTCDataChannelOpen) dc!.send(RTCDataChannelMessage(jsonEncode(obj)));
  }

  void listen() {
    _subs.add(signal.messages.listen((m) {
      if (m['sessionId'] != sessionId) return;
      if (m['type'] == 'signal') onSignal((m['data'] as Map).cast<String, dynamic>());
      if (m['type'] == 'session.end') end((m['reason'] as String?) ?? 'ended', remote: true);
    }));
  }

  Future<void> verifyPeer(String role, String sdp, String? sig) async {
    final ok = peerKey != null && await Identity.verify(peerKey!, handshakeMessage(sessionId, role, sdp), sig);
    if (!ok) {
      end('security-check-failed');
      throw SessionError('The other device couldn’t prove its identity. The connection was stopped.', 'security');
    }
  }

  void onSignal(Map<String, dynamic> data);

  Future<Map<String, dynamic>> stats() async {
    final out = <String, dynamic>{};
    if (pc == null) return out;
    for (final r in await pc!.getStats()) {
      final v = r.values;
      if (r.type == 'candidate-pair' && (v['state'] == 'succeeded' || v['nominated'] == true) && v['currentRoundTripTime'] != null) {
        out['rtt'] = ((v['currentRoundTripTime'] as num) * 1000).round();
      }
      if (r.type == 'inbound-rtp' && v['kind'] == 'video') out['fps'] = v['framesPerSecond'];
    }
    return out;
  }

  void end(String reason, {bool remote = false}) {
    if (closed) return;
    closed = true;
    if (!remote) signal.send({'type': 'session.end', 'sessionId': sessionId, 'reason': reason});
    for (final s in _subs) {
      s.cancel();
    }
    pc?.close();
    emit('end', reason);
  }
}

// ---------------------------------------------------------------- controller

class ControllerSession extends _Base {
  ControllerSession({required Signal signal, required Identity identity, required List<dynamic> iceServers, required this.target, required String peerKey, this.mode = 'control'})
      : super(signal, identity, iceServers) {
    this.peerKey = peerKey;
  }

  final Device target;
  final String mode;
  Map<String, dynamic>? hostInfo;
  MediaStream? stream;
  int _nextRpc = 1;
  final _rpc = <int, Completer<dynamic>>{};
  final _downloads = <int, _Download>{};
  bool _ready = false;
  final _readyC = Completer<void>();

  Future<void> start() async {
    final ref = Random().nextInt(1 << 31).toRadixString(36);
    if (!signal.send({'type': 'session.request', 'to': target.id, 'mode': mode, 'ref': ref})) {
      throw SessionError('Not connected to the Wheelhouse server', 'offline');
    }
    emit('status', 'requesting');
    Map<String, dynamic> first;
    try {
      first = await signal.waitFor((m) => m['ref'] == ref && (m['type'] == 'session.pending' || m['type'] == 'session.rejected'),
          timeout: const Duration(seconds: 15));
    } on TimeoutException {
      throw SessionError('The server didn’t answer. Check your connection.', 'timeout');
    }
    if (first['type'] == 'session.rejected') {
      throw SessionError((first['message'] as String?) ?? rejectText(first['reason'] as String?), (first['reason'] as String?) ?? 'rejected');
    }
    sessionId = first['sessionId'] as String;
    emit('status', target.requireApproval ? 'awaiting-approval' : 'waiting');
    listen();
    Map<String, dynamic> decided;
    try {
      decided = await signal.waitFor(
          (m) => m['sessionId'] == sessionId && ['session.accepted', 'session.rejected', 'session.end'].contains(m['type']),
          timeout: const Duration(seconds: 60));
    } on TimeoutException {
      decided = {'type': 'session.rejected', 'reason': 'timeout'};
    }
    if (decided['type'] != 'session.accepted') {
      end((decided['reason'] as String?) ?? 'rejected', remote: true);
      throw SessionError(rejectText(decided['reason'] as String?), (decided['reason'] as String?) ?? 'rejected');
    }
    emit('status', 'connecting');
    final p = await makePc();
    p.onTrack = (e) {
      if (e.streams.isNotEmpty) {
        stream = e.streams.first;
        emit('stream', stream);
      }
    };
    p.onDataChannel = _bind;
    Timer(const Duration(seconds: 45), () {
      if (!_ready && !closed) end('connect-timeout');
    });
    final endSub = events.where((e) => e['type'] == 'end').listen((e) {
      if (!_readyC.isCompleted) _readyC.completeError(SessionError(rejectText(e['detail'] as String?), e['detail'] as String? ?? 'ended'));
    });
    await _readyC.future;
    await endSub.cancel();
  }

  @override
  Future<void> onSignal(Map<String, dynamic> data) async {
    try {
      final sdp = (data['sdp'] as Map?)?.cast<String, dynamic>();
      if (sdp != null && sdp['type'] == 'offer') {
        await verifyPeer('offer', sdp['sdp'] as String, data['sig'] as String?);
        await pc!.setRemoteDescription(RTCSessionDescription(sdp['sdp'] as String, 'offer'));
        await flush();
        final answer = await pc!.createAnswer({});
        await pc!.setLocalDescription(answer);
        final local = (await pc!.getLocalDescription())!.sdp!;
        final sig = await identity.sign(handshakeMessage(sessionId, 'answer', local));
        signal.send({'type': 'signal', 'sessionId': sessionId, 'data': {'sdp': {'type': 'answer', 'sdp': local}, 'sig': sig}});
        linkCodeValue = await linkCode(sdp['sdp'] as String, local);
        emit('verified', linkCodeValue);
      } else if (data['candidate'] != null) {
        await addCandidate(data['candidate'] as Map);
      }
    } catch (e) {
      emit('error', e);
    }
  }

  void _bind(RTCDataChannel dc) {
    final label = dc.label ?? '';
    channels[label] = dc;
    dc.onDataChannelState = (s) {
      if (s == RTCDataChannelState.RTCDataChannelOpen) _maybeReady();
      if (s == RTCDataChannelState.RTCDataChannelClosed && label == 'ctl' && !closed) end('channel-closed', remote: true);
    };
    dc.onMessage = (msg) {
      if (label == 'file' && msg.isBinary) return _onFile(msg.binary);
      if (label != 'ctl') return;
      Map<String, dynamic> m;
      try {
        m = (jsonDecode(msg.text) as Map).cast<String, dynamic>();
      } catch (_) {
        return;
      }
      if (m['t'] == 'hello') {
        hostInfo = m;
        _maybeReady();
      } else if (m['t'] == 'res') {
        final c = _rpc.remove(m['id']);
        if (c == null) return;
        m['ok'] == true ? c.complete(m['r']) : c.completeError(SessionError((m['e'] as String?) ?? 'Request failed', 'remote'));
      } else if (m['t'] == 'evt') {
        emit(m['e'] as String, m['r']);
      }
    };
    if (dc.state == RTCDataChannelState.RTCDataChannelOpen) _maybeReady();
  }

  void _maybeReady() {
    final ok = ['ctl', 'input', 'file'].every((l) => channels[l]?.state == RTCDataChannelState.RTCDataChannelOpen);
    if (ok && hostInfo != null && !_ready) {
      _ready = true;
      if (!_readyC.isCompleted) _readyC.complete();
      emit('ready', hostInfo);
    }
  }

  Future<dynamic> call(String method, [Map<String, dynamic>? params, Duration timeout = const Duration(seconds: 30)]) {
    final id = _nextRpc++;
    final c = Completer<dynamic>();
    _rpc[id] = c;
    sendCtl({'t': 'req', 'id': id, 'm': method, 'p': params ?? {}});
    return c.future.timeout(timeout, onTimeout: () {
      _rpc.remove(id);
      throw SessionError('$method timed out', 'timeout');
    });
  }

  void input(Map<String, dynamic> ev) {
    final dc = channels['input'];
    if (dc?.state == RTCDataChannelState.RTCDataChannelOpen) dc!.send(RTCDataChannelMessage(jsonEncode(ev)));
  }

  Future<({String name, Uint8List bytes})> download(String path, {void Function(int, int)? onProgress}) async {
    final meta = (await call('fs.download', {'path': path}) as Map).cast<String, dynamic>();
    final d = _Download(meta['name'] as String, meta['size'] as int, onProgress);
    _downloads[meta['xid'] as int] = d;
    if (d.size == 0) _finish(meta['xid'] as int);
    return d.done.future;
  }

  void _onFile(Uint8List buf) {
    final xid = ByteData.view(buf.buffer, buf.offsetInBytes).getUint32(0);
    final d = _downloads[xid];
    if (d == null) return;
    d.builder.add(Uint8List.sublistView(buf, 4));
    d.onProgress?.call(d.builder.length, d.size);
    if (d.builder.length >= d.size) _finish(xid);
  }

  void _finish(int xid) {
    final d = _downloads.remove(xid);
    d?.done.complete((name: d.name, bytes: d.builder.takeBytes()));
  }

  Future<String> upload(String? dir, String name, Uint8List bytes, {void Function(int, int)? onProgress}) async {
    final r = (await call('fs.upload', {'dir': dir, 'name': name, 'size': bytes.length}) as Map).cast<String, dynamic>();
    final xid = r['xid'] as int;
    final saved = events.firstWhere((e) => (e['type'] == 'fx.saved' || e['type'] == 'fx.error') && (e['detail'] as Map?)?['xid'] == xid);
    await _sendStream(channels['file']!, xid, bytes.length, (off, len) async => Uint8List.sublistView(bytes, off, off + len), onProgress: onProgress);
    final e = await saved.timeout(const Duration(minutes: 5));
    if (e['type'] == 'fx.error') throw SessionError(((e['detail'] as Map)['e'] as String?) ?? 'Upload failed', 'remote');
    return (e['detail'] as Map)['path'] as String;
  }
}

class _Download {
  _Download(this.name, this.size, this.onProgress);
  final String name;
  final int size;
  final void Function(int, int)? onProgress;
  final builder = BytesBuilder(copy: false);
  final done = Completer<({String name, Uint8List bytes})>();
}

// ---------------------------------------------------------------- host

/// What a host platform provides (Android: full control; iOS: view only).
abstract class HostHandlers {
  Future<Map<String, dynamic>> hello();
  void input(Map<String, dynamic> ev);
  Future<dynamic> rpc(String method, Map<String, dynamic> params);
  Future<({String name, int size, Future<Uint8List> Function(int, int) read, Future<void> Function() close})> openRead(String path);
  Future<({Future<void> Function(Uint8List) write, Future<String> Function() close, Future<void> Function() abort})> openWrite(String? dir, String name, int size);
}

class HostSession extends _Base {
  HostSession({
    required Signal signal,
    required Identity identity,
    required List<dynamic> iceServers,
    required String sessionId,
    required String peerKey,
    required this.stream,
    required this.handlers,
    this.mode = 'control',
  }) : super(signal, identity, iceServers) {
    this.sessionId = sessionId;
    this.peerKey = peerKey;
  }

  final MediaStream stream;
  final HostHandlers handlers;
  final String mode;
  RTCRtpSender? _sender;
  String? _offerSdp;
  int _nextXid = 1;
  final _uploads = <int, _Upload>{};

  Future<void> start() async {
    listen();
    final p = await makePc();
    for (final t in stream.getVideoTracks()) {
      _sender = await p.addTrack(t, stream);
    }
    for (final l in ['ctl', 'input', 'file']) {
      final dc = await p.createDataChannel(l, RTCDataChannelInit()..ordered = true);
      channels[l] = dc;
    }
    channels['ctl']!.onDataChannelState = (s) async {
      if (s == RTCDataChannelState.RTCDataChannelOpen) sendCtl({'t': 'hello', ...await handlers.hello()});
      if (s == RTCDataChannelState.RTCDataChannelClosed && !closed) end('channel-closed', remote: true);
    };
    channels['ctl']!.onMessage = (m) => _onCtl(m.text);
    channels['input']!.onMessage = (m) {
      if (mode != 'control') return;
      try {
        handlers.input((jsonDecode(m.text) as Map).cast<String, dynamic>());
      } catch (_) {}
    };
    channels['file']!.onMessage = (m) {
      if (m.isBinary) _onFile(m.binary);
    };
    final offer = await p.createOffer({});
    await p.setLocalDescription(offer);
    _offerSdp = (await p.getLocalDescription())!.sdp!;
    final sig = await identity.sign(handshakeMessage(sessionId, 'offer', _offerSdp!));
    signal.send({'type': 'signal', 'sessionId': sessionId, 'data': {'sdp': {'type': 'offer', 'sdp': _offerSdp}, 'sig': sig}});
    await setQuality(4000000, 30);
  }

  Future<void> setQuality(int? maxBitrate, int? maxFps) async {
    final s = _sender;
    if (s == null) return;
    final params = s.parameters;
    final enc = (params.encodings == null || params.encodings!.isEmpty) ? [RTCRtpEncoding()] : params.encodings!;
    if (maxBitrate != null) enc[0].maxBitrate = maxBitrate;
    if (maxFps != null) enc[0].maxFramerate = maxFps;
    params.encodings = enc;
    try {
      await s.setParameters(params);
    } catch (_) {}
  }

  @override
  Future<void> onSignal(Map<String, dynamic> data) async {
    try {
      final sdp = (data['sdp'] as Map?)?.cast<String, dynamic>();
      if (sdp != null && sdp['type'] == 'answer') {
        await verifyPeer('answer', sdp['sdp'] as String, data['sig'] as String?);
        await pc!.setRemoteDescription(RTCSessionDescription(sdp['sdp'] as String, 'answer'));
        await flush();
        linkCodeValue = await linkCode(_offerSdp!, sdp['sdp'] as String);
        emit('verified', linkCodeValue);
      } else if (data['candidate'] != null) {
        await addCandidate(data['candidate'] as Map);
      }
    } catch (e) {
      emit('error', e);
    }
  }

  static const _viewSafe = {'quality.set', 'screen.list'};

  Future<void> _onCtl(String text) async {
    Map<String, dynamic> m;
    try {
      m = (jsonDecode(text) as Map).cast<String, dynamic>();
    } catch (_) {
      return;
    }
    if (m['t'] != 'req') return;
    final p = ((m['p'] as Map?) ?? {}).cast<String, dynamic>();
    void reply(bool ok, [Object? r, String? e]) => sendCtl({'t': 'res', 'id': m['id'], 'ok': ok, 'r': r, 'e': e});
    try {
      final method = m['m'] as String;
      if (mode != 'control' && !_viewSafe.contains(method)) throw SessionError('This is a view-only session', 'view');
      switch (method) {
        case 'quality.set':
          await setQuality(p['maxBitrate'] as int?, p['maxFps'] as int?);
          return reply(true, {});
        case 'fs.download':
          final src = await handlers.openRead(p['path'] as String);
          final xid = _nextXid++;
          reply(true, {'xid': xid, 'name': src.name, 'size': src.size});
          try {
            await _sendStream(channels['file']!, xid, src.size, src.read);
          } catch (e) {
            sendCtl({'t': 'evt', 'e': 'fx.error', 'r': {'xid': xid, 'e': e.toString()}});
          } finally {
            await src.close();
          }
          return;
        case 'fs.upload':
          final size = p['size'] as int;
          final dest = await handlers.openWrite(p['dir'] as String?, p['name'] as String, size);
          final xid = _nextXid++;
          _uploads[xid] = _Upload(dest.write, dest.close, dest.abort, size);
          reply(true, {'xid': xid});
          if (size == 0) _finishUpload(xid);
          return;
        default:
          reply(true, await handlers.rpc(method, p));
      }
    } catch (e) {
      reply(false, null, e.toString());
    }
  }

  void _onFile(Uint8List buf) {
    final xid = ByteData.view(buf.buffer, buf.offsetInBytes).getUint32(0);
    final u = _uploads[xid];
    if (u == null) return;
    final chunk = Uint8List.fromList(Uint8List.sublistView(buf, 4));
    u.got += chunk.length;
    u.chain = u.chain.then((_) => u.write(chunk));
    if (u.got >= u.size) _finishUpload(xid);
  }

  void _finishUpload(int xid) {
    final u = _uploads.remove(xid);
    if (u == null) return;
    u.chain.then((_) => u.close()).then((path) {
      sendCtl({'t': 'evt', 'e': 'fx.saved', 'r': {'xid': xid, 'path': path}});
    }).catchError((Object e) {
      u.abort();
      sendCtl({'t': 'evt', 'e': 'fx.error', 'r': {'xid': xid, 'e': e.toString()}});
    });
  }

  @override
  void end(String reason, {bool remote = false}) {
    for (final u in _uploads.values) {
      u.abort();
    }
    _uploads.clear();
    super.end(reason, remote: remote);
  }
}

class _Upload {
  _Upload(this.write, this.close, this.abort, this.size);
  final Future<void> Function(Uint8List) write;
  final Future<String> Function() close;
  final Future<void> Function() abort;
  final int size;
  int got = 0;
  Future<void> chain = Future.value();
}
