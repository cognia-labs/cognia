"use client"

/**
 * Destructive memory operations, separated from the settings above them and
 * collapsed by default.
 *
 * The scope selector is the point: a `clear` command used to be
 * all-or-nothing, so "my workspace memories are stale" had no answer short of
 * deleting everything the assistant had ever learned.
 */

import { useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { DatabaseBackupIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { MotionCollapse } from "@/components/chat/motion/motion-reveal"
import { listClearTargets, type ClearMemoryCommand } from "@/lib/memory/control-plane/clear-targets"
import {
  isQueuedMemoryResult,
  memoryWriteAuthority,
  runMemoryCommand,
} from "@/lib/memory/control-plane/routed-manage"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ConfirmActionDialog } from "@/components/shared/confirm-action-dialog"

/** Which rows a clear should match. */
export type MemoryClearScope =
  "all" | "global" | "workspace" | "character" | "invalidated" | "history"

const CLEAR_SCOPES: readonly MemoryClearScope[] = [
  "all",
  "global",
  "workspace",
  "character",
  "invalidated",
  "history",
]

/** Exported for the test — the mapping is the whole behavioral surface here. */
export function clearCommandFor(scope: MemoryClearScope): ClearMemoryCommand {
  switch (scope) {
    case "all":
      // No query: `listMemories()` returns active *and* invalidated rows when
      // no status is given, which is what "everything" must mean.
      return { kind: "clear" }
    case "invalidated":
      return { kind: "clear", query: { status: "invalidated" } }
    case "history":
      return { kind: "clear-history" }
    default:
      return { kind: "clear", query: { scope } }
  }
}

export interface MemoryDangerZoneProps {
  /** Opens expanded in tests/stories; defaults to collapsed. */
  defaultOpen?: boolean
}

export function MemoryDangerZone({ defaultOpen = false }: MemoryDangerZoneProps) {
  const t = useTranslations("settings.memory.danger")
  const [open, setOpen] = useState(defaultOpen)
  const [scope, setScope] = useState<MemoryClearScope>("all")
  const [confirmOpen, setConfirmOpen] = useState(false)
  // Undefined on a paired device: only its host knows how much it holds.
  const [matching, setMatching] = useState<number>()

  const askToClear = async () => {
    setMatching(
      memoryWriteAuthority() === "local"
        ? await listClearTargets(clearCommandFor(scope)).then(
            (rows) => rows.length,
            () => undefined
          )
        : undefined
    )
    setConfirmOpen(true)
  }

  return (
    <div className="rounded-lg border border-destructive/30 p-3" data-testid="memory-danger-zone">
      <Button
        type="button"
        variant="ghost"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="h-auto w-full justify-between gap-2 whitespace-normal p-0 text-left font-normal hover:bg-transparent"
      >
        <span className="text-sm font-medium text-destructive">{t("title")}</span>
        <span className="text-[11px] text-muted-foreground">
          {open ? t("collapse") : t("expand")}
        </span>
      </Button>

      <MotionCollapse open={open}>
        <div className="space-y-3 pt-3">
          <p className="text-[11px] text-muted-foreground">{t("description")}</p>

          <div className="space-y-1.5">
            <Label htmlFor="memory-clear-scope" className="text-xs">
              {t("scope.label")}
            </Label>
            <Select value={scope} onValueChange={(v) => setScope(v as MemoryClearScope)}>
              <SelectTrigger
                id="memory-clear-scope"
                className="w-full sm:w-72"
                aria-label={t("scope.label")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CLEAR_SCOPES.map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(`scope.options.${value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" asChild>
              <Link href="/settings?section=data">
                <DatabaseBackupIcon className="size-3.5" />
                {t("backupFirst")}
              </Link>
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void askToClear()}>
              <Trash2Icon className="size-3.5" />
              {t("clear")}
            </Button>
          </div>
        </div>
      </MotionCollapse>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t("confirm.title")}
        description={[
          t(`confirm.descriptions.${scope}`),
          ...(matching === undefined ? [] : [t("confirm.matching", { count: matching })]),
        ].join(" ")}
        confirmLabel={t("confirm.confirm")}
        cancelLabel={t("confirm.cancel")}
        tone="destructive"
        onConfirm={async () => {
          // On a paired device the host owns the store, so the clear is sent
          // there and its count is the host's to report.
          const result = await runMemoryCommand(clearCommandFor(scope))
          if (isQueuedMemoryResult(result)) {
            toast.success(t("clearQueued"))
          } else if (result.ok) {
            toast.success(
              t(scope === "history" ? "clearedHistory" : "cleared", {
                count: result.clearedCount ?? 0,
              })
            )
          } else {
            toast.error(t("clearFailed"))
          }
        }}
      />
    </div>
  )
}
