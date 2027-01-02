/**
 * Playwright helper: install `window.Capacitor` + a comprehensive set of
 * plugin stubs before the page boots. The dev server can't tell whether
 * it's running inside a Capacitor WebView, so platform-detection code
 * (`hooks/use-platform.ts`, `lib/capacitor/_shared.ts`,
 * `lib/tauri/companion-storage.ts`) takes the "web" branch by default.
 * This helper flips it to "mobile" via `addInitScript` so mobile-only UI
 * (offline banner, connection-state badge, biometric sign-out guard,
 * pull-to-refresh, composer plus menu, share-target receiver) renders for
 * E2E specs running in a mobile-shaped viewport.
 *
 * Use BEFORE `page.goto(...)`:
 *
 *   await injectCapacitor(page, { platform: "android" })
 *   await page.goto("/pair")
 *
 * Runtime mocks on `window.__cogniaCapMock` let specs drive plugin
 * behavior at runtime — flip network status, push barcode scan results,
 * push deeplinks, deliver scheduled notifications, etc.
 */

import type { Page } from "@playwright/test"
import type { ShareIntakeResult } from "@/lib/capacitor/share-intake"
import type { HostBookEnvelope } from "@/lib/companion/credential-book/stores"

export type CapacitorPlatform = "android" | "ios"

type FileShare = Omit<Extract<ShareIntakeResult, { status: "ready" }>, "status">

export interface CapacitorAppWindow {
  __cogniaCapMock: {
    hasAppListeners(): boolean
    seededHostId(accountId: string): string | undefined
    setLaunchUrl(url: string): void
    pushAppUrlOpen(url: string): void
    queueFileShare(shareId: string, manifest: FileShare): void
    pendingShareIds(): string[]
    pushAppStateChange(active: boolean): void
    pushBackButton(canGoBack?: boolean): void
    windowActions(): string[]
  }
}

export async function waitForAppListeners(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    (window as unknown as CapacitorAppWindow).__cogniaCapMock.hasAppListeners()
  )
}

export interface CameraPhoto {
  base64String?: string
  dataUrl?: string
  webPath?: string
  format: string
  saved: boolean
}

export interface VoiceRecording {
  recordDataBase64: string
  msDuration: number
  mimeType: string
}

export interface SharePayload {
  title?: string
  text?: string
  url?: string
  files?: string[]
}

export interface GeolocationPosition {
  coords: {
    latitude: number
    longitude: number
    accuracy: number
    altitude: number | null
    altitudeAccuracy: number | null
    heading: number | null
    speed: number | null
  }
  timestamp: number
}

export interface LocalNotification {
  id: number
  title: string
  body: string
  schedule?: { at: number }
}

export interface PushNotification {
  id: string
  title?: string
  body?: string
  data?: Record<string, unknown>
}

/**
 * What `capacitor-secure-storage-plugin` rejects with for a key it does not
 * hold, on `get` and on `remove` alike (`dist/plugin.cjs.js`; the native
 * implementations use the same text). The app tells "absent" from "storage
 * failed" by this exact message (`lib/capacitor/secure-storage.ts`), so a mock
 * with its own wording turned every absent key into a storage failure.
 */
export const SECURE_STORAGE_MISSING_ITEM = "Item with given key does not exist"

