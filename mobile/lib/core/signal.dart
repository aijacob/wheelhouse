import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:web_socket_channel/web_socket_channel.dart';

import 'config.dart';

/// Signaling socket with reconnect. Mirrors web/js/signal.js.
class Signal {
  Signal(this.token);
  final String token;

  WebSocketChannel? _ch;
  final _messages = StreamController<Map<String, dynamic>>.broadcast();
  final _state = StreamController<String>.broadcast();
  String state = 'idle';
  Map<String, dynamic>? hello;
  int _retry = 0;
  bool _closed = false;
  Timer? _timer;
  Timer? _pinger;

  Stream<Map<String, dynamic>> get messages => _messages.stream;
  Stream<String> get states => _state.stream;

  Stream<Map<String, dynamic>> on(String type) => messages.where((m) => m['type'] == type);

  void connect() {
    _closed = false;
    _setState('connecting');
    final url = '${AppConfig.serverUrl.replaceFirst(RegExp('^http'), 'ws')}/ws';
    final ch = WebSocketChannel.connect(Uri.parse(url));
    _ch = ch;
    ch.ready.then((_) {
      ch.sink.add(jsonEncode({'type': 'auth', 'token': token}));
    }).catchError((_) {});
    ch.stream.listen((raw) {
      Map<String, dynamic> m;
      try {
        m = (jsonDecode(raw as String) as Map).cast<String, dynamic>();
      } catch (_) {
        return;
      }
      if (m['type'] == 'hello') {
        hello = m;
        _retry = 0;
        _setState('online');
      }
      _messages.add(m);
    }, onDone: () => _onClose(ch, ch.closeCode), onError: (_) => _onClose(ch, null));
    _pinger?.cancel();
    _pinger = Timer.periodic(const Duration(seconds: 20), (_) => send({'type': 'ping', 't': DateTime.now().millisecondsSinceEpoch}));
  }

  void _onClose(WebSocketChannel ch, int? code) {
    if (_ch != ch) return;
    _ch = null;
    if (code == 4003) return _setState('revoked');
    if (code == 4001) return _setState('unauthorized');
    if (code == 4002) return _setState('replaced');
    if (_closed) return _setState('idle');
    _setState('offline');
    final delay = min(30000, 500 * pow(2, _retry++).toInt()) * (0.75 + Random().nextDouble() / 2);
    _timer = Timer(Duration(milliseconds: delay.round()), connect);
  }

  /// Reconnect right away (app came back to the foreground).
  void nudge() {
    if (state != 'online' && !_closed) {
      _timer?.cancel();
      _retry = 0;
      connect();
    }
  }

  void _setState(String s) {
    state = s;
    _state.add(s);
  }

  bool send(Map<String, dynamic> msg) {
    final ch = _ch;
    if (ch == null || state != 'online' && msg['type'] != 'auth') return false;
    ch.sink.add(jsonEncode(msg));
    return true;
  }

  Future<Map<String, dynamic>> waitFor(bool Function(Map<String, dynamic>) pred, {Duration timeout = const Duration(seconds: 30)}) {
    return messages.firstWhere(pred).timeout(timeout);
  }

  void close() {
    _closed = true;
    _timer?.cancel();
    _pinger?.cancel();
    _ch?.sink.close(1000);
    _ch = null;
    _setState('idle');
  }
}
