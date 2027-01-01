/** How a repository is named where its whole path has no room. */

import { basenameOf } from "@/lib/files/file-type-icon"

export function repoFolderName(rootDir: string): string {
  return basenameOf(rootDir) || rootDir
}

export function repoLabel(rootDir: string, branch: string | null): string {
  const name = repoFolderName(rootDir)
  return branch ? `${name} (${branch})` : name
}
