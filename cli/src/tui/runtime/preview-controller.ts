/** A preview is user-owned. Only the exact new page may receive approved actions. */
import { spawn } from "node:child_process"
import { readFile, realpath, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isPathWithinRoot } from "@/lib/files/permissions"
import { clampNetwork } from "@/lib/sandbox/policy-bridge"
import type { ResolvedConfig } from "../../config/schema"
import { resolveAgentSearchPath } from "../../runtime/external/agent-path"
import { resolveProbeExecutable } from "../../runtime/external/version-probe"

export interface PreviewBinding {
  browser: string
  tab: number
  targetId: string
  /** A reload can preserve the URL, browser, tab and target ID. */
  timeOrigin?: number
  active: boolean
  url: string
}

export interface PreviewPlan {
  cwd: string
  target: string
  url: string
}

export interface PreviewResult {
  cwd: string
  target: string
  binding?: PreviewBinding
}

export class PreviewError extends Error {
  constructor(
    readonly reason: "invalidTarget" | "network" | "unavailable" | "timeout" | "cancelled"
  ) {
    super(reason)
  }
}

const INVALID_INPUT = /[\p{Cc}\p{Cf}]/u

export async function preparePreview(input: string, config: ResolvedConfig): Promise<PreviewPlan> {
  if (!input || input !== input.trim() || input.startsWith("-") || INVALID_INPUT.test(input))
    throw new PreviewError("invalidTarget")
  try {
    const cwd = await realpath(config.cwd)
    let file = input
    if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !path.isAbsolute(input)) {
      const url = new URL(input)
      if (url.username || url.password) throw new PreviewError("invalidTarget")
      if (/^https?:\/\//i.test(input)) {
        const policy = config.sandbox?.enabled
          ? (config.sandbox.policy ?? { network: "off" as const })
          : {}
        if (clampNetwork("allowlist", [url.hostname], policy).network === "off")
          throw new PreviewError("network")
        return { cwd, target: url.href, url: url.href }
      }
      if (url.protocol !== "file:" || url.hostname || url.search || url.hash)
        throw new PreviewError("invalidTarget")
      file = fileURLToPath(url)
    }
    const target = await realpath(path.resolve(cwd, file))
    if (
      INVALID_INPUT.test(target) ||
      !isPathWithinRoot(target, cwd) ||
      !(await stat(target)).isFile()
    )
      throw new PreviewError("invalidTarget")
    return { cwd, target, url: pathToFileURL(target).href }
  } catch (error) {
    throw error instanceof PreviewError ? error : new PreviewError("invalidTarget")
  }
}

export function previewEnvironment(
  env: Record<string, string | undefined> = process.env
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { PATH: resolveAgentSearchPath(), NODE_ENV: "production" }
  for (const key of [
    "HOME",
    "USER",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    // The companion stores its instance registry in XDG_DATA_HOME, separate
    // from the setup marker and control sockets.
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "TERM",
    "COLORTERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "GHOSTTY_RESOURCES_DIR",
    "ITERM_SESSION_ID",
    "KITTY_WINDOW_ID",
    "KITTY_LISTEN_ON",
    "WEZTERM_PANE",
    "WEZTERM_UNIX_SOCKET",
    "TMUX",
    "TMUX_PANE",
    "AGENT_SKILLS_HOME",
  ]) {
    if (env[key]) clean[key] = env[key]
  }
  return clean
}

/** The v0.19 CLI's ordinary ls/open/action calls may run ensureSetup. Unknown
 * layouts must stay manual until setup is demonstrably complete. */
export async function previewSetupReady(
  executable = resolveProbeExecutable("terminal-browser")
): Promise<boolean> {
  if (!executable) return false
  try {
    const root = path.dirname(path.dirname(await realpath(executable)))
    const state = process.env.XDG_STATE_HOME
    const directory =
      state && path.isAbsolute(state) ? state : path.join(os.homedir(), ".local", "state")
    const [version, marker] = await Promise.all([
      readFile(path.join(root, "VERSION"), "utf8"),
      readFile(path.join(directory, "terminal-browser", "setup-version"), "utf8"),
    ])
    return Boolean(version.trim()) && marker.trim() === version.trim() + " " + root
  } catch {
    return false
  }
}

type Run = (args: string[], signal?: AbortSignal) => Promise<string>

/** Inherit the controlling TTY only for pane lookup. Do not echo target lists,
 * page titles, CDP ports or stderr into the transcript. */
