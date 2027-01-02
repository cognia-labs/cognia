"use client"

import { lazy, Suspense, useEffect, useState } from "react"
import {
  resolveConnectionPrompt,
  subscribeConnectionPrompts,
  type ConnectionPromptState,
} from "@/lib/plugin/auth/connection-prompts"
import { startHostAuthCallbackListeners } from "@/lib/plugin/auth/callback-acceptor"

const ConnectionPickerDialog = lazy(() =>
  import("./connection-picker-dialog").then((m) => ({ default: m.ConnectionPickerDialog }))
)
const ConnectionGrantDialog = lazy(() =>
  import("./connection-grant-dialog").then((m) => ({ default: m.ConnectionGrantDialog }))
)
const ConnectionSignInDialog = lazy(() =>
  import("./connection-sign-in-dialog").then((m) => ({ default: m.ConnectionSignInDialog }))
)
const ConnectionAddScopesDialog = lazy(() =>
  import("./connection-add-scopes-dialog").then((m) => ({ default: m.ConnectionAddScopesDialog }))
)
const ConnectionConfigurationDialog = lazy(() =>
  import("./connection-configuration-dialog").then((m) => ({
    default: m.ConnectionConfigurationDialog,
  }))
)

export function PluginConnectionPromptHost() {
  const [state, setState] = useState<ConnectionPromptState>({ current: null, queue: [] })
  useEffect(() => subscribeConnectionPrompts(setState), [])
  // This surface is mounted by AppRuntime on both desktop and web. Waiters
  // also retain listeners independently until their own attempt settles.
  useEffect(() => startHostAuthCallbackListeners(), [])
  const request = state.current
  if (!request) return null
  const onDismiss = () => resolveConnectionPrompt(request.id, { kind: "dismissed" })
  const dialog =
    request.kind === "configure" || request.kind === "connect-error" ? (
      <ConnectionConfigurationDialog
        key={request.id}
        request={request}
        onResolve={(result) => resolveConnectionPrompt(request.id, result)}
      />
    ) : request.kind === "add-scopes" ? (
      <ConnectionAddScopesDialog
        key={request.id}
        pluginName={request.pluginName}
        accountLabel={request.connection.accountLabel}
        scopes={request.scopes}
        onDismiss={onDismiss}
        onReconnect={() => resolveConnectionPrompt(request.id, { kind: "reconnect" })}
        onDecline={() => resolveConnectionPrompt(request.id, { kind: "denied" })}
      />
    ) : request.kind === "sign-in" ? (
      <ConnectionSignInDialog
        key={request.id}
        pluginName={request.pluginName}
        providerLabel={request.providerLabel}
        scopes={request.scopes}
        onDismiss={onDismiss}
        onSignIn={() => resolveConnectionPrompt(request.id, { kind: "sign-in" })}
      />
    ) : request.kind === "picker" ? (
      <ConnectionPickerDialog
        key={request.id}
        pluginName={request.pluginName}
        candidates={request.candidates}
        unavailable={request.unavailable}
        onDismiss={onDismiss}
        onReconnect={() => resolveConnectionPrompt(request.id, { kind: "reconnect" })}
        onSelect={(ref) => resolveConnectionPrompt(request.id, { kind: "selected", ref })}
      />
    ) : (
      <ConnectionGrantDialog
        key={request.id}
        pluginName={request.pluginName}
        connection={request.connection}
        operations={request.operations}
        scopes={request.scopes}
        onDismiss={onDismiss}
        onApprove={() => resolveConnectionPrompt(request.id, { kind: "approved" })}
        onDecline={() => resolveConnectionPrompt(request.id, { kind: "denied" })}
      />
    )
  return <Suspense fallback={null}>{dialog}</Suspense>
}
