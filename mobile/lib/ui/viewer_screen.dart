import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

import '../core/app_state.dart';
import '../core/models.dart';
import '../core/session.dart';
import '../core/trust.dart';
import 'theme.dart';

/// The remote screen with touch control.
///
/// Desktop hosts: trackpad mode (drag moves the pointer, tap clicks,
/// two-finger tap right-clicks, two-finger drag scrolls, tap-then-drag
/// drags) or touch mode (tap exactly where you want to click).
/// Android hosts: taps, long presses and swipes go straight through.
class ViewerScreen extends StatefulWidget {
  const ViewerScreen({super.key, required this.app, required this.target});
  final AppState app;
  final Device target;
  @override
  State<ViewerScreen> createState() => _ViewerScreenState();
}

class _ViewerScreenState extends State<ViewerScreen> {
  final renderer = RTCVideoRenderer();
  ControllerSession? session;
  String title = 'Checking security';
  String? detail;
  bool spinning = true;
  bool ended = false;
  bool ready = false;
  String? linkCode;
  String hostInput = 'none';
  Map<String, dynamic> caps = {};
  bool trackpad = true;
  int zoom = 1;
  Offset cursor = const Offset(0.5, 0.5);
  String stats = '';
  Timer? _statsTimer;
  final keyboard = FocusNode();
  final keyboardText = TextEditingController();
  StreamSubscription? _events;

  Device get target => widget.target;

  @override
  void initState() {
    super.initState();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    renderer.initialize().then((_) => _start());
  }

  @override
  void dispose() {
    _statsTimer?.cancel();
    _events?.cancel();
    session?.end('ended');
    renderer.srcObject = null;
    renderer.dispose();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    keyboard.dispose();
    super.dispose();
  }

  void _msg(String t, [String? d, bool spin = false]) => setState(() {
        title = t;
        detail = d;
        spinning = spin;
      });

  Future<void> _start() async {
    setState(() { ended = false; ready = false; linkCode = null; });
    _msg('Checking security', 'Verifying ${target.name}’s device key.', true);
    String key;
    try {
      key = await Trust.instance.keyFor(target.id, widget.app.roster);
    } on TrustError catch (e) {
      setState(() => ended = true);
      return _msg('Security check failed', e.message);
    }
    final s = ControllerSession(
      signal: widget.app.signal!,
      identity: widget.app.identity,
      iceServers: await widget.app.freshIce(),
      target: target,
      peerKey: key,
      mode: target.viewOnly ? 'view' : 'control',
    );
    session = s;
    _events = s.events.listen((e) {
      if (!mounted) return;
      switch (e['type']) {
        case 'status':
          final st = e['detail'] as String;
          if (st == 'requesting' || st == 'waiting') _msg('Calling ${target.name}', null, true);
          if (st == 'awaiting-approval') _msg('Waiting on ${target.name}', 'Someone there needs to accept the request.', true);
          if (st == 'connecting') _msg('Securing the link', 'Exchanging keys and finding the fastest route.', true);
          break;
        case 'stream':
          renderer.srcObject = e['detail'] as MediaStream;
          setState(() {});
          break;
        case 'verified':
          setState(() => linkCode = e['detail'] as String?);
          break;
        case 'end':
          if (!ready) return;
          setState(() { ended = true; ready = false; });
          _msg('Session ended', rejectText(e['detail'] as String?));
          break;
      }
    });
    try {
      await s.start();
    } on SessionError catch (e) {
      if (!mounted) return;
      setState(() => ended = true);
      return _msg('Couldn’t connect', e.message);
    }
    if (!mounted) return;
    final info = s.hostInfo!;
    caps = (info['caps'] as Map).cast<String, dynamic>();
    setState(() {
      ready = true;
      hostInput = s.mode == 'control' ? (caps['input'] as String? ?? 'none') : 'none';
      trackpad = hostInput == 'desktop';
    });
    _statsTimer = Timer.periodic(const Duration(seconds: 2), (_) async {
      final st = await s.stats();
      if (!mounted) return;
      setState(() => stats = [if (st['rtt'] != null) '${st['rtt']} ms', if (st['fps'] != null) '${(st['fps'] as num).round()} fps'].join('   '));
    });
    if (hostInput == 'desktop' && MediaQuery.orientationOf(context) == Orientation.portrait) {
      showMessage(context, 'Turn your phone sideways for a bigger view. Drag to move the pointer, tap to click.');
    }
  }

