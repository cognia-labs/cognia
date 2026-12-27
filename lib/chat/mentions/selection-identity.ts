/**
 * What makes two staged selections "the same reference".
 *
 * The chip bar used to append every staging unconditionally, so referencing one
 * issue from ⌘K after already picking it with `@issue:` sent its body twice, and
 * a multi-select that overlapped an earlier pick repeated whole turns. Staging
 * the same reference again now REPLACES the earlier chip (with the fresher
 * snapshot) instead of adding a second one.
 *
 * The identity is the thing pointed at, not the words captured from it: two
 * different excerpts of one page, two different ranges of one file, or a line
 * and the diagnostic on it, are two references. Pure, so the store and the chips
 * agree on it.
 */

import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { contentFingerprint } from "./content-fingerprint"

interface LineRange {
  startLine: number
  endLine: number
  startColumn?: number
  endColumn?: number
}

function rangeKey(range: LineRange | undefined): string {
  if (!range) return "whole"
  const at = (line: number, column: number | undefined) =>
    column === undefined ? `${line}` : `${line}.${column}`
  return `${at(range.startLine, range.startColumn)}-${at(range.endLine, range.endColumn)}`
}

/**
 * Which VERSION of a reference a selection is — its identity plus everything it
 * would send.
 *
 * The identity answers "is this the same reference" and deliberately ignores the
 * body, so re-picking a record refreshes its chip in place. That makes it the
 * wrong key for "is this the chip that was sent": a send that took the old
 * snapshot would otherwise unstage the newer one picked while it was being
 * delivered, and the draft row would lose it too. The version moves whenever the
 * body, span, comment, members or capture time move — and only `stale`, a
 * render flag the freshness pass rewrites on its own, is left out, so a chip
 * re-checked during the send still counts as the one that went.
 */
export function contextSelectionVersion(selection: ContextSelectionRef): string {
  const { stale: _stale, ...sent } = selection as ContextSelectionRef & { stale?: boolean }
  return `${contextSelectionIdentity(selection)}\u0000${contentFingerprint(JSON.stringify(sent))}`
}

export function contextSelectionIdentity(selection: ContextSelectionRef): string {
  switch (selection.kind) {
    case "artifact":
      return [
        "artifact",
        selection.artifactId,
        rangeKey(selection.range),
        selection.element?.selector ?? "",
      ].join(":")
    case "file":
      // A change to some lines and a diagnostic on them are not the lines.
      return [
        "file",
        selection.relPath,
        rangeKey(selection.range),
        ...(selection.subject ? [selection.subject.kind, selection.subject.id ?? ""] : []),
      ].join(":")
    case "web":
      // One page can be the source of several distinct excerpts.
      return ["web", selection.url, contentFingerprint(selection.snapshot)].join(":")
    case "comment":
      return [
        "comment",
        selection.title,
        selection.anchorLabel ?? "",
        contentFingerprint(selection.snapshot),
      ].join(":")
    case "external":
      return ["external", selection.candidateId].join(":")
    case "desktopElement": {
      // The control pointed at, whichever pick produced the chip: picking the
      // same button twice refreshes one chip instead of pinning it twice.
      const { reference } = selection
      return ["desktopElement", reference.platform, reference.locator, reference.fingerprint].join(
        ":"
      )
    }
    case "plugin":
      return ["plugin", selection.pluginId, selection.ref ?? selection.title].join(":")
    case "entity": {
      const members =
        selection.members && selection.members.length > 1
          ? selection.members.map((m) => m.entityId).join(",")
          : ""
      const key = ["entity", selection.entityKind, selection.entityId, members]
      // Two selections inside one message are two references, and so are a
      // quote and a summary of it. An excerpt is identified by what was
      // selected (a derived body is regenerated text, so it is not the key).
      const excerpt = selection.excerpt
      if (excerpt) {
        key.push(excerpt.derivation, contentFingerprint(excerpt.quote), excerpt.language ?? "")
      }
      return key.join(":")
    }
  }
}
