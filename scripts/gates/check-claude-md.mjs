#!/usr/bin/env node
/**
 * Gate: agent instruction freshness — deterministic drift checks between the
 * agent instruction files and the code they describe. Catches the "agents
 * coding against fiction" failure mode (a subsystem map lagging the ADR
 * directory, renamed paths, Claude and Codex instructions drifting apart)
 * without any semantic/LLM pass.
 *
 * Layout it protects: AGENTS.md is the single source of project instructions
 * (Codex reads it directly); CLAUDE.md imports it and adds Claude-only notes;
 * the subsystem map lives in docs/development/SUBSYSTEMS.md and is read on
 * demand.
 *
 * Invariants:
 *   1. Every repo path referenced in the Subsystem Map's "Lives in" column exists.
 *   2. Every numeric ADR referenced in the map has a matching file in the ADR dir.
 *   3. The newest ADR file number is referenced somewhere in SUBSYSTEMS.md.
 *   4. AGENTS.md fits Codex's default project-instruction budget (32 KiB);
 *      Codex silently truncates beyond it.
 *   5. CLAUDE.md imports AGENTS.md (an `@AGENTS.md` line) and stays below
 *      Claude Code's large-file warning (40,000 characters).
 *   6. Every Claude subagent has a Codex twin and vice versa, except the
 *      Claude-only ones listed in CLAUDE_ONLY_AGENTS, and each twin carries
 *      the same instructions (the Markdown body equals the TOML
 *      `developer_instructions`): the two copies drifted for months before.
 *   7. Workflow links resolve to shared skills. Both clients read the same SKILL.md.
 *
 * Usage: pnpm lint:claude-md
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import { join } from "node:path"

const ADR_DIR = "docs/content/docs/en/adr"
export const MAP_FILE = "docs/development/SUBSYSTEMS.md"
/** Codex `project_doc_max_bytes` default. */
export const AGENTS_MD_MAX_BYTES = 32 * 1024
/** Claude Code warns at startup when one instruction file exceeds this. */
export const CLAUDE_MD_MAX_CHARS = 40_000
/** Claude subagents that drive Codex itself, so they have no Codex twin. */
export const CLAUDE_ONLY_AGENTS = ["codex-web-researcher"]

/**
 * Extract Subsystem Map rows from the SUBSYSTEMS.md markdown.
 * @param {string} md
 * @returns {Array<{ subsystem: string, livesIn: string[], adrs: number[] }>}
 */
