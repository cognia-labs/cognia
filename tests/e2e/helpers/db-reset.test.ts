import { IDBFactory, IDBObjectStore, IDBTransaction } from "@/lib/db/sqlite-indexeddb"
import type { Page } from "@playwright/test"
import {
  bootstrapCogniaMobile,
  bootstrapStandaloneMobile,
  bootstrapStandaloneWebChat,
  completedOnboarding,
  ensureAppMounted,
  ensureCogniaAccount,
  readDexieRow,
  readDexieRows,
  resetCogniaDb,
  seedDexieRows,
  waitForPluginRuntimeReady,
} from "./db-reset"

jest.mock("@playwright/test", () => ({
  expect: Object.assign((actual: unknown) => expect(actual), {
    poll: (read: () => Promise<unknown>) => ({
      toBe: async (expected: unknown) => {
        let result: unknown
        for (let attempt = 0; attempt < 3; attempt += 1) {
          result = await read()
          if (result === expected) return
        }
        expect(result).toBe(expected)
      },
    }),
  }),
}))

const settled = async () => ({ jsonValue: async () => "ready" })
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document")
const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")

function createPage({
  ready = false,
  native = false,
  phone = false,
  existingAccount = false,
  blocked = false,
  autoProvision = false,
  pendingRecovery = false,
} = {}) {
  const reset = jest.fn(async () => {})
  const setSettings = jest.fn(async () => {})
  const setItem = jest.fn()
  const fixtureWindow = {
    sessionStorage: { setItem },
    __cogniaResetDb: reset,
    __cogniaSetSettings: setSettings,
    __cogniaTestGlobalsReady: true,
    __cogniaPluginRuntimeReady: ready,
    ...(native ? { __TAURI_INTERNALS__: {} } : {}),
    ...(phone
      ? { Capacitor: { isNativePlatform: () => true }, __cogniaAccountUnlocked: false }
      : {}),
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: fixtureWindow })
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      databases: async () => (existingAccount ? [{ name: "cognia-account-registry" }] : []),
    },
  })
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: () => (blocked ? {} : null) },
  })
  let currentUrl = "http://localhost:3000/workflows"
  let seeded = false
  const goto = jest.fn(async (url: string) => {
    currentUrl = new URL(url, currentUrl).href
    if (url !== "about:blank" && seeded) fixtureWindow.__cogniaPluginRuntimeReady = true
  })
  const waitForFunction = jest.fn(
    async (
      callback: (argument?: Record<string, unknown>) => unknown,
      argument?: Record<string, unknown>,
      options?: { timeout: number; signal?: AbortSignal }
    ) => {
      if (options?.timeout === 45_000 && existingAccount && !blocked)
        fixtureWindow.__cogniaPluginRuntimeReady = true
      if (options?.timeout === 30_000 && autoProvision)
        fixtureWindow.__cogniaPluginRuntimeReady = true
      if (options?.timeout === 30_000 && phone)
        Object.assign(fixtureWindow, { __cogniaAccountUnlocked: true })
      if (argument?.databaseName === "cognia-account-registry") {
        seeded = true
        return { jsonValue: async () => true }
      }
      const value = await callback(argument)
      if (!value) throw new Error("Account runtime has not settled")
      return { jsonValue: async () => value }
    }
  )
  const reload = jest.fn(async () => {
    blocked = false
    fixtureWindow.__cogniaPluginRuntimeReady = true
  })
  const waitForAccountForm = jest.fn(async (_options: { signal?: AbortSignal }) => {})
  const checkRecovery = jest.fn(async () => {})
  const continueRecovery = jest.fn(async () => {})
  const readPendingKey = jest.fn(() => {
    const pending = pendingRecovery
    pendingRecovery = false
    return pending ? ["acct_e2e_seed_account", "pending-recovery-key"] : undefined
  })
  const recoveryControl = jest.fn((role: string) =>
    role === "checkbox" ? { check: checkRecovery } : { click: continueRecovery }
  )
  const getByRole = jest.fn(() => ({ waitFor: waitForAccountForm, getByRole: recoveryControl }))
  const getByTestId = jest.fn(() => ({
    click: reload,
    waitFor: async () => {
      if (!blocked) throw new Error("No blocked-upgrade dialog")
    },
  }))
  const page = {
    getByTestId,
    getByRole,
    waitForLoadState: jest.fn(async () => {}),
    url: () => currentUrl,
    goto,
    evaluate: jest.fn(
      async (
        callback: (argument?: Record<string, unknown>) => unknown,
        argument?: Record<string, unknown>
      ) => {
        if (argument?.databaseName === "cognia-account-registry") {
          seeded = true
          return true
        }
        if (argument?.db === "cognia-browser-vault") return readPendingKey()
        return argument?.table === "accounts" ? [{ id: "existing-profile" }] : callback(argument)
      }
    ),
    waitForFunction,
  } as unknown as Page
  return {
    page,
    goto,
    waitForFunction,
    reset,
    setSettings,
    setItem,
    getByTestId,
    reload,
    getByRole,
    checkRecovery,
    continueRecovery,
    readPendingKey,
    recoveryControl,
    waitForAccountForm,
  }
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window")
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument)
  else Reflect.deleteProperty(globalThis, "document")
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB)
  else Reflect.deleteProperty(globalThis, "indexedDB")
})

