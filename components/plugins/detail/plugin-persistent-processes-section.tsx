"use client"

// Persistent processes of a plugin (`manifest.persistentProcesses`, ADR-0277):
// what it may start, and where the user has agreed to a start. Withdrawing
// makes the next start ask again and leaves running processes alone.

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ServerIcon } from "lucide-react"
import { toast } from "sonner"

import type {
  PluginManifest,
  PluginPersistentProcessDef,
} from "@cognia/plugin-contract/types/plugin/index"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  usePersistentProcesses,
  useProcessLabel,
  useProcessReasonText,
} from "@/hooks/plugins/use-persistent-processes"
import {
  isLiveProcessState,
  listPersistentProcessApprovals,
  persistentProcessesSupported,
  withdrawPersistentProcessApprovals,
  type GivenProcessApproval,
} from "@/lib/plugin/persistent-processes/client"

import { PluginDetailGroup } from "./plugin-detail-group"

export function PluginPersistentProcessesSection({
  pluginId,
  manifest,
}: {
  pluginId: string
  manifest: PluginManifest
}) {
  const definitions = Array.isArray(manifest.persistentProcesses)
    ? manifest.persistentProcesses
    : []
  if (definitions.length === 0) return null
  return <Section key={pluginId} pluginId={pluginId} definitions={definitions} />
}

function Section({
  pluginId,
  definitions,
}: {
  pluginId: string
  definitions: readonly PluginPersistentProcessDef[]
}) {
  const t = useTranslations("plugins.persistentProcesses")
  const describe = useProcessReasonText()
  const records = usePersistentProcesses()
  const [supported, setSupported] = useState<boolean>()
  const [approvals, setApprovals] = useState<GivenProcessApproval[]>([])
  const [withdrawing, setWithdrawing] = useState(false)

  const load = useCallback(async () => {
    const available = await persistentProcessesSupported()
    const given = available ? await listPersistentProcessApprovals(pluginId).catch(() => []) : []
    return { available, given }
  }, [pluginId])

  // A start may be agreed to while the page is open. Its record tells.
  const starts = records.filter((record) => record.ownerId === pluginId)
  const started = starts.map((record) => record.jobId).join()
  useEffect(() => {
    let over = false
    void load().then(({ available, given }) => {
      if (over) return
      setSupported(available)
      setApprovals(given)
    })
    return () => {
      over = true
    }
  }, [load, started])

  const withdraw = async () => {
    setWithdrawing(true)
    try {
      await withdrawPersistentProcessApprovals(pluginId)
      setApprovals([])
      toast.success(t("detail.withdrawn"))
    } catch (error) {
      toast.error(t("detail.withdrawFailed", { error: describe.error(error) }))
    } finally {
      setWithdrawing(false)
    }
  }

  return (
    <PluginDetailGroup
      title={t("detail.title")}
      icon={<ServerIcon className="size-3.5" aria-hidden />}
      actions={<Badge variant="outline">{t("detail.experimental")}</Badge>}
      testId="plugin-persistent-processes-section"
    >
      <div className="space-y-3">
        <ul className="space-y-2">
          {definitions.map((def) => (
            <Definition
              key={def.id}
              pluginId={pluginId}
              def={def}
              running={
                starts.filter(
                  (record) => record.declarationId === def.id && isLiveProcessState(record.state)
                ).length
              }
            />
          ))}
        </ul>
        {supported === false ? (
          <p className="text-xs text-muted-foreground">{t("detail.unsupported")}</p>
        ) : null}
        {supported ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-medium">{t("detail.agreed")}</h4>
              {approvals.length > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={withdrawing}
                  onClick={() => void withdraw()}
                >
                  {t("detail.withdraw")}
                </Button>
              ) : null}
            </div>
            {approvals.length > 0 ? (
              <>
                <ul className="space-y-1 text-xs" data-testid="process-approvals">
                  {approvals.map((approval) => (
                    <Approval
                      key={`${approval.declarationId}/${approval.root}/${approval.approvedAt}`}
                      pluginId={pluginId}
                      approval={approval}
                      def={definitions.find(({ id }) => id === approval.declarationId)}
                    />
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">{t("detail.withdrawHint")}</p>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{t("detail.empty")}</p>
            )}
          </div>
        ) : null}
      </div>
    </PluginDetailGroup>
  )
}

function Definition({
  pluginId,
  def,
  running,
}: {
  pluginId: string
  def: PluginPersistentProcessDef
  running: number
}) {
  const t = useTranslations("plugins.persistentProcesses")
  const label = useProcessLabel(pluginId, def.id, def.label)
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <span className="min-w-0 break-words">{label}</span>
      <span className="min-w-32 flex-1 text-xs text-muted-foreground">
        {t(def.scope === "app" ? "detail.scopeApp" : "detail.scopeWorkspace")}
      </span>
      {def.exposure === "network" ? (
        <Badge variant="warning" title={t("exposure.hint")}>
          {t("exposure.network")}
        </Badge>
      ) : null}
      {running > 0 ? (
        <Badge variant="secondary">{t("detail.runs", { count: running })}</Badge>
      ) : null}
    </li>
  )
}

function Approval({
  pluginId,
  approval,
  def,
}: {
  pluginId: string
  approval: GivenProcessApproval
  def: PluginPersistentProcessDef | undefined
}) {
  const t = useTranslations("plugins.persistentProcesses.detail")
  const label = useProcessLabel(pluginId, def?.id ?? "", def?.label ?? "")
  if (!def) {
    return (
      <li className="break-all text-muted-foreground">
        {t("agreedOther", { root: approval.root })}
      </li>
    )
  }
  return (
    <li className="flex flex-wrap gap-x-2">
      <span className="font-medium break-words">{label}</span>
      <span className="break-all text-muted-foreground">
        {def.scope === "app" ? t("scopeApp") : approval.root}
      </span>
    </li>
  )
}
