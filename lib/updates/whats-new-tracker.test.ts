import type { ReleaseNote } from "@/lib/constants/release-notes"
import {
  LAST_SEEN_VERSION_STORAGE_KEY,
  acknowledgeCurrentVersion,
  readPostUpgradeWhatsNew,
  type VersionStorage,
} from "./whats-new-tracker"

function memoryStorage(initial: Record<string, string> = {}): VersionStorage & {
  data: Record<string, string>
} {
  const data = { ...initial }
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => {
      data[key] = value
    },
  }
}

const RELEASES: ReleaseNote[] = [
  { version: "1.2.0", date: "2026-08-01", highlightKeys: ["b"] },
  { version: "1.1.0", date: "2026-07-01", highlightKeys: ["a"] },
]

describe("whats-new-tracker (A08)", () => {
  it("seeds current version quietly on first launch without showing an upgrade banner", () => {
    const storage = memoryStorage()
    expect(readPostUpgradeWhatsNew("1.1.0", { storage, releases: RELEASES })).toBeNull()
    expect(storage.data[LAST_SEEN_VERSION_STORAGE_KEY]).toBe("1.1.0")
  })

  it("returns releases since the previous version when upgraded and stays dismissed after acknowledge", () => {
    const storage = memoryStorage({ [LAST_SEEN_VERSION_STORAGE_KEY]: "1.0.0" })
    const summary = readPostUpgradeWhatsNew("1.2.0", { storage, releases: RELEASES })
    expect(summary).not.toBeNull()
    expect(summary?.previousVersion).toBe("1.0.0")
    expect(summary?.currentVersion).toBe("1.2.0")
    expect(summary?.releases.map((r) => r.version)).toEqual(["1.2.0", "1.1.0"])

    acknowledgeCurrentVersion("1.2.0", storage)
    expect(readPostUpgradeWhatsNew("1.2.0", { storage, releases: RELEASES })).toBeNull()
  })

  it("does not trigger on same version or downgrade", () => {
    const storage = memoryStorage({ [LAST_SEEN_VERSION_STORAGE_KEY]: "1.2.0" })
    expect(readPostUpgradeWhatsNew("1.2.0", { storage, releases: RELEASES })).toBeNull()
    expect(readPostUpgradeWhatsNew("1.1.0", { storage, releases: RELEASES })).toBeNull()
  })
})
