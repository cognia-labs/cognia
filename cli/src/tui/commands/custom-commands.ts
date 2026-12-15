/**
 * Discover user-authored custom slash commands from disk and make them the
 * active project's CLI commands. Replicates the Rust `slash_commands_scan` (`src-tauri/src/files.rs`)
 * for the standalone Node CLI (which can't call the Tauri command): scan the
 * `.claude/commands` and `.cognia/commands` dirs under the project and OS home,
 * parse YAML frontmatter, and treat the body as a prompt template.
 *
 * Each command's handler returns a `send` effect carrying the applied template
 * (`$ARGUMENTS` / `$1..$9` filled from what the user typed), reusing the shared
 * pure `applyTemplate`. Collisions with a built-in command are skipped (never
 * throw), so a custom `goal.md` can't crash the TUI. CLI is English-only.
 *
 * Each project has its own set: the active pane installs its project's
 * (`activateCustomCommands`), so `/review` expands the template of the project
 * on screen, never one an earlier pane loaded.
 */
import nodeFs from "node:fs/promises"
import path from "node:path"
import matter from "gray-matter"

import { applyTemplate } from "@/lib/slash-commands/apply-template"
import { setProjectCommands } from "./registry"
import type { CommandDescriptor } from "./types"

/** The minimal fs surface discovery needs — injectable for tests. */
export interface CommandFs {
  exists(p: string): Promise<boolean>
  readDir(p: string): Promise<string[]>
  readText(p: string): Promise<string>
  isDirectory(p: string): Promise<boolean>
}

const defaultFs: CommandFs = {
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
  async isDirectory(p) {
    try {
      return (await nodeFs.stat(p)).isDirectory()
    } catch {
      return false
    }
  },
}

/** Depth guard matching the Rust scanner (avoids runaway recursion). */
const MAX_DEPTH = 8

export interface LoadCustomCommandsOptions {
  cwd: string
  osHome: string
  fs?: CommandFs
}

/** Commands dirs with scope tags (`project` first so it wins name collisions, P43). */
function commandRoots(
  cwd: string,
  osHome: string
): Array<{ dir: string; scope: "project" | "user" }> {
  return [
    { dir: path.join(cwd, ".claude", "commands"), scope: "project" },
    { dir: path.join(cwd, ".cognia", "commands"), scope: "project" },
    { dir: path.join(osHome, ".claude", "commands"), scope: "user" },
    { dir: path.join(osHome, ".cognia", "commands"), scope: "user" },
  ]
}

/** Recursively collect `*.md` file paths under `dir`. */
async function walkMarkdown(fs: CommandFs, dir: string, depth: number): Promise<string[]> {
  if (depth > MAX_DEPTH) return []
  const names = await fs.readDir(dir)
  const files: string[] = []
  for (const name of names) {
    const full = path.join(dir, name)
    if (await fs.isDirectory(full)) {
      files.push(...(await walkMarkdown(fs, full, depth + 1)))
    } else if (name.toLowerCase().endsWith(".md")) {
      files.push(full)
    }
  }
  return files
}

/** Command name from a file path: relative to root, `.md` stripped, `/`-joined. */
function commandName(root: string, file: string): string {
  const rel = path.relative(root, file)
  return rel.replace(/\.md$/i, "").split(path.sep).join("/")
}

function firstString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

/** Parse one command file into a descriptor, or null when unparseable. */
function toDescriptor(
  name: string,
  raw: string,
  scope: "project" | "user" = "project"
): CommandDescriptor | null {
  let data: Record<string, unknown>
  let body: string
  try {
    const parsed = matter(raw)
    data = parsed.data as Record<string, unknown>
    body = parsed.content
  } catch {
    return null // malformed frontmatter — a broken file must not break the picker
  }
  const description = firstString(data.description) ?? "(custom command)"
  const argumentHint = firstString(data["argument-hint"])
  // Only `user-invocable: false` hides a command from the user; `disable-model-invocation: true`
  // restricts only the model's SlashCommand tool and must remain user-visible (P43).
  const hidden = data["user-invocable"] === false
  return {
    name,
    description,
    category: "custom",
    ...(argumentHint ? { argumentHint } : {}),
    ...(hidden ? { hidden: true } : {}),
    // Non-enumerable scope tag so `setProjectCommands` can namespace builtin
    // collisions as `project:<name>` / `user:<name>` without polluting descriptor shape.
    ...(scope ? ({ ["__scope" as string]: scope } as Record<string, unknown>) : {}),
    handler: (ctx) => ({ kind: "send", prompt: applyTemplate(body, ctx.args) }),
  }
}

/** Discover custom-command descriptors from disk (first-root-wins on name). */
export async function loadCustomCommandDescriptors(
  opts: LoadCustomCommandsOptions
): Promise<CommandDescriptor[]> {
  const fs = opts.fs ?? defaultFs
  const byName = new Map<string, CommandDescriptor>()
  for (const { dir: root, scope } of commandRoots(opts.cwd, opts.osHome)) {
    if (!(await fs.exists(root))) continue
    const files = await walkMarkdown(fs, root, 0)
    files.sort()
    for (const file of files) {
      const name = commandName(root, file)
      if (!name || byName.has(name)) continue
      let raw: string
      try {
        raw = await fs.readText(file)
      } catch {
        continue // unreadable — skip
      }
      const descriptor = toDescriptor(name, raw, scope)
      if (descriptor) byName.set(name, descriptor)
    }
  }
  return [...byName.values()]
}

/** Each project's commands, read once per process (by project and home). */
const ready = new Map<string, CommandDescriptor[]>()
const scanning = new Map<string, Promise<CommandDescriptor[]>>()
let wanted: string | undefined

/**
 * Make the commands of the project at `cwd` the ones slash commands resolve
 * to, replacing the previous project's at once (a project not read yet has
 * none until its scan lands). A scan that lands after another project was
 * activated is kept for later but not installed. Returns the commands that
 * took effect.
 */
export async function activateCustomCommands(
  opts: LoadCustomCommandsOptions
): Promise<CommandDescriptor[]> {
  const key = JSON.stringify([opts.cwd, opts.osHome])
  wanted = key
  const known = ready.get(key)
  if (known) return setProjectCommands(known)
  setProjectCommands([])
  let scan = scanning.get(key)
  if (!scan) {
    scan = loadCustomCommandDescriptors(opts).finally(() => scanning.delete(key))
    scanning.set(key, scan)
  }
  const descriptors = await scan
  ready.set(key, descriptors)
  if (wanted !== key) return []
  return setProjectCommands(descriptors)
}

/** Clear cached custom-command scans so `/reload` picks up edits from disk (P43/P45). */
export function invalidateCustomCommandsCache(): void {
  ready.clear()
  scanning.clear()
}

/** Test-only: forget every project's commands. */
export function __resetCustomCommandsForTesting(): void {
  invalidateCustomCommandsCache()
  wanted = undefined
  setProjectCommands([])
}
