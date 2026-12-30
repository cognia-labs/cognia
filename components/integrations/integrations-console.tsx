"use client"

/**
 * `/integrations`: the accounts outside services know Cognia by, what works
 * through each of them, and everything that arrives or leaves that way.
 *
 * GitHub tokens are managed here and nowhere else (ADR-0287). The selected
 * account is `?account=`, any stored account of the person, so a notice or the
 * settings can lead straight to it. On a phone the list is the page and
 * the account takes its place.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { PlugZapIcon, PlusIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { useBreakpoint } from "@/hooks/ui"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  listStrandedGithubCredentials,
  type StrandedGithubCredentials,
} from "@/lib/integrations/github-stranded-credentials"
import { detectPlatform } from "@/lib/platform/detect"

import { AccountDetail } from "./account-detail"
import { AccountList } from "./account-list"
import { IntegrationActionJobList } from "./action-job-list"
import { AuditLog } from "./audit-log"
import { ConnectSheet, type ConnectRequest } from "./connect-sheet"
import { useIntegrationEntries } from "./integration-labels"
import { IntegrationsEmpty } from "./integrations-empty"
import { StrandedCredentialsDialog } from "./stranded-credentials-dialog"
import { SubscriptionsPanel } from "./subscriptions-panel"
import { useIntegrationAccounts } from "./use-integration-accounts"
import { useIntegrationsData } from "./use-integrations-data"

export const INTEGRATION_TABS = ["accounts", "subscriptions", "approvals", "audit"] as const
export type IntegrationTab = (typeof INTEGRATION_TABS)[number]

const NO_ACCOUNTS: IntegrationAccountRow[] = []

export interface IntegrationsPlace {
  tab: IntegrationTab
  /** Any stored account of the person or App to show. Absent: none was chosen. */
  integrationAccountId?: string
}

export interface IntegrationsConsoleProps extends IntegrationsPlace {
  onNavigate: (place: IntegrationsPlace) => void
}

