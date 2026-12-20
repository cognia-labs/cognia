import {
  buildGlacierCornerBottomLeftSvg,
  buildGlacierCornerTopRightSvg,
  buildGlacierSnowdriftCapSvg,
} from "./glacier-art"

describe("glacier-art SVG generators", () => {
  it.each(["light", "dark"] as const)(
    "produces safe static SVG data URLs with explicit dimensions for %s",
    (variant) => {
      const assets = [
        buildGlacierCornerTopRightSvg(variant),
        buildGlacierCornerBottomLeftSvg(variant),
        buildGlacierSnowdriftCapSvg(variant),
      ]
      for (const dataUrl of assets) {
        expect(dataUrl.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true)
        const decoded = decodeURIComponent(dataUrl.split(",")[1] ?? "")
        expect(decoded).toContain("<svg ")
        expect(decoded).toContain('width="')
        expect(decoded).toContain('height="')
        expect(decoded.toLowerCase()).not.toContain("<script")
        expect(decoded.toLowerCase()).not.toMatch(/\son[a-z]+\s*=/)
        expect(decoded.toLowerCase()).not.toContain("javascript:")
      }
    }
  )

  it("distinguishes light and dark palettes", () => {
    expect(buildGlacierCornerTopRightSvg("dark")).not.toBe(buildGlacierCornerTopRightSvg("light"))
    expect(buildGlacierSnowdriftCapSvg("dark")).not.toBe(buildGlacierSnowdriftCapSvg("light"))
  })
})