test("an early bridge above AccountGate cannot bypass account seeding and unlock readiness", async () => {
  const { page, goto, waitForFunction } = createPage()
  await ensureAppMounted(page)
  expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
    accountId: "acct_e2e_seed_account",
    databaseName: "cognia-account-registry",
  })
  expect(goto.mock.calls.map(([url]) => url)).toEqual([
    "about:blank",
    "http://localhost:3000/workflows",
  ])
  expect(waitForFunction).toHaveBeenLastCalledWith(expect.any(Function), true, {
    timeout: 45_000,
  })
})

test("boots a fresh Web context directly onto its feature and preserves the requested query", async () => {
  const { page, setItem, goto, reset } = createPage()
  jest.spyOn(page, "url").mockReturnValueOnce("about:blank")
  const entry = "/settings?section=connections"
  await ensureAppMounted(page, { entry, onboarding: "completed" })
  expect(goto.mock.calls.map(([url]) => url)).toEqual([
    entry,
    "about:blank",
    `http://localhost:3000${entry}`,
  ])
  expect(setItem).toHaveBeenCalledWith("cognia-e2e-complete-onboarding", "1")
  expect(reset).not.toHaveBeenCalled()
  await ensureAppMounted(page, { entry: "/other" })
  expect(goto).toHaveBeenCalledTimes(3)
})

test("web chat configures the first account without resetting plugins or restarting the ready page", async () => {
  const { page, setItem, goto, reset, setSettings } = createPage()
  await bootstrapStandaloneWebChat(page, "http://127.0.0.1:7899/")
  expect(setItem).toHaveBeenCalledWith("cognia-e2e-complete-onboarding", "1")
  expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(goto.mock.invocationCallOrder[0])
  expect(goto.mock.calls.map(([url]) => url)).toEqual([
    "about:blank",
    "http://localhost:3000/workflows",
  ])
  expect(reset).not.toHaveBeenCalled()
  expect(setSettings).toHaveBeenCalledTimes(1)
  expect(setSettings).toHaveBeenCalledWith({
    ...completedOnboarding,
    defaultProvider: "anthropic",
    providerSettings: {
      anthropic: { enabled: true, apiKey: "test-e2e-key", baseURL: "http://127.0.0.1:7899/v1" },
    },
  })
})

test("web chat rejects an unavailable Anthropic fixture before opening the account", async () => {
  const { page, goto, setSettings } = createPage()
  await expect(bootstrapStandaloneWebChat(page, "")).rejects.toThrow("E2E_ANTHROPIC_BASE_URL")
  expect(goto).not.toHaveBeenCalled()
  expect(setSettings).not.toHaveBeenCalled()
})

