"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { acpTerminalOutput } from "@/lib/native/external-agent"
import { openUrl } from "@/lib/native/opener"
import type {
  AcpAuthMethod,
  AcpAuthStatus,
  AcpTerminalAuthState,
} from "@cognia/plugin-contract/types/agent/external-agent"

export interface ExternalAgentAuthenticationProps {
  agentId: string
  methods: AcpAuthMethod[]
  connected: boolean
  busy?: boolean
  supportsLogout?: boolean
  /** Optional live status snapshot from ACP v1.36+ `auth/status` / `auth/status_update`. */
  authStatus?: AcpAuthStatus
  /**
   * Other configurations that share this one's runtime state (ADR-0216): the
   * same CLI login, so signing out here signs them out too.
   */
  sharedStateAgentNames?: readonly string[]
  onBusyChange?: (busy: boolean) => void
  authenticate: (methodId: string) => Promise<void>
  getTerminalAuthState: () => AcpTerminalAuthState | undefined
  cancelTerminalAuthentication: () => Promise<void>
  logout: () => Promise<void>
}

/** Native terminal authentication remains agent-owned; output never enters chat history. */
export function ExternalAgentAuthentication(props: ExternalAgentAuthenticationProps) {
  return <AuthenticationSession key={props.agentId} {...props} />
}

