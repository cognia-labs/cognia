"use client"

/**
 * "Install WASM plugin from Git" dialog.
 *
 * Fetches a prebuilt component into staging, runs the shared install review on
 * it, then commits through PluginManager's install and runtime transaction.
 *
 * A missing toolchain (git / cargo-component) surfaces as a
 * `GitToolchainMissingError`, which we render with install-help text rather
 * than a raw error string.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { AlertCircleIcon, GitBranchIcon, Loader2Icon, WrenchIcon } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { GitToolchainMissingError, type GitInstallResult } from "@/lib/plugin/package/git-installer"
import { getPluginManager } from "@/lib/plugin/core/manager"
import type { StagedPackageReview } from "@/lib/plugin/security/wasm-grant"
import type { RunMarketplaceInstallResult } from "@/lib/plugin/marketplace/install-flow"
import { useBundleInstall } from "@/hooks/plugins/use-bundle-install"

export interface PluginWasmFromGitDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onInstalled?: (result: GitInstallResult) => void
}

type Stage = "input" | "installing" | "error" | "toolchain-missing"

export function PluginWasmFromGitDialog({
  open,
  onOpenChange,
  onInstalled,
}: PluginWasmFromGitDialogProps) {
  const t = useTranslations("plugins.wasmGitInstall")
  const { install: reviewAndInstall, dialogs } = useBundleInstall()
  const [repoUrl, setRepoUrl] = useState("")
  const [branch, setBranch] = useState("")
  const [stage, setStage] = useState<Stage>("input")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const reset = useCallback(() => {
    setRepoUrl("")
    setBranch("")
    setStage("input")
    setErrorMessage(null)
  }, [])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (stage === "installing") return
      if (!next) reset()
      onOpenChange(next)
    },
    [onOpenChange, reset, stage]
  )

  const handleInstall = useCallback(async () => {
    const trimmedUrl = repoUrl.trim()
    if (!trimmedUrl) {
      setErrorMessage(t("emptyError"))
      setStage("error")
      return
    }
    setErrorMessage(null)
    setStage("installing")
    try {
      // The manager holds the fetched package and waits for the review; the
      // last step of the review in turn waits for the manager to commit.
      let review: Promise<RunMarketplaceInstallResult> | undefined
      const commit: Promise<GitInstallResult | null> = getPluginManager().installWasmPluginFromGit(
        { repoUrl: trimmedUrl, branch: branch.trim() || undefined },
        (staged) =>
          new Promise<StagedPackageReview | null>((decide) => {
            review = reviewAndInstall({
              manifest: staged.manifest,
              authorFingerprint: staged.authorFingerprint,
              commit: (grant, config) => {
                decide(grant ? { grant, config } : null)
                return commit
              },
            }).finally(() => decide(null))
          })
      )
      const result = await commit
      const outcome = await review
      if (outcome?.status === "failed") throw new Error(outcome.message)
      if (!result) {
        setStage("input")
        return
      }
      onInstalled?.(result)
      reset()
      onOpenChange(false)
    } catch (error) {
      if (error instanceof GitToolchainMissingError) {
        setErrorMessage(error.message)
        setStage("toolchain-missing")
        return
      }
      setErrorMessage(error instanceof Error ? error.message : String(error))
      setStage("error")
    }
  }, [repoUrl, branch, reviewAndInstall, onInstalled, onOpenChange, reset, t])

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        {/* Bounded to the viewport: header and footer stay put and the stage
            body is the one scroller, so a multi-line clone/build error under a
            phone keyboard can't push Install off screen. The body's `-m-1 p-1`
            keeps input focus rings from being clipped by it. */}
        <DialogContent
          className="flex max-h-[85dvh] w-[95vw] flex-col sm:max-w-md"
          data-testid="wasm-from-git-dialog"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle className="flex items-center gap-2">
              <GitBranchIcon className="size-4 shrink-0" />
              {t("title")}
            </DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>

          <div
            className="-m-1 min-h-0 flex-1 overflow-y-auto p-1"
            data-testid="wasm-from-git-dialog-body"
          >
            {stage !== "installing" && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="wasm-git-url">{t("repoUrlLabel")}</Label>
                  <Input
                    id="wasm-git-url"
                    type="url"
                    placeholder={t("repoUrlPlaceholder")}
                    value={repoUrl}
                    onChange={(e) => setRepoUrl(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wasm-git-branch">{t("branchLabel")}</Label>
                  <Input
                    id="wasm-git-branch"
                    type="text"
                    placeholder={t("branchPlaceholder")}
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </div>
                {stage === "toolchain-missing" && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-sm"
                    role="alert"
                  >
                    <WrenchIcon className="size-4 shrink-0 text-amber-600 mt-0.5" aria-hidden />
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium">{t("toolchainMissingTitle")}</p>
                      <p className="text-xs text-muted-foreground">{t("toolchainMissingHint")}</p>
                    </div>
                  </div>
                )}
                {stage === "error" && errorMessage && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm"
                    role="alert"
                  >
                    <AlertCircleIcon
                      className="size-4 shrink-0 text-destructive mt-0.5"
                      aria-hidden
                    />
                    <span className="min-w-0 break-words">{errorMessage}</span>
                  </div>
                )}
              </div>
            )}

            {stage === "installing" && (
              <div className="flex items-center justify-center py-8">
                <Loader2Icon className="size-5 animate-spin text-muted-foreground" aria-hidden />
                <span className="ml-2 text-sm">{t("installing")}</span>
              </div>
            )}
          </div>

          <DialogFooter className="shrink-0">
            <Button
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={stage === "installing"}
            >
              {t("cancel")}
            </Button>
            <Button onClick={() => void handleInstall()} disabled={stage === "installing"}>
              {stage === "installing" ? (
                <Loader2Icon className="size-3.5 mr-1.5 animate-spin" aria-hidden />
              ) : null}
              {t("install")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {dialogs}
    </>
  )
}