export function extractMapRows(md) {
  const section = md.split(/^## Subsystem Map$/m)[1]?.split(/^#{2,3} /m)[0]
  if (!section) return []
  const rows = []
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) continue
    const cells = line.split("|").map((c) => c.trim())
    // cells[0] and cells.at(-1) are the empty strings outside the outer pipes.
    // Support both 3-column (Subsystem | Lives in | ADR) and 4-column (+ Schema) tables.
    const dataCells = cells.slice(1, -1)
    const subsystem = dataCells[0]
    const livesIn = dataCells[1]
    const adrCell = dataCells.at(-1)
    if (!subsystem || subsystem === "Subsystem" || /^-+$/.test(subsystem)) continue
    // Only literal paths are checkable. The "Lives in" column also carries
    // brace expansions (`app/{sw,manifest}.ts`), elisions
    // (`packages/document/.../html-parser.ts`), template placeholders
    // (`lib/connectors/adapters/<vendor>/contribution.ts`), scoped package
    // names (`@cognia/ocr`), leading-slash routes/commands (`/pet`), external
    // repo prefixes (`cognia-services:services/sync-server/`), and bare prose
    // identifiers (`SchedulerDatabase`, `AppSettings.gitSettings.panel`);
    // reporting those as missing files is a false positive that trains readers
    // to ignore the gate. A checkable path contains a separator and no wildcard
    // or non-local-path syntax.
    const livesInPaths = [...(livesIn ?? "").matchAll(/`([^`]+)`/g)]
      .map((m) => m[1])
      .filter(
        (p) =>
          p.includes("/") &&
          !p.startsWith("@") &&
          !p.startsWith("/") &&
          !p.includes("*") &&
          !p.includes(":") &&
          !p.includes("{") &&
          !p.includes("<") &&
          !p.includes("...")
      )
    const adrs = [...(adrCell ?? "").matchAll(/\b(\d{4})\b/g)].map((m) => Number(m[1]))
    rows.push({ subsystem, livesIn: livesInPaths, adrs })
  }
  return rows
}

/**
 * Run every invariant; pure so it can be unit-tested with injected inputs.
 * @param {object} input
 * @param {string} input.md              full SUBSYSTEMS.md content
 * @param {number[]} input.adrNumbers    ADR numbers present on disk
 * @param {(p: string) => boolean} input.pathExists
 * @returns {string[]} human-readable failures (empty = green)
 */
export function checkInvariants({ md, adrNumbers, pathExists }) {
  const failures = []
  const rows = extractMapRows(md)
  if (rows.length === 0) {
    return [`${MAP_FILE} has no parseable Subsystem Map table — check the heading/format.`]
  }

  const adrSet = new Set(adrNumbers)
  for (const row of rows) {
    for (const p of row.livesIn) {
      if (!pathExists(p)) {
        failures.push(`[${row.subsystem}] "Lives in" path does not exist: ${p}`)
      }
    }
    for (const adr of row.adrs) {
      if (!adrSet.has(adr)) {
        failures.push(
          `[${row.subsystem}] references ADR ${String(adr).padStart(4, "0")} but no such file exists in ${ADR_DIR}/`
        )
      }
    }
  }

  const newestAdr = adrNumbers.length ? Math.max(...adrNumbers) : null
  if (newestAdr !== null) {
    const padded = String(newestAdr).padStart(4, "0")
    if (!new RegExp(`\\b${padded}\\b`).test(md)) {
      failures.push(
        `Newest ADR ${padded} is not referenced anywhere in ${MAP_FILE} — add or extend a Subsystem Map row for it.`
      )
    }
  }

  return failures
}

/**
 * Read a TOML multi-line string value (`key = """…"""` or `key = '''…'''`),
 * the only shape the Codex agent files use for instructions. Literal strings
 * are taken as written; basic strings get TOML's escapes and line-ending
 * backslashes. Returns null when the key is not a multi-line string.
 * @param {string} toml
 * @param {string} key
 * @returns {string | null}
 */
export function readTomlMultilineString(toml, key) {
  const match = toml.match(new RegExp(`^${key} = ("""|''')\\r?\\n?([\\s\\S]*?)\\1[ \\t]*$`, "m"))
  if (!match) return null
  const [, quote, raw] = match
  if (quote === "'''") return raw
  return raw.replace(
    /\\(?:\r?\n\s*|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(["\\bfnrt]))/g,
    (_, u4, u8, ch) => {
      if (u4 || u8) return String.fromCodePoint(parseInt(u4 ?? u8, 16))
      if (ch === undefined) return ""
      return { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[ch] ?? ch
    }
  )
}

/** The Markdown body of a Claude agent file, without its YAML frontmatter. */
export function readMarkdownBody(md) {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
}

/**
 * Invariants 4–7 over the instruction files themselves; pure for unit tests.
 * @param {object} input
 * @param {string} input.agentsMd             AGENTS.md content
 * @param {string} input.claudeMd             CLAUDE.md content
 * @param {string[]} input.claudeAgents       basenames in .claude/agents (no .md)
 * @param {string[]} input.codexAgents        basenames in .codex/agents (no .toml)
 * @param {Array<{ name: string, claudeMd: string, codexToml: string }>} [input.agentTwins]
 *   the contents of every agent defined in both places
 * @param {string[]} input.sharedSkills       directory names in .agents/skills
 * @param {string[]} input.claudeSkills       names resolving to the shared SKILL.md
 * @param {string} [input.workflow]           development workflow Markdown
 * @returns {string[]} human-readable failures (empty = green)
 */
export function checkInstructionFiles({
  agentsMd,
  claudeMd,
  claudeAgents,
  codexAgents,
  agentTwins = [],
  sharedSkills,
  claudeSkills,
  workflow = "",
}) {
  const failures = []

  const agentsBytes = Buffer.byteLength(agentsMd, "utf8")
  if (agentsBytes > AGENTS_MD_MAX_BYTES) {
    failures.push(
      `AGENTS.md is ${agentsBytes} bytes; Codex truncates project instructions past ${AGENTS_MD_MAX_BYTES}. Move reference material into docs/development/.`
    )
  }

  if (!/^@AGENTS\.md\s*$/m.test(claudeMd)) {
    failures.push(
      "CLAUDE.md does not import AGENTS.md — keep an `@AGENTS.md` line so Claude Code reads the shared instructions."
    )
  }
  if (claudeMd.length > CLAUDE_MD_MAX_CHARS) {
    failures.push(
      `CLAUDE.md is ${claudeMd.length} characters; Claude Code warns past ${CLAUDE_MD_MAX_CHARS}. Shared rules belong in AGENTS.md, reference material in docs/development/.`
    )
  }

  const codex = new Set(codexAgents)
  const claude = new Set(claudeAgents)
  for (const name of claudeAgents) {
    if (!codex.has(name) && !CLAUDE_ONLY_AGENTS.includes(name)) {
      failures.push(
        `.claude/agents/${name}.md has no Codex twin .codex/agents/${name}.toml — keep both definitions in step.`
      )
    }
  }
  for (const name of codexAgents) {
    if (!claude.has(name)) {
      failures.push(
        `.codex/agents/${name}.toml has no Claude twin .claude/agents/${name}.md — keep both definitions in step.`
      )
    }
  }

  for (const { name, claudeMd, codexToml } of agentTwins) {
    const codexBody = readTomlMultilineString(codexToml, "developer_instructions")
    if (codexBody === null) {
      failures.push(
        `.codex/agents/${name}.toml has no multi-line developer_instructions — write it as a """ or ''' string.`
      )
    } else if (codexBody.trim() !== readMarkdownBody(claudeMd).trim()) {
      failures.push(
        `.claude/agents/${name}.md and .codex/agents/${name}.toml carry different instructions — copy the edit into both.`
      )
    }
  }

  for (const [, name] of workflow.matchAll(
    /\]\(\.\.\/\.\.\/\.agents\/skills\/([^/\s]+)\/SKILL\.md(?:#[^)]*)?\)/g
  )) {
    if (!sharedSkills.includes(name)) {
      failures.push(`WORKFLOW.md links to missing .agents/skills/${name}/SKILL.md.`)
    }
  }
  const linked = new Set(claudeSkills)
  for (const name of sharedSkills) {
    if (!linked.has(name)) {
      failures.push(
        `Ensure .agents/skills/${name}/SKILL.md exists and .claude/skills/${name} links to ../../.agents/skills/${name}.`
      )
    }
  }

  return failures
}

/** Read ADR numbers from the ADR directory on disk. */
export function readAdrNumbers(dir = ADR_DIR) {
  return readdirSync(dir)
    .map((f) => f.match(/^(\d{4})-/)?.[1])
    .filter(Boolean)
    .map(Number)
}

/** Basenames of the files in `dir` that end in `ext`, without the extension. */
function listBasenames(dir, ext) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith(ext))
    .map((f) => f.slice(0, -ext.length))
}

/** Entries of `dir` that exist after following symlinks (dangling links drop out). */
function listResolvedEntries(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => {
    try {
      return statSync(join(dir, name)).isDirectory()
    } catch {
      return false
    }
  })
}

function hasSharedEntry(name) {
  const source = join(".agents/skills", name, "SKILL.md")
  const link = join(".claude/skills", name, "SKILL.md")
  try {
    return statSync(source).isFile() && realpathSync(source) === realpathSync(link)
  } catch {
    return false
  }
}

function main() {
  const agentsMd = readFileSync("AGENTS.md", "utf8")
  const sharedSkills = listResolvedEntries(".agents/skills")
  const claudeAgents = listBasenames(".claude/agents", ".md")
  const codexAgents = listBasenames(".codex/agents", ".toml")
  const agentTwins = claudeAgents
    .filter((name) => codexAgents.includes(name))
    .map((name) => ({
      name,
      claudeMd: readFileSync(join(".claude/agents", `${name}.md`), "utf8"),
      codexToml: readFileSync(join(".codex/agents", `${name}.toml`), "utf8"),
    }))
  const failures = [
    ...checkInvariants({
      md: readFileSync(MAP_FILE, "utf8"),
      adrNumbers: readAdrNumbers(),
      pathExists: (p) => existsSync(join(process.cwd(), p)),
    }),
    ...checkInstructionFiles({
      agentsMd,
      claudeMd: readFileSync("CLAUDE.md", "utf8"),
      claudeAgents,
      codexAgents,
      agentTwins,
      sharedSkills,
      claudeSkills: sharedSkills.filter(hasSharedEntry),
      workflow: readFileSync("docs/development/WORKFLOW.md", "utf8"),
    }),
  ]
  if (failures.length) {
    process.stderr.write(`lint:claude-md — ${failures.length} drift issue(s):\n`)
    for (const f of failures) process.stderr.write(`  ✗ ${f}\n`)
    process.exit(1)
  }
  process.stdout.write(
    `lint:claude-md — AGENTS.md (${Buffer.byteLength(agentsMd)} bytes), CLAUDE.md, SUBSYSTEMS.md and ${sharedSkills.length} shared skills are in sync.\n`
  )
}

if (process.argv[1]?.endsWith("check-claude-md.mjs")) {
  main()
}
