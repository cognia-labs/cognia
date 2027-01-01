"use client"

/**
 * One submodule: the commit its parent records, the one that is checked out,
 * and what lies between them.
 *
 * Two different things can have changed and they are committed in different
 * places, so they are said apart: another commit is the parent's to record,
 * edited files are the submodule's own.
 */

import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { gitTargetInside } from "@/lib/git/target"
import { useGitStore } from "@/stores/git/git-store"
import type { GitSubmodule } from "@cognia/plugin-contract/types/git/index"

export type SubmoduleActions = Pick<UseGitActionsResult, "updateSubmodules"> &
  Partial<Pick<UseGitActionsResult, "can">> & { stage: (paths: string[]) => Promise<unknown> }

interface SubmoduleCardProps {
  rootDir: string
  submodule: GitSubmodule
  actions: SubmoduleActions
  /** After the page moved into the submodule. */
  onOpened?: () => void
}

const short = (oid: string | null) => oid?.slice(0, 7) ?? ""

export function SubmoduleCard({ rootDir, submodule, actions, onOpened }: SubmoduleCardProps) {
  const t = useTranslations("sourceControl.submodules")
  const busy = useGitStore((s) =>
    s.running.some((entry) => entry.op === "submodule" && entry.rootDir === rootDir)
  )
  const { path, pointer, recordedOid, stagedOid, checkedOutOid, initialized, changedFiles } =
    submodule
  const can = actions.can ?? (() => true)
  const canUpdate = can("git_submodule_update") && !busy
  const moved = initialized && checkedOutOid !== null && checkedOutOid !== stagedOid
  const staged = stagedOid !== null && stagedOid !== recordedOid
  const update = (to: "recorded" | "latest", syncUrl = false) =>
    void actions.updateSubmodules([path], to, { syncUrl })
  const buttonClass = "h-7 px-2.5 text-xs pointer-coarse:h-11"

  return (
    <div className="space-y-2 text-[13px]" data-testid={`submodule-${path}`}>
      <p className="text-xs text-muted-foreground">
        {!initialized
          ? t("notCheckedOut", { commit: short(stagedOid ?? recordedOid) })
          : moved || staged
            ? t("moved", { recorded: short(recordedOid), checkedOut: short(checkedOutOid) })
            : t("asRecorded", { commit: short(checkedOutOid) })}
      </p>

      {pointer ? (
        <div data-testid="submodule-pointer">
          <p className="text-xs">
            {pointer.unknown
              ? t("pointerUnknown")
              : pointer.ahead > 0 && pointer.behind > 0
                ? t("pointerDiverged", { ahead: pointer.ahead, behind: pointer.behind })
                : pointer.ahead > 0
                  ? t("pointerAhead", { count: pointer.ahead })
                  : t("pointerBehind", { count: pointer.behind })}
          </p>
          {pointer.commits.length > 0 ? (
            <ul className="mt-1 rounded-md bg-(--control-fill) py-1">
              {pointer.commits.map((commit) => (
                <li key={commit.oid} className="flex items-baseline gap-2 px-2 py-0.5 text-xs">
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {short(commit.oid)}
                  </span>
                  <span className="min-w-0 truncate" title={commit.summary}>
                    {commit.summary}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {changedFiles > 0 ? (
        <p className="text-xs text-warning-ink" data-testid="submodule-edited">
          {t("edited", { count: changedFiles })}
        </p>
      ) : null}
      {submodule.urlChanged ? (
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-warning-ink">
          <span className="min-w-0 break-all">{t("urlChanged", { url: submodule.url ?? "" })}</span>
          <Button
            size="xs"
            variant="ghost"
            className="pointer-coarse:h-11"
            disabled={!canUpdate}
            onClick={() => update("recorded", true)}
            data-testid="submodule-sync-url"
          >
            {t("useUrl")}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {!initialized || moved ? (
          <Button
            size="sm"
            variant={initialized ? "ghost" : "default"}
            className={buttonClass}
            disabled={!canUpdate}
            onClick={() => update("recorded")}
            data-testid="submodule-update-recorded"
          >
            {t(initialized ? "backToRecorded" : "checkOut")}
          </Button>
        ) : null}
        {moved ? (
          <Button
            size="sm"
            className={buttonClass}
            disabled={!can("git_stage") || busy}
            onClick={() => void actions.stage([path])}
            data-testid="submodule-stage"
          >
            {t("stage")}
          </Button>
        ) : null}
        {initialized ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              className={buttonClass}
              disabled={!canUpdate}
              onClick={() => update("latest")}
              data-testid="submodule-update-latest"
            >
              {submodule.branch ? t("latestOf", { branch: submodule.branch }) : t("latest")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={buttonClass}
              onClick={() => {
                useGitStore.getState().setRootDir(gitTargetInside(rootDir, path))
                onOpened?.()
              }}
              data-testid="submodule-open"
            >
              {t("open")}
            </Button>
          </>
        ) : null}
        {busy ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
      </div>
    </div>
  )
}
