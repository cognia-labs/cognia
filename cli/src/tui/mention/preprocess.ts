/**
 * Submit-time transform for `@skill:` / `@agent:` mentions in a composer line.
 * Runs once per submission, before the prompt reaches `agent.send`:
 *
 *   - `@skill:<id>` → enable + persist the skill (its content arrives via the
 *     system prompt next turn), then strip the token from the prompt.
 *   - `@agent:<id>` → synchronously dispatch the subagent against the prompt
 *     (with all mention tokens stripped) and replace the token with an
 *     `<agent>…</agent>` block carrying the result.
 *   - `@file:<path>` / bare `@path` → left untouched so the model sees the ref.
 *
 * Pure orchestration over injected effects (skill-state writer, subagent
 * dispatcher, notice sink, id validators) so it unit-tests without disk/db/model.
 */

import { createCliTranslator, type CliLocale } from "../i18n"

/** Matches one mention token, `@skill:<id>` or `@agent:<id>` (id is non-space). */
const MENTION_TOKEN = /@(skill|agent):(\S+)/g

export function hasActionableMentions(text: string): boolean {
  return !text.matchAll(MENTION_TOKEN).next().done
}

type MentionKind = "skill" | "agent"

export interface MentionPreprocessDeps {
  /** Enable + persist a skill for the session (wraps `skillSetEnabled`). */
  setSkillEnabled: (id: string) => void | Promise<void>
  /** Dispatch a subagent against `prompt`. `ok:false` carries an error message. */
  dispatchAgent: (id: string, prompt: string) => Promise<{ text: string; ok: boolean }>
  /** Surface a user-facing notice (unknown id, etc.). */
  notice: (message: string) => void
  /**
   * Map every accepted `@skill:` token to the real Dexie skill id to enable.
   * Keys include both the friendly slug the popup inserts (`web-search`) and the
   * raw id (back-compat with older tokens / hand-typed ids). Values are the
   * canonical id persisted to `skill-state.json`.
   */
  skillIdsByToken: () => Promise<Map<string, string>>
  /** The set of valid agent ids (for validating `@agent:` tokens). */
  knownAgentIds: () => Promise<Set<string>>
  /** UI locale for the notices. */
  locale: CliLocale | undefined
}

export interface PreprocessResult {
  /** The prompt to send: skill tokens stripped, agent tokens substituted. */
  prompt: string
  /** Skill ids actually enabled this submission (drives `agent.invalidate`). */
  enabledSkills: string[]
}

/** Length of the line break starting at `index` (`\n` or `\r\n`), or 0. */
function lineBreakAt(text: string, index: number): number {
  if (text[index] === "\n") return 1
  return text.startsWith("\r\n", index) ? 2 : 0
}

/**
 * Rewrite only the mention tokens in `text`. Every other character, including
 * indentation, tabs and runs of spaces in code or paths, is kept verbatim.
 *
 * `replace` returns the token's substitution, or `null` to delete it. A deleted
 * token takes one adjoining separator with it so it leaves no double space or
 * trailing blank, and a token that was alone on its line takes the whole line.
 * A substitution that is wrapped in line breaks (an agent block) drops the break
 * that would only add an empty line at the start of the prompt or of a line.
 */
function rewriteMentionTokens(
  text: string,
  replace: (kind: MentionKind, id: string, token: string) => string | null
): string {
  let out = ""
  let cursor = 0
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const start = match.index
    const end = start + match[0].length
    out += text.slice(cursor, start)
    cursor = end
    const replacement = replace(match[1] as MentionKind, match[2], match[0])
    if (replacement !== null) {
      let block = replacement
      if (block.startsWith("\n") && (out === "" || out.endsWith("\n"))) block = block.slice(1)
      if (block.endsWith("\n") && (end === text.length || lineBreakAt(text, end) > 0)) {
        block = block.slice(0, -1)
      }
      out += block
      continue
    }
    const after = /^[ \t]*/.exec(text.slice(end))![0].length
    const next = end + after
    const before = /[ \t]*$/.exec(out)![0].length
    const atLineStart = out.length === before || out[out.length - before - 1] === "\n"
    const atLineEnd = next === text.length || lineBreakAt(text, next) > 0
    if (atLineEnd) {
      // Nothing follows on this line: the separator before it would dangle.
      out = out.slice(0, out.length - before)
      cursor = next
      if (atLineStart) {
        // The token was the whole line — drop the line break with it.
        if (next < text.length) cursor = next + lineBreakAt(text, next)
        else if (out.endsWith("\r\n")) out = out.slice(0, -2)
        else if (out.endsWith("\n")) out = out.slice(0, -1)
      }
    } else if (atLineStart || before > 0) {
      // Keep the indentation / separator in front; drop the one behind.
      cursor = next
    }
  }
  return out + text.slice(cursor)
}

export async function preprocessMentions(
  text: string,
  deps: MentionPreprocessDeps
): Promise<PreprocessResult> {
  const t = createCliTranslator(deps.locale, "cliUiCommon")
  const enabledSkills: string[] = []
  const tokens = [...text.matchAll(MENTION_TOKEN)]
  const idsOf = (kind: MentionKind) => [
    ...new Set(tokens.filter((m) => m[1] === kind).map((m) => m[2])),
  ]

  // ── Skills: resolve each token (slug or raw id) to its real id, enable it,
  //    warn on unknown, strip all tokens ──────────────────────────────────────
  const skillTokens = idsOf("skill")
  if (skillTokens.length > 0) {
    const byToken = await deps.skillIdsByToken()
    for (const token of skillTokens) {
      const id = byToken.get(token)
      if (id) {
        await deps.setSkillEnabled(id)
        enabledSkills.push(id)
      } else {
        deps.notice(t("mention.unknownSkill", { token }))
      }
    }
  }

  // ── Agents: dispatch known ids in document order, warn on unknown ──────────
  const agentIds = idsOf("agent")
  const knownAgents = agentIds.length > 0 ? await deps.knownAgentIds() : new Set<string>()
  // The agent runs against the user's intent WITHOUT the mention tokens.
  const agentPrompt = rewriteMentionTokens(text, () => null)

  // Dispatch each distinct known agent id once, then substitute exact
  // `@agent:<id>` tokens in the single tokenizing pass so overlapping prefixes
  // (`@agent:dev` vs `@agent:devops`) can never corrupt each other.
  const blocks = new Map<string, string>()
  for (const id of agentIds) {
    if (!knownAgents.has(id)) {
      deps.notice(t("mention.unknownAgent", { id }))
      continue
    }
    let block: string
    try {
      const result = await deps.dispatchAgent(id, agentPrompt)
      block = result.ok
        ? `\n<agent id="${id}">\n${result.text}\n</agent>\n`
        : `\n<agent id="${id}" status="error">\n${result.text}\n</agent>\n`
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      block = `\n<agent id="${id}" status="error">\n${message}\n</agent>\n`
    }
    blocks.set(id, block)
  }

  const prompt = rewriteMentionTokens(text, (kind, id, token) =>
    kind === "skill" ? null : (blocks.get(id) ?? token)
  )
  return { prompt, enabledSkills }
}
