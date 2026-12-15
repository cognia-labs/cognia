// Geist ships as a self-hosted local font package; its font/* entrypoints call
// next/font/local, which only works under the Next.js compiler. Stub them so the
// layout renders under Jest with the same CSS variables production emits.
jest.mock("geist/font/sans", () => ({
  GeistSans: { variable: "--font-geist-sans" },
}))
jest.mock("geist/font/mono", () => ({
  GeistMono: { variable: "--font-geist-mono" },
}))

jest.mock("next-intl/server", () => ({
  getLocale: jest.fn(async () => "en"),
}))

import { renderToStaticMarkup } from "react-dom/server"
import { WebVitalsReporter } from "@/components/providers/initializers/web-vitals-reporter"
import RootLayout, { metadata } from "./layout"

describe("RootLayout", () => {
  it("emits startup recovery as the first native script without a Next runtime queue", async () => {
    const tree = await RootLayout({ children: <main>content</main> })
    const head = tree.props.children[0]
    const recovery = head.props.children[0]
    expect(recovery.type).toBe("script")
    expect(recovery.props.id).toBe("cognia-startup-recovery-script")
    expect(recovery.props.dangerouslySetInnerHTML.__html).toContain("window.setTimeout")
    expect(recovery.props.dangerouslySetInnerHTML.__html).not.toContain("__next_s")
  })

  it("writes the build identity into every exported page", () => {
    const other = (metadata as { other?: Record<string, string> }).other
    expect(JSON.parse(other?.["cognia-build"] ?? "null")).toMatchObject({
      variant: "web",
      e2e: false,
    })
  })

  it("exports metadata used by Next.js", () => {
    expect(metadata).toMatchObject({
      title: "Cognia",
      manifest: "/manifest.webmanifest",
      description: "Local-first AI companion — chat, workflows, twin, and connectors.",
    })
  })

  // The route groups bring their own frames (`app/(app)`: the runtime in the
  // platform chrome; `app/(public)`: the public document frame), so the root
  // hands the route over as it is.
  it("hands every route group its route directly, after the Web Vitals reporter", async () => {
    const page = <main>content</main>
    const tree = await RootLayout({ children: page })
    const body = tree.props.children[1]
    expect(body.type).toBe("body")
    expect(body.props.children).toHaveLength(2)
    expect(body.props.children[0].type).toBe(WebVitalsReporter)
    expect(body.props.children[1]).toBe(page)
  })

  // The public entry closure gate checks the whole static import graph; this
  // pins the two direct imports the layout used to have.
  it("loads neither the application runtime nor the platform chrome", () => {
    const loaded: string[] = []
    jest.isolateModules(() => {
      jest.doMock("@/components/runtime/app-runtime", () => {
        loaded.push("runtime")
        return {}
      })
      jest.doMock("@/components/shell/platform-shell", () => {
        loaded.push("shell")
        return {}
      })
      jest.requireActual("./layout")
    })
    // doMock outlives isolateModules; later tests need the real modules.
    jest.dontMock("@/components/runtime/app-runtime")
    jest.dontMock("@/components/shell/platform-shell")
    expect(loaded).toEqual([])
  })

  it("renders html/body with font variables and children", async () => {
    const tree = await RootLayout({ children: <main>content</main> })
    const markup = renderToStaticMarkup(tree)

    expect(markup).toContain('<html lang="en"')
    // The Geist vars must be declared on <html>, where the typography applier
    // writes `--font-sans` / `--font-mono` with a `var(--font-geist-*)`
    // fallback; on <body> that fallback would be invalid at <html>.
    expect(markup).toMatch(/<html[^>]*class="--font-geist-sans --font-geist-mono"/)
    expect(markup).toContain('<body class="antialiased"')
    expect(markup).toContain("<main>content</main>")
  })

  it("uses the locale resolved by next-intl getLocale", async () => {
    const { getLocale } = jest.requireMock("next-intl/server") as {
      getLocale: jest.Mock<Promise<string>, []>
    }
    getLocale.mockResolvedValueOnce("zh-CN")
    const tree = await RootLayout({ children: <main>x</main> })
    const markup = renderToStaticMarkup(tree)
    expect(markup).toContain('<html lang="zh-CN"')
  })
})
