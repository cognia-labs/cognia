"use client"

/**
 * Lets a plugin use one program or address of a Host (ADR-0279).
 *
 * The Host looks for it and offers what it found. Nothing is started and
 * nothing is contacted before "Allow". What goes back is the one-time token of
 * a choice, never a path or an address to store.
 */

import { useLocale, useTranslations } from "next-intl"
import { useEffect, useId, useRef, useState } from "react"

import {
  DecisionCallout,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { ResponsiveFormDialog } from "@/components/shared/responsive-form-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Spinner } from "@/components/ui/spinner"
import { useHostApproval } from "@/hooks/plugins/use-host-approval"
import {
  changeDiscovery,
  DiscoveryRequestError,
  type DiscoveryHostRef,
} from "@/lib/plugin/discovery/client"
import type { DiscoveryMutateResults } from "@/lib/plugin/discovery/protocol"
import type { EndpointAccess, PreparedEndpoint } from "@/lib/plugin/endpoints/adding"

import { HostApprovalNotice } from "./host-approval-notice"

export type AddedEndpoint = DiscoveryMutateResults["add_confirm"] & {
  label: string
  pluginName: string
}

export interface AddEndpointDialogProps {
  host: DiscoveryHostRef
  /** A remote Host's name. */
  hostLabel?: string
  pluginId: string
  declarationId: string
  /** Confirm this endpoint again, or give it another target. */
  replaces?: string
  /** For stories. The Host is asked when it is left out. */
  change?: typeof changeDiscovery
  onAdded: (added: AddedEndpoint) => void
  onClose: () => void
}

type Problem = "gone" | "expired" | "failed"

export function AddEndpointDialog({
  host,
  hostLabel,
  pluginId,
  declarationId,
  replaces,
  change = changeDiscovery,
  onAdded,
  onClose,
}: AddEndpointDialogProps) {
  const t = useTranslations("plugins.endpoints")
  const locale = useLocale()
  const id = useId()
  const hostName = hostLabel ?? t("localHost")
  const approval = useHostApproval()
  const [prepared, setPrepared] = useState<PreparedEndpoint | null>(null)
  const [chosen, setChosen] = useState("")
  const [typed, setTyped] = useState("")
  const [name, setName] = useState("")
  const [doing, setDoing] = useState<"look" | "check" | "allow">("look")
  const [problem, setProblem] = useState<Problem | null>(null)

  const onError = (error: unknown) =>
    setProblem(error instanceof DiscoveryRequestError ? error.code : "failed")

  const prepare = (value?: string) => {
    setProblem(null)
    setDoing(value === undefined ? "look" : "check")
    return approval.run(async () => {
      const answer = await change(host, {
        op: "add_prepare",
        pluginId,
        declarationId,
        locale,
        ...(value === undefined ? {} : { value }),
        ...(replaces === undefined ? {} : { replaces }),
      })
      setPrepared((held) => {
        if (value === undefined || !held) return answer
        const known = new Set(answer.choices.map(({ target }) => target))
        return {
          ...answer,
          choices: [...answer.choices, ...held.choices.filter(({ target }) => !known.has(target))],
        }
      })
      const first = answer.choices[0]
      if (first) setChosen(first.token)
      if (value !== undefined && first) setTyped("")
    }, onError)
  }

  // The person opened this dialog, so it may ask the Host at once.
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current) return
    opened.current = true
    void prepare()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [])

  const allow = () => {
    if (!prepared) return
    setProblem(null)
    setDoing("allow")
    void approval.run(async () => {
      const added = await change(host, {
        op: "add_confirm",
        token: chosen,
        ...(name.trim() ? { label: name.trim() } : {}),
      })
      onAdded({
        ...added,
        label: name.trim() || prepared.label,
        pluginName: prepared.pluginName,
      })
    }, onError)
  }

  const kind = prepared?.access.kind
  const previous = prepared?.previous
  const title = !prepared
    ? t("add.loadingTitle")
    : t(replaces ? "add.again" : "add.title", { label: prepared.label })

  return (
    <ResponsiveFormDialog
      open
      holdShellWhileOpen
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={kind ? t(`add.description.${kind}`) : undefined}
      testid="add-endpoint"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("add.cancel")}
          </Button>
          <Button onClick={allow} disabled={!chosen || approval.busy || problem === "expired"}>
            {approval.busy && doing === "allow" ? t("add.allowing") : t("add.allow")}
          </Button>
        </>
      }
    >
      <HostApprovalNotice approval={approval} host={hostName} />
      {problem ? (
        <DecisionCallout tone="danger" role="alert">
          <p>
            {problem === "gone" ? t("add.gone") : t(`error.${problem}`, { host: hostName })}
          </p>
          {problem === "expired" || !prepared ? (
            <Button size="sm" variant="outline" className="mt-2" onClick={() => void prepare()}>
              {t("signIn.retry")}
            </Button>
          ) : null}
        </DecisionCallout>
      ) : null}
      {!prepared ? (
        approval.busy ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Spinner />
            {t("add.loading", { host: hostName })}
          </p>
        ) : null
      ) : (
        <>
          {previous ? (
            <DecisionCallout tone="warning">
              {previous.sameTarget
                ? t("add.previousSame", { plugin: prepared.pluginName })
                : t("add.previous", { target: previous.target })}
            </DecisionCallout>
          ) : null}
          {prepared.choices.length > 0 ? (
            <RadioGroup
              value={chosen}
              onValueChange={setChosen}
              aria-label={t("add.found", { host: hostName })}
              className="gap-1.5"
            >
              {prepared.choices.map((choice) => (
                <Label
                  key={choice.token}
                  htmlFor={`${id}-${choice.token}`}
                  className="flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 font-normal has-[[data-state=checked]]:border-primary"
                >
                  <RadioGroupItem
                    id={`${id}-${choice.token}`}
                    value={choice.token}
                    className="mt-0.5"
                  />
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="block font-mono text-xs break-all">{choice.target}</span>
                    {choice.process ? (
                      <span className="block text-xs text-muted-foreground">
                        {t("add.listening", { process: choice.process })}
                      </span>
                    ) : null}
                    {choice.isThisHost ? null : (
                      <DecisionPill tone="warning">
                        {t("add.elsewhere", { host: hostName })}
                      </DecisionPill>
                    )}
                  </span>
                </Label>
              ))}
            </RadioGroup>
          ) : (
            <p className="text-sm text-muted-foreground">{t("add.nothing", { host: hostName })}</p>
          )}
          <form
            className="space-y-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              if (typed.trim() && !approval.busy) void prepare(typed.trim())
            }}
          >
            <Label htmlFor={`${id}-typed`} className="text-xs">
              {t(`add.manual.${prepared.access.kind}`)}
            </Label>
            <div className="flex gap-2">
              <Input
                id={`${id}-typed`}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                placeholder={t(`add.placeholder.${prepared.access.kind}`)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={prepared.refused !== undefined}
                aria-describedby={prepared.refused ? `${id}-refused` : undefined}
                className="font-mono text-xs"
              />
              <Button
                type="submit"
                variant="outline"
                disabled={!typed.trim() || approval.busy}
                className="shrink-0"
              >
                {approval.busy && doing === "check" ? t("add.checking") : t("add.check")}
              </Button>
            </div>
            {prepared.refused ? (
              <p id={`${id}-refused`} role="alert" className="text-xs text-destructive">
                {t(`add.refused.${prepared.refused}`, { host: hostName })}
              </p>
            ) : null}
          </form>
          <Access access={prepared.access} plugin={prepared.pluginName} />
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-name`} className="text-xs">
              {t("add.name")}
            </Label>
            <Input
              id={`${id}-name`}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={prepared.label}
              maxLength={80}
              autoComplete="off"
              aria-describedby={`${id}-name-hint`}
            />
            <p id={`${id}-name-hint`} className="text-xs text-muted-foreground">
              {t("add.nameHint")}
            </p>
          </div>
        </>
      )}
    </ResponsiveFormDialog>
  )
}

/** Everything the plugin may do with it, as its manifest says. */
function Access({ access, plugin }: { access: EndpointAccess; plugin: string }) {
  const t = useTranslations("plugins.endpoints")
  const rows =
    access.kind === "http"
      ? access.requests.map(({ method, path, risk }) => ({ name: `${method} ${path}`, risk }))
      : access.kind === "mcp"
        ? access.tools
        : []
  return (
    <DecisionSurfaceBox label={t("access.label", { plugin })} data-testid="endpoint-access">
      <div className="space-y-2 px-3 py-2 text-xs">
        <p>{t(`access.${access.kind}`, { plugin })}</p>
        {rows.length > 0 ? (
          <ul className="space-y-1">
            {rows.map(({ name, risk }) => (
              <li key={name} className="flex items-baseline justify-between gap-3">
                <code className="min-w-0 break-all">{name}</code>
                <span
                  className={
                    risk === "read" ? "shrink-0 text-muted-foreground" : "shrink-0 text-warning-ink"
                  }
                >
                  {t(`risk.${risk}`)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {access.kind === "mcp" && access.scopes.length > 0 ? (
          <p className="break-words text-muted-foreground">
            {t("access.scopes", { scopes: access.scopes.join(", ") })}
          </p>
        ) : null}
      </div>
    </DecisionSurfaceBox>
  )
}
