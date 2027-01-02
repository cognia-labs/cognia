# iOS Platform Bootstrap

## Status

The Capacitor 8 iOS project is committed under `mobile/ios/`. It targets iOS
16.0 and uses CocoaPods. Native builds require macOS with Xcode 26+.
Installing on a physical device or distributing an IPA also requires Apple
signing credentials; simulator builds do not.

## Daily workflow

```bash
# From the repository root
pnpm install
pnpm mobile:sync:ios
pnpm mobile:open:ios
```

`mobile:sync:ios` prepares browser resources, builds a fresh mobile static
export, and runs the deterministic native configurator before Capacitor sync.
It forces offline mode even when the shell previously used a live development
server. Desktop sidecars are not part of this build. The configurator maintains:

- iOS 16.0 deployment targets in the Podfile and Xcode project
- camera, photo library, microphone, Face ID, location, and local-network
  usage descriptions, including `en` and `zh-Hans` localization
- `_cognia._tcp` Bonjour discovery
- the `cognia://` URL scheme
- local-network-only App Transport Security access
- `remote-notification` and `fetch` background modes
- the Cognia app icon and deep-navy launch screen assets

Run `pnpm -F mobile patch:ios` to reapply only those native settings without
building or syncing the web application.

On a disk-constrained Mac, use
`COGNIA_DISABLE_WEBPACK_CACHE=1 pnpm mobile:sync:ios` to avoid writing the large
persistent webpack cache. This changes build caching only, not the app bundle.

## Regenerating the project

Use the checked-in `mobile/ios/` project for builds. Capacitor cannot regenerate
the custom Swift plugins or the CogniaShare target. To generate a base scaffold
in a separate checkout before reapplying those changes:

```bash
pnpm -F mobile add:ios
```

The command deliberately selects CocoaPods instead of Swift Package Manager:
`@capacitor-mlkit/barcode-scanning`, `capacitor-voice-recorder`, and
`capacitor-zeroconf` currently need CocoaPods integration. It then applies the
native configuration and synchronizes all Capacitor plugins.

## Apple Developer (one-time)

Required to ship to TestFlight / App Store:

1. Enroll an Apple Developer account ($99/year)
2. Create an App ID `com.cognia.mobile` with capabilities:
   - Push Notifications
   - Associated Domains for `applinks:share.cognia.cn`
   - App Groups for `group.com.cognia.mobile.share`
   - Keychain Sharing (for SecureStorage)
3. Generate an APNs Auth Key (`.p8`) and store securely (referenced by the
   companion server when sending pushes via `lib/push/push-notifications.ts`)
4. Register the extension App ID `com.cognia.mobile.share`. Add the same
   `group.com.cognia.mobile.share` App Group to both App IDs.
5. Generate development and distribution profiles for both targets after
   enabling the capabilities. Select the same team for App and CogniaShare
   under Signing & Capabilities.

### Universal Links and system shares

Set the share site's Cloudflare Pages runtime variable `SHARE_IOS_APPLICATION_ID`
to the signed main app's `application-identifier` (the App ID prefix followed by
`.com.cognia.mobile`). Use the value in the main provisioning profile. The
team ID can differ from the prefix. Redeploy the share Pages export with
`public/_worker.js`. The endpoint returns 404 until the variable is configured.

