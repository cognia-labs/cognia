/**
 * Installing a missing external-agent CLI from the failure page.
 *
 * When {@link connectBackend} fails at the `command` stage — the agent's binary
 * isn't installed — the failure page offers to install it instead of only
 * telling the user to. This module is the honest, data-driven half of that:
 *
 *  - {@link INSTALL_PLANS} maps each agent binary to its *officially supported*
 *    install methods, ordered by preference (a package-manager install first,
 *    then the vendor's curl installer). Nothing is inferred from prose.
 *  - {@link pickInstallMethod} chooses the first method whose prerequisite tools
 *    are actually present, so a curl installer is never offered without `curl`
 *    and an npm install is never offered without `npm`.
 *  - {@link runInstall} runs the chosen method as a normal (unsandboxed) child —
 *    it is the user's own approved install command, not the untrusted agent — and
 *    streams its output, with the same enriched PATH the resolver uses so
 *    `npm` / `brew` / `curl` are found even from a minimal environment.
 *
 * Every catalog runtime that launches its own binary (the Claude and Codex ACP
 * adapters, Gemini, Qwen, Pi, ...) needs a plan here: making every chat startup
 * depend on `npx` fetching from npm left the UI stuck at "Starting agent", so
 * the catalog moved them to system-installed executables. Only legacy saved
 * launches still go through `npx`, which needs nothing but Node.
 */
import { spawn as nodeSpawn } from "node:child_process"
import readline from "node:readline"

import {
  EXTERNAL_AGENT_RUNTIMES,
  findRuntimeById,
  isDistributionInstallable,
} from "@/lib/ai/agent/external/config/install-catalog"

import { resolveAgentSearchPath } from "../../runtime/external/agent-path"

export type InstallMethodKind = "npm" | "pnpm" | "brew" | "curl" | "uv" | "managed"

/**
 * Who owns the bytes an install method puts on disk.
 *
 * Every method here is `user-managed`: a global `npm install -g`, a Homebrew
 * formula and a vendor `curl | sh` all install outside any root Cognia owns.
 * Cognia produces no receipt for them, cannot verify them afterwards, cannot
 * roll them back, and must never delete them. Saying so in the type is what
 * keeps the TUI from presenting them as equivalent to a managed install — they
 * are an explicit handoff to the user's own package manager.
 *
 * A `cognia-managed` method exists only where the runtime catalog carries a
 * fully pinned distribution (exact version plus an approved frozen lock, or an
 * https artifact with a checksum). None do yet; the branch is here so adding
 * one is a catalog edit rather than a rewrite of this module.
 */
export type InstallOwnership = "cognia-managed" | "user-managed"

export interface InstallMethod {
  kind: InstallMethodKind
  /** Who owns what this method installs. See {@link InstallOwnership}. */
  ownership: InstallOwnership
  /** Short label for the method, shown on the install choice (e.g. "npm"). */
  label: string
  /** The exact command line shown to the user before it runs. */
  display: string
  /** The executable actually spawned. */
  command: string
  args: string[]
  /** Bare commands that must ALL resolve before this method may be offered. */
  requires: string[]
}

export interface InstallPlan {
  /** The agent binary this plan installs (the command that was missing). */
  command: string
  /**
   * Catalog runtime this plan installs.
   *
   * Binds the TUI's offers to the same source the desktop governs, so a plan
   * cannot drift into installing something the catalog does not describe.
   * `undefined` only for prerequisites that are not agent runtimes at all.
   */
  runtimeId?: string
  /** Agent display name, used in the prompt ("Install Factory Droid?"). */
  name: string
  /** Install methods, most-preferred first. May be empty (docs-only agents). */
  methods: InstallMethod[]
  /** Where to read more when no method can run here. */
  docsUrl?: string
}

const npm = (label: string, pkg: string): InstallMethod => ({
  kind: "npm",
  ownership: "user-managed",
  label: "npm",
  display: `npm install -g ${pkg}`,
  command: "npm",
  args: ["install", "-g", pkg],
  requires: ["npm"],
})

