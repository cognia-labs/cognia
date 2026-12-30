"use client"

/**
 * Chat composer submit pipeline (`runComposerSubmit`).
 *
 * Captures draft or isolated submissions, prepares attachments and remote
 * documents, expands folded links, pastes, and templates, runs slash commands,
 * resolves follow-up intents, and settles persisted drafts.
 */

import type { ComposerInnerProps } from "../composer"
import type React from "react"
import {
  type TextInputContext,
  type AttachmentsContext,
} from "@/components/ai-elements/prompt-input"
import { impact, notify } from "@/lib/capacitor/haptics"
import { hideKeyboard } from "@/lib/capacitor/keyboard"
import { type SubmittedFile } from "@/lib/chat/attachments/dispatch"
import {
  COMPOSER_MAX_ATTACHMENTS,
  COMPOSER_MAX_ATTACHMENT_BYTES,
  prepareComposerAttachments,
} from "@/lib/chat/attachments/prepare"
import { stagedRemoteDocument } from "@/lib/chat/attachments/remote-document"
import { applyOrder } from "@/lib/chat/attachments/reorder"
import { isVideoDescriptor } from "@/lib/chat/attachments/video/classify"
import {
  effectiveFollowUpIntent,
  type FollowUpChoice,
  type FollowUpIntent,
} from "@/lib/chat/follow-up-intent"
import { expandFoldedLinks, isFoldedLink, type FoldedLinks } from "@/lib/chat/link-fold"
import { isHttpUrlToken } from "@/lib/chat/link-token"
import {
  isMemoryTargetAvailable,
  memoryFilesUnavailableKey,
  parseMemoryTargetKey,
  type MemoryFilesAccess,
} from "@/lib/chat/memory-target"
import { type ContextRef } from "@/lib/chat/mentions/types"
import { mergeComposerIntentPrompt } from "@/lib/chat/merge-composer-intent"
import { renderParamTokens } from "@/lib/chat/template/render-params"
import { REPO_TEMPLATE_ID_PREFIX } from "@/lib/chat/template/repo-templates"
import { templateRunFromBinding } from "@/lib/chat/template/run"
import { unfilledRequiredParams, type ChatTemplateParam } from "@/lib/chat/template/template"
import { type TurnRoute } from "@/lib/chat/turn-route/types"
import {
  clearDraft as clearChatDraft,
  HOME_COMPOSER_DRAFT_KEY,
  settleSentDraft,
  type DraftAttachmentMeta,
} from "@/lib/db/chat-drafts"
import { recordChatTemplateUse } from "@/lib/db/chat-templates"
import { parseRemoteDocumentProvenance } from "@/lib/docs-providers/document-provenance"
import { expandPastes, findPastePlaceholders } from "@/lib/paste-collapse"
import { ensurePluginRuntimeReady } from "@/lib/plugin/core/bootstrap"
import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import {
  getPluginSlashCommands,
  indexPluginSlashCommands,
} from "@/lib/slash-commands/plugin-commands"
import {
  applyTemplate,
  type SlashCommand,
  type SlashStagedFiles,
} from "@/lib/slash-commands/builtin"
import {
  parseSegments,
  type InputSegment,
  type ParamSegment,
} from "@/lib/slash-commands/parse-segments"
import {
  runSegments,
  withoutCompletedActions,
  type CommandError,
} from "@/lib/slash-commands/run-segments"
import { useChatStore } from "@/stores/chat"
import { useComposerCommandStore } from "@/stores/chat/composer-command-store"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import { loggers } from "@cognia/logging"
import { type useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  captureComposerSubmission,
  type ComposerSubmission,
} from "@/components/chat/composer/composer-submission"
import { openComposerModelPicker } from "@/components/chat/composer/hooks/use-composer-textarea"
import type { UseInputHistory } from "@/components/chat/composer/hooks/use-input-history"
import type { StagedAttachmentsValue } from "@/components/chat/composer/staged-attachment-store"
import type { ChatTemplateBinding } from "@/lib/chat/template/binding"
import type { FileUIPart } from "ai"
import { blobUrlToDataUrlOrNull as blobUrlToDataUrl } from "./blob-data-url"

/**
 * How this submit was asked for. Only a submit made while a turn runs reads it:
 * Enter and the main button send the default intent, ⌥/Alt+Enter the other
 * one (`alternate`), and the send button's menu names one outright.
 */
export interface ComposerSubmitRequest {
  followUpIntent?: FollowUpIntent
  alternate?: boolean
  /**
   * Send only this authorized prompt without reading, sweeping, or clearing
   * the composer's live draft text, staged selection chips, attachments, or
   * reply target. Used by immediate-send intents such as tray delegation.
   */
  isolatedPrompt?: string
  isolatedCitations?: readonly ContextRef[]
  isolatedFiles?: readonly File[]
  isolatedImages?: Array<{ data: string; mimeType: string }>
}

