/**
 * Installing a missing external-agent CLI from the failure page.
 *
 * When {@link connectBackend} fails at the `command` stage — the agent's binary
 * isn't installed — the failure page offers to install it instead of only
 * telling the user to. The commands come from the runtime catalog, the same
 * ones the desktop offers; {@link runInstall} runs the chosen one as a normal
 * (unsandboxed) child — it is the user's own approved install command, not the
 * untrusted agent — and streams its output, with the same enriched PATH the
 * resolver uses so `npm` / `brew` / `curl` are found even from a minimal
 * environment.
 */
import {
  EXTERNAL_AGENT_RUNTIMES,
  findRuntimeByPresetId,
  installMethodsFor,
} from "@/lib/ai/agent/external/config/install-catalog"

import {
  runToolInstall,
  type InstallMethod,
  type InstallPlan,
  type RunInstallResult,
  type ToolInstallDeps,
} from "./tool-install"

export type { InstallMethod, InstallPlan, RunInstallResult } from "./tool-install"

/** The installer Cognia brings for DeepSeek Harness: its own root, checked and removable. */
const MANAGED_METHODS: Readonly<Record<string, InstallMethod>> = {
  "deepseek-harness": {
    kind: "managed",
    label: "Cognia managed runtime",
    display: "cognia-agent backend install deepseek-harness",
    command: "cognia-agent",
    args: ["backend", "install", "deepseek-harness"],
    requires: ["node", "npm"],
  },
}

/**
 * A missing `npx` means Node itself is absent. Installing Node is out of scope
 * for an in-TUI installer, so there is only the link.
 */
const NODE: InstallPlan = {
  command: "npx",
  name: "Node.js (provides npx)",
  methods: [],
  docsUrl: "https://nodejs.org/en/download",
}

/**
 * How to install what a preset needs, or `undefined` when nothing is known.
 *
 * The preset decides, not the program: OpenCode 1 and 2 are both `opencode`,
 * and a preset for one cannot run on the other. A preset the catalog does not
 * know (a plugin's) is matched by its program, when only one runtime has it.
 */
export function resolveInstallPlan({
  presetId,
  command,
}: {
  presetId?: string
  command?: string
}): InstallPlan | undefined {
  const program = command?.trim()
  if (program === NODE.command) return NODE
  const runtime = (presetId ? findRuntimeByPresetId(presetId) : undefined) ?? onlyRuntimeOf(program)
  if (!runtime) return undefined
  const managed = MANAGED_METHODS[runtime.runtimeId]
  return {
    command: runtime.systemCommand ?? runtime.runtimeId,
    runtimeId: runtime.runtimeId,
    name: runtime.displayName,
    methods: managed ? [managed] : installMethodsFor(runtime.runtimeId),
    docsUrl: runtime.docsUrl,
  }
}

function onlyRuntimeOf(command: string | undefined) {
  const matches = EXTERNAL_AGENT_RUNTIMES.filter(
    ({ systemCommand }) => systemCommand && systemCommand === command
  )
  return matches.length === 1 ? matches[0] : undefined
}

export interface RunInstallDeps extends ToolInstallDeps {
  /** Injectable seam for Cognia-managed runtime installs. */
  installManagedRuntime?: (
    runtimeId: string,
    opts: { onLine?: (line: string) => void; signal?: AbortSignal }
  ) => Promise<RunInstallResult>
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
  return runToolInstall(deps)
}