function AuthenticationSession(props: ExternalAgentAuthenticationProps) {
  const t = useTranslations("externalAgent.authentication")
  const [state, setState] = useState<AcpTerminalAuthState>()
  const [output, setOutput] = useState("")
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState(false)
  const [signedOut, setSignedOut] = useState(false)
  const [agentSignedIn, setAgentSignedIn] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const generation = useRef(0)
  const authRunning = useRef(false)
  const actionRunning = useRef(false)
  const callbacks = useRef(props)
  const translate = useRef(t)
  useEffect(() => {
    callbacks.current = props
    translate.current = t
  }, [props, t])

  useEffect(() => {
    const scope = ++generation.current
    const cancel = callbacks.current.cancelTerminalAuthentication
    const onBusyChange = callbacks.current.onBusyChange
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      if (stopped) return
      const current = callbacks.current.getTerminalAuthState()
      setState(current)
      if (
        current?.terminalId &&
        (current.status === "running" || current.status === "reconnecting")
      ) {
        try {
          const result = await acpTerminalOutput(current.terminalId, 64 * 1024)
          if (!stopped && generation.current === scope) {
            setOutput(result.output)
            setError(undefined)
          }
        } catch {
          // The adapter releases the terminal when login settles. Keep its last output.
          if (!stopped && callbacks.current.getTerminalAuthState()?.status === "running") {
            setError(translate.current("outputUnavailable"))
          }
        }
      }
      if (!stopped) timer = setTimeout(() => void poll(), 300)
    }
    timer = setTimeout(() => void poll(), 0)
    return () => {
      stopped = true
      generation.current = scope + 1
      if (timer) clearTimeout(timer)
      if (authRunning.current) void cancel().catch(() => undefined)
      authRunning.current = false
      onBusyChange?.(false)
    }
  }, [props.agentId])

  const run = async (action: () => Promise<void>, mode: "terminal" | "agent" | "logout") => {
    const scope = generation.current
    if (actionRunning.current || props.busy || !props.connected) return
    actionRunning.current = true
    setPending(true)
    setError(undefined)
    setOutput("")
    setState(undefined)
    if (mode !== "logout") {
      setSignedOut(false)
      setAgentSignedIn(false)
    }
    props.onBusyChange?.(true)
    authRunning.current = mode === "terminal"
    try {
      await action()
      if (generation.current !== scope) return
      setState(props.getTerminalAuthState())
      setSignedOut(mode === "logout")
      setAgentSignedIn(mode === "agent")
    } catch (cause) {
      if (generation.current === scope)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (generation.current === scope) {
        authRunning.current = false
        actionRunning.current = false
        setPending(false)
        props.onBusyChange?.(false)
      }
    }
  }

  const supportedMethods = props.methods.filter(
    (method) => method.type === "terminal" || method.type === "agent"
  )
  const terminalMethods = supportedMethods.filter(
    (method): method is Extract<AcpAuthMethod, { type: "terminal" }> => method.type === "terminal"
  )
  if (!supportedMethods.length && !props.supportsLogout) return null
  const cancellable = state?.status === "starting" || state?.status === "running"
  const disabled = props.busy || pending || !props.connected
  const cleanOutput = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  const loginUrls = [...new Set(cleanOutput.match(/https:\/\/[^\s<>"\x1b]+/g) ?? [])]
  const knownAuthState =
    props.authStatus?.state === "authenticated" ||
    props.authStatus?.state === "unauthenticated" ||
    props.authStatus?.state === "not_required" ||
    props.authStatus?.state === "unknown"
      ? props.authStatus.state
      : props.authStatus
        ? "unknown"
        : undefined
  const activeAccounts = (props.authStatus?.accounts ?? [])
    .filter((account) => account.active !== false)
    .map((account) => account.label)
  const statusText = signedOut
    ? t("signedOut")
    : agentSignedIn
      ? t("agentCompleted")
      : state
        ? t(`status.${state.status}`)
        : knownAuthState
          ? activeAccounts.length > 0
            ? `${t(`authState.${knownAuthState}`)} (${activeAccounts.join(", ")})`
            : t(`authState.${knownAuthState}`)
          : t("unknown")
  const terminalPreviewEntries = terminalMethods.filter(
    (method) => (method.args?.length ?? 0) > 0 || Object.keys(method.env ?? {}).length > 0
  )
  return (
    <section className="space-y-2 rounded-md border p-3" aria-label={t("title")}>
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <p className="text-xs text-muted-foreground" role="status">
        {statusText}
      </p>
      <div className="flex flex-wrap gap-2">
        {supportedMethods.map((method) => (
          <Button
            key={method.id}
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              void run(
                () => props.authenticate(method.id),
                method.type === "terminal" ? "terminal" : "agent"
              )
            }
          >
            {t("login", { method: method.name })}
          </Button>
        ))}
        {pending && cancellable && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              const scope = generation.current
              void props.cancelTerminalAuthentication().catch((cause: unknown) => {
                if (generation.current === scope)
                  setError(cause instanceof Error ? cause.message : String(cause))
              })
            }}
          >
            {t("cancelLogin")}
          </Button>
        )}
        {props.supportsLogout && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || signedOut}
            onClick={() => setConfirmLogout(true)}
          >
            {t("logout")}
          </Button>
        )}
      </div>
      {terminalPreviewEntries.length > 0 && (
        <div className="space-y-0.5 text-xs text-muted-foreground">
          {terminalPreviewEntries.map((method) => {
            const envKeys = Object.keys(method.env ?? {})
            return (
              <p key={`preview-${method.id}`} className="font-mono text-[11px]">
                {method.args?.length ? t("launchArgsPreview", { args: method.args.join(" ") }) : ""}
                {method.args?.length && envKeys.length ? " · " : ""}
                {envKeys.length ? t("launchEnvPreview", { keys: envKeys.join(", ") }) : ""}
              </p>
            )
          })}
        </div>
      )}
      {output && (
        <pre
          className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs"
          aria-label={t("terminalOutput")}
        >
          {cleanOutput}
        </pre>
      )}
      {loginUrls.map((url) => (
        <Button
          key={url}
          size="sm"
          variant="link"
          className="max-w-full truncate"
          onClick={() => {
            const scope = generation.current
            void openUrl(url).catch((cause: unknown) => {
              if (generation.current === scope)
                setError(cause instanceof Error ? cause.message : String(cause))
            })
          }}
        >
          {t("openLoginPage", { url })}
        </Button>
      ))}
      {(error || state?.error) && (
        <p role="alert" className="text-xs text-destructive">
          {error || state?.error}
        </p>
      )}
      <AlertDialog open={confirmLogout} onOpenChange={setConfirmLogout}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("logoutTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("logoutDescription")}</AlertDialogDescription>
            {props.sharedStateAgentNames?.length ? (
              <p
                className="text-sm text-amber-600 dark:text-amber-400"
                data-testid="logout-shared-state-warning"
              >
                {t("logoutSharedWith", {
                  count: props.sharedStateAgentNames.length,
                  names: props.sharedStateAgentNames.join(", "),
                })}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("keepAccount")}</AlertDialogCancel>
            <AlertDialogAction disabled={disabled} onClick={() => void run(props.logout, "logout")}>
              {t("logout")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
