/**
 * Applying a shared draft (`draft.replace`, a Host snapshot) onto this
 * device's draft row without losing what only this device holds.
 *
 * The wire draft carries text and attachment metadata. The row also holds
 * device-local state the wire does not: the staged bytes and their upload
 * progress, the template's parameter values, folded link targets, pasted
 * bodies behind `[Pasted …]` placeholders, and the staged context chips. A
 * `put` of the wire draft alone erased them (F21), and rejoining local bytes by
 * name, type and size alone let two different files of the same name and size
 * both take the first one's bytes, hash and upload (F20).
 *
 * Pure: no database, no store. Both the client projection
 * (`lib/sync/host-state-service.ts`) and the Host's own write
 * (`lib/sync/host-state-store.ts`) use it.
 */

import type { ChatDraftRow, DraftAttachmentMeta } from "@/lib/db/chat-drafts"

/** An attachment as a shared draft describes it. */
export interface DraftAttachmentReference {
  name: string
  mediaType: string
  size: number
  hash?: string
}

function sameFile(reference: DraftAttachmentReference, local: DraftAttachmentMeta): boolean {
  if (reference.name !== local.name || reference.mediaType !== local.mediaType) return false
  if (reference.size !== local.size) return false
  // Two files of one name and size are still two files when their bytes differ.
  if (reference.hash && local.hash) return reference.hash === local.hash
  return true
}

/**
 * Each wire reference, joined with the local attachment that is the same file.
 *
 * One for one: a local attachment rejoins at most one reference, so two
 * references can never both take one file's bytes. A reference whose hash
 * matches a local file's claims it before any name-and-size guess does. A
 * reference with no local counterpart stays metadata only — the bytes are on
 * another device, and the composer asks for them again.
 */
export function rejoinDraftAttachments<R extends DraftAttachmentReference>(
  references: readonly R[],
  local: readonly DraftAttachmentMeta[] | undefined
): Array<R | (R & DraftAttachmentMeta)> {
  const available = [...(local ?? [])]
  const joined: Array<DraftAttachmentMeta | undefined> = references.map(() => undefined)
  const claim = (index: number, accept: (candidate: DraftAttachmentMeta) => boolean) => {
    const at = available.findIndex(accept)
    if (at < 0) return
    joined[index] = available[at]
    available.splice(at, 1)
  }
  references.forEach((reference, index) => {
    if (reference.hash) {
      claim(
        index,
        (candidate) => candidate.hash === reference.hash && sameFile(reference, candidate)
      )
    }
  })
  references.forEach((reference, index) => {
    if (!joined[index]) claim(index, (candidate) => sameFile(reference, candidate))
  })
  return references.map((reference, index) => {
    const match = joined[index]
    return match ? { ...reference, ...match } : reference
  })
}

/** The fields of a draft row that never cross the wire. */
export type DeviceLocalDraftFields = Pick<
  ChatDraftRow,
  "templateBinding" | "foldedLinks" | "contextSelections" | "pastedBlocks"
>

function keysIn(
  map: Record<string, string> | undefined,
  text: string
): Record<string, string> | undefined {
  if (!map) return undefined
  const kept = Object.entries(map).filter(([key]) => text.includes(key))
  return kept.length > 0 ? Object.fromEntries(kept) : undefined
}

/**
 * What this device keeps when a shared draft with `text` replaces its row.
 *
 * The wire cannot have removed what it never carried, so the template values
 * and the context chips stay. Folded links and pasted bodies are keyed by the
 * label or placeholder the text holds: each stays while the new text still
 * holds its key, and goes once an edit elsewhere removed it. (The composer
 * prunes orphaned template values itself, against the tokens in the text.)
 */
export function deviceLocalDraftFields(
  existing: ChatDraftRow | undefined,
  text: string
): DeviceLocalDraftFields {
  if (!existing) return {}
  const foldedLinks = keysIn(existing.foldedLinks, text)
  const pastedBlocks = keysIn(existing.pastedBlocks, text)
  return {
    ...(existing.templateBinding ? { templateBinding: existing.templateBinding } : {}),
    ...(foldedLinks ? { foldedLinks } : {}),
    ...(existing.contextSelections?.length
      ? { contextSelections: existing.contextSelections }
      : {}),
    ...(pastedBlocks ? { pastedBlocks } : {}),
  }
}
