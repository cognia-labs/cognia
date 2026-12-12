import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { ParsedArgs } from "./args"
import {
  DshInstallError,
  defaultDataRoot,
  doctorInstalledDshRuntime,
  inspectDshRecovery,
  installDshRuntime,
  recoverDshRuntime,
  removeDshRuntime,
  runtimeHomeFor,
} from "../runtime/external/dsh-installer"
import type { DshProfileId } from "@cognia/agent-dsh/channel"
import { getPresetConfig } from "@/lib/ai/agent/external/config/presets"

/**
 * `cognia-agent backend <install|doctor|remove> <backend>` — manage runtimes
 * Cognia owns rather than discovers on PATH.
 *
 * Only `deepseek-harness` exists today. Every other external agent is an
 * existing CLI the user installs themselves; DeepSeek Harness publishes no
 * executable for the transports Cognia drives, so Cognia has to install and
 * certify a runtime home of its own.
 */

export interface BackendCommandContext {
  out: { write: (text: string) => void; error: (text: string) => void }
  /**
   * Overridable installer, so tests exercise this command surface without
   * spawning a real `npm install`.
   */
  install?: typeof installDshRuntime
  /** Overridable doctor verifier for tests. */
  doctor?: typeof doctorInstalledDshRuntime
}

const SUPPORTED_BACKENDS = new Set(["deepseek-harness"])

/**
 * Locate `packages/agent-dsh/runtime/` from a CLI module or built chunk.
 *
 * Source host modules and built entry points have different directory depths.
 * Walk their ancestors so each caller finds the same package-owned payload.
 */
export function resolveRuntimeSourceDir(moduleUrl: string): string {
  let here = path.dirname(fileURLToPath(moduleUrl))
  while (true) {
    const candidate = path.join(here, "packages", "agent-dsh", "runtime")
    if (existsSync(path.join(candidate, "package.json"))) return candidate
    const parent = path.dirname(here)
    if (parent === here)
      throw new DshInstallError("Managed DeepSeek Harness runtime source not found")
    here = parent
  }
}

function parseProfile(args: ParsedArgs): DshProfileId {
  const raw = typeof args.flags?.profile === "string" ? args.flags.profile : undefined
  if (raw === "workspace") return "cognia-sdk-workspace"
  // Read-only is the default because it is the only profile whose authority
  // cannot be escalated at runtime on this transport.
  return "cognia-sdk-readonly"
}

