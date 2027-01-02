// A small repository on disk, for the tests of what reads one.

import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export type Files = Readonly<Record<string, string>>

/** A directory with `files` in it, by its real path; removed when the test ends. */
export async function tmpRepo(
  t: { after(fn: () => unknown): void },
  files: Files
): Promise<string> {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), "code-graph-")))
  // An index that is closing may still be letting go of its file.
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  for (const [rel, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fsp.writeFile(path.join(root, rel), text)
  }
  return root
}
