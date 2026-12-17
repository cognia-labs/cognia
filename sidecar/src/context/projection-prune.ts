/**
 * Session-local overlay for model-driven context pruning (`prune_context` tool).
 *
 * Replaces bulky tool outputs and media parts with short model-authored summaries
 * in the projected prompt without mutating the underlying conversation transcript.
 */

import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  TOOL_IMAGES_LEAD_TEXT,
  estimateTokens,
  type ContentPart,
  type ConversationMessage,
} from "./compaction.ts"
import { keepRecoverableRefs } from "../shared/text/recoverable-ref.ts"

interface Target {
  part: ContentPart
  role: string
  tokens: number
  toolName?: string
}
interface Request {
  action: "inspect" | "prune"
  top_n?: number | undefined
  targets?: { id: string; summary: string }[] | undefined
}

function replacement({ part, toolName }: Target, summary: string): ContentPart {
  const text = "[pruned by model] " + summary
  if (!toolName) return { type: "text", text }
  const output = part.output as ContentPart
  const original = Array.isArray(output.value) ? output.value[0]?.text : output.value
  return {
    ...part,
    output: {
      type: String(output.type).startsWith("error-") ? "error-text" : "text",
      value: typeof original === "string" ? keepRecoverableRefs(original, text) : text,
    },
  }
}

function tokens(role: string, part: ContentPart) {
  return estimateTokens([{ role, content: [part] }])
}

/** A session-local view. Never attach ids, replacement text or approval state to the transcript.
 * A subsequent tool can run before the response validating its predecessor has settled. */
export function createPruneOverlay() {
  let ids = new WeakMap<object, string>()
  let serial = 0
  let revision = 0
  let activeUser: ConversationMessage | undefined
  let activeAfterReset = false
  const available = new Map<string, Target>()
  const accepted = new Map<string, ContentPart>()
  const pending = new Map<string, { part: ContentPart; version: number; saved: number }>()
  let projectedTokens = 0

  function project(history: ConversationMessage[]) {
    available.clear()
    if (activeAfterReset) {
      // Compaction copies the exact tail. Protect the live request even if its object changed.
      activeUser = history.findLast(
        (message) =>
          message.role === "user" &&
          (!Array.isArray(message.content) || message.content[0]?.text !== TOOL_IMAGES_LEAD_TEXT)
      )
      activeAfterReset = false
    }
    const messages = history.map((message) => {
      if (
        message === activeUser ||
        !Array.isArray(message.content) ||
        (message.role !== "tool" && message.role !== "user")
      )
        return message
      let changed = false
      const content = message.content.map((part: ContentPart) => {
        if (!part || typeof part !== "object") return part
        if (message.role === "tool") {
          if (
            part.type !== "tool-result" ||
            !part.toolCallId ||
            typeof part.toolName !== "string" ||
            !part.toolName ||
            part.toolName === "prune_context" ||
            !["text", "json", "error-text", "error-json", "content"].includes(
              String((part.output as ContentPart)?.type)
            )
          )
            return part
        } else if (part.type !== "image" && part.type !== "file") return part
        let id = ids.get(part)
        if (!id) {
          id = "p" + ++serial
          ids.set(part, id)
        }
        const edited = pending.get(id)?.part ?? accepted.get(id)
        if (edited) {
          changed = true
          return edited
        }
        available.set(id, {
          part,
          role: message.role,
          tokens: tokens(message.role, part),
          ...(message.role === "tool" ? { toolName: String(part.toolName) } : {}),
        })
        return part
      })
      return changed ? { ...message, content } : message
    })
    projectedTokens = estimateTokens(messages)
    return { messages, version: revision }
  }

  function execute({ action, top_n, targets }: Request) {
    if (action === "inspect") {
      return JSON.stringify(
        [...available]
          .filter(([id]) => !pending.has(id))
          .sort((a, b) => b[1].tokens - a[1].tokens)
          .slice(0, Math.max(1, Math.min(30, top_n ?? 12)))
          .map(([id, { tokens, toolName, part }]) => ({ id, tokens, toolName, kind: part.type }))
      )
    }
    if (!targets?.length || targets.length > 30) return "rejected: expected 1–30 targets"
    const rejected: string[] = []
    const applied: string[] = []
    const before = projectedTokens
    for (const [index, { id, summary }] of targets.entries()) {
      const target = available.get(id)
      const reject = (reason: string) => rejected.push("#" + (index + 1) + " " + reason)
      if (!target || accepted.has(id) || pending.has(id)) {
        reject("unknown, protected or already folded")
        continue
      }
      if (!summary.trim() || summary.length > 1200 || !hasNoLeakingPiiDeep(summary)) {
        reject("invalid summary")
        continue
      }
      const part = replacement(target, summary.trim())
      const saved = target.tokens - tokens(target.role, part)
      if (saved <= 0) {
        reject("no savings")
        continue
      }
      pending.set(id, { part, version: ++revision, saved })
      projectedTokens -= saved
      applied.push(id)
    }
    return (
      `pruned ${applied.length} entries: estimated ~${before} -> ~${projectedTokens} tokens (-${Math.round((100 * (before - projectedTokens)) / Math.max(1, before))}%). applied: ${applied.join(",")}` +
      (rejected.length ? "; rejected: " + rejected.join(", ") : "")
    )
  }

  return {
    beginTurn(user: ConversationMessage | undefined) {
      activeUser = user
      activeAfterReset = false
    },
    project,
    execute,
    accept(version: number) {
      let prunedCount = 0
      let saved = 0
      let estTokensAfter = projectedTokens
      for (const [id, entry] of pending) {
        if (entry.version > version) {
          estTokensAfter += entry.saved
          continue
        }
        accepted.set(id, entry.part)
        pending.delete(id)
        prunedCount++
        saved += entry.saved
      }
      return prunedCount
        ? { prunedCount, estTokensBefore: estTokensAfter + saved, estTokensAfter }
        : undefined
    },
    revert(version = revision) {
      if (!pending.size || version !== revision) return false
      pending.clear()
      return true
    },
    reset() {
      activeAfterReset = !!activeUser
      activeUser = undefined
      ids = new WeakMap()
      available.clear()
      accepted.clear()
      pending.clear()
      revision++
    },
  }
}
