# Mobile app (Flutter)

```bash
cd mobile
flutter pub get
flutter run --dart-define=WHEELHOUSE_SERVER=https://wheelhouse.oldport.ae
```

## Android

Release build:

```bash
flutter build appbundle --release --dart-define=WHEELHOUSE_SERVER=https://wheelhouse.oldport.ae
```

Add your upload key in `android/app/build.gradle.kts` (`signingConfigs`) before publishing; the template signs release builds with the debug key.

How hosting works on Android:

- **Screen**: turning on "Let your devices open this phone" asks for screen-capture consent once (`Helper.requestCapturePermission`), then starts `HostService`, a foreground service of type `mediaProjection` with a visible notification, and keeps the capture running until it's turned off.
- **Input**: `RemoteInputService` is an Accessibility Service that performs taps, long presses, swipes (`dispatchGesture`), back/home/recents (`performGlobalAction`) and typing (`ACTION_SET_TEXT` on the focused field, `ACTION_IME_ENTER`). The person turns it on in Settings > Accessibility; the app links there.
- **Files**: full storage browsing needs "All files access" (`MANAGE_EXTERNAL_STORAGE`), asked for only when turned on. Without it the computer sees the app's own folder.

### Google Play declarations

- **Accessibility API**: Wheelhouse uses it to let the account owner control their own phone remotely. Play requires the in-app prominent disclosure (the settings screen explains it before sending the person to Accessibility settings) and the Accessibility declaration form in Play Console. Remote-control apps are an accepted use.
- **All files access**: declare it as a remote file-management feature. If Play rejects it, remove the permission from `AndroidManifest.xml`; everything else keeps working with the app folder.
- **Foreground service (media projection)**: declare the screen-sharing use case.

## iPhone and iPad

Apple doesn't let any app inject taps into iOS, so iPhones control other devices fully but can only share their own screen for viewing. Sharing uses a ReplayKit Broadcast Upload Extension (files in `ios/BroadcastExtension/`). The Xcode target has to be added once on a Mac:

1. `cd mobile && flutter build ios --no-codesign` once, then open `ios/Runner.xcworkspace`.
2. File > New > Target > **Broadcast Upload Extension**. Name it `BroadcastExtension`, untick "Include UI Extension". Bundle ID `ae.oldport.wheelhouse.BroadcastExtension`.
3. Delete the files Xcode generated in the new group and add the ones already in `ios/BroadcastExtension/` (SampleHandler, SocketConnection, SampleUploader, DarwinNotificationCenter, Atomic, Info.plist).
4. Signing & Capabilities: add **App Groups** with `group.ae.oldport.wheelhouse` to both `Runner` and `BroadcastExtension` (entitlements files are included). Set the extension's deployment target to the same iOS version as Runner.
5. Build. In the app, turning on sharing shows the system broadcast sheet; choose Wheelhouse and Start Broadcast.

`Runner/Info.plist` already carries `RTCAppGroupIdentifier` and `RTCScreenSharingExtension`, which flutter_webrtc reads to find the extension, and file sharing keys so received files show in the Files app.

Building for the App Store needs a Mac with Xcode, or a cloud Mac service (Codemagic, Bitrise, GitHub Actions macOS runners).
