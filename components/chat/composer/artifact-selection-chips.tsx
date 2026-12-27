"use client"

// Context chips for material the user pointed at + commented on. Sits in the
// ContextChipBar alongside @-references and attachments. Clicking the X drops
// the selection from the chat store; sending consumes them (and records the
// edit target so the AI reply routes into a review proposal).
//
// Only the first ARTIFACT chip becomes that edit target — the rest contribute
// context alone (`composer.tsx`). That was invisible: every chip looked
// identical and the drop was recorded in a `debug` log, so referencing two
// artifacts silently meant one of them could never receive a revision proposal.
// The lead chip now says so, and clicking another artifact chip promotes it.
//
// File / comment / web chips never carry the badge and never promote: there is
// nothing for a per-hunk proposal to diff them against, so offering the control
// would promise a round trip that cannot happen.

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ChevronsUpDownIcon,
  CrosshairIcon,
  DatabaseIcon,
  DownloadIcon,
  RefreshCwIcon,
  FileDiff,
  FileCodeIcon,
  GlobeIcon,
  ListIcon,
  MessageSquareIcon,
  PuzzleIcon,
  ScanTextIcon,
  XIcon,
} from "lucide-react"
import {
  selectComposerContextSelections,
  useChatStore,
  useComposerContextSelections,
} from "@/stores/chat"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Dialog } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { CopyFeedbackIcon } from "@/components/shared/animated-action-icon"
import { useCopy } from "@/hooks/ui/use-copy"
import { downloadFile } from "@/lib/files/download"
import { FileTypeBadge } from "@/components/shared/file-type-icon"
import { cn } from "@/lib/utils"
import { unwrapUntrustedContent } from "@/lib/web/untrusted-content"
import {
  MAX_MESSAGE_SPAN,
  NO_SPAN,
  clampSpan,
  parseMessageRefId,
  readMessageReference,
  type MessageReference,
} from "@/lib/chat/mentions/message-reference"
import {
  captureEntitySnapshot,
  entitySelectionFrom,
  entitySnapshotBody,
  getEntityMentionSource,
  isWidenedMessageReference,
} from "@/lib/chat/mentions/entity-sources"
import { refreshSelectionFreshness } from "@/lib/chat/mentions/selection-freshness"
import { contextSelectionIdentity } from "@/lib/chat/mentions/selection-identity"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { refreshMessageExcerpt } from "@/lib/chat/selection/message-excerpt"
import {
  isMessageSetReference,
  rebuildMessageSetReference,
  withoutMessageSetMember,
} from "@/lib/chat/selection/message-set-reference"
import type {
  ContextSelectionRef,
  EntitySelectionRef,
} from "@cognia/plugin-contract/types/artifact/artifact"
import { useComposerSessionId } from "./composer-session-context"
import { ContextPreviewDialogContent, ContextPreviewDialogHeader } from "./context-preview-dialog"

/**
 * A message reference rebuilt at the span it actually reaches, with the version
 * of exactly those turns, read with the body.
 */
function widenedSelection(sel: EntitySelectionRef, read: MessageReference): EntitySelectionRef {
  const { stale: _stale, span: _span, ...rest } = sel
  return {
    ...rest,
    snapshot: entitySnapshotBody("message", read.text),
    fingerprint: read.fingerprint,
    capturedAt: Date.now(),
    ...(read.span.before > 0 || read.span.after > 0 ? { span: read.span } : {}),
  }
}

/**
 * A refresh that could only read a copy unable to vouch for the record (the
 * host unreachable from a paired device, say) must not replace a chip that was
 * checked against it: the person would lose a verified body for an unknown one.
 */
function losesVerification(was: EntitySelectionRef, next: EntitySelectionRef): boolean {
  return was.fingerprint !== undefined && next.fingerprint === undefined
}

export interface ArtifactSelectionChipsProps {
  /** Render bare (no padded container) for composition inside ContextChipBar. */
  bare?: boolean
}

const KIND_ICONS = {
  artifact: FileDiff,
  file: FileCodeIcon,
  comment: MessageSquareIcon,
  web: GlobeIcon,
  external: ScanTextIcon,
  desktopElement: CrosshairIcon,
  plugin: PuzzleIcon,
  entity: DatabaseIcon,
} as const

