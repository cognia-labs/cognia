import { spawn } from "node:child_process"
import { once } from "node:events"
import type { FullConfig } from "@playwright/test"
import configureLocalRunner, {
  desktopBuildLimits,
  desktopBuildTimeout,
} from "../../scripts/e2e/playwright-options"
import { createMockCompanionServer } from "./mobile/mock-v2-server"
import { createMockAnthropicServer } from "./mocks/anthropic/server"
import { createMockLarkServer } from "./mocks/lark/server"
import { createMockVectorDbServer } from "./mocks/vector-db/server"
import {
  launchTauriCdp,
  requireTauriWindowOptIn,
  stopTauriProcessTree,
} from "./helpers/tauri-cdp-launch"

const services = [
  ["V2", 7891, createMockCompanionServer],
  ["ANTHROPIC", 7892, createMockAnthropicServer],
  ["LARK", 7894, createMockLarkServer],
  ["VECTOR_DB", 7895, createMockVectorDbServer],
] as const

async function buildTauri() {
  const timeout = desktopBuildTimeout(process.env, 30 * 60_000)
  const build = spawn(
    process.execPath,
    ["scripts/dev/tauri.mjs", "build", "--debug", "--no-bundle"],
    {
      stdio: "inherit",
      windowsHide: true,
      env: { ...process.env, ...desktopBuildLimits(process.env), NEXT_PUBLIC_E2E: "1" },
    }
  )
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeout)
  try {
    const [code, signal] = await once(build, "close", { signal: deadline.signal })
    if (code !== 0) throw new Error(`Tauri build failed (${signal ?? code})`)
  } catch (error) {
    if (!deadline.signal.aborted) throw error
    const message = `Tauri build timed out after ${timeout} ms`
    try {
      await stopTauriProcessTree(build)
    } catch (cleanupError) {
      throw new Error(`${message}. Process cleanup failed: ${String(cleanupError)}`, {
        cause: cleanupError,
      })
    }
    throw new Error(message)
  } finally {
    clearTimeout(timer)
  }
}

export default async function globalSetup(config: FullConfig): Promise<() => Promise<void>> {
  configureLocalRunner(config)
  delete process.env.E2E_TAURI_ANTHROPIC_BASE_URL
  const native = config.filteredProjects.filter(
    ({ name }) => name === "tauri" || name === "desktop"
  )
  const nativeOnly = native.length > 0 && native.length === config.filteredProjects.length
  if (native.length) {
    delete process.env.PLAYWRIGHT_TAURI_CDP_WS
    requireTauriWindowOptIn()
    if (process.platform !== "win32") {
      const message = "Tauri E2E requires WebView2 over CDP on Windows"
      if (nativeOnly) throw new Error(message)
      console.error(`[global-setup] ${message}. Browser projects continue.`)
    } else if (process.env.PLAYWRIGHT_TAURI_BUILD === "1" && !process.env.PLAYWRIGHT_TAURI_BIN) {
      await buildTauri()
    }
  }
  const cleanup: Array<() => Promise<void>> = []
  const endpoints: string[] = []
  const teardown = async () => {
    const results = await Promise.allSettled(cleanup.splice(0).map((close) => close()))
    for (const key of endpoints) delete process.env[key]
    const failures = results.filter((result) => result.status === "rejected")
    if (failures.length) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        "E2E teardown failed"
      )
    }
  }

  try {
    for (const [name, port, create] of services) {
      if (process.env[`E2E_DISABLE_${name}`]) continue
      const server = create()
      try {
        await server.start(Number(process.env[`E2E_${name}_PORT`] ?? port))
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw error
        await server.start(0)
      }
      cleanup.push(() => server.stop())
      const urlKey = `E2E_${name}_BASE_URL`
      const portKey = `E2E_${name}_PORT_RESOLVED`
      endpoints.push(urlKey, portKey)
      process.env[urlKey] = server.baseUrl
      process.env[portKey] = String(server.port)
    }

    if (native.length && process.platform === "win32") {
      const desktopModel =
        !nativeOnly && !process.env.E2E_DISABLE_ANTHROPIC ? createMockAnthropicServer() : undefined
      try {
        if (desktopModel) {
          await desktopModel.start(0)
          process.env.E2E_TAURI_ANTHROPIC_BASE_URL = desktopModel.baseUrl
        }
        const app = await launchTauriCdp()
        cleanup.push(() => app.teardown())
        if (desktopModel) {
          endpoints.push("E2E_TAURI_ANTHROPIC_BASE_URL")
          cleanup.push(() => desktopModel.stop())
        }
        endpoints.push("PLAYWRIGHT_TAURI_CDP_WS")
        process.env.PLAYWRIGHT_TAURI_CDP_WS = app.cdpWsEndpoint
      } catch (error) {
        delete process.env.E2E_TAURI_ANTHROPIC_BASE_URL
        await desktopModel?.stop()
        if (nativeOnly) throw error
        console.error(`[global-setup] Tauri launch failed, browser projects continue: ${error}`)
      }
    }
    return teardown
  } catch (error) {
    try {
      await teardown()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "E2E setup and cleanup failed")
    }
    throw error
  }
}
