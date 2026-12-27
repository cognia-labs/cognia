import { isStandaloneWebviewExecution } from "./standalone-webview"

const mockIsStandaloneChatMode = jest.fn(() => false)
jest.mock("./standalone-mode", () => ({
  isStandaloneChatMode: () => mockIsStandaloneChatMode(),
}))

afterEach(() => {
  mockIsStandaloneChatMode.mockReset()
  mockIsStandaloneChatMode.mockReturnValue(false)
  delete (globalThis as Record<string, unknown>).__COGNIA_CLI__
  delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
})

describe("isStandaloneWebviewExecution", () => {
  it("returns false when standalone chat mode is off", () => {
    expect(isStandaloneWebviewExecution()).toBe(false)
  })

  it("returns true in standalone webview when not a CLI or headless host", () => {
    mockIsStandaloneChatMode.mockReturnValue(true)
    expect(isStandaloneWebviewExecution()).toBe(true)
  })

  it.each([["__COGNIA_CLI__"], ["__COGNIA_HEADLESS__"]])(
    "returns false inside a %s host even when standalone mode reports true",
    (marker) => {
      ;(globalThis as Record<string, unknown>)[marker] = true
      mockIsStandaloneChatMode.mockReturnValue(true)
      expect(isStandaloneWebviewExecution()).toBe(false)
    }
  )
})
