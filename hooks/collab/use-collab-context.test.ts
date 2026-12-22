/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useCollabContext } from "./use-collab-context"

it("answers only for the organization it was asked about", async () => {
  const resolved = { orgId: "org_a" } as CurrentCollabContext
  const resolve = jest.fn(async () => resolved)
  const { result, rerender } = renderHook((orgId: string) => useCollabContext(orgId, resolve), {
    initialProps: "org_a",
  })
  expect(result.current).toBeNull()
  await waitFor(() => expect(result.current).toBe(resolved))
  rerender("org_b")
  expect(result.current).toBeNull()
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
  expect(result.current).toBeNull()
})
