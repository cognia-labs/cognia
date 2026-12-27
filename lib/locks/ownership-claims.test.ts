/** @jest-environment node */
import { hasBrowserWindow, hostLockManager, webLockClaims } from "./ownership-claims"

describe("webLockClaims", () => {
  // Node's own lock manager: the same contract the browsers implement.
  const locks = () => {
    const manager = hostLockManager()
    if (!manager) throw new Error("this Node has no navigator.locks")
    return manager
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

  it("shows a claim to every reader of the same prefix until it is released", async () => {
    const here = webLockClaims(locks(), "test:claims:a:")
    const elsewhere = webLockClaims(locks(), "test:claims:a:")
    const other = webLockClaims(locks(), "test:claims:b:")
    const release = await here.hold("owner-1")
    await expect(elsewhere.held()).resolves.toEqual(new Set(["owner-1"]))
    await expect(other.held()).resolves.toEqual(new Set())
    release()
    await settled()
    await expect(elsewhere.held()).resolves.toEqual(new Set())
  })

  it("rejects a claim the lock manager refuses", async () => {
    const refused = new Error("SecurityError")
    const claims = webLockClaims(
      { request: () => Promise.reject(refused), query: async () => ({}) },
      "test:claims:c:"
    )
    await expect(claims.hold("owner-1")).rejects.toBe(refused)
    await expect(claims.held()).resolves.toEqual(new Set())
  })
})

describe("hasBrowserWindow", () => {
  const scope = globalThis as { window?: unknown; document?: unknown }
  afterEach(() => {
    delete scope.window
    delete scope.document
  })

  it("wants a document, not only the window the headless backend shims", () => {
    expect(hasBrowserWindow()).toBe(false)
    scope.window = globalThis
    expect(hasBrowserWindow()).toBe(false)
    scope.window = { addEventListener: () => undefined }
    expect(hasBrowserWindow()).toBe(false)
    scope.document = {}
    expect(hasBrowserWindow()).toBe(true)
  })
})