test("only the new browser account requested as completed gets a one-boot onboarding seed", async () => {
  const { page, setItem, goto } = createPage()
  await ensureAppMounted(page, { onboarding: "completed" })
  expect(setItem).toHaveBeenCalledWith("cognia-e2e-complete-onboarding", "1")
  expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(goto.mock.invocationCallOrder[0])
  for (const scenario of [
    { existingAccount: true },
    { native: true, ready: true },
    { ready: true },
  ]) {
    const existing = createPage(scenario)
    await ensureAppMounted(existing.page, { onboarding: "completed" })
    expect(existing.setItem).not.toHaveBeenCalled()
  }
  const fresh = createPage()
  await ensureAppMounted(fresh.page, { onboarding: "fresh" })
  expect(fresh.setItem).not.toHaveBeenCalled()
})

test("an already unlocked runtime keeps its account and document", async () => {
  const { page, goto, waitForFunction } = createPage({ ready: true })
  await ensureAppMounted(page)
  expect(goto).not.toHaveBeenCalled()
  expect(waitForFunction).toHaveBeenCalledTimes(1)
})

test("a dev account that finishes boot after the first snapshot does not wait for a creation form or reseed", async () => {
  const { page, goto, waitForAccountForm } = createPage({ autoProvision: true })
  waitForAccountForm.mockRejectedValueOnce(new Error("The dev account bypassed the creation form"))
  await ensureAppMounted(page)
  expect(goto).not.toHaveBeenCalled()
  expect(page.evaluate).not.toHaveBeenCalledWith(expect.any(Function), {
    accountId: "acct_e2e_seed_account",
    databaseName: "cognia-account-registry",
  })
})

test.each([true, false])(
  "cancels the losing account wait when auto-provision is %s",
  async (autoProvision) => {
    const { page, waitForAccountForm, waitForFunction } = createPage({ autoProvision })
    const cancelled = jest.fn()
    const pending = (options?: { signal?: AbortSignal }) =>
      new Promise<never>((_, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            cancelled()
            reject(new Error("startup wait cancelled"))
          },
          { once: true }
        )
      })
    if (autoProvision) waitForAccountForm.mockImplementationOnce(pending)
    else waitForFunction.mockImplementationOnce((_callback, _arg, options) => pending(options))

    await ensureAppMounted(page)
    expect(cancelled).toHaveBeenCalledTimes(1)
  }
)

test("ordinary feature resets establish completed onboarding without choosing mobile runtime mode", async () => {
  const { page, reset, setSettings } = createPage({ ready: true })
  await resetCogniaDb(page)
  expect(reset).toHaveBeenCalledTimes(1)
  expect(setSettings).toHaveBeenCalledWith({
    onboardingProgress: {
      version: 2,
      path: "completed",
      completedAt: "2026-09-28T00:00:00.000Z",
    },
  })
})

test("a phone reset also chooses how the phone runs, which is a step of its setup", async () => {
  const { page, setSettings } = createPage({ ready: true, phone: true })
  await resetCogniaDb(page)
  expect(setSettings).toHaveBeenCalledWith(
    expect.objectContaining({
      mobileRuntimeMode: "standalone",
      onboardingProgress: expect.objectContaining({ path: "completed" }),
    })
  )
})

test("a phone finishes its own workspace before the fixture account is put beside it", async () => {
  const { page, goto, waitForFunction, waitForAccountForm, checkRecovery } = createPage({
    ready: true,
    existingAccount: true,
    phone: true,
  })
  await ensureAppMounted(page)
  // The phone's own account is listed and its runtime runs, but the fixture is missing.
  const seed = jest
    .mocked(page.evaluate)
    .mock.calls.findIndex(([, argument]) => (argument as { databaseName?: string })?.databaseName)
  expect(seed).toBeGreaterThan(-1)
  expect(waitForFunction.mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(page.evaluate).mock.invocationCallOrder[seed]!
  )
  expect(waitForAccountForm).not.toHaveBeenCalled()
  expect(goto.mock.calls.map(([url]) => url)).toEqual([
    "about:blank",
    "http://localhost:3000/workflows",
  ])
  expect(checkRecovery).toHaveBeenCalledTimes(1)
})

