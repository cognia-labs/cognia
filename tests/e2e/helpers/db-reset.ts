/**
 * Playwright account setup and explicit storage reset.
 *
 * The implementation relies on the dev-only bridge in
 * `lib/dev/expose-test-globals.tsx`, which hangs `__cogniaResetDb` off
 * `window` when the dev server boots with `NEXT_PUBLIC_E2E=1`. The
 * Playwright config injects that env var automatically; if you run a dev
 * server yourself, export `NEXT_PUBLIC_E2E=1` first.
 *
 * A fresh browser context can enter a feature through `ensureAppMounted`.
 * Use `resetCogniaDb` when the test actually needs to clear existing state.
 */

import { expect, type Page } from "@playwright/test"
import {
  E2E_ACCOUNT_ID,
  E2E_COMPLETED_ONBOARDING,
  E2E_ONBOARDING_KEY,
} from "@/lib/accounts/dev-auto-unlock"
import { encryptedAccountDatabaseName } from "@/lib/runtime/account-database-name"
import { encryptedRuntimeTargetDatabaseName } from "@/lib/runtime/target-registry"
import {
  injectCapacitor,
  type CapacitorAppWindow,
  type CapacitorPlatform,
} from "./inject-capacitor"

const ACCOUNT_REGISTRY_DB_NAME = "cognia-account-registry"
export const completedOnboarding = E2E_COMPLETED_ONBOARDING

declare global {
  interface Window {
    __cogniaResetDb?: () => Promise<void>
    __cogniaTestGlobalsReady?: boolean
    __cogniaTestGlobalsFailure?: "account" | "plugin-runtime" | "bridge"
    __cogniaPluginRuntimeReady?: boolean
    __cogniaAccountUnlocked?: boolean
    __COGNIA_BOOT_DIAGNOSTICS__?: {
      profile: "eager" | "main"
      requested: string[]
      ready: string[]
      pending: string[]
    }
  }
}

export async function waitForTestGlobals(
  page: Page,
  timeoutMs = 10_000,
  requireAccountRuntime: boolean | "plugin" = false
): Promise<void> {
  for (let recoveryAttempt = 0; recoveryAttempt <= 1; recoveryAttempt += 1) {
    const stateHandle = await page.waitForFunction(
      (needsAccountRuntime) => {
        if (document.querySelector('[data-testid="db-upgrade-blocked-dialog"]')) {
          return "blocked"
        }
        if (window.__cogniaTestGlobalsFailure) return window.__cogniaTestGlobalsFailure
        if (window.__cogniaTestGlobalsReady) {
          if (!needsAccountRuntime) return "ready"
          const pluginReady = window.__cogniaPluginRuntimeReady === true
          // Under `pnpm dev` (`bootProfile === "main"`), `/` only requests
          // `core-chat` and never mounts `PluginRuntimeInitializer`, so account
          // unlock + `core-chat` readiness is the complete account-runtime barrier.
          const mainProfileWithoutPlugins =
            window.__cogniaAccountUnlocked === true &&
            window.__COGNIA_BOOT_DIAGNOSTICS__?.profile === "main" &&
            !window.__COGNIA_BOOT_DIAGNOSTICS__.requested.includes("plugin-runtime") &&
            window.__COGNIA_BOOT_DIAGNOSTICS__.ready.includes("core-chat")
          if (pluginReady || (needsAccountRuntime !== "plugin" && mainProfileWithoutPlugins)) {
            return "ready"
          }
        }
        return false
      },
      requireAccountRuntime,
      { timeout: timeoutMs }
    )
    const state = await stateHandle.jsonValue()
    if (state === "ready") return
    if (state !== "blocked") throw new Error(`E2E startup failed at ${state}`)

    if (recoveryAttempt === 1) {
      throw new Error("Database upgrade stayed blocked after the prescribed reload")
    }
    await page.getByTestId("db-upgrade-blocked-reload").click()
    await page.waitForLoadState("domcontentloaded")
  }
}

