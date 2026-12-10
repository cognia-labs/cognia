"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { recordRightPanelAction } from "@/lib/telemetry/right-panel-telemetry"
import { useDocsProvidersRevision } from "@/hooks/chat/use-docs-providers"
import { useHostProfile } from "@/hooks/use-host-profile"
import { useKeptCopySource } from "@/hooks/chat/use-remote-doc-kept-copy-source"
import { getDocsProvider } from "@/lib/docs-providers"
import {
  accountMatchesBinding,
  resolveDocsAccountBinding,
} from "@/lib/docs-providers/account-binding"
import { resolveKeptCopyConnection } from "@/lib/docs-providers/kept-copy-source"
import { docsProviderReach } from "@/lib/docs-providers/reach"
import {
  DocsProviderError,
  type DocsProviderAccount,
  type DocsProviderAccountBinding,
  type DocsProviderErrorCode,
  type RemoteDocCommentMutationReceipt,
  type RemoteDocCreateCommentInput,
  type RemoteDocRef,
  type RemoteDocReplyCommentInput,
  type RemoteDocResolveCommentInput,
  type RemoteDocSuggestEditInput,
} from "@/lib/docs-providers/types"
import {
  bindDockDocument,
  documentMemory,
  dropDocumentIdentity,
  invalidateDocument,
  subscribeDockDocumentLifecycle,
  trackDocumentRequest,
  updateDocumentMemory,
  useDockDocumentCache,
} from "@/lib/artifacts/dock-documents"
import { useDockDocumentsStore, type DockDocumentTab } from "@/stores/artifact/dock-documents-store"
import { useChatStore } from "@/stores/chat"

export type DocumentCommentsState =
  "idle" | "loading" | "refreshing" | "ready" | "error" | "unsupported"

export type DocumentCommentsFilter = "all" | "open" | "resolved"

