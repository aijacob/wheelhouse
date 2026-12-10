import 'dart:io';
import 'dart:math';

import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:permission_handler/permission_handler.dart';

import 'session.dart';

/// Native side of hosting on a phone. Android: accessibility-service input,
/// a foreground service that keeps screen sharing alive, app launching.
/// iOS: view only (Apple allows no remote input), files in the app folder.
class HostChannel {
  static const _ch = MethodChannel('wheelhouse/host');

  static Future<T?> _call<T>(String m, [Map<String, dynamic>? args]) async {
    if (!Platform.isAndroid) return null;
    return _ch.invokeMethod<T>(m, args);
  }

  static Future<bool> inputEnabled() async => (await _call<bool>('inputEnabled')) ?? false;
  static Future<void> openInputSettings() => _call('openInputSettings');
  static Future<void> startService() => _call('startService');
  static Future<void> stopService() => _call('stopService');
  static Future<void> bringToFront() => _call('bringToFront');
  static Future<Map<String, int>> screenSize() async {
    final r = await _call<Map>('screenSize');
    return {'w': (r?['w'] as int?) ?? 1080, 'h': (r?['h'] as int?) ?? 2400};
  }

  static Future<void> gesture(Map<String, dynamic> ev) => _call('gesture', ev);
  static Future<List<Map<String, String>>> listApps() async {
    final r = await _call<List>('listApps') ?? [];
    return r.map((e) => (e as Map).map((k, v) => MapEntry(k.toString(), v.toString()))).toList();
  }

  static Future<void> launchApp(String id) => _call('launchApp', {'id': id});
  static Future<void> openFile(String path) => _call('openFile', {'path': path});
}

String cleanName(String name) {
  var n = name.split(RegExp(r'[\\/]')).last.replaceAll(RegExp(r'[<>:"|?*\x00-\x1f]'), '_').trim();
  n = n.replaceFirst(RegExp(r'^\.+'), '');
  if (n.isEmpty) n = 'file-${DateTime.now().millisecondsSinceEpoch}';
  return n.length > 200 ? n.substring(0, 200) : n;
}

class PhoneHostHandlers implements HostHandlers {
  PhoneHostHandlers({required this.deviceName, required this.control});
  final String deviceName;
  final bool control;

  Future<String> _defaultDir() async {
    if (Platform.isAndroid && await Permission.manageExternalStorage.isGranted) return '/storage/emulated/0/Download';
    return (await getApplicationDocumentsDirectory()).path;
  }

  @override
  Future<Map<String, dynamic>> hello() async {
    final size = await HostChannel.screenSize();
    final input = Platform.isAndroid && control && await HostChannel.inputEnabled() ? 'touch' : 'none';
    return {
      'platform': Platform.isAndroid ? 'android' : 'ios',
      'name': deviceName,
      'caps': {'host': true, 'control': true, 'input': input, 'clipboard': true, 'files': true, 'apps': Platform.isAndroid},
      'screen': {'id': '0', 'w': size['w'], 'h': size['h']},
    };
  }

  @override
  void input(Map<String, dynamic> ev) {
    if (!Platform.isAndroid || !control) return;
    const allowed = {'tap', 'long', 'swipe', 'nav', 'text', 'key'};
    if (allowed.contains(ev['t'])) HostChannel.gesture(ev);
  }