/**
 * Wait until plugin discovery, core seeding, and any dynamic Dexie schema
 * restoration have settled. Chat E2E must not start a turn while that boot
 * transaction is still closing/reopening the active account database.
 */
export async function waitForPluginRuntimeReady(page: Page, timeoutMs = 30_000): Promise<void> {
  await waitForTestGlobals(page, timeoutMs, "plugin")
}

/** Whether the current document runs under the Capacitor mock, or a real phone shell. */
function isMobileDocument(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      (
        window as { Capacitor?: { isNativePlatform?: () => boolean } }
      ).Capacitor?.isNativePlatform?.() === true
  )
}

/**
 * Fast-path a disposable browser account fixture for feature tests.
 *
 * Browser account creation is supported through Browser Vault; account-first-run
 * tests exercise that real UI. Other feature tests seed the registry directly
 * with a stub verifier so they can focus on their own behavior. The dedicated
 * `NEXT_PUBLIC_E2E=1` artifact provisions and unlocks the fixture's Browser Vault
 * on the next load (see `lib/accounts/dev-auto-unlock.ts`).
 *
 * Callers must wait for the account-owned runtime before navigating again:
 * the test bridge mounts above `AccountGate` and alone does not prove unlock
 * or vault provisioning has finished. `ensureAppMounted` owns that boundary.
 * `isTauri()` stays false so these fixtures retain real web/mobile behavior.
 */
export async function ensureCogniaAccount(page: Page): Promise<string> {
  // A phone provisions its own workspace on the first document and makes it the
  // active account. Seeding before that has finished would be undone by it.
  if (await isMobileDocument(page)) {
    const status = await page.waitForFunction(
      () => window.__cogniaTestGlobalsFailure ?? (window.__cogniaAccountUnlocked && "ready"),
      undefined,
      { timeout: 30_000 }
    )
    const state = await status.jsonValue()
    if (state !== "ready") throw new Error(`E2E startup failed at ${state}`)
  }
  // React can paint the onboarding route before AccountStoreInitializer's
  // effect finishes the Dexie v1 upgrade. Opening the registry in that window
  // creates/observes an empty database. Poll the schema and perform the seed
  // through the SAME connection so there is no check-then-open race.
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ accountId, databaseName }) => {
            const exists = (await indexedDB.databases()).some((info) => info.name === databaseName)
            if (!exists) return false

            const seeded = await new Promise<boolean>((resolve) => {
              const request = indexedDB.open(databaseName)
              request.onerror = () => resolve(false)
              request.onsuccess = () => {
                const database = request.result
                if (
                  !database.objectStoreNames.contains("accounts") ||
                  !database.objectStoreNames.contains("state")
                ) {
                  database.close()
                  resolve(false)
                  return
                }

                const now = Date.now()
                const transaction = database.transaction(["accounts", "state"], "readwrite")
                transaction.objectStore("accounts").put({
                  id: accountId,
                  displayName: "E2E",
                  passwordVerifier: {
                    algorithm: "e2e-stub",
                    salt: "e2e-salt",
                    hash: "e2e-hash",
                    params: {},
                  },
                  createdAt: now,
                  updatedAt: now,
                })
                transaction.objectStore("state").put({
                  id: "singleton",
                  activeAccountId: accountId,
                  updatedAt: now,
                })
                transaction.oncomplete = () => {
                  database.close()
                  resolve(true)
                }
                transaction.onerror = () => {
                  database.close()
                  resolve(false)
                }
                transaction.onabort = () => {
                  database.close()
                  resolve(false)
                }
              }
            })
            return seeded
          },
          { accountId: E2E_ACCOUNT_ID, databaseName: ACCOUNT_REGISTRY_DB_NAME }
        ),
      { timeout: 15_000 }
    )
    .toBe(true)

  return E2E_ACCOUNT_ID
}

/**
 * Bootstrap mobile past the runtime-mode chooser before the in-app bridge is
 * available. AccountGate mounts first, while `ExposeTestGlobals` lives inside
 * the gated app; after seeding an account, a mobile reload can therefore stop
 * at `/welcome` before tests get a chance to call `setCogniaSettings`.
 *
 * Write the settings singleton into the prepared account database. A legacy
 * database may open first during boot and must not consume this seed.
 */
