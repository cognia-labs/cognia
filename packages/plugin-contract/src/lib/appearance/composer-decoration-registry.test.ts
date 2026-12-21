import {
  __resetComposerDecorationsForTesting,
  applyPluginComposerDecorations,
  getComposerDecoration,
  isSafeCssColor,
  isSafeDecorationAssetSrc,
  listComposerDecorations,
  resolveComposerDecorationId,
  revertPluginComposerDecorations,
  subscribeComposerDecorations,
} from "./composer-decoration-registry"
import { BUILTIN_GLACIER_DECORATION_ID } from "../../types/appearance/seasonal"

describe("composer-decoration-registry", () => {
  beforeEach(() => {
    __resetComposerDecorationsForTesting()
  })

  it("exposes the built-in glacier-frost decoration by default", () => {
    const builtin = getComposerDecoration(BUILTIN_GLACIER_DECORATION_ID)
    expect(builtin).toBeDefined()
    expect(builtin?.source).toBe("builtin")
    expect(builtin?.corners?.topRight?.light).toMatch(/^data:image\/svg\+xml/)
    expect(builtin?.topRimCap?.scaleWithContext).toBe(true)
    expect(builtin?.localParticles?.preset).toBe("snow")
  })

  it("registers, resolves, notifies, and reverts plugin decorations cleanly", () => {
    const listener = jest.fn()
    const unsub = subscribeComposerDecorations(listener)

    const result = applyPluginComposerDecorations({
      pluginId: "winter-pack",
      pluginRoot: "/plugins/winter-pack",
      decorations: [
        {
          id: "frost",
          name: "Custom Frost",
          corners: {
            topRight: { light: "assets/tr-l.svg", dark: "assets/tr-d.svg", width: 999, height: 10 },
          },
          topRimCap: {
            light: "assets/cap-l.svg",
            dark: "assets/cap-d.svg",
            heightPx: 80,
            insetPx: 12,
            scaleWithContext: true,
          },
          localParticles: { preset: "snow", intensity: 5, allowHoverHide: true },
          focusGlowColor: { light: "rgba(14,134,198,0.2)", dark: "rgba(88,199,243,0.3)" },
        },
      ],
      resolveAsset: (_root, rel) => `/plugins/winter-pack/${rel}`,
    })

    expect(result.registered).toEqual(["plugin-winter-pack-frost"])
    expect(result.rejected).toEqual([])
    expect(listener).toHaveBeenCalledTimes(1)

    const stored = getComposerDecoration("plugin-winter-pack-frost")
    expect(stored?.corners?.topRight?.width).toBe(260)
    expect(stored?.corners?.topRight?.height).toBe(16)
    expect(stored?.topRimCap?.heightPx).toBe(28)
    expect(stored?.localParticles?.intensity).toBe(1.5)
    expect(resolveComposerDecorationId("frost", "winter-pack")).toBe("plugin-winter-pack-frost")
    expect(listComposerDecorations().length).toBeGreaterThanOrEqual(2)

    expect(revertPluginComposerDecorations("winter-pack")).toBe(1)
    expect(getComposerDecoration("plugin-winter-pack-frost")).toBeUndefined()
    unsub()
  })

  it("rejects remote URLs, path traversal, and active SVG payloads", () => {
    expect(isSafeDecorationAssetSrc("https://evil.example/frost.svg", "p1")).toBe(false)
    expect(isSafeDecorationAssetSrc("/plugins/p1/../../etc/passwd", "p1")).toBe(false)
    expect(isSafeDecorationAssetSrc("/plugins/other/frost.svg", "p1")).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg><script>alert(1)</script></svg>")}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg onload="alert(1)"></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg><image xlink:href="https://evil.example/x.png"/></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg><style>@import url("https://evil.example/x.css");</style></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg/onload="alert(1)"></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg><a href=https://evil.example/x></a></svg>")}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns:x="http://www.w3.org/2000/svg"><x:script>alert(1)</x:script></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<!DOCTYPE svg [<!ENTITY x "1">]><svg/>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg><style>@/*x*/import url("https://evil.example/a.css");</style></svg>')}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg><style>rect{fill:url(blob:https://evil.example/1)}</style></svg>")}`,
        "p1"
      )
    ).toBe(false)
    expect(
      isSafeDecorationAssetSrc(
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg width="10" height="10"><title>Winter&#39;s Frost</title><defs><linearGradient id="g"/></defs><circle r="4" fill="url(#g)"/></svg>')}`,
        "p1"
      )
    ).toBe(true)

    expect(isSafeCssColor("#58c7f3")).toBe(true)
    expect(isSafeCssColor("rgba(88, 199, 243, 0.34)")).toBe(true)
    expect(isSafeCssColor("oklch(0.75 0.14 220)")).toBe(true)
    expect(isSafeCssColor("url(https://evil.example/px.png)")).toBe(false)
    expect(isSafeCssColor("var(--secret)")).toBe(false)

    const res = applyPluginComposerDecorations({
      pluginId: "bad-plugin",
      pluginRoot: "/plugins/bad-plugin",
      decorations: [
        {
          id: "xss",
          name: "Bad",
          topRimCap: {
            light:
              "data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Cscript%3E1%3C%2Fscript%3E%3C%2Fsvg%3E",
            dark: "data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E",
            heightPx: 14,
          },
        },
      ],
      resolveAsset: () => "https://remote.invalid/x.svg",
    })
    expect(res.registered).toEqual([])
    expect(res.rejected).toHaveLength(1)
  })
})
