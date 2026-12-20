/**
 * Discover skills from disk in the Claude-Code `SKILL.md` convention and import
 * them into the CLI-local Dexie so the standalone CLI gains the same skills
 * support the desktop has (where a Rust sync pipeline installs disk skills).
 *
 * Layout, mirroring `.claude/skills/`:
 *   - `<dir>/<name>/SKILL.md`  (folder skill — can bundle resources alongside)
 *   - `<dir>/<name>.md`        (flat skill)
 *
 * Beyond the CLI's own `.cognia/skills` dirs, discovery also reuses the skill
 * directories other agents write — Claude Code (`~/.claude/skills`, project
 * `<cwd>/.claude/skills`), Codex (`~/.agents/skills`), Cursor
 * (`~/.cursor/skills`, project `<cwd>/.cursor/skills`) and OpenCode — plus any
 * extra directories the user configures (`config.skillDirs`). This mirrors the
 * desktop's native sync, which already scans `~/.claude/skills` /
 * `~/.agents/skills` via Rust. The first directory wins on an id collision, so
 * a project skill overrides a global one and the CLI's own dirs win over the
 * reused external ones. Directories that resolve to the same real path (e.g.
 * `.claude/skills` symlinked to `.agents/skills`) are scanned once, under the
 * first alias in precedence order.
 *
 * Discovery is pure + fs-injected (tests pass an in-memory fs); the seeding step
 * reuses the desktop's `upsertSkillByCanonicalId`, keyed by a stable
 * `cli-disk:<source>:<id>` canonical id so re-running on every launch UPDATES
 * rather than duplicates, and an edited SKILL.md is picked up.
 */
import nodeFs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { parseSkillMarkdown, nameFromFilename } from "@/lib/skills/markdown-io"
import { inferResourceKind } from "@/lib/skills/bundle/classify"
import {
  MAX_RESOURCE_BYTES_DISK,
  MAX_RESOURCES_PER_SKILL,
  validateResourcePath,
} from "@/lib/skills/bundle/limits"
import type { SkillResourceDraft } from "@/lib/db/skill-resources"

/** The minimal fs surface discovery needs (matches `AgentFs`). */
export interface SkillFs {
  exists(path: string): Promise<boolean>
  readDir(path: string): Promise<string[]>
  readText(path: string): Promise<string>
  readBytes?(path: string): Promise<Uint8Array>
  isDirectory(path: string): Promise<boolean>
  realPath?(path: string): Promise<string>
}

const defaultFs: SkillFs = {
  realPath: (p) => nodeFs.realpath(p),
  async exists(p) {
    try {
      await nodeFs.access(p)
      return true
    } catch {
      return false
    }
  },
  async readDir(p) {
    try {
      return await nodeFs.readdir(p)
    } catch {
      return []
    }
  },
  readText: (p) => nodeFs.readFile(p, "utf8"),
  readBytes: async (p) => new Uint8Array(await nodeFs.readFile(p)),
  async isDirectory(p) {
    try {
      return (await nodeFs.stat(p)).isDirectory()
    } catch {
      return false
    }
  },
}

/**
 * Where a discovered skill came from. The CLI's own dirs (`project` / `global`,
 * under `.cognia/skills`) plus the reused external agent dirs:
 *   - `claude-project` — `<cwd>/.claude/skills`
 *   - `claude`         — `<osHome>/.claude/skills` (Claude Code global)
 *   - `codex`          — `<osHome>/.agents/skills` (Codex global)
 *   - `opencode`       — `<opencodeConfigDir>/skills` (`$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`, or `<osHome>/.config/opencode`)
 *   - `cursor-project` — `<cwd>/.cursor/skills`
 *   - `cursor`         — `<osHome>/.cursor/skills` (Cursor global)
 *   - `custom`         — a user-configured `config.skillDirs` entry
 */
export type SkillSourceKind =
  | "project"
  | "global"
  | "claude-project"
  | "claude"
  | "codex"
  | "opencode"
  | "cursor-project"
  | "cursor"
  | "custom"

/** One skill directory to scan, tagged with where it came from. */
export interface SkillScanDir {
  dir: string
  source: SkillSourceKind
}

export interface DiscoveredSkill {
  /** Stable canonical id for idempotent upsert (`cli-disk:<source>:<id>`). */
  canonicalId: string
  /** Bare id derived from the folder/file name (kebab). */
  id: string
  source: SkillSourceKind
  draft: ReturnType<typeof parseSkillMarkdown>["draft"]
  warnings: string[]
  /** Absolute path to the SKILL.md / flat `*.md` this skill was parsed from. */
  filePath: string
  /** Skill root directory for folder skills (holds bundled references/scripts);
   * `undefined` for flat `*.md` skills, which bundle nothing. */
  dir?: string
}

