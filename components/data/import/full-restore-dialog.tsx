"use client"

// End-to-end import card: file picker, encryption-aware decryption, preview,
// merge-strategy chooser, apply, summary. Composes the import-flow hook
// with the preview/summary atoms.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { UploadIcon, LockIcon } from "lucide-react"
import { useImportFlow } from "@/hooks/data/use-import-flow"
import { PassphraseInput } from "@/components/data/shared/passphrase-input"
import { ImportPreview } from "./import-preview"
import { ImportSummary } from "./import-summary"
import type { ImportMergeStrategy } from "@/lib/data/types"
import { useAccountSyncStore } from "@/stores/account-sync/account-sync-store"

export function FullRestoreDialog() {
  const t = useTranslations("settings.data")
  const flow = useImportFlow()
  const accountSyncRunning = useAccountSyncStore((state) => state.engineStatus?.kind === "running")
  const [strategy, setStrategy] = useState<ImportMergeStrategy>("skip")
  const [includeSessions, setIncludeSessions] = useState(true)
  const [includeApiKey, setIncludeApiKey] = useState(false)
  const [restoreDeleted, setRestoreDeleted] = useState(false)
  const [confirmSyncOverwrite, setConfirmSyncOverwrite] = useState(false)
  const [passphrase, setPassphrase] = useState("")

  const busy = flow.state.status === "loading" || flow.state.status === "applying"
  const needsSyncOverwriteConfirm = strategy === "overwrite" && accountSyncRunning

  const onApply = () => {
    void flow.applyPreview({
      mergeStrategy: strategy,
      includeSessions,
      includeApiKey,
      restoreDeleted: strategy === "skip" ? restoreDeleted : undefined,
    })
  }

  return (
    <Card className="@container/full-restore space-y-3 p-4 [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2">
        <UploadIcon className="size-4" />
        <Label className="text-sm">{t("importTitle")}</Label>
      </div>
      <p className="text-xs text-muted-foreground">{t("importHint")}</p>

      <div className="grid gap-2 @md/full-restore:grid-cols-2">
        <div className="space-y-1">
          <Label className="text-[11px]">{t("mergeStrategyLabel")}</Label>
          <Select
            value={strategy}
            onValueChange={(v) => {
              setStrategy(v as ImportMergeStrategy)
              setConfirmSyncOverwrite(false)
            }}
          >
            <SelectTrigger className="min-w-0 max-w-full [&_[data-slot=select-value]]:min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="skip">{t("strategySkip")}</SelectItem>
              <SelectItem value="overwrite">{t("strategyOverwrite")}</SelectItem>
              <SelectItem value="duplicate">{t("strategyDuplicate")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2 pt-5">
          <label className="flex items-center gap-2 text-xs">
            <Switch checked={includeSessions} onCheckedChange={setIncludeSessions} />
            {t("includeSessions")}
          </label>
          <label className="flex items-center gap-2 text-xs">
            <Switch checked={includeApiKey} onCheckedChange={setIncludeApiKey} />
            {t("includeApiKey")}
          </label>
          {strategy === "skip" && (
            <label className="flex items-center gap-2 text-xs">
              <Switch checked={restoreDeleted} onCheckedChange={setRestoreDeleted} />
              {t("restoreDeleted")}
            </label>
          )}
        </div>
      </div>

      {needsSyncOverwriteConfirm && (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs">
          <p className="text-amber-700 dark:text-amber-300">{t("overwriteSyncWarning")}</p>
          <label className="flex items-center gap-2">
            <Switch checked={confirmSyncOverwrite} onCheckedChange={setConfirmSyncOverwrite} />
            {t("overwriteSyncConfirm")}
          </label>
        </div>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={flow.reset} disabled={busy}>
          {t("reset")}
        </Button>
        <Button size="sm" onClick={() => void flow.pickFile()} disabled={busy}>
          {flow.state.status === "loading" ? t("loading") : t("importButton")}
        </Button>
      </div>

      {flow.state.status === "needsPassphrase" && (
        <Surface className="space-y-2 rounded-md border border-transparent bg-muted/60 p-3 text-xs">
          <div className="flex items-center gap-2">
            <LockIcon className="size-4" />
            <span className="font-medium">{t("backup.encryptedFileDetected")}</span>
          </div>
          <p className="text-muted-foreground">{t("backup.enterPassphrase")}</p>
          {flow.state.lastError && (
            <p className="text-destructive">{t("backup.wrongPassphrase")}</p>
          )}
          <PassphraseInput value={passphrase} onChange={setPassphrase} autoFocus />
          <div className="flex justify-end">
            <Button
              size="sm"
              onClick={() => void flow.submitPassphrase(passphrase)}
              disabled={!passphrase || busy}
            >
              {t("backup.unlockButton")}
            </Button>
          </div>
        </Surface>
      )}

      {flow.state.status === "preview" && (
        <>
          <ImportPreview pkg={flow.state.pkg} sectionCounts={flow.state.streamSectionCounts} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={flow.reset}>
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              onClick={onApply}
              disabled={busy || (needsSyncOverwriteConfirm && !confirmSyncOverwrite)}
            >
              {flow.state.status === "preview" ? t("apply") : t("applying")}
            </Button>
          </div>
        </>
      )}

      {flow.state.status === "applying" && (
        <p className="text-xs italic text-muted-foreground">
          {flow.state.progress
            ? t("applyingProgress", {
                count: flow.state.progress.processedRows,
              })
            : t("applying")}
        </p>
      )}

      {flow.state.status === "done" && <ImportSummary summary={flow.state.summary} />}

      {flow.state.status === "error" && (
        <div className="space-y-2">
          <p className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive">
            {flow.state.message}
          </p>
          {flow.state.partialSummary && (
            <Surface className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs">
              <p className="text-amber-700 dark:text-amber-300">{t("partialRestoreWarning")}</p>
              <ImportSummary summary={flow.state.partialSummary} />
            </Surface>
          )}
        </div>
      )}
    </Card>
  )
}
