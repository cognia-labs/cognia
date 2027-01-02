import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { chromium as playwrightChromium, type Page } from "@playwright/test"

import { startLocalRuntime } from "../../../services/workspace-runtime/src/local-runtime.mjs"

/**
 * Cognia's own Chromium as the desktop shell offers it, for a page that runs in
 * an ordinary browser.
 *
 * The browser runtime is the one the desktop bundles, with real Chromium
 * processes and profiles on disk. Only the Rust shell in between is a stand-in:
 * it passes operations, frames and events through, which is all
 * `src-tauri/src/browser/local.rs` does for these commands. Every other native
 * command is refused, so a feature that needs one shows that it does.
 */

const SECRET = "external-services-e2e-runtime-secret"
const AUTHORIZED = { authorization: `Bearer ${SECRET}` }

type IpcResult = { ok: unknown } | { error: string }

interface FrameSubscription {
  sessionId: string
  subscriptionId: string
  channel: number
}

declare global {
  interface Window {
    __desktopIpc(command: string, args: unknown): Promise<IpcResult>
    __desktopFrame(channel: number, index: number, base64: string): void
    __desktopEvent(event: string, payload: unknown): void
  }
}

/** Runs in the page before the app, which picks its transport while it loads. */
function desktopShell(): void {
  const callbacks = new Map<number, (value: unknown) => void>()
  const listeners = new Map<number, { event: string; handler: number }>()
  let nextId = 1
  window.__desktopFrame = (channel, index, base64) => {
    const message = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)).buffer
    callbacks.get(channel)?.({ index, message })
  }
  window.__desktopEvent = (event, payload) => {
    for (const [id, listener] of listeners)
      if (listener.event === event) callbacks.get(listener.handler)?.({ event, id, payload })
  }
  const invoke = async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "plugin:event|listen") {
      const id = nextId++
      listeners.set(id, { event: String(args.event), handler: Number(args.handler) })
      return id
    }
    if (command === "plugin:event|unlisten") return void listeners.delete(Number(args.eventId))
    const channel = args.channel as { id?: number } | undefined
    const result = await window.__desktopIpc(command, {
      ...args,
      ...(channel ? { channel: channel.id } : {}),
    })
    if ("error" in result) throw result.error
    return result.ok
  }
  Object.assign(window, {
    isTauri: true,
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (_event: string, id: number) => listeners.delete(id),
    },
    __TAURI_INTERNALS__: {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main", windowLabel: "main" },
      },
      plugins: {},
      convertFileSrc: (file: string) => file,
      transformCallback: (callback: (value: unknown) => void) => {
        const id = nextId++
        callbacks.set(id, callback)
        return id
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke,
    },
  })
}

