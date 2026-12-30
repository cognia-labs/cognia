/** Trusted companion catalog. Neither plugins nor market records supply argv. */
import { execFile } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { lstat, readFile, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { installMethodOf, pickInstallMethod } from "@/lib/ai/agent/external/config/install-methods"
import { parseProbeVersion } from "@/lib/ai/agent/external/config/runtime-version"
import { satisfiesMinVersion } from "@/lib/cli-bridge/minimum-version"
import type { PluginBinaryStatus } from "@/lib/plugin/cli-tools/binary-status"
import type { ResolvedConfig } from "../../config/schema"
import { commandExists } from "../../runtime/external/node-backend"
import { resolveProbeExecutable } from "../../runtime/external/version-probe"
import { inspectInstalledSkill } from "../../skill/installed-skill"
import { previewEnvironment, previewSetupReady } from "./preview-controller"
import {
  terminalBrowserCompatibility,
  type TerminalBrowserCompatibility,
} from "./terminal-browser-compat"
import {
  runToolInstall,
  type InstallMethod,
  type InstallPlan,
  type ToolInstallDeps,
} from "./tool-install"

type ToolId = "terminal-browser" | "agent-browser" | "gh"
interface Companion extends InstallPlan {
  name: ToolId
  docsUrl: string
  configure?: InstallMethod
  skillSlug?: string
}

function configure(command: string, arg: string): InstallMethod {
  return {
    kind: "configure",
    command,
    args: [arg],
    display: command + " " + arg,
    label: arg,
    requires: [command],
  }
}

export function companionCatalog(platform: NodeJS.Platform = process.platform): Companion[] {
  return [
    {
      name: "terminal-browser",
      command: "terminal-browser",
      docsUrl: "https://github.com/zenbu-labs/terminal-browser",
      skillSlug: "terminal-browser",
      methods:
        platform === "darwin" || platform === "linux"
          ? [
              installMethodOf({ kind: "brew", formula: "terminal-browser", cask: true }),
              installMethodOf({
                kind: "script",
                url: "https://terminal-browser.sh/install",
                shell: "bash",
              }),
            ]
          : [],
      configure: platform === "win32" ? undefined : configure("terminal-browser", "setup"),
    },
    {
      name: "agent-browser",
      command: "agent-browser",
      docsUrl: "https://agent-browser.dev/installation",
      methods: [installMethodOf({ kind: "npm", package: "agent-browser" })],
      configure: configure("agent-browser", "install"),
      skillSlug: "agent-browser",
    },
    {
      name: "gh",
      command: "gh",
      docsUrl: "https://cli.github.com/",
      methods: platform === "darwin" ? [installMethodOf({ kind: "brew", formula: "gh" })] : [],
    },
  ]
}

export function isCompanionTool(name: string): name is ToolId {
  return companionCatalog().some((tool) => tool.name === name)
}

interface ProbeDeps {
  exists?: (command: string) => Promise<boolean>
  executable?: (command: string) => string | null
  probe?: (executable: string) => Promise<string>
}

async function versionProbe(executable: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ["--version"],
      {
        env: previewEnvironment(),
        cwd: os.homedir(),
        timeout: 2500,
        maxBuffer: 8192,
        windowsHide: true,
      },
      (error, stdout, stderr) => (error ? reject(error) : resolve(stdout || stderr))
    )
  })
}

export async function probeCompanionBinary(
  name: string,
  minVersion?: string,
  deps: ProbeDeps = {}
): Promise<PluginBinaryStatus | undefined> {
  const tool = companionCatalog().find((entry) => entry.name === name)
  if (!tool) return undefined
  const available = await (deps.exists ?? commandExists)(name)
  const executable = available ? (deps.executable ?? resolveProbeExecutable)(name) : null
  const output = executable ? await (deps.probe ?? versionProbe)(executable).catch(() => "") : ""
  const version = parseProbeVersion("semver-first-line", output) ?? null
  return {
    name,
    available,
    version,
    path: executable,
    minVersion,
    satisfiesMin: available && satisfiesMinVersion(version, minVersion),
    documentation: tool.docsUrl,
  }
}

export interface CompanionContext {
  config: ResolvedConfig
  home: string
  osHome?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  tty?: boolean
}

// A piped session can retain isTTY without a controlling /dev/tty. Upstream
// setup defaults to agreement if opening the controlling terminal fails.
function interactiveTerminal(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.platform === "win32") return false
  try {
    closeSync(openSync("/dev/tty", "r+"))
    return true
  } catch {
    return false
  }
}

type SkillCheck = Awaited<ReturnType<typeof inspectInstalledSkill>>
export interface CompanionSummary {
  name: ToolId
  available: boolean
  version: string | null
  compatibility?: TerminalBrowserCompatibility
  skill?: Exclude<SkillCheck["status"], "ready"> | "enabled" | "inactive"
}

export interface CompanionRow extends CompanionSummary {
  methods: InstallMethod[]
  configure?: InstallMethod
  docsUrl: string
  skillInfo?: SkillCheck
  skillDir?: string
  setupReady?: boolean
  conflicts?: string[]
}

export function companionSkillOptions({ config, home, osHome = os.homedir() }: CompanionContext) {
  return {
    cwd: config.cwd,
    home,
    osHome,
    externalSkills: config.externalSkills,
    skillDirs: config.skillDirs,
  }
}

