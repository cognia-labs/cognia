/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { PetRemoteSnapshotError, type PetRemoteClient } from "@/lib/pet/remote/client"
import type { PetRemoteSnapshot } from "@/lib/pet/remote/types"
import {
  PET_REMOTE_SNAPSHOT_POLL_MS,
  petRemoteDndEnd,
  usePetRemoteSnapshot,
  type UsePetRemoteSnapshotDeps,
} from "./use-pet-remote-snapshot"

function snapshot(over: Partial<PetRemoteSnapshot> = {}): PetRemoteSnapshot {
  return {
    availability: { available: true },
    figure: null,
    dndUntil: null,
    hostTime: 1_000,
    conversationId: null,
    ...over,
  }
}

const getSnapshot = jest.fn<Promise<PetRemoteSnapshot>, []>()
const client = { getSnapshot } as unknown as PetRemoteClient
// Stable deps: the hook re-fetches when they change identity.
const deps: UsePetRemoteSnapshotDeps = { getClient: () => client, now: () => 5_000 }

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden })
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  })
}

beforeEach(() => {
  getSnapshot.mockReset()
  setHidden(false)
})

afterEach(() => {
  jest.useRealTimers()
})

describe("usePetRemoteSnapshot", () => {
  it("asks the desktop on mount and stamps the answer with this device's clock", async () => {
    getSnapshot.mockResolvedValue(snapshot())
    const { result } = renderHook(() => usePetRemoteSnapshot(true, deps))
    expect(result.current.snapshot).toBeUndefined()
    await waitFor(() => expect(result.current.snapshot).toBeDefined())
    expect(result.current.fetchedAt).toBe(5_000)
    expect(result.current.error).toBeNull()
  })

  it("asks nothing while disabled, and refresh is a no-op", async () => {
    const { result } = renderHook(() => usePetRemoteSnapshot(false, deps))
    await act(async () => {
      expect(await result.current.refresh()).toBeNull()
    })
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it("keeps the last good snapshot and says why a refresh failed", async () => {
    getSnapshot.mockResolvedValueOnce(snapshot({ dndUntil: 9_000 }))
    const { result } = renderHook(() => usePetRemoteSnapshot(true, deps))
    await waitFor(() => expect(result.current.snapshot).toBeDefined())

    getSnapshot.mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      expect(await result.current.refresh()).toBeNull()
    })
    expect(result.current.error).toBe("unreachable")
    expect(result.current.snapshot?.dndUntil).toBe(9_000)

    getSnapshot.mockRejectedValueOnce(new PetRemoteSnapshotError())
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.error).toBe("invalid")
  })

  it("refreshes when the window regains focus", async () => {
    getSnapshot.mockResolvedValue(snapshot())
    renderHook(() => usePetRemoteSnapshot(true, deps))
    await waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(1))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it("polls while visible, skips while hidden and catches up on becoming visible", async () => {
    jest.useFakeTimers()
    getSnapshot.mockResolvedValue(snapshot())
    const { unmount } = renderHook(() => usePetRemoteSnapshot(true, deps))
    await act(async () => {
      await Promise.resolve()
    })
    expect(getSnapshot).toHaveBeenCalledTimes(1)

    await act(async () => {
      jest.advanceTimersByTime(PET_REMOTE_SNAPSHOT_POLL_MS)
    })
    expect(getSnapshot).toHaveBeenCalledTimes(2)

    setHidden(true)
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await act(async () => {
      jest.advanceTimersByTime(PET_REMOTE_SNAPSHOT_POLL_MS * 2)
    })
    expect(getSnapshot).toHaveBeenCalledTimes(2)

    setHidden(false)
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(getSnapshot).toHaveBeenCalledTimes(3)

    unmount()
    await act(async () => {
      jest.advanceTimersByTime(PET_REMOTE_SNAPSHOT_POLL_MS * 3)
    })
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it("lets only the newest refresh write", async () => {
    let finishFirst!: (s: PetRemoteSnapshot) => void
    getSnapshot
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(snapshot({ hostTime: 2 }))
    const { result } = renderHook(() => usePetRemoteSnapshot(true, deps))
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.snapshot?.hostTime).toBe(2)
    await act(async () => {
      finishFirst(snapshot({ hostTime: 1 }))
    })
    expect(result.current.snapshot?.hostTime).toBe(2)
  })

  it("drops the previous host's snapshot when the host changes", async () => {
    getSnapshot.mockResolvedValueOnce(snapshot({ hostTime: 1 }))
    let finishSecond!: (s: PetRemoteSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise((resolve) => (finishSecond = resolve)))
    const { result, rerender } = renderHook(
      ({ hostId }: { hostId: string }) => usePetRemoteSnapshot(true, { ...deps, hostId }),
      { initialProps: { hostId: "a" } }
    )
    await waitFor(() => expect(result.current.snapshot?.hostTime).toBe(1))
    rerender({ hostId: "b" })
    expect(result.current.snapshot).toBeUndefined()
    await act(async () => {
      finishSecond(snapshot({ hostTime: 7 }))
    })
    expect(result.current.snapshot?.hostTime).toBe(7)
  })
})

describe("petRemoteDndEnd", () => {
  it("places the host's remainder on this device's clock", () => {
    const snap = snapshot({ hostTime: 1_000, dndUntil: 61_000 })
    // The phone's clock is far off the desktop's; only the remainder counts.
    expect(petRemoteDndEnd(snap, 500_000)).toBe(560_000)
  })

  it("reads null with no snapshot, no do not disturb or no fetch time", () => {
    expect(petRemoteDndEnd(undefined, 1)).toBeNull()
    expect(petRemoteDndEnd(snapshot(), 1)).toBeNull()
    expect(petRemoteDndEnd(snapshot({ dndUntil: 5_000 }), null)).toBeNull()
  })

  it("never ends before the fetch, even for a host stamp past its own end", () => {
    expect(petRemoteDndEnd(snapshot({ hostTime: 9_000, dndUntil: 5_000 }), 100)).toBe(100)
  })
})
