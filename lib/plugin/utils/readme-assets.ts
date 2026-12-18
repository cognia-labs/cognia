/**
 * Relative targets in a plugin README.
 *
 * A README is written next to its own files: `![](./docs/flow.png)` and
 * `[guide](docs/guide.md)` mean "in this repository". Rendered inside the app
 * those resolved against the app origin and 404ed, and third-party Markdown
 * drops relative targets altogether.
 *
 * Images of an installed plugin stay relative: the overview reads them from the
 * install root through the media reader. Everything else (links, and images of
 * a marketplace entry that is not installed) resolves against the plugin's
 * GitHub repository when the manifest names one. Without a repository there is
 * no safe base, and the target is dropped rather than guessed.
 */

export interface ReadmeRepositoryBase {
  owner: string
  repo: string
  /** Folder of the plugin inside the repository, without slashes at the ends. */
  directory: string
  /** Branch, tag or commit. `HEAD` follows the default branch. */
  ref: string
}

const GITHUB_REPO =
  /^(?:git\+)?https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/

/** Where a GitHub-hosted plugin's files live, read from `repository`. */
export function readmeRepositoryBase(
  repository: string | { url?: string; directory?: string } | undefined,
  ref = "HEAD"
): ReadmeRepositoryBase | null {
  const url = typeof repository === "string" ? repository : repository?.url
  if (!url) return null
  const match = GITHUB_REPO.exec(url.trim())
  if (!match) return null
  const [, owner, repo, treeRef, treePath] = match
  const declaredDirectory = typeof repository === "object" ? repository?.directory : undefined
  const directory = trimSlashes(treePath ?? declaredDirectory ?? "")
  if (directory.split("/").some((segment) => segment === "..")) return null
  return { owner, repo, directory, ref: treeRef ?? ref }
}

/** True for a target with no scheme and no leading `/` or `#`. */
export function isRelativeReadmeTarget(url: string): boolean {
  if (url === "" || url.startsWith("#") || url.startsWith("/") || url.startsWith("//")) {
    return false
  }
  return !/^[a-z][a-z0-9+.-]*:/i.test(url)
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "")
}

/** Join a relative README target onto a folder, refusing to climb out of the repository. */
function joinInsideRepository(directory: string, relative: string): string | null {
  const segments = directory ? directory.split("/") : []
  const [pathPart] = relative.split(/[?#]/, 1)
  const suffix = relative.slice(pathPart.length)
  for (const segment of pathPart.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (segments.length === 0) return null
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  if (segments.length === 0) return null
  return segments.map(encodeURIComponent).join("/") + suffix
}

/** A relative README image as a raw file URL in the repository. */
export function resolveReadmeImage(src: string, base: ReadmeRepositoryBase | null): string | null {
  if (!isRelativeReadmeTarget(src)) return src
  if (!base) return null
  const path = joinInsideRepository(base.directory, src)
  if (!path) return null
  return `https://raw.githubusercontent.com/${base.owner}/${base.repo}/${encodeURIComponent(base.ref)}/${path}`
}

/** A relative README link as the file's page in the repository. */
export function resolveReadmeLink(href: string, base: ReadmeRepositoryBase | null): string | null {
  if (!isRelativeReadmeTarget(href)) return href
  if (!base) return null
  const path = joinInsideRepository(base.directory, href)
  if (!path) return null
  return `https://github.com/${base.owner}/${base.repo}/blob/${encodeURIComponent(base.ref)}/${path}`
}