function idFromName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/\.(md|markdown)$/i, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "skill"
  )
}

/** Discovery, install locking and prior activation must agree on the same disk identity. */
export function diskSkillIdentity(source: SkillSourceKind, entry: string) {
  const id = idFromName(entry)
  return { id, canonicalId: `cli-disk:${source}:${id}` }
}

function looksBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

async function readBundledSkillResources(
  skillDir: string,
  fs: SkillFs,
  warnings: string[]
): Promise<Array<Omit<SkillResourceDraft, "skillId">>> {
  const bundled = await listSkillBundledFiles(skillDir, fs, 8)
  const resources: Array<Omit<SkillResourceDraft, "skillId">> = []
  for (const file of bundled) {
    if (file.relPath === "SKILL.md") continue
    if (resources.length >= MAX_RESOURCES_PER_SKILL) {
      warnings.push(
        `Skill bundle exceeded ${MAX_RESOURCES_PER_SKILL} resources; remaining files were skipped.`
      )
      break
    }
    const pathError = validateResourcePath(file.relPath)
    if (pathError) {
      warnings.push(`Skipped invalid resource path "${file.relPath}": ${pathError}`)
      continue
    }
    try {
      let content: string
      let encoding: "utf-8" | "base64" = "utf-8"
      let size: number
      if (fs.readBytes) {
        const bytes = await fs.readBytes(file.absPath)
        size = bytes.byteLength
        if (size > MAX_RESOURCE_BYTES_DISK) {
          warnings.push(`Skipped oversized resource "${file.relPath}" (${size} bytes).`)
          continue
        }
        if (looksBinary(bytes)) {
          encoding = "base64"
          content = Buffer.from(bytes).toString("base64")
        } else {
          content = new TextDecoder("utf-8").decode(bytes)
        }
      } else {
        content = await fs.readText(file.absPath)
        size = Buffer.byteLength(content, "utf8")
        if (size > MAX_RESOURCE_BYTES_DISK) {
          warnings.push(`Skipped oversized resource "${file.relPath}" (${size} bytes).`)
          continue
        }
      }
      resources.push({
        name: file.relPath.split("/").pop() ?? file.relPath,
        path: file.relPath,
        kind: inferResourceKind(file.relPath),
        content,
        encoding,
        size,
        inline: false,
      })
    } catch {
      warnings.push(`Could not read bundled resource "${file.relPath}".`)
    }
  }
  return resources
}

/**
 * Scan each directory for SKILL.md folders and flat `*.md` skills, parse them,
 * and return the discovered skills. Project dirs (passed first) win over global
 * ones on an id collision. Unreadable / unparseable files are skipped (their
 * id is still claimed so a broken project skill doesn't fall through to a global
 * one with the same id).
 */
export async function discoverDiskSkills(
  dirs: SkillScanDir[],
  fs: SkillFs = defaultFs,
  onlyName?: string
): Promise<DiscoveredSkill[]> {
  // An install refresh needs one candidate but must still obey scan precedence.
  const onlyId = onlyName === undefined ? undefined : idFromName(onlyName)
  const byId = new Map<string, DiscoveredSkill>()
  const claimed = new Set<string>()
  // A scan dir reachable under more than one alias (symlinked dirs, a custom
  // dir naming a built-in root) is scanned once — the first occurrence in
  // precedence order keeps the source attribution.
  const scannedDirs = new Set<string>()

  for (const { dir, source } of dirs) {
    if (!(await fs.exists(dir))) continue
    let realDir = dir
    try {
      realDir = fs.realPath ? await fs.realPath(dir) : path.resolve(dir)
    } catch {
      realDir = path.resolve(dir)
    }
    if (scannedDirs.has(realDir)) continue
    scannedDirs.add(realDir)
    for (const entry of await fs.readDir(dir)) {
      const { id, canonicalId } = diskSkillIdentity(source, entry)
      if (onlyId && id !== onlyId) continue
      const full = path.join(dir, entry)
      let filePath: string | null = null
      let skillDir: string | undefined
      let fallback = entry
      if (await fs.isDirectory(full)) {
        const skillMd = path.join(full, "SKILL.md")
        if (await fs.exists(skillMd)) {
          filePath = skillMd
          skillDir = full
          fallback = entry
        }
      } else if (/\.(md|markdown)$/i.test(entry)) {
        filePath = full
        fallback = nameFromFilename(entry)
      }
      if (!filePath) continue

      if (claimed.has(id)) continue
      claimed.add(id)

      try {
        const text = await fs.readText(filePath)
        const { draft, warnings } = parseSkillMarkdown(text, { fallbackName: fallback })
        const resources = skillDir ? await readBundledSkillResources(skillDir, fs, warnings) : []
        byId.set(id, {
          canonicalId,
          id,
          source,
          draft: {
            ...draft,
            source: "imported",
            ...(skillDir ? { nativeDirectory: skillDir } : {}),
            ...(resources.length > 0 ? { resources } : {}),
          },
          warnings,
          filePath,
          ...(skillDir ? { dir: skillDir } : {}),
        })
      } catch {
        // unreadable / no name / empty body — skip, but the id stays claimed.
      }
    }
  }
  return [...byId.values()]
}

