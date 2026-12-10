// Convert a skills.sh snapshot (`files: [{path, contents}]`) into the same
// draft + resources shape the bundle importer produces, so the Dexie
// persistence layer (`upsertSkillByCanonicalId` → `replaceResourcesForSkill`)
// treats a marketplace install exactly like a bundle import.
//
// Reuses the bundle machinery instead of reinventing it:
//   - `parseBundleManifest` parses SKILL.md (frontmatter + fatal validation)
//   - `inferResourceKind` classifies every other file (script/reference/asset)

import { sha256Hex } from "@/lib/data/crypto"
import type { SkillResourceKind, SkillValidationError } from "@cognia/agent-config-types"
import type { SkillDraft } from "@/lib/db/skills"
import { parseBundleManifest } from "./bundle/parse"
import { inferResourceKind } from "./bundle/classify"
import type { SkillsShFile } from "./marketplace-skillssh"

export interface SkillsShFileTreeNode {
  path: string
  /** `"skill"` for the SKILL.md manifest itself; resource kind otherwise. */
  kind: SkillResourceKind | "skill"
  size: number
}

function isSkillMd(path: string): boolean {
  const norm = path.replace(/\\/g, "/").toLowerCase()
  return norm === "skill.md" || norm.endsWith("/skill.md")
}

function baseName(path: string): string {
  const norm = path.replace(/\\/g, "/")
  const idx = norm.lastIndexOf("/")
  return idx === -1 ? norm : norm.slice(idx + 1)
}

/** Read-only tree for the marketplace detail file preview. */
export function buildSkillsShFileTree(files: SkillsShFile[]): SkillsShFileTreeNode[] {
  return files
    .map((f) => ({
      path: f.path,
      kind: isSkillMd(f.path) ? ("skill" as const) : inferResourceKind(f.path),
      size: f.contents.length,
    }))
    .sort((a, b) => {
      // SKILL.md first, then alphabetical.
      if (a.kind === "skill" && b.kind !== "skill") return -1
      if (b.kind === "skill" && a.kind !== "skill") return 1
      return a.path.localeCompare(b.path)
    })
}

export interface SkillsShBundleResult {
  draft: SkillDraft
  nonFatalValidationErrors: SkillValidationError[]
  warnings: string[]
}

/**
 * Build a `SkillDraft` (with resources) from a snapshot file set. Throws on
 * a missing SKILL.md or fatal validation issues (via `parseBundleManifest`).
 * The snapshot wire format is JSON, so every file arrives as text — contents
 * are stored utf-8 verbatim.
 */
export function filesToBundleResult(
  files: SkillsShFile[],
  fallbackName: string
): SkillsShBundleResult {
  const skillMd = files.find((f) => isSkillMd(f.path))
  if (!skillMd) {
    throw new Error(`skills.sh snapshot for "${fallbackName}" has no SKILL.md`)
  }
  const openaiYaml = files.find((file) =>
    /(^|\/)agents\/openai\.ya?ml$/i.test(file.path.replace(/\\/g, "/"))
  )
  const parsed = parseBundleManifest({
    skillMd: skillMd.contents,
    openaiYaml: openaiYaml?.contents,
    fallbackName,
  })
  const resources = files
    .filter((f) => f !== skillMd && f !== openaiYaml)
    .map((f) => ({
      kind: inferResourceKind(f.path),
      name: baseName(f.path),
      path: f.path,
      content: f.contents,
      encoding: "utf-8" as const,
      size: f.contents.length,
    }))
  return {
    draft: {
      ...parsed.draft,
      // Keep an explicit empty array so updating to a resource-free snapshot removes old files (HU-11).
      resources,
    },
    nonFatalValidationErrors: parsed.nonFatalValidationErrors,
    warnings: parsed.warnings,
  }
}

/**
 * Deterministic content hash over a snapshot file set, used for update
 * detection when no server-side hash is available (anonymous download).
 * Prefixed `sha256:` so the comparator can tell client-computed hashes
 * apart from `/api/v1` server hashes and never compares across provenance.
 */
export async function computeSkillsShFilesHash(files: SkillsShFile[]): Promise<string> {
  const canonical = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.path}\u0000${f.contents}`)
    .join("\u0001")
  return `sha256:${await sha256Hex(canonical)}`
}