export async function startDesktopBrowser(hosts: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "cognia-desktop-browser-"))
  const rules = Object.entries(hosts).map(([name, origin]) => `MAP ${name} ${new URL(origin).host}`)
  const runtime = await startLocalRuntime({
    config: {
      secret: SECRET,
      profilesRoot: path.join(root, "profiles"),
      stagingRoot: path.join(root, "staging"),
      overlayPath: path.resolve("lib/browser/overlay.injected.js"),
      maxSessions: 4,
      maxPages: 8,
    },
    chromium: {
      // The `chromium` channel needs the full build. The tests install the shell.
      launchPersistentContext: (
        directory: string,
        { channel: _channel, args = [], ...options }: { channel?: string; args?: string[] }
      ) =>
        playwrightChromium.launchPersistentContext(directory, {
          ...options,
          args: [...args, `--host-resolver-rules=${rules.join(", ")}`],
        }),
    },
  })
  const origin = `http://127.0.0.1:${runtime.address.port}`
  const stopped = new AbortController()
  const secrets = new Map<string, string>()
  const frames = new Map<string, AbortController>()
  /** What the shell heard from the runtime, for what must not happen. */
  const events: string[] = []

  async function control(type: string, payload: unknown): Promise<unknown> {
    const response = await fetch(`${origin}/v1/control`, {
      method: "POST",
      headers: { ...AUTHORIZED, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, type, payload }),
    })
    const body = (await response.json()) as { code?: string; message?: string; payload?: unknown }
    if (!response.ok) throw new Error(`${body.code}: ${body.message}`)
    return body.payload ?? null
  }

  async function streamFrames(
    page: Page,
    { sessionId, subscriptionId, channel }: FrameSubscription
  ) {
    const ended = new AbortController()
    frames.set(subscriptionId, ended)
    const signal = AbortSignal.any([ended.signal, stopped.signal])
    await control("browser.screencast.start", { sessionId })
    let after = 0
    for (let index = 0; !signal.aborted;) {
      const response = await fetch(
        `${origin}/v1/media/${encodeURIComponent(sessionId)}?after=${after}&waitMs=2000`,
        { headers: AUTHORIZED, signal }
      )
      if (response.status === 204) continue
      if (!response.ok) return
      const bytes = Buffer.from(await response.arrayBuffer())
      after = Number(response.headers.get("x-cognia-media-sequence"))
      await page.evaluate(([id, position, data]) => window.__desktopFrame(id, position, data), [
        channel,
        index++,
        bytes.toString("base64"),
      ] as const)
      await control("browser.screencast.ack", { sessionId, sequence: after })
    }
  }

  async function streamEvents(page: Page) {
    let after = 0
    while (!stopped.signal.aborted) {
      const response = await fetch(`${origin}/v1/events?after=${after}&waitMs=2000`, {
        headers: AUTHORIZED,
        signal: stopped.signal,
      })
      const body = (await response.json()) as {
        cursor: number
        payload: { kind: string; type: string }[]
      }
      after = body.cursor
      for (const event of body.payload) {
        if (event.kind !== "browser.event") continue
        events.push(event.type)
        // A page between two documents has nobody listening.
        await page
          .evaluate((value) => window.__desktopEvent?.("browser-local://event", value), event)
          .catch(() => undefined)
      }
    }
  }

  async function command(page: Page, name: string, args: Record<string, unknown>) {
    const secret = args.input as { namespace: string; key: string; value: string }
    switch (name) {
      case "secret_store_get":
        return secrets.get(`${secret.namespace}/${secret.key}`) ?? null
      case "secret_store_set":
        secrets.set(`${secret.namespace}/${secret.key}`, secret.value)
        return null
      case "secret_store_delete":
        secrets.delete(`${secret.namespace}/${secret.key}`)
        return null
      case "account_password_create_verifier":
        return { algorithm: "e2e-stub", salt: "e2e-salt", hash: "e2e-hash", params: {} }
      case "account_password_verify":
        return true
      case "browser_local_status":
      case "browser_local_start":
        return {
          installed: true,
          installing: false,
          chromiumVersion: "e2e",
          chromiumSource: "cognia",
          chromiumPath: playwrightChromium.executablePath(),
          running: true,
          runtimeStaged: true,
          error: null,
        }
      case "browser_local_rpc": {
        const payload = args.payload as Record<string, unknown>
        return control(
          String(args.op),
          args.op === "browser.session.create"
            ? { ...payload, downloadsDir: path.join(root, "downloads"), uploadRoots: [] }
            : payload
        )
      }
      case "browser_local_frames_subscribe":
        void streamFrames(page, args as unknown as FrameSubscription).catch(() => undefined)
        return null
      case "browser_local_frames_unsubscribe":
        frames.get(String(args.subscriptionId))?.abort()
        return null
      default:
        if (name.startsWith("plugin:")) return null
        throw new Error(`${name} is not part of this test's desktop shell`)
    }
  }

  return {
    events,
    /** The browser profiles that are on disk. */
    profiles: () => readdir(path.join(root, "profiles")),
    /** The page a connected website shows now, as the website sees it. */
    sitePage(): Page {
      const [session] = [...runtime.browserService.sessions.values()]
      const page = (session?.context.pages() as Page[] | undefined)?.at(-1)
      if (!page) throw new Error("No website is open")
      return page
    },
    /** Give `page` the desktop shell. Call it before the first navigation. */
    async install(page: Page): Promise<void> {
      await page.exposeFunction(
        "__desktopIpc",
        async (name: string, args: Record<string, unknown>): Promise<IpcResult> => {
          try {
            return { ok: await command(page, name, args) }
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) }
          }
        }
      )
      await page.addInitScript(desktopShell)
      void streamEvents(page).catch(() => undefined)
    },
    async close(): Promise<void> {
      stopped.abort()
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}
