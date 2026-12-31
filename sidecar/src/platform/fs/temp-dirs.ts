// Directories this process keeps in the system's temporary directory.
//
// Several processes share that place, and one that is killed leaves its
// directories behind. A name cannot say whether the owner still runs: process
// ids are reused, and a restarted container gives the same program the same id
// again. So an owner renews the modification time of its directories every
// hour, and a sweep deletes what nobody has renewed for a day.

import { realpathSync, rmSync } from "node:fs"
import { lstat, readdir, realpath, rm, utimes } from "node:fs/promises"
import { join } from "node:path"

export const RENEW_INTERVAL_MS = 60 * 60 * 1000
export const ABANDONED_AFTER_MS = 24 * RENEW_INTERVAL_MS

/** Where one kind of directory is, and how this program names it. */
export interface TempDirFamily {
  /** The configured temporary directory. It may be reached through a link. */
  tempDir: string
  /** A folder in it for this family alone. A link in its place is not followed. */
  folder?: string
  /** Matches the whole name, in exactly the form this program gives it. */
  name: RegExp
}

const families = new Map<string, TempDirFamily>()
const swept = new Set<string>()
/** Each held directory as its owner names it, and the same path without links. */
const held = new Map<string, string>()
let timer: ReturnType<typeof setInterval> | undefined
let renewedAt = 0
let removesOnExit = false

const placeOf = ({ tempDir, folder = "" }: TempDirFamily) => join(tempDir, folder)

/** Make a family known, so that the start of the process sweeps it. */
export function defineTempDirFamily(family: TempDirFamily): TempDirFamily {
  families.set(placeOf(family), family)
  return family
}

/**
 * Keep an existing directory from every sweep until {@link removeTempDir}, and
 * remove it at the latest when the process exits. Safe to call again, which an
 * owner does after it had to create a vanished directory anew.
 */
export function holdTempDir(dir: string, family: TempDirFamily): void {
  held.set(dir, realpathSync(dir))
  if (!timer) {
    renewedAt = Date.now()
    timer = setInterval(() => void renewAndSweep(), RENEW_INTERVAL_MS)
    timer.unref()
  }
  if (!removesOnExit) {
    removesOnExit = true
    process.once("exit", () => {
      for (const path of held.keys()) {
        try {
          rmSync(path, { recursive: true, force: true })
        } catch {
          // Best effort while the process is ending. A later sweep finds it.
        }
      }
    })
  }
  defineTempDirFamily(family)
  if (!swept.has(placeOf(family))) void sweepTempDirs(family)
}

/** Delete a held directory. When that fails it stays held, and the exit tries again. */
export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  held.delete(dir)
  if (held.size > 0) return
  clearInterval(timer)
  timer = undefined
}

async function renewAndSweep(): Promise<void> {
  const now = Date.now()
  // Far too late means that the machine slept or its clock was set forward.
  // Then the directories of the other processes look abandoned as well, and
  // those need until the next round to renew theirs.
  const late = now - renewedAt > 2 * RENEW_INTERVAL_MS
  renewedAt = now
  const time = new Date(now)
  await Promise.all([...held.keys()].map((dir) => utimes(dir, time, time).catch(() => {})))
  if (!late) await sweepAbandonedTempDirs()
}

/** Sweep every family known so far. */
export async function sweepAbandonedTempDirs(): Promise<void> {
  for (const family of families.values()) await sweepTempDirs(family)
}

/**
 * Delete the abandoned directories of one family and return how many there
 * were. Never throws: it runs beside a turn that has nothing to do with it.
 */
export async function sweepTempDirs(family: TempDirFamily, now = Date.now()): Promise<number> {
  swept.add(placeOf(family))
  let removed = 0
  try {
    let place = await realpath(family.tempDir)
    if (family.folder) {
      place = join(place, family.folder)
      if (!(await lstat(place)).isDirectory()) return 0
    }
    const own = new Set(held.values())
    for (const name of await readdir(place)) {
      const dir = join(place, name)
      if (!family.name.test(name) || own.has(dir)) continue
      try {
        const info = await lstat(dir)
        if (!info.isDirectory()) continue
        const age = now - info.mtimeMs
        if (age >= ABANDONED_AFTER_MS) {
          await rm(dir, { recursive: true, force: true })
          removed++
        } else if (age < -RENEW_INTERVAL_MS) {
          // Written while the clock was ahead. Counted from now on, or it
          // would stay until that date.
          await utimes(dir, new Date(now), new Date(now))
        }
      } catch {
        // Another process removed it first, or it belongs to another user.
      }
    }
  } catch {
    // Nothing was ever created there.
  }
  return removed
}
