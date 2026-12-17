import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"

/** Inventory the working tree before staging a move. Git still lists removed
 * index entries, and may list multiple stages for an unresolved path. */
export function workingFiles(root, paths, env = process.env) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths],
    { cwd: root, env, encoding: "utf8", maxBuffer: 64e6 }
  )
  return [...new Set(files.split("\0"))]
    .filter((file) => file && existsSync(join(root, file)))
    .sort()
}