const brew = (formula: string, opts?: { cask?: boolean }): InstallMethod => ({
  kind: "brew",
  ownership: "user-managed",
  label: "Homebrew",
  display: `brew install ${opts?.cask ? "--cask " : ""}${formula}`,
  command: "brew",
  args: ["install", ...(opts?.cask ? ["--cask"] : []), formula],
  requires: ["brew"],
})

/** A vendor curl installer. `shell` is the interpreter the official one-liner
 * pipes into; it is required alongside `curl` so the method is hidden when
 * either is absent. Enables `pipefail` for bash and downloads to a temp file
 * for POSIX sh so a failed curl never exits 0 through the pipe (P56). */
const curl = (url: string, shell: "sh" | "bash", curlFlags = "-fsSL"): InstallMethod => {
  const pipeline = `curl ${curlFlags} ${url} | ${shell}`
  const args =
    shell === "bash"
      ? ["-o", "pipefail", "-c", pipeline]
      : [
          "-c",
          `set -e; tmp="$(mktemp)" && trap 'rm -f "$tmp"' EXIT && curl ${curlFlags} ${url} -o "$tmp" && sh "$tmp"`,
        ]
  return {
    kind: "curl",
    ownership: "user-managed",
    label: `${shell} installer`,
    display: pipeline,
    command: shell,
    args,
    requires: ["curl", shell],
  }
}

/**
 * Officially-supported install methods per agent binary. Keyed by the bare
 * command a preset launches, so a `command`-stage failure resolves its plan
 * directly from `failure.command`.
 */
