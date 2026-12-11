import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:permission_handler/permission_handler.dart';

import '../core/api.dart';
import '../core/app_state.dart';
import '../core/config.dart';
import '../core/host_platform.dart';
import 'plans_screen.dart';
import 'theme.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, required this.app, this.focusInput = false});
  final AppState app;
  final bool focusInput;
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> with WidgetsBindingObserver {
  AppState get app => widget.app;
  bool filesGranted = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    app.addListener(_changed);
    _refresh();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    app.removeListener(_changed);
    super.dispose();
  }

  // Coming back from system settings: re-check permissions.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _refresh();
  }

  Future<void> _refresh() async {
    await app.refreshInputStatus();
    if (Platform.isAndroid) filesGranted = await Permission.manageExternalStorage.isGranted;
    if (mounted) setState(() {});
  }

  void _changed() => mounted ? setState(() {}) : null;

  Widget _section(String title, String? desc, List<Widget> children) => Container(
        padding: const EdgeInsets.symmetric(vertical: 22),
        decoration: const BoxDecoration(border: Border(bottom: BorderSide(color: WH.rule))),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(title, style: WH.stern(17, weight: 740)),
          if (desc != null) Padding(padding: const EdgeInsets.only(top: 4), child: Text(desc, style: WH.body(14, color: WH.ink2))),
          const SizedBox(height: 12),
          ...children,
        ]),
      );

  @override
  Widget build(BuildContext context) {
    final user = app.api.user;
    final me = app.me;
    return Scaffold(
      appBar: AppBar(title: const Text('Account and this phone')),
      body: ListView(padding: const EdgeInsets.symmetric(horizontal: 20), children: [
        _section('Account', user?.email, [
          Text(user?.name ?? '', style: WH.body(16, weight: 600)),
          const SizedBox(height: 6),
          Text(user?.twoFactor == true ? 'Two-step sign-in is on.' : 'Two-step sign-in is off. Turn it on from Account and security in the web app at ${Uri.parse(AppConfig.serverUrl).host}.',
              style: WH.body(14, color: WH.ink2)),
        ]),
        if (user != null)
          // Plans are bought here with the App Store or Google Play (see PlansScreen).
          _section('Plan', 'No ads on any plan.', [
            Text('${user.plan.name}: ${user.plan.summary}.', style: WH.body(15)),
            const SizedBox(height: 10),
            OutlinedButton(
              onPressed: () async {
                await Navigator.of(context).push(MaterialPageRoute(builder: (_) => PlansScreen(app: app)));
                if (mounted) setState(() {});
              },
              child: Text(user.plan.id == 'free' ? 'See plans' : 'Change plan'),
            ),
          ]),
        if (me != null)
          _section('This phone', 'How your other devices can reach “${me.name}”.', [
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Allow remote access'),
              subtitle: const Text('Turn off to stop every connection to this phone.'),
              value: me.allowControl,
              onChanged: (v) => app.setAccess(me, allowControl: v),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Ask before each connection'),
              subtitle: const Text('Someone holding this phone must tap Allow.'),
              value: me.requireApproval,
              onChanged: (v) => app.setAccess(me, requireApproval: v),
            ),
            if (Platform.isAndroid) ...[
              const SizedBox(height: 8),
              _permissionRow(
                title: 'Remote taps and typing',
                done: app.inputEnabled,
                doneText: 'On. Your computer can tap, swipe and type here.',
                todoText: 'Open Accessibility settings, choose Wheelhouse, and turn it on. Wheelhouse only acts on input you send from your own devices.',
                action: 'Open Accessibility settings',
                onTap: HostChannel.openInputSettings,
              ),
              const SizedBox(height: 12),
              _permissionRow(
                title: 'Browse all files',
                done: filesGranted,
                doneText: 'On. Your computer can browse this phone’s storage.',
                todoText: 'Without this, your computer only sees files sent to Wheelhouse.',
                action: 'Allow file access',
                onTap: () async { await Permission.manageExternalStorage.request(); await _refresh(); },
              ),
            ],
            if (Platform.isIOS)
              Text('iPhones can share their screen for viewing, but Apple doesn’t allow other devices to tap or type on them.', style: WH.body(14, color: WH.ink2)),
          ]),
        _section('How your sessions are protected', null, [
          Text('Screens, taps, clipboard and files travel straight between your devices over an encrypted link. Each device holds its own key that never leaves it, and both devices check each other’s signature before anything is shown, so not even the Wheelhouse server can listen in.',
              style: WH.body(14, color: WH.ink2)),
        ]),
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 24),
          child: OutlinedButton(
            style: OutlinedButton.styleFrom(foregroundColor: WH.port, side: const BorderSide(color: WH.port)),
            onPressed: () async {
              final ok = await showDialog<bool>(
                context: context,
                builder: (c) => AlertDialog(
                  title: const Text('Sign out of Wheelhouse?'),
                  content: Text('This phone is removed from your devices. You’ll need to approve it again next time.', style: WH.body(15, color: WH.ink2)),
                  actions: [
                    TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
                    FilledButton(style: FilledButton.styleFrom(backgroundColor: WH.port), onPressed: () => Navigator.pop(c, true), child: const Text('Sign out')),
                  ],
                ),
              );
              if (ok == true) {
                await app.signOut();
                if (context.mounted) Navigator.of(context).popUntil((r) => r.isFirst);
              }
            },
            child: const Text('Sign out'),
          ),
        ),
        _section('Delete account', 'Erases your account, every device on it and your session history. This can’t be undone.', [
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              style: TextButton.styleFrom(foregroundColor: WH.port),
              onPressed: () => _deleteAccount(context, app),
              child: const Text('Delete account'),
            ),
          ),
        ]),
      ]),
    );
  }

  Future<void> _deleteAccount(BuildContext context, AppState app) async {
    final pw = TextEditingController();
    final code = TextEditingController();
    final twoFactor = app.api.user?.twoFactor == true;
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Delete your Wheelhouse account?'),
        content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('This erases ${app.api.user?.email ?? 'your account'}, signs out all your devices and removes your session history.', style: WH.body(15, color: WH.ink2)),
          if (app.api.user?.plan.source == 'apple')
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text('Your App Store subscription keeps renewing until you cancel it: Settings, your name, Subscriptions. Apple doesn’t let us cancel it for you.',
                  style: WH.body(14, color: WH.port)),
            ),
          const SizedBox(height: 16),
          TextField(controller: pw, obscureText: true, autofillHints: const [AutofillHints.password], decoration: const InputDecoration(labelText: 'Password')),
          if (twoFactor) ...[
            const SizedBox(height: 12),
            TextField(controller: code, keyboardType: TextInputType.number, autofillHints: const [AutofillHints.oneTimeCode], decoration: const InputDecoration(labelText: 'Code from your authenticator app')),
          ],
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Keep my account')),
          FilledButton(style: FilledButton.styleFrom(backgroundColor: WH.port), onPressed: () => Navigator.pop(c, true), child: const Text('Delete account')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await app.deleteAccount(password: pw.text, code: code.text);
      if (context.mounted) Navigator.of(context).popUntil((r) => r.isFirst);
    } on ApiError catch (e) {
      if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(e.message)));
    }
  }

  Widget _permissionRow({required String title, required bool done, required String doneText, required String todoText, required String action, required Future<void> Function() onTap}) {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: WH.deck, borderRadius: BorderRadius.circular(10), border: Border.all(color: done ? WH.rule : WH.masthead)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [StatusLight(done ? 'on' : 'wait'), const SizedBox(width: 8), Text(title, style: WH.body(15, weight: 700))]),
        const SizedBox(height: 6),
        Text(done ? doneText : todoText, style: WH.body(14, color: WH.ink2)),
        if (!done) ...[const SizedBox(height: 10), FilledButton(onPressed: onTap, child: Text(action))],
      ]),
    );
  }
}
