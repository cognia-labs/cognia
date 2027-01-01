"use client"

/**
 * SourcesPart — collapsible Sources strip rendered under the assistant text.
 * Each item carries an `origin` badge so the user can tell at a glance whether
 * a hit came from Anthropic's Citations API, the Twin RAG store, a Twin style
 * sample, or a markdown footnote. Items with a `chunkRef` (twin-rag) get a
 * "View source" link that deep-links into the Twin workbench.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import Link from "next/link"
import {
  InlineCitation,
  InlineCitationCard,
  InlineCitationCardBody,
  InlineCitationCardTrigger,
  InlineCitationCarousel,
  InlineCitationCarouselContent,
  InlineCitationCarouselHeader,
  InlineCitationCarouselIndex,
  InlineCitationCarouselItem,
  InlineCitationCarouselNext,
  InlineCitationCarouselPrev,
  InlineCitationSource,
  InlineCitationText,
} from "@/components/ai-elements/inline-citation"
import { Sources, SourcesContent, SourcesTrigger } from "@/components/ai-elements/sources"
import { Badge } from "@/components/ui/badge"
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Textarea } from "@/components/ui/textarea"
import { useTouchShell } from "@/hooks/ui/use-pointer"
import { revealSessionPanel } from "@/lib/artifacts/reveal"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { ExternalLink } from "@/components/shared/external-link"
import { toast } from "sonner"
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  BookIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockAlertIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderGit2Icon,
  GlobeIcon,
  PencilIcon,
  SparklesIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react"
import { MAX_PREVIEW_CHARS } from "@/components/twin/source-content-preview"
import { TwinSourcePreviewDialog } from "@/components/twin/twin-source-preview-dialog"
import type { SourcesPart as SourcesPartType, SourcesPartItem } from "@/lib/chat/parts-extensions"

interface SourcesPartProps {
  part: SourcesPartType
  className?: string
  defaultOpen?: boolean
}

// Map the kebab-case `origin` discriminant to the camelCase `originLabel.*`
// i18n key suffix (next-intl translation key — `chat.sourcesPart.originLabel.*`).
const ORIGIN_LABEL_KEY: Record<SourcesPartItem["origin"], string> = {
  anthropic: "anthropic",
  "cognia-web": "cogniaWeb",
  "twin-rag": "twinRag",
  "twin-style": "twinStyle",
  "agent-knowledge-base": "agentKnowledgeBase",
  "project-knowledge": "projectKnowledge",
  "project-claim": "projectClaim",
  "project-history": "projectHistory",
  memory: "memory",
  footnote: "footnote",
}

/**
 * One grouped section per origin, in render order.
 *
 * A TABLE, not another `<section>` block. The five hand-written blocks this
 * replaced were near-identical, and the partition beside them was a matching
 * if-else chain — so every new origin meant editing two parallel lists and
 * pasting a sixth copy of the same markup. `data-testid` was already systematic
 * (`sources-part-section-<origin>`), which is what makes the table a drop-in.
 *
 * Order mirrors the system prompt: personal facts, then what was mined about the
 * workspace, then what was searched for, then retrieved documents.
 */
const ORIGIN_SECTIONS: ReadonlyArray<{
  origin: SourcesPartItem["origin"]
  headerKey: string
}> = [
  { origin: "twin-rag", headerKey: "retrievedChunksHeader" },
  { origin: "twin-style", headerKey: "styleSamplesHeader" },
  { origin: "memory", headerKey: "recalledMemoriesHeader" },
  { origin: "project-claim", headerKey: "projectClaimsHeader" },
  { origin: "project-history", headerKey: "projectHistoryHeader" },
  { origin: "agent-knowledge-base", headerKey: "agentKnowledgeHeader" },
  { origin: "project-knowledge", headerKey: "projectKnowledgeHeader" },
]

// Origins that are "retrieval feedback" worth auto-expanding when they're the
// only thing shown — i.e. everything that gets its own grouped section.
const AUTO_OPEN_ORIGINS: SourcesPartItem["origin"][] = ORIGIN_SECTIONS.map(
  (section) => section.origin
)

function isOnlyRetrieval(sources: SourcesPartItem[]): boolean {
  return sources.length > 0 && sources.every((s) => AUTO_OPEN_ORIGINS.includes(s.origin))
}

interface OriginSection {
  origin: SourcesPartItem["origin"]
  headerKey: string
  items: SourcesPartItem[]
}

function partition(sources: SourcesPartItem[]): {
  sections: OriginSection[]
  other: SourcesPartItem[]
} {
  const byOrigin = new Map<SourcesPartItem["origin"], SourcesPartItem[]>()
  const other: SourcesPartItem[] = []
  const grouped = new Set(AUTO_OPEN_ORIGINS)
  for (const source of sources) {
    if (!grouped.has(source.origin)) {
      other.push(source)
      continue
    }
    const bucket = byOrigin.get(source.origin)
    if (bucket) bucket.push(source)
    else byOrigin.set(source.origin, [source])
  }
  const sections = ORIGIN_SECTIONS.flatMap((spec) => {
    const items = byOrigin.get(spec.origin)
    return items && items.length > 0 ? [{ ...spec, items }] : []
  })
  return { sections, other }
}