Check `https://share.cognia.cn/.well-known/apple-app-site-association` for a
direct 200 JSON response. Its [Apple association details](https://developer.apple.com/documentation/bundleresources/applinks/details-swift.dictionary)
must contain the signed app ID and only `/pair`, `/pair/`, `/share/view`
and `/share/view/`. The app forwards web browsing activities to Capacitor.
Verify both links by tapping them in Notes after installing the signed app.

Share text, a link, and a file from another app to Cognia. Open Cognia both
from a cold start and from the background. The share should appear for the
user to choose a conversation. Confirm that cancel removes it, and that a
failed draft write leaves it available on the next launch.

## Native verification

On Apple Silicon, install the **universal** iOS simulator runtime: ML Kit's
current binary requires an `x86_64` simulator app, but the simulator OS and
WebKit should boot as `arm64`. These are separate architecture choices.
For Xcode 26.6 / iOS 26.5, booting the entire simulator with `--arch=x86_64`
can crash `com.apple.WebKit.GPU` in Rosetta with `load commands too large`.
The same app runs in an `arm64`-booted universal simulator.

```bash
xcodebuild -downloadPlatform iOS -buildVersion 26.5 -architectureVariant universal
xcrun simctl list devices available
# Use the desired device UUID from the list. Shut it down first if it was
# previously booted in x86_64 mode; this preserves its installed apps/data.
xcrun simctl shutdown <device-uuid>
xcrun simctl boot <device-uuid> --arch=arm64
xcrun simctl bootstatus <device-uuid> -b
```

Keep that simulator running when launching Cognia. Do not exclude `arm64`
from device builds or disable WebKit GPU rendering to work around this
simulator-only loader failure.

Simulator builds need local ad-hoc signing even though they do not need an
Apple Developer certificate. Do **not** pass `CODE_SIGNING_ALLOWED=NO` when
building an app to run: that removes the application identity required by
Keychain, so pairing can register on the desktop and then fail to save its
private key with `errSecMissingEntitlement` (`-34018`). Keep signing enabled:

```bash
xcodebuild -workspace mobile/ios/App/App.xcworkspace -scheme App \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  ARCHS=x86_64 ONLY_ACTIVE_ARCH=YES \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- build
```

After building, verify the simulator `App.app` with
`codesign --verify --deep --strict <path-to-App.app>`. Xcode also emits
`App.app-Simulated.xcent` under the app target's build intermediates; verify
that it includes `application-identifier` (the simulator can use
`FAKETEAMID.com.cognia.mobile`). These simulated entitlements are embedded
separately from the ad-hoc signature. Then install without uninstalling the
previous app, preserving local data. An unsigned device
archive is useful for compile verification only; it cannot validate Keychain
or end-to-end pairing.

```bash
sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer
pnpm mobile:sync:ios
pnpm mobile:open:ios
# In Xcode, select an iOS Simulator and run the App scheme.

# Manual:
#   - QR scan pair flow exits cleanly when camera permission denied
#   - cognia://oauth/claude?code=x is captured by appUrlOpen listener
#   - Face ID prompt appears for app unlock if Settings → Me → Biometric
#     unlock toggled on
```

## Native first-run test

Use an Apple Silicon Mac with Rosetta and a universal iOS simulator runtime
as described above. From the repository root, build the offline mobile
bundle and the signed simulator app together with its XCTest runner.

```bash
pnpm mobile:sync:ios
xcodebuild -workspace mobile/ios/App/App.xcworkspace -scheme App \
  -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath .cache/ios-ui ARCHS=x86_64 ONLY_ACTIVE_ARCH=YES \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- build-for-testing
node scripts/e2e/ios-simulator.mjs .cache/ios-ui
```

The last command checks the packaged files against the current mobile
sources, creates a fresh iPhone, and deletes that device after the run.
Use the same `NEXT_PUBLIC_*` settings for the sync and the check. Keep one
SDK per derived data directory so the runner can select a single test plan.

The UI test continues offline when prompted, sets up a standalone phone,
checks the credential gate, opens a synthetic `cognia://share` link, saves
an Inbox draft, and reopens it after terminating the app. It never sends
a message. The share extension, physical-device Keychain, biometrics, and
push notifications need separate device checks.

Inspect the `.xcresult` bundle in `.cache/ios-ui/Build/Products/` for failures.
The local command fails on a missing universal runtime. The nightly build
uses `--allow-build-only` to report a warning and retain compile verification
when the runner has no such runtime. The runner checks the summary and
requires a passing `CogniaFirstRunTests/testStandaloneWorkspaceAndShareDraftSurviveRelaunch()`
in the result tree. A boot error, skip, expected failure, missing journey
or incomplete report fails the job.

## Notes

- The **Android** equivalent of these manifest changes already lives in
  `mobile/android/app/src/main/AndroidManifest.xml` (Wave 1.3 commit).
- `mobile/ios/App/Pods`, the copied `public/` bundle, build products, and local
  Xcode state are generated and intentionally gitignored.
- The Push Notifications capability is applied by `pnpm mobile:sync:ios`:
  `configure-ios-project.mjs` writes `App/App.entitlements` with
  `aps-environment` and points both build configurations at it via
  `CODE_SIGN_ENTITLEMENTS`. The entitlement always says `development` — Xcode
  derives the shipped value from the provisioning profile at signing time, so a
  distribution profile promotes it to `production` on its own. What still needs
  a human is the Apple side: the App ID must have the Push Notifications
  capability enabled (step 2 above) and a matching profile selected under
  Signing & Capabilities.