test("onboarding coverage requests a fresh reset without injecting completed progress", async () => {
  const { page, reset, setSettings } = createPage({ ready: true })
  await resetCogniaDb(page, { onboarding: "fresh" })
  expect(reset).toHaveBeenCalledTimes(1)
  expect(setSettings).not.toHaveBeenCalled()
})

test("native unlocked fixtures retain their authenticated account", async () => {
  const { page, goto } = createPage({ native: true, ready: true })
  await resetCogniaDb(page, { onboarding: "fresh" })
  expect(goto).not.toHaveBeenCalled()
})

test("native pending boot never seeds a browser verifier over the real account", async () => {
  const { page, goto, waitForFunction, reset, setItem } = createPage({ native: true })
  await expect(resetCogniaDb(page)).rejects.toThrow("Account runtime has not settled")
  expect(setItem).not.toHaveBeenCalled()
  expect(goto).not.toHaveBeenCalled()
  expect(reset).not.toHaveBeenCalled()
  expect(waitForFunction.mock.calls.some(([, arg]) => arg?.databaseName)).toBe(false)
})

test("an existing browser account finishes provisioning without reseeding or navigation", async () => {
  const { page, goto, waitForFunction } = createPage({ existingAccount: true })
  await ensureAppMounted(page)
  expect(goto).not.toHaveBeenCalled()
  expect(waitForFunction.mock.calls.some(([, arg]) => arg?.databaseName)).toBe(false)
  expect(waitForFunction).toHaveBeenLastCalledWith(expect.any(Function), true, {
    timeout: 45_000,
  })
})

test("account readiness retains the prescribed blocked-schema recovery", async () => {
  const { page, goto, getByTestId, reload } = createPage({ existingAccount: true, blocked: true })
  await ensureAppMounted(page)
  expect(getByTestId).toHaveBeenCalledWith("db-upgrade-blocked-reload")
  expect(reload).toHaveBeenCalledTimes(1)
  expect(goto).not.toHaveBeenCalled()
})

test("a healthy plugin boot completes without waiting for an absent warning", async () => {
  const { page, getByTestId } = createPage({ ready: true })
  await waitForPluginRuntimeReady(page)
  expect(getByTestId).not.toHaveBeenCalled()
})

test.each(["account", "plugin-runtime", "bridge"])(
  "reports a %s startup failure immediately without a database recovery reload",
  async (stage) => {
    const { page, reload } = createPage({ ready: false })
    Object.assign(window, { __cogniaTestGlobalsReady: false, __cogniaTestGlobalsFailure: stage })
    await expect(waitForPluginRuntimeReady(page)).rejects.toThrow(`E2E startup failed at ${stage}`)
    expect(reload).not.toHaveBeenCalled()
  }
)

test.each([false, true])(
  "propagates an account startup failure before seeding the registry (phone %s)",
  async (phone) => {
    const { page, waitForAccountForm, goto } = createPage({ phone })
    Object.assign(window, {
      __cogniaTestGlobalsReady: false,
      __cogniaTestGlobalsFailure: "account",
    })
    waitForAccountForm.mockRejectedValueOnce(new Error("Create account form never appeared"))
    await expect(ensureAppMounted(page)).rejects.toThrow("E2E startup failed at account")
    expect(goto).not.toHaveBeenCalled()
    expect(page.evaluate).not.toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ databaseName: "cognia-account-registry" })
    )
  }
)

