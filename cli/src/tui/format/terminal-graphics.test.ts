import {
  buildImageEscape,
  buildPositionedImageEscape,
  canRenderInlineImage,
  computeImageCellSize,
  detectGraphics,
  iterm2Escape,
  kittyDeleteAllImages,
  kittyDeleteImage,
  kittyEscape,
  kittyEscapeChunked,
  readImageDimensions,
  stableImageId,
} from "./terminal-graphics"

describe("terminal graphics", () => {
  describe("detectGraphics", () => {
    it("detects iTerm2 from TERM_PROGRAM", () => {
      expect(detectGraphics({ TERM_PROGRAM: "iTerm.app" })).toBe("iterm2")
    })

    it("detects WezTerm (iTerm2-compatible) from TERM_PROGRAM", () => {
      expect(detectGraphics({ TERM_PROGRAM: "WezTerm" })).toBe("iterm2")
    })

    it("detects kitty from TERM", () => {
      expect(detectGraphics({ TERM: "xterm-kitty" })).toBe("kitty")
    })

    it("detects kitty from KITTY_WINDOW_ID env", () => {
      expect(detectGraphics({ KITTY_WINDOW_ID: "1" })).toBe("kitty")
    })

    it("returns none for a plain terminal", () => {
      expect(detectGraphics({ TERM: "xterm-256color" })).toBe("none")
    })

    it("returns none for an empty environment", () => {
      expect(detectGraphics({})).toBe("none")
    })

    it("prefers kitty over iterm2 when both signals present", () => {
      expect(detectGraphics({ TERM: "xterm-kitty", TERM_PROGRAM: "iTerm.app" })).toBe("kitty")
    })

    it("is case-insensitive for TERM_PROGRAM matching", () => {
      expect(detectGraphics({ TERM_PROGRAM: "iterm.app" })).toBe("iterm2")
    })

    it("detects Ghostty as kitty-protocol capable (P38)", () => {
      expect(detectGraphics({ TERM_PROGRAM: "ghostty" })).toBe("kitty")
      expect(detectGraphics({ GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app" })).toBe("kitty")
    })
  })

  describe("iterm2Escape", () => {
    it("builds an iTerm2 inline-image escape", () => {
      const esc = iterm2Escape(Buffer.from("PNG"), "x.png")
      expect(esc.startsWith("\x1b]1337;File=")).toBe(true)
      expect(esc.endsWith("\x07")).toBe(true)
    })

    it("base64-encodes the name and embeds the byte size", () => {
      const data = Buffer.from("PNG")
      const esc = iterm2Escape(data, "x.png")
      const expectedName = Buffer.from("x.png").toString("base64")
      expect(esc).toContain(`name=${expectedName}`)
      expect(esc).toContain(`size=${data.length}`)
      expect(esc).toContain("inline=1")
    })

    it("embeds the base64 payload after the colon", () => {
      const data = Buffer.from("PNG")
      const esc = iterm2Escape(data, "x.png")
      const payload = data.toString("base64")
      expect(esc).toContain(`:${payload}`)
    })

    it("includes width and height when provided", () => {
      const esc = iterm2Escape(Buffer.from("PNG"), "x.png", {
        width: "40",
        height: "20",
      })
      expect(esc).toContain("width=40")
      expect(esc).toContain("height=20")
    })

    it("omits width and height when not provided", () => {
      const esc = iterm2Escape(Buffer.from("PNG"), "x.png")
      expect(esc).not.toContain("width=")
      expect(esc).not.toContain("height=")
    })
  })

  describe("kittyEscape", () => {
    it("produces a kitty graphics APC sequence", () => {
      const esc = kittyEscape(Buffer.from("PNG"), "x.png")
      expect(esc.startsWith("\x1b_G")).toBe(true)
      expect(esc.endsWith("\x1b\\")).toBe(true)
    })

    it("uses a=T (transmit and display) and f=100 (PNG)", () => {
      const esc = kittyEscape(Buffer.from("PNG"), "x.png")
      expect(esc).toContain("a=T")
      expect(esc).toContain("f=100")
    })

    it("embeds the base64 payload after the control separator", () => {
      const data = Buffer.from("PNG")
      const esc = kittyEscape(data, "x.png")
      const payload = data.toString("base64")
      expect(esc).toContain(`;${payload}`)
    })
  })

  describe("kittyEscapeChunked", () => {
    it("emits a single q=2,m=0 chunk for a small image (P38)", () => {
      const esc = kittyEscapeChunked(Buffer.from("PNG"))
      expect(esc.startsWith("\x1b_Ga=T,f=100,q=2,m=0;")).toBe(true)
      expect((esc.match(/\x1b_G/g) ?? []).length).toBe(1)
    })

    it("splits a large image across APC chunks with q=2,m=1 then a final m=0 (P38)", () => {
      const big = Buffer.alloc(4096, 1)
      const esc = kittyEscapeChunked(big)
      const chunks = esc.split("\x1b\\").filter(Boolean)
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks[0].startsWith("\x1b_Ga=T,f=100,q=2,m=1;")).toBe(true)
      expect(chunks[1].startsWith("\x1b_Gm=")).toBe(true)
      expect(chunks[chunks.length - 1]).toContain("m=0;")
    })
  })

  describe("buildImageEscape", () => {
    it("dispatches by protocol, enforces PNG for kitty, adds bounds & tmux DCS passthrough (P38)", () => {
      const data = Buffer.from("PNG")
      expect(buildImageEscape("iterm2", data, "x")?.startsWith("\x1b]1337;")).toBe(true)
      const kitty = buildImageEscape("kitty", data, "x")
      expect(kitty).toContain("q=2")
      expect(kitty).toContain("c=60,r=20")
      expect(buildImageEscape("kitty", data, "x", { mediaType: "image/jpeg" })).toBeNull()
      const tmuxWrapped = buildImageEscape("kitty", data, "x", { env: { TMUX: "/tmp/tmux-1" } })
      expect(tmuxWrapped?.startsWith("\x1bPtmux;\x1b\x1b_G")).toBe(true)
      expect(buildImageEscape("none", data, "x")).toBeNull()
      const itermBounded = buildImageEscape("iterm2", data, "x")
      expect(itermBounded).toContain("width=60;height=20;preserveAspectRatio=1:")
    })
  })

  describe("readImageDimensions & computeImageCellSize", () => {
    it("reads PNG, GIF, JPEG, and WebP header dimensions", () => {
      const png = Buffer.alloc(24)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
      png.write("IHDR", 12, "ascii")
      png.writeUInt32BE(800, 16)
      png.writeUInt32BE(400, 20)
      expect(readImageDimensions(png)).toEqual({ width: 800, height: 400 })

      const gif = Buffer.alloc(10)
      gif.write("GIF89a", 0, "ascii")
      gif.writeUInt16LE(320, 6)
      gif.writeUInt16LE(240, 8)
      expect(readImageDimensions(gif)).toEqual({ width: 320, height: 240 })

      const jpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x90, 0x02, 0x80, 0x03, 0x01, 0xff, 0xd9,
      ])
      expect(readImageDimensions(jpeg)).toEqual({ width: 640, height: 400 })

      const webp = Buffer.alloc(30)
      webp.write("RIFF", 0, "ascii")
      webp.write("WEBP", 8, "ascii")
      webp.write("VP8X", 12, "ascii")
      // 1024-1 = 1023 (0x0003ff), 768-1 = 767 (0x0002ff)
      webp[24] = 0xff
      webp[25] = 0x03
      webp[26] = 0x00
      webp[27] = 0xff
      webp[28] = 0x02
      webp[29] = 0x00
      expect(readImageDimensions(webp)).toEqual({ width: 1024, height: 768 })

      expect(readImageDimensions(Buffer.from("not-an-image"))).toBeNull()
    })

    it("computes bounded cell sizes preserving aspect ratio and capping tiny icons", () => {
      const wide = computeImageCellSize({ width: 1600, height: 400 }, { maxCols: 60, maxRows: 16 })
      expect(wide.cols).toBeLessThanOrEqual(60)
      expect(wide.rows).toBeLessThanOrEqual(16)
      expect(wide.cols).toBeGreaterThan(wide.rows)

      const icon = computeImageCellSize({ width: 32, height: 32 }, { maxCols: 60, maxRows: 16 })
      expect(icon.cols).toBeLessThanOrEqual(4)
      expect(icon.rows).toBeLessThanOrEqual(2)

      expect(computeImageCellSize(null, { maxCols: 30, maxRows: 6 })).toEqual({
        cols: 30,
        rows: 6,
      })
    })
  })

  describe("positioned & deletion escapes", () => {
    it("wraps cursor save/move/restore with Kitty C=1, i=<id> and emits targeted/all deletes", () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const id = stableImageId("cell-1:0")
      expect(id).toBeGreaterThan(0)
      expect(canRenderInlineImage("kitty", png, "image/png")).toBe(true)
      expect(canRenderInlineImage("kitty", png, "image/jpeg")).toBe(false)

      const seq = buildPositionedImageEscape("kitty", png, "img", {
        row: 4,
        col: 5,
        maxCols: 20,
        maxRows: 8,
        imageId: id,
      })
      expect(seq).toContain(`\x1b7\x1b[4;5H\x1b_Ga=T,f=100,q=2,i=${id},C=1,c=20,r=8,m=0;`)
      expect(seq?.endsWith("\x1b8")).toBe(true)
      expect(kittyDeleteImage(id)).toBe(`\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`)
      expect(kittyDeleteAllImages({ TMUX: "1" })).toBe(
        "\x1bPtmux;\x1b\x1b_Ga=d,d=a,q=2\x1b\x1b\\\x1b\\"
      )
    })
  })
})
