import { IDBFactory } from "@/lib/db/sqlite-indexeddb"
import type { Page } from "@playwright/test"
import {
  bootstrapCogniaMobile,
  bootstrapStandaloneMobile,
  ensureAppMounted,
  ensureCogniaAccount,
  resetCogniaDb,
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
  const fixtureWindow = {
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
      options?: { timeout: number }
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
  const waitForAccountForm = jest.fn(async () => {})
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
  const getByTestId = jest.fn(() => ({ click: reload }))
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
  const { page, goto, waitForFunction, reset } = createPage({ native: true })
  await expect(resetCogniaDb(page)).rejects.toThrow("Account runtime has not settled")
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

test("fresh seeding waits for the initial account load before changing its registry", async () => {
  const { page, getByRole, waitForAccountForm, waitForFunction } = createPage()
  await ensureAppMounted(page)
  expect(getByRole).toHaveBeenCalledWith("form", { name: "Create local account", exact: true })
  expect(waitForAccountForm).toHaveBeenCalledWith({ state: "visible", timeout: 30_000 })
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

test.each(["android", "ios"] as const)(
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

test("mobile bootstrap seeds its prepared account without modifying an earlier legacy database", async () => {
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
  initialize(argument)
  const read = (database: IDBDatabase) =>
    new Promise<Record<string, unknown> | undefined>((resolve) => {
      const request = database.transaction("settings").objectStore("settings").get("singleton")
      request.onsuccess = () => resolve(request.result)
    })
  let seeded: Record<string, unknown> | undefined
  for (let attempt = 0; attempt < 10 && !seeded; attempt += 1) seeded = await read(account)
  expect(seeded).toMatchObject({
    mobileRuntimeMode: "standalone",
    onboardingProgress: { path: "completed" },
  })
  expect(await read(legacy)).toBeUndefined()
  legacy.close()
  account.close()
})
