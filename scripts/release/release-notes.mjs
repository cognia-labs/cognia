#!/usr/bin/env node
/**
 * Curated Release Notes & Changesets Governance Tooling (G01-G03, G05, G08, G10, A01).
 *
 * Single source of truth for reviewed, user-facing release notes under
 * `releases/notes/<version>.json`. From one validated JSON record, this module
 * deterministically produces:
 *   - GitHub Release Markdown body (`render-github`)
 *   - Tauri `latest.json.notes` & signed update catalog notes (`render-updater-notes`)
 *   - Localized App Store (<= 4000 chars) & Google Play (<= 500 chars) store notes (`render-store-notes`)
 *   - In-app offline release feed (`sync-app-notes`, checked by CI)
 *
 * Also validates `.changeset/*.md` files against the actual pnpm workspace so
 * unknown package names or malformed frontmatter fail fast in CI before release.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import writeFileAtomic from "write-file-atomic"
import { parse as parseYaml } from "yaml"
import { z } from "zod"

import { getAndroidVersion, isValidVersion } from "../sync/version-sync.mjs"

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
export const RELEASE_NOTES_DIR = "releases/notes"
export const APP_RELEASE_NOTES_GENERATED_PATH = "lib/constants/release-notes.generated.json"
export const REPO_URL = "https://github.com/cognia-labs/cognia"
export const WEBSITE_CHANGELOG_BASE_URL = "https://cognia.cn/changelog"

export const APP_STORE_MAX_CHARS = 4000
export const GOOGLE_PLAY_MAX_CHARS = 500

export const RELEASE_PLATFORMS = [
  "desktop",
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "web",
  "cli",
  "host",
]

export const RELEASE_CHANNELS = ["stable", "beta", "alpha", "rc", "canary"]
export const RELEASE_STATUSES = ["draft", "published", "retracted"]
export const HIGHLIGHT_CATEGORIES = [
  "breaking",
  "added",
  "changed",
  "fixed",
  "security",
  "deprecated",
  "removed",
]

const LocalizedTextSchema = z.object({
  en: z.string().trim().min(1, "English text is required"),
  zh: z.string().trim().min(1, "Chinese text is required"),
})

const LocalizedListSchema = z.object({
  en: z.array(z.string().trim().min(1)).default([]),
  zh: z.array(z.string().trim().min(1)).default([]),
})

const HighlightSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Highlight id must be alphanumeric/slug"),
  category: z.enum(HIGHLIGHT_CATEGORIES),
  audience: z.enum(["user", "developer", "operator"]).default("user"),
  platforms: z.array(z.enum(RELEASE_PLATFORMS)).optional(),
  title: LocalizedTextSchema,
  description: LocalizedTextSchema,
  changesetIds: z.array(z.string().trim().min(1)).optional(),
  prNumbers: z.array(z.number().int().positive()).optional(),
})

export const CuratedReleaseNoteSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z
      .string()
      .trim()
      .refine((v) => isValidVersion(v), "Invalid SemVer version")
      .refine((v) => {
        try {
          getAndroidVersion(v)
          return true
        } catch {
          return false
        }
      }, "Version must satisfy cross-platform mobile release ordering (MAJOR.MINOR.PATCH[-alpha|beta|rc.N])"),
    channel: z.enum(RELEASE_CHANNELS),
    releasedAt: z
      .string()
      .trim()
      .refine(
        (v) => /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(v),
        "releasedAt must be YYYY-MM-DD or RFC 3339 ISO timestamp"
      ),
    status: z.enum(RELEASE_STATUSES),
    retractionReason: z.string().trim().min(1).optional(),
    platforms: z.array(z.enum(RELEASE_PLATFORMS)).min(1),
    criticality: z.enum(["routine", "recommended", "critical"]).default("routine"),
    compatibility: z
      .object({
        breaking: z.boolean().optional(),
        minAppVersion: z.string().trim().min(1).optional(),
        migrationSteps: LocalizedListSchema.optional(),
        rollbackGuide: LocalizedTextSchema.optional(),
      })
      .optional(),
    title: LocalizedTextSchema,
    summary: LocalizedTextSchema,
    highlights: z.array(HighlightSchema).min(1),
    knownIssues: z.array(LocalizedTextSchema).default([]),
    storeOverrides: z
      .object({
        ios: LocalizedTextSchema.optional(),
        android: LocalizedTextSchema.optional(),
      })
      .optional(),
    provenance: z
      .object({
        commit: z.string().trim().min(7).optional(),
        tag: z.string().trim().min(1).optional(),
        previousTag: z.string().trim().min(1).optional(),
        changesetCount: z.number().int().nonnegative().optional(),
        changesetIds: z.array(z.string().trim().min(1)).optional(),
      })
      .optional(),
  })
  .superRefine((note, ctx) => {
    if (note.status === "retracted" && !note.retractionReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["retractionReason"],
        message: "Retracted release must include retractionReason",
      })
    }
    const prereleaseMatch = /-([a-z]+)\./.exec(note.version)
    if (prereleaseMatch) {
      if (note.channel === "stable") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["channel"],
          message: `Prerelease version ${note.version} cannot declare channel "stable"`,
        })
      }
    } else if (note.channel !== "stable") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["channel"],
        message: `Stable SemVer ${note.version} must declare channel "stable"`,
      })
    }
    const seenIds = new Set()
    for (const [index, item] of note.highlights.entries()) {
      if (seenIds.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["highlights", index, "id"],
          message: `Duplicate highlight id: ${item.id}`,
        })
      }
      seenIds.add(item.id)
    }
  })

/** SemVer 2.0.0 §11 precedence comparison. */
export function compareSemver(a, b) {
  const parse = (raw) => {
    const clean = String(raw).trim().replace(/^v/i, "").split("+", 1)[0]
    const dashIndex = clean.indexOf("-")
    const core = dashIndex === -1 ? clean : clean.slice(0, dashIndex)
    const pre = dashIndex === -1 ? "" : clean.slice(dashIndex + 1)
    const parts = core.split(".").map((n) => Number.parseInt(n, 10) || 0)
    while (parts.length < 3) parts.push(0)
    return { parts, pre: pre ? pre.split(".") : [] }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= left.pre.length) return -1
    if (i >= right.pre.length) return 1
    const l = left.pre[i]
    const r = right.pre[i]
    if (l === r) continue
    const lNum = /^\d+$/.test(l)
    const rNum = /^\d+$/.test(r)
    if (lNum && rNum) return Number(l) < Number(r) ? -1 : 1
    if (lNum) return -1
    if (rNum) return 1
    return l < r ? -1 : 1
  }
  return 0
}