export function SourcesPart({ part, className, defaultOpen }: SourcesPartProps) {
  const t = useTranslations("chat.sourcesPart")
  const tMemory = useTranslations("chat.memoryChips")
  // Both the retrieval-only check (a `.every` pass) and the partition (an O(n)
  // bucketing that allocates four arrays) only depend on the sources array;
  // memoize them so unrelated parent re-renders don't repeat the work.
  const isRetrievalOnly = useMemo(() => isOnlyRetrieval(part.sources ?? []), [part.sources])
  const buckets = useMemo(() => partition(part.sources ?? []), [part.sources])
  const hasSources = Boolean(part.sources && part.sources.length > 0)
  // A degraded turn must still render — the warning is the point — even when
  // retrieval came back empty.
  const notices = [
    part.twinDegraded ? { id: "sources-part-degraded", text: t("degradedNotice") } : null,
    part.memoryDegraded
      ? { id: "sources-part-memory-degraded", text: tMemory("degradedNotice") }
      : null,
  ].filter((notice) => notice !== null)
  if (!hasSources && notices.length === 0) return null

  const degradedNotice = notices.map((notice) => (
    <div
      key={notice.id}
      data-testid={notice.id}
      role="status"
      className="not-prose my-2 flex items-start gap-1.5 text-xs text-warning-ink"
    >
      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{notice.text}</span>
    </div>
  ))

  // Degraded with no retrieved sources → the notice is all there is to show.
  if (!hasSources) return <>{degradedNotice}</>

  // Default-open when the only sources are twin-* so the user discovers the
  // retrieval feedback without an extra click. Explicit prop wins.
  const open = defaultOpen ?? isRetrievalOnly
  const { sections, other } = buckets

  return (
    <>
      {degradedNotice}
      <Sources
        data-testid="sources-part"
        className={cn("not-prose my-2 text-primary text-xs", className)}
        defaultOpen={open}
      >
        <SourcesTrigger
          count={part.sources.length}
          className="group flex items-center gap-2 rounded-sm transition-colors hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          data-testid="sources-part-trigger"
        >
          <p className="font-medium">{t("usedSources", { count: part.sources.length })}</p>
          <ChevronDownIcon className="h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
        </SourcesTrigger>
        <SourcesContent
          className={cn(
            "mt-3 flex w-fit flex-col gap-3",
            "data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-top-2 data-[state=open]:slide-in-from-top-2 outline-none data-[state=closed]:animate-out data-[state=open]:animate-in"
          )}
        >
          {sections.map((section) => (
            <section
              key={section.origin}
              className="flex flex-col gap-2"
              data-testid={`sources-part-section-${section.origin}`}
            >
              <h4 className="text-[11px] font-medium text-muted-foreground">
                {t(section.headerKey, { count: section.items.length })}
              </h4>
              <div className="flex flex-col gap-1">
                {section.items.map((source) => (
                  <SourceRow key={source.id} source={source} />
                ))}
              </div>
            </section>
          ))}
          {other.length > 0 && (
            <section className="flex flex-col gap-1" data-testid="sources-part-section-other">
              <WebCitations sources={other} />
              {other.map((s) => (
                <SourceRow key={s.id} source={s} />
              ))}
            </section>
          )}
        </SourcesContent>
      </Sources>
    </>
  )
}

// Only absolute http(s) URLs are safe to feed the citation trigger, which
// constructs `new URL(...)` to show the hostname.
const ABSOLUTE_URL_RE = /^https?:\/\//i

// Summarize the web/footnote sources (those carrying a URL) as a single
// inline-citation badge whose hover-card flips through each source's
// title/url/snippet. Additive to the per-source rows below — nothing renders
// when none of the "other" sources have a usable URL (e.g. plain footnotes).
const WebCitations = memo(function WebCitations({ sources }: { sources: SourcesPartItem[] }) {
  const t = useTranslations("chat.sourcesPart")
  const webSources = useMemo(
    () => sources.filter((s) => s.url && ABSOLUTE_URL_RE.test(s.url)),
    [sources]
  )
  if (webSources.length === 0) return null
  const urls = webSources.map((s) => s.url as string)

  return (
    <InlineCitation className="mb-1" data-testid="sources-part-inline-citation">
      <InlineCitationText className="text-[11px] font-medium text-muted-foreground">
        {t("citationsLabel", { count: webSources.length })}
      </InlineCitationText>
      <InlineCitationCard>
        <InlineCitationCardTrigger sources={urls} />
        <InlineCitationCardBody>
          <InlineCitationCarousel>
            <InlineCitationCarouselHeader>
              <InlineCitationCarouselPrev />
              <InlineCitationCarouselNext />
              <InlineCitationCarouselIndex />
            </InlineCitationCarouselHeader>
            <InlineCitationCarouselContent>
              {webSources.map((s) => (
                <InlineCitationCarouselItem key={s.id}>
                  <InlineCitationSource title={s.title} url={s.url} description={s.snippet} />
                </InlineCitationCarouselItem>
              ))}
            </InlineCitationCarouselContent>
          </InlineCitationCarousel>
        </InlineCitationCardBody>
      </InlineCitationCard>
    </InlineCitation>
  )
})

