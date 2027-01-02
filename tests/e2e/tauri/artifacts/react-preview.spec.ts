/**
 * Artifact preview under the PACKAGED desktop CSP (ADR-0158, batch 9).
 *
 * This is the only place the artifact runtime can be checked honestly. The
 * browser, `pnpm dev` and the Capacitor shell ship no CSP at all, and
 * `pnpm tauri dev` serves the page from `localhost:3000` — so all three let a
 * preview shell "work" that the packaged app refuses outright. That ambiguity
 * is what hid the ADR-0076 failure for months, and it is what hid this one: the
 * React shell's `unpkg.com/react@19/umd/*` tags had been a 404 since React 19
 * dropped UMD builds, and even a working CDN would have been blocked here.
 *
 * Measured in a packaged shell and pinned below: an `about:srcdoc` child —
 * sandboxed, opaque origin, whatever meta CSP it carries — INHERITS
 * `src-tauri/tauri.conf.json`'s policy. What still runs inside it is a
 * same-origin `<script src>` and a `blob:` script, and nothing else. Every
 * assertion here is one of the three legs that keeps standing on.
 *
 * Deliberately does NOT drive the artifact panel through the UI: that needs an
 * account, a session and a model round-trip, none of which say anything about
 * the CSP. The frame is built exactly the way `getReactShellHtml` builds it.
 */

import type { Request } from "@playwright/test"
import { getReactShellHtml } from "@/lib/artifacts/preview-utils"
import { expect, test } from "../fixtures"

const RUNTIME_BASE = "/artifact-runtime"

test.describe("tauri — artifact runtime under the shell CSP", () => {
  test("@critical the offline runtime is served from the app origin", async ({ page }) => {
    const manifest = await page.evaluate(async (base) => {
      const response = await fetch(`${base}/manifest.json`)
      return response.ok ? await response.json() : null
    }, RUNTIME_BASE)

    // Committed to the repo the way `public/monaco` is, so a fresh clone and an
    // offline machine both have it.
    expect(manifest).not.toBeNull()
    expect(manifest.files["react-runtime.js"]).toBeTruthy()
    expect(manifest.files["artifact-shell.js"]).toBeTruthy()
    expect(manifest.files["jsx-transform.js"]).toBeTruthy()
    expect(String(manifest.reactVersion)).toMatch(/^19\./)
  })

  test("@critical the shell CSP reaches into a sandboxed srcdoc child", async ({ page }) => {
    // The measurement this whole batch turns on. If this ever reports that the
    // policy is NOT inherited, the architecture below is over-built — and if it
    // reports that `'self'` no longer matches, the preview is dead again and
    // only a custom URI scheme can revive it.
    const result = await page.evaluate(
      () =>
        new Promise<{ inlineRan: boolean; externalRan: boolean; inheritedPolicy: string | null }>(
          (resolve) => {
            const state = {
              inlineRan: false,
              externalRan: false,
              inheritedPolicy: null as string | null,
            }
            const frame = document.createElement("iframe")
            frame.setAttribute("sandbox", "allow-scripts allow-same-origin")
            frame.style.cssText = "position:fixed;left:-9999px;width:1px;height:1px"
            frame.srcdoc =
              "<!doctype html><html><head></head><body>" +
              "<script>window.__inline = true<\/script>" +
              "<script src='/artifact-runtime/react-runtime.js'><\/script>" +
              "</body></html>"
            const finish = () => {
              window.clearTimeout(deadline)
              frame.remove()
              resolve(state)
            }
            const deadline = window.setTimeout(finish, 8_000)
            frame.addEventListener(
              "load",
              () => {
                const win = frame.contentWindow as
                  (Window & { __inline?: boolean; React?: unknown }) | null
                const doc = frame.contentDocument
                state.inlineRan = win?.__inline === true
                state.externalRan = typeof win?.React !== "undefined"
                if (!doc || state.inlineRan) return finish()
                doc.addEventListener(
                  "securitypolicyviolation",
                  (event) => {
                    state.inheritedPolicy = event.originalPolicy
                    finish()
                  },
                  { once: true }
                )
                const probe = doc.createElement("script")
                probe.textContent = "window.__probe = true"
                doc.body.appendChild(probe)
              },
              { once: true }
            )
            document.body.appendChild(frame)
          }
        )
    )

    expect(result.inlineRan).toBe(false)
    expect(result.externalRan).toBe(true)
    expect(result.inheritedPolicy).toContain("script-src")
    // The child is enforcing the SHELL's policy, not one of its own.
    expect(result.inheritedPolicy).toContain("'wasm-unsafe-eval'")
  })

  test("@critical a React artifact renders offline in an opaque-origin frame", async ({ page }) => {
    const origin = new URL(page.url()).origin
    const srcdoc = getReactShellHtml({
      origin,
      reactRuntimeUrl: `${origin}${RUNTIME_BASE}/react-runtime.js`,
      shellUrl: `${origin}${RUNTIME_BASE}/artifact-shell.js`,
    })
    const frameName = "e2e-artifact-preview"
    const external: string[] = []
    const track = (request: Request) => {
      if (request.frame().name() !== frameName) return
      const url = new URL(request.url())
      if (/^https?:$/.test(url.protocol) && url.origin !== origin) external.push(url.origin)
    }

    page.on("request", track)
    try {
      const result = await page.evaluate(
        ({ html, name }) =>
          new Promise<{ ready: boolean; rendered: boolean; error: string | null }>((resolve) => {
            const state = { ready: false, rendered: false, error: null as string | null }
            const frame = document.createElement("iframe")
            frame.name = name
            frame.setAttribute("sandbox", "allow-scripts")
            frame.style.cssText = "position:fixed;left:-9999px;width:320px;height:200px"
            frame.srcdoc = html
            const finish = (error: string | null) => {
              state.error = error
              window.clearTimeout(deadline)
              window.removeEventListener("message", onMessage)
              resolve(state)
            }
            const onMessage = (event: MessageEvent) => {
              if (event.source !== frame.contentWindow || event.origin !== "null") return
              const data = event.data as { type?: string; message?: string; revision?: number }
              if (data?.type === "artifact-shell-ready") {
                state.ready = true
                frame.contentWindow?.postMessage(
                  {
                    type: "render-component",
                    isModule: false,
                    revision: 1,
                    code: "function App(){return React.createElement('h3',null,'offline')}",
                  },
                  "*"
                )
              }
              if (data?.type === "artifact-preview-ready" && data.revision === 1) {
                state.rendered = true
                finish(null)
              }
              if (data?.type === "artifact-preview-error") finish(data.message ?? "Preview failed")
            }
            const deadline = window.setTimeout(
              () => finish(state.ready ? "Render timed out" : "Shell timed out"),
              8_000
            )
            window.addEventListener("message", onMessage)
            document.body.appendChild(frame)
          }),
        { html: srcdoc, name: frameName }
      )
      expect(result).toEqual({ ready: true, rendered: true, error: null })
      const preview = page.frameLocator(`iframe[name="${frameName}"]`)
      await expect(preview.getByRole("heading", { name: "offline" })).toBeVisible()
      expect(external).toEqual([])
    } finally {
      page.off("request", track)
      await page.evaluate(
        (name) => document.querySelector(`iframe[name="${name}"]`)?.remove(),
        frameName
      )
    }
  })
})
