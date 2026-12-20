/**
 * A desktop control the user pinned with the region picker, as a context
 * chip (`DesktopElementSelectionRef`).
 *
 * The snapshot is what the model reads: a short, English description of the
 * control (prompt scaffolding, not UI copy, like every string in
 * `lib/artifacts/format-selection-context.ts`). The name and value are text
 * read from another application on this machine; they reach a model only
 * through the send path's PII gate, like any other staged context.
 */

import type {
  ContextSelectionRef,
  DesktopElementReference,
  DesktopElementSelectionRef,
} from "@cognia/plugin-contract/types/artifact/index"
import { isDesktopElementReference } from "@/lib/chat/mentions/selection-guard"

/**
 * How many pins one turn carries, and how many one read of an application's
 * state honours: the newest, like the automation worker's
 * `MAX_PINNED_ELEMENTS`, which resolves each with a live accessibility
 * round-trip.
 */
export const MAX_DESKTOP_ELEMENT_PINS = 8

/**
 * A pin as it rides on the user message that sent it, under
 * `metadata.desktopElements` (region picker plan §5).
 *
 * Host-local: only this desktop can find the control again, so the send path
 * writes it on the row it owns and nothing else carries it. A shared
 * conversation's members, a paired phone and the web shell get the chip's
 * label alone, through `metadata.mentions` and `metadata.promptPreamble`
 * (`pickReferenceMetadata` drops this key), and show it read-only.
 */
export interface DesktopElementPin {
  /** The chip's id in the conversation (the picker result it came from). */
  referenceId: string
  reference: DesktopElementReference
}

/** The application as a person would name it. */
export function desktopElementAppName(reference: DesktopElementReference): string {
  return (
    reference.app.name ??
    reference.app.processName ??
    reference.app.bundleId ??
    `process ${reference.app.pid}`
  )
}

/** The chip's label: the control's name, else its role, else the window. */
export function desktopElementTitle(reference: DesktopElementReference): string {
  const app = desktopElementAppName(reference)
  if (reference.isWindow) {
    return reference.window.title ? `${reference.window.title} — ${app}` : app
  }
  const control = reference.name ?? reference.identifier ?? reference.role ?? "control"
  return `${control} — ${app}`
}

function quoted(value: string): string {
  return JSON.stringify(value)
}

/** The description the model reads for this pin. */
export function describeDesktopElement(reference: DesktopElementReference): string {
  const lines: string[] = []
  if (reference.isWindow) {
    lines.push("Kind: window")
  } else {
    const role = [reference.role, reference.subrole].filter(Boolean).join(" / ")
    lines.push(`Kind: control${role ? ` (${role})` : ""}`)
    if (reference.name) lines.push(`Name: ${quoted(reference.name)}`)
    if (reference.identifier) lines.push(`Identifier: ${quoted(reference.identifier)}`)
    if (reference.value) lines.push(`Value: ${quoted(reference.value)}`)
  }
  const app = [desktopElementAppName(reference)]
  if (reference.app.bundleId && reference.app.bundleId !== reference.app.name) {
    app.push(`(${reference.app.bundleId})`)
  } else if (reference.app.processName && reference.app.processName !== reference.app.name) {
    app.push(`(${reference.app.processName})`)
  }
  lines.push(`Application: ${app.join(" ")}`)
  if (reference.window.title) lines.push(`Window: ${quoted(reference.window.title)}`)
  const { x, y, width, height } = reference.bounds
  lines.push(`Bounds when selected: x=${x}, y=${y}, ${width}×${height} (screen points)`)
  lines.push(`Platform: ${reference.platform}`)
  return lines.join("\n")
}

/** The chip staged for a pin. */
export function desktopElementSelection(
  referenceId: string,
  reference: DesktopElementReference
): DesktopElementSelectionRef {
  return {
    kind: "desktopElement",
    referenceId,
    reference,
    title: desktopElementTitle(reference),
    snapshot: describeDesktopElement(reference),
    comment: "",
  }
}

/**
 * Keep the first pin per reference id, then the newest
 * {@link MAX_DESKTOP_ELEMENT_PINS}, in the order given.
 */
export function mergeDesktopElementPins(
  ...lists: ReadonlyArray<readonly DesktopElementPin[]>
): DesktopElementPin[] {
  const seen = new Set<string>()
  const merged: DesktopElementPin[] = []
  for (const pin of lists.flat()) {
    if (seen.has(pin.referenceId)) continue
    seen.add(pin.referenceId)
    merged.push({ referenceId: pin.referenceId, reference: pin.reference })
  }
  return merged.slice(-MAX_DESKTOP_ELEMENT_PINS)
}

/** The pins among the chips a turn sends. */
export function desktopElementPinsOf(
  selections: readonly ContextSelectionRef[]
): DesktopElementPin[] {
  return mergeDesktopElementPins(
    selections.flatMap((selection) =>
      selection.kind === "desktopElement"
        ? [{ referenceId: selection.referenceId, reference: selection.reference }]
        : []
    )
  )
}

function isDesktopElementPin(value: unknown): value is DesktopElementPin {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { referenceId?: unknown }).referenceId === "string" &&
    (value as { referenceId: string }).referenceId.length > 0 &&
    isDesktopElementReference((value as { reference?: unknown }).reference)
  )
}

/**
 * Read `metadata.desktopElements` defensively: the row may come from another
 * build, and a malformed pin reads as absent rather than as one that can
 * never be found again.
 */
export function readDesktopElementPins(metadata: unknown): DesktopElementPin[] {
  if (!metadata || typeof metadata !== "object") return []
  const raw = (metadata as { desktopElements?: unknown }).desktopElements
  if (!Array.isArray(raw)) return []
  return mergeDesktopElementPins(raw.filter(isDesktopElementPin))
}
