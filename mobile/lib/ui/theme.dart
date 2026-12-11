import 'package:material_ui/material_ui.dart';

/// Same palette and type as the web app (web/styles.css): chart paper,
/// brass fittings, navigation lights for status, wide "stern" lettering.
class WH {
  static const chart = Color(0xFFE6ECEA);
  static const deck = Color(0xFFF5F8F7);
  static const deck2 = Color(0xFFEDF2F0);
  static const ink = Color(0xFF132023);
  static const ink2 = Color(0xFF4C5D61);
  static const rule = Color(0xFFC6D1CE);
  static const brass = Color(0xFF8A5F22);
  static const brassInk = Color(0xFFFFF9EE);
  static const brassSoft = Color(0xFFEFE2C8);
  static const starboard = Color(0xFF16775B);
  static const masthead = Color(0xFFB87A12);
  static const port = Color(0xFFAD372A);
  static const hull = Color(0xFF16232A);
  static const hull2 = Color(0xFF1F2F36);
  static const hullInk = Color(0xFFDDE7E8);
  static const hullInk2 = Color(0xFF93A6AB);

  static const family = 'Archivo';

  /// Wide heavy lettering for device names and headings.
  static TextStyle stern(double size, {Color color = ink, double weight = 790}) => TextStyle(
        fontFamily: family,
        fontSize: size,
        height: 1.1,
        // Tight tracking only at display sizes.
        letterSpacing: size >= 24 ? -0.01 * size : 0,
        color: color,
        fontVariations: [FontVariation('wdth', 125), FontVariation('wght', weight)],
      );

  static TextStyle body(double size, {Color color = ink, double weight = 400}) => TextStyle(
        fontFamily: family,
        fontSize: size,
        height: 1.45,
        color: color,
        fontVariations: [FontVariation('wdth', 100), FontVariation('wght', weight)],
      );

  static ThemeData theme() {
    final scheme = ColorScheme.fromSeed(seedColor: brass, brightness: Brightness.light).copyWith(
      primary: brass,
      onPrimary: brassInk,
      surface: chart,
      onSurface: ink,
      error: port,
    );
    return ThemeData(
      useMaterial3: true,
      colorScheme: scheme,
      scaffoldBackgroundColor: chart,
      fontFamily: family,
      appBarTheme: AppBarTheme(
        backgroundColor: chart,
        foregroundColor: ink,
        elevation: 0,
        scrolledUnderElevation: 0,
        titleTextStyle: stern(18),
        shape: const Border(bottom: BorderSide(color: rule)),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: brass,
          foregroundColor: brassInk,
          minimumSize: const Size(64, 46),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
          textStyle: body(15, weight: 620),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: ink,
          minimumSize: const Size(64, 46),
          side: const BorderSide(color: rule),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
          textStyle: body(15, weight: 600),
        ),
      ),
      textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(foregroundColor: brass, textStyle: body(15, weight: 600))),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: deck,
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: const BorderSide(color: rule)),
        enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: const BorderSide(color: rule)),
        focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: const BorderSide(color: Color(0xFF2A6FD6), width: 2)),
        labelStyle: body(15, color: ink2),
      ),
      dividerTheme: const DividerThemeData(color: rule, space: 1, thickness: 1),
      switchTheme: SwitchThemeData(
        thumbColor: WidgetStateProperty.all(Colors.white),
        trackColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? starboard : rule),
        trackOutlineColor: WidgetStateProperty.all(Colors.transparent),
      ),
      snackBarTheme: SnackBarThemeData(
        backgroundColor: hull,
        contentTextStyle: body(14, color: hullInk),
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: deck,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
        titleTextStyle: stern(20, weight: 760),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: deck,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(14))),
      ),
    );
  }
}

/// Navigation-light status dot.
class StatusLight extends StatelessWidget {
  const StatusLight(this.kind, {super.key});
  final String kind; // on | wait | off | stop
  @override
  Widget build(BuildContext context) {
    final color = switch (kind) { 'on' => WH.starboard, 'wait' => WH.masthead, 'stop' => WH.port, _ => WH.ink2 };
    final filled = kind != 'off';
    return Container(
      width: 10,
      height: 10,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: filled ? color : Colors.transparent,
        border: Border.all(color: color, width: 2),
        boxShadow: filled ? [BoxShadow(color: color.withValues(alpha: 0.25), spreadRadius: 3)] : null,
      ),
    );
  }
}

/// The ship's-wheel mark used in the wordmark (same drawing as the web icon).
class HelmMark extends StatelessWidget {
  const HelmMark({super.key, this.size = 26, this.color = const Color(0xFFD6A85C)});
  final double size;
  final Color color;
  @override
  Widget build(BuildContext context) => CustomPaint(size: Size.square(size), painter: _HelmPainter(color));
}

class _HelmPainter extends CustomPainter {
  _HelmPainter(this.color);
  final Color color;
  @override
  void paint(Canvas canvas, Size s) {
    final k = s.width / 24;
    final p = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.9 * k
      ..strokeCap = StrokeCap.round;
    final c = Offset(12 * k, 12 * k);
    canvas.drawCircle(c, 6.5 * k, p);
    canvas.drawCircle(c, 2 * k, p);
    for (final seg in const [
      [12.0, 1.5, 12.0, 5.5], [12.0, 18.5, 12.0, 22.5], [1.5, 12.0, 5.5, 12.0], [18.5, 12.0, 22.5, 12.0],
      [4.6, 4.6, 7.4, 7.4], [16.6, 16.6, 19.4, 19.4], [4.6, 19.4, 7.4, 16.6], [16.6, 7.4, 19.4, 4.6],
    ]) {
      canvas.drawLine(Offset(seg[0] * k, seg[1] * k), Offset(seg[2] * k, seg[3] * k), p);
    }
  }

  @override
  bool shouldRepaint(_HelmPainter old) => old.color != color;
}

IconData platformIcon(String p) => switch (p) {
      'windows' || 'linux' => Icons.desktop_windows_outlined,
      'macos' => Icons.laptop_mac_outlined,
      'android' => Icons.phone_android_outlined,
      'ios' => Icons.phone_iphone_outlined,
      _ => Icons.language,
    };

void showMessage(BuildContext context, String text) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));
}

/// The 8-digit approval code, lettered large.
class PairCode extends StatelessWidget {
  const PairCode(this.code, {super.key});
  final String code;
  @override
  Widget build(BuildContext context) => Container(
        width: double.infinity,
        padding: const EdgeInsets.symmetric(vertical: 16),
        margin: const EdgeInsets.symmetric(vertical: 8),
        decoration: const BoxDecoration(border: Border.symmetric(horizontal: BorderSide(color: WH.rule))),
        child: Text(code, textAlign: TextAlign.center, style: WH.stern(36, weight: 820).copyWith(letterSpacing: 3, fontFeatures: const [FontFeature.tabularFigures()])),
      );
}
