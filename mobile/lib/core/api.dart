import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'config.dart';
import 'models.dart';
import 'store.dart';

class ApiError implements Exception {
  ApiError(this.status, this.code, this.message);
  final int status;
  final String code;
  final String message;
  @override
  String toString() => message;
}

enum As { user, device, none }

/// REST client with token storage and silent refresh. Mirrors web/js/api.js.
class Api {
  Api._();
  static final Api instance = Api._();

  final _store = SecureStore.instance;
  Map<String, dynamic>? auth; // accessToken, refreshToken, accessExp, user
  Map<String, dynamic>? device; // device, deviceToken
  Future<void>? _refreshing;

  String get base => AppConfig.serverUrl;
  User? get user => auth?['user'] == null ? null : User.fromJson((auth!['user'] as Map).cast<String, dynamic>());
  bool get signedIn => auth?['refreshToken'] != null;
  String? get deviceToken => device?['deviceToken'] as String?;
  Device? get myDevice => device?['device'] == null ? null : Device.fromJson((device!['device'] as Map).cast<String, dynamic>());

  Future<void> load() async {
    auth = await _store.readJson('wh.auth');
    device = await _store.readJson('wh.device');
  }

  Future<void> _saveAuth(Map<String, dynamic>? r) async {
    auth = r == null
        ? null
        : {
            'accessToken': r['accessToken'],
            'refreshToken': r['refreshToken'],
            'accessExp': DateTime.now().millisecondsSinceEpoch + ((r['accessExpiresIn'] as int?) ?? 900) * 1000 - 30000,
            'user': r['user'],
          };
    await _store.writeJson('wh.auth', auth);
  }

  Future<void> saveDevice(Map<String, dynamic>? d) async {
    device = d;
    await _store.writeJson('wh.device', d);
  }

  Future<void> setUser(Map<String, dynamic> u) async {
    if (auth == null) return;
    auth!['user'] = u;
    await _store.writeJson('wh.auth', auth);
  }

  Future<Map<String, dynamic>> _raw(String method, String path, Object? body, Map<String, String> headers) async {
    final req = http.Request(method, Uri.parse('$base/api$path'));
    req.headers.addAll({'content-type': 'application/json', ...headers});
    if (body != null) req.body = jsonEncode(body);
    http.Response res;
    try {
      res = await http.Response.fromStream(await req.send().timeout(const Duration(seconds: 20)));
    } catch (_) {
      throw ApiError(0, 'offline', 'Can’t reach the Wheelhouse server. Check your connection.');
    }
    Map<String, dynamic> json = {};
    try {
      json = (jsonDecode(res.body) as Map).cast<String, dynamic>();
    } catch (_) {}
    if (res.statusCode >= 400) {
      throw ApiError(res.statusCode, (json['error'] as String?) ?? 'error', (json['message'] as String?) ?? 'Request failed (${res.statusCode})');
    }
    return json;
  }

  Future<void> _refresh() {
    return _refreshing ??= () async {
      try {
        final rt = auth?['refreshToken'];
        if (rt == null) throw ApiError(401, 'unauthorized', 'Sign in again');
        final r = await _raw('POST', '/auth/refresh', {'refreshToken': rt}, {});
        await _saveAuth(r);
      } on ApiError catch (e) {
        if (e.status == 401) await _saveAuth(null);
        rethrow;
      } finally {
        _refreshing = null;
      }
    }();
  }

  Future<Map<String, dynamic>> call(String method, String path, {Object? body, As as = As.user}) async {
    if (as == As.none) return _raw(method, path, body, {});
    if (as == As.device) {
      final t = deviceToken;
      if (t == null) throw ApiError(401, 'no_device', 'This device is not registered');
      return _raw(method, path, body, {'authorization': 'Device $t'});
    }
    if (auth == null) throw ApiError(401, 'unauthorized', 'Sign in again');
    if (DateTime.now().millisecondsSinceEpoch > (auth!['accessExp'] as int)) await _refresh();
    try {
      return await _raw(method, path, body, {'authorization': 'Bearer ${auth!['accessToken']}'});
    } on ApiError catch (e) {
      if (e.status != 401 || e.code == 'bad_credentials' || e.code == 'bad_totp') rethrow;
      await _refresh();
      return _raw(method, path, body, {'authorization': 'Bearer ${auth!['accessToken']}'});
    }
  }

  Future<Map<String, dynamic>> get(String p, {As as = As.user}) => call('GET', p, as: as);
  Future<Map<String, dynamic>> post(String p, Object? b, {As as = As.user}) => call('POST', p, body: b, as: as);
  Future<Map<String, dynamic>> patch(String p, Object? b, {As as = As.user}) => call('PATCH', p, body: b, as: as);
  Future<Map<String, dynamic>> delete(String p, {As as = As.user, Object? body}) => call('DELETE', p, body: body, as: as);

  Future<void> signup(String email, String password, String? name) async =>
      _saveAuth(await _raw('POST', '/auth/signup', {'email': email, 'password': password, if (name != null && name.isNotEmpty) 'name': name}, {}));

  Future<void> login(String email, String password, {String? totp}) async =>
      _saveAuth(await _raw('POST', '/auth/login', {'email': email, 'password': password, if (totp != null) 'totp': totp}, {}));

  Future<void> logout() async {
    try {
      final id = myDevice?.id;
      if (id != null) await delete('/devices/$id', as: As.device);
    } catch (_) {}
    try {
      final rt = auth?['refreshToken'];
      if (rt != null) await _raw('POST', '/auth/logout', {'refreshToken': rt}, {});
    } catch (_) {}
    await _saveAuth(null);
    await saveDevice(null);
  }
}
