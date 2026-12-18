import type { LocalAccountRecord } from "./account-types"
import {
  currentIdleLockEnvironment,
  idleLockArmsInThisBuild,
  idleLockInertForProfile,
  resolveIdleLockPolicy,
  type IdleLockEnvironment,
} from "./idle-lock-policy"
import { DESKTOP_LOCAL_ACCOUNT_ID } from "./desktop-local-account"

let mockTauri = false
let mockWindowRole = "main"
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockTauri,
  isNativeMobile: () => false,
  detectPlatform: () => (mockTauri ? "tauri" : "web"),
}))
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => mockWindowRole,
  isSecondaryOverlayRole: (role: string) => role === "overlay" || role === "island",
}))
jest.mock("@/lib/keyring", () => ({
  getSecret: jest.fn(),
  setSecret: jest.fn(),
  clearSecret: jest.fn(),
}))

const ORIGINAL_NODE_ENV = process.env.NODE_ENV
const ORIGINAL_GATE = process.env.NEXT_PUBLIC_ACCOUNT_GATE

function setEnv(key: string, value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>
  if (value === undefined) delete env[key]
  else env[key] = value
}

function account(patch: Partial<LocalAccountRecord> = {}): LocalAccountRecord {
  return {
    id: "acct_alpha",
    displayName: "Alpha",
    passwordVerifier: {} as LocalAccountRecord["passwordVerifier"],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

const ARMED: IdleLockEnvironment = {
  buildArmsIdleLock: true,
  secondaryWindow: false,
  opensWithoutPrompt: () => false,
}

afterEach(() => {
  setEnv("NODE_ENV", ORIGINAL_NODE_ENV)
  setEnv("NEXT_PUBLIC_ACCOUNT_GATE", ORIGINAL_GATE)
  mockTauri = false
  mockWindowRole = "main"
})

describe("resolveIdleLockPolicy", () => {
  const facts = { minutes: 15, unlockedAccountId: "acct_alpha", unlockedAccount: account() }

  it("applies with the configured minutes when nothing stands in the way", () => {
    const policy = resolveIdleLockPolicy(facts, ARMED)
    expect(policy).toEqual({ applies: true, minutes: 15 })
    expect(idleLockInertForProfile(policy)).toBe(false)
  })

  it("is off when the setting is Never and nothing else stands in the way", () => {
    expect(resolveIdleLockPolicy({ ...facts, minutes: 0 }, ARMED)).toEqual({
      applies: false,
      reason: "off",
      minutes: 0,
    })
  })

  it("names a structural reason before the setting, so a remembered profile reads as remembered", () => {
    const policy = resolveIdleLockPolicy(
      { ...facts, minutes: 0 },
      { ...ARMED, opensWithoutPrompt: () => true }
    )
    expect(policy).toEqual({ applies: false, reason: "remembered-on-device", minutes: 0 })
    expect(idleLockInertForProfile(policy)).toBe(true)
  })

  it("treats a negative or non-finite setting as Never", () => {
    expect(resolveIdleLockPolicy({ ...facts, minutes: -5 }, ARMED)).toMatchObject({
      applies: false,
      reason: "off",
      minutes: 0,
    })
    expect(resolveIdleLockPolicy({ ...facts, minutes: Number.NaN }, ARMED)).toMatchObject({
      reason: "off",
    })
  })

  it("has nothing to lock while no profile is open", () => {
    expect(
      resolveIdleLockPolicy({ ...facts, unlockedAccountId: null, unlockedAccount: null }, ARMED)
    ).toEqual({ applies: false, reason: "no-unlocked-profile", minutes: 15 })
  })

  it("still arms for an open profile whose record the store has not caught up with", () => {
    expect(resolveIdleLockPolicy({ ...facts, unlockedAccount: null }, ARMED)).toEqual({
      applies: true,
      minutes: 15,
    })
  })

  it("names a remembered profile as the reason, keeping the stored minutes", () => {
    const remembered = account({ rememberOnDevice: true })
    expect(
      resolveIdleLockPolicy(
        { ...facts, unlockedAccount: remembered },
        { ...ARMED, opensWithoutPrompt: (candidate) => candidate === remembered }
      )
    ).toEqual({ applies: false, reason: "remembered-on-device", minutes: 15 })
  })

  it("names the device-managed workspace separately from a remembered profile", () => {
    const workspace = account({ id: DESKTOP_LOCAL_ACCOUNT_ID, protection: "device" })
    expect(
      resolveIdleLockPolicy(
        { ...facts, unlockedAccountId: workspace.id, unlockedAccount: workspace },
        { ...ARMED, opensWithoutPrompt: () => true }
      )
    ).toMatchObject({ applies: false, reason: "device-managed" })
  })

  it("does not arm in a development build", () => {
    const policy = resolveIdleLockPolicy(facts, { ...ARMED, buildArmsIdleLock: false })
    expect(policy).toEqual({ applies: false, reason: "development-build", minutes: 15 })
    // The build is not the profile's doing: the interval stays editable.
    expect(idleLockInertForProfile(policy)).toBe(false)
  })

  it("does not arm in a secondary overlay window", () => {
    expect(resolveIdleLockPolicy(facts, { ...ARMED, secondaryWindow: true })).toEqual({
      applies: false,
      reason: "secondary-window",
      minutes: 15,
    })
  })

  it("puts the profile's own unlock choice before the build", () => {
    expect(
      resolveIdleLockPolicy(facts, {
        buildArmsIdleLock: false,
        secondaryWindow: true,
        opensWithoutPrompt: () => true,
      })
    ).toMatchObject({ reason: "remembered-on-device" })
  })
})

describe("idleLockArmsInThisBuild", () => {
  it("arms in a production build", () => {
    setEnv("NODE_ENV", "production")
    expect(idleLockArmsInThisBuild()).toBe(true)
  })

  it("does not arm in a development build", () => {
    setEnv("NODE_ENV", "development")
    setEnv("NEXT_PUBLIC_ACCOUNT_GATE", undefined)
    expect(idleLockArmsInThisBuild()).toBe(false)
  })

  it("re-arms a development build when the real gate is forced", () => {
    setEnv("NODE_ENV", "development")
    setEnv("NEXT_PUBLIC_ACCOUNT_GATE", "1")
    expect(idleLockArmsInThisBuild()).toBe(true)
  })
})

describe("currentIdleLockEnvironment", () => {
  it("reads the window role and the device unlock predicate", () => {
    setEnv("NODE_ENV", "production")
    mockWindowRole = "island"
    const environment = currentIdleLockEnvironment()
    expect(environment.buildArmsIdleLock).toBe(true)
    expect(environment.secondaryWindow).toBe(true)
    // A browser has no device secret store, so nothing opens without a prompt.
    expect(environment.opensWithoutPrompt(account({ rememberOnDevice: true }))).toBe(false)
  })

  it("is the main window outside an overlay", () => {
    mockWindowRole = "main"
    expect(currentIdleLockEnvironment().secondaryWindow).toBe(false)
  })

  it("feeds a remembered desktop profile through as remembered", () => {
    setEnv("NODE_ENV", "production")
    setEnv("NEXT_PUBLIC_ACCOUNT_GATE", undefined)
    mockTauri = true
    const remembered = account({ rememberOnDevice: true })
    expect(
      resolveIdleLockPolicy(
        { minutes: 5, unlockedAccountId: remembered.id, unlockedAccount: remembered },
        currentIdleLockEnvironment()
      )
    ).toMatchObject({ applies: false, reason: "remembered-on-device" })
  })
})
