/**
 * Boots the Tauri debug binary with WebView2 CDP enabled and returns the
 * Chrome DevTools Protocol websocket endpoint that Playwright can
 * `chromium.connectOverCDP(...)` against. Designed to be called once from
 * `tests/e2e/global-setup.ts` (worker-scope) and torn down at the end of the
 * Playwright run.
 *
 * Architecture note — we DON'T spawn `tauri-driver`. Playwright connects
 * directly to WebView2's DevTools over CDP; `tauri-driver` is a WebDriver
 * router for Selenium/WebdriverIO clients and plays no role here. Removing
 * its spawn dropped a hard dependency on `tauri-driver` being on PATH.
 *
 * Environment:
 *   PLAYWRIGHT_TAURI=1                   # opt-in switch (set by test:e2e:tauri).
 *                                        # PLAYWRIGHT_TAURI_DRIVER=1 is honored as
 *                                        # a legacy alias for one release cycle.
 *   PLAYWRIGHT_TAURI_BIN=<absolute path> # Path to the built Tauri exe (debug build).
 *                                        # If unset, defaults to
 *                                        # `target/debug/cognia-next(.exe)` under
 *                                        # the current working directory (workspace
 *                                        # root, since the Rust workspace lives
 *                                        # at the repo root).
 *   WEBVIEW2_REMOTE_DEBUGGING_PORT=9222  # Optional. Otherwise pick a free loopback port.
 *   PLAYWRIGHT_TAURI_ALLOW_WINDOW=1      # A disposable Windows desktop is required.
 *
 * The CDP env (`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`) is injected into the
 * spawned child process only. Production binaries built without this env
 * never expose CDP — this is the security invariant that lets us avoid
 * setting it inside `src-tauri/src/lib.rs`.
 *
 * Platform support — Windows only, by decision (2026-07-16, e2e-suite-revival
 * plan [OPEN-2]): `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` is a Microsoft
 * WebView2 loader variable. macOS Tauri uses WKWebView (Apple ships no
 * WebDriver/CDP for it) and Linux uses webkit2gtk — neither exposes a CDP
 * endpoint this way, so `chromium.connectOverCDP` can never attach there.
 * Rather than adopting WebdriverIO or a paid cross-platform driver, the
 * tauri project stays Windows/CI-only and cross-platform-testable behavior
 * (SSE rendering, interrupt, error replies) is asserted in the chromium
 * project against the Anthropic mock.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { access, mkdtemp, rm } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { stopWindowsProcessTree } from "../../../scripts/dev/windows-process-tree.mjs"
import { isolatedDesktopEnvironment } from "../../../scripts/e2e/playwright-options"
import { desktopAnthropicEndpoint } from "./anthropic-control"

export interface TauriCdpHandle {
  cdpWsEndpoint: string
  teardown(): Promise<void>
}

function defaultBinaryPath(): string {
  // The Tauri app crate is `cognia-next` (src-tauri/Cargo.toml). Plain
  // `cognia` is the plugin-author CLI (crates/cognia-cli) — spawning it
  // exits immediately and waitForCdp burns its full timeout.
  return path.resolve(process.cwd(), "target", "debug", "cognia-next.exe")
}

async function availablePort(): Promise<number> {
  const port = Number(process.env.WEBVIEW2_REMOTE_DEBUGGING_PORT ?? 0)
  const probe = createServer()
  probe.listen(port, "127.0.0.1")
  await once(probe, "listening")
  const address = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  if (!address || typeof address === "string") throw new Error("Missing WebView2 TCP port")
  return address.port
}

async function fetchVersion(port: number, signal: AbortSignal): Promise<unknown> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    signal.throwIfAborted()
    return null
  }
}

async function waitForCdp(port: number, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const json = (await fetchVersion(port, signal)) as { webSocketDebuggerUrl?: unknown } | null
    signal.throwIfAborted()
    const ws = json?.webSocketDebuggerUrl
    if (ws !== undefined) {
      if (typeof ws !== "string" || !ws.startsWith(`ws://127.0.0.1:${port}/devtools/browser/`)) {
        throw new Error(`Invalid WebView2 CDP browser endpoint on port ${port}`)
      }
      return ws
    }
    await delay(200, undefined, { signal })
  }
  throw new Error(`Timed out waiting for CDP on port ${port}`)
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForExit(child: ChildProcess): Promise<boolean> {
  if (exited(child)) return true
  const signal = AbortSignal.timeout(3_000)
  try {
    await once(child, "exit", { signal })
    return true
  } catch (error) {
    if (!signal.aborted) throw error
    return exited(child)
  }
}

export async function stopTauriProcessTree(child: ChildProcess): Promise<void> {
  if (exited(child)) return
  let treeError: unknown
  try {
    if (process.platform === "win32" && child.pid !== undefined) {
      try {
        await stopWindowsProcessTree(child.pid)
      } catch (error) {
        if (exited(child)) return
        treeError = error
      }
    } else {
      child.kill("SIGTERM")
    }
    if (!treeError && (await waitForExit(child))) return
    child.kill("SIGKILL")
    if (!(await waitForExit(child))) {
      throw new Error(`Tauri process ${child.pid} did not exit after forced termination`, {
        cause: treeError,
      })
    }
    if (treeError) {
      throw new Error(
        `taskkill failed for PID ${child.pid}. The child exited but descendants could still be running.`,
        { cause: treeError }
      )
    }
  } finally {
    if (!exited(child)) child.unref()
  }
}

function isEnabled(): boolean {
  return process.env.PLAYWRIGHT_TAURI === "1" || process.env.PLAYWRIGHT_TAURI_DRIVER === "1"
}

export function requireTauriWindowOptIn() {
  if (process.env.PLAYWRIGHT_NO_GLOBAL_SETUP) {
    throw new Error(
      "Tauri requires a managed WebView2 instance. Unset PLAYWRIGHT_NO_GLOBAL_SETUP before running desktop tests."
    )
  }
  if (process.platform === "win32" && process.env.PLAYWRIGHT_TAURI_ALLOW_WINDOW !== "1") {
    throw new Error(
      "The Tauri suite can focus an existing Cognia window and use native account data. " +
        "Run with PLAYWRIGHT_TAURI_ALLOW_WINDOW=1 on a disposable Windows desktop."
    )
  }
}

export function tauriAnthropicMockUrl(): string {
  const url = desktopAnthropicEndpoint()
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) {
    throw new Error("Tauri chat requires the loopback Anthropic fixture from global setup")
  }
  return new URL(url).origin
}

export async function launchTauriCdp(): Promise<TauriCdpHandle> {
  if (!isEnabled()) {
    throw new Error(
      "launchTauriCdp requires PLAYWRIGHT_TAURI=1 (or legacy PLAYWRIGHT_TAURI_DRIVER=1)"
    )
  }
  requireTauriWindowOptIn()
  if (process.platform !== "win32") {
    throw new Error("Tauri E2E requires WebView2 over CDP on Windows")
  }
  const tauriBin = process.env.PLAYWRIGHT_TAURI_BIN ?? defaultBinaryPath()
  try {
    await access(tauriBin, fsConstants.F_OK)
  } catch {
    throw new Error(
      `Tauri debug binary not found at ${tauriBin}. ` +
        `Run \`pnpm tauri build --debug\` first or set PLAYWRIGHT_TAURI_BIN to the binary path.`
    )
  }

  const cdpPort = await availablePort()
  const mockUrl = desktopAnthropicEndpoint() ? tauriAnthropicMockUrl() : undefined
  const profile = await mkdtemp(path.join(tmpdir(), "cognia-webview2-"))

  const childEnv: NodeJS.ProcessEnv = {
    ...isolatedDesktopEnvironment(),
    COGNIA_E2E_CONSENT_PROBE: "1",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    WEBVIEW2_USER_DATA_FOLDER: profile,
  }

  // The startup probe reads process credentials. Claude Code receives its
  // per-turn connection separately from the provider row in configureTauriChat.
  if (mockUrl) {
    childEnv.ANTHROPIC_BASE_URL = mockUrl
    childEnv.ANTHROPIC_API_KEY = "test-e2e-key"
  }

  const startup = new AbortController()
  let child: ChildProcess | undefined
  async function teardown() {
    try {
      if (child) await stopTauriProcessTree(child)
    } finally {
      if (!child || exited(child)) {
        await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
      }
    }
  }
  try {
    child = spawn(tauriBin, [], {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
      env: childEnv,
      shell: false,
    })
    child.once("error", (error) => startup.abort(error))
    child.once("exit", (code, signal) => {
      startup.abort(new Error(`Tauri exited before WebView2 was ready (${signal ?? code})`))
    })
    const cdpWsEndpoint = await waitForCdp(cdpPort, startup.signal)
    return { cdpWsEndpoint, teardown }
  } catch (error) {
    const failure = startup.signal.reason ?? error
    try {
      await teardown()
    } catch (cleanupError) {
      throw new AggregateError([failure, cleanupError], "Tauri startup and process cleanup failed")
    }
    throw failure
  }
}
