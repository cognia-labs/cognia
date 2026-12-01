/**
 * Lazy, content-hashed read-only materializer for Skill bundled resources
 * (`scripts/`, `references/`, `assets/`).
 *
 * Lives in its own module so `lib/skills/runtime-loader.ts` stays free of
 * `node:fs` / `node:os` / `node:path` static imports in browser/static-export
 * bundles. Only invoked when the active session has real local host shell
 * access (desktop Tauri or standalone CLI) — never emits an unreachable host
 * `baseDir` into browser-only, scratch, or remote/container sessions.
 */
import type { Skill, SkillResource } from "@cognia/agent-config-types"
import { sha256Hex } from "@cognia/agent-contracts/session-operations"
import { validateResourcePath } from "@/lib/skills/bundle/limits"

export interface MaterializedSkillResult {
  /** Absolute host directory containing the skill's materialized resources. */
  baseDir: string
  /** True when an existing synced on-disk directory was reused without copying. */
  reusedNativeDirectory: boolean
  /** Relative POSIX paths materialized inside `baseDir`. */
  materializedPaths: string[]
}

/** Injectable filesystem seam so unit tests exercise materialization deterministically. */
export interface SkillMaterializeFs {
  exists(targetPath: string): Promise<boolean>
  mkdir(dirPath: string): Promise<void>
  writeFile(filePath: string, data: Uint8Array): Promise<void>
  chmod(filePath: string, mode: number): Promise<void>
}

export interface MaterializeSkillOptions {
  /** Override base directory for materialized bundles (defaults to `<tmp>/cognia-skill-runtime`). */
  runtimeRoot?: string
  /** Injectable filesystem for deterministic testing. */
  fs?: SkillMaterializeFs
}

function safeDirSegment(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  return slug || "skill"
}

function decodeResourceBytes(resource: SkillResource): Uint8Array {
  if ((resource.encoding ?? "utf-8") === "base64") {
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(resource.content, "base64"))
    }
    const bin = atob(resource.content)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  return new TextEncoder().encode(resource.content)
}

function computeResourcesDigest(skill: Skill, resources: readonly SkillResource[]): string {
  const canonical = [
    skill.id,
    skill.syncFingerprint ?? "",
    ...[...resources]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((r) => `${r.path}\0${r.kind}\0${r.encoding ?? "utf-8"}\0${r.content}`),
  ].join("\n---\n")
  return sha256Hex(canonical).slice(0, 12)
}

function joinPosix(base: string, rel: string): string {
  const trimmedBase = base.replace(/[\\/]+$/, "")
  const trimmedRel = rel.replace(/^[\\/]+/, "")
  return `${trimmedBase}/${trimmedRel}`
}

function dirnamePosix(filePath: string): string {
  const idx = filePath.lastIndexOf("/")
  return idx > 0 ? filePath.slice(0, idx) : "/"
}

async function resolveNodeMaterializeHost(runtimeRoot?: string): Promise<{
  root: string
  fs: SkillMaterializeFs
} | null> {
  if (typeof process === "undefined" || !process.versions?.node) {
    return null
  }
  try {
    // Dynamic string specifiers prevent Next.js static browser bundling from
    // trying to bundle Node built-ins while working cleanly under Node & Jest.
    const fsMod = (await import(
      /* webpackIgnore: true */ "node:fs/promises"
    )) as typeof import("node:fs/promises") // static-export-exempt: guarded by process.versions.node + webpackIgnore for Node/CLI runtime
    const osMod = (await import(/* webpackIgnore: true */ "node:os")) as typeof import("node:os") // static-export-exempt: guarded by process.versions.node + webpackIgnore for Node/CLI runtime
    const pathMod = (await import(
      /* webpackIgnore: true */ "node:path"
    )) as typeof import("node:path") // static-export-exempt: guarded by process.versions.node + webpackIgnore for Node/CLI runtime
    const root = runtimeRoot?.trim() || pathMod.join(osMod.tmpdir(), "cognia-skill-runtime")
    return {
      root,
      fs: {
        async exists(targetPath) {
          try {
            await fsMod.access(targetPath)
            return true
          } catch {
            return false
          }
        },
        async mkdir(dirPath) {
          await fsMod.mkdir(dirPath, { recursive: true })
        },
        async writeFile(filePath, data) {
          // If an earlier read-only copy exists at the same content-addressed
          // path, leave it untouched (content is identical by SHA-256).
          try {
            await fsMod.access(filePath)
            return
          } catch {
            await fsMod.writeFile(filePath, data)
          }
        },
        async chmod(filePath, mode) {
          await fsMod.chmod(filePath, mode).catch(() => undefined)
        },
      },
    }
  } catch {
    return null
  }
}

/**
 * Lazily materialize a skill's bundled resources onto the local host filesystem
 * so shell tools (`bash` / `python` / `node`) can execute `scripts/` by path.
 *
 * 1. If `skill.nativeDirectory` is already present on disk, reuses it directly
 *    without copying.
 * 2. Otherwise writes every valid resource into a content-hashed directory
 *    `<runtimeRoot>/<safeSlug>-<sha256_12>/`, marking `script` files `0o755`
 *    (executable, read-only for group/other) and non-script files `0o444`.
 * 3. Returns `undefined` when no local host filesystem is available (browser).
 */
export async function materializeSkillResources(
  skill: Skill,
  resources: readonly SkillResource[],
  options: MaterializeSkillOptions = {}
): Promise<MaterializedSkillResult | undefined> {
  const host = options.fs
    ? { root: options.runtimeRoot?.trim() || "/tmp/cognia-skill-runtime", fs: options.fs }
    : await resolveNodeMaterializeHost(options.runtimeRoot)
  if (!host) return undefined

  const nativeDir = skill.nativeDirectory?.trim()
  if (nativeDir && (await host.fs.exists(nativeDir))) {
    return {
      baseDir: nativeDir,
      reusedNativeDirectory: true,
      materializedPaths: resources.map((r) => r.path.replace(/\\/g, "/")),
    }
  }

  if (resources.length === 0) return undefined

  const digest = computeResourcesDigest(skill, resources)
  const dirName = `${safeDirSegment(skill.slug || skill.name || skill.id)}-${digest}`
  const baseDir = joinPosix(host.root, dirName)
  await host.fs.mkdir(baseDir)

  const materializedPaths: string[] = []
  for (const resource of resources) {
    const normalized = resource.path.replace(/\\/g, "/")
    if (validateResourcePath(normalized) !== null) continue
    const targetPath = joinPosix(baseDir, normalized)
    const parent = dirnamePosix(targetPath)
    if (parent !== baseDir) {
      await host.fs.mkdir(parent)
    }
    await host.fs.writeFile(targetPath, decodeResourceBytes(resource))
    await host.fs.chmod(targetPath, resource.kind === "script" ? 0o555 : 0o444)
    materializedPaths.push(normalized)
  }

  return {
    baseDir,
    reusedNativeDirectory: false,
    materializedPaths,
  }
}
