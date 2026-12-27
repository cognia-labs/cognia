/**
 * Coverage for scripts/gates/check-claude-md.mjs — the pure parser and
 * invariant checker. Filesystem readers are exercised against the real repo
 * (read-only), the checker against injected fixtures.
 *
 * Run with: node --test scripts/gates/check-claude-md.test.mjs
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  AGENTS_MD_MAX_BYTES,
  CLAUDE_MD_MAX_CHARS,
  checkInstructionFiles,
  checkInvariants,
  extractMapRows,
  readAdrNumbers,
  readMarkdownBody,
  readTomlMultilineString,
} from "./check-claude-md.mjs"

const FIXTURE_MD = `# Subsystem map

## Subsystem Map

intro line

| Subsystem | Lives in | Schema | ADR |
| --------- | -------- | ------ | --- |
| Twin      | \`lib/twin/\`, \`components/twin/\` | v14 | 0003 |
| Fleet     | \`lib/fleet/\` | v105 | — (no ADR yet) |
| Globby    | \`sidecar/dispatch/compaction*.mjs\`, \`redact.ts:hasNoLeakingPii\` | — | 0063 |

### Cross-cutting hooks

- not a table row
`

test("extractMapRows parses rows, skips header/divider, filters globs and symbol refs", () => {
  const rows = extractMapRows(FIXTURE_MD)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    subsystem: "Twin",
    livesIn: ["lib/twin/", "components/twin/"],
    adrs: [3],
  })
  // "— (no ADR yet)" yields no ADR numbers.
  assert.deepEqual(rows[1].adrs, [])
  // Glob and `path:symbol` tokens are excluded from existence checks.
  assert.deepEqual(rows[2].livesIn, [])
  assert.deepEqual(rows[2].adrs, [63])
})

test("extractMapRows supports 3-column tables and skips package names, routes, and placeholders", () => {
  const md = `# CLAUDE.md

## Subsystem Map

| Subsystem | Lives in | ADR |
| --------- | -------- | --- |
| Connectors | \`lib/connectors/\`, \`lib/connectors/adapters/<vendor>/contribution.ts\`, \`@cognia/ocr\`, \`/pet\`, \`cognia-services:services/sync-server/\` | 0009, 0258 |
`
  const rows = extractMapRows(md)
  assert.deepEqual(rows, [
    {
      subsystem: "Connectors",
      livesIn: ["lib/connectors/"],
      adrs: [9, 258],
    },
  ])
})

test("extractMapRows returns [] when there is no Subsystem Map section", () => {
  assert.deepEqual(extractMapRows("# CLAUDE.md\n\nno map here"), [])
})

test("checkInvariants passes on a consistent fixture", () => {
  const failures = checkInvariants({
    md: FIXTURE_MD,
    adrNumbers: [3, 63],
    pathExists: () => true,
  })
  assert.deepEqual(failures, [])
})

test("checkInvariants flags missing paths, unknown ADRs and an unreferenced newest ADR", () => {
  const failures = checkInvariants({
    md: FIXTURE_MD,
    adrNumbers: [3, 63, 67], // 0067 exists on disk but is not in the doc
    pathExists: (p) => p !== "components/twin/",
  })
  assert.equal(failures.length, 2)
  assert.ok(failures.some((f) => f.includes("components/twin/")))
  assert.ok(failures.some((f) => f.includes("0067") && f.includes("SUBSYSTEMS.md")))
})

test("checkInvariants flags an ADR referenced in the map but absent on disk", () => {
  const failures = checkInvariants({
    md: FIXTURE_MD,
    adrNumbers: [3], // 0063 referenced by the Globby row is gone
    pathExists: () => true,
  })
  assert.ok(failures.some((f) => f.includes("ADR 0063")))
})

test("checkInvariants fails loudly when the map table cannot be parsed", () => {
  const failures = checkInvariants({
    md: "# Subsystem map",
    adrNumbers: [1],
    pathExists: () => true,
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /no parseable Subsystem Map/)
})

test("readAdrNumbers reads real repo state", () => {
  const adrs = readAdrNumbers()
  assert.ok(adrs.includes(1))
  assert.ok(Math.max(...adrs) >= 66)
})

const CONSISTENT_FILES = {
  agentsMd: "# Cognia agent instructions\n",
  claudeMd: "# CLAUDE.md\n\n@AGENTS.md\n\n## Claude Code notes\n",
  claudeAgents: ["wiring-auditor", "codex-web-researcher"],
  codexAgents: ["wiring-auditor"],
  sharedSkills: ["preflight"],
  claudeSkills: ["preflight", "codex-agent"],
}

test("checkInstructionFiles passes on consistent files", () => {
  assert.deepEqual(checkInstructionFiles(CONSISTENT_FILES), [])
})

test("checkInstructionFiles flags an AGENTS.md past the Codex budget", () => {
  const failures = checkInstructionFiles({
    ...CONSISTENT_FILES,
    agentsMd: "x".repeat(AGENTS_MD_MAX_BYTES + 1),
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /Codex truncates/)
})

test("checkInstructionFiles counts bytes, not characters, for the Codex budget", () => {
  // 3 bytes per character in UTF-8: under the limit in characters, over it in bytes.
  const failures = checkInstructionFiles({
    ...CONSISTENT_FILES,
    agentsMd: "中".repeat(Math.ceil(AGENTS_MD_MAX_BYTES / 3) + 1),
  })
  assert.equal(failures.length, 1)
})

test("checkInstructionFiles requires CLAUDE.md to import AGENTS.md on its own line", () => {
  const mentionOnly = checkInstructionFiles({
    ...CONSISTENT_FILES,
    claudeMd: "# CLAUDE.md\n\nSee `@AGENTS.md` for the rules.\n",
  })
  assert.equal(mentionOnly.length, 1)
  assert.match(mentionOnly[0], /does not import AGENTS\.md/)
})

test("checkInstructionFiles flags a CLAUDE.md past the large-file warning", () => {
  const failures = checkInstructionFiles({
    ...CONSISTENT_FILES,
    claudeMd: `@AGENTS.md\n${"x".repeat(CLAUDE_MD_MAX_CHARS)}`,
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /warns past/)
})

test("checkInstructionFiles flags a subagent without its twin in either direction", () => {
  const failures = checkInstructionFiles({
    ...CONSISTENT_FILES,
    claudeAgents: ["wiring-auditor", "i18n-reviewer", "codex-web-researcher"],
    codexAgents: ["wiring-auditor", "pii-gate-auditor"],
  })
  assert.equal(failures.length, 2)
  assert.ok(failures.some((f) => f.includes(".codex/agents/i18n-reviewer.toml")))
  assert.ok(failures.some((f) => f.includes(".claude/agents/pii-gate-auditor.md")))
})

test("checkInstructionFiles flags a shared skill Claude Code cannot reach", () => {
  const failures = checkInstructionFiles({
    ...CONSISTENT_FILES,
    sharedSkills: ["preflight", "stress"],
  })
  assert.equal(failures.length, 1)
  assert.match(failures[0], /\.agents\/skills\/stress/)
})

test("the workflow and both agents must reach the same skill entry point", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cognia-skills-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const script = fileURLToPath(new URL("./check-claude-md.mjs", import.meta.url))
  const run = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" })
  const write = (path, text) => writeFileSync(join(cwd, path), text)
  for (const dir of [
    "docs/development",
    "docs/content/docs/en/adr",
    ".claude/skills",
    ".agents/skills/review",
    "other",
  ]) {
    mkdirSync(join(cwd, dir), { recursive: true })
  }
  write("AGENTS.md", CONSISTENT_FILES.agentsMd)
  write("CLAUDE.md", CONSISTENT_FILES.claudeMd)
  write("docs/development/SUBSYSTEMS.md", "## Subsystem Map\n| Docs | `docs/` | |\n")
  write("docs/development/WORKFLOW.md", "[review](../../.agents/skills/review/SKILL.md)")
  const source = join(cwd, ".agents/skills/review")
  const link = join(cwd, ".claude/skills/review")
  const entry = "---\nname: review\ndescription: Check a diff\n---\nReview changes."
  write(".agents/skills/review/SKILL.md", entry)
  write("other/SKILL.md", entry)
  symlinkSync(source, link, "junction")
  const aligned = run()
  assert.equal(aligned.status, 0, aligned.stderr)

  rmSync(link)
  symlinkSync(join(cwd, "other"), link, "junction")
  assert.match(run().stderr, /\.claude\/skills\/review/)
  rmSync(link)
  symlinkSync(source, link, "junction")
  rmSync(join(source, "SKILL.md"))
  assert.match(run().stderr, /review\/SKILL.md/)
  rmSync(link)
  rmSync(source, { recursive: true })
  assert.match(run().stderr, /WORKFLOW.md.*review/)
})

test("readTomlMultilineString reads basic strings with TOML escapes and literal strings verbatim", () => {
  const basic =
    'name = "x"\ndeveloper_instructions = """\nSay \\"hi\\" to `ocr-\\\\*`,\\\n   then stop.\nTab\\there \\u00e9.\n"""\n'
  assert.equal(
    readTomlMultilineString(basic, "developer_instructions"),
    'Say "hi" to `ocr-\\*`,then stop.\nTab\there é.\n'
  )
  const literal = "developer_instructions = '''\nKeep `ocr-\\*` as written.\n'''\n"
  assert.equal(
    readTomlMultilineString(literal, "developer_instructions"),
    "Keep `ocr-\\*` as written.\n"
  )
  assert.equal(
    readTomlMultilineString('developer_instructions = "one line"\n', "developer_instructions"),
    null
  )
})

test("readMarkdownBody drops only the YAML frontmatter", () => {
  assert.equal(readMarkdownBody("---\nname: x\n---\n\nBody\n---\nmore\n"), "\nBody\n---\nmore\n")
  assert.equal(readMarkdownBody("No frontmatter\n"), "No frontmatter\n")
})

test("checkInstructionFiles flags twins whose instructions differ or cannot be read", () => {
  const claudeMd = "---\nname: wiring-auditor\n---\n\nAudit the wiring.\n"
  const same = 'name = "wiring-auditor"\ndeveloper_instructions = """\nAudit the wiring.\n"""\n'
  assert.deepEqual(
    checkInstructionFiles({
      ...CONSISTENT_FILES,
      agentTwins: [{ name: "wiring-auditor", claudeMd, codexToml: same }],
    }),
    []
  )
  const drifted = checkInstructionFiles({
    ...CONSISTENT_FILES,
    agentTwins: [
      {
        name: "wiring-auditor",
        claudeMd,
        codexToml: same.replace("Audit the wiring.", "Audit the old wiring."),
      },
      { name: "i18n-reviewer", claudeMd, codexToml: 'developer_instructions = "flat"\n' },
    ],
  })
  assert.equal(drifted.length, 2)
  assert.match(drifted[0], /carry different instructions/)
  assert.match(drifted[1], /no multi-line developer_instructions/)
})
