import { detectPlatform } from "@/lib/platform/detect"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { useSettingsStore } from "@/stores/settings/settings-store"

import {
  getMobileRuntimeMode,
  isStandaloneChatMode,
  setMobileRuntimeMode,
  useMobileRuntimeMode,
} from "./standalone-mode"

const mockRestartBindings = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/companion/mobile-host-binding-lifecycle", () => ({
  restartMobileHostBindings: () => mockRestartBindings(),
}))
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
      mockRestartBindings.mockImplementationOnce(async () => void order.push("bound"))
      await setMobileRuntimeMode(mode)
      expect(order).toEqual(["saved", "bound"])
    }
  )
  it("keeps the choice when the Host cannot be bound", async () => {
    withSettings(undefined)
    mockRestartBindings.mockRejectedValueOnce(new Error("offline"))
    await expect(setMobileRuntimeMode("paired")).resolves.toBeUndefined()
  })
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
