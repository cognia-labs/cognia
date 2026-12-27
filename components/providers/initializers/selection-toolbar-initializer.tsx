"use client"

/**
 * Main-window half of the selection toolbar.
 *
 * The toolbar window only shows buttons; whatever they do happens here. Text
 * for a chat goes into the draft the user is working on, with the window
 * raised. Remembering, reading aloud, rewriting and plugin actions run in the
 * background, because the user is still in another application.
 *
 * Every request is answered: taken, past the point of no return, and how it
 * ended. A toolbar that hears nothing knows this window is not there.
 */

import { useEffect, useMemo, useRef } from "react"
import { listen } from "@tauri-apps/api/event"
import { useRouter } from "next/navigation"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  REWRITE_ACTION_ID,
  selectionIsSecure,
} from "@/components/selection-toolbar/selection-toolbar-actions"
import { usePluginQuickActions } from "@/hooks/plugins/use-plugin-quick-actions"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { buildHeadlessTurnLlmClient } from "@/lib/ai/headless-turn-llm-client"
import { markBootCapabilityFailed, markBootCapabilityReady } from "@/lib/boot/capabilities"
import { ENHANCE_MODES, rewriteDocumentText, type EnhanceMode } from "@/lib/chat/completion/enhance"
import { captureDatabaseScope } from "@/lib/db/schema"
import { storeExternalMemory } from "@/lib/memory/api/store-memory"
import { loadPort } from "@/lib/modules/ports"
import { getQuickAction } from "@/lib/plugin/registries/quick-action-registry"
import {
  getPluginConsentBroker,
  type PluginConsentResponse,
} from "@/lib/plugin/security/consent-broker"
import { classifySelection } from "@/lib/selection/classify-selection"
import { chooseChatDraft, deliverToChatDraft, openChatDraft } from "@/lib/selection/deliver-to-chat"
import {
  executePluginSelectionQuickAction,
  SelectionQuickActionError,
} from "@/lib/selection/plugin-actions"
import {
  describePluginActions,
  pluginActionTitle,
  pluginDisplayName,
} from "@/lib/selection/plugin-catalog"
import { SelectionRequests, timedOut, type SelectionRequest } from "@/lib/selection/requests"
import { checkNotificationPermission, notify } from "@/lib/tauri/notification"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import {
  SELECTION_ACCEPTED_EVENT,
  SELECTION_ACTION_CANCEL_EVENT,
  SELECTION_ACTION_CATALOG_EVENT,
  SELECTION_ACTION_CATALOG_REQUEST_EVENT,
  SELECTION_ACTION_REQUEST_EVENT,
  SELECTION_ACTION_RESULT_EVENT,
  SELECTION_CAPTURE_FAILED_EVENT,
  SELECTION_CONSENT_EVENT,
  SELECTION_CONSENT_RESPONSE_EVENT,
  SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF,
  SELECTION_OPEN_MEMORY_ACTION_ID,
  SELECTION_OPEN_RESULT_ACK_EVENT,
  SELECTION_OPEN_RESULT_EVENT,
  SELECTION_REQUEST_TIMEOUT_MS,
  SELECTION_RESULT_EVENT,
  SELECTION_SPEECH_EVENT,
  SELECTION_SPEECH_HEARTBEAT_MS,
  SELECTION_SPEECH_STOP_EVENT,
  SELECTION_STAGE_EVENT,
  finishSelectionToolbar,
  getCurrentSelectionCandidate,
  listenSelectionControl,
  selectionActionResult,
  sendSelectionControl,
  setSelectionMainHandoff,
  type ExternalSelectionCandidate,
  type SelectionActionCatalogPayload,
  type SelectionActionCatalogRequest,
  type SelectionActionExecutionPayload,
  type SelectionActionRequestPayload,
  type SelectionCaptureFailedPayload,
  type SelectionConsentPayload,
  type SelectionHandoffFailure,
  type SelectionLiveStagePayload,
  type SelectionOpenResultPayload,
  type SelectionRememberOutcome,
  type SelectionResultPayload,
  type SelectionSpeechErrorCode,
  type SelectionToolbarAction,
} from "@/lib/tauri/selection-toolbar"
import { getPref } from "@/lib/tauri/store"
import { useAccountStore } from "@/stores/account/account-store"
import type { PendingComposerIntent } from "@/stores/chat/composer-intent-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { ExternalSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"

