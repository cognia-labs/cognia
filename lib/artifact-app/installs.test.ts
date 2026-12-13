import type { ArtifactAppInstall } from "@/types/artifact-app/install"

jest.mock("@/lib/db/schema", () => ({
  getDb: jest.fn(),
  onActiveDatabaseChange: jest.fn(),
}))
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  getActiveRuntimeTargetContext: jest.fn(() => null),
  LOCAL_HOST_TARGET_ID: "local-host",
}))
import { getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import {
  currentInstalls,
  inStandaloneTarget,
  installedArtifactIds,
  refreshInstalls,
  resetInstallTrackingForTests,
  startInstallTracking,
  subscribeInstalls,
} from "./installs"

const toArray = jest.fn<Promise<ArtifactAppInstall[]>, []>()
const row = (installId: string, artifactId: string) =>
  ({ installId, artifactId }) as ArtifactAppInstall

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

// The view reads only where IndexedDB exists; the node environment has none.
const realIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB
beforeAll(() => {
  ;(globalThis as { indexedDB?: unknown }).indexedDB = {}
})
afterAll(() => {
  ;(globalThis as { indexedDB?: unknown }).indexedDB = realIndexedDb
})

beforeEach(() => {
  resetInstallTrackingForTests()
  toArray.mockReset()
  ;(getDb as jest.Mock).mockReturnValue({ artifactAppInstalls: { toArray } })
  ;(onActiveDatabaseChange as jest.Mock).mockReset().mockReturnValue(() => undefined)
})

describe("the installed view", () => {
  it("is unknown until the first read, then lists the installed artifacts", async () => {
    expect(installedArtifactIds()).toBeNull()
    expect(currentInstalls()).toBeNull()
    toArray.mockResolvedValueOnce([row("i1", "a1"), row("i2", "a2")])
    const listener = jest.fn()
    subscribeInstalls(listener)
    await refreshInstalls()
    expect(installedArtifactIds()).toEqual(new Set(["a1", "a2"]))
    expect(currentInstalls()?.map((install) => install.installId)).toEqual(["i1", "i2"])
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("goes back to unknown when the database cannot be read", async () => {
    toArray.mockResolvedValueOnce([row("i1", "a1")])
    await refreshInstalls()
    toArray.mockRejectedValueOnce(new Error("locked"))
    await refreshInstalls()
    expect(installedArtifactIds()).toBeNull()
  })

  it("drops a read that a newer one overtook", async () => {
    const slow = deferred<ArtifactAppInstall[]>()
    toArray.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([row("i2", "a2")])
    const first = refreshInstalls()
    await refreshInstalls()
    slow.resolve([row("i1", "a1")])
    await first
    expect(installedArtifactIds()).toEqual(new Set(["a2"]))
  })

  it("forgets the old account's installs the moment the database switches", async () => {
    toArray.mockResolvedValue([row("i1", "a1")])
    startInstallTracking()
    startInstallTracking()
    expect(onActiveDatabaseChange).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(installedArtifactIds()).toEqual(new Set(["a1"]))
    const next = deferred<ArtifactAppInstall[]>()
    toArray.mockReturnValueOnce(next.promise)
    const onChange = (onActiveDatabaseChange as jest.Mock).mock.calls[0][0] as () => void
    onChange()
    expect(installedArtifactIds()).toBeNull()
    next.resolve([])
    await next.promise
    await Promise.resolve()
    expect(installedArtifactIds()).toEqual(new Set())
  })
})

describe("without IndexedDB", () => {
  it("knows nothing can be installed, without reading", async () => {
    delete (globalThis as { indexedDB?: unknown }).indexedDB
    try {
      await refreshInstalls()
      expect(installedArtifactIds()).toEqual(new Set())
      expect(toArray).not.toHaveBeenCalled()
    } finally {
      ;(globalThis as { indexedDB?: unknown }).indexedDB = {}
    }
  })
})

describe("inStandaloneTarget", () => {
  const scope = (targetId: string) => ({ accountId: "acct_a", targetId, routingGeneration: 1 })

  it("is true for the desktop's own local Host, which the account unlock routes to", () => {
    ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValueOnce(scope("local-host"))
    expect(inStandaloneTarget()).toBe(true)
  })

  it("is false for another Host, a phone, or no unlocked account", () => {
    ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValueOnce(scope("desktop-studio"))
    expect(inStandaloneTarget()).toBe(false)
    ;(getActiveRuntimeTargetContext as jest.Mock).mockReturnValueOnce(scope("mobile-companion"))
    expect(inStandaloneTarget()).toBe(false)
    expect(inStandaloneTarget()).toBe(false)
  })
})
