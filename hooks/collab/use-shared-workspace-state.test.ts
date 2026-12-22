/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { replaceCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { useSharedWorkspaceState } from "./use-shared-workspace-state"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(() => restoreDb())

const row = (state?: "archived") => ({
  id: "w1",
  orgId: "org_a",
  name: "W",
  createdAt: 1,
  updatedAt: 1,
  fetchedAt: 1,
  ...(state ? { state } : {}),
})

it("follows the mirror of this org, and tells unknown from not shared", async () => {
  await replaceCollabWorkspaces("org_a", [row("archived")])
  const { result, rerender } = renderHook(({ org }) => useSharedWorkspaceState(org, "w1"), {
    initialProps: { org: undefined as string | null | undefined },
  })
  expect(result.current).toBeUndefined()
  rerender({ org: "org_a" })
  await waitFor(() => expect(result.current).toBe("archived"))
  await act(() => replaceCollabWorkspaces("org_a", [row()]))
  await waitFor(() => expect(result.current).toBe("active"))
  rerender({ org: "org_b" })
  await waitFor(() => expect(result.current).toBeNull())
})
