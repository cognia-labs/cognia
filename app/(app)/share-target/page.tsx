"use client"

/**
 * Share-target receiver.
 *
 * Two paths reach this route:
 *   1. Android `<intent-filter ACTION_SEND>` (`mobile/android/.../AndroidManifest.xml`)
 *      → `MainActivity.rewriteShareIntent` converts the SEND intent into a
 *      `cognia://share?text=...&url=...` VIEW deeplink (Capacitor's `App`
 *      plugin only surfaces data-URI intents), which the boot provider
 *      already routes here via `appUrlOpen` / `getLaunchUrl`.
 *   2. iOS Share Extension (HITL — see `mobile/IOS_BOOTSTRAP.md`) — same
 *      deeplink shape after the extension hands off.
 *   3. Web Share Target (`navigator.share` reverse) — query params on
 *      direct navigation `/share-target?text=...`.
 *
 * Implementation is route-only — picks a session from the existing chat
 * sessions list and enqueues a `connector_send` outbound job carrying the
 * received text / url. No special inbox state.
 *
 * Every action is pinned to the account and Host active when the person
 * tapped it: creating a session, queueing the send and saving the draft all
 * check that scope, so a Host switch while the session is being created can
 * never queue the content to the new Host against the old Host's session.
 * A share carrying a `shareId` (Android) is queued once per share and marked
 * finished, so a recreated Activity replaying it does not offer it again.
 *
 * A share with files (`files=1`, F6) cannot be queued as text: the shell copied
 * the files under the share id (`lib/capacitor/share-intake.ts`), and this page
 * puts the text and the copies in the chosen conversation's draft, where the
 * composer's own attachment pipeline sends them. The copies are released only
 * once the draft holds them, so a process killed in between finds them again;
 * an account or Host switch writes nothing and keeps them for another try.
 */

import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import {
  ArrowLeftIcon,
  FilePlusIcon,
  InboxIcon,
  PaperclipIcon,
  PlusCircleIcon,
  SendIcon,
} from "lucide-react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"

const shareTargetLog = loggers.ui.child("share-target")

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent } from "@/components/ui/card"
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from "@/components/ui/empty"
import { Item, ItemGroup, ItemContent, ItemTitle, ItemActions } from "@/components/ui/item"
import { nanoid } from "nanoid"
import type { UIMessage } from "ai"
import { useKeyboardInsets } from "@/hooks/ui/use-keyboard-insets"
import { usePlatform } from "@/hooks/use-platform"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { hasWebCompanionTarget, isHostOutboundQueueEnabled } from "@/lib/platform/web-companion"
import { isPlaceholderRuntimeTargetId } from "@/lib/runtime/runtime-target"
import { useMobileRuntimeMode } from "@/lib/runtime/standalone-mode"
import { useChatStore } from "@/stores/chat"
import { markShareFinished, parseShareId } from "@/lib/capacitor/share-intent"
import {
  readSharedFile,
  releaseSharedFiles,
  takeSharedFiles,
  type SharedFile,
} from "@/lib/capacitor/share-intake"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
} from "@/lib/chat/attachments/prepare"
import { getDraft, setDraft, type DraftAttachmentMeta } from "@/lib/db/chat-drafts"
import { commitMessageDelta, stampSessionLastMessage } from "@/lib/db/messages"
import { captureDatabaseScope } from "@/lib/db/schema"
import { formatBytes } from "@/lib/storage/usage"
import { createSession, listSessions } from "@/lib/db/sessions"
import {
  captureOutboundQueueScope,
  enqueueOnceInScope,
  enqueueInScope,
  type OutboundQueueScope,
} from "@/lib/db/mobile-outbound-queue"
import type { ChatSession } from "@cognia/agent-config-types"

/** How long to wait before asking the shell again for files it is still copying. */
const COPY_RETRY_MS = 1_500

/** What happened to the files of a share with `files=1`. */
type FileIntake =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "ready"; items: SharedFile[]; title?: string; text?: string; url?: string }
  | { kind: "failed"; reason: "interrupted" | "missing" | "unavailable" }

/** Why a share could not go into a draft, besides a scope change. */
class ShareDraftError extends Error {
  constructor(
    readonly code: "draft_full" | "nothing_readable",
    readonly count = 0
  ) {
    super(code)
    this.name = "ShareDraftError"
  }
}

