/**
 * `cognia-agent update` and `cognia-agent update check`.
 *
 * The CLI never rewrites itself. It works out which package manager owns the
 * install and, once the user confirms, delegates to that package manager. When
 * the source is ambiguous it prints every candidate command instead of picking
 * one, because a global install command that silently targets the wrong prefix
 * is worse than no command at all.
 *
 * Three installs are refused outright rather than upgraded:
 *  - a development checkout, where the binary points into a repo,
 *  - an `npx` style temporary invocation, which owns nothing to upgrade,
 *  - the sidecar the desktop app bundles, which ships with the app.
 *
 * Elevation is never requested. If a global prefix needs root, the user runs
 * the printed command themselves.
 */

import { spawn } from "node:child_process"

import type { ParsedArgs } from "./args"
import type { OutputSink } from "./output"
import { VERSION } from "../version"

export const CLI_PACKAGE = "@cognia/agent-cli"
export const DEFAULT_REGISTRY = "https://registry.npmjs.org"

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun"

export const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"]

const STRICT_SEMVER =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/i

/** Return true only for a valid semver string safe to pass to a package manager. */
export function isValidSemver(value: string): boolean {
  return STRICT_SEMVER.test(value.trim())
}

function assertSafeVersionSpec(version: string): string {
  if (version === "latest" || isValidSemver(version)) return version
  throw new Error(`unsafe version specifier: ${JSON.stringify(version)}`)
}

/** Structured argv for upgrading with a package manager (never invokes a shell). */
export function upgradeArgs(manager: PackageManager, version = "latest"): [string, string[]] {
  const safeVersion = assertSafeVersionSpec(version)
  const spec = `${CLI_PACKAGE}@${safeVersion}`
  switch (manager) {
    case "npm":
      return ["npm", ["install", "-g", spec]]
    case "pnpm":
      return ["pnpm", ["add", "-g", spec]]
    case "yarn":
      return ["yarn", ["global", "add", spec]]
    case "bun":
      return ["bun", ["add", "-g", spec]]
  }
}

/** The upgrade command for one package manager. */
export function upgradeCommand(manager: PackageManager, version = "latest"): string {
  const [bin, argv] = upgradeArgs(manager, version)
  return `${bin} ${argv.join(" ")}`
}

export type InstallSource =
  | { kind: "managed"; manager: PackageManager }
  | { kind: "ambiguous" }
  | { kind: "self-managed"; reason: "dev-checkout" | "npx" | "desktop-sidecar" }

/**
 * Classify an install from the path of the running script.
 *
 * Path shape is the only signal available without spawning four package
 * managers, and it is a heuristic. `ambiguous` is a first-class answer.
 */
export function classifyInstall(scriptPath: string): InstallSource {
  const p = scriptPath.replace(/\\/g, "/").toLowerCase()
  if (p.includes("/_npx/") || p.includes("/.npm/_npx")) {
    return { kind: "self-managed", reason: "npx" }
  }
  if (p.includes("/cognia.app/") || p.includes("/resources/sidecar/")) {
    return { kind: "self-managed", reason: "desktop-sidecar" }
  }
  // A repo checkout: `cli/dist/...` next to a workspace, not a global prefix.
  if (p.includes("/cli/dist/") && !p.includes("/node_modules/")) {
    return { kind: "self-managed", reason: "dev-checkout" }
  }
  if (p.includes("/.bun/") || p.includes("/bun/install/"))
    return { kind: "managed", manager: "bun" }
  if (p.includes("/pnpm/") || p.includes("/.pnpm")) return { kind: "managed", manager: "pnpm" }
  if (p.includes("/.yarn/") || p.includes("/yarn/global")) {
    return { kind: "managed", manager: "yarn" }
  }
  if (p.includes("/lib/node_modules/") || p.includes("/node_modules/.bin/")) {
    return { kind: "managed", manager: "npm" }
  }
  return { kind: "ambiguous" }
}

