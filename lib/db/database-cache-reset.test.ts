import type { CogniaDB } from "./schema"
import { registerDatabaseCacheReset, resetRegisteredDatabaseCaches } from "./database-cache-reset"

const db = { name: "cognia-test" } as CogniaDB

describe("database cache resets", () => {
  it("runs every registered reset with the database, in registration order", () => {
    const calls: string[] = []
    const first = registerDatabaseCacheReset((target) => calls.push(`first:${target.name}`))
    const second = registerDatabaseCacheReset((target) => calls.push(`second:${target.name}`))
    try {
      resetRegisteredDatabaseCaches(db)
      expect(calls).toEqual(["first:cognia-test", "second:cognia-test"])
    } finally {
      first()
      second()
    }
  })

  it("stops running a reset once it is unregistered", () => {
    const reset = jest.fn()
    const unregister = registerDatabaseCacheReset(reset)
    unregister()
    resetRegisteredDatabaseCaches(db)
    expect(reset).not.toHaveBeenCalled()
  })

  it("lets a failing reset surface instead of hiding stale caches", () => {
    const unregister = registerDatabaseCacheReset(() => {
      throw new Error("reset failed")
    })
    try {
      expect(() => resetRegisteredDatabaseCaches(db)).toThrow("reset failed")
    } finally {
      unregister()
    }
  })
})
