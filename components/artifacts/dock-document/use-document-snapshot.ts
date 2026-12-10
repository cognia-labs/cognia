"use client"

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  beginRightPanelAttempt,
  recordRightPanelAction,
  type RightPanelReasonCode,
} from "@/lib/telemetry/right-panel-telemetry"

import { useDocsProvidersRevision } from "@/hooks/chat/use-docs-providers"
import { requestComposerDocument } from "@/lib/chat/composer-document-request"
import { useCallback, useEffect, useRef, useState } from "react"
import { useHostProfile } from "@/hooks/use-host-profile"
import { getDocsProvider } from "@/lib/docs-providers"
import {
  accountMatchesBinding,
  resolveDocsAccountBinding,
} from "@/lib/docs-providers/account-binding"
import { docsProviderReach } from "@/lib/docs-providers/reach"
import {
  DocsProviderError,
  type DocsProviderAccount,
  type DocsProviderAccountBinding,
  type DocsProviderErrorCode,
  type RemoteDocContent,
} from "@/lib/docs-providers/types"
import { useLiveQuery } from "dexie-react-hooks"
import { getSessionAsset, getSessionAssetMetadata } from "@/lib/db/session-assets"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import { unwrapUntrustedContent } from "@/lib/web/untrusted-content"
import {
  bindDockDocument,
  documentMemory,
  dropDocumentIdentity,
  invalidateDocument,
  subscribeDockDocumentLifecycle,
  trackDocumentRequest,
  updateDocumentMemory,
  useDockDocumentCache,
  type DockDocumentSnapshotContent,
} from "@/lib/artifacts/dock-documents"
import { useDockDocumentsStore, type DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useChatStore } from "@/stores/chat"
import {
  captureKeptCopyProvenance,
  recordKeptCopySourceFailure,
  resolveKeptCopyConnection,
} from "@/lib/docs-providers/kept-copy-source"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"

export type DocumentSnapshotState =
  "idle" | "resolving" | "loading" | "refreshing" | "ready" | "partial" | "empty" | "error"
export type DocumentRefreshTrigger = "auto" | "manual"
export type DocumentRefreshOutcome = "idle" | "in_flight" | "succeeded" | "failed"

function mapDocsErrorReason(code: DocsProviderErrorCode): RightPanelReasonCode {
  switch (code) {
    case "notAuthorized":
      return "not-authorized"
    case "notFound":
      return "not-found"
    case "network":
      return "network"
    default:
      return "provider-error"
  }
}

