"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { CircleAlertIcon } from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { AuthConnectionKey } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { parseGithubHost } from "@/lib/github/host"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { signInToGithubAccount } from "@/lib/integrations/github-account-upgrade"
import {
  connectGithubToken,
  githubTokenFormat,
  GithubTokenError,
} from "@/lib/integrations/github-connection"

import { reachOfOwner, SELF_OWNER, TokenOwnerField, type TokenOwner } from "./token-owner-field"

export type GithubTokenPurpose =
  | { kind: "connect" }
  /** One more token for a person who is connected. */
  | { kind: "add"; group: IntegrationAccountGroup }
  | { kind: "replace"; group: IntegrationAccountGroup; token: AuthConnectionKey }
  /** An account of an earlier version whose own token GitHub refuses. */
  | { kind: "sign-in"; account: IntegrationAccountRow }

export interface ConnectedToken {
  account: IntegrationAccountRow
  login: string
  key: AuthConnectionKey | undefined
  outcome: "connected" | "restored" | "tokenAdded" | "tokenReplaced" | "keyReplaced"
}

export interface GithubTokenFormProps {
  id: string
  purpose: GithubTokenPurpose
  busy: boolean
  onBusyChange: (busy: boolean) => void
  /** Whether what was typed could be sent at all. */
  onReadyChange: (ready: boolean) => void
  onConnected: (result: ConnectedToken) => void
}

type Problem =
  | { kind: "malformed" | "refused" | "blocked" | "offline" | "unexpected" | "failed" }
  | { kind: "paused"; until: number }
  | { kind: "otherPerson"; login: string; account: string }

/**
 * Takes a token, has GitHub say whose it is, and connects that person. Nothing
 * is stored before GitHub answered, and a refused token leaves the field, so
 * that sending it again takes a new decision.
 */
