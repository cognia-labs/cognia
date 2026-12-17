/** Reconcile one newly installed skill through the same roots, priorities and
 * canonical rows as /skill and @skill. Inspection never opens or seeds a DB. */
import { realpath } from "node:fs/promises"
import path from "node:path"
import {
  discoverDiskSkills,
  skillScanDirs,
  skillScanOptionsOf,
  type SkillScanDeps,
} from "./discover-skills"
import { readEnabled, setEnabled } from "./skill-state"

type NotReady = {
  status: "externalDisabled" | "shadowed" | "missing" | "outsideRoots" | "invalid" | "disabled"
  dir?: string
}
export type InstalledSkill =
  NotReady | { status: "ready"; enabled: boolean; id: string; dir: string }
type Inspection = InstalledSkill | { status: "unimported"; dir: string }

async function candidate(opts: SkillScanDeps, slug: string, expectedDir: string) {
  const roots = skillScanDirs(skillScanOptionsOf(opts))
  const parent = path.resolve(expectedDir, "..")
  if (!roots.some((root) => path.resolve(root.dir) === parent)) {
    return {
      status: opts.externalSkills === false ? "externalDisabled" : "outsideRoots",
      dir: expectedDir,
    } as const
  }
  const expected = await realpath(expectedDir).catch(() => null)
  if (!expected) return { status: "missing" } as const
  const [found] = await discoverDiskSkills(roots, undefined, slug)
  if (!found) return { status: "invalid", dir: expectedDir } as const
  if (!found.dir || (await realpath(found.dir).catch(() => null)) !== expected) {
    return { status: "shadowed", dir: found.dir ?? found.filePath } as const
  }
  return { status: "matched", found, dir: found.dir } as const
}

async function reconcile(
  opts: SkillScanDeps,
  slug: string,
  expectedDir: string,
  mode: "inspect" | "import" | "enable",
  signal?: AbortSignal,
  approvedId?: string,
  provenance?: { marketplaceHash: string; marketplaceSkillId: string }
): Promise<Inspection> {
  signal?.throwIfAborted()
  const match = await candidate(opts, slug, expectedDir)
  if (match.status !== "matched") return match
  const {
    found: { canonicalId, draft },
    dir,
  } = match
  signal?.throwIfAborted()
  const { ensureCliDb, getOpenCliDbMode } = await import("../db/bootstrap")
  if (mode === "inspect" && !getOpenCliDbMode()) return { status: "unimported", dir }
  const { listSkills, upsertSkillByCanonicalId, listEnabledSkillsByIds } =
    await import("@/lib/db/skills")
  const { findWorkspaceIdForPath } = await import("@/lib/db/projects")
  const db = mode === "inspect" ? null : await ensureCliDb({ home: opts.home })
  if (db?.mode === "read-only") throw new Error("CLI skill store is read-only")
  signal?.throwIfAborted()
  const row =
    mode === "import"
      ? (
          await upsertSkillByCanonicalId({
            canonicalId,
            draft: { ...draft, ...provenance, resources: draft.resources ?? [] },
            signal,
            preserveExistingStatus: true,
          })
        ).skill
      : (await listSkills()).find((s) => s.canonicalId === canonicalId)
  if (mode === "import") await db?.flush()
  if (!row && mode === "inspect") return { status: "unimported", dir }
  if (
    !row ||
    row.nativeDirectory !== dir ||
    row.content !== draft.content ||
    (mode === "enable" && approvedId !== row.id)
  )
    return { status: "invalid", dir }
  const visible = await listEnabledSkillsByIds([row.id], {
    projectId: await findWorkspaceIdForPath(opts.cwd),
  })
  if (!visible.length) return { status: "disabled", dir }
  signal?.throwIfAborted()
  if (mode === "enable") setEnabled(opts.home, row.id, true)
  return { status: "ready", dir, id: row.id, enabled: readEnabled(opts.home).has(row.id) }
}

export function inspectInstalledSkill(
  opts: SkillScanDeps,
  slug: string,
  expectedDir: string
): Promise<Inspection> {
  return reconcile(opts, slug, expectedDir, "inspect")
}

export function importInstalledSkill(
  opts: SkillScanDeps,
  slug: string,
  expectedDir: string,
  signal?: AbortSignal,
  provenance?: { marketplaceHash: string; marketplaceSkillId: string }
) {
  return reconcile(opts, slug, expectedDir, "import", signal, undefined, provenance)
}

export function enableInstalledSkill(
  opts: SkillScanDeps,
  slug: string,
  expectedDir: string,
  approvedId: string,
  signal?: AbortSignal
) {
  return reconcile(opts, slug, expectedDir, "enable", signal, approvedId)
}
