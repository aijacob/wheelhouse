import 'package:material_ui/material_ui.dart';

import 'core/app_state.dart';
import 'ui/auth_screen.dart';
import 'ui/devices_screen.dart';
import 'ui/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const WheelhouseApp());
}

class WheelhouseApp extends StatefulWidget {
  const WheelhouseApp({super.key});
  @override
  State<WheelhouseApp> createState() => _WheelhouseAppState();
}

class _WheelhouseAppState extends State<WheelhouseApp> with WidgetsBindingObserver {
  final app = AppState();
  late final Future<void> _boot = app.boot();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    app.addListener(() => setState(() {}));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) app.nudge();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Wheelhouse',
      debugShowCheckedModeBanner: false,
      theme: WH.theme(),
      home: FutureBuilder<void>(
        future: _boot,
        builder: (context, snap) {
          if (snap.connectionState != ConnectionState.done) {
            return const Scaffold(backgroundColor: WH.hull, body: Center(child: HelmMark(size: 56)));
          }
          if (snap.hasError) {
            return Scaffold(body: Center(child: Padding(padding: const EdgeInsets.all(24), child: Text('Wheelhouse couldn’t start: ${snap.error}'))));
          }
          return app.api.signedIn ? DevicesScreen(app: app) : AuthScreen(app: app);
        },
      ),
    );
  }
}