export function GithubTokenForm({
  id,
  purpose,
  busy,
  onBusyChange,
  onReadyChange,
  onConnected,
}: GithubTokenFormProps) {
  const t = useTranslations("integrations.connect")
  const format = useFormatter()
  const fieldId = useId()
  const field = useRef<HTMLInputElement>(null)
  const [token, setToken] = useState("")
  const [owner, setOwner] = useState(() => likelyOwner(purpose))
  const [ownerMissing, setOwnerMissing] = useState(false)
  const [enterprise, setEnterprise] = useState(false)
  const [server, setServer] = useState("")
  const [serverInvalid, setServerInvalid] = useState(false)
  const [problem, setProblem] = useState<Problem>()
  /** A valid token of someone the account was not named after; the person decides. */
  const [other, setOther] = useState<string>()

  const typed = token.trim()
  const kind = typed ? githubTokenFormat(typed) : undefined
  // Whose repositories a renewed token covers is known already.
  const asksOwner = kind === "fine-grained" && purpose.kind !== "replace"
  const asksServer = purpose.kind === "connect" || purpose.kind === "sign-in"
  const ready = typed.length > 0 && !other

  useEffect(() => onReadyChange(ready), [ready, onReadyChange])
  useEffect(() => field.current?.focus(), [])

  async function send(acceptLogin?: string) {
    const reach =
      purpose.kind === "replace" ? purpose.token.reach : asksOwner ? reachOfOwner(owner) : undefined
    if (asksOwner && !reach) return setOwnerMissing(true)
    const host = enterprise && server.trim() ? parseGithubHost(server) : undefined
    if (enterprise && server.trim() && !host) return setServerInvalid(true)
    setProblem(undefined)
    setOther(undefined)
    onBusyChange(true)
    try {
      onConnected(await connect(purpose, typed, { reach, host, acceptLogin }))
    } catch (error) {
      explain(error)
    } finally {
      onBusyChange(false)
    }
  }

  function explain(error: unknown) {
    if (!(error instanceof GithubTokenError)) return setProblem({ kind: "failed" })
    const { problem: kind, detail } = error
    if (kind === "other-person" && purpose.kind === "sign-in") return setOther(detail.login!)
    // Offline, GitHub has not seen the token: the same one may be sent again.
    if (kind !== "offline" && kind !== "paused") setToken("")
    setProblem(
      kind === "paused"
        ? { kind, until: detail.until! }
        : kind === "other-person"
          ? { kind: "otherPerson", login: detail.login!, account: nameOf(purpose) }
          : { kind }
    )
    field.current?.focus()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (ready && !busy) void send()
  }

  return (
    <form id={id} className="grid gap-5" onSubmit={submit}>
      <div className="grid gap-1.5">
        <Label htmlFor={`${fieldId}-token`}>
          {t(purpose.kind === "connect" ? "token" : "newToken")}
        </Label>
        <Input
          ref={field}
          id={`${fieldId}-token`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          placeholder={t("tokenPlaceholder")}
          disabled={busy}
          aria-invalid={problem && problem.kind !== "offline" ? true : undefined}
          aria-describedby={problem ? `${fieldId}-problem` : undefined}
          value={token}
          onChange={(event) => {
            setToken(event.target.value)
            setProblem(undefined)
            setOther(undefined)
          }}
        />
        {problem && (
          <p
            id={`${fieldId}-problem`}
            role="alert"
            className="flex animate-in gap-2 text-[13px] text-pretty text-destructive duration-200 fade-in slide-in-from-top-1"
          >
            <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
            {problem.kind === "paused"
              ? t("errors.paused", {
                  time: format.dateTime(new Date(problem.until), { timeStyle: "short" }),
                })
              : problem.kind === "otherPerson"
                ? t("errors.otherPerson", problem)
                : t(`errors.${problem.kind}`)}
          </p>
        )}
        {kind === "classic" && !problem && (
          <p className="animate-in text-[13px] text-pretty text-muted-foreground duration-200 fade-in">
            {t("classicNote")}
          </p>
        )}
      </div>
      {other && purpose.kind === "sign-in" && (
        <div
          role="alert"
          className="grid animate-in gap-3 rounded-lg bg-warning/12 p-3.5 text-[13px] duration-200 fade-in"
        >
          <p className="text-pretty">
            {t("other.question", { login: other, account: purpose.account.label })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={() => void send(other)}>
              {t("other.accept", { login: other })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setOther(undefined)
                setToken("")
                field.current?.focus()
              }}
            >
              {t("other.decline")}
            </Button>
          </div>
        </div>
      )}
      {asksOwner && (
        <div className="animate-in duration-300 fade-in slide-in-from-top-1.5">
          <TokenOwnerField
            value={owner}
            onChange={(next) => {
              setOwner(next)
              setOwnerMissing(false)
            }}
            legend={t("owner")}
            hint={t("ownerHint")}
            missing={ownerMissing}
            disabled={busy}
          />
        </div>
      )}
      {asksServer &&
        (enterprise ? (
          <div className="grid gap-1.5">
            <Label htmlFor={`${fieldId}-server`}>{t("enterpriseUrl")}</Label>
            <Input
              autoFocus
              id={`${fieldId}-server`}
              inputMode="url"
              spellCheck={false}
              placeholder={t("enterprisePlaceholder")}
              disabled={busy}
              aria-invalid={serverInvalid || undefined}
              aria-describedby={serverInvalid ? `${fieldId}-server-invalid` : undefined}
              value={server}
              onChange={(event) => {
                setServer(event.target.value)
                setServerInvalid(false)
              }}
            />
            {serverInvalid && (
              <p
                id={`${fieldId}-server-invalid`}
                role="alert"
                className="text-[13px] text-destructive"
              >
                {t("enterpriseInvalid")}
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
            {t("enterprise")}
          </Button>
        ))}
    </form>
  )
}

/** Who has a token of their own already is adding one for an organization. */
function likelyOwner(purpose: GithubTokenPurpose): TokenOwner {
  const covered =
    purpose.kind === "add" &&
    purpose.group.connection?.keys.some(({ reach }) => reach.kind === "self")
  return covered ? { ...SELF_OWNER, kind: "owner" } : SELF_OWNER
}

function nameOf(purpose: GithubTokenPurpose): string {
  if (purpose.kind === "add" || purpose.kind === "replace") return purpose.group.account.label
  return purpose.kind === "sign-in" ? purpose.account.label : ""
}

async function connect(
  purpose: GithubTokenPurpose,
  token: string,
  {
    reach,
    host,
    acceptLogin,
  }: {
    reach?: AuthConnectionKey["reach"]
    host?: ReturnType<typeof parseGithubHost>
    acceptLogin?: string
  }
): Promise<ConnectedToken> {
  const outcome = {
    connect: "connected",
    add: "tokenAdded",
    replace: "tokenReplaced",
    "sign-in": "restored",
  } as const
  let connected: { ref: string; keyId: string; login: string; rowId: string; known?: boolean }
  if (purpose.kind === "sign-in") {
    const found = await signInToGithubAccount({
      integrationAccountId: purpose.account.id,
      token,
      reach,
      host,
      acceptLogin,
    })
    connected = { ...found, rowId: purpose.account.id }
  } else {
    const found = await connectGithubToken({
      token,
      reach,
      host,
      ...(purpose.kind === "connect" ? {} : { connectionRef: purpose.group.connection!.id }),
      ...(purpose.kind === "replace" ? { replaceKeyId: purpose.token.id } : {}),
    })
    connected = {
      ref: found.connectionRef,
      keyId: found.keyId,
      login: found.login,
      rowId: found.account.id,
      known: !found.created,
    }
  }
  const [account, connection] = await Promise.all([
    getDb().integrationAccounts.get(connected.rowId),
    getDb().authConnections.get(connected.ref),
  ])
  return {
    account: account!,
    login: connected.login,
    key: connection?.keys?.find(({ id }) => id === connected.keyId),
    // Connecting someone who is here already adds a token to that account.
    outcome: purpose.kind === "connect" && connected.known ? "tokenAdded" : outcome[purpose.kind],
  }
}
