import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';

import '../core/app_state.dart';
import '../core/identity.dart';
import '../core/models.dart';
import 'settings_screen.dart';
import 'theme.dart';
import 'viewer_screen.dart';

class DevicesScreen extends StatefulWidget {
  const DevicesScreen({super.key, required this.app});
  final AppState app;
  @override
  State<DevicesScreen> createState() => _DevicesScreenState();
}

class _DevicesScreenState extends State<DevicesScreen> {
  StreamSubscription? _pending;
  AppState get app => widget.app;

  @override
  void initState() {
    super.initState();
    app.addListener(_changed);
    app.askToAccept = _askToAccept;
    _pending = app.pendingApprovals.stream.listen((d) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
        content: Text('${d.name} wants to join your devices.'),
        duration: const Duration(seconds: 10),
        action: SnackBarAction(label: 'Review', textColor: WH.brassSoft, onPressed: () => approveFlow(d)),
      ));
    });
  }

  @override
  void dispose() {
    app.removeListener(_changed);
    _pending?.cancel();
    super.dispose();
  }

  void _changed() => mounted ? setState(() {}) : null;

  Future<bool> _askToAccept(Map<String, dynamic> from, String mode) async {
    if (!mounted) return false;
    final r = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('${from['name']} wants to connect'),
        content: Text('Your device ${from['name']} wants to ${mode == 'view' ? 'see this screen' : 'see and control this phone'}.', style: WH.body(15, color: WH.ink2)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Decline')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Allow')),
        ],
      ),
    ).timeout(const Duration(seconds: 40), onTimeout: () => false);
    return r ?? false;
  }

  Future<void> approveFlow(Device d) async {
    final code = await pairCode(d.publicKey);
    if (!mounted) return;
    final ok = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Approve ${d.name}?'),
        content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('${d.name} is showing a code on its screen. Approve only if it matches this one exactly.', style: WH.body(15, color: WH.ink2)),
          PairCode(code),
          Text('Once approved, it can open and control your other devices, and they can open it.', style: WH.body(13, color: WH.ink2)),
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, 'no'), child: const Text('Codes don’t match')),
          FilledButton(onPressed: () => Navigator.pop(c, 'yes'), child: const Text('Codes match, approve')),
        ],
      ),
    );
    if (!mounted) return;
    try {
      if (ok == 'yes') {
        await app.approve(d);
        if (mounted) showMessage(context, '${d.name} approved.');
      } else if (ok == 'no') {
        final rm = await showDialog<bool>(
          context: context,
          builder: (c) => AlertDialog(
            title: const Text('Remove the unknown device?'),
            content: Text('A mismatched code can mean someone else is trying to add a device to your account. Remove it and change your password.', style: WH.body(15, color: WH.ink2)),
            actions: [
              TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Keep for now')),
              FilledButton(style: FilledButton.styleFrom(backgroundColor: WH.port), onPressed: () => Navigator.pop(c, true), child: const Text('Remove device')),
            ],
          ),
        );
        if (rm == true) await app.remove(d);
      }
    } catch (e) {
      if (mounted) showMessage(context, e.toString());
    }
  }

  void connect(Device d) {
    Navigator.of(context).push(MaterialPageRoute(builder: (_) => ViewerScreen(app: app, target: d)));
  }

  @override
  Widget build(BuildContext context) {
    final me = app.me;
    final light = switch (app.connection) { 'online' => 'on', 'connecting' => 'wait', 'offline' => 'stop', _ => 'off' };
    return Scaffold(
      appBar: AppBar(
        title: Row(children: [const HelmMark(size: 24, color: WH.brass), const SizedBox(width: 10), const Text('Wheelhouse')]),
        actions: [
          Tooltip(message: app.connection == 'online' ? 'Connected' : 'Reconnecting', child: StatusLight(light)),
          const SizedBox(width: 6),
          IconButton(
            tooltip: 'Account and this phone',
            icon: const Icon(Icons.settings_outlined),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => SettingsScreen(app: app))),
          ),
        ],
      ),
      body: me == null
          ? const Center(child: CircularProgressIndicator(color: WH.brass))
          : !me.trusted
              ? _AwaitApproval(app: app)
              : RefreshIndicator(
                  color: WH.brass,
                  onRefresh: app.refresh,
                  child: ListView(padding: const EdgeInsets.fromLTRB(20, 20, 20, 40), children: [
                    Text('Your devices', style: WH.stern(28, weight: 780)),
                    const SizedBox(height: 4),
                    Text(_summary(), style: WH.body(15, color: WH.ink2)),
                    const SizedBox(height: 16),
                    ..._waiting(),
                    Container(height: 2, color: WH.ink),
                    ..._fleet().map(_row),
                    if (_fleet().length == 1) ...[
                      const SizedBox(height: 24),
                      Text('Add your next device', style: WH.stern(18, weight: 720)),
                      const SizedBox(height: 6),
                      Text('Install Wheelhouse on your computer and sign in with this account. It will show up here for you to approve.', style: WH.body(15, color: WH.ink2)),
                    ],
                    const SizedBox(height: 28),
                    _SharingCard(app: app),
                  ]),
                ),
    );
  }

  List<Device> _fleet() {
    final list = app.roster.devices.where((d) => d.trusted).toList();
    final myId = app.me?.id;
    list.sort((a, b) {
      if (a.online != b.online) return a.online ? -1 : 1;
      if ((a.id == myId) != (b.id == myId)) return a.id == myId ? 1 : -1;
      return a.name.toLowerCase().compareTo(b.name.toLowerCase());
    });
    return list;
  }

  String _summary() {
    final f = _fleet();
    return '${f.where((d) => d.online).length} of ${f.length} online';
  }

  List<Widget> _waiting() {
    final w = app.roster.devices.where((d) => !d.trusted).toList();
    if (w.isEmpty) return [];
    return [
      Container(
        margin: const EdgeInsets.only(bottom: 20),
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 8),
        decoration: const BoxDecoration(color: WH.deck, border: Border(left: BorderSide(color: WH.masthead, width: 4))),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(w.length == 1 ? 'A device is waiting for approval' : '${w.length} devices are waiting for approval', style: WH.body(16, weight: 700)),
          Text('Only approve devices you set up yourself.', style: WH.body(14, color: WH.ink2)),
          for (final d in w)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: Row(children: [
                Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(d.name, style: WH.body(15, weight: 650)),
                  Text(platformName(d.platform), style: WH.body(13, color: WH.ink2)),
                ])),
                FilledButton(onPressed: () => approveFlow(d), child: const Text('Review')),
              ]),
            ),
        ]),
      ),
    ];
  }

  Widget _row(Device d) {
    final isMe = d.id == app.me?.id;
    final canOpen = d.caps.host && !isMe && d.online && d.allowControl;
    final tags = <String>[
      if (isMe) 'This phone',
      if (d.viewOnly) 'View only',
      if (!d.caps.host) 'Can control others',
      if (d.caps.host && !d.allowControl) 'Remote access off',
    ];
    return InkWell(
      onTap: canOpen ? () => connect(d) : null,
      onLongPress: () => _deviceMenu(d, isMe),
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 18),
        decoration: const BoxDecoration(border: Border(bottom: BorderSide(color: WH.rule))),
        child: Row(children: [
          Container(
            width: 42,
            height: 42,
            decoration: BoxDecoration(shape: BoxShape.circle, color: WH.deck, border: Border.all(color: WH.rule)),
            child: Icon(platformIcon(d.platform), size: 21, color: WH.ink2),
          ),
          const SizedBox(width: 14),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(d.name, style: WH.stern(21, color: d.online ? WH.ink : WH.ink2)),
              const SizedBox(height: 6),
              Wrap(spacing: 10, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
                Row(mainAxisSize: MainAxisSize.min, children: [
                  StatusLight(d.online ? 'on' : 'off'),
                  const SizedBox(width: 7),
                  Text(d.online ? 'Online' : 'Seen ${timeAgo(d.lastSeenAt)}', style: WH.body(13, weight: 560)),
                ]),
                Text(platformName(d.platform), style: WH.body(13, color: WH.ink2)),
                for (final t in tags)
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 1),
                    decoration: BoxDecoration(color: t == 'This phone' ? WH.brassSoft : WH.deck2, borderRadius: BorderRadius.circular(99)),
                    child: Text(t, style: WH.body(13, color: t == 'This phone' ? WH.brass : WH.ink2, weight: 600)),
                  ),
              ]),
            ]),
          ),
          if (canOpen) FilledButton(onPressed: () => connect(d), child: Text(d.viewOnly ? 'View' : 'Connect')),
          IconButton(icon: const Icon(Icons.more_horiz), tooltip: 'Options for ${d.name}', onPressed: () => _deviceMenu(d, isMe)),
        ]),
      ),
    );
  }

  Future<void> _deviceMenu(Device d, bool isMe) async {
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 8), child: Text(d.name, style: WH.stern(20))),
          ListTile(leading: const Icon(Icons.edit_outlined), title: const Text('Rename'), onTap: () { Navigator.pop(c); _rename(d); }),
          if (d.caps.host) ...[
            SwitchListTile(
              title: const Text('Allow remote access'),
              value: d.allowControl,
              onChanged: (v) async { Navigator.pop(c); await app.setAccess(d, allowControl: v); },
            ),
            SwitchListTile(
              title: const Text('Ask before each connection'),
              value: d.requireApproval,
              onChanged: (v) async { Navigator.pop(c); await app.setAccess(d, requireApproval: v); },
            ),
          ],
          if (!isMe)
            ListTile(
              leading: const Icon(Icons.delete_outline, color: WH.port),
              title: Text('Remove from account', style: WH.body(16, color: WH.port)),
              onTap: () async { Navigator.pop(c); await app.remove(d); },
            ),
          const SizedBox(height: 8),
        ]),
      ),
    );
  }

  Future<void> _rename(Device d) async {
    final ctrl = TextEditingController(text: d.name);
    final name = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Rename device'),
        content: TextField(controller: ctrl, autofocus: true, maxLength: 60, decoration: const InputDecoration(labelText: 'Name')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(c, ctrl.text.trim()), child: const Text('Save name')),
        ],
      ),
    );
    if (name != null && name.isNotEmpty && name != d.name) {
      try { await app.rename(d, name); } catch (e) { if (mounted) showMessage(context, e.toString()); }
    }
  }
}