async function installMobileBootstrapMode(
  page: Page,
  mode: "standalone" | "paired",
  settingsPatch: Record<string, unknown> = {}
): Promise<void> {
  await page.addInitScript(
    ({ bootstrapSettings, accountId, appOrigin }) => {
      if (window.top !== window || window.location.origin !== appOrigin) return
      const bootstrapKey = "cognia-e2e-mobile-bootstrap-mode"
      const bootstrapSignature = JSON.stringify(bootstrapSettings)
      if (window.sessionStorage.getItem(bootstrapKey) === bootstrapSignature) {
        ;(
          window as unknown as { __cogniaMobileBootstrapReady?: boolean }
        ).__cogniaMobileBootstrapReady = true
        return
      }
      void (async () => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const databases = await indexedDB.databases()
          const candidateNames = databases
            .map((info) => info.name)
            .filter((name): name is string =>
              Boolean(name?.startsWith(`cognia-account-${accountId}-`))
            )
          for (const candidateName of candidateNames) {
            const seeded = await new Promise<boolean>((resolve) => {
              const req = indexedDB.open(candidateName)
              req.onerror = () => resolve(false)
              req.onsuccess = () => {
                const db = req.result
                if (!db.objectStoreNames.contains("settings")) {
                  db.close()
                  resolve(false)
                  return
                }
                const tx = db.transaction("settings", "readwrite")
                const store = tx.objectStore("settings")
                const get = store.get("singleton")
                get.onerror = () => {
                  db.close()
                  resolve(false)
                }
                get.onsuccess = () => {
                  store.put({
                    ...(get.result ?? {}),
                    id: "singleton",
                    ...bootstrapSettings,
                  })
                }
                tx.oncomplete = () => {
                  db.close()
                  resolve(true)
                }
                tx.onabort = tx.onerror = () => {
                  db.close()
                  resolve(false)
                }
              }
            })
            if (seeded) {
              window.sessionStorage.setItem(bootstrapKey, bootstrapSignature)
              ;(
                window as unknown as { __cogniaMobileBootstrapReady?: boolean }
              ).__cogniaMobileBootstrapReady = true
              return
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      })()
    },
    {
      appOrigin: new URL(page.url()).origin,
      bootstrapSettings: { ...settingsPatch, mobileRuntimeMode: mode },
      accountId: E2E_ACCOUNT_ID,
    }
  )
}

// Only use on a freshly seeded disposable profile. Unlock alone can precede
// this step, and AccountGate holds back the app until the key is acknowledged.
export async function acknowledgeFixtureRecoveryKey(page: Page): Promise<void> {
  const recovery = page.getByRole("region", { name: "Save recovery key" })
  await recovery.getByRole("checkbox").check()
  await recovery.getByRole("button", { name: "Continue" }).click()
  // AccountGate can disappear before the vault deletion commits. A navigation
  // in that window reopens the handover on the next route. Read only the key.
  await expect
    .poll(() =>
      readDexieRow(page, {
        db: "cognia-browser-vault",
        table: "secrets",
        key: [E2E_ACCOUNT_ID, "pending-recovery-key"],
        keyOnly: true,
      })
    )
    .toBe(undefined)
}

export async function waitForMobileHost(page: Page, newlyPairedHostId?: string): Promise<void> {
  const seededHostId = await page.evaluate(
    (accountId) =>
      (window as unknown as CapacitorAppWindow).__cogniaCapMock?.seededHostId(accountId),
    E2E_ACCOUNT_ID
  )
  const targetId = seededHostId ?? newlyPairedHostId
  if (!targetId) return
  const databaseName = encryptedRuntimeTargetDatabaseName(E2E_ACCOUNT_ID, targetId)
  await expect
    .poll(
      async () => {
        const owner = await page.evaluate(() => window.__cogniaE2ECompanion?.runtime())
        return (
          owner?.accountId === E2E_ACCOUNT_ID &&
          owner.targetId === targetId &&
          owner.databaseName === databaseName
        )
      },
      { message: "The selected Host must own the account database", timeout: 15_000 }
    )
    .toBe(true)
}

/**
 * Seed a fresh mobile context before the gated bridge can mount. After saving
 * the settings in the active account, start directly on the requested route.
 */
export async function bootstrapCogniaMobile(
  page: Page,
  mode: "standalone" | "paired",
  settingsPatch: Record<string, unknown> = {},
  entry: `/${string}` = "/"
): Promise<void> {
  await ensureCogniaAccount(page)
  // First-run setup holds back every route until it is complete. A spec about
  // that flow passes its own `onboardingProgress`.
  const settings = { ...completedOnboarding, ...settingsPatch, mobileRuntimeMode: mode }
  await installMobileBootstrapMode(page, mode, settings)
  const appUrl = new URL("/", page.url()).toString()
  // AccountGate holds this document at the recovery form until the seed commits.
  const welcomeUrl = new URL("/onboarding", page.url()).toString()
  await page.goto("about:blank")
  await page.goto(welcomeUrl, { waitUntil: "domcontentloaded" })
  await page.waitForFunction(
    () =>
      Boolean(
        (window as unknown as { __cogniaMobileBootstrapReady?: boolean })
          .__cogniaMobileBootstrapReady
      ),
    undefined,
    { timeout: 15_000 }
  )
  await acknowledgeFixtureRecoveryKey(page)
  // The raw row above only starts the app in the right mode. A paired phone reads
  // its settings from the Host's own database, and a provider key lives outside
  // the row, so the store has to save them where the app looks.
  await waitForTestGlobals(page, 30_000, true)
  if (mode === "paired") await waitForMobileHost(page)
  await setCogniaSettings(page, settings)
  await page.goto("about:blank")
  await page.goto(new URL(entry, appUrl).href, { waitUntil: "domcontentloaded" })
}

/** Start a standalone feature test in a fresh context with onboarding complete. */
export async function bootstrapStandaloneMobile(
  page: Page,
  platform?: CapacitorPlatform,
  entry?: `/${string}`
): Promise<void> {
  // A native first load races the fixture by provisioning a device account
  // in the empty registry. Start Capacitor on the next document instead.
  await page.goto("/")
  await injectCapacitor(page, { platform, persistSecureStorage: true })
  await bootstrapCogniaMobile(page, "standalone", {}, entry)
  await waitForTestGlobals(page, 30_000, true)
}

export function webAnthropicBaseUrl(origin = process.env.E2E_ANTHROPIC_BASE_URL): string {
  if (!origin) throw new Error("E2E_ANTHROPIC_BASE_URL missing from the browser mock setup")
  return `${origin.replace(/\/+$/, "")}/v1`
}

export async function bootstrapStandaloneWebChat(page: Page, origin?: string): Promise<void> {
  const baseURL = webAnthropicBaseUrl(origin)
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, {
    ...completedOnboarding,
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL },
    },
  })
}

