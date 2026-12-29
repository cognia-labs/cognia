// What can be told from a module specifier and a path without looking at files.

export type ModuleTarget =
  /** A file below the root, relative to it. The index may still leave it out. */
  | { state: "file"; path: string }
  /** Meant to be in the repository, but nothing is there. */
  | { state: "missing" }
  /** A package, a built-in module, or a file that is not code. */
  | { state: "outside" }

/** Files that decide how specifiers resolve; a change to one may move every import. */
export function isResolutionConfig(rel: string): boolean {
  return /(^|\/)(package\.json|[tj]sconfig(\.[\w-]+)*\.json|pnpm-workspace\.yaml)$/.test(rel)
}

/**
 * The last name in a specifier, without its extension: the name a file must have
 * for the specifier to mean it, or "" when only an index file can be meant.
 */
export function specifierTail(specifier: string): string {
  const last =
    specifier
      .replace(/[?#].*$/, "")
      .split(/\/|::/)
      .pop() ?? ""
  if (/^\.*$/.test(last)) return ""
  // `a.b.c` is a path in Python and `name.test` a file name in JavaScript:
  // for either, the file's first name part is among the parts.
  return last.replace(/^\.+/, "").replace(/\.(d\.)?[cm]?[jt]sx?$/, "")
}

/** The tails an import of the file at `rel` can have. */
export function fileTails(rel: string): { nearest: string[]; farther: string[] } {
  const parts = rel.split("/")
  const file = parts.pop()!
  const stem = file.replace(/(\.d)?\.[^.]+$/, "")
  const isIndex = /^(index|mod|lib|main|__init__)$/.test(stem)
  const nearest = [stem, file]
  if (isIndex) nearest.push("", parts[parts.length - 1] ?? "")
  return {
    nearest: [...new Set(nearest)],
    // A package is imported by its own name, wherever its entry file is.
    farther: [...new Set(isIndex ? parts.slice(0, -1) : parts)].filter((p) => !nearest.includes(p)),
  }
}
