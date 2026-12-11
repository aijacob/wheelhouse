import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/billing_client_wrappers.dart' show ReplacementMode;
import 'package:in_app_purchase_android/in_app_purchase_android.dart';

import 'api.dart';
import 'models.dart';

/// Product IDs, the same in App Store Connect and the Play Console
/// (server/src/plans.js has the same list).
const storeProducts = {
  'wheelhouse.plus.monthly': ('plus', 'monthly'),
  'wheelhouse.plus.yearly': ('plus', 'yearly'),
  'wheelhouse.pro.monthly': ('pro', 'monthly'),
  'wheelhouse.pro.yearly': ('pro', 'yearly'),
};
const _rank = {'free': 0, 'plus': 1, 'pro': 2};

class StoreOffer {
  StoreOffer(this.details, this.plan, this.interval);
  final ProductDetails details;
  final String plan;
  final String interval;
}

/// Subscriptions bought with Apple's or Google's own purchase sheet.
///
/// Every purchase is tagged with the Wheelhouse user id, then sent to the
/// server, which checks it with Apple or Google before changing the plan.
/// A purchase is only finished (acknowledged) once the server has it, so a
/// network failure means the store hands it to us again on the next launch.
class Purchases extends ChangeNotifier {
  Purchases._();
  static final instance = Purchases._();

  final _iap = InAppPurchase.instance;
  final _api = Api.instance;
  StreamSubscription<List<PurchaseDetails>>? _sub;

  bool available = false;
  bool loading = false;
  bool busy = false;
  List<StoreOffer> offers = [];

  /// Last outcome to show the person (null when there's nothing to say).
  String? message;
  bool messageIsError = false;

  /// Called after the server confirms a purchase, with the updated user.
  void Function(User user)? onPlanChanged;

  bool get isApple => Platform.isIOS;
  String get storeName => isApple ? 'the App Store' : 'Google Play';

  /// Start listening as early as possible: Apple and Google deliver
  /// unfinished purchases (renewals, interrupted payments) at launch.
  void start() {
    _sub ??= _iap.purchaseStream.listen(_onPurchases, onError: (Object e) => _say('The store reported a problem: $e', error: true));
  }

  Future<void> loadOffers() async {
    loading = true;
    notifyListeners();
    try {
      available = await _iap.isAvailable();
      if (!available) {
        offers = [];
        return;
      }
      final r = await _iap.queryProductDetails(storeProducts.keys.toSet());
      final seen = <String>{};
      offers = [
        for (final d in r.productDetails)
          if (storeProducts.containsKey(d.id) && seen.add(d.id)) StoreOffer(d, storeProducts[d.id]!.$1, storeProducts[d.id]!.$2),
      ]..sort((a, b) => '${a.plan}${a.interval}'.compareTo('${b.plan}${b.interval}'));
      if (offers.isEmpty) _say('Plans aren’t available in $storeName right now. Try again later.', error: true);
    } catch (e) {
      _say('Couldn’t load plans from $storeName.', error: true);
    } finally {
      loading = false;
      notifyListeners();
    }
  }

  Future<void> buy(StoreOffer offer, User user) async {
    if (busy) return;
    busy = true;
    message = null;
    notifyListeners();
    try {
      PurchaseParam param = PurchaseParam(productDetails: offer.details, applicationUserName: user.id);
      // Android: switching plans replaces the old purchase, otherwise Google
      // would bill both. (Apple handles this inside the subscription group.)
      if (Platform.isAndroid && user.plan.source == 'google') {
        final old = await _currentGooglePurchase();
        if (old != null && old.productID != offer.details.id) {
          final up = (_rank[offer.plan] ?? 0) - (_rank[user.plan.id] ?? 0);
          param = GooglePlayPurchaseParam(
            productDetails: offer.details,
            applicationUserName: user.id,
            changeSubscriptionParam: ChangeSubscriptionParam(
              oldPurchaseDetails: old,
              replacementMode: up > 0
                  ? ReplacementMode.chargeProratedPrice // more devices now, pay the difference
                  : up < 0
                      ? ReplacementMode.deferred // keep what you paid for until renewal
                      : ReplacementMode.withTimeProration, // same plan, other billing period
            ),
          );
        }
      }
      final started = await _iap.buyNonConsumable(purchaseParam: param);
      if (!started) {
        busy = false;
        notifyListeners();
      }
    } catch (e) {
      busy = false;
      _say('The purchase didn’t start. Try again.', error: true);
    }
  }