/**
 * Jump into the conversation a project source came from.
 *
 * A `<button>`, not a `<Link>`. `buildSessionHref` produces a query-param URL,
 * and under the static export a `Link` to it is a full page navigation — which
 * would throw away the point of an in-app jump.
 *
 * The `false` return is handled rather than swallowed: `jumpToSessionMessage`
 * answers false for a deleted session, a compacted-away message, or a user who
 * navigated during the wait. Ignoring it leaves a button that silently does
 * nothing, which reads as broken rather than as "that turn is gone".
 */
const JumpToSourceButton = memo(function JumpToSourceButton({
  messageRef,
  onNavigate,
}: {
  messageRef: NonNullable<SourcesPartItem["messageRef"]>
  onNavigate?: () => void
}) {
  const t = useTranslations("chat.sourcesPart")
  return (
    <button
      type="button"
      className="text-2xs text-muted-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 rounded-sm"
      data-testid="sources-part-jump"
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onNavigate?.()
        void import("@/lib/chat/cross-session-jump")
          .then(({ jumpToSessionMessage }) =>
            jumpToSessionMessage(messageRef.sessionId, messageRef.messageId, { align: "center" })
          )
          .then((landed) => {
            if (!landed) toast.error(t("jumpMissing"))
          })
          .catch(() => toast.error(t("jumpMissing")))
      }}
    >
      {t("viewInChat")}
    </button>
  )
})

/**
 * Vote on a memory the assistant just recalled.
 *
 * The three verdicts are deliberately not two. "Wrong" and "outdated" are
 * different statements — one says the memory does not apply here, the other
 * says it stopped being true — and only the second is a fact about the memory
 * itself. Collapsing them would either mark good memories stale or leave no way
 * to say a memory has expired.
 *
 * None of them removes the memory from recall. That is what makes a mis-click
 * survivable on a control with no undo: a vote moves ranking, and the two
 * destructive intents (correct it, archive it) keep their own confirmed entry
 * points in `/memory`.
 *
 * Local `voted` state, not a store read: the row is a snapshot of one turn, and
 * subscribing every chip to the memory table would turn a strip of citations
 * into a live query per source.
 */
const RETRIEVAL_FEEDBACK_OPTIONS = [
  {
    verdict: "helpful",
    labelKey: "feedbackHelpful",
    shortKey: "feedbackHelpfulShort",
    Icon: ThumbsUpIcon,
  },
  {
    verdict: "wrong",
    labelKey: "feedbackWrong",
    shortKey: "feedbackWrongShort",
    Icon: ThumbsDownIcon,
  },
  {
    verdict: "outdated",
    labelKey: "feedbackOutdated",
    shortKey: "feedbackOutdatedShort",
    Icon: ClockAlertIcon,
  },
] as const

const MemoryFeedbackButtons = memo(function MemoryFeedbackButtons({
  memoryId,
  labeled = false,
}: {
  memoryId: string
  labeled?: boolean
}) {
  const t = useTranslations("chat.sourcesPart")
  const [voted, setVoted] = useState<string | null>(null)

  const vote = useCallback(
    (verdict: (typeof RETRIEVAL_FEEDBACK_OPTIONS)[number]["verdict"]) => {
      setVoted(verdict)
      void import("@/lib/memory/control-plane/routed-manage")
        .then(({ runMemoryCommand }) =>
          runMemoryCommand({ kind: "retrieval-feedback", id: memoryId, verdict })
        )
        .then((result) => {
          if (result.ok) toast.success(t("feedbackRecorded"))
          else {
            setVoted(null)
            toast.error(t("feedbackFailed"))
          }
        })
        .catch(() => {
          setVoted(null)
          toast.error(t("feedbackFailed"))
        })
    },
    [memoryId, t]
  )

  return (
    <span
      className={cn("flex shrink-0 items-center", labeled ? "gap-1.5" : "gap-0.5")}
      data-testid="sources-part-feedback"
    >
      {RETRIEVAL_FEEDBACK_OPTIONS.map(({ verdict, labelKey, shortKey, Icon }) => (
        <button
          key={verdict}
          type="button"
          disabled={voted !== null}
          aria-pressed={voted === verdict}
          title={t(labelKey)}
          aria-label={t(labelKey)}
          data-testid={`sources-part-feedback-${verdict}`}
          className={cn(
            "inline-flex items-center gap-1 rounded-sm text-muted-foreground transition-colors",
            labeled ? "px-1.5 py-0.5 text-[11px] hover:bg-muted" : "p-0.5",
            "hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
            "disabled:pointer-events-none disabled:opacity-40",
            voted === verdict && "text-primary opacity-100"
          )}
          onClick={(event) => {
            // The row can be wrapped in a link (a web source) and always sits
            // inside a collapsible trigger's subtree; without this a vote also
            // navigates or folds the strip away.
            event.preventDefault()
            event.stopPropagation()
            vote(verdict)
          }}
        >
          <Icon className="size-3" aria-hidden="true" />
          {labeled ? <span>{t(shortKey)}</span> : null}
        </button>
      ))}
    </span>
  )
})

