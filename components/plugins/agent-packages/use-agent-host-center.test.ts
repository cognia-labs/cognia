import { act, renderHook, waitFor } from "@testing-library/react"
import { useAgentHostCenter, type AgentHostCenterReaders } from "./use-agent-host-center"

it("waits for Pi, tolerates a failed version probe and refreshes inventory on demand", async () => {
  const readers: AgentHostCenterReaders = {
    readInventory: jest.fn(async () => ({ ok: false, reason: "desktop-required" }) as const),
    detectRuntimes: jest.fn(async () => {
      throw new Error("probe unavailable")
    }),
  }
  const initialProps = { workspaceRoot: "/one", piLoading: true, piSnapshot: null }
  const { result, rerender } = renderHook((input) => useAgentHostCenter(input, readers), {
    initialProps,
  })
  expect(result.current.loading).toBe(true)
  expect(result.current.center).toBeNull()
  rerender({ ...initialProps, piLoading: false })
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.center?.summaries).toHaveLength(6)
  expect(result.current.center?.summaries.find((row) => row.host === "codex")?.status).toBe(
    "desktop-required"
  )
  expect(readers.readInventory).toHaveBeenCalledTimes(1)
  rerender({ ...initialProps, workspaceRoot: "/two", piLoading: false })
  expect(result.current.center).toBeNull()
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(readers.readInventory).toHaveBeenLastCalledWith("/two")
  act(() => result.current.reload())
  expect(result.current.center).toBeNull()
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(readers.readInventory).toHaveBeenCalledTimes(3)
})