  @override
  Future<dynamic> rpc(String method, Map<String, dynamic> p) async {
    switch (method) {
      case 'clip.get':
        final d = await Clipboard.getData('text/plain');
        return {'text': d?.text ?? ''};
      case 'clip.set':
        await Clipboard.setData(ClipboardData(text: (p['text'] as String?) ?? ''));
        return {};
      case 'fs.roots':
        final roots = <Map<String, String>>[];
        if (Platform.isAndroid && await Permission.manageExternalStorage.isGranted) {
          roots.add({'name': 'Phone storage', 'path': '/storage/emulated/0'});
          for (final n in ['Download', 'DCIM', 'Pictures', 'Documents', 'Movies', 'Music']) {
            if (await Directory('/storage/emulated/0/$n').exists()) roots.add({'name': n == 'Download' ? 'Downloads' : n, 'path': '/storage/emulated/0/$n'});
          }
        } else {
          roots.add({'name': 'Wheelhouse files', 'path': (await getApplicationDocumentsDirectory()).path});
        }
        return roots;
      case 'fs.list':
        final dir = Directory(p['path'] as String);
        if (!await dir.exists()) throw SessionError('That folder doesn’t exist', 'missing');
        final entries = <Map<String, dynamic>>[];
        await for (final e in dir.list(followLinks: false)) {
          final name = e.path.split('/').last;
          if (name.startsWith('.')) continue;
          final st = await e.stat();
          final isDir = st.type == FileSystemEntityType.directory;
          entries.add({'name': name, 'path': e.path, 'dir': isDir, 'size': isDir ? null : st.size, 'mtime': st.modified.millisecondsSinceEpoch});
          if (entries.length > 3000) break;
        }
        entries.sort((a, b) {
          final d = (b['dir'] == true ? 1 : 0) - (a['dir'] == true ? 1 : 0);
          return d != 0 ? d : (a['name'] as String).toLowerCase().compareTo((b['name'] as String).toLowerCase());
        });
        final parent = dir.parent.path;
        return {'path': dir.path, 'parent': parent == dir.path || dir.path == '/storage/emulated/0' ? null : parent, 'entries': entries};
      case 'fs.open':
        await HostChannel.openFile(p['path'] as String);
        return {};
      case 'apps.list':
        return HostChannel.listApps();
      case 'apps.open':
        await HostChannel.launchApp(p['id'] as String);
        return {};
      case 'screen.list':
        final s = await HostChannel.screenSize();
        return [
          {'id': '0', 'name': 'Phone screen', 'w': s['w'], 'h': s['h'], 'primary': true}
        ];
      default:
        throw SessionError('$method isn’t supported on this phone', 'unsupported');
    }
  }

  @override
  Future<({String name, int size, Future<Uint8List> Function(int, int) read, Future<void> Function() close})> openRead(String path) async {
    final f = File(path);
    if (!await f.exists()) throw SessionError('File not found', 'missing');
    final raf = await f.open();
    final size = await raf.length();
    return (
      name: path.split('/').last,
      size: size,
      read: (int off, int len) async {
        await raf.setPosition(off);
        return raf.read(min(len, 64 * 1024));
      },
      close: () async => raf.close(),
    );
  }

  @override
  Future<({Future<void> Function(Uint8List) write, Future<String> Function() close, Future<void> Function() abort})> openWrite(String? dir, String name, int size) async {
    final d = Directory(dir ?? await _defaultDir());
    if (!await d.exists()) throw SessionError('That folder doesn’t exist', 'missing');
    final clean = cleanName(name);
    final dot = clean.lastIndexOf('.');
    final stem = dot > 0 ? clean.substring(0, dot) : clean;
    final ext = dot > 0 ? clean.substring(dot) : '';
    var target = File('${d.path}/$clean');
    for (var i = 1; await target.exists(); i++) {
      target = File('${d.path}/$stem ($i)$ext');
    }
    final tmp = File('${target.path}.wheelhouse-part');
    final sink = await tmp.open(mode: FileMode.write);
    var written = 0;
    return (
      write: (Uint8List chunk) async {
        if (written + chunk.length > size) throw SessionError('More data than announced', 'overflow');
        await sink.writeFrom(chunk);
        written += chunk.length;
      },
      close: () async {
        await sink.close();
        if (written != size) {
          await tmp.delete();
          throw SessionError('Transfer incomplete', 'short');
        }
        await tmp.rename(target.path);
        return target.path;
      },
      abort: () async {
        try {
          await sink.close();
          await tmp.delete();
        } catch (_) {}
      },
    );
  }
}
