"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { CircleAlertIcon } from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { GITHUB_DOT_COM, parseGithubHost } from "@/lib/github/host"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { connectGithubAppAccount } from "@/lib/integrations/connect-github-app"
import { signInToGithubAppAccount } from "@/lib/integrations/github-account-upgrade"
import { renewGithubAppKey } from "@/lib/integrations/github-app"
import {
  GithubAppError,
  listGithubInstallations,
  type GithubApp,
  type GithubAppProblem,
  type GithubInstallation,
} from "@/lib/integrations/github-app-client"

import type { ConnectedToken } from "./github-token-form"
import type { IntegrationEntry } from "./integration-labels"

export type GithubAppPurpose =
  | { kind: "connect"; entry: IntegrationEntry }
  | { kind: "replace"; group: IntegrationAccountGroup }
  /** An account of an earlier version whose own key is gone. */
  | { kind: "sign-in"; account: IntegrationAccountRow }

export interface GithubAppFormProps {
  id: string
  purpose: GithubAppPurpose
  busy: boolean
  onBusyChange: (busy: boolean) => void
  /** Whether what was entered could be sent at all. */
  onReadyChange: (ready: boolean) => void
  onConnected: (result: ConnectedToken) => void
}

type Problem = { kind: GithubAppProblem | "failed" | "no-installations"; until?: number }

const PROBLEM_TEXT = {
  malformed: "malformed",
  refused: "refused",
  clock: "clock",
  "not-installed": "notInstalled",
  suspended: "blocked",
  blocked: "blocked",
  offline: "offline",
  unexpected: "unexpected",
  failed: "failed",
  "no-installations": "noInstallations",
} as const

/**
 * Takes an App's private key and has GitHub confirm it. Nothing is stored
 * before GitHub answered, and a key it refused is not sent again as it is.
 */