export function useDocumentComments(sessionId: string, tab: DockDocumentTab) {
  useDocsProvidersRevision()
  const source = useKeptCopySource(tab.remoteDocument)
  const provider = getDocsProvider(tab.providerId)
  const profile = useHostProfile()
  const reach = docsProviderReach(provider ?? { hosts: [] }, profile)
  const memory = useDockDocumentCache((state) => state.byId[tab.id])

  const [filter, setFilter] = useState<DocumentCommentsFilter>("all")
  const [accounts, setAccounts] = useState<DocsProviderAccount[] | null>(null)
  const [operation, setOperation] = useState<{
    phase: DocumentCommentsState
    generation?: number
    error?: DocsProviderErrorCode
  }>({ phase: "idle" })
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<DocsProviderErrorCode | null>(null)
  const [lastReceipt, setLastReceipt] = useState<RemoteDocCommentMutationReceipt | null>(null)

  const requestId = useRef(0)
  const autoFetched = useRef<string | null>(null)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    subscribeDockDocumentLifecycle()
    return () => {
      mounted.current = false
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
          (doc) => doc.id === tab.id && doc.view === "comments"
        ),
    [sessionId, tab.id]
  )

  const buildRef = useCallback(
    (binding: DocsProviderAccountBinding): RemoteDocRef => ({
      providerId: tab.providerId,
      kind: tab.resourceKind,
      id: tab.resourceId,
      title: tab.title,
      url: tab.url || undefined,
      sourceType: tab.sourceType,
      accountBinding: { ...binding },
    }),
    [tab]
  )

  const resolveBindingForCall = useCallback(
    async (
      choice?: DocsProviderAccountBinding
    ): Promise<DocsProviderAccountBinding | undefined> => {
      if (!provider) return undefined
      let resolvedChoice = choice
      if (tab.remoteDocument?.connectionScoped) {
        const connection = await resolveKeptCopyConnection(tab.remoteDocument)
        if (!connection || !currentTab()) return undefined
        resolvedChoice = {
          accountId: connection.id,
          authorizationEpoch: String(connection.revision),
        }
      }
      const storedBinding = resolvedChoice ?? documentMemory(tab.id).binding
      if (storedBinding && provider.resolveLegacyAccount) {
        const resolved = await resolveDocsAccountBinding(provider, storedBinding, undefined, {
          credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        })
        if (!currentTab()) return undefined
        if (resolved) resolvedChoice = resolved
      }
      return resolvedChoice ?? documentMemory(tab.id).binding
    },
    [currentTab, provider, tab.id, tab.remoteDocument]
  )

  const refresh = useCallback(
    async (choice?: DocsProviderAccountBinding, statusOverride?: DocumentCommentsFilter) => {
      if (
        !provider ||
        !provider.listComments ||
        !reach.available ||
        !source.canReopen ||
        !currentTab()
      )
        return
      let resolvedChoice: DocsProviderAccountBinding | undefined
      try {
        resolvedChoice = await resolveBindingForCall(choice)
      } catch (error) {
        if (mounted.current && currentTab()) {
          setOperation({
            phase: "error",
            generation: documentMemory(tab.id).generation,
            error: error instanceof DocsProviderError ? error.code : "network",
          })
        }
        return
      }
      if (resolvedChoice && choice) bindDockDocument(tab.id, resolvedChoice)
      else if (resolvedChoice && !documentMemory(tab.id).binding)
        bindDockDocument(tab.id, resolvedChoice)
      else invalidateDocument(tab.id)

      const controller = new AbortController()
      const attempt = ++requestId.current
      const captured = documentMemory(tab.id)
      const binding = resolvedChoice ?? captured.binding
      const effectiveStatus = statusOverride ?? filter
      if (binding) {
        autoFetched.current = JSON.stringify([
          tab.id,
          binding.accountId,
          binding.authorizationEpoch,
          captured.generation,
        ])
      }
      const untrack = trackDocumentRequest(tab.id, controller)
      const alive = () =>
        mounted.current &&
        !controller.signal.aborted &&
        currentTab() &&
        requestId.current === attempt &&
        useDockDocumentCache.getState().byId[tab.id]?.generation === captured.generation
      const phase = memory?.comments ? "refreshing" : "loading"
      setOperation({ phase, generation: captured.generation })
      try {
        if (!binding) {
          const available = await provider.listAccounts({
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          })
          if (alive()) {
            setAccounts(available)
            setOperation({ phase: "idle", generation: captured.generation })
          }
          return
        }
        const verify = async () => {
          const available = await provider.listAccounts({
            credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          })
          if (!alive()) return false
          if (!available.some((account) => accountMatchesBinding(account, binding))) {
            dropDocumentIdentity(tab.id)
            setAccounts(available)
            setOperation({
              phase: "error",
              generation: documentMemory(tab.id).generation,
              error: "notAuthorized",
            })
            return false
          }
          const held = useDockDocumentCache.getState().byId[tab.id]?.binding
          return Boolean(
            held &&
            held.accountId === binding.accountId &&
            held.authorizationEpoch === binding.authorizationEpoch
          )
        }
        if (!(await verify())) return
        const result = await provider.listComments(buildRef(binding), {
          accountId: binding.accountId,
          credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          expectedAuthorizationEpoch: binding.authorizationEpoch,
          status: effectiveStatus,
          signal: controller.signal,
        })
        if (!(await verify())) return
        updateDocumentMemory(tab.id, {
          comments: result,
          ...(result.documentRevision ? { remoteRevision: result.documentRevision } : {}),
        })
        setAccounts(null)
        setOperation({ phase: "ready", generation: captured.generation })
      } catch (error) {
        if (alive()) {
          setOperation({
            phase: "error",
            generation: captured.generation,
            error: error instanceof DocsProviderError ? error.code : "network",
          })
        }
      } finally {
        untrack()
        controller.abort()
      }
    },
    [
      buildRef,
      currentTab,
      filter,
      memory?.comments,
      provider,
      reach.available,
      resolveBindingForCall,
      source.canReopen,
      tab.id,
    ]
  )

  const binding = memory?.binding
  useEffect(() => {
    if (
      memory?.comments ||
      !binding ||
      !provider?.listComments ||
      !reach.available ||
      !source.canReopen ||
      !currentTab() ||
      (operation.generation === memory?.generation &&
        ["loading", "refreshing"].includes(operation.phase))
    ) {
      return
    }
    const key = JSON.stringify([
      tab.id,
      binding.accountId,
      binding.authorizationEpoch,
      memory?.generation,
    ])
    if (autoFetched.current === key) return
    autoFetched.current = key
    void Promise.resolve().then(() => {
      if (autoFetched.current === key) return refresh()
    })
  }, [
    binding,
    currentTab,
    memory?.comments,
    memory?.generation,
    operation.generation,
    operation.phase,
    provider?.listComments,
    reach.available,
    refresh,
    source.canReopen,
    tab.id,
  ])

  const runMutation = useCallback(
    async (
      actionKey: string,
      execute: (
        ref: RemoteDocRef,
        callOpts: {
          accountId: string
          expectedAuthorizationEpoch?: string
          credentialContext: { localAuthorization: typeof LOCAL_PERSON_RUN }
          signal: AbortSignal
        }
      ) => Promise<RemoteDocCommentMutationReceipt>
    ): Promise<RemoteDocCommentMutationReceipt | null> => {
      if (!provider || !reach.available || !source.canReopen || !currentTab()) return null
      const activeBinding = documentMemory(tab.id).binding
      if (!activeBinding) {
        setActionError("notAuthorized")
        void recordRightPanelAction({
          surface: "chat-dock",
          panelCategory: "document",
          actionKind: actionKey === "suggest" ? "apply-change" : "comment",
          outcome: "failed",
          confirmationKind: "none",
          reasonCode: "not-authorized",
        })
        return null
      }
      setBusyAction(actionKey)
      setActionError(null)
      const controller = new AbortController()
      const untrack = trackDocumentRequest(tab.id, controller)
      try {
        const available = await provider.listAccounts({
          credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        })
        if (!mounted.current || controller.signal.aborted || !currentTab()) return null
        if (!available.some((account) => accountMatchesBinding(account, activeBinding))) {
          dropDocumentIdentity(tab.id)
          setAccounts(available)
          setActionError("notAuthorized")
          void recordRightPanelAction({
            surface: "chat-dock",
            panelCategory: "document",
            actionKind: actionKey === "suggest" ? "apply-change" : "comment",
            outcome: "failed",
            confirmationKind: "none",
            reasonCode: "not-authorized",
          })
          return null
        }
        const receipt = await execute(buildRef(activeBinding), {
          accountId: activeBinding.accountId,
          expectedAuthorizationEpoch: activeBinding.authorizationEpoch,
          credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
          signal: controller.signal,
        })
        // Persist the remote revision and record the real provider completion
        // receipt BEFORE checking whether this tab is still mounted/selected,
        // so switching tabs mid-request never drops a completed comment (#17).
        if (receipt.documentRevision) {
          updateDocumentMemory(tab.id, { remoteRevision: receipt.documentRevision })
        }
        if (receipt.operation === "suggest-edit" && receipt.bodyStatus === "applied") {
          void recordRightPanelAction({
            surface: "chat-dock",
            panelCategory: "document",
            actionKind: "apply-change",
            outcome: "succeeded",
            confirmationKind: "provider-receipt",
          })
        }
        const commentApplied = receipt.commentStatus === "applied"
        void recordRightPanelAction({
          surface: "chat-dock",
          panelCategory: "document",
          actionKind: "comment",
          outcome: commentApplied ? "succeeded" : "failed",
          confirmationKind: "provider-receipt",
          ...(commentApplied ? {} : { reasonCode: "provider-error" }),
        })
        // Return `null` when unmounted or switched away so callers do not call
        // React `setState` on an unmounted/background view after we recorded the receipt.
        if (!mounted.current || !currentTab()) return null
        setLastReceipt(receipt)
        await refresh()
        return receipt
      } catch (error) {
        const code = error instanceof DocsProviderError ? error.code : "network"
        void recordRightPanelAction({
          surface: "chat-dock",
          panelCategory: "document",
          actionKind: "comment",
          outcome: "failed",
          confirmationKind: "none",
          reasonCode:
            code === "notAuthorized"
              ? "not-authorized"
              : code === "notFound"
                ? "not-found"
                : "network",
        })
        if (mounted.current && currentTab()) {
          setActionError(code)
        }
        return null
      } finally {
        untrack()
        controller.abort()
        if (mounted.current) setBusyAction(null)
      }
    },
    [buildRef, currentTab, provider, reach.available, refresh, source.canReopen, tab.id]
  )

  const createComment = useCallback(
    (input: RemoteDocCreateCommentInput) => {
      if (!provider?.createComment) return Promise.resolve(null)
      return runMutation("create", (ref, opts) => provider.createComment!(ref, input, opts))
    },
    [provider, runMutation]
  )

  const replyToComment = useCallback(
    (input: RemoteDocReplyCommentInput) => {
      if (!provider?.replyToComment) return Promise.resolve(null)
      return runMutation(`reply:${input.commentId}`, (ref, opts) =>
        provider.replyToComment!(ref, input, opts)
      )
    },
    [provider, runMutation]
  )

  const setResolved = useCallback(
    (input: RemoteDocResolveCommentInput) => {
      if (!provider?.setCommentResolved) return Promise.resolve(null)
      return runMutation(`resolve:${input.commentId}`, (ref, opts) =>
        provider.setCommentResolved!(ref, input, opts)
      )
    },
    [provider, runMutation]
  )

  const suggestEdit = useCallback(
    (input: RemoteDocSuggestEditInput) => {
      if (!provider?.suggestEdit) return Promise.resolve(null)
      return runMutation("suggest", (ref, opts) => provider.suggestEdit!(ref, input, opts))
    },
    [provider, runMutation]
  )

  const changeFilter = useCallback(
    (next: DocumentCommentsFilter) => {
      setFilter(next)
      if (documentMemory(tab.id).binding && provider?.listComments) {
        void refresh(undefined, next)
      }
    },
    [provider?.listComments, refresh, tab.id]
  )

  const validOperation =
    operation.generation === memory?.generation ? operation : { phase: "idle" as const }
  const unsupported = Boolean(provider) && !provider?.listComments
  const state: DocumentCommentsState = unsupported
    ? "unsupported"
    : ["loading", "refreshing"].includes(validOperation.phase)
      ? validOperation.phase
      : memory?.comments
        ? "ready"
        : validOperation.phase

  return {
    state,
    provider,
    reach,
    result: memory?.comments,
    remoteRevision: memory?.remoteRevision ?? memory?.comments?.documentRevision,
    accounts,
    filter,
    setFilter: changeFilter,
    refresh,
    createComment,
    replyToComment,
    setResolved,
    suggestEdit,
    busyAction,
    actionError,
    lastReceipt,
    dismissReceipt: useCallback(() => setLastReceipt(null), []),
    error: !provider
      ? ("notConfigured" as const)
      : "error" in validOperation
        ? validOperation.error
        : undefined,
  }
}