  Future<void> restore(User user) async {
    busy = true;
    _say('Checking $storeName for your purchases…');
    try {
      await _iap.restorePurchases(applicationUserName: user.id);
    } catch (_) {
      _say('Couldn’t reach $storeName. Try again.', error: true);
    }
    // Restored purchases arrive on the stream; if there are none, stop here.
    Future.delayed(const Duration(seconds: 8), () {
      if (busy) {
        busy = false;
        if (message == 'Checking $storeName for your purchases…') _say('No Wheelhouse subscription found in $storeName.');
        notifyListeners();
      }
    });
  }

  Future<GooglePlayPurchaseDetails?> _currentGooglePurchase() async {
    final add = _iap.getPlatformAddition<InAppPurchaseAndroidPlatformAddition>();
    final r = await add.queryPastPurchases();
    for (final p in r.pastPurchases) {
      if (storeProducts.containsKey(p.productID)) return p;
    }
    return null;
  }

  Future<void> _onPurchases(List<PurchaseDetails> list) async {
    for (final p in list) {
      if (!storeProducts.containsKey(p.productID)) continue;
      switch (p.status) {
        case PurchaseStatus.pending:
          _say('Waiting for $storeName to confirm the payment…');
          continue; // finished later, when it's paid
        case PurchaseStatus.canceled:
          busy = false;
          message = null;
          notifyListeners();
        case PurchaseStatus.error:
          busy = false;
          _say(p.error?.message ?? 'The purchase didn’t go through.', error: true);
        case PurchaseStatus.purchased:
        case PurchaseStatus.restored:
          final ok = await _sendToServer(p);
          if (!ok) continue; // leave it unfinished so it's retried
      }
      if (p.pendingCompletePurchase) {
        try {
          await _iap.completePurchase(p);
        } catch (_) {}
      }
    }
  }

  /// True when the purchase can be finished: the server recorded it, or it
  /// belongs to another account (finishing it doesn't change that).
  Future<bool> _sendToServer(PurchaseDetails p) async {
    if (!_api.signedIn) return false;
    try {
      final r = await _api.post('/billing/store/verify', isApple
          ? {'store': 'apple', 'transactionId': p.purchaseID}
          : {'store': 'google', 'purchaseToken': p.verificationData.serverVerificationData});
      final user = (r['user'] as Map).cast<String, dynamic>();
      await _api.setUser(user);
      final u = User.fromJson(user);
      onPlanChanged?.call(u);
      busy = false;
      _say(u.plan.id == 'free' ? 'That subscription has ended.' : 'You’re on ${u.plan.name}. Thank you.');
      return true;
    } on ApiError catch (e) {
      busy = false;
      _say(e.message, error: true);
      return e.code == 'purchase_in_use' || e.code == 'unknown_product';
    } catch (_) {
      busy = false;
      _say('Couldn’t confirm the purchase with the Wheelhouse server. It will be checked again next time you open the app.', error: true);
      return false;
    }
  }

  void _say(String text, {bool error = false}) {
    message = text;
    messageIsError = error;
    notifyListeners();
  }

  /// Where to change or cancel a store subscription.
  Uri get manageUrl => isApple
      ? Uri.parse('https://apps.apple.com/account/subscriptions')
      : Uri.parse('https://play.google.com/store/account/subscriptions?package=ae.oldport.wheelhouse');
}
