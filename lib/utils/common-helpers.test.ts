import {
  hostOf,
  parsePositiveInt,
  parseTags,
  readFileText,
  safeHttpUrl,
  safeStringify,
  toErrorMessage,
} from "./common-helpers"

describe("common-helpers", () => {
  describe("toErrorMessage", () => {
    it("extracts Error.message", () => {
      expect(toErrorMessage(new Error("boom"), "fallback")).toBe("boom")
    })
    it("extracts non-empty strings and falls back otherwise", () => {
      expect(toErrorMessage("bad input", "fallback")).toBe("bad input")
      expect(toErrorMessage(new Error(""), "fallback")).toBe("fallback")
      expect(toErrorMessage(null, "fallback")).toBe("fallback")
      expect(toErrorMessage(42)).toBe("42")
    })
  })

  describe("safeHttpUrl", () => {
    it("allows http and https URLs", () => {
      expect(safeHttpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1")
      expect(safeHttpUrl("http://localhost:3000")).toBe("http://localhost:3000/")
    })
    it("rejects non-http protocols and invalid strings", () => {
      expect(safeHttpUrl("javascript:alert(1)")).toBeNull()
      expect(safeHttpUrl("data:text/html,hi")).toBeNull()
      expect(safeHttpUrl("not-a-url")).toBeNull()
      expect(safeHttpUrl("")).toBeNull()
      expect(safeHttpUrl(undefined)).toBeNull()
    })
  })

  describe("hostOf", () => {
    it("extracts host with optional port and www stripping, falling back safely", () => {
      expect(hostOf("https://www.example.com:8443/path")).toBe("www.example.com:8443")
      expect(hostOf("https://www.example.com/path", { includePort: false, stripWww: true })).toBe(
        "example.com"
      )
      expect(hostOf("https://docs.cognia.dev:3000", { includePort: false })).toBe("docs.cognia.dev")
      expect(hostOf("not a url")).toBe("not a url")
      expect(hostOf(null)).toBe("")
    })
  })

  describe("readFileText", () => {
    it("reads via FileReader when available", async () => {
      const origFR = globalThis.FileReader
      class MockFileReader {
        result: string | ArrayBuffer | null = null
        error: DOMException | null = null
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        readAsText() {
          this.result = "from-reader"
          this.onload?.()
        }
      }
      globalThis.FileReader = MockFileReader as unknown as typeof FileReader
      try {
        await expect(readFileText({} as File)).resolves.toBe("from-reader")
      } finally {
        globalThis.FileReader = origFR
      }
    })
    it("falls back to file.text() when FileReader is absent", async () => {
      const origFR = globalThis.FileReader
      // @ts-expect-error simulating environment without FileReader
      globalThis.FileReader = undefined
      try {
        const file = { text: () => Promise.resolve("hello") } as unknown as File
        await expect(readFileText(file)).resolves.toBe("hello")
      } finally {
        globalThis.FileReader = origFR
      }
    })
  })

  describe("safeStringify", () => {
    it("formats values and survives circular references and undefined", () => {
      expect(safeStringify({ a: 1 }, 0)).toBe('{"a":1}')
      expect(safeStringify(undefined)).toBe("undefined")
      const circular: Record<string, unknown> = {}
      circular.self = circular
      expect(safeStringify(circular)).toBe("[object Object]")
    })
  })

  describe("parseTags", () => {
    it("trims, drops empties, and deduplicates preserving order", () => {
      expect(parseTags(" alpha, beta , , alpha, gamma ")).toEqual(["alpha", "beta", "gamma"])
      expect(parseTags(" , , ")).toEqual([])
    })
  })

  describe("parsePositiveInt", () => {
    it("parses and rounds positive finite numbers", () => {
      expect(parsePositiveInt(" 15 ")).toBe(15)
      expect(parsePositiveInt("12.6")).toBe(13)
      expect(parsePositiveInt("0")).toBeUndefined()
      expect(parsePositiveInt("-5")).toBeUndefined()
      expect(parsePositiveInt("abc")).toBeUndefined()
      expect(parsePositiveInt("   ")).toBeUndefined()
    })
  })
})