type Translate = ReturnType<typeof useTranslations<"selectionToolbar">>
type StoreMemoryResult = Awaited<ReturnType<typeof storeExternalMemory>>
/** What the toolbar is told about an action it asked for. */
type Settlement = Omit<SelectionResultPayload, "candidateId" | "requestId">
type Execution = Omit<SelectionActionExecutionPayload, keyof SelectionActionRequestPayload>
type Target = Pick<SelectionLiveStagePayload, "candidateId" | "requestId">

/** The chat, or the window it is in, could not take the text. Nothing was added. */
class HandoffError extends Error {
  constructor(readonly reason: SelectionHandoffFailure) {
    super(`Selection handoff failed: ${reason}`)
    this.name = "HandoffError"
  }
}

class StaleSelectionError extends Error {
  constructor() {
    super("Selection is no longer active")
    this.name = "StaleSelectionError"
  }
}

function failureReason(error: unknown, signal: AbortSignal): string | undefined {
  if (timedOut(signal)) return "timeout"
  if (error instanceof HandoffError) return error.reason
  return error instanceof StaleSelectionError ? "stale" : undefined
}

function executionError(
  error: unknown,
  signal: AbortSignal
): NonNullable<SelectionActionExecutionPayload["error"]> {
  if (timedOut(signal)) return "timeout"
  if (error instanceof StaleSelectionError) return "stale"
  if (!(error instanceof SelectionQuickActionError)) return "failed"
  if (error.code === "notSelectionAction") return "unavailable"
  return error.code === "ineligible" ? "stale" : error.code
}

/** The instruction a draft starts with. `ask` has none: the question is the user's. */
function promptForAction(
  action: SelectionToolbarAction,
  candidate: ExternalSelectionCandidate,
  locale: string,
  t: Translate
): string | null {
  if (action.kind !== "explain" && action.kind !== "translate" && action.kind !== "convertUnit") {
    return null
  }
  const { types, script } = classifySelection(candidate.text, { uiLocale: locale })
  if (action.kind === "explain") {
    return t(types.includes("code") ? "prompts.explainCode" : "prompts.explain")
  }
  if (action.kind === "convertUnit") {
    return t(types.includes("measurement") ? "prompts.convertMeasurement" : "prompts.convertUnit")
  }
  const language = t(`languages.${action.targetLocale}` as never)
  return script
    ? t("prompts.translateDetected", { script, language })
    : t("prompts.translate", { language })
}

function externalReference(candidate: ExternalSelectionCandidate): ExternalSelectionRef {
  return {
    kind: "external",
    candidateId: candidate.id,
    title: candidate.sourceTitle ?? candidate.sourceApp,
    snapshot: candidate.text,
    comment: "",
    sourceApp: candidate.sourceApp,
    sourceTitle: candidate.sourceTitle,
    sourceUrl: candidate.sourceUrl,
    capturedAt: candidate.capturedAt,
    origin: candidate.origin,
    truncated: candidate.truncated,
  }
}

/** Where a memory came from, and how far its wording can be trusted. */
function memoryTags(candidate: ExternalSelectionCandidate): string[] {
  return [
    "selection",
    candidate.origin === "clipboard" ? "clipboard" : candidate.sourceApp,
    ...(candidate.origin === "ocr" ? ["ocr"] : []),
    ...(candidate.truncated ? ["truncated"] : []),
  ].filter(Boolean)
}

function rememberOutcome(
  result: Extract<StoreMemoryResult, { ok: true }>
): SelectionRememberOutcome {
  if (!result.stored) return "unchanged"
  if (result.applied.includes("CONFLICT")) return "conflict"
  if (result.applied.includes("DELETE")) return "replaced"
  return result.applied.includes("UPDATE") ? "updated" : "added"
}

function classifySpeechError(error: unknown): SelectionSpeechErrorCode {
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase()
  if (message.includes("pii") || message.includes("sensitive")) return "piiBlocked"
  if (message.includes("api key") || message.includes("provider key")) return "noKey"
  return "failed"
}