export interface InjectCapacitorOptions {
  /** Defaults to the emulated device so the iPhone project exercises the iOS branches. */
  platform?: CapacitorPlatform
  network?: { connected: boolean; connectionType: string }
  barcodeResult?: { rawValue: string } | null
  biometricAvailable?: boolean
  /** When false, isAvailable stays true but verifyIdentity rejects — the
   * "enrolled but verification failed" case a guard must BLOCK on
   * (unavailability alone falls through on gates with
   * fallthroughWhenUnavailable). Defaults to true. */
  biometricVerifyOk?: boolean
  cameraResult?: CameraPhoto | null
  /** The person's answer to the camera prompt. Defaults to "granted". */
  cameraPermission?: "granted" | "denied"
  voiceRecording?: VoiceRecording | null
  geolocation?: GeolocationPosition | null
  pushPermission?: "granted" | "denied"
  /** Pass null to exercise a registration with no token callback. */
  pushToken?: string | null
  initialNotifications?: LocalNotification[]
  shareEnabled?: boolean
  /** Initial mDNS discovery results for the LAN-discovery flow. */
  mdnsResults?: Array<{ host: string; port: number; fingerprint?: string }>
  /** Initial native Keychain/Keystore entries. */
  secureStorage?: Record<string, string>
  /**
   * Whether credentials outlive the document, as a real Keychain/Keystore does.
   * Defaults to true: the phone's own workspace opens with a credential it saved
   * there, so without it every reload ends on "can no longer open its local
   * workspace". Pass false to re-create `secureStorage` for every document.
   */
  persistSecureStorage?: boolean
}

