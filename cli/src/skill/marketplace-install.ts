/** Commit the reviewed bytes on the CLI home filesystem, outside all scanned
 * roots until the final swap. A failed database import can be retried in place. */
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  MAX_RESOURCE_BYTES_DISK,
  MAX_RESOURCE_BYTES_WEB,
  MAX_RESOURCES_PER_SKILL,
  validateDirName,
} from "@/lib/skills/bundle/limits"
import { computeSkillsShFilesHash } from "@/lib/skills/skillssh-install"
import { createCliFileLock } from "../plugin/file-lock"
import { diskSkillIdentity, listSkillBundledFiles } from "./discover-skills"
import { readEnabled, setManyEnabled } from "./skill-state"
import { SkillMarketError, validateSkillSnapshot, type SkillReview } from "./marketplace"

async function folder(dir: string) {
  const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!stat) return false
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SkillMarketError("unsafe")
  return true
}

function locations(home: string, slug: string) {
  if (validateDirName(slug)) throw new SkillMarketError("invalid")
  const root = path.join(home, "skills")
  const work = path.join(home, ".skill-installs")
  const transaction = path.join(work, slug)
  return {
    root,
    work,
    transaction,
    live: path.join(root, slug),
    staged: path.join(transaction, "new"),
    previous: path.join(transaction, "previous"),
  }
}

export interface ExistingSkill {
  dir: string
  hash: string
}

/** A discovery scan tolerates missing or unreadable resources. For replacement
 * the full target must be reviewable, including files added after installation. */
export async function existingSkill(home: string, slug: string): Promise<ExistingSkill | null> {
  const { root, live, work, transaction, previous } = locations(home, slug)
  let current = live
  if (!(await folder(root)) || !(await folder(live))) {
    // A crash after parking the old tree must never appear as a fresh install.
    if (!(await folder(work)) || !(await folder(transaction)) || !(await folder(previous)))
      return null
    current = previous
  }
  let bytes = 0
  let count = 0
  const entries = await listSkillBundledFiles(current, {
    realPath: realpath,
    readDir: async (dir) => {
      if (path.relative(current, dir).split(path.sep).length > 8)
        throw new SkillMarketError("unsafe")
      return readdir(dir)
    },
    isDirectory: async (file) => {
      const stat = await lstat(file)
      if (stat.isDirectory()) return true
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > MAX_RESOURCE_BYTES_DISK ||
        ++count > MAX_RESOURCES_PER_SKILL + 1 ||
        (bytes += stat.size) > MAX_RESOURCE_BYTES_WEB
      )
        throw new SkillMarketError("unsafe")
      return false
    },
  })
  if (!entries.some((f) => f.relPath === "SKILL.md")) throw new SkillMarketError("unsafe")
  const files = await Promise.all(
    entries.map(async (f) => ({
      path: f.relPath,
      contents: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await readFile(f.absPath)
      ),
    }))
  )
  return { dir: live, hash: await computeSkillsShFilesHash(files) }
}

/** A previous opt-in applies to the old bytes. Clear it before publishing new
 * bytes and restore it only if the original installation remains intact. */
async function activeSkillIds(home: string, canonicalId: string, live: string) {
  const enabled = readEnabled(home)
  if (!enabled.size) return []
  const { ensureCliDb } = await import("../db/bootstrap")
  const { listSkillsByIds } = await import("@/lib/db/skills")
  const db = await ensureCliDb({ home })
  if (db.mode === "read-only") throw new SkillMarketError("write")
  const target = await realpath(live).catch(() => null)
  const ids: string[] = []
  for (const row of await listSkillsByIds([...enabled])) {
    // Project or shared agent roots can also point to the global installation.
    if (
      row.canonicalId === canonicalId ||
      (target &&
        row.nativeDirectory &&
        (await realpath(row.nativeDirectory).catch(() => null)) === target)
    )
      ids.push(row.id)
  }
  return ids
}

export async function installReviewedSkill(
  home: string,
  review: SkillReview,
  expected: ExistingSkill | null,
  signal?: AbortSignal,
  move = rename
) {
  signal?.throwIfAborted()
  const { slug } = review
  const { id, canonicalId } = diskSkillIdentity("global", slug)
  const { files } = validateSkillSnapshot(review.files, review.item.name)
  if ((await computeSkillsShFilesHash(files)) !== review.hash) throw new SkillMarketError("changed")
  const { root, work, transaction, live, staged, previous } = locations(home, slug)
  for (const dir of [work, root]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await folder(dir)
  }
  return createCliFileLock(work)(
    id,
    async (assertHeld) => {
      signal?.throwIfAborted()
      await mkdir(transaction, { recursive: true, mode: 0o700 })
      await folder(transaction)
      if (await folder(previous)) {
        if (await folder(live)) await rm(previous, { recursive: true })
        else await move(previous, live)
      }
      if (await folder(staged)) await rm(staged, { recursive: true })
      await mkdir(staged, { mode: 0o700 })
      try {
        for (const file of files) {
          signal?.throwIfAborted()
          const dest = path.join(staged, file.path)
          await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
          await writeFile(dest, file.contents, { flag: "wx", mode: 0o600, signal })
        }
        const active = await activeSkillIds(home, canonicalId, live)
        const existing = await existingSkill(home, slug)
        if (existing?.hash !== expected?.hash || existing?.dir !== expected?.dir)
          throw new SkillMarketError("changed")
        signal?.throwIfAborted()
        assertHeld()
        if (active.length) setManyEnabled(home, active, false)
        let parked = false
        try {
          if (existing) {
            await move(live, previous)
            parked = true
          }
          await move(staged, live)
        } catch (error) {
          if (parked) await move(previous, live)
          if (active.length) setManyEnabled(home, active, true)
          throw error
        }
        if (parked) await rm(previous, { recursive: true }).catch(() => {})
        return live
      } finally {
        await rm(staged, { recursive: true, force: true }).catch(() => {})
      }
    },
    "skill-install"
  )
}