/**
 * Open the disposable account and wait for its runtime, not only the fixture
 * bridge: that bridge also mounts above AccountGate on first-run/locked pages.
 * Callers must cross this boundary before navigating away or writing settings,
 * otherwise navigation can interrupt Browser Vault provisioning mid-transaction.
 */
export async function ensureAppMounted(
  page: Page,
  {
    onboarding = "fresh",
    entry = "/",
  }: { onboarding?: "completed" | "fresh"; entry?: `/${string}` } = {}
): Promise<void> {
  if (page.url() === "about:blank") await page.goto(entry, { waitUntil: "domcontentloaded" })
  const mobile = await isMobileDocument(page)
  const state = await page.evaluate(async () => ({
    ready: window.__cogniaPluginRuntimeReady === true,
    native: "__TAURI_INTERNALS__" in window,
    registryExists: (await indexedDB.databases()).some(
      (database) => database.name === "cognia-account-registry"
    ),
  }))
  if (state.ready && !mobile) {
    await waitForTestGlobals(page, 30_000)
    return
  }
  const existingAccounts = state.registryExists
    ? await readDexieRows<{ id: string }>(page, { db: ACCOUNT_REGISTRY_DB_NAME, table: "accounts" })
    : []
  // Existing accounts may still be provisioning their Browser Vault. Wait for
  // that boot instead of overwriting a verifier or aborting it with navigation.
  // Tauri fixtures own authentication and never receive a browser stub. A phone
  // has its own workspace beside the fixture account, so only the latter counts.
  const needsBrowserAccount = mobile
    ? !existingAccounts.some((account) => account.id === E2E_ACCOUNT_ID)
    : !state.native && existingAccounts.length === 0
  if (needsBrowserAccount && mobile) {
    await ensureCogniaAccount(page)
  } else if (needsBrowserAccount) {
    // The first snapshot can precede AccountStore.load. Static exports settle
    // at the creation form; next dev may instead finish provisioning its own
    // disposable account. Let either owner finish before changing the registry.
    const controller = new AbortController()
    const wait = { timeout: 30_000, signal: controller.signal }
    const startup = await Promise.any([
      page
        .getByRole("form", { name: "Create local account", exact: true })
        .waitFor({ state: "visible", ...wait })
        .then(() => "create" as const),
      page
        .waitForFunction(
          () =>
            window.__cogniaTestGlobalsFailure ||
            window.__cogniaPluginRuntimeReady === true ||
            (window.__cogniaAccountUnlocked === true &&
              window.__COGNIA_BOOT_DIAGNOSTICS__?.profile === "main" &&
              window.__COGNIA_BOOT_DIAGNOSTICS__.ready.includes("core-chat")),
          undefined,
          wait
        )
        .then(() => "ready" as const),
    ]).finally(() => controller.abort())
    if (startup === "ready") {
      await waitForTestGlobals(page, 30_000, true)
      return
    }
    await ensureCogniaAccount(page)
    if (onboarding === "completed") {
      await page.evaluate((key) => window.sessionStorage.setItem(key, "1"), E2E_ONBOARDING_KEY)
    }
  }
  // Re-boot through about:blank instead of page.reload(): a reload can leave
  // the OLD document (and its IndexedDB connections) alive long enough to
  // block the new boot's dynamic plugin-table schema bump — the console shows
  // "Upgrade 'cognia-claude' blocked by other connection holding version N"
  // and the test-globals bridge, whose wiring awaits that open, either takes
  // 10s+ or never signals ready. Navigating to about:blank tears the old
  // document down first; measured boot-to-ready drops to ~2s and stops
  // flaking. (The underlying looseness — a schema upgrade that anything
  // holding a connection can veto — is recorded as a product-side fix
  // candidate in docs/plans/2026-07-16-e2e-suite-revival.md §7.)
  const url = page.url()
  if (needsBrowserAccount) {
    await page.goto("about:blank")
    await page.goto(url, { waitUntil: "domcontentloaded" })
    await acknowledgeFixtureRecoveryKey(page)
  }
  // This signal is owned by the initializer BELOW AccountGate. Reuse the
  // bounded blocked-upgrade recovery without an unconditional timeout probe.
  await waitForTestGlobals(page, 45_000, true)
}

