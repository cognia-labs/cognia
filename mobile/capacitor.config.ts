import type { CapacitorConfig } from "@capacitor/cli"

if (![undefined, "", "0", "1"].includes(process.env.COGNIA_MOBILE_DEV)) {
  throw new Error("COGNIA_MOBILE_DEV must be 0 or 1")
}
const isMobileDev = process.env.COGNIA_MOBILE_DEV === "1"
const mobileDevUrl = process.env.COGNIA_MOBILE_DEV_URL || "http://localhost:3002"
if (process.env.COGNIA_MOBILE_DEV_URL && !isMobileDev) {
  throw new Error("COGNIA_MOBILE_DEV_URL requires COGNIA_MOBILE_DEV=1")
}
if (isMobileDev) {
  const url = new URL(mobileDevUrl)
  if (
    url.protocol !== "http:" ||
    url.hostname !== "localhost" ||
    !url.port ||
    Number(url.port) < 1024 ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Mobile live reload requires http://localhost:<port> with a port from 1024 to 65535"
    )
  }
}

/**
 * Capacitor 8 mobile shell configuration.
 *
 * - `webDir: "../out"` shares the Next.js static export with the Tauri build.
 * - URL scheme `cognia://` is registered for OAuth deep-link callbacks
 *   (Wave 1.8). Both Android and iOS native targets must mirror it in their
 *   own manifests / Info.plist (handled by `cap sync`).
 * - Per-plugin entries below set defaults that match the in-app product
 *   experience: WeChat-style splash, keyboard resize behavior, status-bar
 *   theming, and quiet local-notification channels.
 */
const config: CapacitorConfig = {
  appId: "com.cognia.mobile",
  appName: "Cognia",
  webDir: isMobileDev ? ".dev-web" : "../out",
  server: {
    androidScheme: "https",
    // DEV-ONLY live reload.
    //
    // android.mjs owns the dedicated mobile dev server and adb reverse.
    // Keeping one loopback origin preserves HMR/chunk URLs without exposing
    // the development server to the LAN. Offline workflows explicitly unset
    // this URL and verify the copied native config before assembling an APK.
    ...(isMobileDev
      ? {
          url: mobileDevUrl,
          cleartext: true,
        }
      : {}),
  },
  plugins: {
    SplashScreen: {
      // Always auto-hide as a failsafe. If the boot path ever fails to call
      // hideSplash() (e.g. the native SplashScreen plugin didn't register, the
      // exact bug that froze the app on the launch icon), the splash MUST still
      // dismiss rather than strand the user forever. CompanionBootProvider
      // is a fallback; MobileNativeSplashInitializer hides above the account
      // gate as soon as React commits its first screen, which dismisses it
      // well before this ceiling — the timeout only fires if that call never
      // lands. The web <AppSplash> overlay shares the #01061e backdrop, so the
      // native→web handoff shows no flash of unstyled content either way.
      launchShowDuration: isMobileDev ? 1500 : 3000,
      launchAutoHide: true,
      // Android 12+ routes the splash through the system SplashScreen API,
      // which ignores `hide({ fadeOutDuration })` — this is the only knob that
      // fades the native → web hand-over there instead of cutting. The early
      // initializer passes the same 180ms for iOS / legacy Android.
      launchFadeOutDuration: 180,
      // Deep-navy to match the splash illustration + @color/splash_background.
      // Only the legacy (pre-Android-12 / fallback) ImageView path reads this;
      // Android 12+ uses the theme's windowSplashScreenBackground.
      backgroundColor: "#01061e",
      androidSplashResourceName: "splash",
      androidScaleType: "CENTER_CROP",
      showSpinner: false,
      splashFullScreen: true,
      splashImmersive: true,
    },
    StatusBar: {
      style: "DEFAULT",
      overlaysWebView: false,
    },
    Keyboard: {
      // `native` (not `body`): let the OS resize the WebView frame itself so the
      // layout viewport / `100dvh` shrinks cleanly when the keyboard opens. The
      // coarser `body` mode mutates document.body height and is known to cause
      // layout jump / double-resize artifacts, especially combined with
      // `100dvh`. Pairs with the `interactiveWidget: "resizes-content"` viewport
      // hint (Android) for a single, consistent keyboard-avoidance path.
      // NOTE: requires `cap sync` + on-device verification; revert to `body`
      // for any device that regresses while keeping the rest of this wave.
      resize: "native",
      resizeOnFullScreen: true,
    },
    LocalNotifications: {
      smallIcon: "ic_stat_icon",
      iconColor: "#3b82f6",
      // iOS otherwise defaults to badge-only while the app is foregrounded,
      // making workflow/local reminder notifications appear to do nothing.
      presentationOptions: ["badge", "sound", "banner", "list"],
      // No custom `sound`: a `beep.wav` was referenced but never bundled (no
      // res/raw asset), so Android logged a missing-resource error and fell
      // back to the default anyway. Use the system default sound explicitly.
    },
    PushNotifications: {
      // Keep foreground push fully native on both platforms. `alert` is
      // deprecated on iOS; `banner` + `list` map to the modern presentation
      // options there and to one alert notification on Android. The unified
      // bridge records the same delivery without adding a duplicate toast.
      presentationOptions: ["badge", "sound", "banner", "list"],
    },
    // CapacitorHttp — HTTP through the native stack, so Host calls are not
    // subject to WebView CORS and a tunnel Host's public certificate is
    // validated by the OS trust chain.
    //
    // Stock CapacitorHttp does NOT pin. It ignores `serverTrustMode` and
    // `serverFingerprint` and has no `getSecurityCapabilities`, so a LAN
    // Host's self-signed certificate is never trusted through it:
    //   - `lib/tauri/pinned-fetch.ts` refuses a request that would need the
    //     pairing's SPKI pin unless the native stack attests it can enforce
    //     it (`native_spki_pinning_unavailable`).
    //   - The companion transport then uses the pairing's relay room
    //     (ADR-0170) even on the same network, or, with no relay room,
    //     reports the Host unreachable; the pairing status shows the route
    //     and how to recover (`CompanionTransport.getDirectRoute`).
    //   - Tunnel Hosts (public CA) use the OS trust chain.
    //
    // `mobile/scripts/inject-server-fingerprint.mjs` can add a build-time
    // `<pin-set>` for `cognia-companion.local` to
    // `network_security_config.xml`. That only narrows which chains the OS
    // accepts for that hostname; it is not the per-pairing pin and does not
    // make a self-signed LAN Host reachable. See
    // `mobile/docs/tls-trust-setup.md`.
    CapacitorHttp: {
      enabled: true,
    },
  },
  ios: {
    // Page shells own safe-area padding; UIKit must not add a second inset.
    contentInset: "never",
    limitsNavigationsToAppBoundDomains: false,
    scheme: "cognia",
  },
  android: {
    allowMixedContent: false,
    captureInput: true,
    // DEV: expose the WebView to `chrome://inspect/#devices` so we can
    // open DevTools against the emulator. Release builds keep this off.
    webContentsDebuggingEnabled: isMobileDev,
  },
}

export default config
