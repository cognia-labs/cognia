/**
 * The filesystem a skill bundle is read through on this host: the Tauri file
 * plugin on the desktop, Node's own on a headless Host and in the CLI, `null`
 * where a plugin's directory is on another machine (a browser, a phone).
 *
 * The Node hosts say so with a marker (`lib/platform/detect.ts`). `process` is
 * not proof: a jsdom suite and a server render have one too.
 */
import { isCliHost, isHeadlessHost, isTauri } from "@/lib/platform/detect"
import type { BundleFs } from "./walk-folder"

/** Whether this host has a disk to read a skill bundle from. No I/O. */
export function canReadBundlesHere(): boolean {
  return isTauri() || isHeadlessHost() || isCliHost()
}

export async function hostBundleFs(): Promise<BundleFs | null> {
  if (isTauri()) return tauriBundleFs()
  if (isHeadlessHost() || isCliHost()) return nodeBundleFs()
  return null
}

async function tauriBundleFs(): Promise<BundleFs> {
  const fs = await import("@tauri-apps/plugin-fs")
  return {
    async readDir(path) {
      const entries = await fs.readDir(path)
      return entries.map((e) => ({ name: e.name ?? "", isDirectory: !!e.isDirectory }))
    },
    readTextFile: (path) => fs.readTextFile(path),
    readFile: (path) => fs.readFile(path),
    async exists(path) {
      try {
        return await fs.exists(path)
      } catch {
        return false
      }
    },
  }
}

async function nodeBundleFs(): Promise<BundleFs> {
  // static-export-exempt: reached only behind the Node host markers above, and webpack ignores the runtime import.
  const fs = await import(/* webpackIgnore: true */ "node:fs/promises")
  return {
    async readDir(path) {
      const entries = await fs.readdir(path, { withFileTypes: true })
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }))
    },
    readTextFile: (path) => fs.readFile(path, "utf8"),
    async readFile(path) {
      return new Uint8Array(await fs.readFile(path))
    },
    async exists(path) {
      try {
        await fs.access(path)
        return true
      } catch {
        return false
      }
    },
  }
}