/** Collect all valid pnpm workspace package names from `pnpm-workspace.yaml` + root `package.json`. */
export function collectWorkspacePackageNames(root = DEFAULT_ROOT) {
  const names = new Set()
  const readPkgName = (dir) => {
    const pkgPath = join(dir, "package.json")
    if (!existsSync(pkgPath)) return
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
      if (typeof pkg.name === "string" && pkg.name.trim()) names.add(pkg.name.trim())
    } catch {
      // Ignore unreadable package manifests.
    }
  }
  readPkgName(root)
  const workspaceFile = join(root, "pnpm-workspace.yaml")
  if (!existsSync(workspaceFile)) return names
  const parsed = parseYaml(readFileSync(workspaceFile, "utf8"))
  const patterns = Array.isArray(parsed?.packages) ? parsed.packages : []
  const excluded = new Set(
    patterns
      .filter((p) => typeof p === "string" && p.startsWith("!"))
      .map((p) => p.slice(1).replace(/\/+$/, ""))
  )
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.startsWith("!")) continue
    const clean = pattern.replace(/\/+$/, "")
    if (!clean.includes("*")) {
      if (!excluded.has(clean)) readPkgName(join(root, clean))
      continue
    }
    if (clean.endsWith("/*")) {
      const parent = clean.slice(0, -2)
      const parentDir = join(root, parent)
      if (!existsSync(parentDir)) continue
      for (const entry of readdirSync(parentDir)) {
        const rel = `${parent}/${entry}`
        if (excluded.has(rel)) continue
        const full = join(parentDir, entry)
        if (statSync(full).isDirectory()) readPkgName(full)
      }
    }
  }
  return names
}

/**
 * Validate every `.changeset/*.md` file against actual workspace packages and
 * frontmatter syntax. Fails loudly with file-level diagnostics.
 */
