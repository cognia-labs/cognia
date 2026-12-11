const appendWarningMock = jest.fn()
const debugMock = jest.fn()

jest.mock("@/lib/db/plugins", () => ({
  appendPluginManifestWarning: (id: string, warning: string) => appendWarningMock(id, warning),
}))
jest.mock("@cognia/logging", () => ({
  loggers: { plugin: { debug: (...args: unknown[]) => debugMock(...args) } },
}))

import { persistRuntimeStubWarning, RUNTIME_STUB_WARNINGS } from "./runtime-stub-warning"

beforeEach(() => {
  appendWarningMock.mockReset().mockResolvedValue(true)
  debugMock.mockReset()
})

describe("persistRuntimeStubWarning", () => {
  it("names one code per stubbed runtime", () => {
    expect(RUNTIME_STUB_WARNINGS).toEqual({
      python: "python-runtime-unavailable",
      wasm: "wasm-runtime-unavailable",
      vscode: "vscode-runtime-unavailable",
    })
  })

  it("appends the marker atomically via appendPluginManifestWarning", async () => {
    await persistRuntimeStubWarning("p1", RUNTIME_STUB_WARNINGS.wasm)
    expect(appendWarningMock).toHaveBeenCalledWith("p1", "wasm-runtime-unavailable")
  })

  // Called detached from activate, so a write failure must never propagate.
  it("swallows a write failure and logs it", async () => {
    appendWarningMock.mockRejectedValue(new Error("db closed"))
    await expect(
      persistRuntimeStubWarning("p1", RUNTIME_STUB_WARNINGS.wasm)
    ).resolves.toBeUndefined()
    expect(debugMock).toHaveBeenCalled()
  })
})
