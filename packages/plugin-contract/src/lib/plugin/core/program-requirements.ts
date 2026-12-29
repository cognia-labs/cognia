/**
 * `manifest.requires`: which package managers the Host can compose a command
 * for, and the checks that an author sees.
 *
 * A manifest names a package and never a command line, so a plugin cannot put
 * anything else in front of the user as an install step. The patterns admit no
 * character that a shell or the package manager reads as an option, a path, a
 * URL or a version.
 */

import type { PluginEndpointPlatform } from "../../../types/plugin/plugin-endpoint"
import type {
  PluginBinaryRequirement,
  PluginManifest,
  PluginPackageManager,
} from "../../../types/plugin/plugin"

type PushDiagnostic = (field: string, code: string, message: string, hint?: string) => void

export interface PackageManagerInfo {
  platforms: readonly PluginEndpointPlatform[]
  /** The program that has to be there for the command to work. */
  program: string
  command: (packageName: string) => string
  packageName: RegExp
}

/** In the order in which they are offered. */
export const PACKAGE_MANAGERS: Readonly<Record<PluginPackageManager, PackageManagerInfo>> =
  Object.freeze({
    homebrew: {
      platforms: ["macos", "linux"],
      program: "brew",
      command: (name: string) => `brew install ${name}`,
      packageName: /^[a-z0-9][a-z0-9+._@-]*$/,
    },
    homebrewCask: {
      platforms: ["macos"],
      program: "brew",
      command: (name: string) => `brew install --cask ${name}`,
      packageName: /^[a-z0-9][a-z0-9+._@-]*$/,
    },
    winget: {
      platforms: ["windows"],
      program: "winget",
      command: (name: string) => `winget install --exact --id ${name}`,
      packageName: /^[A-Za-z0-9][A-Za-z0-9+._-]*$/,
    },
    apt: {
      platforms: ["linux"],
      program: "apt-get",
      command: (name: string) => `sudo apt-get install ${name}`,
      packageName: /^[a-z0-9][a-z0-9+.-]*$/,
    },
    dnf: {
      platforms: ["linux"],
      program: "dnf",
      command: (name: string) => `sudo dnf install ${name}`,
      packageName: /^[A-Za-z0-9][A-Za-z0-9+._-]*$/,
    },
    npm: {
      platforms: ["macos", "linux", "windows"],
      program: "npm",
      command: (name: string) => `npm install --global ${name}`,
      packageName: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/,
    },
  })

/** Whether an entry of `requires.binaries` is about `platform` at all. */
export function isForPlatform(
  { platforms }: Pick<PluginBinaryRequirement, "platforms">,
  platform: string
): boolean {
  return !Array.isArray(platforms) || (platforms as readonly string[]).includes(platform)
}

/**
 * The programs that matter on `platform`: without those for other systems, and
 * without the ones the plugin does not need at all.
 */
export function programsFor(
  manifest: Pick<PluginManifest, "requires">,
  platform: string
): PluginBinaryRequirement[] {
  const declared = manifest.requires?.binaries
  if (!Array.isArray(declared)) return []
  return declared.filter((entry) => !entry.optional && isForPlatform(entry, platform))
}

/** What is still missing of `programs`. One program is enough for its `anyOf` group. */
export function unmetPrograms<T extends Pick<PluginBinaryRequirement, "anyOf">>(
  programs: readonly T[],
  isMet: (program: T) => boolean
): T[] {
  const covered = new Set(
    programs.filter((entry) => entry.anyOf && isMet(entry)).map((entry) => entry.anyOf)
  )
  return programs.filter((entry) => (entry.anyOf ? !covered.has(entry.anyOf) : !isMet(entry)))
}

const PLATFORMS: readonly string[] = ["macos", "linux", "windows"]
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

type Fields = Record<string, unknown>

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPackageManager(name: string): name is PluginPackageManager {
  return Object.hasOwn(PACKAGE_MANAGERS, name)
}

/**
 * Check `requires.features` and the conditions of every entry in
 * `requires.binaries`. The entry's own name and version are checked by the
 * manifest validator.
 */