test("core chat completes a main-profile home boot without satisfying a plugin wait", async () => {
  const { page, goto, waitForAccountForm } = createPage()
  Object.assign(window, {
    __cogniaPluginRuntimeReady: undefined,
    __cogniaAccountUnlocked: true,
    __COGNIA_BOOT_DIAGNOSTICS__: {
      profile: "main",
      requested: ["core-chat"],
      ready: ["core-chat"],
      pending: [],
    },
  })
  waitForAccountForm.mockRejectedValueOnce(new Error("No first-run form"))
  await ensureAppMounted(page)
  expect(goto).not.toHaveBeenCalled()
  await expect(waitForPluginRuntimeReady(page)).rejects.toThrow("Account runtime has not settled")
})

test("a blocked upgrade wins over an early plugin-ready signal", async () => {
  const { page, reload } = createPage({ ready: true, blocked: true })
  await waitForPluginRuntimeReady(page)
  expect(reload).toHaveBeenCalledTimes(1)
})

test("plugin readiness requires the DB bridge and stops after one failed recovery", async () => {
  const { page, reload } = createPage({ ready: true, blocked: true })
  reload.mockImplementation(async () => {})
  await expect(waitForPluginRuntimeReady(page)).rejects.toThrow("stayed blocked")
  expect(reload).toHaveBeenCalledTimes(1)
  Object.assign(window, { __cogniaTestGlobalsReady: false })
  Object.assign(document, { querySelector: () => null })
  await expect(waitForPluginRuntimeReady(page)).rejects.toThrow("has not settled")
})

test("checking a missing database does not create a schema that can block the app's first open", async () => {
  const { page } = createPage()
  const factory = new IDBFactory()
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory })
  const store = { db: "cognia-account-unprovisioned", table: "settings" }
  await expect(readDexieRow(page, { ...store, key: "singleton" })).resolves.toBeUndefined()
  await expect(readDexieRows(page, store)).resolves.toEqual([])
  await expect(seedDexieRows(page, { settings: [{ id: "new" }] }, store.db)).rejects.toThrow(
    "No fixture database"
  )
  expect(await factory.databases()).toEqual([])
})

test("a fixture write commits only in its selected database or rolls back all tables", async () => {
  const { page } = createPage()
  const factory = new IDBFactory()
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory })
  const active = "cognia-account-current"
  const other = "cognia-account-other"
  Object.assign(window, {
    __cogniaE2ECompanion: { runtime: async () => ({ databaseName: active }) },
  })
  for (const name of [other, active]) {
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(name, 1)
      open.onupgradeneeded = () => {
        open.result.createObjectStore("sharedLinks", { keyPath: "id" })
        open.result.createObjectStore("sessions", { keyPath: "id" })
      }
      open.onsuccess = () => {
        open.result.close()
        resolve()
      }
      open.onerror = () => reject(open.error)
    })
  }

  const sharedLinks = [{ id: "link" }]
  const sessions = [{ id: "session" }]
  const put = IDBObjectStore.prototype.put
  const writes = jest.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value
  ) {
    const request = put.call(this, value)
    if (this.name === "sessions") {
      request.onsuccess = () => (this.transaction as IDBTransaction).abort()
    }
    return request
  })
  try {
    await expect(seedDexieRows(page, { sharedLinks, sessions })).rejects.toThrow(/abort/i)
  } finally {
    writes.mockRestore()
  }
  await expect(readDexieRows(page, { table: "sharedLinks" })).resolves.toEqual([])
  await expect(readDexieRows(page, { table: "sessions" })).resolves.toEqual([])
  await seedDexieRows(page, { sharedLinks, sessions })
  await expect(readDexieRows(page, { table: "sessions" })).resolves.toEqual(sessions)
  await expect(readDexieRows(page, { table: "sharedLinks" })).resolves.toEqual(sharedLinks)
  await expect(readDexieRows(page, { table: "sharedLinks", db: other })).resolves.toEqual([])
  await seedDexieRows(page, { sessions }, other)
  await expect(readDexieRows(page, { table: "sessions", db: other })).resolves.toEqual(sessions)
})

