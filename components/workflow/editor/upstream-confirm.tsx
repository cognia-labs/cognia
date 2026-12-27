"use client"

/**
 * "Run this step" uses data the earlier steps already have. One without data
 * has to run for real first, which can send, write or delete something. This
 * asks before that happens and says where the rest of the data comes from.
 */

import { useCallback, useState, type ReactNode } from "react"
import { PlayIcon } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { RiskSurfaceId } from "@/lib/policy/risk/risk-surfaces"
import { subtreeOf } from "@/lib/workflow/definition/graph-scope"
import type { EditorStore } from "@/lib/workflow/editor/store"
import type { SingleStepUpstream } from "@/lib/workflow/remote/run-rejection"
import { classifyNodeRisk } from "@/lib/workflow/runtime/node-risk"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

/** Resolves to whether these steps may run for real. */
export type ConfirmUpstream = (upstream: SingleStepUpstream) => Promise<boolean>

interface PendingConfirm {
  nodes: readonly WorkflowNode[]
  upstream: SingleStepUpstream
  settle: (confirmed: boolean) => void
}

export function useUpstreamConfirm(store: EditorStore): {
  confirm: ConfirmUpstream
  dialog: ReactNode
} {
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const confirm = useCallback<ConfirmUpstream>(
    (upstream) =>
      new Promise((resolve) => {
        setPending({
          nodes: store.getState().toWorkflow().nodes,
          upstream,
          settle: (confirmed) => {
            setPending(null)
            resolve(confirmed)
          },
        })
      }),
    [store]
  )
  return { confirm, dialog: pending ? <UpstreamConfirmDialog {...pending} /> : null }
}

/** What running a step can do outside the workflow; a loop does what its body does. */
function surfacesOf(nodes: readonly WorkflowNode[], stepId: string): RiskSurfaceId[] {
  const inside = subtreeOf(nodes, [stepId])
  const surfaces = nodes
    .filter(({ id, data }) => inside.has(id) && !data.disabled)
    .flatMap((node) => classifyNodeRisk(node).surfaces.map(({ id }) => id))
  return [...new Set(surfaces)]
}

export function UpstreamConfirmDialog({ nodes, upstream, settle }: PendingConfirm) {
  const t = useTranslations("workflows.upstreamConfirm")
  const tRisk = useTranslations("policy.risk.surfaces")
  const locale = useLocale()
  const labelOf = (id: string) => nodes.find((node) => node.id === id)?.data.label || id
  const names = (ids: readonly string[]) => new Intl.ListFormat(locale).format(ids.map(labelOf))
  const { runs, pinned, reused } = upstream

  return (
    <Dialog open onOpenChange={(open) => !open && settle(false)}>
      <DialogContent data-testid="workflow-upstream-confirm">
        <DialogHeader>
          <DialogTitle>{t("title", { count: runs.length })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
          {runs.map((id) => (
            <li key={id} className="flex flex-wrap items-center gap-1.5">
              <span className="min-w-0 break-words">{labelOf(id)}</span>
              {surfacesOf(nodes, id).map((surface) => (
                <Badge key={surface} variant="destructive">
                  {tRisk(`${surface}.label`)}
                </Badge>
              ))}
            </li>
          ))}
        </ul>
        {pinned.length > 0 || reused.length > 0 ? (
          <div className="space-y-1 text-xs text-muted-foreground">
            {pinned.length > 0 ? <p>{t("pinned", { names: names(pinned) })}</p> : null}
            {reused.length > 0 ? <p>{t("reused", { names: names(reused) })}</p> : null}
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => settle(false)}>
            {t("cancel")}
          </Button>
          <Button type="button" onClick={() => settle(true)} data-testid="workflow-upstream-run">
            <PlayIcon />
            {t("run", { count: runs.length + 1 })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
