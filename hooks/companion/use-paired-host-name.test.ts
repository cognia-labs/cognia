import { act, renderHook } from "@testing-library/react"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import { usePairedHostName } from "./use-paired-host-name"

let mockConfig: { hostName?: string } | null = null
jest.mock("@/hooks/companion/use-companion-config", () => ({
  useCompanionConfig: () => ({ config: mockConfig }),
}))

it("names the Host a desktop drives before the one the device is paired with", () => {
  const { result, rerender } = renderHook(() => usePairedHostName())
  expect(result.current).toBeUndefined()
  mockConfig = { hostName: "Studio Mac" }
  rerender()
  expect(result.current).toBe("Studio Mac")
  act(() =>
    useRemoteHostStore.setState({
      hosts: [{ id: "h1", label: "Build box" }] as never,
      activeHostId: "h1",
    })
  )
  expect(result.current).toBe("Build box")
})
