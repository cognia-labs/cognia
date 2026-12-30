/** @jest-environment node */

import { getDocumentNavigation } from "./document-navigation"

function newPage() {
  const page = Object.assign(new EventTarget(), {
    requestAnimationFrame: jest.fn((_frame: FrameRequestCallback) => 1),
    cancelAnimationFrame: jest.fn(),
  })
  Object.defineProperty(globalThis, "window", { configurable: true, value: page })
  return page
}

describe("document navigation", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
  })

  it("does not install page handling for a headless host", () => {
    expect(getDocumentNavigation()).toBeUndefined()
    Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis })
    expect(getDocumentNavigation()).toBeUndefined()
  })

  it("resumes the same page after a cancelled navigation without resuming a cancelled caller", async () => {
    const owner = newPage()
    const page = getDocumentNavigation()!
    expect(page.wait()).toBeUndefined()
    const caller = new AbortController()
    owner.dispatchEvent(new Event("beforeunload"))
    owner.dispatchEvent(new Event("beforeunload"))
    const stopped = page.wait(caller.signal)
    const pending = getDocumentNavigation()!.wait()
    expect(pending).toBeInstanceOf(Promise)
    caller.abort()
    await expect(stopped).rejects.toBe(caller.signal.reason)
    expect(owner.requestAnimationFrame).toHaveBeenCalledTimes(1)
    owner.requestAnimationFrame.mock.calls[0]![0](1)
    await expect(pending).resolves.toBeUndefined()
    expect(page.wait()).toBeUndefined()
  })

  it("suspends a cached document even if beforeunload never fired", async () => {
    const owner = newPage()
    const page = getDocumentNavigation()!
    owner.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
    const pending = page.wait()
    expect(pending).toBeInstanceOf(Promise)
    owner.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    await expect(pending).resolves.toBeUndefined()
    expect(page.signal.aborted).toBe(false)
  })

  it("checks the original deadline before waking a cached document with frozen timers", async () => {
    const owner = newPage()
    const page = getDocumentNavigation()!
    owner.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
    let remaining = 100
    const expired = page.wait(undefined, () => remaining)
    const active = page.wait(undefined, () => 50)
    remaining = 0
    owner.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    await expect(expired).rejects.toMatchObject({ name: "TimeoutError" })
    await expect(active).resolves.toBeUndefined()
    expect(page.wait()).toBeUndefined()
  })

  it("retires the old owner without blocking the new document", async () => {
    const owner = newPage()
    const old = getDocumentNavigation()!
    owner.dispatchEvent(new Event("beforeunload"))
    const pending = old.wait()
    owner.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }))
    await expect(pending).rejects.toBe(old.signal.reason)
    expect(owner.cancelAnimationFrame).toHaveBeenCalledWith(1)
    expect(() => old.wait()).toThrow(old.signal.reason)
    newPage()
    expect(getDocumentNavigation()!.wait()).toBeUndefined()
  })
})
