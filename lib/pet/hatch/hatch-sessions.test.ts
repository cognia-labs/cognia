import {
  HATCH_SESSION_TTL_MS,
  HATCH_SESSIONS_STORAGE_KEY,
  MAX_HATCH_SESSIONS,
  hatchSessionRecord,
  markHatchImported,
  rememberHatchSession,
} from "./hatch-sessions"

function memoryStorage(initial?: string) {
  const values = new Map<string, string>()
  if (initial !== undefined) values.set(HATCH_SESSIONS_STORAGE_KEY, initial)
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: jest.fn((key: string, value: string) => void values.set(key, value)),
    raw: () => values.get(HATCH_SESSIONS_STORAGE_KEY),
  }
}

describe("hatch sessions", () => {
  it("knows a conversation the launcher opened, and no other", () => {
    const storage = memoryStorage()
    rememberHatchSession("s1", 1000, storage)
    expect(hatchSessionRecord("s1", 1000, storage)).toEqual({ sessionId: "s1", startedAt: 1000 })
    expect(hatchSessionRecord("s2", 1000, storage)).toBeNull()
  })

  it("forgets a hatch conversation once it is old", () => {
    const storage = memoryStorage()
    rememberHatchSession("s1", 0, storage)
    expect(hatchSessionRecord("s1", HATCH_SESSION_TTL_MS - 1, storage)).not.toBeNull()
    expect(hatchSessionRecord("s1", HATCH_SESSION_TTL_MS, storage)).toBeNull()
  })

  it("keeps only the most recent conversations", () => {
    const storage = memoryStorage()
    for (let index = 0; index < MAX_HATCH_SESSIONS + 3; index += 1) {
      rememberHatchSession(`s${index}`, 1000 + index, storage)
    }
    expect(JSON.parse(storage.raw()!)).toHaveLength(MAX_HATCH_SESSIONS)
    expect(hatchSessionRecord("s0", 2000, storage)).toBeNull()
    expect(hatchSessionRecord(`s${MAX_HATCH_SESSIONS + 2}`, 2000, storage)).not.toBeNull()
  })

  it("notes what a conversation's offer installed", () => {
    const storage = memoryStorage()
    rememberHatchSession("s1", 1000, storage)
    const imported = { dir: "/tmp/pet", packId: "momo", displayName: "Momo" }
    markHatchImported("s1", imported, 1000, storage)
    expect(hatchSessionRecord("s1", 1000, storage)?.imported).toEqual(imported)
    // An unknown conversation is not added by a mark.
    markHatchImported("s9", imported, 1000, storage)
    expect(hatchSessionRecord("s9", 1000, storage)).toBeNull()
  })

  it("tolerates a corrupt, foreign or unavailable store", () => {
    expect(hatchSessionRecord("s1", 1000, memoryStorage("{not json"))).toBeNull()
    const foreign = memoryStorage(
      JSON.stringify([{ sessionId: 3 }, "x", { sessionId: "s1", startedAt: 1000 }])
    )
    expect(hatchSessionRecord("s1", 1000, foreign)).toEqual({ sessionId: "s1", startedAt: 1000 })
    expect(() => rememberHatchSession("s1", 1000, null)).not.toThrow()
    expect(hatchSessionRecord("s1", 1000, null)).toBeNull()
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError")
      },
    }
    expect(() => rememberHatchSession("s1", 1000, full)).not.toThrow()
  })
})