/** What the composer's submit reads from `ComposerInner`. */
export interface ComposerSubmitContext {
  props: Pick<
    ComposerInnerProps,
    | "canResume"
    | "disabled"
    | "onCommand"
    | "onResume"
    | "onSubmit"
    | "onSubmitMemory"
    | "onSubmitShell"
    | "session"
    | "status"
  >
  tCommands: ReturnType<typeof useTranslations<"chat.composer.commands">>
  tMemory: ReturnType<typeof useTranslations<"chat.composer.memory">>
  tTemplateParams: ReturnType<typeof useTranslations<"chat.composer.templateParams">>
  tSendRecovery: ReturnType<typeof useTranslations<"chat.composer.sendRecovery">>
  nativeMobile: boolean
  softKeyboard: boolean
  outboundBlocked: boolean
  clearAfterSendEnabled: boolean
  textInput: TextInputContext
  attachments: AttachmentsContext
  staged: StagedAttachmentsValue
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  /** What a submit during a running turn may do (`lib/chat/follow-up-intent.ts`). */
  followUpChoice: FollowUpChoice
  setTurnInFlight: React.Dispatch<React.SetStateAction<boolean>>
  setFollowUpInFlight: React.Dispatch<React.SetStateAction<boolean>>
  turnInFlightRef: React.RefObject<boolean>
  followUpInFlightRef: React.RefObject<boolean>
  setCaret: React.Dispatch<React.SetStateAction<number>>
  setRestoredAttachments: React.Dispatch<React.SetStateAction<DraftAttachmentMeta[]>>
  attachmentPrepareCountRef: React.RefObject<number>
  setPastedBlocks: React.Dispatch<React.SetStateAction<Record<string, string>>>
  pastedBlocks: Record<string, string>
  setCommandErrors: React.Dispatch<React.SetStateAction<CommandError[]>>
  sessionId: string | null
  currentDraftRef: React.RefObject<{
    sessionId: string | null
    text: string
    files: (FileUIPart & { id: string; sourceFile?: File | undefined })[]
  }>
  memoryFilesAccess: MemoryFilesAccess
  commandMap: Map<string, SlashCommand>
  foldedLinks: FoldedLinks
  setFoldedLinks: (next: FoldedLinks) => void
  segments: InputSegment[]
  setActiveParamId: React.Dispatch<React.SetStateAction<string | null>>
  paramIds: string[]
  effectiveBinding: ChatTemplateBinding | undefined
  paramDeclarations: ChatTemplateParam[]
  paramTokens: ParamSegment[]
  noteCommandUsed: (name: string) => void
  history: UseInputHistory
  routeOf: (outgoing: string) => TurnRoute | null
  localActionInFlightRef: React.RefObject<boolean>
  acceptedPredictionRef: React.RefObject<{ sessionId: string | null; text: string } | null>
  pendingAutoSendRef: React.RefObject<{
    text: string
    sessionId: string | null
    onSubmitted?: (sent: boolean) => void
    recoverHandoff?: boolean
    citations?: readonly ContextRef[]
  } | null>
}

