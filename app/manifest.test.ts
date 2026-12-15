import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { MetadataRoute } from "next"

/**
 * Icons live under `public/icons/` (192/512 standard + 512 maskable),
 * derived from the full-bleed portrait in `src-tauri/icons/icon.png`.
 * The maskable variant adds its own opaque safe area.
 * The Apple Touch Icon is served via the Next.js `app/apple-icon.png`
 * file convention and the favicon via `app/favicon.ico`.
 */
const file = join(process.cwd(), "public/manifest.webmanifest")
const manifest = (): MetadataRoute.Manifest => JSON.parse(readFileSync(file, "utf8"))

describe("Web App Manifest", () => {
  it("is served directly from public without compiling an on-demand metadata route", () => {
    expect(existsSync(file)).toBe(true)
    expect(existsSync(join(process.cwd(), "app/manifest.ts"))).toBe(false)
  })

  it("returns a complete MetadataRoute.Manifest with PWA-installable shape", () => {
    const m = manifest()

    expect(m.name).toBe("Cognia")
    expect(m.short_name).toBe("Cognia")
    expect(m.display).toBe("standalone")
    expect(m.start_url).toBe("/")
    expect(m.theme_color).toBeTruthy()
    expect(m.background_color).toBeTruthy()
  })

  it("declares both standard + maskable icons", () => {
    const m = manifest()
    const icons = m.icons ?? []

    const standard = icons.filter((i) => i.purpose === undefined)
    const maskable = icons.filter((i) => i.purpose === "maskable")

    expect(standard.length).toBeGreaterThan(0)
    expect(maskable.length).toBeGreaterThan(0)
    // Every icon points at a real file under /icons/
    for (const icon of icons) {
      expect(icon.src).toMatch(/^\/icons\/.+\.(svg|png)$/u)
    }
  })

  it("declares a share target the static export can actually receive", () => {
    // `app/share-target/page.tsx` shipped with a full session picker and no way
    // in for an installed PWA: only Android's native SEND intent reached it.
    const m = manifest()
    const target = (m as { share_target?: Record<string, unknown> }).share_target
    expect(target).toBeDefined()
    expect(target?.action).toBe("/share-target")
    // GET is forced, not chosen. A POST target needs a server to receive the
    // form and this app has no `app/api/` at runtime.
    expect(target?.method).toBe("GET")
  })

  it("maps every share param the page reads, and no others", () => {
    const m = manifest()
    const params = (m as { share_target?: { params?: Record<string, string> } }).share_target
      ?.params
    // Declaring a param the page ignores silently drops what the user shared,
    // so this pins the two sides together.
    expect(params).toEqual({ title: "title", text: "text", url: "url" })
  })

  it("pins an explicit app identity so start_url churn cannot orphan installs", () => {
    // Without `id`, Chrome derives identity from start_url — changing it later
    // would register a brand-new app (fresh storage, lost window state).
    expect(manifest().id).toBe("/")
  })

  it("focuses the existing window on launch instead of multiplying windows", () => {
    expect(manifest().launch_handler).toEqual({ client_mode: "focus-existing" })
  })

  it("scopes the app to the deployment root", () => {
    const m = manifest()
    expect(m.start_url).toBe("/")
    expect(m.scope).toBe("/")
  })

  it("declares shortcuts only to routes that exist in the static export", () => {
    const shortcuts = manifest().shortcuts ?? []
    expect(shortcuts.length).toBeGreaterThan(0)
    for (const shortcut of shortcuts) {
      // Guard: a shortcut to a missing route 404s inside the installed window.
      expect(shortcut.url).toMatch(/^\/[a-z-]*$/u)
      expect(shortcut.icons?.length).toBeGreaterThan(0)
    }
  })

  it("ships screenshots for the rich install dialog (wide + narrow)", () => {
    const shots = manifest().screenshots ?? []
    // Chrome's rich install UI needs both form factors to look right.
    expect(shots.some((s) => s.form_factor === "wide")).toBe(true)
    expect(shots.some((s) => s.form_factor === "narrow")).toBe(true)
    for (const shot of shots) {
      expect(shot.src).toMatch(/^\/pwa\/screenshots\/.+\.png$/u)
      expect(shot.sizes).toMatch(/^\d+x\d+$/u)
    }
  })

  it("registers web+cognia protocol handling through the existing deep-link page", () => {
    const handlers = manifest().protocol_handlers ?? []
    expect(handlers).toEqual([{ protocol: "web+cognia", url: "/deep-link?u=%s" }])
  })
})
