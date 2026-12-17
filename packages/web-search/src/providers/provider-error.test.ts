import { rethrowProviderError } from "./provider-error"

describe("rethrowProviderError", () => {
  it("wraps Error instances preserving message and cause", () => {
    const root = new Error("socket hang up")
    let caught: unknown
    try {
      rethrowProviderError("Bing search failed", root)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe("Bing search failed: socket hang up")
    expect((caught as { cause?: unknown }).cause).toBe(root)
  })

  it("wraps non-empty string errors preserving detail and cause", () => {
    let caught: unknown
    try {
      rethrowProviderError("Google search failed", "upstream reset")
    } catch (e) {
      caught = e
    }
    expect((caught as Error).message).toBe("Google search failed: upstream reset")
    expect((caught as { cause?: unknown }).cause).toBe("upstream reset")
  })

  it("falls back to Unknown error for non-string non-Error throws without losing cause", () => {
    let caught: unknown
    try {
      rethrowProviderError("Exa search failed", { code: 500 })
    } catch (e) {
      caught = e
    }
    expect((caught as Error).message).toBe("Exa search failed: Unknown error")
    expect((caught as { cause?: unknown }).cause).toEqual({ code: 500 })
  })
})
