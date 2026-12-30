// Pack a built layout into the archive a user downloads, and unpack one again.
// Shared by both CLI builders and the release smoke, which runs the unpacked
// copy: a layout that works on the build machine proves nothing about its archive.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { TarArchive, ZipArchive } from "archiver"

/**
 * Write `source` to `outFile`, nested under its own name. A `.zip` name makes a
 * zip, any other a gzipped tar. `executables` names the files that must unpack
 * with their executable bit: a Windows build host has none to record.
 *
 * Every warning fails the build, a vanished file included: archiver reports one
 * as a warning and leaves it out, and the archive would ship without it.
 */
export async function archiveLayout({ source, outFile, executables = [] }) {
  const zip = outFile.endsWith(".zip")
  const names = new Set(executables)
  fs.rmSync(outFile, { force: true })
  try {
    return await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(outFile)
      const archive = zip
        ? new ZipArchive({ zlib: { level: 9 } })
        : new TarArchive({ gzip: true, gzipOptions: { level: 9 } })
      output.on("close", () => resolve({ file: outFile, bytes: archive.pointer() }))
      output.on("error", reject)
      archive.on("warning", reject)
      archive.on("error", reject)
      archive.pipe(output)
      archive.directory(source, path.basename(source), (entry) => {
        if (!zip && names.has(path.basename(entry.name))) entry.mode = 0o755
        return entry
      })
      void archive.finalize()
    })
  } catch (error) {
    fs.rmSync(outFile, { force: true })
    throw error
  }
}

/** Unpack an archive into an existing directory. */
export function extractArchive(archiveFile, destination, { platform = process.platform, env = process.env } = {}) {
  // Windows ships bsdtar, which also reads zip. Name it: Git's GNU tar, which
  // does not, is often first on PATH.
  const tar =
    platform === "win32" ? path.join(env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar"
  const result = spawnSync(tar, ["-xf", archiveFile, "-C", destination], { encoding: "utf8" })
  if (result.status !== 0) {
    throw new Error(
      `could not unpack ${path.basename(archiveFile)}: ${result.error?.message ?? result.stderr}`
    )
  }
}
