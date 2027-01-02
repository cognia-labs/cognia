/**
 * Putting a staged plugin tree in place of the installed one, and finishing
 * that after a process that died half-way.
 *
 * The swap is two renames: the installed tree moves beside the staging
 * directory as `<staging>.previous`, then the staged tree takes its place. The
 * `.previous` directory is the only copy of the old version between the two,
 * so it is never removed until a tree is live again, and
 * {@link recoverInterruptedInstalls} puts it back on the next start.
 */
import nodeFs from "node:fs/promises"
import path from "node:path"

import { isValidPluginId } from "@/lib/plugin/core/basic-validation"
import { PluginPackageUnsettledError } from "@/lib/plugin/lifecycle/replace-package"

const PREVIOUS_SUFFIX = ".previous"

export interface SwapFs {
  rename: (from: string, to: string) => Promise<void>
  rm: (p: string, opts: { recursive: boolean; force: boolean }) => Promise<void>
  exists: (p: string) => Promise<boolean>
}

export function pluginsRoot(home: string): string {
  return path.join(home, ".cognia", "plugins")
}

/** Staging lives beside, not inside, the plugins root: discovery never sees it. */
export function stagingRoot(home: string): string {
  return path.join(home, ".cognia", "plugin-staging")
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await nodeFs.lstat(p)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Replace `live` with the tree at `staging`. On failure the old tree is back
 * in place; when even that fails, the plugin has no installed package and the
 * error says so ({@link PluginPackageUnsettledError}), which keeps its old
 * runtime from being started again.
 */
export async function swapInstalledTree(
  fs: SwapFs,
  input: { pluginId: string; staging: string; live: string; signal?: AbortSignal }
): Promise<void> {
  const { pluginId, staging, live, signal } = input
  const previous = `${staging}${PREVIOUS_SUFFIX}`
  const hadPrevious = await fs.exists(live)
  // Last cancellable point, after host quiescence and asynchronous filesystem checks.
  signal?.throwIfAborted()
  if (hadPrevious) await fs.rename(live, previous)
  try {
    await fs.rename(staging, live)
  } catch (error) {
    try {
      // A process starting meanwhile may already have put it back.
      if (hadPrevious && !(await fs.exists(live))) await fs.rename(previous, live)
    } catch (restoreError) {
      throw new PluginPackageUnsettledError(
        pluginId,
        `${pluginId}: the new version could not be put in place: ${messageOf(error)}; ` +
          `putting the installed one back also failed: ${messageOf(restoreError)}. ` +
          `The installed version is in ${previous}; the next start puts it back`,
        { cause: new AggregateError([error, restoreError]) }
      )
    }
    throw error
  }
  // The new tree is live; a leftover copy of the old one is only garbage.
  if (hadPrevious) await fs.rm(previous, { recursive: true, force: true }).catch(() => {})
}

/**
 * Put back every installed tree an interrupted swap left aside under `home`.
 * One whose plugin has a live tree again is only garbage and is removed.
 * Nothing here stops a start: what could not be settled is reported.
 */
export async function recoverInterruptedInstalls(
  home: string,
  notify: (message: string) => void = () => {}
): Promise<void> {
  const root = stagingRoot(home)
  let names: string[]
  try {
    names = await nodeFs.readdir(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      notify(`Could not read ${root}: ${messageOf(error)}`)
    return
  }
  for (const name of names) {
    if (!name.endsWith(PREVIOUS_SUFFIX)) continue
    const previous = path.join(root, name)
    try {
      const manifest = JSON.parse(
        await nodeFs.readFile(path.join(previous, "plugin.json"), "utf8")
      ) as { id?: unknown }
      if (typeof manifest.id !== "string" || !isValidPluginId(manifest.id))
        throw new Error("its plugin.json names no plugin")
      const live = path.join(pluginsRoot(home), manifest.id)
      if (await pathExists(live)) {
        await nodeFs.rm(previous, { recursive: true, force: true })
        continue
      }
      await nodeFs.mkdir(pluginsRoot(home), { recursive: true })
      await nodeFs.rename(previous, live)
      notify(`Put back ${manifest.id}, whose last update was interrupted`)
    } catch (error) {
      notify(`Could not put back the plugin in ${previous}: ${messageOf(error)}`)
    }
  }
}