  void send(Map<String, dynamic> ev) => session?.input(ev);

  // ---------- geometry ----------
  Rect _content(Size box) {
    final vw = renderer.videoWidth > 0 ? renderer.videoWidth.toDouble() : box.width;
    final vh = renderer.videoHeight > 0 ? renderer.videoHeight.toDouble() : box.height;
    final k = min(box.width / vw, box.height / vh);
    final w = vw * k, h = vh * k;
    return Rect.fromLTWH((box.width - w) / 2, (box.height - h) / 2, w, h);
  }

  // Translation applied when zoomed, keeping the pointer in view.
  Offset _pan(Size box) {
    if (zoom == 1) return Offset.zero;
    final r = _content(box);
    final p = Offset(r.left + cursor.dx * r.width, r.top + cursor.dy * r.height);
    double clamp(double v, double size) => v.clamp(size - zoom * size, 0.0);
    return Offset(clamp(box.width / 2 - zoom * p.dx, box.width), clamp(box.height / 2 - zoom * p.dy, box.height));
  }

  Offset _norm(Offset local, Size box) {
    final pan = _pan(box);
    final unzoomed = (local - pan) / zoom.toDouble();
    final r = _content(box);
    return Offset(((unzoomed.dx - r.left) / r.width).clamp(0.0, 1.0), ((unzoomed.dy - r.top) / r.height).clamp(0.0, 1.0));
  }

  // ---------- gestures ----------
  final _pointers = <int, Offset>{};
  Offset? _downAt;
  DateTime? _downTime;
  int _maxFingers = 0;
  double _moved = 0;
  Offset? _twoFingerLast;
  bool _dragging = false;
  DateTime? _lastTap;

  void _onDown(PointerDownEvent e, Size box) {
    _pointers[e.pointer] = e.localPosition;
    _maxFingers = max(_maxFingers, _pointers.length);
    if (_pointers.length == 1) {
      _downAt = e.localPosition;
      _downTime = DateTime.now();
      _moved = 0;
      _dragging = false;
      // Tap then drag = hold the button down (trackpad).
      if (hostInput == 'desktop' && trackpad && _lastTap != null && DateTime.now().difference(_lastTap!).inMilliseconds < 280) {
        _dragging = true;
        send({'t': 'md', 'b': 0});
      }
    } else if (_pointers.length == 2) {
      _twoFingerLast = _mid();
    }
  }

  Offset _mid() {
    final v = _pointers.values.toList();
    return (v[0] + v[1]) / 2;
  }

  void _onMove(PointerMoveEvent e, Size box) {
    final prev = _pointers[e.pointer];
    _pointers[e.pointer] = e.localPosition;
    if (prev == null) return;
    final d = e.localPosition - prev;
    _moved += d.distance;
    if (hostInput == 'desktop') {
      if (_pointers.length >= 2) {
        final m = _mid();
        final dm = m - (_twoFingerLast ?? m);
        _twoFingerLast = m;
        send({'t': 'wh', 'dx': -dm.dx * 2, 'dy': -dm.dy * 2});
        return;
      }
      if (trackpad) {
        final r = _content(box);
        final gain = 1.4 + min(2.2, d.distance / 12);
        cursor = Offset((cursor.dx + d.dx * gain / (r.width * zoom)).clamp(0.0, 1.0), (cursor.dy + d.dy * gain / (r.height * zoom)).clamp(0.0, 1.0));
        send({'t': 'mm', 'x': cursor.dx, 'y': cursor.dy});
        setState(() {});
      } else {
        final p = _norm(e.localPosition, box);
        if (!_dragging && _moved > 12) {
          _dragging = true;
          final s = _norm(_downAt!, box);
          send({'t': 'mm', 'x': s.dx, 'y': s.dy});
          send({'t': 'md', 'b': 0});
        }
        if (_dragging) {
          cursor = p;
          send({'t': 'mm', 'x': p.dx, 'y': p.dy});
        }
      }
    }
  }