function originIcon(origin: SourcesPartItem["origin"]) {
  if (origin === "project-claim" || origin === "project-history") {
    return (
      <FolderGit2Icon
        className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
    )
  }
  if (origin === "twin-style") {
    return (
      <SparklesIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    )
  }
  if (origin === "memory") {
    return (
      <BrainIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    )
  }
  return <BookIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
}

function buildTwinDeepLink(ref: NonNullable<SourcesPartItem["chunkRef"]>): string {
  const params = new URLSearchParams({
    twinId: ref.twinId,
    tab: "sources",
    sourceId: ref.sourceId,
    chunkId: ref.chunkId,
  })
  return `/twin?${params.toString()}`
}

interface KnowledgePreviewState {
  title: string
  text: string
  textOffset: number
  historicalVersion: boolean
  location: {
    charStart: number
    charEnd: number
    pageNumber?: number
    pageEnd?: number
    lineStart?: number
    lineEnd?: number
  }
}

/** Re-authorize every click; persisted citation provenance never grants access. */
const KnowledgeSourceButton = memo(function KnowledgeSourceButton({
  reference,
  onPreview,
}: {
  reference: NonNullable<SourcesPartItem["knowledgeBaseRef"]>
  /** When hosted inside a Popover/Drawer, hoist preview state outside so the Dialog survives overlay dismissal. */
  onPreview?: (preview: KnowledgePreviewState) => void
}) {
  const t = useTranslations("chat.sourcesPart")
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<KnowledgePreviewState | null>(null)
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    []
  )
  const open = async () => {
    if (loading) return
    const current = ++request.current
    setLoading(true)
    try {
      const [{ createKnowledgeReader }, { RetrievalReadingError }] = await Promise.all([
        import("@/lib/knowledge-base/runtime/progressive-reading"),
        import("@cognia/rag/reading-errors"),
      ])
      const reader = createKnowledgeReader({
        knowledgeBaseIds: [reference.knowledgeBaseId],
        settings: {
          enabled: true,
          maxCalls: 4,
          maxReadChars: MAX_PREVIEW_CHARS,
          totalReadChars: MAX_PREVIEW_CHARS,
        },
      })
      const identity = {
        knowledgeBaseId: reference.knowledgeBaseId,
        sourceId: reference.sourceId,
        generationId: reference.generationId,
      }
      const location = await reader.locate({
        ...identity,
        chunkId:
          reference.charStart === undefined || reference.charEnd === undefined
            ? reference.chunkId
            : undefined,
        documentVersion: reference.documentVersion,
        sectionId: reference.sectionId,
        charStart: reference.charStart,
        charEnd: reference.charEnd,
        pageStart: reference.pageNumber,
        pageEnd: reference.pageEnd,
      })
      if (reference.documentVersion && reference.documentVersion !== location.documentVersion) {
        throw new RetrievalReadingError("revision_unavailable")
      }
      const start = Math.max(0, location.charStart - 1_000)
      const result = await reader.readRange({
        ...identity,
        generationId: location.generationId,
        documentVersion: reference.documentVersion,
        charStart: start,
        maxChars: MAX_PREVIEW_CHARS,
      })
      if (current !== request.current) return
      const nextPreview: KnowledgePreviewState = {
        title: result.title,
        text: result.text,
        textOffset: result.charStart,
        historicalVersion: result.versionStatus === "historical",
        location: {
          charStart: location.charStart,
          charEnd: Math.min(location.charEnd, result.charEnd),
          pageNumber: location.pageNumber ?? reference.pageNumber,
          pageEnd: reference.pageEnd,
          lineStart: reference.lineStart,
          lineEnd: reference.lineEnd,
        },
      }
      if (onPreview) onPreview(nextPreview)
      else setPreview(nextPreview)
    } catch (error) {
      if (current !== request.current) return
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined
      toast.error(
        t(
          code === "revision_unavailable" ||
            code === "revision_out_of_scope" ||
            code === "chunk_unavailable"
            ? "citationExpired"
            : code === "source_unavailable"
              ? "sourceUnavailable"
              : "sourceLoadFailed"
        )
      )
    } finally {
      if (current === request.current) setLoading(false)
    }
  }
  return (
    <>
      <button
        type="button"
        disabled={loading}
        aria-busy={loading}
        className="ml-auto rounded-sm text-2xs text-muted-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50"
        data-testid="sources-part-view-knowledge"
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void open()
        }}
      >
        {t(loading ? "sourceLoading" : "viewSource")}
      </button>
      {!onPreview && preview ? (
        <TwinSourcePreviewDialog
          source={{ title: preview.title, source: preview.text }}
          open
          onOpenChange={(isOpen) => {
            if (!isOpen) {
              request.current++
              setPreview(null)
            }
          }}
          location={preview.location}
          textOffset={preview.textOffset}
          historicalVersion={preview.historicalVersion}
        />
      ) : null}
    </>
  )
})