/** Reset an authenticated feature fixture; onboarding journeys explicitly opt into fresh state. */
export async function resetCogniaDb(
  page: Page,
  { onboarding = "completed" }: { onboarding?: "completed" | "fresh" } = {}
): Promise<void> {
  await ensureAppMounted(page, { onboarding })
  await waitForTestGlobals(page)
  const ok = await page.evaluate(async () => {
    const w = window as Window & {
      __cogniaResetDb?: () => Promise<void>
    }
    if (typeof w.__cogniaResetDb !== "function") return false
    await w.__cogniaResetDb()
    return true
  })
  expect(ok, "window.__cogniaResetDb should be callable").toBe(true)
  if (onboarding === "completed") {
    // Choosing how the phone runs is a step of its setup.
    const mobile = (await isMobileDocument(page)) ? { mobileRuntimeMode: "standalone" } : {}
    await setCogniaSettings(page, { ...completedOnboarding, ...mobile })
  }
}

/**
 * Patch the AppSettings singleton through the in-bundle settings store.
 *
 * A completed reset selects standalone mode on phones. Paired fixtures must
 * set their mode before navigating away from the newly reset account.
 */
export async function setCogniaSettings(page: Page, patch: Record<string, unknown>): Promise<void> {
  await waitForTestGlobals(page)
  const ok = await page.evaluate(async (p) => {
    const w = window as Window & {
      __cogniaSetSettings?: (patch: Record<string, unknown>) => Promise<void>
    }
    if (typeof w.__cogniaSetSettings !== "function") return false
    await w.__cogniaSetSettings(p)
    return true
  }, patch)
  expect(ok, "window.__cogniaSetSettings should be callable").toBe(true)
}