test("an absent active row never resolves to a different host's matching key", async () => {
  const { page } = createPage()
  const factory = new IDBFactory()
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory })
  Object.assign(window, {
    __cogniaE2ECompanion: { runtime: async () => ({ databaseName: "cognia-account-current" }) },
  })
  for (const name of ["cognia-account-other", "cognia-account-current"]) {
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(name, 1)
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore("settings")
        if (name === "cognia-account-other") store.put({ owner: "other" }, "singleton")
      }
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        open.result.close()
        resolve()
      }
    })
  }
  const row = { table: "settings", key: "singleton" }
  await expect(readDexieRow(page, row)).resolves.toBeUndefined()
  await expect(readDexieRow(page, { ...row, keyOnly: true })).resolves.toBeUndefined()
  await expect(readDexieRows(page, { table: "settings" })).resolves.toEqual([])
  await expect(readDexieRow(page, { ...row, db: "cognia-account-other" })).resolves.toEqual({
    owner: "other",
  })
  await expect(
    readDexieRow(page, { ...row, db: "cognia-account-other", keyOnly: true })
  ).resolves.toBe("singleton")
  await expect(
    readDexieRows(page, { table: "settings", db: "cognia-account-other" })
  ).resolves.toEqual([{ owner: "other" }])
  Object.assign(window, {
    __cogniaE2ECompanion: { runtime: async () => Promise.reject(new Error("owner lookup failed")) },
  })
  await expect(readDexieRow(page, row)).rejects.toThrow("owner lookup failed")
  await expect(readDexieRows(page, { table: "settings" })).rejects.toThrow("owner lookup failed")
  await expect(readDexieRow(page, { ...row, db: "cognia-account-other" })).resolves.toEqual({
    owner: "other",
  })
})

test("fresh seeding waits for the initial account load before changing its registry", async () => {
  const { page, getByRole, waitForAccountForm, waitForFunction } = createPage()
  await ensureAppMounted(page)
  expect(getByRole).toHaveBeenCalledWith("form", { name: "Create local account", exact: true })
  expect(waitForAccountForm).toHaveBeenCalledWith({
    state: "visible",
    timeout: 30_000,
    signal: expect.any(AbortSignal),
  })
  expect(waitForAccountForm.mock.invocationCallOrder[0]).toBeLessThan(
    waitForFunction.mock.invocationCallOrder[0]
  )
})

test("account seeding retries a resolved false result until its transaction commits", async () => {
  const { page, waitForFunction } = createPage()
  jest.mocked(page.evaluate).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await expect(ensureCogniaAccount(page)).resolves.toBe("acct_e2e_seed_account")
  expect(page.evaluate).toHaveBeenCalledTimes(2)
  expect(waitForFunction).not.toHaveBeenCalled()
})

test("a fixture cannot navigate away while the vault acknowledgement is still pending", async () => {
  const { page, continueRecovery, readPendingKey } = createPage({ pendingRecovery: true })
  Object.assign(page, { addInitScript: jest.fn(), waitForFunction: jest.fn(settled) })
  await bootstrapCogniaMobile(page, "standalone")
  expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
    db: "cognia-browser-vault",
    table: "secrets",
    key: ["acct_e2e_seed_account", "pending-recovery-key"],
    keyOnly: true,
  })
  expect(readPendingKey).toHaveBeenCalledTimes(2)
  expect(continueRecovery.mock.invocationCallOrder[0]).toBeLessThan(
    readPendingKey.mock.invocationCallOrder[0]
  )
})