export function validateChangesets(root = DEFAULT_ROOT) {
  const dir = join(root, ".changeset")
  if (!existsSync(dir)) return { total: 0, errors: [] }
  const validPackages = collectWorkspacePackageNames(root)
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
    .sort()
  const errors = []
  for (const file of files) {
    const rel = `.changeset/${file}`
    const raw = readFileSync(join(dir, file), "utf8")
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw)
    if (!match) {
      errors.push(`${rel}: missing or unclosed YAML frontmatter`)
      continue
    }
    const lines = match[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      errors.push(`${rel}: frontmatter declares no package bumps`)
      continue
    }
    for (const line of lines) {
      const parsed = /^"?([^":]+)"?\s*:\s*(major|minor|patch)\s*$/.exec(line)
      if (!parsed) {
        errors.push(`${rel}: invalid frontmatter entry ${JSON.stringify(line)}`)
        continue
      }
      const [, pkgName] = parsed
      if (!validPackages.has(pkgName)) {
        errors.push(`${rel}: unknown workspace package ${JSON.stringify(pkgName)}`)
      }
    }
    if (!match[2].trim()) {
      errors.push(`${rel}: empty changeset body`)
    }
  }
  return { total: files.length, errors }
}

/** Read and validate all curated release notes under `releases/notes/*.json`. */
export function loadCuratedReleaseNotes(root = DEFAULT_ROOT) {
  const dir = join(root, RELEASE_NOTES_DIR)
  if (!existsSync(dir)) return { notes: [], errors: [`Missing ${RELEASE_NOTES_DIR} directory`] }
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
  const notes = []
  const errors = []
  const seenVersions = new Set()

  for (const file of files) {
    const rel = `${RELEASE_NOTES_DIR}/${file}`
    const expectedVersion = file.replace(/\.json$/, "")
    let parsedJson
    try {
      parsedJson = JSON.parse(readFileSync(join(dir, file), "utf8"))
    } catch (error) {
      errors.push(
        `${rel}: invalid JSON (${error instanceof Error ? error.message : String(error)})`
      )
      continue
    }
    const result = CuratedReleaseNoteSchema.safeParse(parsedJson)
    if (!result.success) {
      for (const issue of result.error.issues) {
        errors.push(`${rel}: ${issue.path.join(".") || "<root>"}: ${issue.message}`)
      }
      continue
    }
    const note = result.data
    if (note.version !== expectedVersion) {
      errors.push(
        `${rel}: filename version (${expectedVersion}) does not match note.version (${note.version})`
      )
      continue
    }
    if (seenVersions.has(note.version)) {
      errors.push(`${rel}: duplicate release version ${note.version}`)
      continue
    }
    seenVersions.add(note.version)

    // Verify store notes fit within App Store & Google Play hard character limits.
    const store = renderStoreNotes(note)
    for (const [label, text, limit] of [
      ["ios/en-US", store.ios.en, APP_STORE_MAX_CHARS],
      ["ios/zh-Hans", store.ios.zh, APP_STORE_MAX_CHARS],
      ["android/en-US", store.android.en, GOOGLE_PLAY_MAX_CHARS],
      ["android/zh-CN", store.android.zh, GOOGLE_PLAY_MAX_CHARS],
    ]) {
      if (text.length === 0) errors.push(`${rel}: generated ${label} store notes are empty`)
      if (text.length > limit) {
        errors.push(`${rel}: generated ${label} store notes exceed ${limit} chars (${text.length})`)
      }
    }
    notes.push(note)
  }

  notes.sort((a, b) => compareSemver(b.version, a.version))
  return { notes, errors }
}

/** Validate notes directory and optionally assert that a specific release tag has a publishable record. */
export function validateReleaseNotes(root = DEFAULT_ROOT, { requireTag } = {}) {
  const { notes, errors } = loadCuratedReleaseNotes(root)
  const allErrors = [...errors]

  if (requireTag) {
    const normalized = String(requireTag).trim().replace(/^v/, "")
    const rootPkgPath = join(root, "package.json")
    const rootVersion = existsSync(rootPkgPath)
      ? JSON.parse(readFileSync(rootPkgPath, "utf8")).version
      : null
    if (rootVersion && rootVersion !== normalized) {
      allErrors.push(
        `Release tag ${requireTag} (${normalized}) does not match root package.json version (${rootVersion})`
      )
    }
    const match = notes.find((note) => note.version === normalized)
    if (!match) {
      allErrors.push(
        `Missing curated release notes for tag ${requireTag}: expected ${RELEASE_NOTES_DIR}/${normalized}.json`
      )
    } else if (match.status === "retracted") {
      allErrors.push(`Release ${normalized} is marked retracted and cannot be published`)
    }
  }

  return { notes, errors: allErrors }
}

