import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/app_state.dart';
import '../core/config.dart';
import '../core/models.dart';
import '../core/purchases.dart';
import 'theme.dart';

/// Plans bought with Apple's or Google's purchase sheet. Shows the store's
/// own localized prices, never hardcoded ones.
class PlansScreen extends StatefulWidget {
  const PlansScreen({super.key, required this.app});
  final AppState app;

  @override
  State<PlansScreen> createState() => _PlansScreenState();
}

class _PlansScreenState extends State<PlansScreen> {
  final store = Purchases.instance;
  String interval = 'yearly';

  @override
  void initState() {
    super.initState();
    store.addListener(_changed);
    store.message = null;
    store.loadOffers();
  }

  @override
  void dispose() {
    store.removeListener(_changed);
    super.dispose();
  }

  void _changed() => mounted ? setState(() {}) : null;

  User? get user => widget.app.api.user;

  static const _limits = {
    'plus': '10 devices, 3 sessions at a time, no session time limit. Personal use.',
    'pro': '50 devices, 10 sessions at a time, no session time limit. Business use and priority support.',
  };

  String _period(StoreOffer o) => o.interval == 'yearly' ? 'a year' : 'a month';
  String _date(int ms) {
    final d = DateTime.fromMillisecondsSinceEpoch(ms);
    const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return '${d.day} ${m[d.month - 1]} ${d.year}';
  }

  @override
  Widget build(BuildContext context) {
    final u = user;
    final plan = u?.plan ?? Plan.free;
    final thisStore = store.isApple ? 'apple' : 'google';
    // Billed somewhere else: changing it here would charge twice.
    final elsewhere = plan.id != 'free' && plan.source != null && plan.source != thisStore;
    final shown = store.offers.where((o) => o.interval == interval).toList();

    return Scaffold(
      appBar: AppBar(title: const Text('Plans')),
      body: ListView(padding: const EdgeInsets.fromLTRB(20, 8, 20, 32), children: [
        Text('No ads on any plan.', style: WH.body(15, color: WH.ink2)),
        const SizedBox(height: 4),
        Text('You’re on ${plan.name}: ${plan.summary}.', style: WH.body(15)),
        if (plan.cancelsAt != null)
          Text('It ends on ${_date(plan.cancelsAt!)}.', style: WH.body(14, color: WH.ink2))
        else if (plan.renewsAt != null)
          Text('Renews on ${_date(plan.renewsAt!)}.', style: WH.body(14, color: WH.ink2)),
        const SizedBox(height: 20),
        if (elsewhere)
          Text(
            plan.source == 'paddle'
                ? 'Your subscription was bought outside this app, so it’s changed or cancelled where you bought it.'
                : 'Your subscription is billed through ${plan.source == 'apple' ? 'the App Store' : 'Google Play'} on another device. Change or cancel it there.',
            style: WH.body(15),
          )
        else ...[
          SegmentedButton<String>(
            segments: const [
              ButtonSegment(value: 'monthly', label: Text('Monthly')),
              ButtonSegment(value: 'yearly', label: Text('Yearly')),
            ],
            selected: {interval},
            onSelectionChanged: (v) => setState(() => interval = v.first),
          ),
          const SizedBox(height: 16),
          if (store.loading)
            const Padding(padding: EdgeInsets.all(24), child: Center(child: CircularProgressIndicator()))
          else if (!store.available)
            Text('Purchases aren’t available on this device right now.', style: WH.body(15, color: WH.ink2))
          else
            for (final o in shown) _planTile(o, plan),
          const SizedBox(height: 8),
          Row(children: [
            TextButton(onPressed: store.busy || u == null ? null : () => store.restore(u), child: const Text('Restore purchases')),
            if (plan.source == thisStore)
              TextButton(onPressed: () => launchUrl(store.manageUrl, mode: LaunchMode.externalApplication), child: const Text('Manage subscription')),
          ]),
        ],
        if (store.message != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(store.message!, style: WH.body(14, color: store.messageIsError ? WH.port : WH.ink2)),
          ),
        const SizedBox(height: 24),
        Text(
          store.isApple
              ? 'Payment is charged to your Apple ID when you confirm. Subscriptions renew automatically at the price shown unless you cancel at least 24 hours before the end of the period. Manage or cancel them in Settings, your name, Subscriptions.'
              : 'Payment is charged to your Google account when you confirm. Subscriptions renew automatically at the price shown until you cancel. Manage or cancel them in the Play Store app under Payments and subscriptions.',
          style: WH.body(13, color: WH.ink2),
        ),
        Row(children: [
          TextButton(onPressed: () => _open('terms'), child: const Text('Terms of use')),
          TextButton(onPressed: () => _open('privacy'), child: const Text('Privacy policy')),
        ]),
      ]),
    );
  }

  Widget _planTile(StoreOffer o, Plan current) {
    final isCurrent = current.product == o.details.id && current.source == (store.isApple ? 'apple' : 'google');
    final name = o.plan == 'pro' ? 'Pro' : 'Plus';
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        border: Border.all(color: isCurrent ? WH.brass : WH.rule),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(crossAxisAlignment: CrossAxisAlignment.baseline, textBaseline: TextBaseline.alphabetic, children: [
          Text(name, style: WH.stern(20)),
          const Spacer(),
          Text(o.details.price, style: WH.stern(18, weight: 760)),
          const SizedBox(width: 6),
          Text(_period(o), style: WH.body(13, color: WH.ink2)),
        ]),
        const SizedBox(height: 6),
        Text(_limits[o.plan] ?? '', style: WH.body(14, color: WH.ink2)),
        const SizedBox(height: 12),
        SizedBox(
          width: double.infinity,
          child: isCurrent
              ? const OutlinedButton(onPressed: null, child: Text('Your current plan'))
              : FilledButton(
                  onPressed: store.busy || user == null ? null : () => store.buy(o, user!),
                  child: Text(current.id == 'free' ? 'Subscribe to $name' : 'Switch to $name, ${o.interval}'),
                ),
        ),
      ]),
    );
  }

  void _open(String page) => launchUrl(Uri.parse('${AppConfig.serverUrl}/$page'), mode: LaunchMode.externalApplication);
}