test.each(["android", "ios", undefined] as const)(
  "standalone fixtures open a browser registry before the first %s Capacitor document",
  async (platform) => {
    const { page, goto, continueRecovery } = createPage()
    const install = jest.fn()
    const waitForFunction = jest.fn(settled)
    Object.assign(page, { addInitScript: install, waitForFunction })
    await bootstrapStandaloneMobile(page, platform)
    expect(goto.mock.calls[0]).toEqual(["/"])
    expect(install.mock.calls[0][1]).toMatchObject({
      platform,
      persistSecureStorage: true,
    })
    expect(goto.mock.invocationCallOrder[0]).toBeLessThan(install.mock.invocationCallOrder[0])
    expect(install.mock.invocationCallOrder[0]).toBeLessThan(goto.mock.invocationCallOrder[1])
    expect(waitForFunction).toHaveBeenLastCalledWith(expect.any(Function), true, {
      timeout: 30_000,
    })
    expect(continueRecovery.mock.invocationCallOrder[0]).toBeLessThan(
      waitForFunction.mock.invocationCallOrder.at(-1)!
    )
  }
)

test.each(["standalone", "paired"] as const)(
  "%s mobile bootstrap acknowledges the vault, saves its settings, then opens the app with them",
  async (mode) => {
    const { page, goto, getByRole, recoveryControl, checkRecovery, continueRecovery, setSettings } =
      createPage()
    Object.assign(page, { addInitScript: jest.fn(), waitForFunction: jest.fn(settled) })
    await bootstrapCogniaMobile(page, mode)
    expect(goto).toHaveBeenLastCalledWith("http://localhost:3000/", {
      waitUntil: "domcontentloaded",
    })
    expect(getByRole).toHaveBeenCalledWith("region", { name: "Save recovery key" })
    expect(recoveryControl).toHaveBeenCalledWith("checkbox")
    expect(recoveryControl).toHaveBeenCalledWith("button", { name: "Continue" })
    expect(checkRecovery.mock.invocationCallOrder[0]).toBeLessThan(
      continueRecovery.mock.invocationCallOrder[0]
    )
    expect(setSettings).toHaveBeenCalledWith({
      mobileRuntimeMode: mode,
      onboardingProgress: expect.objectContaining({ path: "completed" }),
    })
    // A paired phone reads its settings from another database than the raw row.
    expect(continueRecovery.mock.invocationCallOrder[0]).toBeLessThan(
      setSettings.mock.invocationCallOrder[0]!
    )
    expect(setSettings.mock.invocationCallOrder[0]).toBeLessThan(
      goto.mock.invocationCallOrder.at(-1)!
    )
  }
)

test.each(["standalone", "paired"] as const)(
  "%s mobile fixtures acknowledge the seeded account before opening the requested route once",
  async (mode) => {
    const { page, goto, setSettings, continueRecovery } = createPage()
    const waitForFunction = jest.fn(settled)
    Object.assign(page, { addInitScript: jest.fn(), waitForFunction })
    await bootstrapCogniaMobile(page, mode, {}, "/discover?category=twinDrafts")
    expect(goto.mock.calls.map(([url]) => url).filter((url) => url !== "about:blank")).toEqual([
      "http://localhost:3000/onboarding",
      "http://localhost:3000/discover?category=twinDrafts",
    ])
    expect(waitForFunction.mock.invocationCallOrder[0]).toBeLessThan(
      continueRecovery.mock.invocationCallOrder[0]
    )
    expect(continueRecovery.mock.invocationCallOrder[0]).toBeLessThan(
      setSettings.mock.invocationCallOrder[0]
    )
    expect(goto).toHaveBeenLastCalledWith("http://localhost:3000/discover?category=twinDrafts", {
      waitUntil: "domcontentloaded",
    })
    expect(setSettings.mock.invocationCallOrder[0]).toBeLessThan(
      goto.mock.invocationCallOrder.at(-1)!
    )
  }
)