const SourceRow = memo(function SourceRow({
  source,
  variant = "inline",
  onPreviewKnowledge,
  onNavigate,
}: {
  source: SourcesPartItem
  variant?: "inline" | "compact"
  onPreviewKnowledge?: (preview: KnowledgePreviewState) => void
  onNavigate?: () => void
}) {
  const t = useTranslations("chat.sourcesPart")
  const compact = variant === "compact"
  const isMemoryOrigin = source.origin === "memory" || source.origin === "project-claim"
  const isScrubbedMemory = isMemoryOrigin && !source.title.trim() && !source.snippet
  const [editing, setEditing] = useState(false)
  const [editedText, setEditedText] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  // The stored memory the draft was made from. The source only carries an
  // excerpt from when the reply was written, which must never be saved back.
  const [base, setBase] = useState<{ text: string; version: number } | null>(null)
  const [changedText, setChangedText] = useState<string | null>(null)
  const [archived, setArchived] = useState(false)
  const [busy, setBusy] = useState(false)

  const displayTitle = editedText ?? source.title
  const hasInteractiveControls = Boolean(
    source.chunkRef ||
    source.knowledgeBaseRef ||
    source.messageRef ||
    (source.memoryRef && !isScrubbedMemory)
  )
  // Only wrap the entire row in `<ExternalLink>` when no nested buttons/links
  // exist inside the row; otherwise attach `<ExternalLink>` directly to the
  // title so HTML never nests interactive elements inside `<a>`.
  const wrapWholeRowInLink = Boolean(source.url && !hasInteractiveControls)
  const hostname = useMemo(() => {
    if (!source.url || !ABSOLUTE_URL_RE.test(source.url)) return null
    try {
      return new URL(source.url).hostname.replace(/^www\./, "")
    } catch {
      return null
    }
  }, [source.url])

  const closeEditor = () => {
    setEditing(false)
    setChangedText(null)
  }

  const loadMemory = async () => {
    const { getMemory } = await import("@/lib/db/memories")
    const memory = await getMemory(source.memoryRef!)
    return memory?.status === "active" ? memory : undefined
  }

  const toggleEditor = async () => {
    if (!source.memoryRef) return
    if (editing) {
      closeEditor()
      return
    }
    setBusy(true)
    try {
      const memory = await loadMemory()
      if (!memory) {
        toast.error(t("memoryGone"))
        return
      }
      setBase({ text: memory.text, version: memory.version })
      setDraft(memory.text)
      setChangedText(null)
      setEditing(true)
    } catch {
      toast.error(t("memoryLoadFailed"))
    } finally {
      setBusy(false)
    }
  }

  const saveEdit = async () => {
    if (!source.memoryRef || !base) return
    const next = draft.trim()
    if (!next || next === base.text) {
      closeEditor()
      return
    }
    setBusy(true)
    try {
      const { runMemoryCommand } = await import("@/lib/memory/control-plane/routed-manage")
      const result = await runMemoryCommand({
        kind: "update",
        id: source.memoryRef,
        expectedVersion: base.version,
        patch: { text: next },
      })
      if (result.ok) {
        setEditedText(next)
        closeEditor()
        toast.success(t("memorySaved"))
      } else if (result.reason === "version_conflict") {
        // Keep the draft and show what it would replace; saving again is then a
        // decision made knowing the current text.
        const memory = await loadMemory()
        if (!memory) {
          closeEditor()
          toast.error(t("memoryGone"))
          return
        }
        setBase({ text: memory.text, version: memory.version })
        setChangedText(memory.text)
      } else {
        toast.error(t("memorySaveFailed"))
      }
    } catch {
      toast.error(t("memorySaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const toggleArchive = async (nextArchived: boolean) => {
    if (!source.memoryRef) return
    setBusy(true)
    try {
      const { runMemoryCommand } = await import("@/lib/memory/control-plane/routed-manage")
      const result = await runMemoryCommand({
        kind: nextArchived ? "invalidate" : "restore",
        id: source.memoryRef,
      })
      if (result.ok) {
        setArchived(nextArchived)
        closeEditor()
        toast.success(t(nextArchived ? "memoryArchived" : "memoryRestored"))
      } else {
        toast.error(t(nextArchived ? "memoryArchiveFailed" : "memoryRestoreFailed"))
      }
    } catch {
      toast.error(t(nextArchived ? "memoryArchiveFailed" : "memoryRestoreFailed"))
    } finally {
      setBusy(false)
    }
  }

  const body = (
    <div
      className="flex w-full items-start gap-2"
      data-testid="sources-part-row"
      data-source-id={source.id}
    >
      {source.url ? (
        <ExternalLinkIcon
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      ) : (
        originIcon(source.origin)
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2">
          {isScrubbedMemory ? (
            <span
              className="truncate italic text-muted-foreground"
              data-testid="sources-part-memory-deleted"
            >
              {t("memoryDeleted")}
            </span>
          ) : source.url && !wrapWholeRowInLink ? (
            <ExternalLink
              href={source.url}
              preferEmbedded
              className={cn(
                "truncate font-medium underline-offset-2 hover:underline",
                archived && "line-through opacity-70"
              )}
            >
              {displayTitle}
            </ExternalLink>
          ) : (
            <span className={cn("truncate font-medium", archived && "line-through opacity-70")}>
              {displayTitle}
            </span>
          )}
          {compact ? (
            <span
              className="ml-auto shrink-0 text-[10.5px] text-muted-foreground"
              data-testid="sources-part-origin"
            >
              {hostname ?? t(`originLabel.${ORIGIN_LABEL_KEY[source.origin]}`)}
            </span>
          ) : (
            <>
              <Badge variant="secondary" className="text-2xs" data-testid="sources-part-origin">
                {t(`originLabel.${ORIGIN_LABEL_KEY[source.origin]}`)}
              </Badge>
              {archived && (
                <Badge variant="outline" className="text-2xs text-muted-foreground">
                  {t("memoryArchived")}
                </Badge>
              )}
              {typeof source.score === "number" && (
                <span className="text-2xs text-muted-foreground" data-testid="sources-part-score">
                  {source.score.toFixed(2)}
                </span>
              )}
            </>
          )}
          <div className={cn("flex shrink-0 items-center gap-1.5", !compact && "ml-auto")}>
            {source.chunkRef && (
              <Link
                href={buildTwinDeepLink(source.chunkRef)}
                className="text-2xs text-muted-foreground hover:text-primary"
                data-testid="sources-part-view-source"
                onClick={(event) => {
                  event.stopPropagation()
                  onNavigate?.()
                }}
              >
                {t("viewSource")}
              </Link>
            )}
            {source.knowledgeBaseRef && (
              <KnowledgeSourceButton
                reference={source.knowledgeBaseRef}
                onPreview={onPreviewKnowledge}
              />
            )}
            {source.messageRef && !source.chunkRef && !source.knowledgeBaseRef && (
              <JumpToSourceButton messageRef={source.messageRef} onNavigate={onNavigate} />
            )}
            {!compact && source.memoryRef && !isScrubbedMemory && (
              <span
                className="flex shrink-0 items-center gap-0.5"
                data-testid="sources-part-memory-actions"
              >
                {!archived && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      title={t("editMemory")}
                      aria-label={t("editMemory")}
                      data-testid="sources-part-memory-edit"
                      className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-40"
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        void toggleEditor()
                      }}
                    >
                      <PencilIcon className="size-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      title={t("archiveMemory")}
                      aria-label={t("archiveMemory")}
                      data-testid="sources-part-memory-archive"
                      className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-40"
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        void toggleArchive(true)
                      }}
                    >
                      <ArchiveIcon className="size-3" aria-hidden="true" />
                    </button>
                  </>
                )}
                {archived && (
                  <button
                    type="button"
                    disabled={busy}
                    title={t("undoArchiveMemory")}
                    aria-label={t("undoArchiveMemory")}
                    data-testid="sources-part-memory-restore"
                    className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-40"
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      void toggleArchive(false)
                    }}
                  >
                    <Undo2Icon className="size-3" aria-hidden="true" />
                  </button>
                )}
                <Link
                  href={`/memory?id=${encodeURIComponent(source.memoryRef)}`}
                  title={t("inspectMemory")}
                  aria-label={t("inspectMemory")}
                  data-testid="sources-part-memory-inspect"
                  className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                  onClick={(event) => event.stopPropagation()}
                >
                  <ExternalLinkIcon className="size-3" aria-hidden="true" />
                </Link>
              </span>
            )}
            {!compact && source.memoryRef && !isScrubbedMemory && !archived && (
              <MemoryFeedbackButtons memoryId={source.memoryRef} />
            )}
          </div>
        </div>
        {editing && source.memoryRef && (
          <div className="flex items-end gap-1" data-testid="sources-part-memory-editor">
            <Textarea
              value={draft}
              rows={1}
              aria-label={t("editMemoryLabel")}
              data-testid="sources-part-memory-edit-input"
              onChange={(event) => setDraft(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !isImeComposing(event)) {
                  if (busy || !draft.trim()) return
                  event.preventDefault()
                  event.stopPropagation()
                  void saveEdit()
                } else if (event.key === "Escape") {
                  event.preventDefault()
                  event.stopPropagation()
                  event.nativeEvent.stopImmediatePropagation()
                  closeEditor()
                }
              }}
              className="max-h-40 min-h-7 min-w-0 flex-1 px-1.5 py-1 text-xs md:text-xs"
            />
            <button
              type="button"
              disabled={busy || !draft.trim()}
              aria-label={t("editMemorySave")}
              data-testid="sources-part-memory-edit-save"
              className="rounded p-1 text-primary hover:bg-muted disabled:opacity-40"
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                void saveEdit()
              }}
            >
              <CheckIcon className="size-3" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={t("editMemoryCancel")}
              data-testid="sources-part-memory-edit-cancel"
              className="rounded p-1 text-muted-foreground hover:bg-muted"
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                closeEditor()
              }}
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}
        {editing && changedText !== null ? (
          <div
            role="status"
            className="rounded border border-border bg-muted/50 px-2 py-1 text-muted-foreground"
            data-testid="sources-part-memory-changed"
          >
            <p>{t("memoryChanged")}</p>
            <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-foreground">
              {changedText}
            </p>
            <p>{t("memoryChangedSaveAgain")}</p>
          </div>
        ) : null}
        {!isScrubbedMemory && (editedText ?? source.snippet) && (
          <span
            className={cn(
              "line-clamp-2 break-words text-muted-foreground",
              compact && "text-[11.5px] leading-snug",
              archived && "line-through opacity-70"
            )}
            data-testid="sources-part-snippet"
          >
            {editedText ?? source.snippet}
          </span>
        )}
        {compact && source.memoryRef && !isScrubbedMemory ? (
          <div
            className="mt-1 flex flex-wrap items-center gap-1.5"
            data-testid="sources-part-memory-actions"
          >
            {!archived ? <MemoryFeedbackButtons memoryId={source.memoryRef} labeled /> : null}
            {!archived ? (
              <button
                type="button"
                disabled={busy}
                title={t("archiveMemory")}
                aria-label={t("archiveMemory")}
                data-testid="sources-part-memory-archive"
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-primary disabled:opacity-40"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  void toggleArchive(true)
                }}
              >
                <span>{t("archiveShort")}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                title={t("undoArchiveMemory")}
                aria-label={t("undoArchiveMemory")}
                data-testid="sources-part-memory-restore"
                className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-primary disabled:opacity-40"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  void toggleArchive(false)
                }}
              >
                <span>{t("restoreShort")}</span>
              </button>
            )}
            {!archived ? (
              <button
                type="button"
                disabled={busy}
                title={t("editMemory")}
                aria-label={t("editMemory")}
                data-testid="sources-part-memory-edit"
                className="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-primary disabled:opacity-40"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  void toggleEditor()
                }}
              >
                <PencilIcon className="size-3" aria-hidden="true" />
              </button>
            ) : null}
            <Link
              href={`/memory?id=${encodeURIComponent(source.memoryRef)}`}
              title={t("inspectMemory")}
              aria-label={t("inspectMemory")}
              data-testid="sources-part-memory-inspect"
              className="ml-auto rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-primary"
              onClick={(event) => {
                event.stopPropagation()
                onNavigate?.()
              }}
            >
              <ExternalLinkIcon className="size-3" aria-hidden="true" />
            </Link>
          </div>
        ) : null}
      </div>
    </div>
  )

  if (wrapWholeRowInLink && source.url) {
    return (
      <ExternalLink
        className={cn(
          "block rounded-lg transition-colors hover:bg-muted/65 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
          compact ? "px-2 py-1.5" : "rounded px-1 py-0.5"
        )}
        href={source.url}
        preferEmbedded
      >
        {body}
      </ExternalLink>
    )
  }
  return (
    <div
      className={cn(
        compact
          ? "rounded-lg px-2 py-1.5 transition-colors hover:bg-muted/65"
          : "rounded px-1 py-0.5"
      )}
    >
      {body}
    </div>
  )
})