export const INSTALL_PLANS: Record<string, InstallPlan> = {
  "claude-agent-acp": {
    command: "claude-agent-acp",
    runtimeId: "claude-agent-acp",
    name: "Claude Agent ACP adapter",
    methods: [npm("npm", "@agentclientprotocol/claude-agent-acp")],
    docsUrl: "https://github.com/agentclientprotocol/claude-agent-acp",
  },
  codex: {
    command: "codex",
    runtimeId: "codex-app-server",
    name: "OpenAI Codex CLI",
    methods: [npm("npm", "@openai/codex"), brew("codex")],
    docsUrl: "https://developers.openai.com/codex/cli",
  },
  "codex-acp": {
    command: "codex-acp",
    runtimeId: "codex-acp",
    name: "Codex ACP adapter",
    methods: [npm("npm", "@agentclientprotocol/codex-acp")],
    docsUrl: "https://github.com/agentclientprotocol/codex-acp",
  },
  gemini: {
    command: "gemini",
    runtimeId: "gemini-cli",
    name: "Gemini CLI",
    methods: [npm("npm", "@google/gemini-cli"), brew("gemini-cli")],
    docsUrl: "https://github.com/google-gemini/gemini-cli",
  },
  qwen: {
    command: "qwen",
    runtimeId: "qwen-code",
    name: "Qwen Code",
    methods: [npm("npm", "@qwen-code/qwen-code"), brew("qwen-code")],
    docsUrl: "https://github.com/QwenLM/qwen-code",
  },
  copilot: {
    command: "copilot",
    runtimeId: "copilot-cli",
    name: "GitHub Copilot CLI",
    methods: [npm("npm", "@github/copilot")],
    docsUrl: "https://docs.github.com/copilot/reference/copilot-cli-reference/acp-server",
  },
  pi: {
    // Pi's own certified floor is 0.84.1 (ADR-0119), but the plan installs the
    // current release rather than pinning it: the preset rejects anything
    // BELOW the floor and merely marks anything above as unverified, so a pin
    // would freeze users onto an older build than the one Cognia will happily
    // run.
    command: "pi",
    runtimeId: "pi",
    name: "Pi",
    methods: [npm("npm", "@earendil-works/pi-coding-agent")],
    docsUrl: "https://pi.dev/docs/latest/rpc",
  },
  kimi: {
    command: "kimi",
    runtimeId: "kimi",
    name: "Kimi Code (Node.js 22.19+)",
    methods: [npm("Kimi Code", "@moonshot-ai/kimi-code@2.1.1")],
    docsUrl: "https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started",
  },
  cline: {
    command: "cline",
    runtimeId: "cline",
    name: "Cline",
    methods: [npm("Cline", "cline@3.0.67")],
    docsUrl: "https://docs.cline.bot/usage/acp",
  },
  qoder: {
    command: "qoder",
    runtimeId: "qoder",
    name: "Qoder",
    methods: [
      {
        ...curl("https://qoder.com/install", "bash"),
        args: ["-o", "pipefail", "-c", "curl -fsSL https://qoder.com/install | bash"],
      },
    ],
    docsUrl: "https://docs.qoder.com/cli/installation",
  },
  goose: {
    command: "goose",
    runtimeId: "goose",
    name: "Goose",
    methods: [
      brew("block-goose-cli"),
      {
        ...curl(
          "https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh",
          "bash"
        ),
        display:
          "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
        args: [
          "-o",
          "pipefail",
          "-c",
          "curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
        ],
      },
    ],
    docsUrl: "https://goose-docs.ai/docs/getting-started/installation/",
  },
  aider: {
    command: "aider",
    runtimeId: "aider",
    name: "Aider",
    methods: [
      {
        kind: "uv",
        ownership: "user-managed",
        label: "uv (isolated Python 3.12)",
        display: "uv tool install --force --python python3.12 --with pip aider-chat==0.86.2",
        command: "uv",
        args: [
          "tool",
          "install",
          "--force",
          "--python",
          "python3.12",
          "--with",
          "pip",
          "aider-chat==0.86.2",
        ],
        requires: ["uv"],
      },
    ],
    docsUrl: "https://aider.chat/docs/install.html",
  },
  devin: {
    command: "devin",
    runtimeId: "devin",
    name: "Devin CLI",
    methods: [curl("https://cli.devin.ai/install.sh", "bash"), brew("devin-cli", { cask: true })],
    docsUrl: "https://docs.devin.ai/cli/index",
  },
  opencode: {
    command: "opencode",
    runtimeId: "opencode",
    name: "OpenCode",
    methods: [
      npm("npm", "opencode-ai"),
      brew("sst/tap/opencode"),
      curl("https://opencode.ai/install", "bash"),
    ],
    docsUrl: "https://opencode.ai/docs",
  },
  "cursor-agent": {
    command: "cursor-agent",
    runtimeId: "cursor-agent",
    name: "Cursor CLI",
    methods: [curl("https://cursor.com/install", "bash", "-fsS")],
    docsUrl: "https://docs.cursor.com/en/cli/overview",
  },
  droid: {
    command: "droid",
    runtimeId: "droid",
    name: "Factory Droid",
    methods: [curl("https://app.factory.ai/cli", "sh")],
    docsUrl: "https://docs.factory.ai/cli/getting-started/quickstart",
  },
  "kiro-cli": {
    // Kiro's installer requires an interactive AWS Builder ID / IAM Identity
    // Center browser sign-in, so it cannot run unattended — docs only.
    command: "kiro-cli",
    runtimeId: "kiro-cli",
    name: "Kiro CLI",
    methods: [],
    docsUrl: "https://kiro.dev/docs/cli/installation/",
  },
  npx: {
    // A missing `npx` means Node itself is absent; installing Node is out of
    // scope for an in-TUI installer, so this is docs-only.
    // No `runtimeId`: Node is a prerequisite, not an agent runtime.
    command: "npx",
    name: "Node.js (provides npx)",
    methods: [],
    docsUrl: "https://nodejs.org/en/download",
  },
}