interface DexieStore {
  db?: string
  table: string
}

interface DexieKey extends DexieStore {
  key: string | string[]
  keyOnly?: boolean
}

interface DexieSeed {
  db?: string
  defaultDb: string
  rows: Record<string, readonly object[]>
}

async function accessStore(page: Page, opts: DexieStore | DexieKey | DexieSeed): Promise<unknown> {
  return page.evaluate(async (query) => {
    const owner =
      query.db ??
      (await window.__cogniaE2ECompanion?.runtime())?.databaseName ??
      ("rows" in query ? query.defaultDb : undefined)
    // A paired phone keeps several Host databases. Only search across them
    // before the app has resolved its active owner.
    const names = (await indexedDB.databases())
      .map((info) => info.name)
      .filter((name): name is string => Boolean(name) && (!owner || name === owner))
      .sort(
        (a, b) => Number(b.startsWith("cognia-account-")) - Number(a.startsWith("cognia-account-"))
      )

    for (const name of names) {
      const value = await new Promise<unknown>((resolve, reject) => {
        const request = indexedDB.open(name)
        // The owner may have removed this DB since databases() resolved.
        request.onupgradeneeded = () => {
          request.transaction?.abort()
          resolve(undefined)
        }
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const connection = request.result
          connection.onversionchange = () => connection.close()
          try {
            if ("rows" in query) {
              const tx = connection.transaction(Object.keys(query.rows), "readwrite")
              tx.onabort = () => reject(tx.error ?? new Error("Fixture transaction aborted"))
              tx.oncomplete = () => resolve(true)
              try {
                for (const [table, rows] of Object.entries(query.rows)) {
                  const store = tx.objectStore(table)
                  for (const row of rows) store.put(row)
                }
              } catch (error) {
                tx.abort()
                reject(error)
              }
              return
            }
            if (!connection.objectStoreNames.contains(query.table)) {
              resolve(undefined)
              return
            }
            const tx = connection.transaction(query.table, "readonly")
            const store = tx.objectStore(query.table)
            const read = !("key" in query)
              ? store.getAll()
              : query.keyOnly
                ? store.getKey(query.key)
                : store.get(query.key)
            tx.oncomplete = () => resolve(read.result)
            tx.onabort = () => reject(tx.error)
            read.onerror = () => reject(read.error)
          } catch (error) {
            reject(error)
          } finally {
            connection.close()
          }
        }
      })
      if (value === undefined) continue
      if ("rows" in query) return
      if ("key" in query || (Array.isArray(value) && value.length)) return value
    }
    if ("rows" in query) throw new Error(`No fixture database named ${owner}`)
    return "key" in query ? undefined : []
  }, opts)
}

export async function seedDexieRows(
  page: Page,
  rows: DexieSeed["rows"],
  db?: string
): Promise<void> {
  await accessStore(page, { db, rows, defaultDb: encryptedAccountDatabaseName(E2E_ACCOUNT_ID) })
}

export async function readDexieRow<T>(page: Page, opts: DexieKey): Promise<T | undefined> {
  return (await accessStore(page, opts)) as T | undefined
}

export async function readDexieRows<T>(page: Page, opts: DexieStore): Promise<T[]> {
  return (await accessStore(page, opts)) as T[]
}