function stackedDotIcon(origin: SourcesPartItem["origin"]) {
  if (origin === "anthropic" || origin === "cognia-web") {
    return <GlobeIcon className="size-2.5" aria-hidden="true" />
  }
  if (origin === "memory") {
    return <BrainIcon className="size-2.5" aria-hidden="true" />
  }
  if (origin === "project-claim" || origin === "project-history") {
    return <FolderGit2Icon className="size-2.5" aria-hidden="true" />
  }
  return <FileTextIcon className="size-2.5" aria-hidden="true" />
}

export interface SourcesToolbarTriggerProps {
  parts: readonly SourcesPartType[]
  sessionId?: string | null
  className?: string
}

/**
 * Toolbar-integrated Sources trigger + fixed-header scrollable popover (`O8`).
 *
 * Lives directly inside the assistant message's action toolbar rather than
 * adding a standalone block beneath the reply. Reuses `SourceRow` (compact
 * variant, omitting raw vector scores and surfacing labeled memory feedback)
 * and `revealSessionPanel(sessionId, "session-sources")` for the panel link.
 */
export const SourcesToolbarTrigger = memo(function SourcesToolbarTrigger({
  parts,
  sessionId,
  className,
}: SourcesToolbarTriggerProps) {
  const t = useTranslations("chat.sourcesPart")
  const tMemory = useTranslations("chat.memoryChips")
  const touchShell = useTouchShell()
  const [open, setOpen] = useState(false)
  // Hoisted outside PopoverContent / DrawerContent so opening a Knowledge Base
  // preview dialog survives dismissing the parent overlay.
  const [knowledgePreview, setKnowledgePreview] = useState<KnowledgePreviewState | null>(null)

  const { items, twinDegraded, memoryDegraded, memoryBudget } = useMemo(() => {
    const seen = new Set<string>()
    const merged: SourcesPartItem[] = []
    let twinDeg = false
    let memDeg = false
    let budget: SourcesPartType["memoryBudget"]
    for (const part of parts) {
      if (part.twinDegraded) twinDeg = true
      if (part.memoryDegraded) memDeg = true
      if (part.memoryBudget) budget = part.memoryBudget
      for (const source of part.sources ?? []) {
        if (seen.has(source.id)) continue
        seen.add(source.id)
        merged.push(source)
      }
    }
    return {
      items: merged,
      twinDegraded: twinDeg,
      memoryDegraded: memDeg,
      memoryBudget: budget,
    }
  }, [parts])

  const dotOrigins = useMemo(() => {
    const unique: SourcesPartItem["origin"][] = []
    for (const item of items) {
      if (!unique.includes(item.origin)) unique.push(item.origin)
      if (unique.length >= 3) break
    }
    return unique
  }, [items])

  const handlePreviewKnowledge = useCallback((next: KnowledgePreviewState) => {
    setOpen(false)
    setKnowledgePreview(next)
  }, [])

  const handleNavigate = useCallback(() => {
    setOpen(false)
  }, [])

  if (items.length === 0 && !memoryDegraded) return null

  const hasWarning = twinDegraded || memoryDegraded
  const triggerLabel = t("toolbarTrigger", { count: items.length })
  const headerTitle = t("toolbarPopoverTitle", { count: items.length })

  const trigger = (
    <button
      type="button"
      aria-label={triggerLabel}
      data-testid="message-sources-toolbar-trigger"
      data-degraded={hasWarning || undefined}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors",
        "hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        open && "bg-muted/80 text-foreground",
        className
      )}
    >
      {dotOrigins.length > 0 ? (
        <span className="inline-flex items-center" aria-hidden="true">
          {dotOrigins.map((origin) => (
            <span
              key={origin}
              className="-ml-1 inline-flex size-3.5 items-center justify-center rounded-full border border-background bg-muted text-muted-foreground first:ml-0"
            >
              {stackedDotIcon(origin)}
            </span>
          ))}
        </span>
      ) : null}
      {hasWarning ? (
        <AlertTriangleIcon
          className="size-3 shrink-0 text-warning-ink"
          aria-hidden="true"
          data-testid="sources-toolbar-warning-icon"
        />
      ) : null}
      <span className="whitespace-nowrap">{triggerLabel}</span>
    </button>
  )

  const handleOpenPanel = () => {
    if (!sessionId) return
    setOpen(false)
    revealSessionPanel(sessionId, "session-sources")
  }

  const headerAction = sessionId ? (
    <button
      type="button"
      data-testid="sources-popover-open-panel"
      onClick={handleOpenPanel}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      <span>{t("openSourcesPanel")}</span>
      <ArrowUpRightIcon className="size-3" aria-hidden="true" />
    </button>
  ) : null

  const listContent = (
    <>
      {twinDegraded ? (
        <div
          data-testid="sources-part-degraded"
          role="status"
          className="mb-1 flex items-start gap-1.5 rounded-md bg-warning/10 px-2 py-1.5 text-xs text-warning-ink"
        >
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{t("degradedNotice")}</span>
        </div>
      ) : null}
      {items.map((source) => (
        <SourceRow
          key={source.id}
          source={source}
          variant="compact"
          onPreviewKnowledge={handlePreviewKnowledge}
          onNavigate={handleNavigate}
        />
      ))}
      {memoryBudget || memoryDegraded ? (
        <div
          data-testid="sources-popover-memory-meta"
          className="mt-1 space-y-0.5 border-t border-border/50 px-2 pt-1.5 text-[11px] text-muted-foreground"
        >
          {memoryBudget ? (
            <p>
              {tMemory("budgetLine", {
                used: memoryBudget.used,
                limit: memoryBudget.limit,
              })}
              {memoryBudget.truncated ? ` · ${tMemory("truncated")}` : null}
            </p>
          ) : null}
          {memoryDegraded ? (
            <p className="text-warning-ink" role="status" data-testid="sources-memory-degraded">
              {tMemory("degradedNotice")}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  )

  const hoistedPreviewDialog = knowledgePreview ? (
    <TwinSourcePreviewDialog
      source={{ title: knowledgePreview.title, source: knowledgePreview.text }}
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) setKnowledgePreview(null)
      }}
      location={knowledgePreview.location}
      textOffset={knowledgePreview.textOffset}
      historicalVersion={knowledgePreview.historicalVersion}
    />
  ) : null

  if (touchShell) {
    return (
      <>
        <Drawer open={open} onOpenChange={setOpen}>
          <DrawerTrigger asChild>{trigger}</DrawerTrigger>
          <DrawerContent aria-describedby={undefined}>
            <DrawerHeader
              className="flex shrink-0 flex-row items-center justify-between border-b pb-2.5"
              data-testid="sources-popover-header"
            >
              <DrawerTitle className="text-sm">{headerTitle}</DrawerTitle>
              {headerAction}
            </DrawerHeader>
            <div
              className="max-h-[60vh] space-y-1 overflow-y-auto px-3 pb-6 pt-2 text-xs"
              data-testid="sources-popover-body"
            >
              {listContent}
            </div>
          </DrawerContent>
        </Drawer>
        {hoistedPreviewDialog}
      </>
    )
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          onEscapeKeyDown={(event) => {
            if (event.target instanceof HTMLTextAreaElement) event.preventDefault()
          }}
          className="flex max-h-80 w-[356px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0 text-xs"
          data-testid="sources-popover"
        >
          <div
            className="flex shrink-0 items-center justify-between border-b border-border/60 bg-popover px-3 py-2"
            data-testid="sources-popover-header"
          >
            <span className="text-[11.5px] font-semibold text-muted-foreground">{headerTitle}</span>
            {headerAction}
          </div>
          <div
            className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5"
            data-testid="sources-popover-body"
          >
            {listContent}
          </div>
        </PopoverContent>
      </Popover>
      {hoistedPreviewDialog}
    </>
  )
})

export default SourcesPart
