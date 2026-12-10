/// Build-time configuration. Override the server with
///   flutter run --dart-define=WHEELHOUSE_SERVER=https://your.server
class AppConfig {
  static const serverUrl = String.fromEnvironment('WHEELHOUSE_SERVER', defaultValue: 'https://wheelhouse.oldport.ae');
}
