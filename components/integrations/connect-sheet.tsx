"use client"

import { useId, useState } from "react"
import {
  ArrowRightIcon,
  CheckIcon,
  CircleCheckIcon,
  EyeIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  PencilIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { BrandIcon } from "@/components/icons/brand-icon"
import { ResponsiveDetailSheet } from "@/components/shared/responsive-detail-sheet"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import type { AuthConnectionKey } from "@/lib/db/auth-connections"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import {
  GITHUB_APP_PROVIDER_ID,
  GITHUB_INTEGRATION_ID,
  GITHUB_PAT_PROVIDER_ID,
  GITHUB_PLUGIN_ID,
} from "@/lib/integrations/github-account"

import { AccountAvatar, integrationBrand } from "./account-avatar"
import { GithubAppForm, type GithubAppPurpose } from "./github-app-form"
import { GithubTokenForm, type ConnectedToken, type GithubTokenPurpose } from "./github-token-form"
import { useIntegrationLabels, type IntegrationEntry } from "./integration-labels"
import { StrategyForm } from "./strategy-form"
import { useTokenText } from "./token-text"

/** What the person came to connect. */
export type ConnectRequest =
  | { kind: "connect"; entry?: IntegrationEntry }
  | { kind: "add-token"; group: IntegrationAccountGroup }
  | { kind: "replace-token"; group: IntegrationAccountGroup; token: AuthConnectionKey }
  | { kind: "sign-in"; account: IntegrationAccountRow }

export interface ConnectSheetProps {
  request: ConnectRequest
  entries: readonly IntegrationEntry[]
  onClose: () => void
  onConnected: (accountId: string) => void
}

type Done = { account: IntegrationAccountRow; token?: ConnectedToken }

const isGithub = ({ pluginId, definition }: IntegrationEntry) =>
  pluginId === GITHUB_PLUGIN_ID && definition.id === GITHUB_INTEGRATION_ID

/** Connects a service or gives an account another token. Mount it to open it. */
export function ConnectSheet({ request, entries, onClose, onConnected }: ConnectSheetProps) {
  const t = useTranslations("integrations.connect")
  const text = useTokenText()
  const form = useId()
  useReturnFocus()
  const [entry, setEntry] = useState<IntegrationEntry | undefined>(() =>
    request.kind === "connect"
      ? (request.entry ?? (entries.length === 1 ? entries[0] : undefined))
      : undefined
  )
  const [strategyId, setStrategyId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [done, setDone] = useState<Done>()

  const strategies = entry
    ? // For most people their own token is the first thing to reach for.
      [...entry.definition.authStrategies].sort(
        (a, b) =>
          Number(b.providerId === GITHUB_PAT_PROVIDER_ID) -
          Number(a.providerId === GITHUB_PAT_PROVIDER_ID)
      )
    : []
  const strategy = strategies.find(({ id }) => id === strategyId) ?? strategies[0]
  const providerId =
    request.kind === "connect"
      ? strategy?.providerId
      : (request.kind === "sign-in" ? request.account : request.group.account).providerId
  const takesKey = providerId === GITHUB_APP_PROVIDER_ID
  const takesToken =
    !takesKey &&
    (request.kind !== "connect" ||
      (!!entry && isGithub(entry) && providerId === GITHUB_PAT_PROVIDER_ID))

  const purpose: GithubTokenPurpose =
    request.kind === "add-token"
      ? { kind: "add", group: request.group }
      : request.kind === "replace-token"
        ? { kind: "replace", group: request.group, token: request.token }
        : request.kind === "sign-in"
          ? request
          : { kind: "connect" }
  const appPurpose: GithubAppPurpose =
    request.kind === "sign-in"
      ? request
      : request.kind === "connect"
        ? { kind: "connect", entry: entry! }
        : { kind: "replace", group: request.group }

  const title =
    request.kind === "add-token"
      ? t("addTokenTitle", { account: request.group.account.label })
      : request.kind === "replace-token" && takesKey
        ? t("githubApp.replaceTitle", { account: request.group.account.label })
        : request.kind === "replace-token"
          ? request.token.reach.kind === "self" || request.token.reach.kind === "owner"
            ? t("replaceTitle", {
                token: text.tokenName(request.token, request.group.connection!.accountLabel),
              })
            : t("replaceAnyTitle")
          : request.kind === "sign-in"
            ? t("signInTitle", { account: request.account.label })
            : entry
              ? t("titleFor", { service: entry.definition.label })
              : t("title")

  const fields = takesKey ? (
    <GithubAppForm
      id={form}
      purpose={appPurpose}
      busy={busy}
      onBusyChange={setBusy}
      onReadyChange={setReady}
      onConnected={(token) => setDone({ account: token.account, token })}
    />
  ) : takesToken ? (
    <GithubTokenForm
      id={form}
      purpose={purpose}
      busy={busy}
      onBusyChange={setBusy}
      onReadyChange={setReady}
      onConnected={(token) => setDone({ account: token.account, token })}
    />
  ) : (
    entry &&
    strategy && (
      <StrategyForm
        key={strategy.id}
        id={form}
        entry={entry}
        strategy={strategy}
        busy={busy}
        onBusyChange={setBusy}
        onReadyChange={setReady}
        onConnected={(account) => setDone({ account })}
      />
    )
  )

  return (
    <ResponsiveDetailSheet
      open
      // The answer to a request under way belongs to this sheet.
      onOpenChange={(open) => {
        if (open || busy) return
        if (done) onConnected(done.account.id)
        onClose()
      }}
      title={title}
      contentClassName="sm:max-w-[27.5rem]"
    >
      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto px-4 pb-4">
        {done ? (
          <Connected done={done} />
        ) : !takesToken && !takesKey && !entry ? (
          <ServiceList label={t("chooseService")} entries={entries} onChoose={setEntry} />
        ) : request.kind === "connect" && strategies.length > 1 ? (
          <Tabs
            value={strategy.id}
            onValueChange={(id) => {
              setStrategyId(id)
              setReady(false)
            }}
          >
            <TabsList aria-label={t("method")} className="w-full">
              {strategies.map(({ id, providerId, label }) => (
                <TabsTrigger key={id} value={id} disabled={busy}>
                  {isGithub(entry!) && providerId === GITHUB_PAT_PROVIDER_ID
                    ? t("personalToken")
                    : isGithub(entry!) && providerId === GITHUB_APP_PROVIDER_ID
                      ? t("app")
                      : label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value={strategy.id} className="grid gap-5 pt-1">
              {isGithub(entry!) && (
                <p className="text-[13px] text-pretty text-muted-foreground">
                  {t(takesToken ? "personalTokenHint" : "appHint")}
                </p>
              )}
              {fields}
            </TabsContent>
          </Tabs>
        ) : (
          fields
        )}
      </div>
      {(done || takesToken || takesKey || entry) && (
        <div className="flex shrink-0 justify-end gap-2 border-t px-4 pt-3.5 pb-[calc(1rem+env(safe-area-inset-bottom))] max-md:[&_button]:min-h-11 max-md:[&_button]:flex-1">
          {done ? (
            <Button
              // Its own button: “Cancel” would otherwise turn into it and keep the focus out.
              key="finish"
              autoFocus
              onClick={() => {
                onConnected(done.account.id)
                onClose()
              }}
            >
              {t("finish")}
            </Button>
          ) : (
            <>
              <Button variant="ghost" disabled={busy} onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button type="submit" form={form} disabled={busy || !ready}>
                {busy && <LoaderCircleIcon aria-hidden className="animate-spin" />}
                {busy
                  ? t(takesToken || takesKey ? "verifying" : "connecting")
                  : takesToken || takesKey
                    ? t("submit")
                    : t(strategy?.type === "connection" ? "authorize" : "submitOther")}
              </Button>
            </>
          )}
        </div>
      )}
    </ResponsiveDetailSheet>
  )
}

/** The services the installed plugins offer. */
export function ServiceList({
  label,
  entries,
  onChoose,
}: {
  label: string
  entries: readonly IntegrationEntry[]
  onChoose: (entry: IntegrationEntry) => void
}) {
  const labels = useIntegrationLabels()
  return (
    <ul aria-label={label} className="grid gap-2">
      {entries.map((entry) => {
        const { id, icon, label: service } = entry.definition
        const description = labels.service(entry)
        return (
          <li key={`${entry.pluginId}:${id}`}>
            <button
              type="button"
              onClick={() => onChoose(entry)}
              className="group flex w-full items-center gap-3.5 rounded-xl border bg-card px-3.5 py-3 text-left transition-[border-color,scale] hover:border-foreground/35 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-[0.985]"
            >
              <BrandIcon id={integrationBrand(id, icon)} fallback={service} size={28} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{service}</span>
                {description && (
                  <span className="block text-[13px] text-pretty text-muted-foreground">
                    {description}
                  </span>
                )}
              </span>
              <ArrowRightIcon
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
              />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function Connected({ done: { account, token } }: { done: Done }) {
  const t = useTranslations("integrations")
  const text = useTokenText()
  const key = token?.key
  return (
    <div className="grid gap-4">
      <div role="status" className="grid justify-items-center gap-1 pt-6 pb-1 text-center">
        <span className="relative mb-3 block animate-in duration-(--duration-spring-pop) ease-spring-pop zoom-in-50 fade-in">
          <AccountAvatar group={{ account }} size={76} />
          <span className="absolute -right-1 -bottom-1 grid size-6.5 animate-in place-items-center rounded-full border-[3px] border-popover bg-success text-success-foreground delay-150 duration-(--duration-spring-pop) ease-spring-pop fill-mode-backwards zoom-in-0">
            <CheckIcon aria-hidden className="size-3.5" strokeWidth={3} />
          </span>
        </span>
        <p className="text-lg font-semibold tracking-tight">{token?.login ?? account.label}</p>
        <p className="text-[13px] text-muted-foreground">
          {t(`connect.done.${token?.outcome ?? "connected"}`)}
        </p>
      </div>
      {key && (
        <ul className="divide-y divide-foreground/6 text-sm">
          <li className="flex items-start gap-3 py-3">
            <KeyRoundIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <p className="font-medium">{text.tokenFormat(key.format)}</p>
              <p className="text-[13px] text-muted-foreground">
                {key.format === "app-key"
                  ? t("connect.done.coversInstallation")
                  : key.reach.kind === "all"
                    ? t("connect.done.coversAll")
                    : key.reach.kind === "unknown"
                      ? t("token.unstated")
                      : t("connect.done.covers", { owner: text.tokenName(key, token.login) })}
              </p>
            </div>
          </li>
          {token.outcome === "connected" && (
            <>
              <li className="flex items-center gap-3 py-3">
                <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <p className="flex-1 font-medium">{t("access.read")}</p>
                <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
                  <CircleCheckIcon aria-hidden className="size-4 text-success-ink" />
                  {t("access.on")}
                </span>
              </li>
              <li className="flex items-start gap-3 py-3">
                <PencilIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div>
                  <p className="font-medium">{t("access.write")}</p>
                  <p className="text-[13px] text-muted-foreground">
                    {t("connect.done.writeLater")}
                  </p>
                </div>
              </li>
            </>
          )}
        </ul>
      )}
    </div>
  )
}