export async function backendCommand(
  args: ParsedArgs,
  ctx: BackendCommandContext
): Promise<number> {
  // `backend` is a grouped command, so the action lands in `subcommand`.
  const action = args.subcommand
  const backend = args.positionals[0]

  if (!action) {
    ctx.out.error(
      "usage: cognia-agent backend <install|doctor|remove|inspect|rollback|recover> <backend>"
    )
    return 1
  }
  if (!backend) {
    ctx.out.error(`usage: cognia-agent backend ${action} <backend>`)
    return 1
  }
  if (!SUPPORTED_BACKENDS.has(backend)) {
    // Naming a real external agent preset is not a typo: the user installs and
    // owns that executable, so there is no Cognia-managed runtime home to
    // install, doctor, or remove. Say so instead of reporting it as unknown.
    const preset = getPresetConfig(backend)
    if (preset) {
      const ownCli = preset.process?.command
      ctx.out.error(
        `"${backend}" is a user-installed external agent` +
          (ownCli ? ` (managed by its own CLI: \`${ownCli}\`)` : "") +
          `; \`backend\` only manages Cognia-installed runtimes ` +
          `(${[...SUPPORTED_BACKENDS].sort().join(", ")})`
      )
      return 1
    }
    ctx.out.error(
      `unknown backend ${backend}; supported: ${[...SUPPORTED_BACKENDS].sort().join(", ")}`
    )
    return 1
  }

  const dataRoot = defaultDataRoot()
  const profileId = parseProfile(args)

  try {
    switch (action) {
      case "install": {
        const channel = await (ctx.install ?? installDshRuntime)({
          dataRoot,
          sourceDir: resolveRuntimeSourceDir(import.meta.url),
          profileId,
          onProgress: (line) => ctx.out.write(`${line}\n`),
        })
        if (!ctx.install || ctx.doctor) {
          const report = (ctx.doctor ?? doctorInstalledDshRuntime)({ dataRoot, profileId })
          if (!report.healthy) {
            ctx.out.error(`${backend}: installed but failed verification (${profileId})`)
            for (const finding of report.findings) {
              ctx.out.error(`  [${finding.severity}] ${finding.code}: ${finding.detail}`)
            }
            return 1
          }
        }
        ctx.out.write(`Installed to ${runtimeHomeFor(dataRoot)}\n`)
        ctx.out.write(`Channel: ${channel.channelId} (upstream ${channel.upstreamVersion})\n`)
        // Upstream is a developer preview that promises breaking changes, so
        // this is not a footnote.
        ctx.out.write("This runtime is EXPERIMENTAL: upstream may break compatibility.\n")
        return 0
      }
      case "doctor": {
        const report = (ctx.doctor ?? doctorInstalledDshRuntime)({ dataRoot, profileId })
        const recovery = inspectDshRecovery(dataRoot)
        if (report.healthy) {
          ctx.out.write(`${backend}: healthy (${profileId})\n`)
          if (recovery.conflict) {
            ctx.out.write(
              "Recovery notice: both live runtime and an unmarked .previous backup exist. Run `cognia-agent backend inspect deepseek-harness`.\n"
            )
          } else if (recovery.canRollback) {
            ctx.out.write(
              `Rollback available: ${recovery.previous.channelId ?? "previous"} (run \`cognia-agent backend rollback deepseek-harness\`).\n`
            )
          }
          return 0
        }
        ctx.out.error(`${backend}: unhealthy (${profileId})`)
        for (const finding of report.findings) {
          ctx.out.error(`  [${finding.severity}] ${finding.code}: ${finding.detail}`)
        }
        if (recovery.canRollback) {
          ctx.out.error(
            `  [info] Verified previous runtime (${recovery.previous.channelId ?? "previous"}) is available; run \`cognia-agent backend rollback deepseek-harness\`.`
          )
        }
        return 1
      }
      case "remove": {
        const purgeData = args.flags?.["purge-data"] === true
        removeDshRuntime({ dataRoot, preserveData: !purgeData })
        ctx.out.write(`Removed ${runtimeHomeFor(dataRoot)}\n`)
        if (purgeData) {
          ctx.out.write("Purged local sessions and private runtime data (--purge-data).\n")
        } else {
          ctx.out.write(
            "Preserved local sessions and dsh-home data (pass --purge-data to delete all local state).\n"
          )
        }
        return 0
      }
      case "inspect": {
        const recovery = inspectDshRecovery(dataRoot)
        const describeSlot = (label: string, slot: typeof recovery.live) => {
          if (!slot.exists) return `${label}: absent`
          const id = slot.channelId ?? "unknown-channel"
          const ver = slot.upstreamVersion ?? "unknown-version"
          const health =
            slot.manifestValid && slot.dependenciesReady ? "verified" : "unverified/damaged"
          const data = slot.hasDurableData ? "has-data" : "no-data"
          return `${label}: ${id} (${ver}) [${health}, ${data}]`
        }
        ctx.out.write(`${describeSlot("live", recovery.live)}\n`)
        ctx.out.write(`${describeSlot("previous", recovery.previous)}\n`)
        if (recovery.conflict) {
          ctx.out.write(
            "State: recovery conflict (both live and unmarked .previous exist). Choose a verified copy with `cognia-agent backend recover deepseek-harness --use previous|live`.\n"
          )
        } else if (recovery.canRollback) {
          ctx.out.write("Rollback: available (`cognia-agent backend rollback deepseek-harness`).\n")
        } else {
          ctx.out.write("Rollback: unavailable.\n")
        }
        return 0
      }
      case "rollback": {
        recoverDshRuntime({ dataRoot, target: "previous" })
        const recovery = inspectDshRecovery(dataRoot)
        ctx.out.write(
          `Rolled back ${backend} to ${recovery.live.channelId ?? runtimeHomeFor(dataRoot)}\n`
        )
        return 0
      }
      case "recover": {
        const rawTarget = typeof args.flags?.use === "string" ? args.flags.use : args.positionals[1]
        if (rawTarget !== "previous" && rawTarget !== "live") {
          ctx.out.error(
            "usage: cognia-agent backend recover deepseek-harness --use <previous|live>"
          )
          return 1
        }
        recoverDshRuntime({ dataRoot, target: rawTarget })
        ctx.out.write(`Recovered ${backend} using verified ${rawTarget} runtime.\n`)
        return 0
      }
      default:
        ctx.out.error(
          `unknown action ${action}; expected install, doctor, remove, inspect, rollback, or recover`
        )
        return 1
    }
  } catch (error) {
    if (error instanceof DshInstallError) {
      ctx.out.error(error.message)
      return 1
    }
    throw error
  }
}
