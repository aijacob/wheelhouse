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

| Part | How it works |
|---|---|
| Screen | Turning on "Let your devices open this phone" asks for screen-capture consent once (`Helper.requestCapturePermission`), then starts `HostService`, a foreground service of type `mediaProjection` with a visible notification. Capture keeps running until it's turned off. |
| Input | `RemoteInputService` is an Accessibility Service. It performs taps, long presses and swipes (`dispatchGesture`), back/home/recents (`performGlobalAction`) and typing (`ACTION_SET_TEXT` on the focused field, `ACTION_IME_ENTER`). The person turns it on in Settings > Accessibility, and the app links there. |
| Files | Browsing all storage needs "All files access" (`MANAGE_EXTERNAL_STORAGE`), asked for only when turned on. Without it the computer sees the app's own folder. |

### Google Play declarations

Wheelhouse uses the Accessibility API so the account owner can control their own phone remotely, which Play accepts for remote-control apps. Play wants an in-app prominent disclosure before the person is sent to Accessibility settings (the settings screen does this) and the Accessibility declaration form in Play Console.

Declare "All files access" as a remote file-management feature. If Play rejects it, remove the permission from `AndroidManifest.xml`; everything else keeps working with the app folder.

The foreground service needs the screen-sharing (media projection) use case declared.

## iPhone and iPad

Apple doesn't let any app inject taps into iOS, so iPhones control other devices fully but can only share their own screen for viewing. Sharing uses a ReplayKit Broadcast Upload Extension (files in `ios/BroadcastExtension/`). The Xcode target has to be added once on a Mac:

1. `cd mobile && flutter build ios --no-codesign` once, then open `ios/Runner.xcworkspace`.
2. File > New > Target > **Broadcast Upload Extension**. Name it `BroadcastExtension`, untick "Include UI Extension". Bundle ID `ae.oldport.wheelhouse.BroadcastExtension`.
3. Delete the files Xcode generated in the new group and add the ones already in `ios/BroadcastExtension/` (SampleHandler, SocketConnection, SampleUploader, DarwinNotificationCenter, Atomic, Info.plist).
4. Signing & Capabilities: add **App Groups** with `group.ae.oldport.wheelhouse` to both `Runner` and `BroadcastExtension` (entitlements files are included). Set the extension's deployment target to the same iOS version as Runner.
5. Build. In the app, turning on sharing shows the system broadcast sheet; choose Wheelhouse and Start Broadcast.

`Runner/Info.plist` already carries `RTCAppGroupIdentifier` and `RTCScreenSharingExtension`, which flutter_webrtc reads to find the extension, and file sharing keys so received files show in the Files app.

Building for the App Store needs a Mac with Xcode, or a cloud Mac service (Codemagic, Bitrise, GitHub Actions macOS runners).