export function validateProgramConditions(requires: Fields, push: PushDiagnostic): void {
  const features = new Set<string>()
  if (requires.features !== undefined) {
    if (!Array.isArray(requires.features)) {
      push(
        "requires.features",
        "manifest.requires.features.invalid",
        '"requires.features" must be an array'
      )
    } else {
      requires.features.forEach((entry: unknown, i) => {
        const field = `requires.features[${i}]`
        if (
          !isObject(entry) ||
          typeof entry.id !== "string" ||
          !ID.test(entry.id) ||
          typeof entry.label !== "string" ||
          !entry.label.trim() ||
          (entry.labelKey !== undefined && typeof entry.labelKey !== "string")
        ) {
          push(
            field,
            "manifest.requires.features.entry.invalid",
            `${field} needs an "id" of letters, digits, ".", "_" and "-", and a "label"`
          )
          return
        }
        if (features.has(entry.id)) {
          push(
            `${field}.id`,
            "manifest.requires.features.id.duplicate",
            `${field}.id "${entry.id}" is declared more than once`
          )
        }
        features.add(entry.id)
      })
    }
  }

  if (!Array.isArray(requires.binaries)) return
  const groups = new Map<string, string>()
  requires.binaries.forEach((entry: unknown, i) => {
    if (!isObject(entry)) return
    const field = `requires.binaries[${i}]`

    if (entry.platforms !== undefined) {
      const { platforms } = entry
      if (
        !Array.isArray(platforms) ||
        platforms.length === 0 ||
        !platforms.every((name) => PLATFORMS.includes(name as string))
      ) {
        push(
          `${field}.platforms`,
          "manifest.requires.binaries.platforms.invalid",
          `${field}.platforms must list macos, linux or windows`
        )
      }
    }

    if (entry.features !== undefined) {
      const ids = entry.features
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => features.has(id))) {
        push(
          `${field}.features`,
          "manifest.requires.binaries.features.invalid",
          `${field}.features must list ids that are declared in requires.features`
        )
      }
    }

    if (entry.anyOf !== undefined) {
      if (typeof entry.anyOf !== "string" || !ID.test(entry.anyOf)) {
        push(
          `${field}.anyOf`,
          "manifest.requires.binaries.anyOf.invalid",
          `${field}.anyOf must be a name of letters, digits, ".", "_" and "-"`
        )
      } else {
        // Alternatives that differ here would be needed and not needed at once.
        const conditions = JSON.stringify([
          entry.optional === true,
          Array.isArray(entry.features) ? [...entry.features].sort() : [],
        ])
        const first = groups.get(entry.anyOf)
        if (first === undefined) groups.set(entry.anyOf, conditions)
        else if (first !== conditions) {
          push(
            `${field}.anyOf`,
            "manifest.requires.binaries.anyOf.mixed",
            `${field}: all programs of the group "${entry.anyOf}" need the same "features" and "optional"`
          )
        }
      }
    }

    if (entry.packages !== undefined) {
      const { packages } = entry
      if (!isObject(packages) || Object.keys(packages).length === 0) {
        push(
          `${field}.packages`,
          "manifest.requires.binaries.packages.invalid",
          `${field}.packages must name a package for ${Object.keys(PACKAGE_MANAGERS).join(", ")}`
        )
      } else {
        for (const [manager, name] of Object.entries(packages)) {
          if (!isPackageManager(manager)) {
            push(
              `${field}.packages.${manager}`,
              "manifest.requires.binaries.packages.unknown",
              `${field}.packages.${manager} is no supported package manager (${Object.keys(PACKAGE_MANAGERS).join(", ")})`
            )
          } else if (
            typeof name !== "string" ||
            !PACKAGE_MANAGERS[manager].packageName.test(name)
          ) {
            push(
              `${field}.packages.${manager}`,
              "manifest.requires.binaries.packages.name.invalid",
              `${field}.packages.${manager} must be the plain name of a package, without a version, a URL or an option`
            )
          }
        }
      }
    }
  })
}
