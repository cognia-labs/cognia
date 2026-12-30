"use client"

// Pi packages shipped by Cognia plugins (ADR-0210) — one component shared by
// the plugin detail page (narrowed to one plugin) and the Agent packages pane
// (every enabled plugin).
//
// What each row must say before the user acts, because none of it is visible
// from Pi's side:
//
//   - whether the package's dependency step has run (Pi never installs
//     dependencies for a local package), with the exact command behind a
//     confirmation before anything is spawned;
//   - where it is installed, per scope, matched by Pi's own identity rule;
//   - that installing without a reachable Pi only records intent (degraded);
//   - whether Pi agents can load it in hosted sessions, which tools it adds,
//     and whether it takes over the session's tool surface.

import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  HammerIcon,
  PackageIcon,
  PlugZapIcon,
  TerminalIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  useContributedPiPackages,
  type ContributedPiPackageView,
} from "@/hooks/plugins/use-contributed-pi-packages"
import type { UsePiPackagesResult } from "@/hooks/plugins/use-pi-packages"
import { satisfiesMinVersion } from "@/lib/cli-bridge/detect-cli"
import { resolvePluginLabel } from "@/lib/plugin/i18n/plugin-label"
import {
  installPiPackage,
  piPackageInstallStateFromSnapshot,
  preparePiPackage,
  removePiPackage,
  type PiPackagePreparePlan,
} from "@/lib/plugin/pi-packages/operations"
import { piPackageErrorKey } from "@/lib/plugin/pi-packages/error-keys"
import type { PiPackagePrepareState } from "@/lib/plugin/pi-packages/resolve"
import { usePluginDisplayName } from "@/hooks/plugins/use-plugin-display-name"
import type { PiPackageScope } from "@/lib/pi-packages/types"
import { PiRemoveConfirmation } from "./pi-installed-list"

const PREPARE_STATUS_KEYS: Record<PiPackagePrepareState, string> = {
  "not-required": "notRequired",
  prepared: "prepared",
  missing: "missing",
  unverifiable: "unverifiable",
  unknown: "unknown",
}

type PackageAction = { kind: "prepare" } | { kind: "install" | "remove"; scope: PiPackageScope }

interface PendingPrepare {
  plan: PiPackagePreparePlan
  thenInstall: boolean
  resolve: (approved: boolean) => void
}

interface PackageOperation {
  entry: ContributedPiPackageView["entry"]
  prompt?: PendingPrepare
}

export interface ContributedPiPackageListProps {
  /** Narrow to one plugin's packages (the plugin detail page). */
  pluginId?: string
  /** The shared Pi snapshot (CLI availability, both scopes, workspace). */
  pi: UsePiPackagesResult
  busySpec?: string | null
  runExclusive?: (key: string, execute: () => Promise<void>) => Promise<void>
}

