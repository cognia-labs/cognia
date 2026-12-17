/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, renderHook, waitFor } from "@testing-library/react"
import { useActionCooldown } from "./use-action-cooldown"
import { getDb } from "@/lib/db/schema"
import { upsertPetProfile } from "@/lib/db/pet"
import { createDefaultProfile } from "@/lib/pet/defaults"
import { INTERACTION_COOLDOWN_MS } from "@/lib/pet/interaction/gate"
import { projectPetProfileForSync } from "@/lib/pet/sync/pet-sync"
import { getWindowRole } from "@/lib/platform/window-role"
import { usePetStore } from "@/stores/pet/pet-store"

jest.mock("@/lib/platform/window-role", () => ({
  ...jest.requireActual("@/lib/platform/window-role"),
  getWindowRole: jest.fn(() => "main"),
}))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().petProfile.clear()
}, 30_000)

async function seedGate(lastAtByKind: Record<string, number>) {
  await upsertPetProfile({
    ...createDefaultProfile("acct-1", 0),
    interactionGate: { lastAtByKind },
  })
}

describe("useActionCooldown", () => {
  it.each(["popup", "overlay"] as const)(
    "uses the live main profile in %s, stops ticking and forgets the old account",
    async (role) => {
      jest.mocked(getWindowRole).mockReturnValue(role)
      const get = jest.spyOn(getDb().petProfile, "get")
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
      try {
        const profile = projectPetProfileForSync(createDefaultProfile("acct-1", 0))
        const publish = (at: number) =>
          act(() =>
            usePetStore.getState().setProfileSnapshot({
              profile: { ...profile, interactionGate: { lastAtByKind: { fed: at } } },
              binding: null,
            })
          )
        let renders = 0
        const { result, unmount } = renderHook(() => {
          renders++
          return useActionCooldown().remaining("fed")
        })
        expect(result.current).toBe(0)
        act(() => {
          jest.advanceTimersByTime(30000)
        })
        publish(Date.now() - 5000)
        expect(result.current).toBe(0)
        publish(Date.now())
        expect(result.current).toBe(INTERACTION_COOLDOWN_MS.fed)
        act(() => {
          jest.advanceTimersByTime(250)
        })
        expect(result.current).toBe(INTERACTION_COOLDOWN_MS.fed - 250)
        act(() => {
          jest.advanceTimersByTime(INTERACTION_COOLDOWN_MS.fed - 250)
        })
        expect(result.current).toBe(0)
        const settled = renders
        act(() => {
          jest.advanceTimersByTime(5000)
        })
        expect(renders).toBe(settled)
        publish(Date.now())
        act(() => usePetStore.getState().setProfileSnapshot(null))
        expect(result.current).toBe(0)
        expect(get).not.toHaveBeenCalled()
        unmount()
      } finally {
        get.mockRestore()
        jest.useRealTimers()
        jest.mocked(getWindowRole).mockReturnValue("main")
        usePetStore.setState({ profileSnapshot: null })
      }
    }
  )

  it("reports zero remaining when nothing has been used", async () => {
    await seedGate({})
    const { result } = renderHook(() => useActionCooldown())
    await waitFor(() => expect(result.current.remaining("fed")).toBe(0))
  })

  it("projects the deadline the controller persisted", async () => {
    // The hook no longer starts cooldowns. It reads the one row the controller
    // writes, which is why every surface now agrees.
    await seedGate({ fed: Date.now() })
    const { result } = renderHook(() => useActionCooldown())
    await waitFor(() => expect(result.current.remaining("fed")).toBeGreaterThan(0))
    expect(result.current.remaining("fed")).toBeLessThanOrEqual(INTERACTION_COOLDOWN_MS.fed)
    expect(result.current.remaining("slept")).toBe(0)
  })

  it("clamps an elapsed deadline to zero", async () => {
    await seedGate({ fed: Date.now() - INTERACTION_COOLDOWN_MS.fed - 10 })
    const { result } = renderHook(() => useActionCooldown())
    await waitFor(() => expect(result.current.remaining("fed")).toBe(0))
  })

  it("ignores a malformed stored deadline rather than reporting nonsense", async () => {
    await seedGate({ fed: Number.NaN } as unknown as Record<string, number>)
    const { result } = renderHook(() => useActionCooldown())
    await waitFor(() => expect(result.current.remaining("fed")).toBe(0))
  })
})

describe("the countdown ticker", () => {
  it("re-renders while a cooldown is running, so the number actually counts down", async () => {
    // The whole point of the 250ms interval. Nothing else re-renders this
    // hook, so without it the button stays greyed out at a stale number until
    // some unrelated render happens to come along.
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const startedAt = Date.now()
      await seedGate({ treated: startedAt })
      const { result } = renderHook(() => useActionCooldown())
      await waitFor(() => expect(result.current.remaining("treated")).toBeGreaterThan(0))

      const first = result.current.remaining("treated")
      await act(async () => {
        jest.advanceTimersByTime(1000)
      })
      const second = result.current.remaining("treated")
      expect(second).toBeLessThan(first)
    } finally {
      jest.useRealTimers()
    }
  })
})
