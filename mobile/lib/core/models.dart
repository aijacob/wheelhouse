class Caps {
  Caps({required this.host, required this.control, required this.input, this.clipboard = false, this.files = false, this.apps = false});
  final bool host;
  final bool control;
  final String input; // desktop | touch | none
  final bool clipboard;
  final bool files;
  final bool apps;

  factory Caps.fromJson(Map<String, dynamic> j) => Caps(
        host: j['host'] == true,
        control: j['control'] != false,
        input: (j['input'] as String?) ?? 'none',
        clipboard: j['clipboard'] == true,
        files: j['files'] == true,
        apps: j['apps'] == true,
      );
  Map<String, dynamic> toJson() =>
      {'host': host, 'control': control, 'input': input, 'clipboard': clipboard, 'files': files, 'apps': apps};
}

class Device {
  Device({
    required this.id,
    required this.name,
    required this.platform,
    required this.caps,
    required this.publicKey,
    required this.trusted,
    this.endorsedBy,
    this.endorsement,
    this.requireApproval = false,
    this.allowControl = true,
    this.online = false,
    this.lastSeenAt,
    this.createdAt,
    this.revoked = false,
    this.recoveryUntil,
  });

  final String id;
  String name;
  final String platform;
  final Caps caps;
  final String publicKey;
  final bool trusted;
  final String? endorsedBy;
  final String? endorsement;
  final bool requireApproval;
  final bool allowControl;
  bool online;
  int? lastSeenAt;
  final int? createdAt;
  final bool revoked;
  final int? recoveryUntil;

  bool get viewOnly => caps.host && caps.input == 'none';

  factory Device.fromJson(Map<String, dynamic> j, {bool revoked = false}) => Device(
        id: j['id'] as String,
        name: (j['name'] as String?) ?? 'Device',
        platform: (j['platform'] as String?) ?? 'web',
        caps: Caps.fromJson((j['caps'] as Map?)?.cast<String, dynamic>() ?? {}),
        publicKey: j['publicKey'] as String,
        trusted: j['trusted'] == true,
        endorsedBy: j['endorsedBy'] as String?,
        endorsement: j['endorsement'] as String?,
        requireApproval: j['requireApproval'] == true,
        allowControl: j['allowControl'] != false,
        online: j['online'] == true,
        lastSeenAt: j['lastSeenAt'] as int?,
        createdAt: j['createdAt'] as int?,
        revoked: revoked,
        recoveryUntil: j['recoveryUntil'] as int?,
      );
}

class Roster {
  Roster(this.devices, this.revokedKeys);
  final List<Device> devices;
  final List<Device> revokedKeys;

  factory Roster.fromJson(Map<String, dynamic> j) => Roster(
        ((j['devices'] as List?) ?? []).map((d) => Device.fromJson((d as Map).cast<String, dynamic>())).toList(),
        ((j['revokedKeys'] as List?) ?? []).map((d) => Device.fromJson((d as Map).cast<String, dynamic>(), revoked: true)).toList(),
      );
  static Roster empty() => Roster([], []);
}

class User {
  User({required this.id, required this.email, required this.name, required this.twoFactor, Plan? plan}) : plan = plan ?? Plan.free;
  final String id;
  final String email;
  final String name;
  final bool twoFactor;
  final Plan plan;
  factory User.fromJson(Map<String, dynamic> j) => User(
        id: j['id'] as String,
        email: j['email'] as String,
        name: (j['name'] as String?) ?? '',
        twoFactor: j['twoFactor'] == true,
        plan: j['plan'] is Map ? Plan.fromJson((j['plan'] as Map).cast<String, dynamic>()) : null,
      );
  Map<String, dynamic> toJson() => {'id': id, 'email': email, 'name': name, 'twoFactor': twoFactor, 'plan': plan.toJson()};
}

/// The account's plan and its limits, as the server reports them.
class Plan {
  const Plan({required this.id, required this.name, required this.devices, required this.sessions, this.sessionMinutes, this.source, this.product, this.renewsAt, this.cancelsAt});
  final String id;
  final String name;
  final int devices;
  final int sessions;
  final int? sessionMinutes;

  /// Where a paid plan is billed: 'paddle' (website), 'apple', 'google', or
  /// null when the server grants it.
  final String? source;
  final String? product;
  final int? renewsAt;
  final int? cancelsAt;
  static const free = Plan(id: 'free', name: 'Free', devices: 3, sessions: 1, sessionMinutes: 60);
  factory Plan.fromJson(Map<String, dynamic> j) {
    final l = (j['limits'] as Map?)?.cast<String, dynamic>() ?? const {};
    return Plan(
      id: (j['id'] as String?) ?? 'free',
      name: (j['name'] as String?) ?? 'Free',
      devices: (l['devices'] as num?)?.toInt() ?? 3,
      sessions: (l['sessions'] as num?)?.toInt() ?? 1,
      sessionMinutes: (l['sessionMinutes'] as num?)?.toInt(),
      source: j['source'] as String?,
      product: j['product'] as String?,
      renewsAt: (j['renewsAt'] as num?)?.toInt(),
      cancelsAt: (j['cancelsAt'] as num?)?.toInt(),
    );
  }
  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'limits': {'devices': devices, 'sessions': sessions, 'sessionMinutes': sessionMinutes},
        'source': source,
        'product': product,
        'renewsAt': renewsAt,
        'cancelsAt': cancelsAt,
      };

  String get summary => [
        '$devices devices',
        sessions == 1 ? 'one session at a time' : '$sessions sessions at a time',
        sessionMinutes != null ? 'sessions up to $sessionMinutes minutes' : 'no session time limit',
      ].join(', ');
}

String platformName(String p) => const {
      'windows': 'Windows',
      'macos': 'macOS',
      'linux': 'Linux',
      'android': 'Android',
      'ios': 'iPhone / iPad',
      'web': 'Web browser',
    }[p] ??
    p;

String timeAgo(int? ms) {
  if (ms == null) return 'never';
  final s = (DateTime.now().millisecondsSinceEpoch - ms) ~/ 1000;
  if (s < 45) return 'just now';
  final m = (s / 60).round();
  if (m < 60) return '$m min ago';
  final h = (m / 60).round();
  if (h < 24) return '$h h ago';
  final d = (h / 24).round();
  return '$d d ago';
}