class _AwaitApproval extends StatelessWidget {
  const _AwaitApproval({required this.app});
  final AppState app;
  @override
  Widget build(BuildContext context) {
    return FutureBuilder<String>(
      future: pairCode(app.identity.publicKey),
      builder: (context, snap) => ListView(padding: const EdgeInsets.all(24), children: [
        if ((app.me?.recoveryUntil ?? 0) > DateTime.now().millisecondsSinceEpoch) ...[
          Text('Account recovery in progress', style: WH.stern(28, weight: 780)),
          const SizedBox(height: 10),
          Text('Your account has no approved devices, so this phone becomes your approved device on '
              '${DateTime.fromMillisecondsSinceEpoch(app.me!.recoveryUntil!).toLocal().toString().substring(0, 16)}. '
              'The wait stops someone with a stolen password from taking over straight away.', style: WH.body(16)),
          const SizedBox(height: 12),
          Text('Didn’t start this? Change your password now from a browser and remove this phone.', style: WH.body(15, color: WH.ink2)),
          const SizedBox(height: 28),
        ],
        Text('Approve this phone', style: WH.stern(28, weight: 780)),
        const SizedBox(height: 10),
        Text('To keep your account safe, a new device has to be approved from one you’ve already set up. This one is called “${app.me?.name}”.', style: WH.body(16)),
        PairCode(snap.data ?? '···· ····'),
        for (final (i, s) in [
          'Open Wheelhouse on your computer that’s already signed in.',
          'Choose “Review and approve” next to ${app.me?.name}.',
          'Check the code there matches the one above, then approve.',
        ].indexed)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              SizedBox(width: 24, child: Text('${i + 1}.', style: WH.body(15, color: WH.ink2))),
              Expanded(child: Text(s, style: WH.body(15, color: WH.ink2))),
            ]),
          ),
        const SizedBox(height: 10),
        Text('This screen updates by itself once you approve.', style: WH.body(14, color: WH.ink2)),
      ]),
    );
  }
}

