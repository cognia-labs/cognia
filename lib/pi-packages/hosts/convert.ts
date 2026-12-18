/**
 * From a host package to the plugin-conversion flow (`lib/plugin/convert`).
 *
 * Every host id is also a `PLUGIN_ECOSYSTEMS` id, so a package's source
 * ecosystem is its host. The conversion service reads a source directory
 * relative to a root it is handed, which for an installed package is the
 * package's parent directory and its own directory name: `hostConversionSource`
 * computes that pair, which is what `PluginConversionDialog`'s inspection takes.
 *
 * `assessHostPackage` runs the same inspection the dialog runs — ecosystem
 * detection, the real conversion and `assessPluginDelivery` — so the fidelity
 * a row shows is the fidelity the dialog will show, never a guess from the
 * inventory's contribution names.
 */

import type {
  InspectPluginConversionResult,
  PluginConversionService,
} from "@/lib/plugin/convert/agent-service"
import {
  PLUGIN_ECOSYSTEMS,
  type PluginDeliveryAssessment,
  type PluginDeliverySurface,
  type PluginDeliveryTarget,
} from "@/lib/plugin/convert/delivery"
import type { PluginConversionFidelity } from "@/lib/plugin/convert/ecosystem"

import type { AgentHost, HostPackage } from "./types"

/** The conversion ecosystem a host's packages are written for. */
export function hostEcosystem(host: AgentHost): PluginDeliveryTarget {
  // Host ids are ecosystem ids by construction (AGENT_PACKAGE_HOSTS).
  return host
}

/** Conversion targets offered for a host's package: every other ecosystem, Cognia first. */
export function conversionTargetsFor(host: AgentHost): PluginDeliveryTarget[] {
  return PLUGIN_ECOSYSTEMS.filter((target) => target !== hostEcosystem(host))
}

/** The root + relative directory pair the conversion service reads. */
export interface HostConversionSource {
  workspaceRoot: string
  sourceDir: string
}

/**
 * Split a package's installed directory into the pair the conversion service
 * takes. Null when the package has no directory on disk (an npm spec only a
 * host can resolve, a Pi package Pi keeps in its own store) or is a single
 * file (an OpenCode plugin module), which is not a plugin bundle.
 */
export function hostConversionSource(
  pkg: Pick<HostPackage, "host" | "path">
): HostConversionSource | null {
  if (!pkg.path) return null
  if (pkg.host === "opencode" && /\.(?:[cm]?[jt]s)$/i.test(pkg.path)) return null
  const normalized = pkg.path.replace(/[\\/]+$/, "")
  const cut = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"))
  if (cut <= 0 || cut === normalized.length - 1) return null
  const workspaceRoot = normalized.slice(0, cut)
  const sourceDir = normalized.slice(cut + 1)
  if (!sourceDir || sourceDir === "." || sourceDir === "..") return null
  // A bare drive root (`C:`) needs its separator to stay a root.
  return {
    workspaceRoot: /^[A-Za-z]:$/.test(workspaceRoot) ? `${workspaceRoot}\\` : workspaceRoot,
    sourceDir,
  }
}

export type HostPackageAssessment =
  | {
      status: "assessed"
      /** The ecosystem the converter detected (normally the host's). */
      sourceFormat: PluginDeliveryTarget
      target: PluginDeliveryTarget
      fidelity: PluginConversionFidelity
      delivery: PluginDeliveryAssessment | undefined
      /** True when the dialog can write the conversion. */
      applicable: boolean
      conversionSource: HostConversionSource
      inspection: InspectPluginConversionResult
    }
  /** No bundle directory to convert. */
  | { status: "not-convertible" }
  /** The inspection itself failed (unreadable source, unsupported layout). */
  | { status: "failed"; error: string; conversionSource: HostConversionSource }

export interface AssessHostPackageOptions {
  surface?: PluginDeliverySurface
  service?: Pick<PluginConversionService, "inspect">
}

/**
 * Inspect converting `pkg` to `target` with the real converter. The plan id
 * the inspection returns is the dialog's to apply; this only reads.
 */
export async function assessHostPackage(
  pkg: Pick<HostPackage, "host" | "path">,
  target: PluginDeliveryTarget,
  options: AssessHostPackageOptions = {}
): Promise<HostPackageAssessment> {
  const conversionSource = hostConversionSource(pkg)
  if (!conversionSource) return { status: "not-convertible" }
  const service =
    options.service ??
    (await import("@/lib/plugin/convert/agent-service")).getPluginConversionService()
  try {
    const inspection = await service.inspect({
      ...conversionSource,
      target,
      ...(options.surface ? { surface: options.surface } : {}),
    })
    return {
      status: "assessed",
      sourceFormat: inspection.sourceFormat,
      target: inspection.target,
      fidelity: inspection.report.fidelity,
      delivery: inspection.report.delivery,
      applicable: inspection.applicable,
      conversionSource,
      inspection,
    }
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      conversionSource,
    }
  }
}