export function ContributedPiPackageList({
  pluginId,
  pi,
  busySpec = null,
  runExclusive,
}: ContributedPiPackageListProps) {
  const t = useTranslations("plugins.piPackages")
  const tAll = useTranslations()
  const { packages, loading, refresh } = useContributedPiPackages(pluginId)
  const [busy, setBusy] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingPrepare | null>(null)

  const snapshot = pi.loading ? null : pi.snapshot
  const active = useRef<PackageOperation | null>(null)

  const cancelActive = useCallback(() => {
    const operation = active.current
    if (!operation) return
    active.current = null
    operation.prompt?.resolve(false)
    setPending(null)
    setBusy(null)
  }, [])

  useLayoutEffect(() => cancelActive, [snapshot, pluginId, pi.relocatedAgentDir, cancelActive])
  useLayoutEffect(() => {
    const request = active.current?.entry
    if (!request) return
    const entry = packages.find((view) => view.entry.ref === request.ref)?.entry
    if (!entry || entry.def !== request.def || entry.installRoot !== request.installRoot)
      cancelActive()
  }, [packages, cancelActive])

  /**
   * The localized reason for a failure code. The runtime's English sentence
   * never reaches the UI as the message — only as the toast's details line.
   */
  const describeError = useCallback(
    (code: string | undefined, params: Record<string, string | number> = {}): string =>
      t(`errors.${piPackageErrorKey(code, "executionFailed")}`, params),
    [t]
  )

  const displayName = useCallback(
    (view: ContributedPiPackageView) =>
      resolvePluginLabel(tAll, view.entry.pluginId, view.entry.def.nameKey, view.entry.def.name),
    [tAll]
  )

  const scopeLabel = useCallback(
    (scope: PiPackageScope) =>
      scope === "user" ? t("install.scopeUser") : t("install.scopeProject"),
    [t]
  )

  if (packages.length === 0) return null
  if (!snapshot) {
    if (!pluginId) return null
    if (pi.loading) return <p role="status">{t("loading")}</p>
    return (
      <Alert>
        <AlertDescription>{tAll("plugins.agentPackages.center.status.failed")}</AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void pi.reload()}>
          {tAll("plugins.agentPackages.actions.reload")}
        </Button>
      </Alert>
    )
  }

  const settlePending = (approved: boolean) => {
    if (!pending || active.current?.prompt !== pending) return
    active.current.prompt = undefined
    pending.resolve(approved)
    setPending(null)
  }

  const execute = async (view: ContributedPiPackageView, action: PackageAction) => {
    if (active.current) return
    const operation: PackageOperation = { entry: view.entry }
    active.current = operation
    const current = () => active.current === operation
    const { ref } = view.entry
    const name = displayName(view)
    const context = {
      cwd: snapshot.projectCwd,
      cli: snapshot.cli,
      ...(pi.relocatedAgentDir ? { agentDir: pi.relocatedAgentDir } : {}),
    }

    const prepare = async () => {
      setBusy(`${ref}:prepare`)
      const outcome = await preparePiPackage(ref, {
        confirm: (plan) =>
          new Promise<boolean>((resolve) => {
            if (!current()) return resolve(false)
            const prompt = { plan, thenInstall: action.kind === "install", resolve }
            operation.prompt = prompt
            setPending(prompt)
          }),
      })
      if (!current() || outcome.code === "declined") return false
      refresh()
      if (!outcome.ok) {
        const plan = outcome.plan
        toast.error(
          t("prepare.failureToast", {
            name,
            message: describeError(outcome.code, {
              program: plan?.program ?? "",
              code: outcome.exitCode ?? "?",
              seconds: plan ? Math.round(plan.timeoutMs / 1000) : 0,
              path: outcome.link ?? "",
            }),
          }),
          { description: failureDetails(outcome.output, outcome.error) }
        )
        return false
      }
      toast.success(t("prepare.successToast", { name }))
      return true
    }

    try {
      if (action.kind === "prepare") {
        await prepare()
        return
      }
      const { kind, scope } = action
      const step = `${ref}:${kind}:${scope}`
      setBusy(step)
      let outcome = await (kind === "install" ? installPiPackage : removePiPackage)(
        ref,
        scope,
        context
      )
      if (!current()) return
      if (kind === "install" && outcome.code === "needs-prepare") {
        if (!(await prepare()) || !current()) return
        setBusy(step)
        outcome = await installPiPackage(ref, scope, context)
        if (!current()) return
      }
      if (outcome.ok) {
        const key =
          kind === "remove"
            ? "install.removeSuccessToast"
            : outcome.degradedReason
              ? "install.successDegradedToast"
              : "install.successToast"
        toast.success(t(key, { name, scope: scopeLabel(scope) }))
        await pi.reload()
      } else {
        toast.error(
          t(kind === "remove" ? "install.removeFailureToast" : "install.failureToast", {
            name,
            message: describeError(outcome.code),
          }),
          { description: failureDetails(outcome.output, outcome.error) }
        )
      }
    } finally {
      if (current()) {
        active.current = null
        setBusy(null)
      }
    }
  }

  const run = (view: ContributedPiPackageView, action: PackageAction) =>
    runExclusive ? runExclusive(view.entry.ref, () => execute(view, action)) : execute(view, action)

  return (
    <div className="space-y-2" data-testid="contributed-pi-packages">
      {!snapshot.cli.available && (
        <Alert data-testid="contributed-pi-packages-degraded">
          <TerminalIcon className="size-4" />
          <AlertDescription className="text-xs">{t("install.degraded")}</AlertDescription>
        </Alert>
      )}
      <ul className="space-y-2">
        {packages.map((view) => (
          <ContributedPiPackageRow
            key={view.entry.ref}
            view={view}
            name={displayName(view)}
            description={
              view.entry.def.descriptionKey || view.entry.def.description
                ? resolvePluginLabel(
                    tAll,
                    view.entry.pluginId,
                    view.entry.def.descriptionKey,
                    view.entry.def.description ?? ""
                  )
                : ""
            }
            showPlugin={!pluginId}
            loading={loading}
            snapshot={snapshot}
            busy={busy ?? busySpec}
            describeError={describeError}
            onPrepare={() => void run(view, { kind: "prepare" })}
            onInstall={(scope) => void run(view, { kind: "install", scope })}
            onRemove={(scope) => void run(view, { kind: "remove", scope })}
          />
        ))}
      </ul>

      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && settlePending(false)}>
        <AlertDialogContent data-testid="pi-package-prepare-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("prepare.dialogTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              <PrepareDialogDescription pluginId={pending?.plan.pluginId ?? null} />
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pending && (
            <div className="space-y-2 text-xs">
              <div>
                <div className="text-muted-foreground">{t("prepare.commandLabel")}</div>
                <code
                  className="bg-muted block rounded px-2 py-1 font-mono break-all"
                  data-testid="pi-package-prepare-command"
                >
                  {pending.plan.commandLine}
                </code>
              </div>
              <div>
                <div className="text-muted-foreground">{t("prepare.cwdLabel")}</div>
                <code className="bg-muted block rounded px-2 py-1 font-mono break-all">
                  {pending.plan.cwd}
                </code>
              </div>
              <p className="text-muted-foreground">
                {t("prepare.timeout", { seconds: Math.round(pending.plan.timeoutMs / 1000) })}
              </p>
              {pending.thenInstall && <p>{t("prepare.thenInstall")}</p>}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => settlePending(false)}>
              {t("prepare.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => settlePending(true)}
              data-testid="pi-package-prepare-confirm"
            >
              {t("prepare.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/**
 * What the toast's details line shows: Pi's or the package manager's own
 * output when there is any (the last part, which is where the error is),
 * otherwise the runtime's sentence. Data, not UI copy — it is never localized.
 */
function failureDetails(output: string | undefined, error: string | undefined): string | undefined {
  const text = output?.trim() || error?.trim()
  if (!text) return undefined
  return text.length > 600 ? `…${text.slice(-600)}` : text
}

function PrepareDialogDescription({ pluginId }: { pluginId: string | null }) {
  const t = useTranslations("plugins.piPackages")
  const plugin = usePluginDisplayName(pluginId)
  return <>{t("prepare.dialogDescription", { plugin })}</>
}

interface RowProps {
  view: ContributedPiPackageView
  name: string
  description: string
  showPlugin: boolean
  loading: boolean
  snapshot: NonNullable<UsePiPackagesResult["snapshot"]>
  busy: string | null
  describeError: (code: string | undefined, params?: Record<string, string | number>) => string
  onPrepare: () => void
  onInstall: (scope: PiPackageScope) => void
  onRemove: (scope: PiPackageScope) => void
}

function ContributedPiPackageRow({
  view,
  name,
  description,
  showPlugin,
  loading,
  snapshot,
  busy,
  describeError,
  onPrepare,
  onInstall,
  onRemove,
}: RowProps) {
  const t = useTranslations("plugins.piPackages")
  const pluginName = usePluginDisplayName(view.entry.pluginId)
  const { entry, resolved, error } = view
  const def = entry.def
  const testId = `contributed-pi-package-${entry.ref.replace(/[^a-z0-9-]/gi, "-")}`
  const installState = resolved
    ? piPackageInstallStateFromSnapshot(resolved.packageDir, snapshot)
    : null
  const piVersion = snapshot.cli.version
  const versionUnmet =
    Boolean(def.minPiVersion && piVersion) &&
    !satisfiesMinVersion(piVersion ?? null, def.minPiVersion)
  const rowBusy = busy?.startsWith(`${entry.ref}:`) ?? false
  const anyBusy = busy !== null

  return (
    <li>
      <Card className="space-y-2 p-3" data-testid={testId}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5">
              <PackageIcon className="size-3.5 shrink-0" />
              <span className="text-sm font-medium">{name}</span>
              {showPlugin && (
                <Badge variant="outline" className="text-[10px]">
                  {t("fromPlugin", { plugin: pluginName })}
                </Badge>
              )}
            </div>
            {description && <p className="text-muted-foreground text-xs">{description}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {def.minPiVersion && (
              <Badge
                variant={versionUnmet ? "destructive" : "outline"}
                className="font-mono text-[10px]"
                data-testid={`${testId}-min-version`}
              >
                {versionUnmet
                  ? t("minPiVersionUnmet", {
                      version: def.minPiVersion,
                      installed: piVersion ?? "",
                    })
                  : t("minPiVersion", { version: def.minPiVersion })}
              </Badge>
            )}
            {resolved && (
              <Badge
                variant={
                  resolved.prepareState === "missing" || resolved.prepareState === "unknown"
                    ? "destructive"
                    : "outline"
                }
                className="text-[10px]"
                data-testid={`${testId}-prepare-state`}
              >
                {t(`prepare.status.${PREPARE_STATUS_KEYS[resolved.prepareState]}`)}
              </Badge>
            )}
          </div>
        </div>

        {error ? (
          <Alert variant="destructive" data-testid={`${testId}-error`}>
            <AlertTriangleIcon className="size-4" />
            <AlertDescription className="text-xs">{describeError(error.code)}</AlertDescription>
          </Alert>
        ) : !resolved ? (
          loading && <p className="text-muted-foreground text-xs">{t("loading")}</p>
        ) : (
          <>
            <div className="text-muted-foreground flex gap-1 text-[11px]">
              <span>{t("pathLabel")}</span>
              <code className="font-mono break-all">{resolved.packageDir}</code>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {def.prepare && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  disabled={anyBusy}
                  onClick={onPrepare}
                  data-testid={`${testId}-prepare`}
                >
                  <HammerIcon className="size-3.5" />
                  {busy === `${entry.ref}:prepare`
                    ? t("prepare.running")
                    : resolved.prepareState === "prepared"
                      ? t("prepare.rerun")
                      : t("prepare.run")}
                </Button>
              )}
              {(["user", "project"] as const).map((scope) => {
                const installed = scope === "user" ? installState?.user : installState?.project
                const unavailable = scope === "project" && installState?.project === null
                const actionButton = (
                  <Button
                    type="button"
                    variant={installed ? "ghost" : "outline"}
                    size="sm"
                    className="h-7 text-xs"
                    disabled={anyBusy || unavailable}
                    title={unavailable ? t("install.noWorkspace") : undefined}
                    onClick={installed ? undefined : () => onInstall(scope)}
                    data-testid={`${testId}-${installed ? "remove" : "install"}-${scope}`}
                  >
                    {rowBusy &&
                    (busy === `${entry.ref}:install:${scope}` ||
                      busy === `${entry.ref}:remove:${scope}`)
                      ? t("install.working")
                      : installed
                        ? t("install.remove")
                        : t("install.install")}
                  </Button>
                )
                return (
                  <div key={scope} className="flex items-center gap-1">
                    <Badge variant="secondary" className="text-[10px]">
                      {t("install.scopeStatus", {
                        scope:
                          scope === "user" ? t("install.scopeUser") : t("install.scopeProject"),
                        status: installed ? t("install.installed") : t("install.notInstalled"),
                      })}
                    </Badge>
                    {installed ? (
                      <PiRemoveConfirmation
                        key={resolved.packageDir}
                        name={name}
                        spec={resolved.packageDir}
                        scope={scope}
                        snapshot={snapshot}
                        onConfirm={() => onRemove(scope)}
                      >
                        {actionButton}
                      </PiRemoveConfirmation>
                    ) : (
                      actionButton
                    )}
                  </div>
                )
              })}
            </div>

            {resolved.hosted ? (
              <div className="space-y-1 text-xs" data-testid={`${testId}-hosted`}>
                <div className="flex items-center gap-1">
                  <PlugZapIcon className="size-3.5" />
                  <span>{t("hosted.available")}</span>
                </div>
                {resolved.tools.length > 0 && (
                  <p className="text-muted-foreground font-mono text-[11px]">
                    {t("hosted.tools", { tools: resolved.tools.join(", ") })}
                  </p>
                )}
                {resolved.controlsSession && (
                  <p
                    className="flex items-start gap-1 text-amber-700 dark:text-amber-400"
                    data-testid={`${testId}-controls-session`}
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    {t("hosted.controlsSession")}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-muted-foreground flex items-center gap-1 text-xs">
                <CheckCircle2Icon className="size-3.5" />
                {t("hosted.installOnly")}
              </p>
            )}
          </>
        )}
      </Card>
    </li>
  )
}
