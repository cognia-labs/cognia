"use client"

// How full the origin is, what to do about it, and which categories are worth
// cleaning up. Each suggestion opens that category's cleanup preview.

import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  HelpCircleIcon,
  LightbulbIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { suggestCleanup } from "@/lib/storage"
import type { StorageCategory, StorageCategoryInfo, StorageHealth } from "@/lib/storage"

const STATUS_STYLES = {
  unknown: { icon: HelpCircleIcon, color: "text-muted-foreground", bgColor: "bg-muted" },
  healthy: { icon: CheckCircle2Icon, color: "text-green-500", bgColor: "bg-green-500/10" },
  warning: { icon: AlertTriangleIcon, color: "text-yellow-500", bgColor: "bg-yellow-500/10" },
  critical: { icon: XCircleIcon, color: "text-red-500", bgColor: "bg-red-500/10" },
} as const

const ISSUE_STYLES = {
  warning: "border-yellow-500/50 bg-yellow-500/5",
  critical: "border-red-500/50 bg-red-500/5",
} as const

interface StorageHealthDisplayProps {
  health: StorageHealth | null
  categories: readonly StorageCategoryInfo[]
  formatBytes: (bytes: number) => string
  /** Opens the cleanup preview of one category. */
  onCleanCategory: (category: StorageCategory) => void
  disabled?: boolean
  className?: string
}

export function StorageHealthDisplay({
  health,
  categories,
  formatBytes,
  onCleanCategory,
  disabled = false,
  className,
}: StorageHealthDisplayProps) {
  const t = useTranslations("settings.data.health")
  const tBreakdown = useTranslations("settings.data.breakdown")
  if (!health) return null

  const { status } = health
  const { icon: StatusIcon, color, bgColor } = STATUS_STYLES[status]
  const percent = health.usagePercent.toFixed(1)
  const suggestions = suggestCleanup(categories)

  return (
    <div className={cn("space-y-3 [overflow-wrap:anywhere]", className)}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className={cn("rounded-full p-1", bgColor)}>
            <StatusIcon className={cn("size-4", color)} />
          </div>
          <span className="text-sm font-medium">{t(status)}</span>
        </div>
        {status !== "unknown" && (
          <Badge variant="outline" className="text-[10px]">
            {percent}% {t("used")}
          </Badge>
        )}
      </div>

      {(status === "warning" || status === "critical") && (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">{t("issues")}</h4>
          <div className={cn("rounded-md border p-2 text-xs", ISSUE_STYLES[status])}>
            <p className="font-medium">{t(`issue.${status}`, { percent })}</p>
            <p className="mt-0.5 text-muted-foreground">{t(`advice.${status}`)}</p>
          </div>
        </div>
      )}

      {suggestions.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">{t("recommendations")}</h4>
          {suggestions.map((suggestion) => {
            const action = t("recommendation", {
              category: tBreakdown(`categories.${suggestion.category}`),
            })
            const size = formatBytes(suggestion.totalSize)
            return (
              <div
                key={suggestion.category}
                className="flex items-start gap-2 rounded-md border p-2 text-xs"
              >
                <LightbulbIcon className="mt-0.5 size-3.5 shrink-0 text-yellow-500" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{action}</p>
                  <p className="text-muted-foreground">
                    {t("recommendationDetail", {
                      count: suggestion.itemCount,
                      size: suggestion.estimated ? tBreakdown("approximate", { size }) : size,
                    })}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6 shrink-0"
                  disabled={disabled}
                  aria-label={action}
                  onClick={() => onCleanCategory(suggestion.category)}
                >
                  <Trash2Icon className="size-3" />
                </Button>
              </div>
            )
          })}
        </div>
      )}

      {status === "healthy" && <p className="text-xs text-muted-foreground">{t("allGood")}</p>}
    </div>
  )
}
