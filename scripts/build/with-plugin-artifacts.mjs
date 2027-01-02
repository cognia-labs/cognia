#!/usr/bin/env node
/** Keep generated plugin inputs leased for a compiler or development watcher. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { stopWindowsProcessTree } from "../dev/windows-process-tree.mjs"
import { stagePluginArtifacts, MOBILE_STAGING } from "./stage-plugin-artifacts.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

// Next's CLI can exit before a stuck compiler in its detached process group.
async function waitForDevGroup(pid) {
  for (let attempt = 1; attempt <= 30; attempt++) {
    await delay(100)
    const signal = attempt === 15 ? "SIGKILL" : 0
    try {
      process.kill(-pid, signal)
    } catch (error) {
      if (error.code === "ESRCH") return
      // Darwin can report EPERM for a group whose last member is exiting.
      if (signal !== 0 || error.code !== "EPERM") throw error
    }
  }
  throw new Error(`Development process group ${pid} did not stop`)
}

async function stopWindowsDev(child, stopTree) {
  await stopTree(child.pid)
  if (child.exitCode !== null || child.signalCode !== null) return
  const signal = AbortSignal.timeout(2_000)
  try {
    await once(child, "exit", { signal })
  } catch (cause) {
    if (!signal.aborted) throw cause
    throw new Error(`Next dev process ${child.pid} did not exit after taskkill`, { cause })
  }
}

export async function runWithPluginArtifacts({
  root = ROOT,
  args,
  env = process.env,
  prepare = stagePluginArtifacts,
  spawnChild = spawn,
  platform = process.platform,
  stopWindowsTree = stopWindowsProcessTree,
  lowerPriority = (environment) =>
    createRequire(import.meta.url)("../e2e/playwright-options.ts").lowerLocalTestPriority(environment),
} = {}) {
  if (!Array.isArray(args) || !args.length)
    throw new Error("with-plugin-artifacts requires a command after --")
  if (!["next", "node", process.execPath].includes(args[0]))
    throw new Error(
      "Plugin compilation requires a Node entry so its process family can acquire a lease before imports"
    )
  const isMobile = env.NEXT_PUBLIC_PLATFORM === "mobile"
  const launcher = Number(env.COGNIA_DEV_LAUNCHER_PID)
  const managed =
    args[0] === "next" && args[1] === "dev" && Number.isSafeInteger(launcher) && launcher > 1
  if (args[0] === "next" && env.NEXT_PUBLIC_E2E === "1" && !env.CI) {
    if (managed || args[1] === "build") lowerPriority(env)
    env = { ...env, RAYON_NUM_THREADS: env.RAYON_NUM_THREADS ?? "2" }
  }
  const resolvedRoot = path.resolve(root)
  let inheritedLease = null
  if (prepare === stagePluginArtifacts && env.COGNIA_PLUGIN_ACTIVE_LEASE) {
    try {
      const parsed = JSON.parse(env.COGNIA_PLUGIN_ACTIVE_LEASE)
      const receiptPath = path.join(resolvedRoot, ".cache/plugin-artifact-access/receipt.json")
      if (
        parsed?.root === resolvedRoot &&
        Boolean(parsed.mobile) === isMobile &&
        typeof parsed.artifactSha256 === "string" &&
        fs.existsSync(receiptPath)
      ) {
        const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"))
        if (receipt.artifactSha256 === parsed.artifactSha256 && Boolean(receipt.mobile) === isMobile) {
          inheritedLease = {
            artifactSha256: parsed.artifactSha256,
            mobileResources: receipt.mobileResources,
            release() {},
          }
        }
      }
    } catch {}
  }
  const lease =
    inheritedLease ??
    (await prepare({
      root,
      env,
      hold: true,
      development: args[0] === "next" && args[1] === "dev",
      ...(isMobile ? MOBILE_STAGING : {}),
    }))
  const signals = new Map()
  let launcherCheck
  let groupShutdown
  try {
    if (args[0] === "next" && args[1] === "dev") {
      // next-rspack selects the compiler in next.config.ts and needs an
      // unflagged CLI. Mobile and persistent sessions keep the Webpack path.
      const turbo = env.TURBOPACK || args.includes("--turbo") || args.includes("--turbopack")
      const webpack =
        args.includes("--webpack") ||
        isMobile ||
        env.COGNIA_DEV_CACHE === "1" ||
        env.COGNIA_DEV_BUNDLER === "webpack"
      const bundler = turbo ? "turbopack" : webpack ? "webpack" : "rspack"
      if (turbo) {
        console.warn(
          "[dev] Turbopack can emit tens of GiB in one session. Use pnpm dev for daily development and pnpm dev:analyze to check disk usage."
        )
      } else if (webpack && !args.includes("--webpack")) {
        args = [...args, "--webpack"]
      }
      env = { ...env, COGNIA_DEV_BUNDLER: bundler }
      const { prepareNextDev } = await import("./clean-stale-turbopack-cache.mjs")
      await prepareNextDev({ root: resolvedRoot, env, bundler })
    } else if (args[0] === "next" && args[1] === "build") {
      // Static rendering has no browser storage. Even probing Node's localStorage
      // getter can emit a warning. NODE_OPTIONS also reaches Next's page workers.
      env = {
        ...env,
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --no-experimental-webstorage`.trim(),
      }
      // next.config.ts selects Rspack for an unflagged web build only.
      if (isMobile && !args.includes("--webpack")) args = [...args, "--webpack"]
    }
    env = {
      ...env,
      NEXT_PUBLIC_BUILTIN_RESOURCE_ALIASES: JSON.stringify(
        isMobile ? (lease.mobileResources ?? {}) : {}
      ),
    }
    const command = args[0] === "next" || args[0] === "node" ? process.execPath : args[0]
    const commandArgs =
      args[0] === "next"
        ? [
            createRequire(path.join(root, "package.json")).resolve("next/dist/bin/next"),
            ...args.slice(1),
          ]
        : args.slice(1)
    return await new Promise((resolve, reject) => {
      const childEnv = lease.artifactSha256
        ? {
            ...env,
            NODE_OPTIONS: (() => {
              const preload = `--import=${new URL("./plugin-artifact-child-lease.mjs", import.meta.url).href}`
              const current = env.NODE_OPTIONS ?? ""
              return current.includes(preload) ? current : `${current} ${preload}`.trim()
            })(),
            COGNIA_PLUGIN_COMPILATION_LEASE: JSON.stringify({
              root: resolvedRoot,
              artifactSha256: lease.artifactSha256,
            }),
            COGNIA_PLUGIN_ACTIVE_LEASE: JSON.stringify({
              root: resolvedRoot,
              artifactSha256: lease.artifactSha256,
              mobile: isMobile,
            }),
          }
        : env
      const background =
        env.COGNIA_AGENT_DEBUG_BACKGROUND === "1" ||
        (env.NEXT_PUBLIC_E2E === "1" && (managed || env.PLAYWRIGHT_TAURI_BUILD === "1"))
      const child = spawnChild(command, commandArgs, {
        cwd: root,
        env: childEnv,
        stdio: "inherit",
        detached: platform !== "win32",
        windowsHide: background,
      })
      const forward = (signal) => {
        if (!child.pid || groupShutdown) return
        try {
          if (platform === "win32" && managed && background) {
            groupShutdown = stopWindowsDev(child, stopWindowsTree)
            groupShutdown.catch((error) => {
              child.unref()
              reject(error)
            })
            return
          }
          if (platform === "win32") child.kill(signal)
          else process.kill(-child.pid, signal)
          if (managed && platform !== "win32") {
            groupShutdown = waitForDevGroup(child.pid)
            groupShutdown.catch(reject)
          }
        } catch (error) {
          if (error.code !== "ESRCH") reject(error)
        }
      }
      for (const signal of ["SIGINT", "SIGTERM"]) {
        const handler = () => forward(signal)
        signals.set(signal, handler)
        process.on(signal, handler)
      }
      // A late beforeDevCommand can outlive Tauri's startup timeout in a
      // separate process group. Stop only the server spawned by this wrapper.
      if (managed) {
        launcherCheck = setInterval(() => {
          try {
            process.kill(launcher, 0)
          } catch (error) {
            if (error.code !== "ESRCH") return
            clearInterval(launcherCheck)
            signals.get("SIGTERM")()
          }
        }, 1000)
        launcherCheck.unref()
      }
      child.once("error", reject)
      child.once("exit", (code, signal) => {
        if (managed && platform !== "win32") forward("SIGTERM")
        resolve({ code, signal })
      })
    })
  } finally {
    clearInterval(launcherCheck)
    try {
      await groupShutdown
    } finally {
      for (const [signal, handler] of signals) process.off(signal, handler)
      lease.release()
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const result = await runWithPluginArtifacts({ args: args[0] === "--" ? args.slice(1) : args })
  if (result.signal) process.kill(process.pid, result.signal)
  else process.exitCode = result.code ?? 1
}