export interface RegistryVersions {
  latest: string
  /** Versions published on the `beta` dist-tag, when one exists. */
  beta?: string
}

/** Ask the registry what is published. Never throws. */
export async function fetchPublishedVersions(
  registry = DEFAULT_REGISTRY,
  fetchImpl: typeof fetch = fetch
): Promise<RegistryVersions | null> {
  try {
    const response = await fetchImpl(`${registry}/${encodeURIComponent(CLI_PACKAGE)}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    })
    if (!response.ok) return null
    const body = (await response.json()) as { "dist-tags"?: Record<string, string> }
    const latest = body["dist-tags"]?.latest
    if (typeof latest !== "string" || !isValidSemver(latest)) return null
    const rawBeta = body["dist-tags"]?.beta
    const beta = typeof rawBeta === "string" && isValidSemver(rawBeta) ? rawBeta : undefined
    return { latest, beta }
  } catch {
    return null
  }
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(raw: string): ParsedSemver | null {
  const match = STRICT_SEMVER.exec(raw.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null
  }
  const prerelease = match[4] ? match[4].split(".") : []
  if (prerelease.some((id) => id.length === 0)) return null
  return { major, minor, patch, prerelease }
}

/**
 * Full SemVer 2.0.0 §11 precedence compare tolerating a leading `v` prefix (P05).
 * Returns true strictly when `candidate > current`; invalid inputs return false.
 */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseSemver(candidate)
  const b = parseSemver(current)
  if (!a || !b) return false
  if (a.major !== b.major) return a.major > b.major
  if (a.minor !== b.minor) return a.minor > b.minor
  if (a.patch !== b.patch) return a.patch > b.patch

  // Stable release has higher precedence than any pre-release of the same version.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return false
  if (a.prerelease.length === 0) return true
  if (b.prerelease.length === 0) return false

  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return false
    if (bi === undefined) return true
    if (ai === bi) continue
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const aBig = BigInt(ai)
      const bBig = BigInt(bi)
      if (aBig === bBig) continue
      return aBig > bBig
    }
    // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric.
    if (aNum !== bNum) return !aNum
    return ai > bi
  }
  return false
}

export interface UpdateCommandDeps {
  out: OutputSink
  scriptPath?: string
  currentVersion?: string
  fetchVersions?: () => Promise<RegistryVersions | null>
  /** Run the delegated upgrade. Returns the child's exit code. */
  run?: (command: string) => Promise<number>
  /** Ask the user to confirm. Non-interactive sessions answer false. */
  confirm?: (question: string) => Promise<boolean>
}

const SAFE_CMD_ARG = /^[A-Za-z0-9@/_.:+-]+$/

/**
 * Platform-aware spawn spec for running a package-manager self-upgrade.
 *
 * Node.js refuses to spawn `.cmd`/`.bat` shims directly with `shell: false`
 * on Windows (`EINVAL`, CVE-2024-27980). For `npm`, `pnpm`, and `yarn` on
 * Windows we therefore invoke `cmd.exe /d /c <bin>.cmd <validated-args>`
 * explicitly with `shell: false` after asserting every argument token is
 * strictly free of shell metacharacters, whitespace, and quotes (F13).
 */
export function upgradeSpawnSpec(
  manager: PackageManager,
  version: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env
): {
  executable: string
  argv: string[]
  options: { shell: false; stdio: "inherit" }
} {
  const [bin, argv] = upgradeArgs(manager, version)
  if (platform === "win32" && bin !== "bun") {
    const tokens = [`${bin}.cmd`, ...argv]
    for (const token of tokens) {
      if (!SAFE_CMD_ARG.test(token)) {
        throw new Error(`unsafe Windows upgrade argument: ${JSON.stringify(token)}`)
      }
    }
    const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe"
    return {
      executable: comspec,
      argv: ["/d", "/c", ...tokens],
      options: { shell: false, stdio: "inherit" },
    }
  }
  return {
    executable: bin,
    argv,
    options: { shell: false, stdio: "inherit" },
  }
}

function defaultRun(manager: PackageManager, version: string): Promise<number> {
  const spec = upgradeSpawnSpec(manager, version)
  return new Promise((resolve) => {
    const child = spawn(spec.executable, spec.argv, spec.options)
    child.on("close", (code) => resolve(code ?? 1))
    child.on("error", () => resolve(1))
  })
}

async function defaultConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  process.stdout.write(`${question} [y/N] `)
  return new Promise((resolve) => {
    const onData = (chunk: Buffer) => {
      process.stdin.off("data", onData)
      process.stdin.pause()
      resolve(/^y/i.test(chunk.toString().trim()))
    }
    process.stdin.resume()
    process.stdin.once("data", onData)
  })
}

export async function updateCommand(args: ParsedArgs, deps: UpdateCommandDeps): Promise<number> {
  const out = deps.out
  const current = deps.currentVersion ?? VERSION
  const json = args.flags.json === true
  if (args.subcommand !== undefined && args.subcommand !== "check") {
    if (json) out.json({ ok: false, error: "unknown_subcommand", subcommand: args.subcommand })
    else out.error(`update: unknown subcommand "${args.subcommand}" (expected "check" or none)`)
    return 2
  }
  const checkOnly = args.subcommand === "check"
  const assumeYes = args.flags.yes === true

  const versions = await (deps.fetchVersions ?? (() => fetchPublishedVersions()))()
  if (!versions) {
    if (json) out.json({ ok: false, error: "registry_unreachable", current })
    else out.error("Could not reach the registry to check for a newer CLI.")
    return 1
  }

  const target = versions.latest
  if (!isValidSemver(target)) {
    if (json) out.json({ ok: false, error: "invalid_registry_version", current, latest: target })
    else out.error(`Refusing invalid version from registry: ${target}`)
    return 1
  }
  const available = isNewer(target, current)

  if (!available) {
    if (json) out.json({ ok: true, current, latest: target, updateAvailable: false })
    else out.write(`cognia-agent ${current} is up to date.\n`)
    return 0
  }

  const source = classifyInstall(deps.scriptPath ?? process.argv[1] ?? "")

  if (json) {
    out.json({
      ok: true,
      current,
      latest: target,
      updateAvailable: true,
      source,
      commands:
        source.kind === "managed"
          ? [upgradeCommand(source.manager, target)]
          : source.kind === "ambiguous"
            ? PACKAGE_MANAGERS.map((m) => upgradeCommand(m, target))
            : [],
    })
    return 0
  }

  out.write(`cognia-agent ${current} to ${target} is available.\n`)

  if (source.kind === "self-managed") {
    const explanation = {
      npx: "This is a temporary npx run. Nothing is installed, so there is nothing to update.",
      "dev-checkout": "This is a development checkout. Update it with git and a rebuild.",
      "desktop-sidecar":
        "This CLI ships inside the Cognia desktop app. Update the app and it comes along.",
    }[source.reason]
    out.write(`${explanation}\n`)
    return 0
  }

  if (checkOnly) {
    const commands =
      source.kind === "managed"
        ? [upgradeCommand(source.manager, target)]
        : PACKAGE_MANAGERS.map((m) => upgradeCommand(m, target))
    out.write(`Run:\n${commands.map((c) => `  ${c}`).join("\n")}\n`)
    return 0
  }

  if (source.kind === "ambiguous") {
    out.write(
      "Cognia could not tell which package manager installed this CLI. Run the one you used:\n"
    )
    out.write(`${PACKAGE_MANAGERS.map((m) => `  ${upgradeCommand(m, target)}`).join("\n")}\n`)
    return 0
  }

  const command = upgradeCommand(source.manager, target)
  const confirmed =
    assumeYes || (await (deps.confirm ?? defaultConfirm)(`Run "${command}" to update?`))
  if (!confirmed) {
    out.write(`Skipped. Run it yourself with:\n  ${command}\n`)
    return 0
  }
  return deps.run ? deps.run(command) : defaultRun(source.manager, target)
}
