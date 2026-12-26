"use client"

/**
 * Signs in to an MCP endpoint (ADR-0279). The browser opens on this device,
 * the sign-in stays on the Host that uses it.
 */

import { useTranslations } from "next-intl"
import { useId, useState } from "react"
import { CheckCircle2Icon } from "lucide-react"

import { DecisionCallout } from "@/components/shared/decision-dialog-shell"
import { ResponsiveFormDialog } from "@/components/shared/responsive-form-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { useEndpointSignIn } from "@/hooks/plugins/use-endpoint-sign-in"
import type { DiscoveryHostRef } from "@/lib/plugin/discovery/client"

import { HostApprovalNotice } from "./host-approval-notice"

export interface EndpointSignInDialogProps {
  host: DiscoveryHostRef
  /** A remote Host's name. */
  hostLabel?: string
  endpoint: { pluginId: string; endpointId: string; label: string; pluginName: string }
  onClose: (signedIn: boolean) => void
}

export function EndpointSignInDialog({
  host,
  hostLabel,
  endpoint,
  onClose,
}: EndpointSignInDialogProps) {
  const t = useTranslations("plugins.endpoints")
  const id = useId()
  const { label, pluginName } = endpoint
  const hostName = hostLabel ?? t("localHost")
  const [pasted, setPasted] = useState("")
  const [wrongAddress, setWrongAddress] = useState(false)
  const { state, approval, start, paste, reopen } = useEndpointSignIn(host, endpoint, {
    done: t("signIn.page.done"),
    failed: t("signIn.page.failed"),
  })
  const done = state.step === "done"
  const waiting = approval.waiting !== null

  return (
    <ResponsiveFormDialog
      open
      holdShellWhileOpen
      onOpenChange={(open) => !open && onClose(done)}
      title={t("signIn.title", { label })}
      description={t("signIn.description", { label, host: hostName, plugin: pluginName })}
      testid="endpoint-sign-in"
      footer={
        done ? (
          <Button onClick={() => onClose(true)}>{t("signIn.close")}</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => onClose(false)}>
              {t(state.step === "ready" ? "signIn.later" : "signIn.cancel")}
            </Button>
            {state.step === "ready" || state.step === "problem" ? (
              <Button onClick={start} disabled={approval.busy}>
                {t(state.step === "ready" ? "signIn.open" : "signIn.retry")}
              </Button>
            ) : state.step === "browser" ? (
              <Button variant="outline" onClick={reopen}>
                {t("signIn.reopen")}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <HostApprovalNotice approval={approval} host={hostName} />
      {!waiting && (state.step === "starting" || state.step === "finishing") ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner />
          {t(`signIn.${state.step}`, { label })}
        </p>
      ) : null}
      {state.step === "browser" && !state.paste ? (
        <p className="flex items-center gap-2 text-sm" role="status">
          <Spinner />
          {t("signIn.browser")}
        </p>
      ) : null}
      {state.step === "browser" && state.paste ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            setWrongAddress(!paste(pasted))
          }}
        >
          <p className="text-sm">{t("signIn.paste")}</p>
          <Label htmlFor={`${id}-pasted`} className="text-xs">
            {t("signIn.pasteLabel")}
          </Label>
          <Input
            id={`${id}-pasted`}
            value={pasted}
            onChange={(event) => {
              setPasted(event.target.value)
              setWrongAddress(false)
            }}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={wrongAddress}
            aria-describedby={wrongAddress ? `${id}-wrong` : undefined}
            className="font-mono text-xs"
          />
          {wrongAddress ? (
            <p id={`${id}-wrong`} role="alert" className="text-xs text-destructive">
              {t("signIn.notTheAddress")}
            </p>
          ) : null}
          <Button type="submit" disabled={!pasted.trim()}>
            {t("signIn.finish")}
          </Button>
        </form>
      ) : null}
      {state.step === "problem" ? (
        <DecisionCallout tone="danger" role="alert">
          {t(`signIn.problem.${state.problem}`, { label, host: hostName })}
        </DecisionCallout>
      ) : null}
      {done ? (
        <p className="flex items-center gap-2 text-sm" role="status">
          <CheckCircle2Icon aria-hidden className="size-4 text-success" />
          {t("signIn.done", { label })}
        </p>
      ) : null}
    </ResponsiveFormDialog>
  )
}