export function GithubAppForm({
  id,
  purpose,
  busy,
  onBusyChange,
  onReadyChange,
  onConnected,
}: GithubAppFormProps) {
  const t = useTranslations("integrations")
  const format = useFormatter()
  const fieldId = useId()
  const first = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const [appId, setAppId] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [enterprise, setEnterprise] = useState(false)
  const [server, setServer] = useState("")
  const [installations, setInstallations] = useState<GithubInstallation[]>([])
  const [installationId, setInstallationId] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [problem, setProblem] = useState<Problem>()

  const asksApp = purpose.kind !== "replace"
  const host = server.trim() ? parseGithubHost(server) : GITHUB_DOT_COM
  // GitHub counts refused sign-ins, so the same key goes out again only after a change.
  const stands = problem?.kind === "refused" || problem?.kind === "malformed"
  const sendable =
    !!privateKey.trim() && !!host && !stands && (!asksApp || /^[1-9]\d*$/.test(appId.trim()))
  const ready = sendable && (purpose.kind !== "connect" || (!!installationId && confirmed))

  useEffect(() => onReadyChange(ready), [ready, onReadyChange])
  useEffect(() => first.current?.focus(), [])

  /** The installations belong to the App they were found with. */
  function change(set: (value: string) => void, value: string) {
    set(value)
    setInstallations([])
    setInstallationId("")
    setConfirmed(false)
    setProblem(undefined)
  }

  async function during(work: () => Promise<void>) {
    setProblem(undefined)
    onBusyChange(true)
    try {
      await work()
    } catch (error) {
      setProblem(
        error instanceof GithubAppError
          ? { kind: error.problem, until: error.until }
          : { kind: "failed" }
      )
    } finally {
      onBusyChange(false)
    }
  }

  const entered = (): GithubApp => ({ appId: Number(appId), privateKey, host: host! })

  const find = () =>
    during(async () => {
      const found = await listGithubInstallations(entered())
      setInstallations(found)
      if (found.length === 1) setInstallationId(found[0].id)
      if (!found.length) setProblem({ kind: "no-installations" })
    })

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready || busy) return
    void during(async () => {
      const { rowId, outcome } = await connect()
      const account = (await getDb().integrationAccounts.get(rowId))!
      const connection = await getDb().authConnections.get(account.connectionId!)
      onConnected({ account, login: account.label, key: connection?.keys?.[0], outcome })
    })
  }

  async function connect(): Promise<{ rowId: string; outcome: ConnectedToken["outcome"] }> {
    switch (purpose.kind) {
      case "connect": {
        const { pluginId, definition } = purpose.entry
        const { account, outcome } = await connectGithubAppAccount({
          ...entered(),
          pluginId,
          integrationId: definition.id,
          installationId,
          dedicatedAppConfirmed: confirmed,
        })
        return { rowId: account.id, outcome }
      }
      case "replace":
        await renewGithubAppKey(purpose.group.connection!.id, privateKey)
        return { rowId: purpose.group.account.id, outcome: "keyReplaced" }
      case "sign-in":
        await signInToGithubAppAccount(purpose.account.id, entered())
        return { rowId: purpose.account.id, outcome: "restored" }
    }
  }

  return (
    <form id={id} className="grid gap-5" onSubmit={submit}>
      {asksApp && (
        <div className="grid gap-1.5">
          <Label htmlFor={`${fieldId}-app`}>{t("accounts.configFields.appId")}</Label>
          <Input
            ref={first}
            id={`${fieldId}-app`}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            value={appId}
            onChange={(event) => change(setAppId, event.target.value)}
          />
        </div>
      )}
      <div className="grid gap-1.5">
        <Label htmlFor={`${fieldId}-key`}>
          {t(asksApp ? "accounts.configFields.privateKey" : "connect.githubApp.newKey")}
        </Label>
        <Textarea
          ref={asksApp ? undefined : first}
          id={`${fieldId}-key`}
          rows={5}
          autoComplete="off"
          spellCheck={false}
          className="max-h-32 font-mono md:text-xs"
          disabled={busy}
          aria-invalid={stands || undefined}
          aria-describedby={`${fieldId}-key-hint${problem ? ` ${fieldId}-problem` : ""}`}
          value={privateKey}
          onChange={(event) => change(setPrivateKey, event.target.value)}
        />
        <p id={`${fieldId}-key-hint`} className="text-[13px] text-pretty text-muted-foreground">
          {t("connect.githubApp.keyHint")}
        </p>
      </div>
      {asksApp &&
        (enterprise ? (
          <div className="grid gap-1.5">
            <Label htmlFor={`${fieldId}-server`}>{t("connect.enterpriseUrl")}</Label>
            <Input
              autoFocus
              id={`${fieldId}-server`}
              inputMode="url"
              spellCheck={false}
              placeholder={t("connect.enterprisePlaceholder")}
              disabled={busy}
              aria-invalid={!host || undefined}
              aria-describedby={host ? undefined : `${fieldId}-server-invalid`}
              value={server}
              onChange={(event) => change(setServer, event.target.value)}
            />
            {!host && (
              <p id={`${fieldId}-server-invalid`} className="text-[13px] text-destructive">
                {t("connect.enterpriseInvalid")}
              </p>
            )}
          </div>
        ) : (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto justify-self-start p-0 text-[13px] font-normal text-muted-foreground"
            onClick={() => setEnterprise(true)}
          >
            {t("connect.enterprise")}
          </Button>
        ))}
      {purpose.kind === "connect" &&
        (installations.length ? (
          <>
            <div className="grid animate-in gap-1.5 duration-300 fade-in slide-in-from-top-1.5">
              <Label htmlFor={`${fieldId}-installation`}>{t("accounts.installation")}</Label>
              <NativeSelect
                id={`${fieldId}-installation`}
                wrapperClassName="w-full"
                disabled={busy}
                value={installationId}
                onChange={({ target }) => {
                  setInstallationId(target.value)
                  setConfirmed(false)
                }}
              >
                <option value="">{t("accounts.selectInstallation")}</option>
                {installations.map((installation) => (
                  <option key={installation.id} value={installation.id}>
                    {installation.owner}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <Label className="flex cursor-pointer items-center gap-2.5 font-normal">
              <Checkbox
                checked={confirmed}
                disabled={busy}
                onCheckedChange={(checked) => setConfirmed(checked === true)}
              />
              {t("accounts.dedicatedAppConfirmation")}
            </Label>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            className="justify-self-start"
            disabled={busy || !sendable}
            onClick={() => void find()}
          >
            {t("accounts.discoverInstallations")}
          </Button>
        ))}
      {problem && (
        <p
          id={`${fieldId}-problem`}
          role="alert"
          className="flex animate-in gap-2 text-[13px] text-pretty text-destructive duration-200 fade-in slide-in-from-top-1"
        >
          <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          {problem.kind === "paused"
            ? t("connect.errors.paused", {
                time: format.dateTime(new Date(problem.until!), { timeStyle: "short" }),
              })
            : t(`connect.githubApp.errors.${PROBLEM_TEXT[problem.kind]}`)}
        </p>
      )}
    </form>
  )
}
