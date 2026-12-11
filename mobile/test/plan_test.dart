import 'package:flutter_test/flutter_test.dart';
import 'package:wheelhouse/core/models.dart';
import 'package:wheelhouse/core/purchases.dart';

void main() {
  test('a user without plan data is on Free', () {
    final u = User.fromJson({'id': 'u1', 'email': 'a@b.c', 'name': 'A'});
    expect(u.plan.id, 'free');
    expect(u.plan.summary, '3 devices, one session at a time, sessions up to 60 minutes');
  });

  test('plan from the server, including where it is billed', () {
    final u = User.fromJson({
      'id': 'u1', 'email': 'a@b.c', 'name': 'A',
      'plan': {'id': 'pro', 'name': 'Pro', 'limits': {'devices': 50, 'sessions': 10, 'sessionMinutes': null},
               'source': 'apple', 'product': 'wheelhouse.pro.yearly', 'renewsAt': 1800000000000},
    });
    expect(u.plan.source, 'apple');
    expect(u.plan.product, 'wheelhouse.pro.yearly');
    expect(u.plan.summary, '50 devices, 10 sessions at a time, no session time limit');
    expect(User.fromJson(u.toJson()).plan.renewsAt, 1800000000000);
  });

  test('store product ids match the server', () {
    expect(storeProducts.keys, ['wheelhouse.plus.monthly', 'wheelhouse.plus.yearly', 'wheelhouse.pro.monthly', 'wheelhouse.pro.yearly']);
  });
}
