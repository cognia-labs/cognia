// Pi subagent adapter (ADR-0119).
//
// Source files: `<repo>/.pi/agents/<name>.md` (project) and
// `<pi agent dir>/agents/<name>.md` (user, when present).
//
// Frontmatter shape, taken from the agents this repo itself ships:
//   ---
//   description: Read-only correctness, security, and regression reviewer
//   display_name: Reviewer
//   tools: read, grep, find, ls, bash     # comma list, lowercase tool ids
//   thinking: high                        # low | medium | high
//   max_turns: 12
//   prompt_mode: append                   # append | replace
//   inherit_context: true
//   run_in_background: true
//   permission:
//     "*": deny
//     read: allow
//     bash: ask
//   ---
//   System prompt body...
//
// Two differences from every other adapter here matter:
//
//   - **Frontmatter `name` overrides filename when present** (Nico's
//     `pi-subagents` declares `name:`; built-in Pi agents omit it and identify
//     by filename with optional `display_name`), so a missing `display_name` is
//     never a warning.
//   - **`permission` has no Cognia equivalent.** Pi enforces a per-tool
//     allow/ask/deny map on the subagent; Cognia's subagent model carries a
//     tool list, not a policy. Dropping it silently would import an agent that
//     looks identical but is materially more permissive, so it is reported as
//     a warning and retained in `rawFrontmatter`.

import type { ImportInput, ParseResult, SubagentImportDraft, SubagentSourceAdapter } from "./types"
import {
  buildDraft,
  ensureMinimum,
  fileMatchesAnyExt,
  nameFromFilename,
  parseFrontmatter,
  parseList,
  stringOrUndef,
} from "./_parse-helpers"

const ACCEPTED = [".md", ".markdown"]
const PATH_HINTS = [".pi/agents/", ".pi/agent/agents/"]
const OTHER_VENDOR_AGENT_DIR = /(?:^|\/)\.(?:claude|codex|opencode|cursor|gemini|omp)\/agents\//
const PI_FRONTMATTER_HINTS = [
  "display_name",
  "prompt_mode",
  "inherit_context",
  "run_in_background",
  "thinking",
]

/** Pi's full 7-level thinking ladder; anything else is passed through with a warning. */
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"])

function isChainFile(filename: string): boolean {
  const lower = filename.toLowerCase()
  return lower.endsWith(".chain.md") || lower.endsWith(".chain.markdown")
}

export const piAdapter: SubagentSourceAdapter = {
  id: "pi",
  displayName: "Pi",
  labelKey: "pi",
  acceptedExtensions: ACCEPTED,

  detect(input) {
    const candidates = input.files.filter(
      (f) => fileMatchesAnyExt(f.filename, ACCEPTED) && !isChainFile(f.filename)
    )
    if (candidates.length === 0) return "no"
    const hits = candidates.filter((f) => {
      const normalized = f.sourcePath.replace(/\\/g, "/")
      if (PATH_HINTS.some((hint) => normalized.includes(hint))) return true
      // Relocated `$PI_CODING_AGENT_DIR/agents/` files still live under `agents/`
      // and carry Pi-specific frontmatter fields, excluding other vendors' dot-dirs.
      if (
        !OTHER_VENDOR_AGENT_DIR.test(normalized) &&
        (normalized.includes("/agents/") || normalized.startsWith("agents/"))
      ) {
        try {
          const fm = parseFrontmatter(f.content).data
          return (
            PI_FRONTMATTER_HINTS.some((key) => fm[key] !== undefined) ||
            (fm.permission !== null && typeof fm.permission === "object")
          )
        } catch {
          return false
        }
      }
      return false
    })
    if (hits.length === 0) return "no"
    if (hits.length === candidates.length) return "match"
    return "maybe"
  },

  parse(input: ImportInput): ParseResult {
    const drafts: SubagentImportDraft[] = []
    const errors: ParseResult["errors"] = []

    for (const file of input.files) {
      if (!fileMatchesAnyExt(file.filename, ACCEPTED) || isChainFile(file.filename)) continue

      let parsed
      try {
        parsed = parseFrontmatter(file.content)
      } catch (err) {
        errors.push({
          filename: file.filename,
          error: `Failed to parse ${file.filename}: ${err instanceof Error ? err.message : String(err)}`,
        })
        continue
      }

      const fm = parsed.data
      const warnings: string[] = []

      // Honor explicit frontmatter `name` (used by Nico's pi-subagents);
      // fall back to filename for built-in Pi agent definitions.
      const name = stringOrUndef(fm.name) ?? nameFromFilename(file.filename)

      const minErr = ensureMinimum(file, name, parsed.body)
      if (minErr) {
        errors.push(minErr)
        continue
      }

      const description = stringOrUndef(fm.description) ?? stringOrUndef(fm.display_name)
      const tools = parseList(fm.tools)

      const thinking = stringOrUndef(fm.thinking)
      if (thinking && !THINKING_LEVELS.has(thinking.toLowerCase())) {
        warnings.push(`Unknown thinking level "${thinking}" — imported as-is.`)
      }

      if (fm.permission && typeof fm.permission === "object") {
        warnings.push(
          "Pi's per-tool permission policy has no Cognia equivalent and was not imported — " +
            "review this agent's tool access before running it."
        )
      }
      if (fm.run_in_background === true) {
        warnings.push("`run_in_background` is a Pi runtime flag and was not imported.")
      }

      drafts.push(
        buildDraft({
          source: "pi",
          file,
          name,
          description,
          systemPrompt: parsed.body,
          tools,
          // Nico and Gotgenes both accept explicit per-agent model hints.
          model: stringOrUndef(fm.model),
          rawFrontmatter: fm,
          warnings,
        })
      )
    }

    return { drafts, errors }
  },
}
