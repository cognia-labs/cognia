"use client"

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { resolveAccountHosts } from "@/hooks/outbound/use-known-repositories"
import {
  actionJobFields,
  actionJobOrigin,
  actionJobOriginName,
  actionJobTargets,
} from "@/lib/integrations/action-job-view"
import {
  approveIntegrationActionJob,
  cancelIntegrationActionJob,
} from "@/lib/integrations/action-runner"
import type {
  IntegrationAccount,
  IntegrationActionJob,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"

const GITHUB_ACTIONS = [
  "openPr",
  "closePr",
  "mergePr",
  "reviewPr",
  "reviewPrInline",
  "commentPr",
  "commentIssue",
  "replyToReviewComment",
  "updateComment",
  "labelIssue",
  "closeIssue",
  "updateIssue",
  "createIssue",
  "getIssue",
  "getPullRequest",
  "getCommitStatus",
  "listIssueComments",
  "searchIssues",
  "createRelease",
  "generateChangelog",
  "pushTag",
  "runIssueLoop",
] as const

const FIELDS = [
  "title",
  "body",
  "comments",
  "labels",
  "assignees",
  "milestone",
  "state",
  "stateReason",
  "reason",
  "event",
  "head",
  "base",
  "draft",
  "commitId",
  "expectedBaseSha",
  "mergeMethod",
  "commitTitle",
  "commitMessage",
  "tag",
  "sha",
  "name",
  "target",
  "prerelease",
  "query",
  "ref",
  "limit",
] as const

const TERMINAL = ["succeeded", "failed", "deadlettered", "cancelled"]

interface IntegrationActionJobListProps {
  jobs: IntegrationActionJob[]
  accounts: Pick<IntegrationAccount, "id" | "label" | "providerId" | "authSessionId">[]
  entries: { pluginId: string; definition: PluginIntegrationDef }[]
}

const NO_ACCOUNTS: IntegrationActionJobListProps["accounts"] = []

export function IntegrationActionJobList({
  jobs,
  accounts,
  entries,
}: IntegrationActionJobListProps) {
  const t = useTranslations("integrations")
  const hosts = useAccountHosts(jobs.length ? accounts : NO_ACCOUNTS)
  const originNames = useOriginNames(jobs)

  if (jobs.length === 0)
    return <p className="text-sm text-muted-foreground">{t("approvals.empty")}</p>

  return jobs.map((job) => {
    const account = accounts.find((entry) => entry.id === job.accountId)
    const definition = entries.find(
      (entry) => entry.pluginId === job.pluginId && entry.definition.id === job.integrationId
    )?.definition
    const action = definition?.actions.find((entry) => entry.id === job.actionId)
    const hostKnown = !account || hosts?.has(account.id)
    const targets = hostKnown ? actionJobTargets(definition, job, hosts?.get(job.accountId)) : []
    const githubAction = GITHUB_ACTIONS.find((id) => action?.operationId === `github.${id}`)
    const name = githubAction
      ? t(`approvals.actions.${githubAction}`)
      : (action?.label ?? job.actionId)
    const target = targets.length ? targets.join(", ") : t("approvals.noTarget")
    const origin = actionJobOrigin(job)
    const originName = originNames.get(originKey(job))
    return (
      <article
        key={job.id}
        aria-label={`${name}, ${target}`}
        className="flex flex-wrap items-start justify-between gap-3 rounded border p-3"
      >
        <div className="min-w-0 flex-1 basis-64 space-y-1 text-xs">
          <p className="font-medium">{name}</p>
          <p className="font-mono break-all">{target}</p>
          <p className="text-muted-foreground">
            {t("approvals.actingAs", { account: account?.label ?? t("approvals.accountGone") })}
            {" · "}
            {originName
              ? t("approvals.originNamed", {
                  origin: t(`approvals.origins.${origin.kind}`),
                  name: originName,
                })
              : t(`approvals.origins.${origin.kind}`)}
          </p>
          <p className="text-muted-foreground">
            {t(`status.${job.status}`)} · {t(`risk.${job.risk}`)}
          </p>
          <dl className="space-y-1">
            {actionJobFields(action, job).map(({ key, text }) => {
              const field = FIELDS.find((entry) => entry === key)
              return (
                <div key={key} className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-2">
                  <dt className="text-muted-foreground">
                    {field ? t(`approvals.fields.${field}`) : key}
                  </dt>
                  <dd className="break-words whitespace-pre-wrap">{text}</dd>
                </div>
              )
            })}
          </dl>
          <details>
            <summary className="cursor-pointer text-muted-foreground">
              {t("approvals.fullInput")}
            </summary>
            <pre className="mt-1 max-h-64 overflow-auto rounded bg-muted p-2 break-words whitespace-pre-wrap">
              {JSON.stringify(job.input, null, 2)}
            </pre>
          </details>
          {job.status === "awaiting_approval" && job.outbound?.held && (
            <p className="text-muted-foreground">{t("approvals.heldByOutbound")}</p>
          )}
          {job.remoteOutcome === "unknown" && (
            <p role="alert" className="text-amber-600 dark:text-amber-400">
              {t(
                TERMINAL.includes(job.status)
                  ? "approvals.remoteOutcomeUnknown"
                  : "approvals.remoteOutcomeLookup"
              )}
            </p>
          )}
        </div>
        <div className="flex gap-2">
          {job.status === "awaiting_approval" && (
            <Button
              size="sm"
              disabled={!hostKnown}
              aria-label={t("approvals.approveTarget", { action: name, target })}
              onClick={() => approveIntegrationActionJob(job.id, { actor: "person" })}
            >
              {t("approvals.approve")}
            </Button>
          )}
          {!TERMINAL.includes(job.status) && (
            <Button
              size="sm"
              variant="outline"
              aria-label={t("approvals.cancelTarget", { action: name, target })}
              onClick={() => cancelIntegrationActionJob(job.id, { actor: "person" })}
            >
              {t("approvals.cancel")}
            </Button>
          )}
        </div>
      </article>
    )
  })
}

/** Each account's web host, once looked up: two servers can hold one repository name. */
function useAccountHosts(accounts: IntegrationActionJobListProps["accounts"]) {
  const [hosts, setHosts] = useState<Map<string, string>>()
  const key = accounts.map((account) => `${account.id}:${account.authSessionId}`).join("|")
  const stable = useMemo(
    () => accounts,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- live queries hand out new arrays
    [key]
  )
  useEffect(() => {
    if (!stable.length) return
    let current = true
    void resolveAccountHosts(stable).then(
      (next) => {
        if (current) setHosts(next)
      },
      () => undefined
    )
    return () => {
      current = false
    }
  }, [stable])
  return hosts
}

const originKey = (job: IntegrationActionJob) => {
  const origin = actionJobOrigin(job)
  return `${origin.kind}:${origin.id ?? ""}`
}

function useOriginNames(jobs: IntegrationActionJob[]): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(() => new Map())
  const keys = [...new Set(jobs.map(originKey))].sort().join("|")
  useEffect(() => {
    if (!keys) return
    let current = true
    const origins = new Map(jobs.map((job) => [originKey(job), actionJobOrigin(job)]))
    void Promise.all(
      [...origins].map(
        async ([key, origin]) =>
          [key, await actionJobOriginName(origin).catch(() => undefined)] as const
      )
    ).then((found) => {
      if (current)
        setNames(new Map(found.flatMap(([key, name]) => (name ? [[key, name] as const] : []))))
    })
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `keys` names every origin in `jobs`
  }, [keys])
  return names
}