// New catalog binaries get their governed docs until an explicit, supported
// installation method is available. Keep curated methods for shared commands.
for (const { systemCommand, runtimeId, displayName, docsUrl } of EXTERNAL_AGENT_RUNTIMES) {
  if (systemCommand)
    INSTALL_PLANS[systemCommand] ??= {
      command: systemCommand,
      runtimeId,
      name: displayName,
      methods: [],
      docsUrl,
    }
}

/**
 * What Cognia can offer for a missing runtime, catalog first.
 *
 * A `cognia-managed` offer means Cognia installs into a root it owns, verifies
 * it, and can update, roll back and remove it. Anything else is an explicit
 * handoff: the install runs the user's own package manager, leaves no receipt,
 * and Cognia will never touch those files again. The TUI has to be able to tell
 * the two apart, which is why this returns the ownership rather than a bare
 * list of commands.
 */
export interface InstallOffer {
  ownership: InstallOwnership
  /** Present for a managed offer: what the catalog would install. */
  managedVersion?: string
  /** User-managed methods, most-preferred first. Empty for docs-only agents. */
  methods: InstallMethod[]
  docsUrl?: string
}

export function installOfferFor(plan: InstallPlan): InstallOffer {
  const entry = plan.runtimeId ? findRuntimeById(plan.runtimeId) : undefined
  const managed = entry?.distributions.find(isDistributionInstallable)

  if (managed) {
    return {
      ownership: "cognia-managed",
      managedVersion: managed.version,
      // A managed install supersedes the global ones rather than sitting
      // alongside them: offering both would let a user install the governed
      // copy and then shadow it with an unpinned global one.
      methods: [],
      docsUrl: entry?.docsUrl ?? plan.docsUrl,
    }
  }

  return {
    ownership: "user-managed",
    methods: plan.methods,
    docsUrl: entry?.docsUrl ?? plan.docsUrl,
  }
}

/**
 * Cognia-managed runtime install plans (separate from user-managed `INSTALL_PLANS`
 * whose entries map 1:1 onto `systemCommand` executables). Managed runtimes own
 * their own isolated root, verification and rollback rather than handing off to
 * a global package manager.
 */
export const MANAGED_INSTALL_PLANS: Record<string, InstallPlan> = {
  "deepseek-harness": {
    command: "deepseek-harness",
    runtimeId: "deepseek-harness",
    name: "DeepSeek Harness",
    methods: [
      {
        kind: "managed",
        ownership: "cognia-managed",
        label: "Cognia managed runtime",
        display: "cognia-agent backend install deepseek-harness",
        command: "cognia-agent",
        args: ["backend", "install", "deepseek-harness"],
        requires: ["node", "npm"],
      },
    ],
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
  },
}

/** The install plan for a missing command or managed runtime, or `undefined` when none is known. */
export function resolveInstallPlan(command: string | undefined): InstallPlan | undefined {
  if (!command) return undefined
  const key = command.trim()
  return INSTALL_PLANS[key] ?? MANAGED_INSTALL_PLANS[key]
}

/**
 * The first method in `plan` whose prerequisite tools all resolve, or
 * `undefined` when nothing installable is available here (so the caller falls
 * back to the docs link). `commandExists` is the enriched resolver, injected.
 */
export async function pickInstallMethod(
  plan: InstallPlan,
  commandExists: (command: string) => Promise<boolean>
): Promise<InstallMethod | undefined> {
  for (const method of plan.methods) {
    const checks = await Promise.all(method.requires.map((tool) => commandExists(tool)))
    if (checks.every(Boolean)) return method
  }
  return undefined
}