export function IntegrationsConsole({
  tab,
  integrationAccountId,
  onNavigate,
}: IntegrationsConsoleProps) {
  const t = useTranslations("integrations")
  const entries = useIntegrationEntries()
  const data = useIntegrationsData()
  const { subscriptions, openJobs, finishedJobs, audit, nothingRecorded } = data
  const shown = useIntegrationAccounts(data.accounts)
  const accounts = data.accounts ?? NO_ACCOUNTS
  const stranded = useStrandedCredentials()
  const width = useBreakpoint()
  const runsHere = ["tauri", "headless"].includes(detectPlatform())
  const [connecting, setConnecting] = useState<ConnectRequest>()
  const [subscribing, setSubscribing] = useState<string>()
  const [showStranded, setShowStranded] = useState(false)

  const groups = useMemo(() => shown?.map(({ group }) => group) ?? [], [shown])
  const linked = shown?.find(({ group }) =>
    group.rows.some(({ id }) => id === integrationAccountId)
  )
  // A list that fills the page is a page of its own; beside the detail it always has a choice.
  const selected = linked ?? (width === "mobile" ? undefined : shown?.[0])
  const waitingJobs = openJobs.filter(({ status }) => status === "awaiting_approval")

  const header = (
    <FeaturePageHeader
      icon={<PlugZapIcon />}
      title={t("title")}
      description={t("description")}
      testId="integrations-header"
      {...(runsHere || !nothingRecorded
        ? {
            tabs: {
              ariaLabel: t("tabs.label"),
              value: tab,
              onValueChange: (value: string) =>
                onNavigate({ tab: value as IntegrationTab, integrationAccountId }),
              items: [
                { value: "accounts", label: t("tabs.accounts") },
                {
                  value: "subscriptions",
                  label: t("tabs.subscriptions"),
                  count: subscriptions.length || undefined,
                },
                {
                  value: "approvals",
                  label: t("tabs.approvals"),
                  count: waitingJobs.length || undefined,
                },
                { value: "audit", label: t("tabs.audit") },
              ],
            },
          }
        : {})}
      {...(runsHere && entries.length > 0 && !(tab === "accounts" && shown?.length === 0)
        ? {
            primaryAction: {
              id: "connect",
              label: t("connectAccount"),
              icon: PlusIcon,
              onSelect: () => setConnecting({ kind: "connect" }),
              testId: "integrations-connect",
            },
          }
        : {})}
    />
  )

  // Where integrations cannot run (a browser, a phone) and nothing has been
  // recorded here, every tab would be empty under a button that does nothing.
  // The page says where integrations live instead.
  if (!runsHere && nothingRecorded)
    return (
      <FeaturePageShell storageId="integrations" header={header}>
        <div className="mx-auto w-full max-w-3xl p-4 sm:p-8">
          <Empty className="border" data-testid="integrations-unsupported">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PlugZapIcon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>{t("unsupportedWeb")}</EmptyTitle>
              <EmptyDescription>{t("unsupportedWebDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      </FeaturePageShell>
    )

  const list = shown && (
    <AccountList
      accounts={shown}
      entries={entries}
      selectedId={selected?.group.id}
      onSelect={(id) => onNavigate({ tab, integrationAccountId: id })}
      stranded={stranded.found?.credentials.length ?? 0}
      onShowStranded={() => setShowStranded(true)}
    />
  )
  const detail = selected && (
    <AccountDetail
      // Another account starts with its cards closed and no question open.
      key={selected.group.id}
      shown={selected}
      entries={entries}
      subscriptions={
        subscriptions.filter((row) => selected.group.rows.some(({ id }) => id === row.accountId))
          .length
      }
      runsHere={runsHere}
      onConnect={setConnecting}
      onSubscribe={() => {
        setSubscribing(selected.group.id)
        onNavigate({ tab: "subscriptions", integrationAccountId: selected.group.id })
      }}
      {...(width === "mobile" ? { onBack: () => onNavigate({ tab }) } : {})}
    />
  )
  const selectedId = selected?.group.id

  const sideBySide = tab === "accounts" && !!shown?.length && width !== "mobile"
  return (
    <FeaturePageShell
      storageId="integrations"
      header={header}
      {...(sideBySide && width === "desktop"
        ? {
            leftPane: {
              content: list,
              label: t("list.label"),
              defaultSize: "17rem",
              minSize: "14rem",
              maxSize: "22rem",
            },
          }
        : {})}
      centerClassName="min-h-0"
    >
      <div className="flex h-full min-h-0 flex-col">
        {!runsHere && (
          <Alert className="mx-3 mt-3 w-auto">
            <AlertDescription>{t("unsupportedWeb")}</AlertDescription>
          </Alert>
        )}
        {tab === "accounts" ? (
          !shown ? null : shown.length === 0 ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <IntegrationsEmpty
                entries={runsHere ? entries : []}
                onConnect={(entry) => setConnecting({ kind: "connect", entry })}
              >
                {!!stranded.found?.credentials.length && (
                  <Button
                    variant="link"
                    size="sm"
                    className="mt-2 block h-auto p-0 text-[13px] font-normal text-muted-foreground"
                    onClick={() => setShowStranded(true)}
                  >
                    {t("list.stranded", { count: stranded.found.credentials.length })}
                  </Button>
                )}
              </IntegrationsEmpty>
            </div>
          ) : width === "tablet" ? (
            <div className="grid min-h-0 flex-1 grid-cols-[15rem_minmax(0,1fr)]">
              <div className="min-h-0 border-r">{list}</div>
              <div className="min-h-0 overflow-y-auto">{detail}</div>
            </div>
          ) : (
            <div
              key={width === "mobile" ? (selectedId ?? "list") : "detail"}
              className="min-h-0 flex-1 animate-in overflow-y-auto duration-200 fade-in"
            >
              {detail || list}
            </div>
          )
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[57.5rem] px-4 pt-5 pb-14 sm:px-7">
              {tab === "subscriptions" && (
                <SubscriptionsPanel
                  groups={groups}
                  accounts={accounts}
                  subscriptions={subscriptions}
                  entries={entries}
                  runsHere={runsHere}
                  adding={subscribing}
                  onAddingChange={setSubscribing}
                />
              )}
              {tab === "approvals" && (
                <div className="grid gap-8">
                  <JobSection title={t("approvals.waiting")} empty={t("approvals.waitingEmpty")}>
                    {waitingJobs.length > 0 && (
                      <IntegrationActionJobList
                        jobs={waitingJobs}
                        accounts={accounts}
                        entries={entries}
                      />
                    )}
                  </JobSection>
                  {openJobs.length > waitingJobs.length && (
                    <JobSection title={t("approvals.underway")}>
                      <IntegrationActionJobList
                        jobs={openJobs.filter(({ status }) => status !== "awaiting_approval")}
                        accounts={accounts}
                        entries={entries}
                      />
                    </JobSection>
                  )}
                  {finishedJobs.length > 0 && (
                    <JobSection title={t("approvals.finished")}>
                      <IntegrationActionJobList
                        jobs={finishedJobs}
                        accounts={accounts}
                        entries={entries}
                      />
                      {data.showMoreFinishedJobs && (
                        <Button size="sm" variant="ghost" onClick={data.showMoreFinishedJobs}>
                          {t("showMore")}
                        </Button>
                      )}
                    </JobSection>
                  )}
                </div>
              )}
              {tab === "audit" && <AuditLog audit={audit} accounts={accounts} entries={entries} />}
            </div>
          </div>
        )}
      </div>
      {connecting && (
        <ConnectSheet
          request={connecting}
          entries={entries}
          onClose={() => setConnecting(undefined)}
          onConnected={(id) => onNavigate({ tab: "accounts", integrationAccountId: id })}
        />
      )}
      {showStranded && stranded.found && (
        <StrandedCredentialsDialog
          stranded={stranded.found}
          onClose={() => setShowStranded(false)}
          onChanged={stranded.refresh}
        />
      )}
    </FeaturePageShell>
  )
}

function JobSection({
  title,
  empty,
  children,
}: {
  title: string
  empty?: string
  children: React.ReactNode
}) {
  return (
    <section aria-label={title} className="grid gap-2.5">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children || <p className="py-2 text-sm text-muted-foreground">{empty}</p>}
    </section>
  )
}

/** GitHub credentials nothing uses, on the platforms that can look for them. */
function useStrandedCredentials() {
  const [found, setFound] = useState<StrandedGithubCredentials>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let current = true
    listStrandedGithubCredentials().then(
      (next) => current && setFound(next),
      // A locked secret store says nothing about what is in it.
      () => undefined
    )
    return () => {
      current = false
    }
  }, [revision])
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  return { found, refresh }
}