export const runPreviewBrowser: Run = async (args, signal) => {
  const executable = resolveProbeExecutable("terminal-browser")
  if (!executable || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new PreviewError("unavailable")
  if (signal?.aborted) throw new PreviewError("cancelled")
  return new Promise((resolve, reject) => {
    const open = args[0] === "open"
    const child = spawn(executable, args, {
      env: previewEnvironment(),
      cwd: os.homedir(),
      stdio: ["inherit", "pipe", "ignore"],
      timeout: open ? 25000 : 3500,
      killSignal: "SIGKILL",
      signal,
    })
    let output = ""
    let overflow = false
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (overflow) return
      if (output.length + chunk.length > 256 * 1024) {
        overflow = true
        child.kill("SIGKILL")
      } else output += chunk
    })
    child.once("error", () =>
      reject(new PreviewError(signal?.aborted ? "cancelled" : "unavailable"))
    )
    child.once("close", (code, killed) => {
      if (signal?.aborted) reject(new PreviewError("cancelled"))
      else if (overflow || code !== 0)
        reject(new PreviewError(!overflow && killed === "SIGKILL" ? "timeout" : "unavailable"))
      else resolve(output)
    })
  })
}

interface PreviewInventory {
  keys: Set<string>
  bindings: PreviewBinding[]
}

function inventory(json: string): PreviewInventory {
  const parsed = JSON.parse(json)
  if (!Array.isArray(parsed?.browsers)) throw new PreviewError("unavailable")
  const keys = new Set<string>()
  const bindings: PreviewBinding[] = []
  for (const browser of parsed.browsers) {
    if (
      typeof browser?.key !== "string" ||
      !/^[a-z0-9][a-z0-9_.-]*$/i.test(browser.key) ||
      keys.has(browser.key) ||
      !Array.isArray(browser.tabs)
    )
      throw new PreviewError("unavailable")
    keys.add(browser.key)
    // Upstream action selection may use a URL. Even an inactive or pending
    // second tab makes the page association ambiguous.
    if (browser.inCurrentTab !== true || browser.tabs.length !== 1) continue
    for (const tab of browser.tabs) {
      if (
        !Number.isSafeInteger(tab?.id) ||
        tab.id < 0 ||
        typeof tab.url !== "string" ||
        (tab.timeOrigin != null && (!Number.isFinite(tab.timeOrigin) || tab.timeOrigin <= 0)) ||
        typeof tab.targetId !== "string" ||
        !/^[a-z0-9_-]+$/i.test(tab.targetId)
      )
        continue
      bindings.push({
        browser: browser.key,
        tab: tab.id,
        url: tab.url,
        targetId: tab.targetId,
        ...(tab.timeOrigin != null ? { timeOrigin: tab.timeOrigin } : {}),
        active: tab.active === true,
      })
    }
  }
  return { keys, bindings }
}

export function parsePreviewBindings(json: string): PreviewBinding[] {
  return inventory(json).bindings
}

export async function listPreviewBindings(
  signal?: AbortSignal,
  run: Run = runPreviewBrowser
): Promise<PreviewBinding[]> {
  if (run === runPreviewBrowser && !(await previewSetupReady()))
    throw new PreviewError("unavailable")
  return parsePreviewBindings(await run(["ls", "--json"], signal))
}

export async function validatePreviewBinding(
  binding: PreviewBinding,
  signal?: AbortSignal,
  run: Run = runPreviewBrowser
): Promise<boolean> {
  try {
    const matches = (await listPreviewBindings(signal, run)).filter(
      (row) => row.browser === binding.browser
    )
    const current = matches[0]
    return (
      !signal?.aborted &&
      matches.length === 1 &&
      current.active &&
      current.tab === binding.tab &&
      current.url === binding.url &&
      current.timeOrigin === binding.timeOrigin &&
      current.targetId === binding.targetId
    )
  } catch {
    return false
  }
}

export const previewArgs = (target: string) => [
  "open",
  target,
  "--split",
  "right",
  "--size",
  "0.55",
]

/** A missing/ambiguous listing degrades to a manual preview, never the active tab. */
export async function openPreview(
  plan: PreviewPlan,
  signal: AbortSignal,
  { bind = false, run = runPreviewBrowser }: { bind?: boolean; run?: Run } = {}
): Promise<PreviewResult> {
  const result: PreviewResult = { cwd: plan.cwd, target: plan.target }
  const list = async () => inventory(await run(["ls", "--json"], signal))
  // Listing reads every open page and may trigger first-run setup in the
  // companion. A manual preview only needs the open command.
  const before = bind ? await list().catch(() => null) : null
  signal.throwIfAborted()
  if (
    plan.url.startsWith("file:") &&
    ((await realpath(plan.target)) !== plan.target || !(await stat(plan.target)).isFile())
  )
    throw new PreviewError("invalidTarget")
  const output = await run(previewArgs(plan.target), signal)
  signal.throwIfAborted()
  if (!before) return result
  const key = /^opened ([a-z0-9][a-z0-9_.-]*) \(terminal-browser ls for details\)$/im.exec(
    output
  )?.[1]
  if (!key || before.keys.has(key)) return result
  const after = await list().catch(() => null)
  signal.throwIfAborted()
  if (!after || [...after.keys].filter((id) => !before.keys.has(id)).length !== 1) return result
  const matches = after.bindings.filter((row) => row.browser === key)
  if (matches.length === 1 && matches[0].active && matches[0].url === plan.url)
    result.binding = matches[0]
  return result
}