export async function runComposerSubmit(
  ctx: Pick<
    ComposerSubmitContext,
    | "props"
    | "tCommands"
    | "tMemory"
    | "tTemplateParams"
    | "tSendRecovery"
    | "nativeMobile"
    | "softKeyboard"
    | "outboundBlocked"
    | "clearAfterSendEnabled"
    | "textInput"
    | "attachments"
    | "staged"
    | "textareaRef"
    | "followUpChoice"
    | "setTurnInFlight"
    | "setFollowUpInFlight"
    | "turnInFlightRef"
    | "followUpInFlightRef"
    | "setCaret"
    | "setRestoredAttachments"
    | "attachmentPrepareCountRef"
    | "setPastedBlocks"
    | "pastedBlocks"
    | "setCommandErrors"
    | "sessionId"
    | "currentDraftRef"
    | "memoryFilesAccess"
    | "commandMap"
    | "foldedLinks"
    | "setFoldedLinks"
    | "segments"
    | "setActiveParamId"
    | "paramIds"
    | "effectiveBinding"
    | "paramDeclarations"
    | "paramTokens"
    | "noteCommandUsed"
    | "history"
    | "routeOf"
    | "localActionInFlightRef"
    | "acceptedPredictionRef"
    | "pendingAutoSendRef"
  >,
  request?: ComposerSubmitRequest
): Promise<boolean> {
  const {
    props,
    tCommands,
    tMemory,
    tTemplateParams,
    tSendRecovery,
    nativeMobile,
    softKeyboard,
    outboundBlocked,
    clearAfterSendEnabled,
    textInput,
    attachments,
    staged,
    textareaRef,
    followUpChoice,
    setTurnInFlight,
    setFollowUpInFlight,
    turnInFlightRef,
    followUpInFlightRef,
    setCaret,
    setRestoredAttachments,
    attachmentPrepareCountRef,
    setPastedBlocks,
    pastedBlocks,
    setCommandErrors,
    sessionId,
    currentDraftRef,
    memoryFilesAccess,
    commandMap: renderedCommands,
    foldedLinks,
    setFoldedLinks,
    segments,
    setActiveParamId,
    paramIds,
    effectiveBinding,
    paramDeclarations,
    paramTokens,
    noteCommandUsed,
    history,
    routeOf,
    localActionInFlightRef,
    acceptedPredictionRef,
    pendingAutoSendRef,
  } = ctx

  const isIsolated = request?.isolatedPrompt !== undefined
  const text = isIsolated ? request.isolatedPrompt! : textInput.value
  const pendingHandoff = pendingAutoSendRef.current
  const recoverHandoff =
    !isIsolated &&
    pendingHandoff?.recoverHandoff &&
    pendingHandoff.sessionId === sessionId &&
    pendingHandoff.text === text
  const literalPrediction =
    !isIsolated &&
    acceptedPredictionRef.current?.sessionId === sessionId &&
    acceptedPredictionRef.current?.text === text
  if (localActionInFlightRef.current) return false
  // These local actions must remain available during a main-turn approval
  // wait. They never enter the main send lane or consume staged attachments.
  const asideCommand = !literalPrediction && text.trim().match(/^\/(btw|side)(?:\s+([\s\S]*))?$/)
  if (asideCommand) {
    if (localActionInFlightRef.current) return false
    const command = renderedCommands.get(asideCommand[1])
    if (!command) return false
    localActionInFlightRef.current = true
    const owningDraft = currentDraftRef.current
    try {
      const handled = await props.onCommand(command, asideCommand[2] ?? "")
      if (
        !isIsolated &&
        handled &&
        currentDraftRef.current === owningDraft &&
        owningDraft.sessionId === sessionId &&
        textInput.value === text
      )
        textInput.setInput("")
      return handled
    } finally {
      localActionInFlightRef.current = false
    }
  }
  const deferIsolatedOnEarlyReject = (value: string) => {
    const images = request?.isolatedImages
    if (!isIsolated || (!value.trim() && !images?.length) || !sessionId) return
    useComposerIntentStore.getState().stage(sessionId, {
      candidateId: crypto.randomUUID(),
      prompt: value || null,
      mode: "append",
      waitForEmpty: true,
      citations: request?.isolatedCitations,
      ...(images?.length ? { images } : {}),
    })
  }
  if (props.disabled || outboundBlocked) {
    deferIsolatedOnEarlyReject(text)
    return false
  }
  if (!isIsolated && attachmentPrepareCountRef.current > 0) return false
  // Re-entrancy guard (send protection): reject a second dispatch while one is
  // already in flight — covers the window between the click and the store
  // flipping to "streaming", where a fast Enter could otherwise double-send.
  // Once the turn is live, its own still-pending dispatch no longer blocks a
  // follow-up: that send joins the running turn instead of starting one.
  const liveTurn = props.status === "streaming"
  if (followUpInFlightRef.current) {
    deferIsolatedOnEarlyReject(text)
    return false
  }
  if (turnInFlightRef.current && !liveTurn) {
    deferIsolatedOnEarlyReject(text)
    return false
  }

  // Emptiness is decided from the synchronous attachment count (blob→data-url
  // conversion below preserves count) so the guard can be armed BEFORE the
  // first await, leaving no race for a concurrent submit to slip through.
  const isolatedFiles = isIsolated ? [...(request.isolatedFiles ?? [])] : []
  const empty =
    text.trim().length === 0 &&
    (isIsolated ? isolatedFiles.length === 0 : attachments.files.length === 0)
  if (empty && !isIsolated && props.canResume && props.onResume) {
    turnInFlightRef.current = true
    setTurnInFlight(true)
    try {
      await props.onResume()
      return true
    } catch (error) {
      console.warn("chat continuation failed", error)
      return false
    } finally {
      turnInFlightRef.current = false
      setTurnInFlight(false)
    }
  }
  if (empty) return false

  // Validate before arming send protection: this return never enters the
  // dispatch's try/finally, and the user must be able to fill a chip and retry.
  if (!isIsolated) {
    const missingParams = unfilledRequiredParams(paramIds, effectiveBinding, paramDeclarations)
    if (!literalPrediction && missingParams.length > 0) {
      toast.error(tTemplateParams("unfilled", { count: missingParams.length }))
      const first = paramTokens.find((seg) => seg.paramId === missingParams[0])
      const ta = textareaRef.current
      if (first && ta) {
        ta.focus()
        ta.setSelectionRange(first.start, first.start)
        setCaret(first.start)
        setActiveParamId(first.paramId)
      }
      return false
    }

    // A `[Pasted N lines #k]` placeholder whose body is not held here — a draft
    // saved before bodies were kept, or one written on another device — would
    // go out as the literal placeholder. Refuse like an unfilled parameter: the
    // reminder above the box already says to paste it again or delete it.
    const orphanPastes = findPastePlaceholders(text).filter(
      (placeholder) => !(placeholder in pastedBlocks)
    )
    if (!literalPrediction && orphanPastes.length > 0) {
      toast.error(tSendRecovery("pasteMissing", { count: orphanPastes.length }))
      return false
    }
  }

  const lane = liveTurn ? "followUp" : "turn"
  if (lane === "followUp") {
    followUpInFlightRef.current = true
    setFollowUpInFlight(true)
  } else {
    turnInFlightRef.current = true
    setTurnInFlight(true)
  }

  // Tactile confirmation for the most frequent chat action. The wrapper
  // no-ops off the Capacitor shell, so this is safe unconditionally.
  if (nativeMobile) void impact("light")

  // Post-send focus policy: with a hardware keyboard the textarea keeps focus
  // for rapid follow-ups; with a soft keyboard it blurs so the keyboard folds
  // away and the streaming reply isn't hidden behind it (ChatGPT-app
  // behavior). `hideKeyboard` is the native plugin; a browser folds its
  // keyboard on the blur alone.
  const settleFocusAfterSend = () => {
    if (softKeyboard) {
      textareaRef.current?.blur()
      if (nativeMobile) void hideKeyboard()
    } else {
      textareaRef.current?.focus()
    }
  }

  // Snapshot the attachments BEFORE the optimistic clear so the actual send
  // still has them (and so a failed send can restore the composer). The chip
  // order is the user's (drag-reordered) order, and the model must receive
  // them in exactly that order — see `buildAttachmentBlocks`.
  const snapshotFiles = isIsolated ? [] : applyOrder([...attachments.files], staged.order)
  // Everything staged beside the text, as it stands now: the turn sends this
  // and success unstages exactly this (`composer-submission.ts`), however
  // long preparation takes and whatever is picked for the next message
  // meanwhile. An isolated auto-send carries only its own explicit payload and
  // never sweeps staged selection chips, attachments, or draft metadata.
  const submission: ComposerSubmission = isIsolated
    ? {
        replyTo: null,
        contextSelections: [],
        citedRefs: [...(request.isolatedCitations ?? [])],
        carriedPreambles: [],
        teamFileInputs: [],
        referencedPaths: [],
        webSearchOn: false,
        isolated: true,
      }
    : captureComposerSubmission(sessionId)
  // A message sent while the turn runs carries what the person picked for it:
  // join that turn, or wait as its own next one. Steering a turn known to take
  // no live input is not offered, so the send queues instead.
  if (lane === "followUp") {
    submission.followUpIntent = effectiveFollowUpIntent(
      request?.followUpIntent ??
        (request?.alternate ? followUpChoice.alternate : followUpChoice.primary),
      followUpChoice.steerBlock
    )
  }
  // Where this composer's draft is stored: the conversation's, or the welcome
  // composer's own.
  const draftKey = sessionId ?? HOME_COMPOSER_DRAFT_KEY
  // `id` is RETAINED here (unlike before): it is the key `buildSendContent`
  // uses to look each file up in the staging-time extraction cache.
  // Provenance survives even when this send captured an extraction that was
  // still pending. It belongs to the submitted File, independently of parsing.
  const snapshotAttachmentInputs = snapshotFiles.map((item) => {
    const remoteDocument = parseRemoteDocumentProvenance(
      staged.byId.get(item.id)?.remoteDocument ?? stagedRemoteDocument(item.sourceFile)
    )
    return { ...item, ...(remoteDocument ? { remoteDocument } : {}) }
  })
  // Snapshot the folded-paste bodies too: the optimistic clear wipes them, so
  // the send (and a restore-on-failure) reads from this stable map.
  const pasteMap = isIsolated ? {} : pastedBlocks
  // Same for the folded links: the text carries short labels, and this is the
  // map that turns them back into the URLs the user actually wrote.
  const linkMap = isIsolated ? {} : foldedLinks
  const restoreText = (text: string) => expandFoldedLinks(expandPastes(text, pasteMap), linkMap)

  // ── Optimistic clear ───────────────────────────────────────────────────
  // Natural chat UX: the box empties the instant you hit send — not after the
  // whole turn resolves (`onSubmit` only settles once the send pipeline has
  // run, which is why the text used to linger for the entire response). We
  // snapshot first and restore on a rejected/failed send. `clearAfterSend`
  // off keeps everything in place (the user resends/tweaks), so skip then.
  let cleared = false
  const clearInputOptimistically = () => {
    if (isIsolated || !clearAfterSendEnabled || cleared) return
    // Optimistically clear ONLY the text + folded-paste chips. Attachments are
    // deliberately held back until the send is confirmed (`finalizeSend`):
    // `attachments.clear()` revokes every staged blob URL, so clearing here
    // would irrecoverably destroy the files on any rejected / cancelled /
    // thrown send (e.g. declining the oversize dialog).
    textInput.clear()
    setPastedBlocks({})
    setFoldedLinks({})
    cleared = true
  }
  // Run only once a send is CONFIRMED successful: now it is safe to drop (and
  // revoke) the staged attachments, the reminder chips, and the saved draft.
  const finalizeSend = () => {
    if (isIsolated) return
    // Remember what this template's parameters were set to, so the next
    // insert pre-fills them — in practice most values repeat. Fire-and-forget
    // and only after a CONFIRMED send: losing a usage counter must never
    // surface as a failure on a turn that actually went out.
    // Repository templates deliberately remember nothing. There is no row to
    // write to, and a checkout's template is not the sort of thing that
    // should accumulate one person's last answers — what it wants pre-filled
    // it declares as a default, in the file, where the team can see it.
    const usedTemplateId = effectiveBinding?.templateId
    if (usedTemplateId && !usedTemplateId.startsWith(REPO_TEMPLATE_ID_PREFIX)) {
      void recordChatTemplateUse(usedTemplateId, effectiveBinding.params).catch(() => undefined)
    }
    const currentDraft = currentDraftRef.current
    if (currentDraft.sessionId !== sessionId) {
      // The composer moved on before the send was confirmed, and its stored
      // draft still lists the files this send took (they stay staged until
      // confirmation). Take exactly those out so reopening the conversation
      // does not bring sent files back; anything staged since stays.
      if (clearAfterSendEnabled) {
        void settleSentDraft(
          draftKey,
          {
            text: "",
            attachments: snapshotFiles.map((file) => ({
              name: file.filename ?? "",
              mediaType: file.mediaType ?? "",
              size: staged.byId.get(file.id)?.sizeBytes,
            })),
            // The chips this send took. The in-memory slice was settled by
            // version already; the stored row still lists them and would
            // stage them again on the next visit.
            contextSelections: submission.contextSelections,
          },
          { hostAlreadyCleared: true }
        ).catch(() => undefined)
      }
      return
    }
    if (clearAfterSendEnabled) {
      for (const file of snapshotFiles) attachments.remove(file.id)
      setRestoredAttachments([])
      const hasNewFiles = currentDraft.files.some(
        (file) => !snapshotFiles.some((submitted) => submitted.id === file.id)
      )
      if (!currentDraft.text && !hasNewFiles) {
        void clearChatDraft(draftKey, { hostAlreadyCleared: true }).catch(() => undefined)
      }
    }
    settleFocusAfterSend()
  }
  /**
   * Give the input back after a send that did not go out. `residual` is what
   * is still unsent: the whole input, unless part of it (a `!`/`#` first line,
   * an action command) already ran — a retry must not run that again.
   */
  const restoreInputAfterFailure = (residual: string = text) => {
    if (isIsolated) {
      deferRestore(restoreText(residual))
      return
    }
    if (!cleared) return
    const currentDraft = currentDraftRef.current
    // A failed request cannot replace follow-up typing or another session's
    // draft. When it cannot come back right now, it is kept for later rather
    // than dropped: the old message had already left the box, and nothing
    // else held it.
    if (currentDraft.sessionId !== sessionId || textInput.value) {
      deferRestore(restoreText(residual))
      return
    }
    textInput.setInput(residual)
    setPastedBlocks(pasteMap)
    // The text comes back holding SHORT labels, so the label→URL map has to
    // come back with it. Without this a failed send left every folded link as
    // literal prose, and the retry shipped `··owner/repo` to the model.
    setFoldedLinks(linkMap)
    cleared = false
    // Attachments were never cleared, so there is nothing to restore — the
    // staged files are still live in the controller.
  }
  /**
   * Hold an unsent message that cannot be put back now. It returns on its own
   * once this conversation's box is empty again (a composer intent that waits
   * for an empty box), and a toast offers to put it back at once.
   */
  const deferRestore = (restored: string) => {
    const images = isIsolated ? request?.isolatedImages : undefined
    if (!restored.trim() && !images?.length) return
    const citations = isIsolated
      ? request?.isolatedCitations
      : recoverHandoff
        ? pendingHandoff?.citations
        : undefined
    const insertNow = (prompt: string) => {
      if (prompt) textInput.setInput(mergeComposerIntentPrompt(textInput.value, prompt, "append"))
    }
    if (!sessionId) {
      if (!restored.trim()) return
      // The welcome composer has no conversation to hold an intent for; the
      // toast is the way back, and only while this composer is still the
      // welcome one.
      toast.info(tSendRecovery("deferredHere"), {
        duration: Infinity,
        action: {
          label: tSendRecovery("insertNow"),
          onClick: () => {
            if (currentDraftRef.current.sessionId === null) insertNow(restored)
          },
        },
      })
      return
    }
    const candidateId = crypto.randomUUID()
    useComposerIntentStore.getState().stage(sessionId, {
      candidateId,
      prompt: restored.trim() ? restored : null,
      mode: "append",
      waitForEmpty: true,
      citations,
      ...(images?.length ? { images } : {}),
    })
    // These sources belong to the deferred text, not newer follow-up
    // typing. The intent consumer restores them with that text.
    if (!isIsolated) {
      for (const ref of citations ?? []) useChatStore.getState().removeCitedRef(ref.id, sessionId)
    }
    toast.info(tSendRecovery("deferred"), {
      duration: Infinity,
      action: {
        label: tSendRecovery("insertNow"),
        onClick: () => {
          if (currentDraftRef.current.sessionId !== sessionId) return
          const intent = useComposerIntentStore.getState().consume(sessionId, candidateId)
          if (!intent?.prompt) return
          insertNow(intent.prompt)
          for (const ref of intent.citations ?? [])
            useChatStore.getState().addCitedRef(ref, sessionId)
        },
      },
    })
  }
  // Substitute on the CHIP RANGES, before the command pipeline: code stays
  // code because the chip pass already excluded it, and a `/command`'s
  // arguments stay untouched for `applyTemplate`'s own `$1` pass.
  const paramRendered = isIsolated
    ? { changed: false, text }
    : renderParamTokens(text, paramTokens, effectiveBinding)
  // Captured from the text as it reads RIGHT HERE — before substitution and
  // before the command pipeline rewrites anything — because that is the only
  // form in which the parameters are still visible as parameters. What goes
  // out has the values baked in and nothing marking which words they were.
  const templateRun = isIsolated ? undefined : templateRunFromBinding(effectiveBinding, text)

  const links = {
    isLinkToken: (token: string) => isHttpUrlToken(token) || isFoldedLink(linkMap, token),
  }
  // The rendered map may predate plugin registration. Use the same grammar
  // as the picker to distinguish possible commands from slashes in prose.
  const candidates =
    !isIsolated &&
    !literalPrediction &&
    !props.session?.platformBinding &&
    paramRendered.text.includes("/")
      ? parseSegments(paramRendered.text, () => true, links).flatMap((segment) =>
          segment.kind === "command" ? [segment.name] : []
        )
      : []
  const unresolved = candidates.some((name) => !renderedCommands.has(name))
  const pluginOwner =
    unresolved || candidates.some((name) => renderedCommands.get(name)?.scope === "plugin")
      ? capturePluginRuntimeOwner()
      : undefined

  // What is still unsent if this submit fails from here on: the whole input,
  // until a first line or an action command does its work (see below).
  let unsent = text
  try {
    clearInputOptimistically()
    // Let any in-flight staging extraction land first, so the send reuses it
    // instead of re-parsing the same document. Resolves synchronously when
    // nothing is pending, which is the overwhelmingly common case.
    // The cache as it stands once settled — never the `staged` snapshot this
    // submit started with, which predates the extractions it just waited for.
    const precomputed = isIsolated ? new Map() : await staged.whenSettled()
    let filesToSend: SubmittedFile[]
    if (isIsolated) {
      // Run isolated files through the same size/type/count/downscale gate as
      // ordinary attachments without mutating the composer's live attachment list (#03).
      const prepared =
        isolatedFiles.length > 0
          ? await prepareComposerAttachments(isolatedFiles, {
              maxFileSize: COMPOSER_MAX_ATTACHMENT_BYTES,
              audio: false,
            })
          : { files: [] as File[] }
      const bounded = prepared.files.slice(0, COMPOSER_MAX_ATTACHMENTS)
      if (!text.trim() && bounded.length === 0) return false
      filesToSend = await Promise.all(
        bounded.map(async (file, index) => {
          const url = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onloadend = () => resolve(String(reader.result ?? ""))
            reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"))
            reader.readAsDataURL(file)
          })
          return {
            id: `isolated-${index}`,
            type: "file" as const,
            filename: file.name,
            mediaType: file.type || "application/octet-stream",
            url,
          }
        })
      )
    } else {
      filesToSend = await Promise.all(
        snapshotAttachmentInputs.map(async (item) => {
          // A file whose extraction is cached never needs its bytes again —
          // skip the blob→data-URL round trip entirely.
          if (!props.session?.platformBinding) {
            if (precomputed.has(item.id)) return item
            // A video is sampled from its blob URL at staging time and only
            // ever sent as those samples: reading a 500 MB source into a data
            // URL here would buy nothing and could exhaust the webview.
            if (isVideoDescriptor({ name: item.filename ?? "", mediaType: item.mediaType ?? "" })) {
              return item
            }
          }
          if (item.url?.startsWith("blob:")) {
            const dataUrl = await blobUrlToDataUrl(item.url)
            return { ...item, url: dataUrl ?? item.url }
          }
          return item
        })
      )
    }

    // Recall cannot depend on folded maps cleared by this submission: ↑ used
    // to bring back a `[Pasted N lines #k]` placeholder whose body was gone.
    // Keep template tokens editable while retaining full paste/link bodies.
    // Isolated sends do not pollute the live composer's input history (#03).
    if (!isIsolated) history.record(restoreText(text))

    // A model prediction or isolated immediate-send intent is dispatched as a
    // literal turn without executing slash/shell/memory draft side effects (#03).
    if (literalPrediction || isIsolated) {
      const ok = await props.onSubmit(
        text,
        filesToSend,
        precomputed,
        undefined,
        submission,
        isIsolated ? routeOf(text) : undefined
      )
      if (ok === false) restoreInputAfterFailure()
      else finalizeSend()
      return ok !== false
    }

    if (props.session?.platformBinding) {
      const ok = await props.onSubmit(
        restoreText(paramRendered.text),
        filesToSend,
        precomputed,
        templateRun,
        submission
      )
      if (ok === false) restoreInputAfterFailure()
      else finalizeSend()
      return ok !== false
    }

    pluginOwner?.signal.throwIfAborted()

    // ── `!shell` / `#memory` first-line modes ────────────────────────────
    // Decided from the ORIGINAL input, never from the post-command outgoing
    // text: `/clear\n!ls` must NOT shell out just because stripping `/clear`
    // left `!ls` behind. And the mode claims only its FIRST LINE — exactly
    // what `detectTrigger` and the popover have always previewed — so lines
    // 2+ continue through the normal command/prose pipeline below.
    // The mode is decided from the ORIGINAL first character, but sliced out
    // of the substituted text. Safe together: whenever `text[0]` is `!` or
    // `#` it is not the start of a `{{token}}`, so substitution cannot have
    // moved index 0.
    const modeChar = text[0]
    const submittedText = paramRendered.text
    let pipelineText = submittedText
    let modeRan = false
    // The input with a first line that already ran taken off: what a failed
    // send gives back, so a retry does not run that line a second time.
    let unsentText = text
    if (modeChar === "!" || modeChar === "#") {
      const newline = submittedText.indexOf("\n")
      const modeLine = (newline === -1 ? submittedText : submittedText.slice(0, newline))
        .slice(1)
        .trim()
      pipelineText = newline === -1 ? "" : submittedText.slice(newline + 1)
      // A mode line that did not do its work stops the whole submit: the
      // lines after it were written to follow it, and the input comes back
      // as it was. Each branch below has already said why it did not run.
      let modeDone = false
      if (modeChar === "!") {
        modeDone = await props.onSubmitShell(modeLine)
      } else if (!modeLine) {
        toast.error(tMemory("needsLine"))
      } else {
        // Bare `#note` + Enter repeats the last destination instead of
        // demanding a popover pick every single time. The availability guard
        // matters here as much as on the pick path: a file target chosen in a
        // local conversation can be replayed in the browser, or in one whose
        // turns run on a remote Host, where this window cannot reach the
        // instruction files they load.
        const remembered = parseMemoryTargetKey(
          useComposerCommandStore.getState().lastMemoryTargetKey
        )
        if (!remembered) toast.info(tMemory("pickScope"))
        else if (!isMemoryTargetAvailable(remembered, memoryFilesAccess)) {
          toast.error(tMemory(memoryFilesUnavailableKey(memoryFilesAccess) ?? "desktopOnly"))
        } else modeDone = await props.onSubmitMemory(remembered, modeLine)
      }
      if (!modeDone) {
        restoreInputAfterFailure()
        if (nativeMobile) void notify("error")
        return false
      }
      modeRan = true
      const originalNewline = text.indexOf("\n")
      unsentText = originalNewline === -1 ? "" : text.slice(originalNewline + 1)
      unsent = unsentText
      pluginOwner?.signal.throwIfAborted()
    }

    let commandMap = renderedCommands
    if (unresolved) {
      await ensurePluginRuntimeReady({ requestBeforeUnlock: true })
      pluginOwner?.signal.throwIfAborted()
      const plugins = indexPluginSlashCommands(
        getPluginSlashCommands(),
        props.session?.kind === "resource-workbench"
      )
      // A command that was visible on submit keeps the exact handler selected.
      commandMap = new Map([...plugins, ...renderedCommands])
    }

    // Multi-command: `segments` is the live memo over the whole input; when a
    // first-line mode consumed line 1 we re-parse just the remainder so the
    // consumed line can't also be sent as prose. When the message contains one
    // or more line-start `/commands`, run them in order: action handlers
    // execute via `props.onCommand` (context-rich), template commands expand
    // inline, and the leftover prose is what gets sent.
    // `segments` is memoised over the UNSUBSTITUTED text, so it is stale the
    // moment a parameter was replaced — re-parse then too, not just after a
    // first-line mode consumed a line.
    const pipelineSegments =
      unresolved || modeRan || paramRendered.changed
        ? parseSegments(pipelineText, (name) => commandMap.has(name), links)
        : segments
    const hasCommand = pipelineSegments.some((s) => s.kind === "command")
    if (hasCommand) {
      // Remember every runnable command sent (covers typed-not-picked ones).
      // Skip disabled/coming-soon commands so they can't pollute Recent — the
      // pick path already guards them before noteCommandUsed.
      for (const seg of pipelineSegments) {
        if (seg.kind === "command" && !commandMap.get(seg.name)?.disabled) {
          noteCommandUsed(seg.name)
        }
      }
      // Files an action command took for itself (`/video`'s start frame). A
      // later command in the same batch sees only what is still staged.
      const consumed = new Set<string>()
      const commandFiles = snapshotFiles.flatMap((file) =>
        file.id && file.url
          ? [
              {
                id: file.id,
                url: file.url,
                mediaType: file.mediaType ?? "",
                ...(file.filename ? { filename: file.filename } : {}),
              },
            ]
          : []
      )
      const stagedForCommand = (): SlashStagedFiles => ({
        files: commandFiles.filter((file) => !consumed.has(file.id)),
        consume: (ids) => {
          for (const id of ids) consumed.add(id)
        },
      })
      const draftOutput: string[] = []
      const { outgoingText, overrides, ranAction, errors, cancelled, completedActions } =
        await runSegments(pipelineSegments, {
          commandMap,
          runAction: async (command, args) => {
            if (pluginOwner?.signal.aborted) return false
            return props.onCommand(command, args, stagedForCommand(), {
              insertIntoDraft: (value) => {
                if (currentDraftRef.current.sessionId !== sessionId) return false
                draftOutput.push(value)
                return true
              },
              openModelPicker: () => openComposerModelPicker(textareaRef.current),
            })
          },
          applyTemplate,
        })
      const remainingFiles = filesToSend.filter((file) => !file.id || !consumed.has(file.id))
      // What a failed send gives back: the input minus the first line and the
      // action commands that already ran. The commands are located in the
      // unsubstituted input when it parses into the same commands; a
      // parameter value that changed the command lines falls back to the
      // substituted text, which loses the tokens but never repeats an action.
      const original = parseSegments(unsentText, (name) => commandMap.has(name), links)
      const commandNames = (list: readonly InputSegment[]) =>
        list.flatMap((segment) => (segment.kind === "command" ? [segment.name] : []))
      unsent =
        commandNames(original).join("\n") === commandNames(pipelineSegments).join("\n")
          ? withoutCompletedActions(unsentText, original, completedActions)
          : withoutCompletedActions(pipelineText, pipelineSegments, completedActions)
      if (cancelled || pluginOwner?.signal.aborted) {
        restoreInputAfterFailure(unsent)
        return false
      }
      // This conversation's next send, not whichever pane is focused: a
      // background split pane's `/template` set the model and tools of the
      // conversation in front and was itself sent without them.
      if (!isIsolated) {
        useChatStore.getState().setPendingCommandOverrides(overrides, sessionId)
        setCommandErrors(errors)
      }
      if (errors.length > 0) {
        toast.error(
          tCommands("batchFailed", {
            count: errors.length,
            names: errors.map((e) => `/${e.name}`).join(", "),
          })
        )
      }
      // Only send a turn when there is prose or attachments. An action-only
      // batch (e.g. `/clear`) mutates client state and sends nothing — mirroring
      // today's "action command clears the input, no turn" behavior.
      let sent = true
      if (outgoingText.length > 0 || remainingFiles.length > 0) {
        const outgoing = restoreText(outgoingText)
        sent = await props.onSubmit(
          outgoing,
          remainingFiles,
          precomputed,
          templateRun,
          submission,
          routeOf(outgoing)
        )
      } else if (!ranAction && !modeRan) {
        // Defensive: no prose, no files, no action, no first-line mode —
        // nothing was dispatched, so restore the optimistically-cleared input
        // rather than lose it.
        restoreInputAfterFailure(unsent)
        return false
      }
      if (sent) finalizeSend()
      else {
        // The overrides belonged to this send; the restored input re-runs its
        // template command if the user sends it again.
        if (!isIsolated) useChatStore.getState().setPendingCommandOverrides(null, sessionId)
        restoreInputAfterFailure(unsent)
        if (nativeMobile) void notify("error")
      }
      const liveDraft = currentDraftRef.current
      if (!isIsolated && draftOutput.length > 0 && liveDraft.sessionId === sessionId) {
        const current = sent && liveDraft.text === text ? "" : liveDraft.text
        textInput.setInput([current, ...draftOutput].filter(Boolean).join("\n\n"))
      }
      return sent
    }

    // A first-line mode that consumed the entire input has already done its
    // work — don't also send an empty turn.
    if (modeRan && pipelineText.trim().length === 0 && filesToSend.length === 0) {
      finalizeSend()
      return true
    }

    const outgoing = restoreText(pipelineText)
    const sent = await props.onSubmit(
      outgoing,
      filesToSend,
      precomputed,
      templateRun,
      submission,
      routeOf(outgoing)
    )
    if (sent) finalizeSend()
    else {
      restoreInputAfterFailure(unsent)
      if (nativeMobile) void notify("error")
    }
    return sent
  } catch (err) {
    // A thrown send must not leave the user's text lost — restore the
    // optimistically-cleared input and surface the failure (don't rethrow
    // into the fire-and-forget click handler). Only what is still unsent:
    // a first line or command that ran before the throw is not handed back.
    restoreInputAfterFailure(unsent)
    if (nativeMobile) void notify("error")
    loggers.chat.error("composer send failed", err)
    return false
  } finally {
    pluginOwner?.dispose()
    // Always release the guard. On a successful send the store has already
    // flipped to "streaming" (so the button stays in stop state); on a
    // rejected/aborted send it returns to the idle send state so the user can
    // retry.
    if (lane === "followUp") {
      followUpInFlightRef.current = false
      setFollowUpInFlight(false)
    } else {
      turnInFlightRef.current = false
      setTurnInFlight(false)
    }
  }
}