/** Inputs to {@link skillScanDirs}. Beyond the CLI's own `.cognia` dirs, the
 * scan reuses other agents' skill directories (Claude Code / Codex) and any
 * user-configured extra dirs, unless `external` is `false`. */
export interface SkillScanOptions {
  /** Working directory — its `.cognia/skills` + `.claude/skills` are scanned. */
  cwd: string
  /** CLI home (`~/.cognia`) — its `skills/` is the global CLI skill dir. */
  home: string
  /** OS home (`~`). Claude Code / Codex dirs hang off this. Omit to skip them
   * (e.g. when the OS home can't be resolved). */
  osHome?: string
  /** Extra skill directories from `config.skillDirs`, scanned as `custom`. */
  customDirs?: string[]
  /** Reuse external agent dirs (Claude Code / Codex / OpenCode) + `customDirs`.
   * Defaults to `true`; pass `false` to scan only the CLI's own `.cognia` dirs. */
  external?: boolean
}

export interface SkillScanDeps {
  cwd?: string
  home: string
  osHome?: string
  externalSkills?: boolean
  skillDirs?: string[]
}

/** Build the disk-scan options from deps — shared by mention providers and `/skill`. */
export function skillScanOptionsOf(deps: SkillScanDeps): SkillScanOptions {
  return {
    cwd: deps.cwd ?? ".",
    home: deps.home,
    osHome: deps.osHome ?? os.homedir(),
    customDirs: deps.skillDirs,
    external: deps.externalSkills !== false,
  }
}

/**
 * Resolve the ordered list of skill directories to scan. Order = precedence
 * (first wins on an id collision):
 *   1. project `.cognia/skills`
 *   2. project `.claude/skills`
 *   3. project `.opencode/skills`
 *   4. project `.cursor/skills`
 *   5. global  `<home>/skills`
 *   6. `<osHome>/.claude/skills` (Claude Code)
 *   7. `<osHome>/.agents/skills` (Codex)
 *   8. `<opencodeConfigDir>/skills` (OpenCode: `$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode`, or `<osHome>/.config/opencode`)
 *   9. `<osHome>/.cursor/skills` (Cursor)
 *  10. each `customDirs` entry
 * Steps 2–4 + 6–10 are skipped when `external` is `false`; 6–9 are also skipped
 * when `osHome` is absent. Non-existent dirs are harmlessly no-ops downstream.
 */
export function skillScanDirs(opts: SkillScanOptions): SkillScanDir[] {
  const { cwd, home, osHome, customDirs, external = true } = opts
  const dirs: SkillScanDir[] = [{ dir: path.join(cwd, ".cognia", "skills"), source: "project" }]
  if (external) {
    dirs.push({ dir: path.join(cwd, ".claude", "skills"), source: "claude-project" })
    dirs.push({ dir: path.join(cwd, ".agents", "skills"), source: "codex" })
    dirs.push({ dir: path.join(cwd, ".codex", "skills"), source: "codex" })
    dirs.push({ dir: path.join(cwd, ".opencode", "skills"), source: "opencode" })
    dirs.push({ dir: path.join(cwd, ".cursor", "skills"), source: "cursor-project" })
  }
  dirs.push({ dir: path.join(home, "skills"), source: "global" })
  if (external) {
    if (osHome) {
      const codexHome = process.env.CODEX_HOME?.trim() || path.join(osHome, ".codex")
      const opencodeConfigDir =
        process.env.OPENCODE_CONFIG_DIR?.trim() ||
        (process.env.XDG_CONFIG_HOME?.trim()
          ? path.join(process.env.XDG_CONFIG_HOME.trim(), "opencode")
          : path.join(osHome, ".config", "opencode"))
      dirs.push({ dir: path.join(osHome, ".claude", "skills"), source: "claude" })
      dirs.push({ dir: path.join(osHome, ".agents", "skills"), source: "codex" })
      dirs.push({ dir: path.join(codexHome, "skills"), source: "codex" })
      dirs.push({ dir: path.join(opencodeConfigDir, "skills"), source: "opencode" })
      dirs.push({ dir: path.join(opencodeConfigDir, "skill"), source: "opencode" })
      dirs.push({ dir: path.join(osHome, ".cursor", "skills"), source: "cursor" })
    }
    for (const dir of customDirs ?? []) {
      if (dir.trim()) dirs.push({ dir, source: "custom" })
    }
  }
  return dirs
}