/** `name`, or `name (2)`… before the extension, unused in `taken` (lower-cased names). */
function uniqueAttachmentName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf(".")
  const base = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ""
  let candidate = name
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})${extension}`
  taken.add(candidate.toLowerCase())
  return candidate
}

/** Build a user UIMessage for standalone share delivery (module-scoped for React purity). */
function buildLocalShareMessage(
  sessionId: string,
  body: string,
  shareId?: string
): { message: UIMessage; createdAt: number } {
  const createdAt = Date.now()
  return {
    createdAt,
    message: {
      // Key by BOTH sessionId and shareId so replaying the same share into a
      // different conversation can never overwrite the global `db.messages` PK.
      id: shareId ? `share-msg-${sessionId}-${shareId}` : `share-msg-${nanoid()}`,
      role: "user",
      parts: [{ type: "text", text: body }],
      metadata: { createdAt },
    },
  }
}

export default function ShareTargetPage() {
  return (
    <Suspense fallback={null}>
      <ShareTargetRoute />
    </Suspense>
  )
}

/**
 * Derive a sensible 50-char-max session title from the shared payload.
 *
 * Prefers the sharer's own `title` when there is one: an article share carries
 * the headline there, and guessing from the body text when the sharer already
 * said what this is would be worse for no reason. Then the first non-empty
 * line of `text`, then the hostname of `url`, then the first shared file's
 * name, so the picker always shows something recognisable.
 *
 * Takes the next-intl `t` (scoped to `mobile.shareTarget`) so the
 * derived title respects the user's locale. The `fromUrl` and
 * `fallback` keys are added in both `i18n/messages/en.json` and
 * `i18n/messages/zh-CN.json` under `mobile.shareTarget.derivedTitle`.
 */
function deriveTitle(
  title: string,
  text: string,
  url: string,
  t: (key: string, params?: Record<string, string | number | Date>) => string,
  fileName?: string
): string {
  const clamp = (value: string) => (value.length > 50 ? `${value.slice(0, 49)}…` : value)
  const named = title.trim()
  if (named) return clamp(named)
  const trimmed = text.trim()
  if (trimmed) {
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? ""
    return clamp(firstLine)
  }
  if (url) {
    try {
      const u = new URL(url)
      return t("derivedTitle.fromUrl", { hostname: u.hostname })
    } catch {
      return url.slice(0, 50)
    }
  }
  if (fileName) return clamp(fileName)
  return t("derivedTitle.fallback")
}

function ShareTargetRoute() {
  const params = useSearchParams()
  // A second share can replace the query while this same page stays mounted.
  return <ShareTargetPageInner key={params.toString()} params={params} />
}

function ShareTargetPageInner({ params }: { params: ReturnType<typeof useSearchParams> }) {
  const t = useTranslations("mobile.shareTarget")
  const router = useRouter()
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const platform = usePlatform()
  const mobileRuntimeMode = useMobileRuntimeMode()
  const runtimeTarget = useRuntimeSnapshot().target
  const hasActiveHostTarget =
    Boolean(runtimeTarget?.id) && !isPlaceholderRuntimeTargetId(runtimeTarget?.id)
  const hasHostQueueConsumer = isHostOutboundQueueEnabled({
    platform,
    mobileRuntimeMode,
    runtimeTargetKind: runtimeTarget?.kind ?? null,
    hasWebTarget: hasWebCompanionTarget(),
    hasActiveHostTarget,
  })
  const paramText = params?.get("text") ?? ""
  const paramUrl = params?.get("url") ?? ""
  // Declared in the web manifest's `share_target.params` alongside the other
  // two. Android's share sheet sends it for most link shares, and dropping it
  // threw away the one line that says what the user actually shared.
  const paramTitle = params?.get("title") ?? ""
  const shareId = parseShareId(params?.get("shareId"))
  // Files ride under the shell's share id, never on the link.
  const nativeIntake = params?.get("files") === "1" && shareId !== undefined

  const [intake, setIntake] = useState<FileIntake>(() =>
    nativeIntake ? { kind: "loading" } : { kind: "none" }
  )
  useEffect(() => {
    if (!nativeIntake || !shareId) return
    let cancelled = false
    let timer: number | undefined
    const attempt = async () => {
      const result = await takeSharedFiles(shareId)
      if (cancelled) return
      if (result.status === "copying") {
        timer = window.setTimeout(() => void attempt(), COPY_RETRY_MS)
        return
      }
      if (result.status === "ready") {
        setIntake({
          kind: "ready",
          items: result.items,
          ...(result.title ? { title: result.title } : {}),
          ...(result.text ? { text: result.text } : {}),
          ...(result.url ? { url: result.url } : {}),
        })
      } else if (result.status === "interrupted" || result.status === "missing") {
        setIntake({ kind: "failed", reason: result.status })
      } else setIntake({ kind: "failed", reason: "unavailable" })
    }
    void attempt()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [nativeIntake, shareId])
  const sharedFiles = intake.kind === "ready" ? intake.items : []
  // The iOS inbox also carries text-only shares, without exposing them on the URL.
  const withFiles = nativeIntake && (intake.kind !== "ready" || sharedFiles.length > 0)
  const copiedFiles = sharedFiles.filter((file) => file.path && !file.skipped)
  const leftOutFiles = sharedFiles.filter((file) => file.skipped)
  // Recover accompanying title/text/url persisted in Android's intake
  // manifest when cold-starting from the launcher icon without the original Intent.
  const title = paramTitle || (intake.kind === "ready" ? (intake.title ?? "") : "")
  const text = paramText || (intake.kind === "ready" ? (intake.text ?? "") : "")
  const url = paramUrl || (intake.kind === "ready" ? (intake.url ?? "") : "")

  const [search, setSearch] = useState("")
  const [busyId, setBusyId] = useState<string | null>(null)
  const keyboard = useKeyboardInsets()

  const sessionsRaw = useLiveQuery<ChatSession[]>(() => listSessions(), [])
  const sessions = useMemo(() => sessionsRaw ?? [], [sessionsRaw])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((s) => (s.title ?? "").toLowerCase().includes(q))
  }, [search, sessions])

  // Compose the canonical body. Mirrors the Web Share Target conventions:
  // any of the three may be absent, and a sharer that sends a title plus a URL
  // (the common shape for an article) must not lose the title.
  const body = useMemo(() => {
    // Skip a title the text already opens with, which is what a "share
    // selection" flow produces: repeating it reads as a stutter.
    const parts = [title && !text.trim().startsWith(title.trim()) ? title : "", text, url].filter(
      (part) => part.trim().length > 0
    )
    return parts.join("\n")
  }, [text, title, url])

  const hasContent = body.length > 0 || copiedFiles.length > 0
  const filesLoading = intake.kind === "loading"

  // If nothing at all showed up, kick the user back to the inbox. A share with
  // files stays, even when they failed, to say so.
  useEffect(() => {
    if (!body && !withFiles) {
      const id = window.setTimeout(() => router.replace("/"), 800)
      return () => window.clearTimeout(id)
    }
    return undefined
  }, [body, withFiles, router])

  /**
   * Queue the shared body for `sessionId` in `scope`. A share with an id is
   * queued at most once (row and idempotency key derive from it), so pressing
   * send again on a replayed share cannot produce a second message.
   */
  const queueShare = async (scope: OutboundQueueScope, session: ChatSession) => {
    // The scope supplies the local account and target; the input carries the rest.
    const input: Parameters<typeof enqueueInScope>[1] = {
      command: "connector_send",
      payload: { sessionId: session.id, segments: [{ type: "text", text: body }] },
      label: `Share → ${session.title ?? session.id}`,
    }
    if (shareId) {
      await enqueueOnceInScope(scope, {
        ...input,
        id: `share-${shareId}`,
        idempotencyKey: `share-${shareId}`,
      })
    } else {
      await enqueueInScope(scope, input)
    }
  }

  /**
   * Persist the shared body directly into `session.id` as a local user message
   * when running in standalone mode (Android standalone or installed PWA with
   * no paired Host runner). Idempotent per `shareId` + `session.id`.
   */
  const persistLocalShareMessage = async (scope: OutboundQueueScope, session: ChatSession) => {
    const dbScope = captureDatabaseScope()
    scope.assertActive()
    const { message, createdAt } = buildLocalShareMessage(session.id, body, shareId)
    await commitMessageDelta(session.id, {
      upserts: [message],
      scope: dbScope,
    })
    scope.assertActive()
    await stampSessionLastMessage(
      session.id,
      { parts: message.parts, createdAt },
      { scope: dbScope }
    )
    scope.assertActive()
    useChatStore.getState().requestSessionMessagesReload?.(session.id)
  }

  /**
   * Deliver text share to `session`: queue to Host when a Host runner exists,
   * or persist locally into the session when standalone.
   */
  const deliverTextShare = async (
    scope: OutboundQueueScope,
    session: ChatSession
  ): Promise<"queued" | "saved"> => {
    if (hasHostQueueConsumer) {
      await queueShare(scope, session)
      return "queued"
    }
    await persistLocalShareMessage(scope, session)
    return "saved"
  }

  /** The scope check failed: nothing was queued or saved for the new route. */
  const isScopeChange = (err: unknown) =>
    err instanceof Error &&
    (err.message === "outbound_queue_scope_changed" || err.name === "DatabaseScopeChangedError")

  /**
   * Read the shell's copies as draft attachments, counting the ones that could
   * not be read. Done before any conversation is created, so a share with
   * nothing usable in it never leaves an empty conversation behind.
   */
  const readShareFiles = async () => {
    const read: DraftAttachmentMeta[] = []
    let unreadable = 0
    for (const file of copiedFiles) {
      try {
        const contents = await readSharedFile(file, { maxBytes: COMPOSER_MAX_ATTACHMENT_BYTES })
        read.push({
          name: contents.name,
          mediaType: contents.mimeType,
          size: contents.size,
          bytes: contents.bytes,
        })
      } catch {
        unreadable += 1
      }
    }
    if (read.length === 0 && !body) throw new ShareDraftError("nothing_readable")
    return { read, unreadable }
  }

  /**
   * Put the shared text and the read files in `session`'s draft, after what it
   * already holds. Every write checks `scope` right before and after, with no
   * await between.
   */
  const putShareInDraft = async (
    scope: OutboundQueueScope,
    session: ChatSession,
    read: DraftAttachmentMeta[]
  ) => {
    scope.assertActive()
    const existing = await getDraft(session.id)
    scope.assertActive()
    const kept = existing?.attachments ?? []
    if (kept.length + read.length > COMPOSER_MAX_ATTACHMENTS) {
      throw new ShareDraftError("draft_full", kept.length)
    }
    // The composer and the draft key staged files by name.
    const taken = new Set(kept.map((attachment) => attachment.name.toLowerCase()))
    const added = read.map((attachment) => ({
      ...attachment,
      name: uniqueAttachmentName(attachment.name, taken),
    }))
    const previous = existing?.text ?? ""
    const draftText = previous.trim() ? (body ? `${previous}\n${body}` : previous) : body
    scope.assertActive()
    await setDraft(session.id, draftText, [...kept, ...added], { requireStored: true })
    scope.assertActive()
  }

  const finishShare = async () => {
    markShareFinished(shareId)
    if (nativeIntake && shareId) await releaseSharedFiles(shareId)
  }

  /** The draft holds the share now: drop the shell's copies and open the conversation. */
  const finishFileShare = async (session: ChatSession, unreadable: number) => {
    await finishShare()
    if (!active.current) return
    toast.success(t("files.addedToast"))
    if (unreadable > 0) toast.warning(t("files.someUnreadable", { count: unreadable }))
    router.replace(`/?session=${encodeURIComponent(session.id)}`)
  }

  const fileShareError = (err: unknown) =>
    isScopeChange(err)
      ? t("scopeChanged")
      : err instanceof ShareDraftError
        ? err.code === "draft_full"
          ? t("files.draftFull", { count: err.count, max: COMPOSER_MAX_ATTACHMENTS })
          : t("files.nothingReadable")
        : t("createSessionFailed")

  const onSendTo = async (session: ChatSession) => {
    if (busyId) return
    setBusyId(session.id)
    if (withFiles) {
      try {
        const scope = captureOutboundQueueScope()
        const files = await readShareFiles()
        if (!active.current) return
        await putShareInDraft(scope, session, files.read)
        await finishFileShare(session, files.unreadable)
      } catch (err) {
        toast.error(fileShareError(err))
        shareTargetLog.warn("Adding shared files to draft failed.", {
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        setBusyId(null)
      }
      return
    }
    try {
      const scope = captureOutboundQueueScope()
      const mode = await deliverTextShare(scope, session)
      await finishShare()
      if (!active.current) return
      toast.success(mode === "saved" ? t("savedToast") : t("queuedToast"))
      router.replace(mode === "saved" ? `/?session=${encodeURIComponent(session.id)}` : "/")
    } catch (err) {
      toast.error(isScopeChange(err) ? t("scopeChanged") : t("queueFailed"))
      shareTargetLog.warn("Share delivery failed.", {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setBusyId(null)
    }
  }

  // "New session" target — provision a fresh session row and deliver the shared
  // body. Stays on this screen with an error if either step fails so the user
  // never loses the shared content.
  const onSendToNew = async () => {
    if (busyId) return
    setBusyId("__new__")
    try {
      const scope = captureOutboundQueueScope()
      const files = withFiles ? await readShareFiles() : null
      if (!active.current) return
      const session = await createSession(
        {
          title: deriveTitle(title, text, url, t, copiedFiles[0]?.name),
        },
        scope
      )
      scope.assertActive()
      if (files) {
        await putShareInDraft(scope, session, files.read)
        await finishFileShare(session, files.unreadable)
        return
      }
      const mode = await deliverTextShare(scope, session)
      await finishShare()
      if (!active.current) return
      toast.success(mode === "saved" ? t("savedToast") : t("queuedToast"))
      router.replace(`/?session=${encodeURIComponent(session.id)}`)
    } catch (err) {
      toast.error(
        withFiles
          ? fileShareError(err)
          : isScopeChange(err)
            ? t("scopeChanged")
            : t("createSessionFailed")
      )
      shareTargetLog.warn("Creating session for shared item failed.", {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setBusyId(null)
    }
  }

  // "Inbox draft" target — stash the body as a chat draft on a fresh
  // session without firing the outbound send. The user can finish/edit
  // it inside the regular composer when they're ready.
  const onSaveDraft = async () => {
    if (busyId) return
    setBusyId("__draft__")
    try {
      const scope = captureOutboundQueueScope()
      const session = await createSession({ title: deriveTitle(title, text, url, t) }, scope)
      // `setDraft` pins itself to the database active when it is called, so
      // the check must come right before it, with no await in between.
      scope.assertActive()
      await setDraft(session.id, body, [], { requireStored: true })
      scope.assertActive()
      await finishShare()
      if (!active.current) return
      toast.success(t("draftSavedToast"))
      router.replace(`/?session=${encodeURIComponent(session.id)}`)
    } catch (err) {
      toast.error(isScopeChange(err) ? t("scopeChanged") : t("createSessionFailed"))
      shareTargetLog.warn("Saving shared draft failed.", {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setBusyId(null)
    }
  }

  const onCancel = () => {
    // Dismissed: the shell's copies of its files go too.
    void finishShare()
    router.back()
  }

  return (
    <main
      className="flex min-h-[100dvh] flex-col bg-background safe-area-pt"
      style={{ paddingBottom: keyboard.keyboardHeight ? keyboard.keyboardHeight + 16 : undefined }}
      data-testid="share-target-page"
    >
      <header className="flex items-center gap-2 border-b border-border px-4 py-3">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onCancel}
          aria-label={t("cancel")}
          className="-ml-2 rounded-full"
          data-testid="share-target-back"
        >
          <ArrowLeftIcon className="size-5" />
        </Button>
        <h1 className="text-lg font-semibold">{t("title")}</h1>
      </header>

      <section className="px-4 pt-3">
        <p className="text-sm text-muted-foreground">{withFiles ? t("files.intro") : t("intro")}</p>
        {body || withFiles ? (
          <Card className="mt-3" data-testid="share-target-preview">
            <CardContent className="p-3 text-sm">
              {/* Shown first because it is what the sharer named the thing. A
                  preview that lists the body and the link but not the headline
                  is missing the one line the user recognises. */}
              {title ? (
                <p className="mb-2">
                  <span className="text-[10px] uppercase text-muted-foreground">
                    {t("receivedTitle")}
                  </span>
                  <br />
                  <span className="break-words font-medium">{title}</span>
                </p>
              ) : null}
              {text ? (
                <p>
                  <span className="text-[10px] uppercase text-muted-foreground">
                    {t("receivedText")}
                  </span>
                  <br />
                  <span className="break-words">{text}</span>
                </p>
              ) : null}
              {url ? (
                <p className="mt-2 break-all text-xs">
                  <span className="text-[10px] uppercase text-muted-foreground">
                    {t("receivedUrl")}
                  </span>
                  <br />
                  <a href={url} className="text-primary underline" rel="noopener noreferrer">
                    {url}
                  </a>
                </p>
              ) : null}
              {withFiles ? (
                <div className={body ? "mt-2" : undefined} data-testid="share-target-files">
                  <span className="text-[10px] uppercase text-muted-foreground">
                    {t("files.heading")}
                  </span>
                  {intake.kind === "loading" ? (
                    <p className="text-muted-foreground" data-testid="share-target-files-copying">
                      {t("files.copying")}
                    </p>
                  ) : null}
                  {intake.kind === "failed" ? (
                    <p className="text-destructive" data-testid="share-target-files-failed">
                      {t(`files.${intake.reason}`)}
                    </p>
                  ) : null}
                  <ul className="mt-1 flex flex-col gap-1">
                    {copiedFiles.map((file) => (
                      <li
                        key={file.path}
                        className="flex items-center gap-2"
                        data-testid="share-target-file"
                      >
                        <PaperclipIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{file.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {formatBytes(file.size)}
                        </span>
                      </li>
                    ))}
                    {leftOutFiles.map((file, index) => (
                      <li
                        key={`${file.name}-${index}`}
                        className="flex flex-col text-muted-foreground"
                        data-testid="share-target-file-skipped"
                      >
                        <span className="truncate line-through">{file.name}</span>
                        <span className="text-xs">
                          {t(`files.skipped.${file.skipped}`, {
                            max:
                              file.skipped === "too_many"
                                ? COMPOSER_MAX_ATTACHMENTS
                                : COMPOSER_MAX_ATTACHMENT_BYTES / (1024 * 1024),
                          })}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </CardContent>
          </Card>
        ) : null}
      </section>

      <section className="mt-3 flex flex-col gap-2 px-4 pb-6">
        <div
          className={withFiles ? "grid grid-cols-1 gap-2" : "grid grid-cols-2 gap-2"}
          data-testid="share-target-quick-actions"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="touch-target justify-start gap-2"
            onClick={() => void onSendToNew()}
            disabled={!hasContent || filesLoading || busyId !== null}
            data-testid="share-target-new-session"
          >
            <PlusCircleIcon className="size-4" aria-hidden="true" />
            {t("newSessionCta")}
          </Button>
          {/* With files every target is a draft already, so a separate one would
              do the same thing as New session. */}
          {withFiles ? null : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="touch-target justify-start gap-2"
              onClick={() => void onSaveDraft()}
              disabled={!body || busyId !== null}
              data-testid="share-target-inbox-draft"
            >
              <InboxIcon className="size-4" aria-hidden="true" />
              {t("inboxDraftCta")}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2 pt-2">
          <FilePlusIcon className="size-3 text-muted-foreground" aria-hidden="true" />
          <span className="text-[11px] uppercase tracking-wide text-muted-foreground">
            {t("orExistingSession")}
          </span>
        </div>
        <Input
          type="search"
          placeholder={t("targetSearchPlaceholder")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-testid="share-target-search"
        />
        {filtered.length === 0 ? (
          <Empty data-testid="share-target-empty">
            <EmptyHeader>
              <EmptyTitle>{t("noConversations")}</EmptyTitle>
              <EmptyDescription>{t("noConversationsDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup className="gap-2">
            {filtered.map((s) => (
              <Item key={s.id} variant="outline" size="sm" asChild>
                <button
                  type="button"
                  onClick={() => void onSendTo(s)}
                  disabled={busyId === s.id || !hasContent || filesLoading}
                  data-testid={`share-target-pick-${s.id}`}
                  className="w-full text-left disabled:opacity-50"
                >
                  <ItemContent>
                    <ItemTitle className="truncate">{s.title ?? s.id}</ItemTitle>
                  </ItemContent>
                  <ItemActions className="text-xs text-muted-foreground">
                    {withFiles ? (
                      <>
                        <FilePlusIcon className="size-3.5" />
                        {t("files.addCta")}
                      </>
                    ) : (
                      <>
                        <SendIcon className="size-3.5" />
                        {t("sendCta")}
                      </>
                    )}
                  </ItemActions>
                </button>
              </Item>
            ))}
          </ItemGroup>
        )}
      </section>
    </main>
  )
}