async function setupConflicts(executable: string | null, osHome: string, shared: string) {
  const dirs = [shared]
  if (executable) {
    const dist = path.dirname(path.dirname(await realpath(executable).catch(() => executable)))
    const manifest = await readFile(path.join(dist, "skills", "manifest"), "utf8").catch(() => "")
    for (const row of manifest.split("\n")) {
      const [kind, , location] = row.trim().split(/\s+/)
      if (kind === "agent" && /^\.[\w-]+\/skills$/.test(location))
        dirs.push(path.join(osHome, location, "terminal-browser"))
    }
  }
  const existing = await Promise.all(
    dirs.map(
      async (d) =>
        await lstat(d).then(
          () => d,
          () => null
        )
    )
  )
  return existing.filter((d): d is string => d !== null)
}

/** Read-only discovery. In particular no terminal-browser ls or auto-setup. */
export async function inspectCompanions(
  context: CompanionContext,
  deps: ProbeDeps = {}
): Promise<CompanionRow[]> {
  const { env = process.env, platform = process.platform, tty = interactiveTerminal() } = context
  const opts = companionSkillOptions(context)
  // The setup and preview processes run from the OS home, independent of
  // the project being reviewed. Resolve a relative override the same way.
  const sharedRoot = path.resolve(opts.osHome, env.AGENT_SKILLS_HOME || ".agents/skills")
  const exists = deps.exists ?? commandExists
  return Promise.all(
    companionCatalog(platform).map(async (tool): Promise<CompanionRow> => {
      const binary = (await probeCompanionBinary(tool.name, undefined, deps))!
      const methods = (
        await Promise.all(tool.methods.map((method) => pickInstallMethod([method], exists)))
      ).filter((m): m is InstallMethod => !!m)
      const row: CompanionRow = {
        name: tool.name,
        available: binary.available,
        version: binary.version,
        methods,
        configure: tool.configure,
        docsUrl: tool.docsUrl,
      }
      if (tool.skillSlug) {
        // Either Skill can come from the CLI marketplace. The scanner still
        // decides which source wins and reports project-level shadowing.
        const local = path.join(opts.home, "skills", tool.skillSlug)
        const shared = path.join(sharedRoot, tool.skillSlug)
        row.skillDir = await lstat(local).then(
          () => local,
          () => shared
        )
        const info = await inspectInstalledSkill(opts, tool.skillSlug, row.skillDir).catch(() => ({
          status: "invalid" as const,
        }))
        row.skillInfo = info
        row.skill = info.status === "ready" ? (info.enabled ? "enabled" : "inactive") : info.status
      }
      if (tool.name === "terminal-browser") {
        const [hasWezTerm, hasTmux] = await Promise.all([exists("wezterm"), exists("tmux")])
        row.compatibility = terminalBrowserCompatibility({
          env,
          platform,
          tty,
          version: binary.version,
          hasWezTerm,
          hasTmux,
        })
        if (!tty || platform === "win32") row.configure = undefined
        if (binary.available) {
          row.setupReady = await previewSetupReady(binary.path)
          row.conflicts = await setupConflicts(
            binary.path,
            opts.osHome,
            path.join(sharedRoot, tool.name)
          )
        }
      }
      return row
    })
  )
}

export async function companionReport(context: CompanionContext): Promise<CompanionSummary[]> {
  const rows = await inspectCompanions(context)
  return rows.map(({ name, available, version, compatibility, skill }) => ({
    name,
    available,
    version,
    compatibility,
    skill,
  }))
}

const active = new Set<ToolId>()
export async function runCompanionInstall(
  name: ToolId,
  method: InstallMethod,
  options: Pick<ToolInstallDeps, "onLine" | "signal"> & { run?: typeof runToolInstall } = {}
) {
  if (active.has(name)) throw new Error("busy")
  const tool = companionCatalog().find((t) => t.name === name)
  const approved =
    tool &&
    [...tool.methods, tool.configure].find(
      (m) => m && m.display === method.display && m.kind === method.kind
    )
  if (!approved) throw new Error("unavailable")
  const interactive = approved.kind === "configure" && name === "terminal-browser"
  if (interactive && !interactiveTerminal()) throw new Error("unavailable")
  active.add(name)
  try {
    return await (options.run ?? runToolInstall)({
      method: approved,
      onLine: options.onLine,
      signal: options.signal,
      cwd: os.homedir(),
      interactive,
      ...(approved.kind === "configure" ? { env: previewEnvironment() } : {}),
    })
  } finally {
    active.delete(name)
  }
}

/** User-triggered and separate from /doctor. This creates an ephemeral
 * headless launch test and may remove obsolete daemon metadata. */
export const browserCheckArgs = ["doctor", "--offline", "--json"]
export async function checkBrowserLaunch(signal: AbortSignal): Promise<boolean> {
  const executable = resolveProbeExecutable("agent-browser")
  if (!executable) return false
  return new Promise((resolve) => {
    execFile(
      executable,
      browserCheckArgs,
      {
        env: previewEnvironment(),
        cwd: os.homedir(),
        timeout: 25_000,
        signal,
        maxBuffer: 256 * 1024,
      },
      (_err, stdout) => {
        try {
          const payload = JSON.parse(stdout)
          resolve(
            Array.isArray(payload.checks) &&
              payload.checks.some(
                (c: { id?: string; status?: string }) =>
                  c?.id === "launch.elapsed" && (c.status === "pass" || c.status === "warn")
              )
          )
        } catch {
          resolve(false)
        }
      }
    )
  })
}