const CATEGORY_HEADINGS = {
  breaking: { en: "Breaking Changes", zh: "破坏性变更" },
  added: { en: "Added", zh: "新增" },
  changed: { en: "Changed", zh: "变更" },
  fixed: { en: "Fixed", zh: "修复" },
  security: { en: "Security", zh: "安全" },
  deprecated: { en: "Deprecated", zh: "弃用" },
  removed: { en: "Removed", zh: "移除" },
}

function renderLocaleMarkdownSection(note, locale) {
  const lines = []
  lines.push(note.summary[locale])
  lines.push("")

  const grouped = new Map()
  for (const item of note.highlights) {
    const list = grouped.get(item.category) ?? []
    list.push(item)
    grouped.set(item.category, list)
  }

  for (const category of HIGHLIGHT_CATEGORIES) {
    const items = grouped.get(category)
    if (!items || items.length === 0) continue
    lines.push(`### ${CATEGORY_HEADINGS[category][locale]}`)
    lines.push("")
    for (const item of items) {
      const platformSuffix =
        item.platforms && item.platforms.length > 0 ? ` _(${item.platforms.join(", ")})_` : ""
      lines.push(`- **${item.title[locale]}**${platformSuffix} — ${item.description[locale]}`)
    }
    lines.push("")
  }

  const migration = note.compatibility?.migrationSteps?.[locale] ?? []
  if (migration.length > 0) {
    lines.push(locale === "zh" ? "### 迁移步骤" : "### Migration")
    lines.push("")
    for (const step of migration) lines.push(`- ${step}`)
    lines.push("")
  }

  if (note.knownIssues.length > 0) {
    lines.push(locale === "zh" ? "### 已知问题" : "### Known Issues")
    lines.push("")
    for (const issue of note.knownIssues) lines.push(`- ${issue[locale]}`)
    lines.push("")
  }

  const rollback = note.compatibility?.rollbackGuide?.[locale]
  if (rollback) {
    lines.push(locale === "zh" ? "### 回退指引" : "### Rollback")
    lines.push("")
    lines.push(rollback)
    lines.push("")
  }

  return lines.join("\n").trim()
}

/**
 * Render canonical GitHub Release Markdown body.
 * Includes structured English release notes plus a collapsible Chinese section
 * so both GitHub and the website can consume localized content from one tag.
 */
export function renderGitHubReleaseBody(note) {
  const tag = note.provenance?.tag ?? `v${note.version}`
  const dateOnly = note.releasedAt.slice(0, 10)
  const lines = [
    `## ${note.title.en} (${dateOnly})`,
    "",
    renderLocaleMarkdownSection(note, "en"),
    "",
    "<details>",
    `<summary>中文更新说明 — ${note.title.zh}</summary>`,
    "",
    `<!-- cognia-notes:zh:start -->`,
    renderLocaleMarkdownSection(note, "zh"),
    `<!-- cognia-notes:zh:end -->`,
    "",
    "</details>",
    "",
    `Full changelog: ${WEBSITE_CHANGELOG_BASE_URL}/${encodeURIComponent(tag)}`,
  ]
  if (note.provenance?.previousTag) {
    lines.push(
      `Compare changes: ${REPO_URL}/compare/${encodeURIComponent(note.provenance.previousTag)}...${encodeURIComponent(tag)}`
    )
  }
  return `${lines.join("\n").trim()}\n`
}

/**
 * Render concise, plain-text release notes for Tauri `latest.json.notes` and
 * signed update catalog entries so every client sees identical reviewed notes.
 */
export function renderUpdaterNotes(note, locale = "en") {
  const lines = [note.summary[locale]]
  if (note.compatibility?.breaking) {
    lines.push(
      locale === "zh"
        ? "注意：此版本包含破坏性变更，升级前请查阅迁移说明。"
        : "Note: Includes breaking changes. Review migration steps before upgrading."
    )
  }
  for (const item of note.highlights) {
    lines.push(`- ${item.title[locale]}: ${item.description[locale]}`)
  }
  const migration = note.compatibility?.migrationSteps?.[locale] ?? []
  if (migration.length > 0) {
    lines.push(locale === "zh" ? "迁移步骤：" : "Migration:")
    for (const step of migration) lines.push(`- ${step}`)
  }
  return lines.join("\n").trim()
}

