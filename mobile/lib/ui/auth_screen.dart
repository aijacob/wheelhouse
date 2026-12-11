import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/app_state.dart';
import '../core/config.dart';
import 'theme.dart';

class AuthScreen extends StatefulWidget {
  const AuthScreen({super.key, required this.app});
  final AppState app;
  @override
  State<AuthScreen> createState() => _AuthScreenState();
}

class _AuthScreenState extends State<AuthScreen> {
  bool signup = false;
  bool busy = false;
  bool needCode = false;
  String? error;
  final email = TextEditingController();
  final password = TextEditingController();
  final name = TextEditingController();
  final code = TextEditingController();

  Future<void> submit() async {
    setState(() => error = null);
    final e = email.text.trim();
    if (!e.contains('@')) return setState(() => error = 'Enter the email address for your account.');
    if (signup && password.text.length < 10) return setState(() => error = 'Use at least 10 characters for your password.');
    if (password.text.isEmpty) return setState(() => error = 'Enter your password.');
    setState(() => busy = true);
    try {
      if (signup) {
        await widget.app.signUp(e, password.text, name.text.trim());
      } else {
        await widget.app.signIn(e, password.text, totp: needCode ? code.text.trim() : null);
      }
    } on ApiError catch (err) {
      if (err.code == 'totp_required') {
        setState(() => needCode = true);
      } else {
        setState(() => error = err.message);
      }
    } catch (err) {
      setState(() => error = err.toString());
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final top = MediaQuery.paddingOf(context).top;
    return Scaffold(
      body: ListView(
        padding: EdgeInsets.zero,
        children: [
          Container(
            color: WH.hull,
            padding: EdgeInsets.fromLTRB(24, top + 24, 24, 32),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                const HelmMark(),
                const SizedBox(width: 10),
                Text('Wheelhouse', style: WH.stern(18, color: WH.hullInk, weight: 800)),
              ]),
              const SizedBox(height: 28),
              Text('Your laptop from your phone, and your phone from your laptop', style: WH.stern(30, color: WH.hullInk, weight: 820).copyWith(height: 1.02)),
              const SizedBox(height: 14),
              Text('Open any of your devices from any other, take control, move files and copy text across. Every session is encrypted end to end.',
                  style: WH.body(15, color: WH.hullInk2)),
            ]),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(24, 28, 24, 40),
            child: AutofillGroup(
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Text(needCode ? 'Two-step sign-in' : signup ? 'Create your account' : 'Sign in', style: WH.stern(24, weight: 760)),
                const SizedBox(height: 6),
                Text(
                  needCode
                      ? 'Enter the 6-digit code from your authenticator app, or a recovery code.'
                      : signup
                          ? 'One account for all your computers and phones.'
                          : 'Sign in to reach your computers and phones.',
                  style: WH.body(15, color: WH.ink2),
                ),
                const SizedBox(height: 22),
                if (needCode) ...[
                  TextField(
                    controller: code,
                    autofocus: true,
                    keyboardType: TextInputType.number,
                    autofillHints: const [AutofillHints.oneTimeCode],
                    textAlign: TextAlign.center,
                    style: WH.stern(26, weight: 700).copyWith(letterSpacing: 6),
                    decoration: const InputDecoration(labelText: 'Code'),
                    onSubmitted: (_) => submit(),
                  ),
                ] else ...[
                  if (signup) ...[
                    TextField(controller: name, decoration: const InputDecoration(labelText: 'Your name'), autofillHints: const [AutofillHints.name]),
                    const SizedBox(height: 14),
                  ],
                  TextField(
                    controller: email,
                    keyboardType: TextInputType.emailAddress,
                    autofillHints: const [AutofillHints.email],
                    autocorrect: false,
                    decoration: const InputDecoration(labelText: 'Email'),
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: password,
                    obscureText: true,
                    autofillHints: [signup ? AutofillHints.newPassword : AutofillHints.password],
                    decoration: InputDecoration(labelText: 'Password', helperText: signup ? 'At least 10 characters. A short sentence works well.' : null),
                    onSubmitted: (_) => submit(),
                  ),
                ],
                if (error != null) ...[
                  const SizedBox(height: 12),
                  Text(error!, style: WH.body(14, color: WH.port)),
                ],
                const SizedBox(height: 20),
                FilledButton(
                  onPressed: busy ? null : submit,
                  child: busy
                      ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: WH.brassInk))
                      : Text(needCode ? 'Verify and sign in' : signup ? 'Create account' : 'Sign in'),
                ),
                const SizedBox(height: 12),
                TextButton(
                  onPressed: busy
                      ? null
                      : () => setState(() {
                            if (needCode) {
                              needCode = false;
                              code.clear();
                            } else {
                              signup = !signup;
                            }
                            error = null;
                          }),
                  child: Text(needCode ? 'Use a different account' : signup ? 'I already have an account' : 'Create an account'),
                ),
                const SizedBox(height: 24),
                Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                  _legalLink('Privacy policy', 'privacy'),
                  const SizedBox(width: 8),
                  _legalLink('Terms of use', 'terms'),
                ]),
              ]),
            ),
          ),
        ],
      ),
    );
  }

  Widget _legalLink(String label, String page) => TextButton(
        style: TextButton.styleFrom(foregroundColor: WH.ink2, textStyle: WH.body(13)),
        onPressed: () => launchUrl(Uri.parse('${AppConfig.serverUrl}/$page'), mode: LaunchMode.externalApplication),
        child: Text(label),
      );
}