async function assetSnapshot(
  sessionId: string,
  tab: DockDocumentTab
): Promise<{ content: DockDocumentSnapshotContent; revision: number } | undefined> {
  if (!tab.snapshotRef) return undefined
  const asset = await getSessionAsset(sessionId, tab.snapshotRef.assetId)
  if (!asset) throw new DocsProviderError("notFound")
  const extraction = asset.extractedContent
  const extracted = extraction?.segments.map((segment) => segment.text).join("\n\n")
  const text = extracted || new TextDecoder("utf-8").decode(await readBlobAsArrayBuffer(asset.blob))
  const truncated = text.includes("[Truncated by Cognia:")
  const incomplete = /\[Incomplete by Cognia: ([a-z, -]+)\./.exec(text)?.[1].split(", ") ?? []
  const reasons = [
    ...new Set([
      ...(extraction && extraction.status !== "ready"
        ? extraction.issues?.length
          ? extraction.issues
          : ["parse-degraded"]
        : []),
      ...incomplete,
      ...(truncated ? ["budget"] : []),
    ]),
  ]
  return {
    revision: asset.revision,
    content: {
      title: tab.title || asset.filename,
      text: unwrapUntrustedContent(text),
      format:
        /csv/i.test(asset.mediaType) || /\.csv$/i.test(asset.filename)
          ? "csv"
          : /markdown/i.test(asset.mediaType) || /\.md$/i.test(asset.filename)
            ? "markdown"
            : "text",
      fetchedAt: asset.createdAt,
      origin: "sent",
      truncated,
      completeness: reasons.length ? { status: "partial", reasons } : { status: "complete" },
    },
  }
}

export function useDocumentSnapshot(sessionId: string, tab: DockDocumentTab) {
  useDocsProvidersRevision()
  const source = useKeptCopySource(tab.remoteDocument)
  const provider = getDocsProvider(tab.providerId)
  const profile = useHostProfile()
  const reach = docsProviderReach(provider ?? { hosts: [] }, profile)
  const memory = useDockDocumentCache((state) => state.byId[tab.id])
  const [operation, setOperation] = useState<{
    phase: DocumentSnapshotState
    generation?: number
    error?: DocsProviderErrorCode
    refreshOutcome?: DocumentRefreshOutcome
    refreshTrigger?: DocumentRefreshTrigger
  }>({ phase: "idle", refreshOutcome: "idle" })
  const [accounts, setAccounts] = useState<DocsProviderAccount[] | null>(null)
  const showLatest = memory?.showing !== "sent"
  const setShowLatest = useCallback(
    (latest: boolean) => updateDocumentMemory(tab.id, { showing: latest ? "latest" : "sent" }),
    [tab.id]
  )
  const requestId = useRef(0)
  const autoFetched = useRef<string | null>(null)
  const mounted = useRef(false)
  const activeTelemetryAttemptRef = useRef<ReturnType<typeof beginRightPanelAttempt> | null>(null)
  const latest = memory?.latest
  const sent = memory?.sent ?? (memory?.seed?.origin === "sent" ? memory.seed : undefined)
  const content = !showLatest && sent ? sent : (latest ?? sent ?? memory?.seed)

  useEffect(() => {
    mounted.current = true
    subscribeDockDocumentLifecycle()
    return () => {
      mounted.current = false
      activeTelemetryAttemptRef.current?.abandon()
      activeTelemetryAttemptRef.current = null
      invalidateDocument(tab.id)
    }
  }, [tab.id])

  const currentTab = useCallback(
    () =>
      useChatStore.getState().activeSessionId === sessionId &&
      useDockDocumentsStore.getState().bySession[sessionId]?.activeDocumentTabId === tab.id &&
      useDockDocumentsStore
        .getState()
        .bySession[sessionId]?.documents.some(
          (doc) => doc.id === tab.id && doc.view === "snapshot"
        ),
    [sessionId, tab.id]
  )

  const snapshotAssetId = tab.snapshotRef?.assetId
  // Watch the asset the sent snapshot came from: removing it from the
  // conversation, or a new revision, must not leave the old body on screen.
  const watchedAsset = useLiveQuery(
    async () =>
      snapshotAssetId
        ? ((await getSessionAssetMetadata(sessionId, snapshotAssetId).catch(() => undefined)) ??
          null)
        : undefined,
    [sessionId, snapshotAssetId]
  )
  const sourceRemoved = !!snapshotAssetId && watchedAsset === null
  useEffect(() => {
    if (watchedAsset === undefined) return
    const held = useDockDocumentCache.getState().byId[tab.id]
    if (!held?.sent || held.sentRevision === undefined) return
    if (watchedAsset === null || watchedAsset.revision !== held.sentRevision) {
      invalidateDocument(tab.id)
      updateDocumentMemory(tab.id, { sent: undefined, sentRevision: undefined })
    }
  }, [tab.id, watchedAsset])

  const needsAsset = !!tab.snapshotRef && !sent && !sourceRemoved
  useEffect(() => {
    if (!needsAsset) return
    const controller = new AbortController()
    const untrack = trackDocumentRequest(tab.id, controller)
    const captured = documentMemory(tab.id)
    const attempt = requestId.current
    const current = () =>
      mounted.current &&
      !controller.signal.aborted &&
      currentTab() &&
      attempt === requestId.current &&
      useDockDocumentCache.getState().byId[tab.id]?.generation === captured.generation
    void (async () => {
      await Promise.resolve()
      if (!current()) return
      if (attempt === 0) setOperation({ phase: "resolving", generation: captured.generation })
      try {
        const snapshot = await assetSnapshot(sessionId, tab)
        if (current() && snapshot) {
          updateDocumentMemory(tab.id, { sent: snapshot.content, sentRevision: snapshot.revision })
          if (attempt === 0) setOperation({ phase: "ready", generation: captured.generation })
        }
      } catch (error) {
        if (current())
          setOperation({
            phase: "error",
            generation: captured.generation,
            error: error instanceof DocsProviderError ? error.code : "network",
          })
      } finally {
        untrack()
      }
    })()
    return () => {
      controller.abort()
      untrack()
    }
  }, [currentTab, memory?.generation, needsAsset, sessionId, tab])

  const refresh = useCallback(
    async (choice?: DocsProviderAccountBinding, options?: { trigger?: DocumentRefreshTrigger }) => {
      if (!provider || !reach.available || !source.canReopen || !currentTab()) return
      const trigger: DocumentRefreshTrigger = options?.trigger ?? "manual"
      const hadCachedContent = Boolean(content)
      activeTelemetryAttemptRef.current?.settle("cancelled", { reasonCode: "superseded" })
      const telemetryAttempt = beginRightPanelAttempt({
        surface: "chat-dock",
        entry: trigger === "auto" ? "auto-refresh" : "manual-refresh",
        panelCategory: "document",
        warmth: hadCachedContent ? "warm" : "cold",
      })
      activeTelemetryAttemptRef.current = telemetryAttempt
      const recordManualFailure = (reasonCode: RightPanelReasonCode) => {
        if (trigger !== "manual") return
        void recordRightPanelAction({
          surface: "chat-dock",
          panelCategory: "document",
          actionKind: "refresh",
          outcome: "failed",
          confirmationKind: "none",
          reasonCode,
        })
      }
      try {
        if (tab.remoteDocument?.connectionScoped) {
          const connection = await resolveKeptCopyConnection(tab.remoteDocument)
          if (!currentTab()) {
            void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
            return
          }
          if (!connection) {
            void telemetryAttempt.settle("blocked", {
              reasonCode: "not-authorized",
              staleCacheShown: hadCachedContent,
            })
            recordManualFailure("not-authorized")
            return
          }
          // Restore only the captured identity, never another account chosen by coincidence.
          choice = { accountId: connection.id, authorizationEpoch: String(connection.revision) }
        }
        const storedBinding = choice ?? documentMemory(tab.id).binding
        if (storedBinding && provider.resolveLegacyAccount) {
          const resolved = await resolveDocsAccountBinding(provider, storedBinding, undefined, {
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          })
          if (!currentTab()) {
            void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
            return
          }
          if (resolved) choice = resolved
        }
      } catch (error) {
        const errorCode: DocsProviderErrorCode =
          error instanceof DocsProviderError ? error.code : "network"
        const reasonCode = mapDocsErrorReason(errorCode)
        void telemetryAttempt.settle("failed", {
          reasonCode,
          staleCacheShown: hadCachedContent,
        })
        recordManualFailure(reasonCode)
        // Resolving the binding reads the Host (IPC, keyring); a failure there is
        // a retryable preview error, never an unhandled rejection from void refresh().
        if (mounted.current && currentTab())
          setOperation({
            phase: "error",
            generation: documentMemory(tab.id).generation,
            error: errorCode,
            refreshOutcome: "failed",
            refreshTrigger: trigger,
          })
        return
      }
      if (choice) bindDockDocument(tab.id, choice)
      else invalidateDocument(tab.id)
      const controller = new AbortController()
      const attempt = ++requestId.current
      const captured = documentMemory(tab.id)
      const binding = choice ?? captured.binding
      if (binding)
        autoFetched.current = JSON.stringify([
          tab.id,
          binding.accountId,
          binding.authorizationEpoch,
          captured.generation,
        ])
      const untrack = trackDocumentRequest(tab.id, controller)
      const alive = () =>
        mounted.current &&
        !controller.signal.aborted &&
        currentTab() &&
        requestId.current === attempt &&
        useDockDocumentCache.getState().byId[tab.id]?.generation === captured.generation
      const phase = content ? "refreshing" : "loading"
      setOperation({
        phase,
        generation: captured.generation,
        refreshOutcome: "in_flight",
        refreshTrigger: trigger,
      })
      try {
        if (!binding) {
          const available = await provider.listAccounts({
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          })
          if (alive()) {
            setAccounts(available)
            setOperation({
              phase: "idle",
              generation: captured.generation,
              refreshOutcome: "idle",
              refreshTrigger: trigger,
            })
            void telemetryAttempt.settle("blocked", { reasonCode: "not-authorized" })
          } else {
            void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
          }
          return
        }
        // A named account click is the only way to establish a missing binding.
        const verify = async () => {
          const available = await provider.listAccounts({
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          })
          if (!alive()) return false
          if (!available.some((account) => accountMatchesBinding(account, binding))) {
            // Same path as an account-change notice: what this identity read goes too.
            dropDocumentIdentity(tab.id)
            setAccounts(available)
            setOperation({
              phase: "error",
              generation: documentMemory(tab.id).generation,
              error: "notAuthorized",
              refreshOutcome: "failed",
              refreshTrigger: trigger,
            })
            void telemetryAttempt.settle("blocked", {
              reasonCode: "not-authorized",
              staleCacheShown: false,
            })
            recordManualFailure("not-authorized")
            return false
          }
          const held = useDockDocumentCache.getState().byId[tab.id]?.binding
          if (
            !held ||
            held.accountId !== binding.accountId ||
            held.authorizationEpoch !== binding.authorizationEpoch
          )
            return false
          return true
        }
        if (!(await verify())) {
          void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
          return
        }
        if (tab.snapshotRef && !documentMemory(tab.id).sent && !sourceRemoved) {
          const snapshot = await assetSnapshot(sessionId, tab)
          if (!alive()) {
            void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
            return
          }
          if (snapshot)
            updateDocumentMemory(tab.id, {
              sent: snapshot.content,
              sentRevision: snapshot.revision,
            })
        }
        let fetched: RemoteDocContent
        try {
          fetched = await provider.fetch(
            {
              providerId: tab.providerId,
              kind: tab.resourceKind,
              id: tab.resourceId,
              title: tab.title,
              url: tab.url || undefined,
              sourceType: tab.sourceType,
              accountBinding: { ...binding },
            },
            {
              accountId: binding.accountId,
              credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
              expectedAuthorizationEpoch: binding.authorizationEpoch,
              signal: controller.signal,
            }
          )
        } catch (error) {
          // A missing local snapshot is not evidence of remote deletion. Only the
          // provider read, still under this verified binding, may mark that outcome.
          if (alive() && (await verify()))
            await recordKeptCopySourceFailure(tab.remoteDocument, error)
          throw error
        }
        if (!(await verify())) {
          void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
          return
        }
        const provenance = tab.remoteDocument ?? (await captureKeptCopyProvenance(fetched, binding))
        if (!(await verify())) {
          void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
          return
        }
        const snapshot: DockDocumentSnapshotContent = {
          title: fetched.title,
          text: unwrapUntrustedContent(fetched.text),
          format: fetched.format,
          fetchedAt: Date.now(),
          truncated: fetched.truncated,
          origin: "fetched",
          completeness:
            fetched.completeness?.status === "partial"
              ? { status: "partial", reasons: [...fetched.completeness.reasons] }
              : fetched.truncated
                ? { status: "partial", reasons: ["upstream-truncated"] }
                : { status: "complete" },
        }
        updateDocumentMemory(tab.id, { latest: snapshot, showing: "latest" })
        const descriptor = useDockDocumentsStore
          .getState()
          .bySession[sessionId]?.documents.find((doc) => doc.id === tab.id)
        if (descriptor) {
          useDockDocumentsStore.getState().put(sessionId, {
            ...descriptor,
            ...(fetched.title ? { title: fetched.title } : {}),
            ...(provenance ? { remoteDocument: provenance } : {}),
          })
        }
        setAccounts(null)
        setOperation({
          phase: "ready",
          generation: captured.generation,
          refreshOutcome: "succeeded",
          refreshTrigger: trigger,
        })
        const degraded = snapshot.completeness.status === "partial" || Boolean(snapshot.truncated)
        void telemetryAttempt.settle(
          !snapshot.text.trim() ? "empty" : degraded ? "degraded" : "ready"
        )
        if (trigger === "manual") {
          void recordRightPanelAction({
            surface: "chat-dock",
            panelCategory: "document",
            actionKind: "refresh",
            outcome: "succeeded",
            confirmationKind: "provider-receipt",
          })
        }
      } catch (error) {
        const errorCode: DocsProviderErrorCode =
          error instanceof DocsProviderError ? error.code : "network"
        if (alive()) {
          setOperation({
            phase:
              error instanceof DocsProviderError && error.code === "empty" && !content
                ? "empty"
                : "error",
            generation: captured.generation,
            error: errorCode,
            refreshOutcome: "failed",
            refreshTrigger: trigger,
          })
          // Cached content remaining readable must never mask this refresh failure (#19).
          void telemetryAttempt.settle(
            error instanceof DocsProviderError && error.code === "empty" && !content
              ? "empty"
              : "failed",
            {
              reasonCode: mapDocsErrorReason(errorCode),
              staleCacheShown: Boolean(content),
            }
          )
          if (trigger === "manual") {
            recordManualFailure(mapDocsErrorReason(errorCode))
          }
        } else {
          void telemetryAttempt.settle("cancelled", { reasonCode: "superseded" })
        }
      } finally {
        if (activeTelemetryAttemptRef.current === telemetryAttempt) {
          activeTelemetryAttemptRef.current = null
        }
        untrack()
        controller.abort()
      }
    },
    [
      content,
      currentTab,
      provider,
      reach.available,
      sessionId,
      source.canReopen,
      sourceRemoved,
      tab,
    ]
  )

  const binding = memory?.binding
  useEffect(() => {
    if (
      content ||
      tab.snapshotRef ||
      !binding ||
      !reach.available ||
      !currentTab() ||
      (operation.generation === memory?.generation &&
        ["loading", "refreshing"].includes(operation.phase))
    )
      return
    const key = JSON.stringify([
      tab.id,
      binding.accountId,
      binding.authorizationEpoch,
      memory?.generation,
    ])
    if (autoFetched.current === key) return
    autoFetched.current = key
    void Promise.resolve().then(() => {
      // A manual refresh can replace this generation before this queued task
      // runs. It must not supersede the user's request while capture persists.
      if (autoFetched.current === key) return refresh(undefined, { trigger: "auto" })
    })
  }, [
    binding,
    content,
    currentTab,
    operation.phase,
    operation.generation,
    memory?.generation,
    reach.available,
    refresh,
    tab.id,
    tab.snapshotRef,
  ])

  const canAttach =
    latest?.origin === "fetched" && content === latest && !!binding && reach.available
  const attachToChat = useCallback(async () => {
    if (!provider || !canAttach || !binding || !currentTab()) return false
    const held = documentMemory(tab.id)
    const accounts = await provider
      .listAccounts({ credentialContext: { localAuthorization: LOCAL_PERSON_RUN } })
      .catch(() => [])
    if (!mounted.current || !currentTab() || documentMemory(tab.id).generation !== held.generation)
      return false
    if (!accounts.some((account) => accountMatchesBinding(account, binding))) {
      dropDocumentIdentity(tab.id)
      return false
    }
    return requestComposerDocument({
      sessionId,
      doc: {
        providerId: tab.providerId,
        kind: tab.resourceKind,
        id: tab.resourceId,
        title: latest!.title,
        url: tab.url || undefined,
        sourceType: tab.sourceType,
        accountBinding: { ...binding },
      },
    })
  }, [binding, canAttach, currentTab, latest, provider, sessionId, tab])

  const validOperation =
    operation.generation === memory?.generation ? operation : { phase: "idle" as const }
  const state: DocumentSnapshotState = ["loading", "resolving", "refreshing"].includes(
    validOperation.phase
  )
    ? validOperation.phase
    : content
      ? !content.text.trim()
        ? "empty"
        : content.completeness.status === "partial" || content.truncated
          ? "partial"
          : "ready"
      : validOperation.phase
  return {
    state,
    content,
    sent,
    latest,
    showLatest,
    setShowLatest,
    accounts,
    refresh,
    reach,
    error: !provider
      ? ("notConfigured" as const)
      : "error" in validOperation
        ? validOperation.error
        : undefined,
    refreshFailed: !!content && validOperation.phase === "error",
    refreshOutcome:
      "refreshOutcome" in validOperation && validOperation.refreshOutcome
        ? validOperation.refreshOutcome
        : ("idle" as DocumentRefreshOutcome),
    refreshTrigger:
      "refreshTrigger" in validOperation ? (validOperation.refreshTrigger ?? null) : null,
    sourceRemoved,
    provider,
    canAttach,
    attachToChat,
  }
}
