/**
 * Persistent plan storage — captured plans are written as markdown under
 * `~/.cognia/plans/`, mirroring OpenCode's `.opencode/plans/*.md`. This lets a
 * plan outlive the turn (and the session): `/plan` re-shows the latest, `/plan
 * list` browses saved plans, `/plan show <id>` re-opens one.
 *
 * Pure core: every fs touch is injected so this unit-tests without disk. The
 * store is best-effort — a read-only home or a corrupt file degrades to an empty
 * result rather than breaking the session.
 */
import fs from "node:fs"
import path from "node:path"

import { isPathContainedIn, readTextFileOrNull, writeTextFile } from "../fs-helpers"
import { planIdFromFile, planTitle } from "./plan"

export interface PlanStoreDeps {
  readDir?: (dir: string) => string[]
  readFile?: (absPath: string) => string | null
  writeFile?: (absPath: string, data: string) => void
  mkdir?: (dir: string) => void
  /** Modification time (epoch ms) of a file, for newest-first ordering. */
  mtime?: (absPath: string) => number
  /** Remove a saved plan file; returns true when it was removed. */
  unlink?: (absPath: string) => boolean
  /** Resolve symlinks for containment checks (defaults to `fs.realpathSync`). */
  realpath?: (absPath: string) => string
}

const PLAN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/** Whether `id` is a safe single-segment plan identifier (no path traversal). */
export function isValidPlanId(id: string): boolean {
  return PLAN_ID_PATTERN.test(id) && !id.includes("..")
}

/**
 * Resolve `<home>/plans/<id>.md` after validating `id` and verifying both
 * lexical and (on real fs / injected `realpath`) symlink containment.
 */
export function resolvePlanPath(home: string, id: string, deps: PlanStoreDeps = {}): string | null {
  const key = id.trim()
  if (!isValidPlanId(key)) return null
  const dir = plansDir(home)
  const resolvedDir = path.resolve(dir)
  const abs = path.join(dir, `${key}.md`)
  const resolvedTarget = path.resolve(abs)
  if (!isPathContainedIn(resolvedDir, resolvedTarget, { directChildOnly: true })) return null

  const useRealFs = !deps.readFile && !deps.unlink && !deps.writeFile
  const realpath = deps.realpath ?? (useRealFs ? (p: string) => fs.realpathSync(p) : undefined)
  if (realpath) {
    let realDir: string
    try {
      realDir = realpath(dir)
    } catch {
      return abs
    }
    try {
      const realTarget = realpath(abs)
      if (!isPathContainedIn(realDir, realTarget)) return null
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Reject dangling symlinks inside plansDir rather than letting unlink/write touch them.
        if (useRealFs) {
          try {
            if (fs.lstatSync(abs).isSymbolicLink()) return null
          } catch {
            // Truly absent file — allowed (callers handle ENOENT / create new file).
          }
        }
        return abs
      }
      return null
    }
  }
  return abs
}

/** A saved plan's metadata, as listed by `/plan list`. */
export interface PlanSummary {
  /** File name without `.md` — the id `/plan show <id>` takes. */
  id: string
  title: string
  /** Modification time (epoch ms); 0 when unavailable. */
  savedAt: number
}

/** Absolute path to the plans directory for a given home dir. */
export function plansDir(home: string): string {
  return path.join(home, "plans")
}

const defaultReadDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

const defaultMkdir = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true })
}

const defaultMtime = (absPath: string): number => {
  try {
    return fs.statSync(absPath).mtimeMs
  } catch {
    return 0
  }
}

const defaultUnlink = (absPath: string): boolean => {
  try {
    fs.unlinkSync(absPath)
    return true
  } catch {
    return false
  }
}

/**
 * Write a plan markdown file. Returns the absolute path written, or `null` when
 * the write failed (a read-only home shouldn't break the turn).
 */
export function savePlan(
  home: string,
  fileName: string,
  raw: string,
  deps: PlanStoreDeps = {}
): string | null {
  if (!fileName.endsWith(".md")) return null
  const abs = resolvePlanPath(home, fileName.slice(0, -3), deps)
  if (abs === null) return null
  const dir = plansDir(home)
  try {
    ;(deps.mkdir ?? defaultMkdir)(dir)
    ;(deps.writeFile ?? writeTextFile)(abs, raw)
    return abs
  } catch {
    return null
  }
}

/** List saved plans, newest first. */
export function listPlans(home: string, deps: PlanStoreDeps = {}): PlanSummary[] {
  const dir = plansDir(home)
  const read = deps.readFile ?? readTextFileOrNull
  const mtime = deps.mtime ?? defaultMtime
  const files = (deps.readDir ?? defaultReadDir)(dir).filter((f) => f.endsWith(".md"))
  const summaries: PlanSummary[] = []
  for (const file of files) {
    const id = planIdFromFile(file)
    const abs = resolvePlanPath(home, id, deps)
    if (abs === null) continue
    summaries.push({
      id,
      title: planTitle(read(abs) ?? ""),
      savedAt: mtime(abs),
    })
  }
  // Newest first; ties (or missing mtimes) fall back to a stable reverse-name
  // sort so the most recently named plan still leads.
  return summaries.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1))
}

/** Load one saved plan's raw markdown, or `null` when absent/unreadable/invalid. */
export function loadPlan(home: string, id: string, deps: PlanStoreDeps = {}): string | null {
  const abs = resolvePlanPath(home, id, deps)
  if (abs === null) return null
  return (deps.readFile ?? readTextFileOrNull)(abs)
}

/** Delete one saved plan by id. Returns true when a file was removed (false when
 * it was absent, invalid, or the unlink failed) — best-effort, never throws. */
export function deletePlan(home: string, id: string, deps: PlanStoreDeps = {}): boolean {
  const abs = resolvePlanPath(home, id, deps)
  if (abs === null) return false
  return (deps.unlink ?? defaultUnlink)(abs)
}

/** The most recently saved plan (`{ id, raw }`), or `null` when none exist. */
export function latestPlan(
  home: string,
  deps: PlanStoreDeps = {}
): { id: string; raw: string } | null {
  const dir = plansDir(home)
  const mtime = deps.mtime ?? defaultMtime
  const files = (deps.readDir ?? defaultReadDir)(dir).filter((f) => f.endsWith(".md"))
  let best: { id: string; abs: string; savedAt: number } | null = null
  for (const file of files) {
    const id = planIdFromFile(file)
    const abs = resolvePlanPath(home, id, deps)
    if (abs === null) continue
    const savedAt = mtime(abs)
    if (!best || savedAt > best.savedAt || (savedAt === best.savedAt && id > best.id)) {
      best = { id, abs, savedAt }
    }
  }
  if (!best) return null
  const raw = (deps.readFile ?? readTextFileOrNull)(best.abs)
  if (raw == null) return null
  return { id: best.id, raw }
}