/** Human-readable origin label for a disk skill's canonical id
 * (`cli-disk:<source>:<id>`), for the `/skill` list. Returns `undefined` for a
 * non-disk skill (e.g. a built-in seeded with a different canonical id). */
export function skillOriginLabel(canonicalId: string | undefined): string | undefined {
  if (!canonicalId?.startsWith("cli-disk:")) return undefined
  const source = canonicalId.slice("cli-disk:".length).split(":")[0]
  switch (source) {
    case "project":
      return "project"
    case "global":
      return "global"
    case "claude-project":
      return "claude·proj"
    case "claude":
      return "claude"
    case "codex":
      return "codex"
    case "opencode":
      return "opencode"
    case "cursor-project":
      return "cursor·proj"
    case "cursor":
      return "cursor"
    case "custom":
      return "custom"
    default:
      return source || undefined
  }
}

/**
 * Find a disk skill by its canonical id (`cli-disk:<source>:<id>`), re-running
 * discovery against the project + global skill dirs. Returns the discovered
 * record (with `dir` / `filePath`) or `undefined` when the id isn't an on-disk
 * skill (e.g. a built-in seeded into Dexie with a different canonical id).
 */
export async function findDiskSkillByCanonicalId(
  opts: SkillScanOptions,
  canonicalId: string,
  fs: SkillFs = defaultFs
): Promise<DiscoveredSkill | undefined> {
  // Canonical disk ids have the form `cli-disk:<source>:<id>`: narrow discovery
  // to that id so we avoid reading every skill's bundled files from disk.
  let onlyName: string | undefined
  if (canonicalId.startsWith("cli-disk:")) {
    const parts = canonicalId.split(":")
    if (parts.length >= 3 && parts[2]) onlyName = parts.slice(2).join(":")
  }
  const all = await discoverDiskSkills(skillScanDirs(opts), fs, onlyName)
  return all.find((s) => s.canonicalId === canonicalId)
}

/** One bundled file inside a skill directory. */
export interface SkillBundledFile {
  /** Path relative to the skill root (POSIX-style separators for display). */
  relPath: string
  /** Absolute path on disk (the `/view` target). */
  absPath: string
}

/**
 * List the files bundled inside a folder skill's directory (recursively, with
 * canonical-directory cycle detection), sorted with `SKILL.md` first. Used by `/skill files` so the user can
 * open a skill's references / scripts in the viewer.
 */
export async function listSkillBundledFiles(
  dir: string,
  fs: Pick<SkillFs, "readDir" | "realPath" | "isDirectory"> = defaultFs,
  maxDepth = Infinity
): Promise<SkillBundledFile[]> {
  const out: SkillBundledFile[] = []
  const realRoot = fs.realPath ? await fs.realPath(dir) : path.resolve(dir)
  const visited = new Set<string>()
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    const real = fs.realPath ? await fs.realPath(current) : path.resolve(current)
    const relative = path.relative(realRoot, real)
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      visited.has(real)
    )
      return
    visited.add(real)
    for (const entry of await fs.readDir(current)) {
      const abs = path.join(current, entry)
      if (await fs.isDirectory(abs)) {
        await walk(abs, depth + 1)
      } else {
        out.push({ relPath: path.relative(dir, abs).split(path.sep).join("/"), absPath: abs })
      }
    }
  }
  await walk(dir, 0)
  out.sort((a, b) => {
    if (a.relPath === "SKILL.md") return -1
    if (b.relPath === "SKILL.md") return 1
    return a.relPath.localeCompare(b.relPath)
  })
  return out
}

export interface SeedDiskSkillsResult {
  created: number
  updated: number
}

/**
 * Discover disk skills for the given roots and upsert them into Dexie. Idempotent
 * (canonical-id keyed); safe to call before every `/skill list`. The upsert fn is
 * injected so the discovery↔db wiring is unit-tested without a live Dexie.
 */
export async function seedDiskSkills(
  opts: SkillScanOptions,
  upsert: (input: {
    draft: DiscoveredSkill["draft"]
    canonicalId: string
  }) => Promise<{ created: boolean }>,
  fs: SkillFs = defaultFs
): Promise<SeedDiskSkillsResult> {
  const discovered = await discoverDiskSkills(skillScanDirs(opts), fs)
  let created = 0
  let updated = 0
  for (const s of discovered) {
    try {
      const { created: wasCreated } = await upsert({ draft: s.draft, canonicalId: s.canonicalId })
      if (wasCreated) created++
      else updated++
    } catch {
      // a single bad skill must not abort the rest
    }
  }
  return { created, updated }
}