export interface RunInstallDeps {
  method: InstallMethod
  /** Streamed a line at a time as the installer writes to stdout/stderr. */
  onLine?: (line: string) => void
  /** Injectable for tests; defaults to `child_process.spawn`. */
  spawnFn?: typeof nodeSpawn
  /** Injectable env; defaults to the ambient env with an enriched PATH so
   * `npm` / `brew` / `curl` resolve from a minimal launching environment. */
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** Cancels the installer and its subprocess tree. */
  signal?: AbortSignal
  /** Process-tree termination seam for tests. */
  killProcessTree?: (child: ReturnType<typeof nodeSpawn>) => void
  /** Injectable seam for Cognia-managed runtime installs. */
  installManagedRuntime?: (
    runtimeId: string,
    opts: { onLine?: (line: string) => void; signal?: AbortSignal }
  ) => Promise<RunInstallResult>
}

export interface RunInstallResult {
  ok: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

/**
 * Run one install method to completion. Never rejects — the failure page needs a
 * value it can render, and a spawn error (`ENOENT`, a shell that isn't there) is
 * a normal "install failed" outcome, not an exception.
 */
export async function runInstall(deps: RunInstallDeps): Promise<RunInstallResult> {
  if (deps.method.kind === "managed") {
    const runtimeId = deps.method.args[deps.method.args.length - 1] ?? ""
    if (deps.installManagedRuntime) {
      return await deps.installManagedRuntime(runtimeId, {
        onLine: deps.onLine,
        signal: deps.signal,
      })
    }
    if (runtimeId === "deepseek-harness" && !deps.spawnFn) {
      if (deps.signal?.aborted) {
        return { ok: false, exitCode: null, signal: "SIGTERM" }
      }
      try {
        deps.onLine?.("Installing Cognia-managed DeepSeek Harness runtime...")
        const [{ defaultDataRoot, installDshRuntime }, { resolveRuntimeSourceDir }] =
          await Promise.all([
            import("../../runtime/external/dsh-installer"),
            import("../../cli/backend-command"),
          ])
        const dataRoot = defaultDataRoot()
        const channel = await installDshRuntime({
          dataRoot,
          sourceDir: resolveRuntimeSourceDir(import.meta.url),
          onProgress: deps.onLine,
          signal: deps.signal,
        })
        if (deps.signal?.aborted) {
          return { ok: false, exitCode: null, signal: "SIGTERM" }
        }
        deps.onLine?.(`Installed DeepSeek Harness (${channel.channelId})`)
        return { ok: true, exitCode: 0, signal: null }
      } catch (error) {
        if (deps.signal?.aborted) return { ok: false, exitCode: null, signal: "SIGTERM" }
        deps.onLine?.(error instanceof Error ? error.message : String(error))
        return { ok: false, exitCode: 1, signal: null }
      }
    }
  }
  const spawn = deps.spawnFn ?? nodeSpawn
  const env = deps.env ?? { ...process.env, PATH: resolveAgentSearchPath() }
  return await new Promise<RunInstallResult>((resolve) => {
    let settled = false
    const done = (result: RunInstallResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let child
    try {
      child = spawn(deps.method.command, deps.method.args, {
        env,
        ...(deps.cwd ? { cwd: deps.cwd } : {}),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      })
    } catch (error) {
      deps.onLine?.(error instanceof Error ? error.message : String(error))
      done({ ok: false, exitCode: null, signal: null })
      return
    }
    const terminate = (): void => {
      try {
        if (deps.killProcessTree) deps.killProcessTree(child)
        else if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM")
        else child.kill?.("SIGTERM")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          deps.onLine?.(error instanceof Error ? error.message : String(error))
        }
      }
    }
    if (deps.signal?.aborted) terminate()
    else deps.signal?.addEventListener("abort", terminate, { once: true })
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue
      readline.createInterface({ input: stream }).on("line", (line) => deps.onLine?.(line))
    }
    child.once("error", (error) => {
      deps.signal?.removeEventListener("abort", terminate)
      deps.onLine?.(error instanceof Error ? error.message : String(error))
      done({ ok: false, exitCode: null, signal: null })
    })
    child.once("exit", (code, signal) => {
      deps.signal?.removeEventListener("abort", terminate)
      done({ ok: code === 0, exitCode: code, signal })
    })
  })
}