function fitWithinLimit(parts, maxChars) {
  const joined = parts.join("\n").trim()
  if (joined.length <= maxChars) return joined
  const kept = []
  for (const part of parts) {
    const candidate = [...kept, part].join("\n").trim()
    if (candidate.length <= maxChars) {
      kept.push(part)
    } else if (kept.length === 0) {
      return `${part.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
    } else {
      break
    }
  }
  return kept.join("\n").trim()
}

/**
 * Generate localized App Store (<= 4000 chars) and Google Play (<= 500 chars)
 * store release notes from one curated record.
 */
export function renderStoreNotes(note) {
  const buildFor = (locale, limit, override) => {
    if (override) return override.trim()
    const bullets = note.highlights.map((item) => `• ${item.title[locale]}`)
    const detailed = [
      note.summary[locale],
      "",
      ...note.highlights.map((item) => `• ${item.title[locale]} — ${item.description[locale]}`),
    ]
    if (detailed.join("\n").length <= limit) return detailed.join("\n").trim()
    return fitWithinLimit([note.summary[locale], ...bullets], limit)
  }

  return {
    ios: {
      en: buildFor("en", APP_STORE_MAX_CHARS, note.storeOverrides?.ios?.en),
      zh: buildFor("zh", APP_STORE_MAX_CHARS, note.storeOverrides?.ios?.zh),
    },
    android: {
      en: buildFor("en", GOOGLE_PLAY_MAX_CHARS, note.storeOverrides?.android?.en),
      zh: buildFor("zh", GOOGLE_PLAY_MAX_CHARS, note.storeOverrides?.android?.zh),
    },
  }
}

/**
 * Build the offline-capable JSON payload imported by `lib/constants/release-notes.ts`.
 * Excludes drafts (except if no published note exists) and retracted releases.
 */
export function buildAppReleaseNotes(notes) {
  const active = notes.filter((note) => note.status === "published")
  return active.map((note) => ({
    version: note.version,
    date: note.releasedAt.slice(0, 10),
    channel: note.channel,
    criticality: note.criticality,
    platforms: note.platforms,
    title: note.title,
    summary: note.summary,
    highlightKeys: note.highlights.map((item) => item.id),
    highlights: note.highlights.map((item) => ({
      id: item.id,
      category: item.category,
      title: item.title,
      description: item.description,
      ...(item.platforms ? { platforms: item.platforms } : {}),
    })),
    breaking: Boolean(note.compatibility?.breaking),
    ...(note.compatibility?.migrationSteps
      ? { migrationSteps: note.compatibility.migrationSteps }
      : {}),
    ...(note.compatibility?.rollbackGuide
      ? { rollbackGuide: note.compatibility.rollbackGuide }
      : {}),
    ...(note.knownIssues.length > 0 ? { knownIssues: note.knownIssues } : {}),
    changelogUrl: `${WEBSITE_CHANGELOG_BASE_URL}/${encodeURIComponent(note.provenance?.tag ?? `v${note.version}`)}`,
    releaseUrl: `${REPO_URL}/releases/tag/${encodeURIComponent(note.provenance?.tag ?? `v${note.version}`)}`,
  }))
}

/** Look up canonical updater notes for one version from `releases/notes/<version>.json`. */
export function loadUpdaterNotesForVersion(version, root = DEFAULT_ROOT, locale = "en") {
  const normalized = String(version).trim().replace(/^v/, "")
  const { notes, errors } = loadCuratedReleaseNotes(root)
  if (errors.length > 0) {
    throw new Error(`Invalid curated release notes:\n${errors.join("\n")}`)
  }
  const match = notes.find((note) => note.version === normalized)
  if (!match) {
    throw new Error(`No curated release notes found for version ${normalized}`)
  }
  if (match.status === "retracted") {
    throw new Error(`Version ${normalized} is retracted and cannot be published`)
  }
  return {
    note: match,
    updaterNotes: renderUpdaterNotes(match, locale),
    githubBody: renderGitHubReleaseBody(match),
  }
}

function parseFlagArgs(argv) {
  const command = argv[0]
  const options = {}
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith("--")) throw new Error(`Unexpected positional argument: ${token}`)
    const key = token.slice(2)
    const next = argv[i + 1]
    if (!next || next.startsWith("--")) {
      options[key] = true
    } else {
      options[key] = next
      i += 1
    }
  }
  return { command, options }
}

function requireOption(options, key) {
  const value = options[key]
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing required --${key}`)
  return value.trim()
}

export function main(argv = process.argv.slice(2)) {
  const { command, options } = parseFlagArgs(argv)
  const root = options.root ? resolve(String(options.root)) : DEFAULT_ROOT

  switch (command) {
    case "validate-changesets": {
      const result = validateChangesets(root)
      if (result.errors.length > 0) {
        console.error(
          `[release-notes] ${result.errors.length} changeset error(s):\n` +
            result.errors.map((e) => `  - ${e}`).join("\n")
        )
        process.exit(1)
      }
      console.log(`[release-notes] validated ${result.total} changeset file(s)`)
      return
    }

    case "validate": {
      const requireTag =
        typeof options["require-tag"] === "string" ? options["require-tag"] : undefined
      const result = validateReleaseNotes(root, { requireTag })
      if (result.errors.length > 0) {
        console.error(
          `[release-notes] ${result.errors.length} release-note error(s):\n` +
            result.errors.map((e) => `  - ${e}`).join("\n")
        )
        process.exit(1)
      }
      console.log(
        `[release-notes] validated ${result.notes.length} curated release record(s)` +
          (requireTag ? ` (verified tag ${requireTag})` : "")
      )
      return
    }

    case "render-github": {
      const version = requireOption(options, "version")
      const { githubBody } = loadUpdaterNotesForVersion(version, root)
      if (typeof options.out === "string") {
        mkdirSync(dirname(resolve(options.out)), { recursive: true })
        writeFileAtomic.sync(resolve(options.out), githubBody)
      } else {
        process.stdout.write(githubBody)
      }
      return
    }

    case "render-updater-notes": {
      const version = requireOption(options, "version")
      const locale = options.locale === "zh" ? "zh" : "en"
      const { updaterNotes } = loadUpdaterNotesForVersion(version, root, locale)
      if (typeof options.out === "string") {
        mkdirSync(dirname(resolve(options.out)), { recursive: true })
        writeFileAtomic.sync(resolve(options.out), `${updaterNotes}\n`)
      } else {
        process.stdout.write(`${updaterNotes}\n`)
      }
      return
    }

    case "render-store-notes": {
      const version = requireOption(options, "version")
      const outDir = resolve(requireOption(options, "out-dir"))
      const { note } = loadUpdaterNotesForVersion(version, root)
      const store = renderStoreNotes(note)
      for (const [relPath, text] of [
        ["ios/en-US.txt", store.ios.en],
        ["ios/zh-Hans.txt", store.ios.zh],
        ["android/en-US.txt", store.android.en],
        ["android/zh-CN.txt", store.android.zh],
      ]) {
        const dest = join(outDir, relPath)
        mkdirSync(dirname(dest), { recursive: true })
        writeFileAtomic.sync(dest, `${text}\n`)
      }
      console.log(`[release-notes] wrote localized App Store & Google Play notes to ${outDir}`)
      return
    }

    case "sync-app-notes": {
      const { notes, errors } = loadCuratedReleaseNotes(root)
      if (errors.length > 0) {
        console.error(
          `[release-notes] cannot sync app notes:\n` + errors.map((e) => `  - ${e}`).join("\n")
        )
        process.exit(1)
      }
      const expectedData = buildAppReleaseNotes(notes)
      const generated = `${JSON.stringify(expectedData, null, 2)}\n`
      const dest = join(root, APP_RELEASE_NOTES_GENERATED_PATH)
      if (options.check) {
        let matches = false
        if (existsSync(dest)) {
          try {
            const parsedCurrent = JSON.parse(readFileSync(dest, "utf8"))
            matches = JSON.stringify(parsedCurrent) === JSON.stringify(expectedData)
          } catch {
            matches = false
          }
        }
        if (!matches) {
          console.error(
            `[release-notes] ${APP_RELEASE_NOTES_GENERATED_PATH} is out of date. Run \`pnpm release:notes:sync\`.`
          )
          process.exit(1)
        }
        console.log(`[release-notes] ${APP_RELEASE_NOTES_GENERATED_PATH} matches curated notes`)
        return
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileAtomic.sync(dest, generated)
      console.log(
        `[release-notes] synced ${notes.length} release(s) to ${APP_RELEASE_NOTES_GENERATED_PATH}`
      )
      return
    }

    default:
      throw new Error(
        "Usage: node scripts/release/release-notes.mjs <validate-changesets|validate|render-github|render-updater-notes|render-store-notes|sync-app-notes> [options]"
      )
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`[release-notes] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