/**
 * Say something about the toolbar once it is gone. The user is in another
 * application, where only the system can reach them.
 */
async function tellUser(title: string, body: string): Promise<void> {
  if ((await checkNotificationPermission()) === "granted") {
    try {
      await notify({ title, body })
      return
    } catch {
      // Fall through to the window's own message.
    }
  }
  toast.error(body)
}

/** What the toolbar says about a rewrite that produced no text. */
const REWRITE_SKIPPED = {
  pii: "piiBlocked",
  tooLong: "tooLong",
  empty: "noOutput",
  "no-output": "noOutput",
} as const

/** Remembered so that a repeated Remember answers from the first one's result. */
const REMEMBERED_CANDIDATES = 16

export function SelectionToolbarInitializer() {
  const router = useRouter()
  const locale = useLocale()
  const accountRevision = useAccountStore((state) => state.accountRevision)
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  const t = useTranslations("selectionToolbar")
  const pluginActions = usePluginQuickActions("selection")
  const latest = useRef({ t, locale, pluginActions })
  useEffect(() => {
    latest.current = { t, locale, pluginActions }
  }, [t, locale, pluginActions])

  const catalogKey = useMemo(
    () => JSON.stringify(describePluginActions(pluginActions, locale)),
    [pluginActions, locale]
  )
  const catalog = useRef<SelectionActionCatalogPayload | null>(null)
  useEffect(() => {
    catalog.current = { revision: crypto.randomUUID(), actions: JSON.parse(catalogKey) }
    // Nobody is listening while the toolbar is off. It asks when it starts.
    void sendSelectionControl(SELECTION_ACTION_CATALOG_EVENT, catalog.current).catch(() => {})
  }, [catalogKey])

  useEffect(() => {
    let alive = true
    const owner = useAccountStore.getState()
    const assertOwner = () => {
      const current = useAccountStore.getState()
      if (
        !alive ||
        !owner.unlockedAccountId ||
        current.locked ||
        current.unlockedAccountId !== owner.unlockedAccountId ||
        current.accountRevision !== owner.accountRevision
      ) {
        throw new StaleSelectionError()
      }
    }
    const requests = new SelectionRequests(SELECTION_REQUEST_TIMEOUT_MS)
    /** The consent question each running plugin action is waiting on. */
    const consentPrompts = new Map<string, string>()
    const remembered = new Map<string, Promise<StoreMemoryResult>>()
    let speech: { requestId: string; stop: (error?: SelectionSpeechErrorCode) => void } | null =
      null

    const requireCandidate = async (id: string, signal: AbortSignal) => {
      assertOwner()
      const candidate = await getCurrentSelectionCandidate()
      assertOwner()
      signal.throwIfAborted()
      if (candidate?.id !== id || selectionIsSecure(candidate)) throw new StaleSelectionError()
      return candidate
    }

    /**
     * Run one request to its end and report it. A cancelled one, or one whose
     * account is gone, ends in silence: nobody is waiting for it any more.
     */
    const answer = async (
      { candidateId, requestId }: Target,
      work: (request: SelectionRequest) => Promise<void>,
      fail: (error: unknown, signal: AbortSignal) => void | Promise<void>
    ) => {
      const accept = (phase: "received" | "committed") =>
        void sendSelectionControl(SELECTION_ACCEPTED_EVENT, {
          candidateId,
          requestId,
          phase,
        }).catch(() => {})
      let signal: AbortSignal | undefined
      try {
        await requests.run(requestId, async (request) => {
          signal = request.signal
          accept("received")
          await work({
            id: request.id,
            signal: request.signal,
            commit() {
              request.commit()
              accept("committed")
            },
          })
        })
      } catch (error) {
        if (!alive || !signal || (signal.aborted && !timedOut(signal))) return
        await fail(error, signal)
      }
    }

    const settle = (target: Target, settlement: Settlement) =>
      sendSelectionControl(SELECTION_RESULT_EVENT, {
        candidateId: target.candidateId,
        requestId: target.requestId,
        ...settlement,
      } satisfies SelectionResultPayload).catch(() => {})

    /** Bring the main window forward for this selection, then do what it came for. */
    const bringForward = async (
      candidateId: string,
      request: SelectionRequest,
      act: () => void
    ) => {
      // Raising the window takes focus from the toolbar, which would normally dismiss it.
      await setSelectionMainHandoff(candidateId, true)
      try {
        if (!(await showMainWindow({ checked: true }))) throw new HandoffError("windowUnavailable")
        await requireCandidate(candidateId, request.signal)
        request.commit()
        act()
        await finishSelectionToolbar(candidateId).catch(() => {})
      } finally {
        void setSelectionMainHandoff(candidateId, false).catch(() => {})
      }
    }

    const handToChat = async (
      candidateId: string,
      request: SelectionRequest,
      intent: PendingComposerIntent
    ) => {
      const target = await chooseChatDraft().catch(() => {
        throw new HandoffError("destinationUnavailable")
      })
      await bringForward(candidateId, request, () => {
        if (deliverToChatDraft(target, intent).opened) {
          router.push("/")
          return
        }
        toast(latest.current.t("draftWaiting"), {
          action: {
            label: latest.current.t("openDraft"),
            onClick: () => {
              openChatDraft(target)
              router.push("/")
            },
          },
        })
      })
    }

    const stageIntoComposer = async (
      { candidateId, action }: SelectionLiveStagePayload,
      request: SelectionRequest
    ) => {
      const candidate = await requireCandidate(candidateId, request.signal)
      await handToChat(candidateId, request, {
        candidateId,
        prompt: promptForAction(action, candidate, latest.current.locale, latest.current.t),
        mode: "append",
        contextSelections: [externalReference(candidate)],
      })
    }

    const openGeneratedResult = async (
      payload: SelectionOpenResultPayload,
      request: SelectionRequest
    ) => {
      const candidate = await requireCandidate(payload.candidateId, request.signal)
      const stored = await selectionActionResult(candidate.id, payload.resultRequestId)
      const result = stored?.result
      const variants =
        result?.kind === "text" ? [result.text] : result?.kind === "variants" ? result.variants : []
      const text = variants[payload.variantIndex]
      if (!text) throw new StaleSelectionError()
      const id = `${candidate.id}:result:${payload.requestId}`
      await handToChat(candidate.id, request, {
        candidateId: id,
        prompt: null,
        mode: "append",
        contextSelections: [
          {
            ...externalReference(candidate),
            candidateId: id,
            snapshot: text,
            generated: { by: stored?.attribution ?? latest.current.t("cogniaAttribution") },
          },
        ],
      })
    }

    const rememberSelection = async (target: Target, request: SelectionRequest) => {
      const candidate = await requireCandidate(target.candidateId, request.signal)
      const databaseScope = captureDatabaseScope()
      request.commit()
      let run = remembered.get(candidate.id)
      if (!run) {
        if (remembered.size >= REMEMBERED_CANDIDATES) {
          remembered.delete(remembered.keys().next().value!)
        }
        run = storeExternalMemory(
          {
            text: candidate.text,
            tags: memoryTags(candidate),
            source: {},
            // Fixed per selection, so a repeat joins or replays the first write.
            operationId: `selection-remember:${candidate.id}`,
          },
          { channel: "selection" },
          undefined,
          { databaseScope }
        )
        remembered.set(candidate.id, run)
      }
      let result: StoreMemoryResult | undefined
      try {
        result = await run
      } finally {
        if (!result?.ok && remembered.get(candidate.id) === run) remembered.delete(candidate.id)
      }
      if (!result.ok) return failRemember(target, result.reason)
      await settle(target, { ok: true, outcome: rememberOutcome(result) })
    }

    /** A write that failed after the toolbar left would otherwise look like one that worked. */
    const failRemember = async (target: Target, reason: string | undefined) => {
      const shown = await getCurrentSelectionCandidate().catch(() => null)
      if (!alive) return
      if (shown?.id === target.candidateId)
        return void (await settle(target, { ok: false, reason }))
      const { t } = latest.current
      await tellUser(t("title"), t("errors.rememberFailed"))
    }

    const openMemory = async (candidateId: string, request: SelectionRequest) => {
      await requireCandidate(candidateId, request.signal)
      const result = await remembered.get(candidateId)
      const id = result?.ok ? result.memoryId : undefined
      await bringForward(candidateId, request, () => {
        router.push(id ? `/memory?id=${encodeURIComponent(id)}` : "/memory")
      })
    }

    /**
     * Read aloud through the `speech` port (ADR-0250 §14). The request itself is
     * over once playback starts; from then on `speech` can stop it.
     */
    const speak = async ({ candidateId, requestId }: Target, { signal }: SelectionRequest) => {
      speech?.stop()
      let ended = false
      let unwatch: (() => void) | undefined
      let stopPlayback: (() => void) | undefined
      let heartbeat: ReturnType<typeof setInterval> | undefined
      const report = (state: {
        playing: boolean
        progress?: number
        errorCode?: SelectionSpeechErrorCode
      }) =>
        void sendSelectionControl(SELECTION_SPEECH_EVENT, {
          candidateId,
          requestId,
          ...state,
        }).catch(() => {})
      const end = (errorCode?: SelectionSpeechErrorCode) => {
        if (ended) return
        ended = true
        clearInterval(heartbeat)
        unwatch?.()
        if (speech === playback) speech = null
        if (alive) report({ playing: false, ...(errorCode ? { errorCode } : {}) })
      }
      const playback = {
        requestId,
        stop(errorCode?: SelectionSpeechErrorCode) {
          if (ended) return
          end(errorCode)
          stopPlayback?.()
        },
      }
      speech = playback
      signal.addEventListener(
        "abort",
        () => playback.stop(timedOut(signal) ? "failed" : undefined),
        { once: true }
      )
      try {
        const [port, candidate] = await Promise.all([
          loadPort("speech"),
          requireCandidate(candidateId, signal),
        ])
        if (ended) return
        if (!port) return end("disabled")
        if (!candidate.text.trim()) return end()
        await new Promise<void>((started) => {
          let progress: number | undefined
          unwatch = port.readAloud.watchSelection(candidateId, (update) => {
            if (ended) return
            if (!update.playing) {
              end(update.error ? classifySpeechError(update.error) : undefined)
              return started()
            }
            progress = update.progress
            report({ playing: true, progress })
            heartbeat ??= setInterval(
              () => report({ playing: true, progress }),
              SELECTION_SPEECH_HEARTBEAT_MS
            )
            started()
          })
          stopPlayback = () => port.readAloud.stopSelection(candidateId)
          port.readAloud
            .speakSelection({
              candidateId,
              text: candidate.text,
              beforeStart: async () => {
                await requireCandidate(candidateId, signal)
                if (ended) throw new StaleSelectionError()
              },
            })
            .then(
              () => {
                // Back without a sound: speech is off, or audio focus refused it.
                if (!heartbeat) end("disabled")
                started()
              },
              (error) => {
                end(classifySpeechError(error))
                started()
              }
            )
        })
      } catch (error) {
        end(classifySpeechError(error))
      }
    }

    const reportExecution = async (
      request: SelectionActionRequestPayload,
      execution: Execution,
      signal: AbortSignal
    ) => {
      const { result, ...rest } = execution
      // The result itself goes through a caller-checked store, not through an event.
      if (result) {
        await selectionActionResult(request.candidateId, request.requestId, {
          ...request,
          ...execution,
        })
        signal.throwIfAborted()
        assertOwner()
      }
      await sendSelectionControl(SELECTION_ACTION_RESULT_EVENT, {
        ...request,
        ...(result ? { ok: true, stored: true } : rest),
      })
    }

    /** Actions the user lets replace text without asking. Inert until a build can replace. */
    const replacesDirectly = async (...ids: string[]) => {
      const allowlist = (await getPref<string[]>(SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF)) ?? []
      return ids.some((id) => allowlist.includes(id))
    }

    const rewriteSelection = async (
      actionId: string,
      mode: EnhanceMode,
      candidate: ExternalSelectionCandidate,
      signal: AbortSignal
    ): Promise<Execution> => {
      const appSettings = useSettingsStore.getState().settings
      const override = appSettings?.composerAssistance?.model
      const client =
        buildUtilityLlmClient({
          session: null,
          appSettings,
          override,
          featureId: "selection-rewrite",
        }) ?? buildHeadlessTurnLlmClient({ session: null, override, label: "Selection rewrite" })
      if (!client) return { ok: false, error: "noModel" }
      const rewrite = await rewriteDocumentText(candidate.text, mode, { client, signal })
      if (rewrite.kind === "skipped") return { ok: false, error: REWRITE_SKIPPED[rewrite.reason] }
      const model = client.model || override?.model
      const cognia = latest.current.t("cogniaAttribution")
      return {
        ok: true,
        result:
          rewrite.kind === "variants"
            ? { kind: "variants", variants: rewrite.variants }
            : { kind: "text", text: rewrite.text },
        attribution: model ? `${cognia} · ${model}` : cognia,
        output: "replace",
        directReplaceAllowed: await replacesDirectly(REWRITE_ACTION_ID, actionId),
      }
    }

    const runPluginAction = async (
      request: SelectionActionRequestPayload,
      candidate: ExternalSelectionCandidate,
      signal: AbortSignal
    ): Promise<Execution> => {
      const { t, locale, pluginActions } = latest.current
      // The toolbar offers from its own copy of the list, which may be older.
      const entry = pluginActions.find((action) => action.fullId === request.actionId)
      if (!entry?.selection || getQuickAction(entry.fullId) !== entry) {
        return { ok: false, error: "unavailable" }
      }
      const { output } = entry.selection
      const actionTitle = pluginActionTitle(entry, locale)
      try {
        const result = await executePluginSelectionQuickAction(
          entry,
          candidate,
          classifySelection(candidate.text, { uiLocale: locale }),
          {
            signal,
            validate: async () => {
              await requireCandidate(candidate.id, signal)
            },
            assertCurrent: assertOwner,
            emitConsent: async (prompt) => {
              await requireCandidate(candidate.id, signal)
              consentPrompts.set(request.requestId, prompt.requestId)
              await sendSelectionControl(SELECTION_CONSENT_EVENT, {
                candidateId: candidate.id,
                actionRequestId: request.requestId,
                promptId: prompt.requestId,
                pluginId: entry.pluginId,
                pluginName: pluginDisplayName(entry.pluginId),
                actionTitle,
                output,
              } satisfies SelectionConsentPayload)
            },
            reason: t("permissionRequest", { title: actionTitle }),
          }
        )
        if (getQuickAction(entry.fullId) !== entry) return { ok: false, error: "unavailable" }
        return {
          ok: true,
          result: result || undefined,
          attribution: pluginDisplayName(entry.pluginId),
          output,
          directReplaceAllowed: output === "replace" && (await replacesDirectly(entry.fullId)),
        }
      } finally {
        consentPrompts.delete(request.requestId)
      }
    }

    const executeAction = (payload: SelectionActionRequestPayload) =>
      answer(
        payload,
        async (request) => {
          const { actionId, candidateId } = payload
          if (actionId === SELECTION_OPEN_MEMORY_ACTION_ID) {
            await openMemory(candidateId, request)
            return reportExecution(payload, { ok: true }, request.signal)
          }
          const candidate = await requireCandidate(candidateId, request.signal)
          const mode = ENHANCE_MODES.find((id) => actionId === `${REWRITE_ACTION_ID}:${id}`)
          const execution = mode
            ? await rewriteSelection(actionId, mode, candidate, request.signal)
            : await runPluginAction(payload, candidate, request.signal)
          await requireCandidate(candidateId, request.signal)
          await reportExecution(payload, execution, request.signal)
        },
        (error, signal) =>
          reportExecution(
            payload,
            { ok: false, error: executionError(error, signal) },
            signal
          ).catch(() => {})
      )

    const openResult = (payload: SelectionOpenResultPayload) => {
      const acknowledge = (ok: boolean, reason?: string) =>
        sendSelectionControl(SELECTION_OPEN_RESULT_ACK_EVENT, {
          requestId: payload.requestId,
          candidateId: payload.candidateId,
          ok,
          ...(reason ? { reason } : {}),
        }).catch(() => {})
      return answer(
        payload,
        async (request) => {
          await openGeneratedResult(payload, request)
          await acknowledge(true)
        },
        (error, signal) => acknowledge(false, failureReason(error, signal))
      )
    }

    const runStage = (payload: SelectionLiveStagePayload) => {
      switch (payload.action.kind) {
        case "speak":
          // Reports every ending itself, as playback state.
          return answer(
            payload,
            (request) => speak(payload, request),
            () => {}
          )
        case "remember":
          return answer(
            payload,
            (request) => rememberSelection(payload, request),
            (error, signal) => failRemember(payload, failureReason(error, signal))
          )
        default:
          return answer(
            payload,
            async (request) => {
              await stageIntoComposer(payload, request)
              await settle(payload, { ok: true })
            },
            (error, signal) => settle(payload, { ok: false, reason: failureReason(error, signal) })
          )
      }
    }

    const stopSpeech = (requestId: string) => {
      if (speech?.requestId === requestId) speech.stop()
      else requests.cancel(requestId)
    }

    const unlistens: Array<() => void | Promise<void>> = []
    const track = (dispose: () => void | Promise<void>) => {
      if (alive) unlistens.push(dispose)
      else safeUnlisten(dispose)
    }
    const control = <T,>(event: string, handler: (payload: T) => unknown) =>
      listenSelectionControl<T>(event, ({ payload }) => {
        if (alive) void handler(payload)
      }).then(track)
    void Promise.all([
      listen<SelectionActionCatalogRequest>(
        SELECTION_ACTION_CATALOG_REQUEST_EVENT,
        ({ payload }) => {
          if (!alive || !catalog.current || catalog.current.revision === payload.revision) return
          void sendSelectionControl(SELECTION_ACTION_CATALOG_EVENT, catalog.current).catch(() => {})
        }
      ).then(track),
      listen<SelectionCaptureFailedPayload>(SELECTION_CAPTURE_FAILED_EVENT, ({ payload }) => {
        if (!alive) return
        const { t } = latest.current
        const empty = payload.source === "clipboard" && payload.reason === "noText"
        void tellUser(t("title"), t(`captureFailed.${empty ? "clipboardEmpty" : payload.reason}`))
      }).then(track),
      control<SelectionLiveStagePayload>(SELECTION_STAGE_EVENT, runStage),
      control<SelectionActionRequestPayload>(SELECTION_ACTION_REQUEST_EVENT, executeAction),
      control<SelectionOpenResultPayload>(SELECTION_OPEN_RESULT_EVENT, openResult),
      control<{ requestId: string }>(SELECTION_ACTION_CANCEL_EVENT, ({ requestId }) =>
        stopSpeech(requestId)
      ),
      control<{ requestId: string }>(SELECTION_SPEECH_STOP_EVENT, ({ requestId }) =>
        stopSpeech(requestId)
      ),
      control<PluginConsentResponse & { actionRequestId: string; promptId: string }>(
        SELECTION_CONSENT_RESPONSE_EVENT,
        ({ actionRequestId, promptId, allow, persist }) => {
          if (consentPrompts.get(actionRequestId) !== promptId) return
          getPluginConsentBroker().respond(promptId, { allow, persist })
        }
      ),
    ]).then(
      () => {
        if (alive) markBootCapabilityReady("selection-toolbar-host")
      },
      (error) => {
        if (!alive) return
        markBootCapabilityFailed(
          "selection-toolbar-host",
          error instanceof Error ? error : new Error(String(error))
        )
      }
    )
    const retire = () => {
      requests.abortAll()
      speech?.stop()
    }
    const unsubscribeAccount = useAccountStore.subscribe((account) => {
      if (
        !account.locked &&
        account.accountRevision === owner.accountRevision &&
        account.unlockedAccountId === owner.unlockedAccountId
      ) {
        return
      }
      retire()
      void getCurrentSelectionCandidate()
        .then((shown) => shown && finishSelectionToolbar(shown.id))
        .catch(() => {})
    })

    return () => {
      alive = false
      retire()
      unsubscribeAccount()
      unlistens.forEach(safeUnlisten)
    }
  }, [accountRevision, router, unlockedAccountId])

  return null
}

export default SelectionToolbarInitializer
