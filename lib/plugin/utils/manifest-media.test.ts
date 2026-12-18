import { collectPluginGalleryItems, galleryItemLabel } from "./manifest-media"

describe("collectPluginGalleryItems", () => {
  it("returns nothing for a manifest without previews", () => {
    expect(collectPluginGalleryItems({ id: "x" })).toEqual([])
    expect(collectPluginGalleryItems(null)).toEqual([])
    expect(collectPluginGalleryItems("not a manifest")).toEqual([])
  })

  it("lists media first, then screenshots, keeping each item's details", () => {
    const items = collectPluginGalleryItems({
      media: [
        {
          type: "video",
          src: "media/walkthrough.mp4",
          poster: "media/poster.png",
          caption: "Walkthrough",
          theme: "dark",
        },
        { type: "audio", src: "https://example.com/clip.ogg" },
      ],
      screenshots: ["shots/a.png"],
    })
    expect(items.map((item) => [item.kind, item.src, item.origin])).toEqual([
      ["video", "media/walkthrough.mp4", "media"],
      ["audio", "https://example.com/clip.ogg", "media"],
      ["image", "shots/a.png", "screenshots"],
    ])
    expect(items[0]).toMatchObject({
      poster: "media/poster.png",
      caption: "Walkthrough",
      theme: "dark",
    })
  })

  it("drops a screenshot that a media item already shows", () => {
    const items = collectPluginGalleryItems({
      media: [{ type: "image", src: "./shots/a.png", caption: "Panel" }],
      screenshots: ["shots/a.png", "shots/b.png"],
    })
    expect(items.map((item) => item.src)).toEqual(["./shots/a.png", "shots/b.png"])
  })

  it("skips malformed entries instead of failing the gallery", () => {
    const items = collectPluginGalleryItems({
      media: [
        { type: "hologram", src: "a.bin" },
        { type: "image" },
        { type: "image", src: "javascript:alert(1)" },
        { type: "image", src: "file:///etc/passwd" },
        "nope",
        null,
        { type: "image", src: "  ok.png  ", theme: "sepia" },
      ],
      screenshots: [42, "", "  ", "javascript:void(0)", "fine.webp"],
    })
    expect(items.map((item) => item.src)).toEqual(["ok.png", "fine.webp"])
    expect(items[0].theme).toBeUndefined()
  })

  it("keeps a poster only on videos", () => {
    const [image] = collectPluginGalleryItems({
      media: [{ type: "image", src: "a.png", poster: "p.png" }],
    })
    expect(image.poster).toBeUndefined()
  })

  it("caps the caption and the number of items", () => {
    const items = collectPluginGalleryItems({
      media: Array.from({ length: 40 }, (_, i) => ({
        type: "image",
        src: `shot-${i}.png`,
        caption: "x".repeat(500),
      })),
    })
    expect(items).toHaveLength(24)
    expect(items[0].caption).toHaveLength(200)
  })
})

describe("galleryItemLabel", () => {
  it("prints host and path for a URL and the path for a packaged file", () => {
    expect(galleryItemLabel("https://cdn.example.com/a/b.png?x=1")).toBe("cdn.example.com/a/b.png")
    expect(galleryItemLabel("./media/walkthrough.mp4")).toBe("media/walkthrough.mp4")
    expect(galleryItemLabel("media\\shot.png")).toBe("media/shot.png")
  })

  it("does not print a data URL's payload", () => {
    expect(galleryItemLabel("data:image/png;base64,AAAA")).toBe("data:image/png;base64")
  })
})