  void _onUp(PointerUpEvent e, Size box) {
    _pointers.remove(e.pointer);
    if (_pointers.isNotEmpty) return;
    final dt = DateTime.now().difference(_downTime ?? DateTime.now()).inMilliseconds;
    final fingers = _maxFingers;
    _maxFingers = 0;
    if (hostInput == 'touch') {
      final s = _norm(_downAt!, box);
      final p = _norm(e.localPosition, box);
      if (_moved < 14) {
        send({'t': dt > 550 ? 'long' : 'tap', 'x': s.dx, 'y': s.dy});
      } else {
        send({'t': 'swipe', 'x1': s.dx, 'y1': s.dy, 'x2': p.dx, 'y2': p.dy, 'ms': dt.clamp(60, 1500)});
      }
      return;
    }
    if (hostInput != 'desktop') return;
    if (_dragging) {
      send({'t': 'mu', 'b': 0});
      _dragging = false;
      _lastTap = null;
      return;
    }
    if (_moved < 12 && dt < 300) {
      final b = fingers >= 2 ? 2 : 0;
      if (!trackpad) {
        cursor = _norm(e.localPosition, box);
        send({'t': 'mm', 'x': cursor.dx, 'y': cursor.dy});
      }
      send({'t': 'md', 'b': b});
      send({'t': 'mu', 'b': b});
      _lastTap = b == 0 ? DateTime.now() : null;
      setState(() {});
    } else if (!trackpad && _moved < 12 && dt >= 550) {
      cursor = _norm(e.localPosition, box);
      send({'t': 'mm', 'x': cursor.dx, 'y': cursor.dy});
      send({'t': 'md', 'b': 2});
      send({'t': 'mu', 'b': 2});
    }
  }

  // ---------- keyboard ----------
  void _openKeyboard() {
    keyboard.requestFocus();
    SystemChannels.textInput.invokeMethod('TextInput.show');
  }

  void _onKeyboardText(String v) {
    if (v.isEmpty) return;
    send({'t': 'text', 's': v});
    keyboardText.clear();
  }

  void _key(String code) {
    if (hostInput == 'touch') {
      send({'t': 'key', 'code': code});
    } else {
      send({'t': 'kd', 'code': code, 'key': code});
      send({'t': 'ku', 'code': code, 'key': code});
    }
  }

  void _combo(List<String> codes) {
    for (final c in codes) {
      send({'t': 'kd', 'code': c, 'key': ''});
    }
    for (final c in codes.reversed) {
      send({'t': 'ku', 'code': c, 'key': ''});
    }
  }

  bool get _hostIsMac => session?.hostInfo?['platform'] == 'macos';
  String get _mod => _hostIsMac ? 'MetaLeft' : 'ControlLeft';

