/** @jest-environment jsdom */
import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { useSettingsStore } from "@/stores/settings/settings-store"
import {
  registerMobileHostBindingController,
  restartMobileHostBindings,
} from "@/lib/companion/mobile-host-binding-lifecycle"
import { getRuntimeSnapshot, setRuntimeSnapshot } from "./runtime-snapshot-store"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "./runtime-target-context"

import {
  getMobileRuntimeMode,
  isStandaloneChatMode,
  setMobileRuntimeMode,
  useMobileRuntimeMode,
} from "./standalone-mode"

jest.mock("@/lib/platform/detect", () => ({ detectPlatform: jest.fn() }))
jest.mock("@/lib/platform/web-companion", () => ({ hasWebCompanionTarget: jest.fn() }))
jest.mock("@/stores/settings/settings-store", () => {
  const getState = jest.fn()
  // A component subscribes through the selector; it reads the same state.
  const useSettingsStore = (selector: (state: unknown) => unknown) => selector(getState())
  return { useSettingsStore: Object.assign(useSettingsStore, { getState }) }
})

const mockDetectPlatform = detectPlatform as jest.MockedFunction<typeof detectPlatform>
const mockHasWebCompanionTarget = hasWebCompanionTarget as jest.MockedFunction<
  typeof hasWebCompanionTarget
>
const mockGetState = useSettingsStore.getState as jest.MockedFunction<
  typeof useSettingsStore.getState
>

function withSettings(mobileRuntimeMode: "paired" | "standalone" | undefined, save = jest.fn()) {
  mockGetState.mockReturnValue({ settings: { mobileRuntimeMode }, save } as never)
  return save
}

beforeEach(() => {
  jest.clearAllMocks()
  mockDetectPlatform.mockReturnValue("web")
  mockHasWebCompanionTarget.mockReturnValue(false)
})

describe("useMobileRuntimeMode", () => {
  it("selects the stored mode, and undefined until one is chosen", () => {
    withSettings("paired")
    expect(useMobileRuntimeMode()).toBe("paired")
    withSettings(undefined)
    expect(useMobileRuntimeMode()).toBeUndefined()
  })
})

describe("getMobileRuntimeMode", () => {
  it("returns the stored mode", () => {
    withSettings("standalone")
    expect(getMobileRuntimeMode()).toBe("standalone")
  })
  it("returns undefined when unset", () => {
    withSettings(undefined)
    expect(getMobileRuntimeMode()).toBeUndefined()
  })
})

describe("setMobileRuntimeMode", () => {
  it("keeps the old snapshot until the phone has rebound and replays a mode change during startup", async () => {
    mockDetectPlatform.mockReturnValue("mobile")
    const boot = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const before = getRuntimeSnapshot()
    setRuntimeSnapshot({
      target: { id: "host-a", kind: "companion", platform: "mobile", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    let mode = "paired"
    withSettings(
      "paired",
      jest.fn(async () => {
        mode = "standalone"
      })
    )
    const observed: string[] = []
    const unregister = registerMobileHostBindingController({
      stop: async () => undefined,
      start: async () => {
        observed.push(mode)
        started.resolve()
        await boot.promise
      },
    })
    try {
      const initial = restartMobileHostBindings()
      await started.promise
      const changing = setMobileRuntimeMode("standalone")
      await Promise.resolve()
      const whilePending = getRuntimeSnapshot().target?.id
      boot.resolve()
      await Promise.all([initial, changing])
      expect(observed).toEqual(["paired", "standalone"])
      expect(whilePending).toBe("host-a")
    } finally {
      boot.resolve()
      unregister()
      setRuntimeSnapshot(before)
    }
  })

  it("does not transfer a delayed mode request to a newly unlocked account", async () => {
    mockDetectPlatform.mockReturnValue("mobile")
    const write = Promise.withResolvers<void>()
    setActiveRuntimeTargetContext("account_one", "host-a")
    withSettings(
      "paired",
      jest.fn(() => write.promise)
    )
    const start = jest.fn(async () => undefined)
    const unsubscribe = registerMobileHostBindingController({ start, stop: async () => undefined })
    try {
      const switching = setMobileRuntimeMode("standalone")
      setActiveRuntimeTargetContext("account_two", "host-b")
      write.resolve()
      await switching
      expect(start).not.toHaveBeenCalled()
    } finally {
      write.resolve()
      unsubscribe()
      clearActiveRuntimeTargetContext()
    }
  })

  it("persists via the settings store save()", async () => {
    const save = withSettings(undefined)
    await setMobileRuntimeMode("standalone")
    expect(save).toHaveBeenCalledWith({ mobileRuntimeMode: "standalone" })
  })
  it.each(["paired", "standalone"] as const)(
    "binds what a %s phone listens to now, not at the next launch (H01)",
    async (mode) => {
      const order: string[] = []
      withSettings(
        undefined,
        jest.fn(async () => void order.push("saved"))
      )
      const bind = () => void order.push("bound")
      window.addEventListener("cognia:companion-config-changed", bind)
      try {
        await setMobileRuntimeMode(mode)
      } finally {
        window.removeEventListener("cognia:companion-config-changed", bind)
      }
      expect(order).toEqual(["saved", "bound"])
    }
  )
})

describe("isStandaloneChatMode", () => {
  it("is true on Capacitor with mode=standalone", () => {
    mockDetectPlatform.mockReturnValue("mobile")
    withSettings("standalone")
    expect(isStandaloneChatMode()).toBe(true)
  })
  it("is false when paired", () => {
    mockDetectPlatform.mockReturnValue("mobile")
    withSettings("paired")
    expect(isStandaloneChatMode()).toBe(false)
  })
  it("is true in an unpaired browser", () => {
    withSettings(undefined)
    expect(isStandaloneChatMode()).toBe(true)
  })
  it("is false in a paired browser", () => {
    mockHasWebCompanionTarget.mockReturnValue(true)
    withSettings(undefined)
    expect(isStandaloneChatMode()).toBe(false)
  })
  it("is false when mode is unset", () => {
    mockDetectPlatform.mockReturnValue("mobile")
    withSettings(undefined)
    expect(isStandaloneChatMode()).toBe(false)
  })
  it("is false on Tauri", () => {
    mockDetectPlatform.mockReturnValue("tauri")
    withSettings("standalone")
    expect(isStandaloneChatMode()).toBe(false)
  })
})
