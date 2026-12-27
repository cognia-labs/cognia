import { StrictMode } from "react"
import { render, waitFor } from "@testing-library/react"

const stopWatchingMock = jest.fn()
const watchProviderMock = jest.fn(() => stopWatchingMock)
const uninstallMock = jest.fn()
const installMock = jest.fn(() => uninstallMock)
const certificationStore = { marker: "certification-store" }
const installDesktopCertificationRuntimeMock = jest.fn(async () => certificationStore)
const rebuildCompatibilityProjectionMock = jest.fn<Promise<number>, [unknown]>(async () => 1)
jest.mock("@/lib/ai/routing/install-runtime", () => ({
  installRoutingRuntime: () => installMock(),
}))
jest.mock("@/lib/ai/routing/runtime-deps", () => ({
  watchSemanticRoutingProvider: () => watchProviderMock(),
}))
jest.mock("@/lib/ai/agent/execution/certification-store", () => ({
  installDesktopCertificationRuntime: () => installDesktopCertificationRuntimeMock(),
}))
jest.mock("@/lib/db/agent-compatibility", () => ({
  rebuildCompatibilityProjection: (store: unknown) => rebuildCompatibilityProjectionMock(store),
}))

import { RoutingRuntimeInitializer } from "./routing-runtime-initializer"

beforeEach(() => jest.clearAllMocks())

describe("RoutingRuntimeInitializer", () => {
  it("installs the shared routing runtime once and removes it on unmount", () => {
    const { container, rerender, unmount } = render(<RoutingRuntimeInitializer />)
    rerender(<RoutingRuntimeInitializer />)
    expect(container).toBeEmptyDOMElement()
    expect(installMock).toHaveBeenCalledTimes(1)
    expect(uninstallMock).not.toHaveBeenCalled()
    unmount()
    expect(uninstallMock).toHaveBeenCalledTimes(1)
  })

  it("is installed again after Strict Mode's test unmount", () => {
    render(
      <StrictMode>
        <RoutingRuntimeInitializer />
      </StrictMode>
    )
    expect(installMock.mock.calls.length - uninstallMock.mock.calls.length).toBe(1)
  })

  it("stops watching the semantic provider when the runtime unmounts", () => {
    const { unmount } = render(<RoutingRuntimeInitializer />)
    expect(watchProviderMock).toHaveBeenCalledTimes(1)
    unmount()
    expect(stopWatchingMock).toHaveBeenCalledTimes(1)
  })

  it("hydrates the certification projection once", async () => {
    const { rerender } = render(<RoutingRuntimeInitializer />)
    rerender(<RoutingRuntimeInitializer />)
    await waitFor(() =>
      expect(rebuildCompatibilityProjectionMock).toHaveBeenCalledWith(certificationStore)
    )
    expect(installDesktopCertificationRuntimeMock).toHaveBeenCalledTimes(1)
  })
})