function SelectionPreviewActions({ title, body }: { title: string; body: string }) {
  const t = useTranslations("common")
  const tArtifact = useTranslations("artifacts")
  const { copied, copy } = useCopy()
  const copyLabel = t(copied ? "copied" : "copy")
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copyLabel}
        title={copyLabel}
        onClick={() => void copy(body)}
      >
        <CopyFeedbackIcon copied={copied} size={14} />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={tArtifact("download")}
        title={tArtifact("download")}
        onClick={() =>
          void downloadFile(`${title.replace(/\.+$/, "")}.txt`, body, "text/plain;charset=utf-8")
        }
      >
        <DownloadIcon className="size-4" />
      </Button>
    </>
  )
}

export function ArtifactSelectionChips({ bare = false }: ArtifactSelectionChipsProps = {}) {
  const t = useTranslations("artifacts.review")
  // The `@memory:` / `@issue:` / … nouns live with the picker's own copy, not
  // with the review panel's — one catalogue per vocabulary.
  const tEntity = useTranslations("chat.composer.popover.entityKinds")
  const format = useFormatter()
  const composerSessionId = useComposerSessionId()
  // This pane's conversation, matching the `remove` / `promote` writes below —
  // and `remove` takes an INDEX, so reading a different slice than the one
  // being written would drop whichever selection happened to sit at that index.
  const selections = useComposerContextSelections(composerSessionId)
  const remove = useChatStore((s) => s.removeContextSelection)
  const promote = useChatStore((s) => s.promoteContextSelection)
  const [previewIdentity, setPreviewIdentity] = useState<string | null>(null)
  // Chips whose last check could not say whether they are current. Kept here,
  // not on the selection: it describes the last attempt, not the snapshot.
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(() => new Set())
  const previewTitleRef = useRef<HTMLHeadingElement>(null)
  const previewTriggerRef = useRef<HTMLButtonElement>(null)
  const preview = selections.find((sel) => contextSelectionIdentity(sel) === previewIdentity)
  const previewBody = unwrapUntrustedContent(preview?.snapshot ?? "")

  // Every rebuild below reads across an await, and the chips can be removed,
  // reordered or re-picked while it does. So each result is written back to the
  // exact chip it was computed from — the object read before the await — and
  // dropped when that chip is no longer staged. Writing it back by position
  // used to replace whichever chip had slid into the slot.
  const replace = useCallback(
    (expected: ContextSelectionRef, next: ContextSelectionRef | null): boolean =>
      useChatStore.getState().replaceContextSelection(expected, next, composerSessionId),
    [composerSessionId]
  )

  // Re-check on mount and whenever the window regains focus. Those are the two
  // moments a chip can have gone stale without this pane hearing about it: the
  // record was edited in another window, or on another surface of this one.
  useEffect(() => {
    let cancelled = false
    const check = () => {
      const current = useChatStore.getState()
      const staged = selectComposerContextSelections(current, composerSessionId)
      if (staged.length === 0) return
      // `.catch` and not a bare `void`: this runs on every focus, and a failed
      // read must leave the chips exactly as they are rather than take the bar
      // down with an unhandled rejection.
      refreshSelectionFreshness(staged)
        .then((pass) => {
          if (cancelled) return
          setUnchecked(new Set(pass.unchecked.map(contextSelectionIdentity)))
          if (!pass.changed) return
          pass.selections.forEach((selection, index) => {
            const was = staged[index]!
            if (selection === was) return
            // A chip removed, re-picked or rebuilt meanwhile keeps what it is.
            if (!useChatStore.getState().replaceContextSelection(was, selection, composerSessionId))
              return
            // The badge is a render product, so the event fires where the flag
            // is WRITTEN — once per stale transition, not once per render.
            if (
              selection.kind === "entity" &&
              selection.stale &&
              !(was.kind === "entity" && was.stale)
            ) {
              void trackEvent("chat.reference.stale_shown", {
                entityKind: selection.entityKind,
              })
            }
          })
        })
        .catch(() => undefined)
    }
    check()
    window.addEventListener("focus", check)
    return () => {
      cancelled = true
      window.removeEventListener("focus", check)
    }
  }, [composerSessionId])

  // A chip a refresh just read again is known again exactly when it now has a
  // version: one read from an unverifiable copy is still unknown.
  const settleChecked = useCallback((next: ContextSelectionRef) => {
    const identity = contextSelectionIdentity(next)
    setUnchecked((current) => {
      const known = next.kind !== "entity" || next.fingerprint !== undefined
      if (known === !current.has(identity)) return current
      const updated = new Set(current)
      if (known) updated.delete(identity)
      else updated.add(identity)
      return updated
    })
  }, [])

  const refresh = useCallback(
    async (sel: ContextSelectionRef) => {
      if (sel.kind !== "entity") return
      // Several whole messages: every one is read again. Refreshing through the
      // message source would read only the first and quietly drop the rest.
      if (isMessageSetReference(sel)) {
        try {
          const { selection: next, skipped } = await rebuildMessageSetReference(sel)
          if (!next) {
            toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
            return
          }
          if (losesVerification(sel, next)) {
            toast.error(t("selectionRefreshUnverified", { title: sel.title }))
            return
          }
          if (replace(sel, next)) settleChecked(next)
          // The chip now holds fewer messages than it showed: say so, or the
          // person sends it believing every one is still in it.
          if (skipped.length > 0)
            toast.info(t("selectionRefreshDropped", { title: sel.title, count: skipped.length }))
        } catch {
          toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
        }
        return
      }
      // An excerpt is a part of a message the user chose. Re-reading the message
      // would replace that part with the whole; the refresh asks whether the
      // message still says what was selected instead.
      const { excerpt } = sel
      if (excerpt) {
        try {
          const outcome = await refreshMessageExcerpt({ ...sel, excerpt })
          if (outcome.kind === "current") {
            if (losesVerification(sel, outcome.selection))
              toast.error(t("selectionRefreshUnverified", { title: sel.title }))
            else if (replace(sel, outcome.selection)) settleChecked(outcome.selection)
          } else if (outcome.kind === "changed") toast.error(t("selectionExcerptChanged"))
          else toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
        } catch {
          toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
        }
        return
      }
      // A widened message reference is re-read AT its span, body and version
      // of the same turns together. `source.snapshot` knows nothing about
      // spans, so refreshing through it silently narrowed the body back to one
      // message while the chip kept saying "N turns".
      if (isWidenedMessageReference(sel)) {
        const parsed = parseMessageRefId(sel.entityId)
        try {
          const read = parsed ? await readMessageReference({ ...parsed, span: sel.span }) : null
          if (!read) {
            toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
            return
          }
          const next = widenedSelection(sel, read)
          if (replace(sel, next)) settleChecked(next)
        } catch {
          toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
        }
        return
      }
      const source = getEntityMentionSource(sel.entityKind)
      if (!source) return
      const candidate = {
        entityKind: sel.entityKind,
        id: sel.entityId,
        title: sel.title,
        searchText: "",
        ...(sel.subtitle ? { subtitle: sel.subtitle } : {}),
        ...(sel.href ? { href: sel.href } : {}),
        ...(sel.sourceSessionId ? { sourceSessionId: sel.sourceSessionId } : {}),
      }
      try {
        const { body, fingerprint } = await captureEntitySnapshot(source, candidate)
        // Gone, not merely changed. Leaving the old body in place and saying so
        // beats replacing it with nothing.
        if (!body?.trim()) {
          toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
          return
        }
        const next: EntitySelectionRef = {
          ...entitySelectionFrom(candidate, body, { fingerprint }),
          // The user's own annotation survives a refresh: it is not a
          // property of the source.
          comment: sel.comment,
        }
        if (losesVerification(sel, next)) {
          toast.error(t("selectionRefreshUnverified", { title: sel.title }))
          return
        }
        if (replace(sel, next)) settleChecked(next)
      } catch {
        toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
      }
    },
    [replace, settleChecked, t]
  )

  /**
   * Take one message out of a combined reference. The others keep exactly the
   * text they were staged with — taking one out is not a refresh — and the
   * chip's staleness is checked again for what is left; it goes when nothing is.
   */
  const removeMember = useCallback(
    async (sel: ContextSelectionRef, memberId: string) => {
      if (sel.kind !== "entity") return
      let next: EntitySelectionRef | null
      try {
        next = withoutMessageSetMember(sel, memberId)
      } catch {
        toast.error(t("selectionRefreshUnavailable", { title: sel.title }))
        return
      }
      if (!replace(sel, next) || !next) return
      const kept = next
      void refreshSelectionFreshness([kept])
        .then((pass) => {
          if (pass.changed) replace(kept, pass.selections[0]!)
        })
        .catch(() => undefined)
    },
    [replace, t]
  )

  const widen = useCallback(
    async (sel: ContextSelectionRef) => {
      if (sel.kind !== "entity" || sel.entityKind !== "message") return
      const parsed = parseMessageRefId(sel.entityId)
      if (!parsed) return
      const current = sel.span ?? NO_SPAN
      // One step widens BOTH sides. A reference is to an exchange, and a
      // one-sided stepper would need two controls on a chip that has room for
      // one — the asymmetric case is served by picking a different anchor.
      const next = clampSpan({ before: current.before + 1, after: current.after + 1 })
      if (next.before === current.before && next.after === current.after) return
      const read = await readMessageReference({ ...parsed, span: next }).catch(() => null)
      // The anchor was deleted between the pick and the widen. Saying so beats
      // leaving a chip that silently kept its old, narrower body while claiming
      // a wider span.
      if (!read) {
        toast.error(t("selectionSpanUnavailable"))
        return
      }
      // Nothing more could join: the conversation ends there, or the next turn
      // does not fit the reference. The chip counts the turns it holds, so it
      // stays as it is and says why.
      if (read.span.before === current.before && read.span.after === current.after) {
        toast.info(t("selectionSpanLimit"))
        return
      }
      replace(sel, widenedSelection(sel, read))
    },
    [replace, t]
  )

  if (selections.length === 0) return null

  /** When an entity snapshot was taken, as the person reads a time. */
  function capturedAtOf(sel: EntitySelectionRef): string {
    return format.dateTime(new Date(sel.capturedAt), { dateStyle: "medium", timeStyle: "short" })
  }

  function labelFor(sel: ContextSelectionRef): string {
    switch (sel.kind) {
      case "artifact": {
        // A whole-artifact reference (the dock tab's "reference in chat") is
        // staged as lines 1..N of the snapshot, which rendered as a line range
        // and read like a hand-picked excerpt. Derived from the snapshot rather
        // than a flag, so a selection that happens to cover everything reads the
        // same way — which is what it is.
        const whole =
          sel.range.startLine === 1 && sel.range.endLine >= sel.snapshot.split("\n").length
        return whole
          ? t("selectionChipWholeLabel", { title: sel.title })
          : t("selectionChipLabel", {
              title: sel.title,
              start: sel.range.startLine,
              end: sel.range.endLine,
            })
      }
      case "file":
        return sel.range
          ? t("selectionChipLabel", {
              title: sel.relPath,
              start: sel.range.startLine,
              end: sel.range.endLine,
            })
          : t("selectionChipFileLabel", { path: sel.relPath })
      case "comment":
        return t("selectionChipCommentLabel", { title: sel.title })
      case "web":
        return t("selectionChipWebLabel", { title: sel.title })
      case "external":
        if (sel.generated) {
          return t("selectionChipExternalGeneratedLabel", {
            by: sel.generated.by,
            title: sel.sourceTitle ?? sel.sourceApp,
          })
        }
        if (sel.origin === "clipboard") {
          return t(
            sel.truncated
              ? "selectionChipExternalClipboardTruncatedLabel"
              : "selectionChipExternalClipboardLabel"
          )
        }
        if (sel.truncated) {
          return t("selectionChipExternalTruncatedLabel", {
            app: sel.sourceApp,
            title: sel.sourceTitle ?? sel.title,
          })
        }
        return sel.sourceTitle
          ? t("selectionChipExternalLabel", {
              app: sel.sourceApp,
              title: sel.sourceTitle,
            })
          : t("selectionChipExternalAppLabel", { app: sel.sourceApp })
      case "desktopElement":
        return sel.reference.isWindow
          ? t("selectionChipDesktopWindowLabel", { title: sel.title })
          : t("selectionChipDesktopElementLabel", { title: sel.title })
      case "plugin":
        return t("selectionChipPluginLabel", {
          source: sel.sourceLabel,
          title: sel.title,
        })
      case "entity": {
        // What was selected, and what the body is: the selection itself or text
        // generated from it. A chip that just said "message" would hide both.
        if (sel.excerpt) {
          const across = sel.members && sel.members.length > 1 ? sel.members.length : 0
          return across
            ? t("selectionChipExcerptAcrossLabel", {
                derivation: sel.excerpt.derivation,
                title: sel.title,
                count: across,
              })
            : t("selectionChipExcerptLabel", {
                derivation: sel.excerpt.derivation,
                title: sel.title,
              })
        }
        // Several whole messages, counted: the title is only the first one's.
        if (isMessageSetReference(sel)) {
          return t("selectionChipMessagesLabel", {
            count: sel.members?.length ?? 0,
            title: sel.title,
          })
        }
        // A widened `@msg:` reference is no longer "a message" — it carries the
        // turns around it, and a chip that still said "message" would understate
        // what is about to be sent.
        const span = sel.span
        if (sel.entityKind === "message" && span && (span.before > 0 || span.after > 0)) {
          return t("selectionChipMessageSpanLabel", {
            title: sel.title,
            count: span.before + span.after + 1,
          })
        }
        // The kind noun is localized (`tEntity`), the record title is not —
        // it is the user's own text and must read back exactly as they saw it
        // in the picker.
        return t("selectionChipEntityLabel", {
          kind: tEntity(sel.entityKind),
          title: sel.title,
        })
      }
    }
  }

  // The badge disambiguates WHICH ARTIFACT receives the proposal, so it earns
  // its place only when more than one artifact is staged. One artifact beside
  // three files is unambiguous — the badge would just be noise.
  const artifactCount = selections.filter((sel) => sel.kind === "artifact").length
  const showEditTarget = artifactCount > 1
  const targetIndex = selections.findIndex((sel) => sel.kind === "artifact")

  const chips = (
    <>
      {selections.map((sel, index) => {
        const label = labelFor(sel)
        const isTarget = index === targetIndex
        const Icon = KIND_ICONS[sel.kind]
        const canPromote = showEditTarget && sel.kind === "artifact" && !isTarget
        // Only a message reference has neighbours to reach for, and only until
        // the span hits its ceiling — past that the control would promise a
        // widening that `clampSpan` refuses.
        // Recorded on the selection by the freshness pass above, not computed
        // here: the check is asynchronous and this render is not.
        const isStale = sel.kind === "entity" && Boolean(sel.stale)
        // Neither stale nor known to be current: the chip has no version to
        // compare, or its last check could not run. Said, so it does not pass
        // for a copy that was checked.
        const isUnverified =
          !isStale &&
          sel.kind === "entity" &&
          (sel.fingerprint === undefined || unchecked.has(contextSelectionIdentity(sel)))
        // An excerpt is text inside a message, and a span counts whole turns.
        // A combined reference has no one anchor to widen around.
        const isMessageSet = isMessageSetReference(sel)
        const canWiden =
          sel.kind === "entity" &&
          sel.entityKind === "message" &&
          !sel.excerpt &&
          !isMessageSet &&
          (sel.span?.before ?? 0) < MAX_MESSAGE_SPAN
        return (
          <div
            key={contextSelectionIdentity(sel)}
            data-testid="artifact-selection-chip"
            data-selection-kind={sel.kind}
            data-edit-target={showEditTarget && isTarget ? "true" : undefined}
            className={cn(
              "group relative flex h-14 w-[13.5rem] max-w-full items-center gap-1.5 rounded-xl border border-transparent bg-card shadow-(--card-shadow) py-1.5 pr-7 pl-1.5 text-xs hover:border-foreground/20",
              showEditTarget && isTarget && "border-primary/50"
            )}
            title={
              isStale
                ? t("selectionStaleHint")
                : isUnverified && sel.kind === "entity"
                  ? t("selectionUnverifiedHint", { time: capturedAtOf(sel) })
                  : sel.comment || label
            }
            data-stale={isStale ? "true" : undefined}
            data-unverified={isUnverified ? "true" : undefined}
          >
            <FileTypeBadge
              path={sel.kind === "file" ? sel.relPath : sel.kind === "artifact" ? sel.title : ""}
              icon={
                sel.kind === "file" ? undefined : (
                  <Icon className="size-[18px] text-muted-foreground" />
                )
              }
              className="size-9"
            />
            {canPromote ? (
              <button
                type="button"
                data-testid="artifact-selection-promote"
                aria-label={t("promoteSelectionAria", { title: sel.title })}
                onClick={() => promote(index, composerSessionId)}
                className="max-w-[min(280px,calc(100vw-6rem))] truncate hover:underline"
              >
                {label}
              </button>
            ) : (
              <button
                type="button"
                aria-label={t("previewSelectionAria", { title: sel.title })}
                onClick={(event) => {
                  previewTriggerRef.current = event.currentTarget
                  setPreviewIdentity(contextSelectionIdentity(sel))
                }}
                className="min-w-0 max-w-[min(280px,calc(100vw-6rem))] truncate text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {label}
              </button>
            )}
            {isUnverified ? (
              <Badge
                variant="outline"
                data-testid="context-selection-unverified"
                className="shrink-0 px-1 text-2xs text-muted-foreground"
              >
                {t("selectionUnverifiedBadge")}
              </Badge>
            ) : null}
            {isStale || isUnverified ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="context-selection-refresh"
                aria-label={t("refreshSelectionAria", { title: sel.title })}
                title={t(isStale ? "refreshSelectionHint" : "recheckSelectionHint")}
                onClick={() => void refresh(sel)}
                className={cn(
                  "size-5 opacity-80 transition-opacity hover:opacity-100",
                  isStale && "text-warning-ink"
                )}
              >
                <RefreshCwIcon className="size-3" />
              </Button>
            ) : null}
            {isMessageSet && sel.kind === "entity" ? (
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="context-selection-members"
                    aria-label={t("selectionMembersAria", { title: label })}
                    title={t("selectionMembersHint")}
                    className="size-5 opacity-60 transition-opacity hover:opacity-100"
                  >
                    <ListIcon className="size-3" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  side="top"
                  align="start"
                  className="w-[min(92vw,320px)] p-1"
                  data-testid="context-selection-member-list"
                >
                  <ul className="max-h-64 overflow-y-auto">
                    {(sel.members ?? []).map((member) => (
                      <li
                        key={member.entityId}
                        className="flex items-center gap-1.5 rounded px-2 py-1 text-xs hover:bg-muted/60"
                      >
                        <span className="min-w-0 flex-1 truncate" title={member.title}>
                          {member.title}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t("selectionMemberRemoveAria", { title: member.title })}
                          onClick={() => void removeMember(sel, member.entityId)}
                          className="size-5 shrink-0 opacity-60 transition-opacity hover:opacity-100"
                        >
                          <XIcon className="size-3" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </PopoverContent>
              </Popover>
            ) : null}
            {canWiden ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="context-selection-widen"
                aria-label={t("widenSelectionAria", { title: sel.title })}
                title={t("widenSelectionHint")}
                onClick={() => void widen(sel)}
                className="size-5 opacity-60 transition-opacity hover:opacity-100"
              >
                <ChevronsUpDownIcon className="size-3" />
              </Button>
            ) : null}
            {showEditTarget && isTarget ? (
              <Badge
                variant="secondary"
                className="shrink-0 px-1 text-2xs"
                title={t("editTargetHint")}
              >
                {t("editTargetBadge")}
              </Badge>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("removeSelectionAria", { title: sel.title })}
              onClick={() => remove(index, composerSessionId)}
              className="absolute top-1 right-1 size-5 rounded-full bg-background/90 p-0 opacity-80 shadow-(--elevation-1) ring-1 ring-border/60 transition-opacity hover:opacity-100 [&>svg]:size-2.5"
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        )
      })}
    </>
  )

  return (
    <>
      {bare ? chips : <div className="flex flex-wrap gap-1.5 px-2 pt-2">{chips}</div>}
      <Dialog open={Boolean(preview)} onOpenChange={(open) => !open && setPreviewIdentity(null)}>
        <ContextPreviewDialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            previewTitleRef.current?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            previewTriggerRef.current?.focus({ preventScroll: true })
          }}
        >
          <ContextPreviewDialogHeader
            title={preview?.title}
            titleRef={previewTitleRef}
            description={
              preview
                ? preview.kind === "entity"
                  ? `${labelFor(preview)} · ${t("selectionCapturedAt", { time: capturedAtOf(preview) })}`
                  : labelFor(preview)
                : null
            }
            toolbarLabel={t("previewToolbarAria")}
          >
            {preview ? (
              <SelectionPreviewActions
                key={contextSelectionIdentity(preview)}
                title={preview.title}
                body={previewBody}
              />
            ) : null}
          </ContextPreviewDialogHeader>
          <ScrollArea className="min-h-0 min-w-0 flex-1">
            <div className="p-4">
              <pre className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                {previewBody}
              </pre>
              {preview?.comment ? (
                <p className="mt-3 text-sm text-muted-foreground">{preview.comment}</p>
              ) : null}
            </div>
          </ScrollArea>
        </ContextPreviewDialogContent>
      </Dialog>
    </>
  )
}
