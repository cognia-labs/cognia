/**
 * Live status of a plugin's declared external binaries
 * (`manifest.requires.binaries`), powering the degraded badge + install
 * hint in the Capabilities tab. Enable is NON-blocking on missing
 * binaries: the plugin still enables, the affected cliTools throw a
 * structured "binary missing" error at call time, and the UI surfaces the
 * documentation deep-link.
 */

import { detectCli, forgetDetectedCli, satisfiesMinVersion } from "@/lib/cli-bridge/detect-cli"
import { detectDesktopOsFamily } from "@/lib/platform/os"
import {
  PACKAGE_MANAGERS,
  programsFor,
  unmetPrograms,
} from "@cognia/plugin-contract/lib/plugin/core/program-requirements"
import type {
  PluginBinaryRequirement,
  PluginManifest,
  PluginPackageManager,
} from "@cognia/plugin-contract/types/plugin/index"

export interface PluginBinaryStatus {
  name: string
  available: boolean
  version: string | null
  path: string | null
  /** False when present but below the declared minVersion. */
  satisfiesMin: boolean
  minVersion?: string
  documentation?: string
}

/** Probe every declared binary (detect_binary is TTL-cached native-side). */
export async function getPluginBinaryStatuses(
  manifest: Pick<PluginManifest, "requires">
): Promise<PluginBinaryStatus[]> {
  const declared: PluginBinaryRequirement[] = Array.isArray(manifest.requires?.binaries)
    ? manifest.requires.binaries
    : []
  return Promise.all(
    declared.map(async (req) => {
      const probe = await detectCli(req.name)
      return {
        name: req.name,
        available: probe.available,
        version: probe.version,
        path: probe.path,
        satisfiesMin: probe.available && satisfiesMinVersion(probe.version, req.minVersion),
        minVersion: req.minVersion,
        documentation: req.documentation,
      }
    })
  )
}

/** A declared program that is not here, or older than the plugin needs. */
export type UnmetProgram = PluginBinaryRequirement & { detectedVersion?: string }

export interface ProgramGaps {
  /** The plugin does not work without these. */
  required: UnmetProgram[]
  /** Only the features that they name do not work without these. */
  features: UnmetProgram[]
}

/**
 * The programs in words: "docker or podman, ffmpeg". Of an `anyOf` group one
 * is enough, so it counts as a single need.
 */
export function describePrograms(
  programs: readonly Pick<PluginBinaryRequirement, "name" | "anyOf">[],
  locale: string
): string {
  const needs = new Map<string, string[]>()
  for (const { name, anyOf } of programs) {
    const need = anyOf ? `any:${anyOf}` : `one:${name}`
    needs.set(need, [...(needs.get(need) ?? []), name])
  }
  const either = new Intl.ListFormat(locale, { type: "disjunction" })
  return [...needs.values()].map((names) => either.format(names)).join(", ")
}

export type ProgramProbe = (name: string) => Promise<{ available: boolean; version: string | null }>

/** What the manifest needs on this system and `probe` does not find. */
export async function findProgramGaps(
  manifest: Pick<PluginManifest, "requires">,
  probe: ProgramProbe = detectCli,
  platform: string = detectDesktopOsFamily()
): Promise<ProgramGaps> {
  const programs = await Promise.all(
    programsFor(manifest, platform).map(async (program) => {
      const { available, version } = await probe(program.name)
      return {
        program,
        met: available && satisfiesMinVersion(version, program.minVersion),
        anyOf: program.anyOf,
        version,
      }
    })
  )
  const unmet = unmetPrograms(programs, ({ met }) => met).map(({ program, version }) => ({
    ...program,
    ...(version ? { detectedVersion: version } : {}),
  }))
  return {
    required: unmet.filter(({ features }) => !features?.length),
    features: unmet.filter(({ features }) => features?.length),
  }
}

/**
 * {@link findProgramGaps} that sees what was installed a moment ago, including a
 * package manager.
 */
export async function recheckProgramGaps(
  manifest: Pick<PluginManifest, "requires">,
  probe?: ProgramProbe,
  platform: string = detectDesktopOsFamily()
): Promise<ProgramGaps> {
  const names = programsFor(manifest, platform).flatMap(({ name, packages }) => [
    name,
    ...Object.keys(packages ?? {}).flatMap((manager) =>
      Object.hasOwn(PACKAGE_MANAGERS, manager)
        ? [PACKAGE_MANAGERS[manager as PluginPackageManager].program]
        : []
    ),
  ])
  await Promise.all([...new Set(names)].map(forgetDetectedCli))
  return findProgramGaps(manifest, probe, platform)
}

export interface ProgramInstall {
  manager: PluginPackageManager
  command: string
}

/**
 * The command that installs a program here: the first package manager that the
 * manifest names a package for, that exists on this system and that is present.
 * The name is checked again, because a manifest under review is not validated yet.
 */
export async function findProgramInstall(
  program: Pick<PluginBinaryRequirement, "packages">,
  probe: ProgramProbe = detectCli,
  platform: string = detectDesktopOsFamily()
): Promise<ProgramInstall | null> {
  const packages = program.packages ?? {}
  for (const [manager, info] of Object.entries(PACKAGE_MANAGERS) as Array<
    [PluginPackageManager, (typeof PACKAGE_MANAGERS)[PluginPackageManager]]
  >) {
    const name = Object.hasOwn(packages, manager) ? packages[manager] : undefined
    if (typeof name !== "string" || !info.packageName.test(name)) continue
    if (!(info.platforms as readonly string[]).includes(platform)) continue
    if ((await probe(info.program)).available) return { manager, command: info.command(name) }
  }
  return null
}