  // ---------- panels ----------
  Future<void> _sheet(String title, Widget Function(BuildContext, StateSetter) body) {
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (c) => StatefulBuilder(
        builder: (c, set) => SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(c).height * 0.78),
            child: Padding(
              padding: EdgeInsets.fromLTRB(20, 0, 20, 16 + MediaQuery.viewInsetsOf(c).bottom),
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Text(title, style: WH.stern(20)),
                const SizedBox(height: 12),
                Flexible(child: body(c, set)),
              ]),
            ),
          ),
        ),
      ),
    );
  }

  void _keysPanel() {
    Widget k(String label, List<String> codes) => OutlinedButton(onPressed: () { _combo(codes); showMessage(context, 'Sent $label'); }, child: Text(label));
    _sheet('Special keys', (c, set) => SingleChildScrollView(
          child: Wrap(spacing: 8, runSpacing: 8, children: [
            k('Esc', ['Escape']),
            k('Tab', ['Tab']),
            k(_hostIsMac ? 'Spotlight' : 'Start menu', _hostIsMac ? ['MetaLeft', 'Space'] : ['MetaLeft']),
            k(_hostIsMac ? 'App switcher' : 'Alt + Tab', _hostIsMac ? ['MetaLeft', 'Tab'] : ['AltLeft', 'Tab']),
            k('Copy', [_mod, 'KeyC']),
            k('Paste', [_mod, 'KeyV']),
            k('Undo', [_mod, 'KeyZ']),
            k('Select all', [_mod, 'KeyA']),
            k(_hostIsMac ? 'Close window' : 'Close window', _hostIsMac ? ['MetaLeft', 'KeyW'] : ['AltLeft', 'F4']),
            k(_hostIsMac ? 'Force quit' : 'Task Manager', _hostIsMac ? ['MetaLeft', 'AltLeft', 'Escape'] : ['ControlLeft', 'ShiftLeft', 'Escape']),
            if (!_hostIsMac) k('Show desktop', ['MetaLeft', 'KeyD']),
            for (final a in ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) k(a.replaceFirst('Arrow', ''), [a]),
            OutlinedButton(
              onPressed: () async {
                try {
                  await session!.call('power.lock');
                  if (mounted) showMessage(context, '${target.name} is locked.');
                } catch (e) {
                  if (mounted) showMessage(context, e.toString());
                }
              },
              child: const Text('Lock computer'),
            ),
          ]),
        ));
  }

  void _clipboardPanel() {
    final out = TextEditingController();
    String? remote;
    _sheet('Clipboard', (c, set) => SingleChildScrollView(
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text('Send to ${target.name}', style: WH.body(15, weight: 700)),
            const SizedBox(height: 8),
            TextField(controller: out, minLines: 2, maxLines: 5, decoration: const InputDecoration(hintText: 'Text to send')),
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 8, children: [
              OutlinedButton(onPressed: () async { out.text = (await Clipboard.getData('text/plain'))?.text ?? ''; }, child: const Text('Use my clipboard')),
              FilledButton(
                onPressed: () async {
                  try {
                    await session!.call('clip.set', {'text': out.text});
                    if (hostInput == 'desktop' && c.mounted) Navigator.pop(c);
                    if (mounted) showMessage(context, 'Copied to ${target.name}.');
                  } catch (e) {
                    if (mounted) showMessage(context, e.toString());
                  }
                },
                child: const Text('Send'),
              ),
              if (hostInput == 'desktop')
                FilledButton(
                  onPressed: () async {
                    await session!.call('clip.set', {'text': out.text});
                    if (c.mounted) Navigator.pop(c);
                    _combo([_mod, 'KeyV']);
                  },
                  child: const Text('Send and paste'),
                ),
            ]),
            const SizedBox(height: 20),
            Text('Get from ${target.name}', style: WH.body(15, weight: 700)),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: () async {
                try {
                  final r = (await session!.call('clip.get') as Map).cast<String, dynamic>();
                  set(() => remote = (r['text'] as String?) ?? (r['png'] != null ? '(an image)' : ''));
                } catch (e) {
                  if (mounted) showMessage(context, e.toString());
                }
              },
              child: const Text('Fetch clipboard'),
            ),
            if (remote != null) ...[
              const SizedBox(height: 8),
              Container(padding: const EdgeInsets.all(12), color: WH.deck2, child: SelectableText(remote!.isEmpty ? 'The remote clipboard is empty.' : remote!)),
              const SizedBox(height: 8),
              FilledButton(
                onPressed: remote!.isEmpty ? null : () async { await Clipboard.setData(ClipboardData(text: remote!)); if (mounted) showMessage(context, 'Copied to this phone.'); },
                child: const Text('Copy to this phone'),
              ),
            ],
          ]),
        ));
  }

  void _filesPanel() {
    List<dynamic>? roots;
    Map<String, dynamic>? listing;
    String? status;
    Future<void> open(StateSetter set, String? path) async {
      try {
        if (path == null) {
          roots ??= await session!.call('fs.roots') as List;
          set(() => listing = null);
        } else {
          final r = (await session!.call('fs.list', {'path': path}) as Map).cast<String, dynamic>();
          set(() => listing = r);
        }
      } catch (e) {
        set(() => status = e.toString());
      }
    }

    _sheet('Files on ${target.name}', (c, set) {
      if (roots == null && status == null) open(set, null);
      final entries = listing == null ? null : (listing!['entries'] as List).cast<Map>();
      return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Expanded(child: Text(listing == null ? 'Places' : listing!['path'] as String, style: WH.body(13, color: WH.ink2), overflow: TextOverflow.ellipsis)),
          if (listing != null)
            TextButton.icon(
              icon: const Icon(Icons.upload_outlined),
              label: const Text('Send here'),
              onPressed: () async {
                final picked = await FilePicker.pickFiles();
                for (final f in picked) {
                  final bytes = await f.xFile.readAsBytes();
                  set(() => status = 'Sending ${f.name}…');
                  try {
                    final p = await session!.upload(listing!['path'] as String, f.name, bytes, onProgress: (n, t) => set(() => status = 'Sending ${f.name}: ${(100 * n / max(t, 1)).round()}%'));
                    set(() => status = 'Saved to $p');
                  } catch (e) {
                    set(() => status = e.toString());
                  }
                }
                await open(set, listing!['path'] as String);
              },
            ),
        ]),
        if (status != null) Padding(padding: const EdgeInsets.only(bottom: 6), child: Text(status!, style: WH.body(13, color: WH.ink2))),
        const Divider(),
        Flexible(
          child: ListView(shrinkWrap: true, children: [
            if (listing == null)
              for (final r in roots ?? const [])
                ListTile(leading: const Icon(Icons.folder_outlined), title: Text((r as Map)['name'] as String), onTap: () => open(set, r['path'] as String)),
            if (listing != null && listing!['parent'] != null)
              ListTile(leading: const Icon(Icons.arrow_upward), title: const Text('Up one level'), onTap: () => open(set, listing!['parent'] as String)),
            if (listing != null)
              ListTile(leading: const Icon(Icons.home_outlined), title: const Text('Places'), onTap: () => open(set, null)),
            for (final e in entries ?? const <Map>[])
              e['dir'] == true
                  ? ListTile(leading: const Icon(Icons.folder_outlined), title: Text(e['name'] as String), onTap: () => open(set, e['path'] as String))
                  : ListTile(
                      leading: const Icon(Icons.insert_drive_file_outlined),
                      title: Text(e['name'] as String, overflow: TextOverflow.ellipsis),
                      subtitle: Text(_bytes(e['size'] as int?)),
                      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
                        IconButton(
                          tooltip: 'Open on ${target.name}',
                          icon: const Icon(Icons.open_in_new),
                          onPressed: () async {
                            try { await session!.call('fs.open', {'path': e['path']}); if (c.mounted) Navigator.pop(c); } catch (err) { set(() => status = err.toString()); }
                          },
                        ),
                        IconButton(
                          tooltip: 'Download to this phone',
                          icon: const Icon(Icons.download_outlined),
                          onPressed: () async {
                            try {
                              final r = await session!.download(e['path'] as String, onProgress: (n, t) => set(() => status = 'Downloading: ${(100 * n / max(t, 1)).round()}%'));
                              final dir = Platform.isAndroid ? Directory('/storage/emulated/0/Download') : await getApplicationDocumentsDirectory();
                              final target = Directory(dir.path).existsSync() ? dir : await getApplicationDocumentsDirectory();
                              final f = File('${target.path}/${r.name}');
                              await f.writeAsBytes(r.bytes);
                              set(() => status = 'Saved to ${f.path}');
                            } catch (err) {
                              set(() => status = err.toString());
                            }
                          },
                        ),
                      ]),
                    ),
          ]),
        ),
      ]);
    });
  }

  String _bytes(int? n) {
    if (n == null) return '';
    if (n < 1024) return '$n B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    var v = n / 1024.0;
    var i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return '${v.toStringAsFixed(v < 10 ? 1 : 0)} ${u[i]}';
  }

  void _appsPanel() {
    List<dynamic>? apps;
    var q = '';
    _sheet('Open an app on ${target.name}', (c, set) {
      if (apps == null) {
        session!.call('apps.list').then((r) => set(() => apps = r as List)).catchError((Object e) => set(() => apps = []));
      }
      final shown = (apps ?? []).where((a) => ((a as Map)['name'] as String).toLowerCase().contains(q.toLowerCase())).take(200).toList();
      return Column(children: [
        TextField(decoration: const InputDecoration(hintText: 'Search apps', prefixIcon: Icon(Icons.search)), onChanged: (v) => set(() => q = v)),
        const SizedBox(height: 8),
        Flexible(
          child: apps == null
              ? const Padding(padding: EdgeInsets.all(24), child: CircularProgressIndicator(color: WH.brass))
              : ListView(shrinkWrap: true, children: [
                  for (final a in shown)
                    ListTile(
                      title: Text((a as Map)['name'] as String),
                      onTap: () async {
                        try { await session!.call('apps.open', {'id': a['id']}); if (c.mounted) Navigator.pop(c); } catch (e) { if (mounted) showMessage(context, e.toString()); }
                      },
                    ),
                ]),
        ),
      ]);
    });
  }

  void _qualityPanel() {
    var current = 'balanced';
    const presets = {
      'sharp': ('Sharp', 'Crisp text. Best on Wi-Fi.', 10000000, 60),
      'balanced': ('Balanced', 'Good for most connections.', 4000000, 30),
      'saver': ('Data saver', 'For mobile data or weak signal.', 900000, 15),
    };
    _sheet('Picture quality', (c, set) => Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          SegmentedButton<String>(
            segments: [for (final e in presets.entries) ButtonSegment(value: e.key, label: Text(e.value.$1))],
            selected: {current},
            onSelectionChanged: (s) async {
              set(() => current = s.first);
              final p = presets[current]!;
              try { await session!.call('quality.set', {'maxBitrate': p.$3, 'maxFps': p.$4}); } catch (_) {}
            },
          ),
          const SizedBox(height: 10),
          Text(presets[current]!.$2, style: WH.body(14, color: WH.ink2)),
          if (stats.isNotEmpty) ...[const SizedBox(height: 14), Text('Link: $stats', style: WH.body(13, color: WH.ink2))],
          if (linkCode != null) ...[const SizedBox(height: 6), Text('Encrypted and verified. Link code $linkCode', style: WH.body(13, color: WH.ink2))],
        ]));
  }

  // ---------- UI ----------
  @override
  Widget build(BuildContext context) {
    final control = session?.mode == 'control';
    final tools = <(IconData, String, VoidCallback)>[
      if (ready && hostInput == 'touch') ...[
        (Icons.arrow_back, 'Back', () => send({'t': 'nav', 'a': 'back'})),
        (Icons.circle_outlined, 'Home', () => send({'t': 'nav', 'a': 'home'})),
        (Icons.crop_square, 'Recent apps', () => send({'t': 'nav', 'a': 'recents'})),
      ],
      if (ready && hostInput == 'desktop') ...[
        (trackpad ? Icons.mouse_outlined : Icons.touch_app_outlined, trackpad ? 'Trackpad mode' : 'Touch mode', () {
          setState(() => trackpad = !trackpad);
          showMessage(context, trackpad ? 'Trackpad mode: drag to move the pointer, tap to click.' : 'Touch mode: tap exactly where you want to click.');
        }),
        (Icons.zoom_in, 'Zoom', () => setState(() => zoom = zoom >= 3 ? 1 : zoom + 1)),
        (Icons.keyboard_command_key, 'Special keys', _keysPanel),
      ],
      if (ready && control && hostInput != 'none') (Icons.keyboard_outlined, 'Keyboard', _openKeyboard),
      if (ready && control && caps['clipboard'] == true) (Icons.content_paste, 'Clipboard', _clipboardPanel),
      if (ready && control && caps['files'] == true) (Icons.folder_outlined, 'Files', _filesPanel),
      if (ready && control && caps['apps'] == true) (Icons.apps, 'Apps', _appsPanel),
      if (ready) (Icons.speed, 'Quality', _qualityPanel),
    ];
    return Scaffold(
      backgroundColor: WH.hull,
      body: SafeArea(
        child: Column(children: [
          Container(
            height: 52,
            padding: const EdgeInsets.symmetric(horizontal: 4),
            decoration: const BoxDecoration(border: Border(bottom: BorderSide(color: WH.hull2))),
            child: Row(children: [
              IconButton(color: WH.hullInk, tooltip: 'Back to devices', icon: const Icon(Icons.arrow_back), onPressed: () => Navigator.pop(context)),
              Expanded(
                child: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(target.name, style: WH.stern(16, color: WH.hullInk), overflow: TextOverflow.ellipsis),
                  Row(children: [
                    if (linkCode != null) const Icon(Icons.verified_user_outlined, size: 13, color: WH.starboard),
                    if (linkCode != null) const SizedBox(width: 4),
                    Text(linkCode != null ? 'Encrypted, identity verified' : ended ? 'Disconnected' : 'Connecting', style: WH.body(12, color: WH.hullInk2)),
                  ]),
                ]),
              ),
              if (stats.isNotEmpty) Padding(padding: const EdgeInsets.only(right: 8), child: Text(stats, style: WH.body(12, color: WH.hullInk2))),
              FilledButton(
                style: FilledButton.styleFrom(backgroundColor: WH.port, foregroundColor: Colors.white, minimumSize: const Size(44, 38)),
                onPressed: () => Navigator.pop(context),
                child: const Text('End'),
              ),
              const SizedBox(width: 6),
            ]),
          ),
          Expanded(
            child: LayoutBuilder(builder: (context, box) {
              final size = Size(box.maxWidth, box.maxHeight);
              final r = _content(size);
              final pan = _pan(size);
              return Stack(children: [
                Positioned.fill(
                  child: Container(
                    color: const Color(0xFF0B1316),
                    child: Transform(
                      transform: Matrix4.identity()..translateByDouble(pan.dx, pan.dy, 0, 1)..scaleByDouble(zoom.toDouble(), zoom.toDouble(), 1, 1),
                      child: RTCVideoView(renderer, objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain),
                    ),
                  ),
                ),
                if (ready && hostInput != 'none')
                  Positioned.fill(
                    child: Listener(
                      behavior: HitTestBehavior.opaque,
                      onPointerDown: (e) => _onDown(e, size),
                      onPointerMove: (e) => _onMove(e, size),
                      onPointerUp: (e) => _onUp(e, size),
                      onPointerCancel: (e) => _pointers.remove(e.pointer),
                    ),
                  ),
                if (ready && hostInput == 'desktop' && trackpad)
                  Positioned(
                    left: pan.dx + zoom * (r.left + cursor.dx * r.width) - 2,
                    top: pan.dy + zoom * (r.top + cursor.dy * r.height) - 2,
                    child: const IgnorePointer(child: Icon(Icons.navigation, size: 22, color: Colors.white, shadows: [Shadow(blurRadius: 3)])),
                  ),
                // Hidden field that brings up the phone keyboard.
                Positioned(
                  left: 0,
                  bottom: 0,
                  width: 1,
                  height: 1,
                  child: Opacity(
                    opacity: 0,
                    child: TextField(
                      focusNode: keyboard,
                      controller: keyboardText,
                      autocorrect: false,
                      enableSuggestions: false,
                      onChanged: _onKeyboardText,
                      onSubmitted: (_) { _key('Enter'); keyboard.requestFocus(); },
                    ),
                  ),
                ),
                if (!ready)
                  Positioned.fill(
                    child: Center(
                      child: Padding(
                        padding: const EdgeInsets.all(28),
                        child: Column(mainAxisSize: MainAxisSize.min, children: [
                          if (spinning) const Padding(padding: EdgeInsets.only(bottom: 18), child: HelmMark(size: 48)),
                          Text(title, textAlign: TextAlign.center, style: WH.stern(22, color: WH.hullInk)),
                          if (detail != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(detail!, textAlign: TextAlign.center, style: WH.body(15, color: WH.hullInk2))),
                          if (ended) ...[
                            const SizedBox(height: 20),
                            Row(mainAxisSize: MainAxisSize.min, children: [
                              OutlinedButton(
                                style: OutlinedButton.styleFrom(foregroundColor: WH.hullInk, side: const BorderSide(color: WH.hull2)),
                                onPressed: () => Navigator.pop(context),
                                child: const Text('Back to devices'),
                              ),
                              const SizedBox(width: 8),
                              FilledButton(onPressed: () { session?.end('ended'); _events?.cancel(); _start(); }, child: const Text('Try again')),
                            ]),
                          ],
                        ]),
                      ),
                    ),
                  ),
              ]);
            }),
          ),
          if (tools.isNotEmpty)
            Container(
              decoration: const BoxDecoration(border: Border(top: BorderSide(color: WH.hull2))),
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
                for (final t in tools) IconButton(color: WH.hullInk, tooltip: t.$2, icon: Icon(t.$1), onPressed: t.$3),
              ]),
            ),
        ]),
      ),
    );
  }
}
