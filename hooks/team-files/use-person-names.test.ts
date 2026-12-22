/** @jest-environment jsdom */
import { renderHook, waitFor } from "@testing-library/react"

import { upsertUser } from "@/lib/db/identity"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import { usePersonNames } from "./use-person-names"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

it("names the people it knows and leaves the others out", async () => {
  await upsertUser({ id: "usr_bob", displayName: "Bob", createdAt: 1, updatedAt: 1 })
  const { result, rerender } = renderHook(({ ids }) => usePersonNames(ids), {
    initialProps: { ids: ["usr_bob", "usr_new", "usr_bob"] },
  })
  await waitFor(() => expect([...result.current]).toEqual([["usr_bob", "Bob"]]))
  rerender({ ids: [] })
  await waitFor(() => expect(result.current.size).toBe(0))
})
