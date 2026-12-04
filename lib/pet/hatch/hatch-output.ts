// The files a `$hatch-pet` agent reports (ADR-0058 D21). The hatch task asks
// the agent to keep `pet.json` and `spritesheet.webp` and report their
// absolute paths (`lib/pet/hatch-prompt.ts`); this finds the pair in its
// reply. A pair counts only when both files sit in one directory, and the
// last pair named wins, since an agent's final report comes after any
// intermediate output it mentioned.

/** Where a hatched pet's files are: a directory and the two file names in it. */
export interface HatchOutput {
  /** Absolute directory, as the agent wrote it. */
  dir: string
  manifestName: string
  atlasName: string
}

const MANIFEST_NAME = /^pet\.json$/i
const ATLAS_NAME = /^spritesheet\.(?:webp|png)$/i
const MAX_PATH_LENGTH = 4096
/** Code spans, then bare absolute paths (POSIX, a Windows drive, or a file URL). */
const CODE_SPAN = /`([^`\n]+)`/g
// A bare path starts a token: at the start, or after a space or an opening
// bracket or quote, so `out/pet.json` never yields `/pet.json` and a URL's
// `//host/pet.json` is no path. The boundary is captured rather than looked
// behind, which older WebKit cannot parse.
const BARE_PATH = /(^|[\s([<"'=])((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^\s`'"<>|*?]+)/g

function clean(candidate: string): string | null {
  let path = candidate
    .trim()
    .replace(/^["'(<[]+/, "")
    .replace(/[)"'>\].,;:!]+$/, "")
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(path.slice("file://".length))
    } catch {
      return null
    }
    // `file:///C:/x` names a Windows drive path.
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
  }
  if (!path || path.length > MAX_PATH_LENGTH || path.includes("\0")) return null
  const absolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)
  return absolute ? path : null
}

function split(path: string): { dir: string; name: string } | null {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  if (cut < 0) return null
  const name = path.slice(cut + 1)
  // The root itself (`/` or `C:\`) stays a directory.
  const dir =
    cut === 0
      ? path.slice(0, 1)
      : /^[A-Za-z]:$/.test(path.slice(0, cut))
        ? path.slice(0, cut + 1)
        : path.slice(0, cut)
  return name ? { dir, name } : null
}

function candidates(text: string): Array<{ index: number; path: string }> {
  const found: Array<{ index: number; path: string }> = []
  for (const match of text.matchAll(CODE_SPAN)) {
    const path = clean(match[1] ?? "")
    if (path) found.push({ index: match.index ?? 0, path })
  }
  for (const match of text.matchAll(BARE_PATH)) {
    const path = clean(match[2] ?? "")
    if (path) found.push({ index: (match.index ?? 0) + (match[1]?.length ?? 0), path })
  }
  return found.sort((a, b) => a.index - b.index)
}

/** The last directory the text names both a `pet.json` and a sprite sheet in, or null. */
export function findHatchOutput(text: string): HatchOutput | null {
  if (!text) return null
  const byDir = new Map<string, { manifestName?: string; atlasName?: string; last: number }>()
  for (const { index, path } of candidates(text)) {
    const parts = split(path)
    if (!parts) continue
    const kind = MANIFEST_NAME.test(parts.name)
      ? "manifestName"
      : ATLAS_NAME.test(parts.name)
        ? "atlasName"
        : null
    if (!kind) continue
    const entry = byDir.get(parts.dir) ?? { last: index }
    entry[kind] = parts.name
    entry.last = Math.max(entry.last, index)
    byDir.set(parts.dir, entry)
  }
  let best: HatchOutput | null = null
  let bestAt = -1
  for (const [dir, entry] of byDir) {
    if (!entry.manifestName || !entry.atlasName || entry.last < bestAt) continue
    best = { dir, manifestName: entry.manifestName, atlasName: entry.atlasName }
    bestAt = entry.last
  }
  return best
}