test("a paired launch writes settings only after the seeded Host and its database agree", async () => {
  const { page, setSettings } = createPage()
  Object.assign(page, { addInitScript: jest.fn(), waitForFunction: jest.fn(settled) })
  const accountId = "acct_e2e_seed_account"
  const office = { accountId, targetId: "office" }
  const databaseName = `cognia-account-${accountId}-target-office-encrypted-v1`
  const runtime = jest
    .fn()
    .mockResolvedValueOnce({ accountId, targetId: "studio", databaseName })
    .mockResolvedValueOnce({
      ...office,
      databaseName: `cognia-account-${accountId}-target-studio-encrypted-v1`,
    })
    .mockResolvedValueOnce({ ...office, databaseName })
  const seededHostId = jest.fn(() => "office")
  Object.assign(window, {
    __cogniaCapMock: { seededHostId },
    __cogniaE2ECompanion: { runtime },
  })
  await bootstrapCogniaMobile(page, "paired")
  expect(seededHostId).toHaveBeenCalledWith(accountId)
  expect(runtime).toHaveBeenCalledTimes(3)
  expect(runtime.mock.invocationCallOrder.at(-1)).toBeLessThan(
    setSettings.mock.invocationCallOrder[0]
  )
})

test.each([
  ["opaque interstitial", "null", false],
  ["unrelated site", "http://localhost:3001", false],
  ["embedded app", "http://localhost:3000", true],
] as const)("mobile fixture ignores the %s document", async (_, origin, embedded) => {
  const { page } = createPage()
  const install = jest.fn()
  Object.assign(page, { addInitScript: install, waitForFunction: jest.fn(settled) })
  await bootstrapCogniaMobile(page, "paired")
  const [initialize, argument] = install.mock.calls[0]
  const getItem = jest.fn(() => JSON.stringify(argument.bootstrapSettings))
  Object.assign(window, {
    location: { origin },
    top: embedded ? {} : window,
    sessionStorage: { getItem },
  })
  initialize(argument)
  expect(getItem).not.toHaveBeenCalled()
  expect(window).not.toHaveProperty("__cogniaMobileBootstrapReady")
})

test.each([false, true])(
  "mobile bootstrap seeds only its prepared account (abort first write %s)",
  async (abortFirst) => {
    const { page } = createPage()
    const install = jest.fn()
    Object.assign(page, { addInitScript: install, waitForFunction: jest.fn(settled) })
    await bootstrapCogniaMobile(page, "standalone", { onboardingProgress: { path: "completed" } })
    const databaseFactory = new IDBFactory()
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: databaseFactory })
    const open = (name: string) =>
      new Promise<IDBDatabase>((resolve) => {
        const request = databaseFactory.open(name, 1)
        request.onupgradeneeded = () =>
          request.result.createObjectStore("settings", { keyPath: "id" })
        request.onsuccess = () => resolve(request.result)
      })
    const legacy = await open("cognia-claude")
    const account = await open("cognia-account-acct_e2e_seed_account-encrypted-v1")
    const sessionValues = new Map<string, string>()
    Object.assign(window, {
      location: { origin: "http://localhost:3000" },
      top: window,
      sessionStorage: {
        getItem: (key: string) => sessionValues.get(key) ?? null,
        setItem: (key: string, value: string) => sessionValues.set(key, value),
      },
    })
    const [initialize, argument] = install.mock.calls[0]
    const write = IDBObjectStore.prototype.put
    const writes = jest.spyOn(IDBObjectStore.prototype, "put")
    if (abortFirst) {
      writes.mockImplementationOnce(function (this: IDBObjectStore, value) {
        const request = write.call(this, value)
        request.onsuccess = () => (this.transaction as IDBTransaction).abort()
        return request
      })
    }
    initialize(argument)
    const read = (database: IDBDatabase) =>
      new Promise<Record<string, unknown> | undefined>((resolve) => {
        const request = database.transaction("settings").objectStore("settings").get("singleton")
        request.onsuccess = () => resolve(request.result)
      })
    try {
      for (let attempt = 0; attempt < 100 && sessionValues.size === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(writes).toHaveBeenCalledTimes(abortFirst ? 2 : 1)
      expect(sessionValues.size).toBe(1)
      expect(await read(account)).toMatchObject({
        mobileRuntimeMode: "standalone",
        onboardingProgress: { path: "completed" },
      })
      expect(await read(legacy)).toBeUndefined()
    } finally {
      writes.mockRestore()
      legacy.close()
      account.close()
    }
  }
)
