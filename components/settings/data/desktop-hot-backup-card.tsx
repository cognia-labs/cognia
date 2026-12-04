"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { HardDriveDownloadIcon, FolderInputIcon, ShieldCheckIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { isTauri } from "@/lib/platform/detect"
import {
  createDesktopHotBackup,
  DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN,
  pickDesktopHotBackupArchiveFile,
  pickDesktopHotBackupRestoreDir,
  pickDesktopHotBackupSavePath,
  restoreDesktopHotBackup,
  verifyDesktopDataDirectory,
  type DesktopDataVerificationResult,
} from "@/lib/data/desktop-hot-backup"

export function DesktopHotBackupCard() {
  const t = useTranslations("settings.data.backup.desktopHotBackup")
  const [passphrase, setPassphrase] = useState("")
  const [busyAction, setBusyAction] = useState<"create" | "restore" | "verify" | null>(null)
  const [lastVerification, setLastVerification] = useState<DesktopDataVerificationResult | null>(
    null
  )

  if (!isTauri()) {
    return null
  }

  const handleCreate = async () => {
    if (passphrase.length < DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN) {
      toast.error(t("passphraseTooShort", { min: DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN }))
      return
    }
    const destination = await pickDesktopHotBackupSavePath()
    if (!destination) return
    setBusyAction("create")
    try {
      const report = await createDesktopHotBackup(destination, passphrase)
      toast.success(
        t("createSuccess", {
          databases: report.databaseCount,
          files: report.fileCount,
        })
      )
    } catch (error) {
      toast.error(
        t("createFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusyAction(null)
    }
  }

  const handleRestore = async () => {
    if (!passphrase) {
      toast.error(t("passphraseRequiredForRestore"))
      return
    }
    const archiveFile = await pickDesktopHotBackupArchiveFile()
    if (!archiveFile) return
    const destinationDir = await pickDesktopHotBackupRestoreDir()
    if (!destinationDir) return
    setBusyAction("restore")
    try {
      const result = await restoreDesktopHotBackup(archiveFile, destinationDir, passphrase, true)
      toast.success(
        t("restoreSuccess", {
          files: result.fileCount,
          destination: result.destination,
        })
      )
    } catch (error) {
      toast.error(
        t("restoreFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusyAction(null)
    }
  }

  const handleVerify = async () => {
    setBusyAction("verify")
    try {
      const result = await verifyDesktopDataDirectory()
      setLastVerification(result)
      const failedRoots = (result.rootResults ?? []).filter((root) => !root.ok)
      if (!result.sqliteIntegrity || failedRoots.length > 0) {
        const detail =
          failedRoots.length > 0
            ? failedRoots
                .map((root) => (root.error ? `${root.label}: ${root.error}` : root.label))
                .join("; ")
            : t("verifyPartialUnknown")
        toast.error(
          t("verifyPartial", {
            passed: result.checks.length,
            failed: failedRoots.length || 1,
            detail,
          })
        )
      } else {
        toast.success(
          t("verifySuccess", {
            checks: result.checks.length,
            files: result.fileCount,
          })
        )
      }
    } catch (error) {
      toast.error(
        t("verifyFailed", { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusyAction(null)
    }
  }

  const busy = busyAction !== null

  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HardDriveDownloadIcon className="size-4" />
          <Label className="text-sm">{t("title")}</Label>
        </div>
        <Badge variant="outline" className="text-[10px]">
          {t("badge")}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t("description")}</p>

      <div className="space-y-1.5">
        <Label htmlFor="desktop-hot-backup-passphrase" className="text-xs">
          {t("passphraseLabel")}
        </Label>
        <Input
          id="desktop-hot-backup-passphrase"
          type="password"
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
          placeholder={t("passphrasePlaceholder")}
          autoComplete="new-password"
          disabled={busy}
        />
      </div>

      {lastVerification && (
        <p
          className={
            !lastVerification.sqliteIntegrity ||
            (lastVerification.rootResults ?? []).some((root) => !root.ok)
              ? "text-xs text-destructive"
              : "text-xs text-muted-foreground"
          }
        >
          {!lastVerification.sqliteIntegrity ||
          (lastVerification.rootResults ?? []).some((root) => !root.ok)
            ? t("lastVerifyFailedSummary", {
                checks: lastVerification.checks.length,
                failed: (lastVerification.rootResults ?? []).filter((root) => !root.ok).length || 1,
              })
            : t("lastVerifySummary", {
                checks: lastVerification.checks.length,
                files: lastVerification.fileCount,
              })}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" onClick={() => void handleVerify()} disabled={busy}>
          <ShieldCheckIcon className="mr-1.5 size-3.5" />
          {busyAction === "verify" ? t("verifying") : t("verifyButton")}
        </Button>
        <Button variant="outline" size="sm" onClick={() => void handleRestore()} disabled={busy}>
          <FolderInputIcon className="mr-1.5 size-3.5" />
          {busyAction === "restore" ? t("restoring") : t("restoreButton")}
        </Button>
        <Button size="sm" onClick={() => void handleCreate()} disabled={busy}>
          <HardDriveDownloadIcon className="mr-1.5 size-3.5" />
          {busyAction === "create" ? t("creating") : t("createButton")}
        </Button>
      </div>
    </Card>
  )
}