export async function injectCapacitor(
  page: Page,
  options: InjectCapacitorOptions = {}
): Promise<void> {
  const args = {
    platform: options.platform,
    network: options.network ?? { connected: true, connectionType: "wifi" },
    barcodeResult: options.barcodeResult ?? null,
    biometricAvailable: options.biometricAvailable ?? true,
    biometricVerifyOk: options.biometricVerifyOk ?? true,
    cameraResult: options.cameraResult ?? null,
    cameraPermission: options.cameraPermission ?? "granted",
    voiceRecording: options.voiceRecording ?? null,
    geolocation: options.geolocation ?? null,
    pushPermission: options.pushPermission ?? "granted",
    pushToken: options.pushToken === undefined ? "e2e-push-token" : options.pushToken,
    initialNotifications: options.initialNotifications ?? [],
    shareEnabled: options.shareEnabled ?? true,
    mdnsResults: options.mdnsResults ?? [],
    secureStorage: options.secureStorage ?? {},
    persistSecureStorage: options.persistSecureStorage ?? true,
    secureStorageMissingItem: SECURE_STORAGE_MISSING_ITEM,
  }

  await page.addInitScript((init) => {
    // Pairing also starts discovery after sign-out. Keep synthetic mDNS
    // replies and prevent WebRTC addresses from seeding a real LAN scan.
    if (window.top === window && /^\/pair\/?$/.test(window.location?.pathname)) {
      Object.defineProperty(window, "RTCPeerConnection", { value: undefined, configurable: true })
    }

    type Listener = (...args: unknown[]) => void

    interface MockState {
      platform: string
      network: { connected: boolean; connectionType: string }
      barcodeResult: { rawValue: string } | null
      biometricAvailable: boolean
      biometricVerifyOk: boolean
      biometricAttempts: number
      cameraResult: CameraPhoto | null
      voiceRecording: VoiceRecording | null
      geolocation: GeolocationPosition | null
      pushToken: string | null
      notifications: LocalNotification[]
      shareEnabled: boolean
      mdnsResults: Array<{ host: string; port: number; fingerprint?: string }>
      networkListeners: Listener[]
      appUrlOpenListeners: Listener[]
      appStateListeners: Listener[]
      backButtonListeners: Listener[]
      keyboardWillShowListeners: Listener[]
      keyboardWillHideListeners: Listener[]
      keyboardDidShowListeners: Listener[]
      keyboardDidHideListeners: Listener[]
      pushRegistrationListeners: Listener[]
      pushNotificationListeners: Listener[]
      pushActionListeners: Listener[]
      localNotificationActionListeners: Listener[]
      pendingNotificationActions: unknown[]
      orientationListeners: Listener[]
      mdnsListeners: Listener[]
      secureStore: Record<string, string>
      fsRoot: Record<string, string>
      lockedOrientation: string | null
      lastShare: SharePayload | null
      lastBrowserOpen: { url: string; presentationStyle?: string } | null
    }

    type CameraPhoto = {
      base64String?: string
      dataUrl?: string
      webPath?: string
      format: string
      saved: boolean
    }
    type VoiceRecording = { recordDataBase64: string; msDuration: number; mimeType: string }
    type SharePayload = { title?: string; text?: string; url?: string; files?: string[] }
    type GeolocationPosition = {
      coords: {
        latitude: number
        longitude: number
        accuracy: number
        altitude: number | null
        altitudeAccuracy: number | null
        heading: number | null
        speed: number | null
      }
      timestamp: number
    }
    type LocalNotification = { id: number; title: string; body: string; schedule?: { at: number } }

    const launchUrlKey = "cognia.e2e.capacitor.launch-url"
    const fileSharesKey = "cognia.e2e.capacitor.file-shares"
    const windowActions: string[] = []
    type IncomingShare = { shareId: string; createdAt: number; manifest: FileShare }
    const fileShares = (): IncomingShare[] =>
      JSON.parse(window.sessionStorage.getItem(fileSharesKey) ?? "[]")
    const saveShares = (shares: IncomingShare[]) =>
      window.sessionStorage.setItem(fileSharesKey, JSON.stringify(shares))
    const secureStorageKey = "cognia.e2e.capacitor.secure-storage.v1"
    let secureStore = { ...init.secureStorage }
    if (init.persistSecureStorage) {
      try {
        const stored = window.sessionStorage.getItem(secureStorageKey)
        if (stored !== null) secureStore = JSON.parse(stored) as Record<string, string>
      } catch {
        // about:blank has no storage origin; the next app document restores it.
      }
    }
    const persistSecureStore = () => {
      if (init.persistSecureStorage) {
        window.sessionStorage.setItem(secureStorageKey, JSON.stringify(state.secureStore))
      }
    }

    const state: MockState = {
      platform:
        init.platform ?? (/iPhone|iPad|iPod/.test(window.navigator?.userAgent) ? "ios" : "android"),
      network: { ...init.network },
      barcodeResult: init.barcodeResult ? { ...init.barcodeResult } : null,
      biometricAvailable: init.biometricAvailable,
      biometricVerifyOk: init.biometricVerifyOk,
      biometricAttempts: 0,
      cameraResult: init.cameraResult ? { ...(init.cameraResult as CameraPhoto) } : null,
      voiceRecording: init.voiceRecording ? { ...(init.voiceRecording as VoiceRecording) } : null,
      geolocation: init.geolocation ? { ...(init.geolocation as GeolocationPosition) } : null,
      pushToken: init.pushToken,
      notifications: [...(init.initialNotifications as LocalNotification[])],
      shareEnabled: init.shareEnabled,
      mdnsResults: [...init.mdnsResults],
      networkListeners: [],
      appUrlOpenListeners: [],
      appStateListeners: [],
      backButtonListeners: [],
      keyboardWillShowListeners: [],
      keyboardWillHideListeners: [],
      keyboardDidShowListeners: [],
      keyboardDidHideListeners: [],
      pushRegistrationListeners: [],
      pushNotificationListeners: [],
      pushActionListeners: [],
      localNotificationActionListeners: [],
      pendingNotificationActions: [],
      orientationListeners: [],
      mdnsListeners: [],
      secureStore,
      fsRoot: {},
      lockedOrientation: null,
      lastShare: null,
      lastBrowserOpen: null,
    }

    // A database reset clears sessionStorage, which a real Keychain survives.
    // Write the live copy back before the next document reads it.
    if (init.persistSecureStorage && window.top === window) {
      window.addEventListener("pagehide", () => {
        try {
          persistSecureStore()
        } catch {
          // about:blank has no storage origin.
        }
      })
    }

    const addListener = (bag: Listener[], cb: Listener) => {
      bag.push(cb)
      return Promise.resolve({
        remove: () => {
          const i = bag.indexOf(cb)
          if (i !== -1) bag.splice(i, 1)
        },
      })
    }

    const Plugins = {
      Network: {
        getStatus: async () => ({ ...state.network }),
        addListener: async (event: string, cb: Listener) => {
          if (event !== "networkStatusChange") return { remove: () => {} }
          return addListener(state.networkListeners, cb)
        },
        removeAllListeners: async () => {
          state.networkListeners.length = 0
        },
      },
      App: {
        getInfo: async () => ({
          name: "Cognia",
          id: "ai.cognia.app",
          version: "0.1.0",
          build: "1",
        }),
        getState: async () => ({ isActive: true }),
        getLaunchUrl: async () => {
          const url = window.sessionStorage.getItem(launchUrlKey)
          return url ? { url } : null
        },
        exitApp: async () => {
          windowActions.push("exit")
        },
        minimizeApp: async () => {
          windowActions.push("minimize")
        },
        addListener: async (event: string, cb: Listener) => {
          if (event === "appUrlOpen") return addListener(state.appUrlOpenListeners, cb)
          if (event === "appStateChange") return addListener(state.appStateListeners, cb)
          if (event === "backButton") return addListener(state.backButtonListeners, cb)
          return { remove: () => {} }
        },
        removeAllListeners: async () => {
          state.appUrlOpenListeners.length = 0
          state.appStateListeners.length = 0
          state.backButtonListeners.length = 0
        },
      },
      BarcodeScanner: {
        scan: async () => ({
          barcodes: state.barcodeResult ? [{ ...state.barcodeResult }] : [],
        }),
        requestPermissions: async () => ({ camera: "granted" }),
        checkPermissions: async () => ({ camera: "granted" }),
        isSupported: async () => ({ supported: true }),
      },
      SecureStoragePlugin: {
        set: async ({ key, value }: { key: string; value: string }) => {
          state.secureStore[key] = value
          persistSecureStore()
          return { value: true }
        },
        get: async ({ key }: { key: string }) => {
          const v = state.secureStore[key]
          if (typeof v !== "string") throw new Error(init.secureStorageMissingItem)
          return { value: v }
        },
        // Removing an absent key rejects too, exactly as the plugin does.
        remove: async ({ key }: { key: string }) => {
          if (typeof state.secureStore[key] !== "string") {
            throw new Error(init.secureStorageMissingItem)
          }
          delete state.secureStore[key]
          persistSecureStore()
          return { value: true }
        },
        keys: async () => ({ value: Object.keys(state.secureStore) }),
        clear: async () => {
          for (const k of Object.keys(state.secureStore)) delete state.secureStore[k]
          persistSecureStore()
          return { value: true }
        },
      },
      NativeBiometric: {
        isAvailable: async () => ({
          isAvailable: state.biometricAvailable,
          biometryType: 1,
        }),
        verifyIdentity: async () => {
          state.biometricAttempts++
          if (!state.biometricAvailable || !state.biometricVerifyOk) {
            throw new Error("Biometric verification failed")
          }
          return undefined
        },
      },
      Toast: {
        show: async () => undefined,
      },
      StatusBar: {
        setStyle: async () => undefined,
        setBackgroundColor: async () => undefined,
        show: async () => undefined,
        hide: async () => undefined,
        setOverlaysWebView: async () => undefined,
      },
      SplashScreen: {
        hide: async () => undefined,
        show: async () => undefined,
      },
      Keyboard: {
        getResizeMode: async () => ({ mode: "native" }),
        addListener: async (event: string, cb: Listener) => {
          if (event === "keyboardWillShow") return addListener(state.keyboardWillShowListeners, cb)
          if (event === "keyboardWillHide") return addListener(state.keyboardWillHideListeners, cb)
          if (event === "keyboardDidShow") return addListener(state.keyboardDidShowListeners, cb)
          if (event === "keyboardDidHide") return addListener(state.keyboardDidHideListeners, cb)
          return { remove: () => {} }
        },
        hide: async () => undefined,
        show: async () => undefined,
      },
      Haptics: {
        impact: async () => undefined,
        notification: async () => undefined,
        vibrate: async () => undefined,
        selectionStart: async () => undefined,
        selectionChanged: async () => undefined,
        selectionEnd: async () => undefined,
      },
      Preferences: {
        get: async ({ key }: { key: string }) => ({
          value:
            typeof window.localStorage.getItem(`cap.prefs.${key}`) === "string"
              ? window.localStorage.getItem(`cap.prefs.${key}`)
              : null,
        }),
        set: async ({ key, value }: { key: string; value: string }) => {
          window.localStorage.setItem(`cap.prefs.${key}`, value)
        },
        remove: async ({ key }: { key: string }) => {
          window.localStorage.removeItem(`cap.prefs.${key}`)
        },
        keys: async () => ({
          keys: Object.keys(window.localStorage).filter((k) => k.startsWith("cap.prefs.")),
        }),
        clear: async () => {
          for (const k of Object.keys(window.localStorage)) {
            if (k.startsWith("cap.prefs.")) window.localStorage.removeItem(k)
          }
        },
      },
      CapacitorHttp: {
        request: async (opts: {
          url: string
          method?: string
          data?: unknown
          headers?: Record<string, string>
        }) => {
          const body =
            opts.data === undefined || opts.data === null
              ? undefined
              : typeof opts.data === "string"
                ? opts.data
                : JSON.stringify(opts.data)
          const res = await fetch(opts.url, {
            method: opts.method ?? "GET",
            headers: opts.headers,
            body,
          })
          const text = await res.text()
          let data: unknown = text
          try {
            data = JSON.parse(text)
          } catch {
            // not json — leave as plain text
          }
          return {
            status: res.status,
            data,
            url: res.url,
            headers: Object.fromEntries(res.headers.entries()),
          }
        },
      },
      Camera: {
        getPhoto: async () => {
          if (!state.cameraResult) {
            throw new Error("Camera: no result configured. Call setCameraResult().")
          }
          return { ...state.cameraResult }
        },
        pickImages: async () => ({
          photos: state.cameraResult ? [{ ...state.cameraResult }] : [],
        }),
        requestPermissions: async () => ({ camera: init.cameraPermission, photos: "granted" }),
        checkPermissions: async () => ({ camera: init.cameraPermission, photos: "granted" }),
      },
      Filesystem: {
        readFile: async ({ path }: { path: string }) => {
          if (!(path in state.fsRoot)) throw new Error(`Filesystem: ${path} not found`)
          return { data: state.fsRoot[path] }
        },
        writeFile: async ({ path, data }: { path: string; data: string }) => {
          state.fsRoot[path] = data
          return { uri: `file://mock${path}` }
        },
        deleteFile: async ({ path }: { path: string }) => {
          delete state.fsRoot[path]
        },
        mkdir: async () => undefined,
        rmdir: async () => undefined,
        readdir: async () => ({
          files: Object.keys(state.fsRoot).map((name) => ({ name, type: "file", size: 0 })),
        }),
        stat: async ({ path }: { path: string }) => ({
          type: path in state.fsRoot ? "file" : "directory",
          size: 0,
          mtime: 0,
          uri: `file://mock${path}`,
        }),
        getUri: async ({ path }: { path: string }) => ({ uri: `file://mock${path}` }),
      },
      Geolocation: {
        getCurrentPosition: async () => {
          if (!state.geolocation) {
            throw new Error("Geolocation: no position configured. Call setGeolocation().")
          }
          return { ...state.geolocation }
        },
        watchPosition: async () => "watch_1",
        clearWatch: async () => undefined,
        requestPermissions: async () => ({ location: "granted", coarseLocation: "granted" }),
        checkPermissions: async () => ({ location: "granted", coarseLocation: "granted" }),
      },
      LocalNotifications: {
        schedule: async ({ notifications }: { notifications: LocalNotification[] }) => {
          state.notifications.push(...notifications)
          return { notifications }
        },
        getPending: async () => ({ notifications: [...state.notifications] }),
        cancel: async ({ notifications }: { notifications: Array<{ id: number }> }) => {
          for (const { id } of notifications) {
            const i = state.notifications.findIndex((n) => n.id === id)
            if (i !== -1) state.notifications.splice(i, 1)
          }
        },
        getDeliveredNotifications: async () => ({ notifications: [] }),
        removeAllDeliveredNotifications: async () => undefined,
        requestPermissions: async () => ({ display: "granted" }),
        checkPermissions: async () => ({ display: "granted" }),
        addListener: async (event: string, cb: Listener) => {
          if (event === "localNotificationActionPerformed") {
            const handle = await addListener(state.localNotificationActionListeners, cb)
            // The native plugin keeps a tap until the app listens for it.
            for (const action of state.pendingNotificationActions.splice(0)) cb(action)
            return handle
          }
          return { remove: () => {} }
        },
      },
      PushNotifications: {
        register: async () => {
          if (init.pushPermission === "granted" && state.pushToken) {
            for (const cb of state.pushRegistrationListeners.slice()) {
              try {
                cb({ value: state.pushToken })
              } catch {
                // ignore listener errors
              }
            }
          }
        },
        getDeliveredNotifications: async () => ({ notifications: [] }),
        removeAllDeliveredNotifications: async () => undefined,
        requestPermissions: async () => ({ receive: init.pushPermission }),
        checkPermissions: async () => ({ receive: init.pushPermission }),
        addListener: async (event: string, cb: Listener) => {
          if (event === "registration") return addListener(state.pushRegistrationListeners, cb)
          if (event === "pushNotificationReceived")
            return addListener(state.pushNotificationListeners, cb)
          if (event === "pushNotificationActionPerformed")
            return addListener(state.pushActionListeners, cb)
          return { remove: () => {} }
        },
      },
      CogniaShareIntake: {
        pending: async () => ({
          shares: fileShares().map(({ shareId, createdAt }) => ({ shareId, createdAt })),
        }),
        take: async ({ shareId }: { shareId: string }) => {
          const share = fileShares().find((entry) => entry.shareId === shareId)
          return share ? { status: "ready", ...share.manifest } : { status: "missing" }
        },
        release: async ({ shareId }: { shareId: string }) => {
          saveShares(fileShares().filter((entry) => entry.shareId !== shareId))
        },
      },
      Share: {
        share: async (payload: SharePayload) => {
          if (!state.shareEnabled) {
            throw new Error("Share: not available")
          }
          state.lastShare = { ...payload }
          return { activityType: "mock" }
        },
        canShare: async () => ({ value: state.shareEnabled }),
      },
      Browser: {
        open: async (opts: { url: string; presentationStyle?: string }) => {
          state.lastBrowserOpen = { ...opts }
        },
        close: async () => {
          state.lastBrowserOpen = null
        },
        addListener: async () => ({ remove: () => {} }),
      },
      Dialog: {
        alert: async () => undefined,
        confirm: async () => ({ value: true }),
        prompt: async () => ({ value: "", cancelled: false }),
      },
      ScreenOrientation: {
        orientation: async () => ({ type: state.lockedOrientation ?? "portrait-primary" }),
        lock: async ({ orientation }: { orientation: string }) => {
          state.lockedOrientation = orientation
          for (const cb of state.orientationListeners.slice()) {
            try {
              cb({ type: orientation })
            } catch {
              // ignore listener errors
            }
          }
        },
        unlock: async () => {
          state.lockedOrientation = null
        },
        addListener: async (event: string, cb: Listener) => {
          if (event === "screenOrientationChange")
            return addListener(state.orientationListeners, cb)
          return { remove: () => {} }
        },
      },
      VoiceRecorder: {
        canDeviceVoiceRecord: async () => ({ value: true }),
        requestAudioRecordingPermission: async () => ({ value: true }),
        hasAudioRecordingPermission: async () => ({ value: true }),
        startRecording: async () => ({ value: true }),
        stopRecording: async () => {
          if (!state.voiceRecording) {
            throw new Error("VoiceRecorder: no recording configured. Call setVoiceResult().")
          }
          return { value: { ...state.voiceRecording } }
        },
        pauseRecording: async () => ({ value: true }),
        resumeRecording: async () => ({ value: true }),
        getCurrentStatus: async () => ({ status: "RECORDING" }),
      },
      NavigationBar: {
        setColor: async () => undefined,
        setNavigationBarColor: async () => undefined,
      },
      // capacitor-zeroconf — consumed by lib/connectivity/mdns-discovery.ts
      // (pair page "nearby devices"). Replays `state.mdnsResults` as resolved
      // services to every watch; setMdnsResults pushes live.
      ZeroConf: {
        // Both platforms answer through the watch callback, not an event.
        watch: async (_request: unknown, cb: Listener) => {
          state.mdnsListeners.push(cb)
          for (const r of state.mdnsResults) {
            cb({
              action: "resolved",
              service: {
                name: "cognia",
                hostname: r.host,
                ipv4Addresses: [r.host],
                port: r.port,
                txtRecord: r.fingerprint ? { fp: r.fingerprint } : {},
              },
            })
          }
          return "zeroconf-watch"
        },
        unwatch: async () => {
          state.mdnsListeners.length = 0
        },
      },
      // Google Play services are present, so a scan opens the system scanner.
      CogniaDeviceServices: {
        getStatus: async () => ({ status: 0 }),
      },
    }

    const Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => state.platform,
      convertFileSrc: (path: string) => `/_capacitor_file_${path}`,
      isPluginAvailable: () => true,
      Plugins,
      registerPlugin: <T>(_name: string, impl: T) => impl,
    }

    ;(window as unknown as { Capacitor: typeof Capacitor }).Capacitor = Capacitor
    ;(window as unknown as { __cogniaCapMock: unknown }).__cogniaCapMock = {
      // ── Existing controls (back-compat) ────────────────────────────────
      setNetwork(next: { connected: boolean; connectionType?: string }) {
        state.network = {
          connected: next.connected,
          connectionType: next.connectionType ?? state.network.connectionType,
        }
        for (const cb of state.networkListeners.slice()) {
          try {
            cb({ ...state.network })
          } catch {
            // ignore listener errors
          }
        }
      },
      getNetworkListenerCount() {
        return state.networkListeners.length
      },
      setBarcodeResult(payload: string | null) {
        state.barcodeResult = payload === null ? null : { rawValue: payload }
      },
      setBiometricAvailable(available: boolean) {
        state.biometricAvailable = available
      },
      setBiometricVerify(ok: boolean) {
        state.biometricVerifyOk = ok
      },
      biometricAttempts() {
        return state.biometricAttempts
      },
      getAppUrlOpenListenerCount() {
        return state.appUrlOpenListeners.length
      },
      hasAppListeners() {
        return (
          state.appUrlOpenListeners.length > 0 &&
          state.appStateListeners.length > 0 &&
          state.backButtonListeners.length > 0
        )
      },
      setLaunchUrl(url: string) {
        window.sessionStorage.setItem(launchUrlKey, url)
      },
      queueFileShare(shareId: string, manifest: FileShare) {
        saveShares([...fileShares(), { shareId, createdAt: Date.now(), manifest }])
      },
      pendingShareIds() {
        return fileShares().map(({ shareId }) => shareId)
      },
      windowActions() {
        return [...windowActions]
      },
      pushAppUrlOpen(url: string) {
        for (const cb of state.appUrlOpenListeners.slice()) {
          try {
            cb({ url })
          } catch {
            // ignore listener errors
          }
        }
      },
      pushAppStateChange(active: boolean) {
        for (const cb of state.appStateListeners.slice()) {
          try {
            cb({ isActive: active })
          } catch {
            // ignore listener errors
          }
        }
      },
      pushBackButton(canGoBack = true) {
        for (const cb of state.backButtonListeners.slice()) {
          try {
            cb({ canGoBack })
          } catch {
            // ignore listener errors
          }
        }
      },
      seededHostId(accountId: string) {
        const raw = init.secureStorage["cognia.companion.hosts.v2"]
        if (!raw) return
        const book = JSON.parse(raw) as HostBookEnvelope
        return book.hosts[book.active[accountId]]?.hostId
      },
      secureStorageSnapshot() {
        return { ...state.secureStore }
      },
      clearSecureStorage() {
        for (const k of Object.keys(state.secureStore)) delete state.secureStore[k]
        persistSecureStore()
      },
      // ── New controls (Wave 2/3 surfaces) ───────────────────────────────
      setCameraResult(photo: CameraPhoto | null) {
        state.cameraResult = photo ? { ...photo } : null
      },
      setVoiceResult(recording: VoiceRecording | null) {
        state.voiceRecording = recording ? { ...recording } : null
      },
      setGeolocation(position: GeolocationPosition | null) {
        state.geolocation = position ? { ...position } : null
      },
      setPushToken(token: string | null) {
        state.pushToken = token
      },
      hasPushListeners() {
        return state.pushNotificationListeners.length > 0 && state.pushActionListeners.length > 0
      },
      pushPushNotification(notification: PushNotification) {
        for (const cb of state.pushNotificationListeners.slice()) cb({ ...notification })
      },
      pushPushNotificationAction(action: { actionId: string; notification: PushNotification }) {
        for (const cb of state.pushActionListeners.slice()) cb({ ...action })
      },
      pushLocalNotificationAction(payload: { actionId: string; notification: LocalNotification }) {
        if (state.localNotificationActionListeners.length === 0) {
          state.pendingNotificationActions.push({ ...payload })
        }
        for (const cb of state.localNotificationActionListeners.slice()) {
          try {
            cb({ ...payload })
          } catch {
            // ignore listener errors
          }
        }
      },
      pendingNotifications() {
        return [...state.notifications]
      },
      setShareEnabled(enabled: boolean) {
        state.shareEnabled = enabled
      },
      lastShare(): SharePayload | null {
        return state.lastShare ? { ...state.lastShare } : null
      },
      lastBrowserOpen() {
        return state.lastBrowserOpen ? { ...state.lastBrowserOpen } : null
      },
      pushKeyboardEvent(kind: "show" | "hide", height = 0) {
        const phases =
          kind === "show"
            ? [state.keyboardWillShowListeners, state.keyboardDidShowListeners]
            : [state.keyboardWillHideListeners, state.keyboardDidHideListeners]
        for (const cb of phases.flat()) {
          try {
            cb({ keyboardHeight: height })
          } catch {
            // ignore listener errors
          }
        }
      },
      pushOrientationChange(orientation: string) {
        state.lockedOrientation = orientation
        for (const cb of state.orientationListeners.slice()) {
          try {
            cb({ type: orientation })
          } catch {
            // ignore listener errors
          }
        }
      },
      setMdnsResults(results: Array<{ host: string; port: number; fingerprint?: string }>) {
        state.mdnsResults = [...results]
        for (const r of results) {
          for (const cb of state.mdnsListeners.slice()) {
            try {
              cb({
                action: "resolved",
                service: {
                  name: "cognia",
                  hostname: r.host,
                  ipv4Addresses: [r.host],
                  port: r.port,
                  txtRecord: r.fingerprint ? { fp: r.fingerprint } : {},
                },
              })
            } catch {
              // ignore listener errors
            }
          }
        }
      },
      mdnsResults() {
        return [...state.mdnsResults]
      },
      filesystemSnapshot() {
        return { ...state.fsRoot }
      },
      setFilesystemEntry(path: string, data: string) {
        state.fsRoot[path] = data
      },
    }
  }, args)
}