/// "This phone": share its screen so your other devices can open it.
class _SharingCard extends StatelessWidget {
  const _SharingCard({required this.app});
  final AppState app;
  @override
  Widget build(BuildContext context) {
    final android = Platform.isAndroid;
    final active = app.hostSessions.length;
    return Container(
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(color: WH.deck, borderRadius: BorderRadius.circular(14), border: Border.all(color: WH.rule)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Expanded(child: Text('Let your devices open this phone', style: WH.body(16, weight: 700))),
          Switch(
            value: app.sharing,
            onChanged: (v) async {
              try {
                v ? await app.startSharing() : await app.stopSharing();
              } catch (e) {
                if (context.mounted) showMessage(context, e.toString());
              }
            },
          ),
        ]),
        const SizedBox(height: 4),
        Text(
          app.sharing
              ? active > 0
                  ? 'In use by ${app.hostSessions.length == 1 ? 'one device' : '$active devices'} right now.'
                  : android
                      ? 'Sharing is on. A notification stays visible while it is.'
                      : 'Sharing is on while the broadcast runs.'
              : android
                  ? 'Your computer can then see this screen, tap, swipe, type and move files.'
                  : 'Your computer can then see this screen. iPhones don’t allow remote taps.',
          style: WH.body(14, color: WH.ink2),
        ),
        if (android && app.sharing && !app.inputEnabled) ...[
          const SizedBox(height: 12),
          OutlinedButton.icon(
            icon: const Icon(Icons.touch_app_outlined),
            label: const Text('Allow remote taps and typing'),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => SettingsScreen(app: app, focusInput: true))),
          ),
        ],
      ]),
    );
  }
}
