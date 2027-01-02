"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { ShieldAlertIcon, ShieldCheckIcon, ShieldQuestionIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
import { Progress } from "@/components/ui/progress"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { CogsetOutcomeList } from "@/components/plugins/cogsets/cogset-outcome-list"
import { PermissionListCard } from "@/components/plugins/dialogs/plugin-pre-install-dialog"
import { useWorkspaceRoot } from "@/hooks/plugins/use-workspace-root"
import { useWasmCapabilityGrant } from "@/hooks/plugins/use-wasm-capability-grant"
import { packageFormatErrorCode, type PackageFormatErrorCode } from "@/lib/packaging/archive-path"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import { requestPythonPreparePrompt } from "@/lib/plugin/python/prepare-prompt-requests"
import { describePrograms } from "@/lib/plugin/cli-tools/binary-status"
import { shortFingerprint } from "@/lib/plugin/security/signature"
import { unmetCogpackDependencies } from "@/lib/plugin/cogpack/dependencies"
import {
  canInstallCogpackMember,
  leftOutCogpackMembers,
  previewImportedCogset,
  selectedCogpackInstalls,
} from "@/lib/plugin/cogpack/effective-plan"
import {
  applyCogpackImport,
  CogpackImportConflictError,
  CogpackImportIncompleteError,
  planCogpackImport,
  type CogpackImportPlan,
  type CogpackImportProgress,
  type CogpackImportResult,
} from "@/lib/plugin/cogpack/import"

import { CogpackSourceLabel } from "./cogpack-source-label"

export interface CogpackImportFile {
  name: string
  bytes: Uint8Array
  /** Catalog downloads already inspected and matched against their pinned digest. */
  inspected?: CogpackImportPlan["inspected"]
}

export interface CogpackImportDialogProps {
  file: CogpackImportFile | null
  onOpenChange: (open: boolean) => void
  pluginName: (pluginId: string) => string
  /** Offer "Switch to it now" once the cogset exists. */
  onSwitch: (cogsetId: string) => void
}

/** Why an import is back at its review. */
interface ReviewNotice {
  conflict?: { reason: CogpackImportConflictError["reason"]; pluginIds: string[] }
  /** What it had installed by then, by name. */
  installed: string[]
}

type Stage =
  | { kind: "planning" }
  | { kind: "review"; plan: CogpackImportPlan; notice?: ReviewNotice }
  | {
      kind: "installing"
      plan: CogpackImportPlan
      progress: CogpackImportProgress
      cancelling: boolean
    }
  | { kind: "result"; plan: CogpackImportPlan; result: CogpackImportResult }
  | { kind: "error"; fileName: string; code: PackageFormatErrorCode | "unknown"; message: string }

function TrustBanner({ plan }: { plan: CogpackImportPlan }) {
  const t = useTranslations("plugins.cogpacks.import")
  const { trust, refusedBy, fingerprint } = plan.trust
  const signature = plan.inspected.manifest.signature
  const Icon =
    trust === "trusted"
      ? ShieldCheckIcon
      : trust === "signed-unknown"
        ? ShieldQuestionIcon
        : ShieldAlertIcon
  return (
    <Alert
      variant={trust === "trusted" && !refusedBy ? "default" : "destructive"}
      data-trust={trust}
    >
      <Icon className="size-4" />
      <AlertTitle>{t(`trust.${trust}`)}</AlertTitle>
      <AlertDescription>
        {signature && fingerprint && (
          <span className="block break-all">
            {t("signer", { name: signature.publisher, fingerprint: fingerprint.slice(0, 16) })}
          </span>
        )}
        {refusedBy && <span className="block">{t(`refused.${refusedBy}`)}</span>}
      </AlertDescription>
    </Alert>
  )
}

/** Show the planner's exact commands and the result of each choice in the same order. */
function AgentPackages({
  plan,
  result,
  selected,
  onSelect,
}: {
  plan: CogpackImportPlan
  result?: CogpackImportResult
  selected: ReadonlySet<string>
  onSelect: (key: string, checked: boolean) => void
}) {
  const t = useTranslations("plugins.cogpacks.import.agentPackages")
  const tAgent = useTranslations("plugins.agentPackages")
  if (plan.agentPackages.length === 0) return null
  const outcomes = new Map(result?.agentPackages.map((item) => [item.key, item]))
  return (
    <section className="space-y-2" aria-label={t("title")}>
      <h3 className="text-sm font-medium">{t("title")}</h3>
      {plan.members.length === 0 && (
        <p className="text-xs text-muted-foreground">{t("agentOnly")}</p>
      )}
      {!result && plan.agentPackages.some((item) => item.action === "install") && (
        <p className="text-xs text-muted-foreground">{t("consent")}</p>
      )}
      <ul className="divide-y rounded-md border text-sm">
        {plan.agentPackages.map(({ key, entry, action, command, degraded }) => {
          const outcome = outcomes.get(key)
          const status = outcome?.outcome ?? (action === "installed" ? "already-installed" : action)
          const labels = {
            installed: degraded ? "recorded" : "installed",
            "already-installed": "alreadyInstalled",
            "needs-workspace": "needsWorkspace",
            manual: command ? "manualCommand" : "manual",
            failed: "failed",
            skipped: "skipped",
          } as const
          return (
            <li key={key} className="space-y-1.5 break-words px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">
                  {entry.name} {entry.version}
                </span>
                <Badge variant="outline">{tAgent(`center.hosts.${entry.host}`)}</Badge>
                <Badge variant="secondary">{tAgent(`scope.${entry.scope}`)}</Badge>
              </div>
              <code className="block break-all text-xs">{entry.source.spec}</code>
              {entry.source.marketplace && (
                <code className="block break-all text-xs">{entry.source.marketplace}</code>
              )}
              {entry.scope === "project" && plan.piContext?.cwd && (
                <p className="text-xs text-muted-foreground">
                  {t("project", { path: plan.piContext.cwd })}
                </p>
              )}
              {status === "install" ? (
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={selected.has(key)}
                    onCheckedChange={(checked) => onSelect(key, checked === true)}
                    disabled={!!plan.trust.refusedBy}
                  />
                  {t("install", { name: entry.name })}
                </label>
              ) : (
                <p className="text-xs" role={status === "failed" ? "alert" : undefined}>
                  {t(labels[status])}
                </p>
              )}
              {status === "install" && degraded && (
                <p className="text-xs text-muted-foreground">{tAgent("cli.missingBody")}</p>
              )}
              {(status === "manual" || status === "install") && command && (
                <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs">
                  <code>{command}</code>
                </pre>
              )}
              {outcome?.message && <p className="text-xs text-destructive">{outcome.message}</p>}
              {outcome?.output && (
                <details className="text-xs">
                  <summary>{tAgent("install.outputLabel")}</summary>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{outcome.output}</pre>
                </details>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/**
 * Import a `.cogpack` (ADR-0209): one review of everything that will change,
 * then the installs, then — for git WASM members, which cannot be previewed —
 * their capability review, and the offer to switch.
 */
export function CogpackImportDialog({
  file,
  onOpenChange,
  pluginName,
  onSwitch,
}: CogpackImportDialogProps) {
  const locale = useLocale()
  const t = useTranslations("plugins.cogpacks.import")
  const grant = useWasmCapabilityGrant()
  const workspaceRoot = useWorkspaceRoot()
  const [stage, setStage] = useState<Stage>({ kind: "planning" })
  // The install ticks set by hand; the others follow the review's defaults.
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [installAgentPackages, setInstallAgentPackages] = useState<Set<string>>(new Set())
  const [secrets, setSecrets] = useState<Record<string, Record<string, string>>>({})
  const [trustSigner, setTrustSigner] = useState(false)
  const installing = useRef<AbortController | null>(null)
  const [mode, setMode] = useState<"new" | "update">("new")
  const [useNext, setUseNext] = useState<Set<string>>(new Set())
  // A workspace switch changes the installation target. Discard stale consent
  // before a review can paint, but keep an in-flight import tied to its plan.
  const [plannedFile, setPlannedFile] = useState(file)
  const [plannedRoot, setPlannedRoot] = useState(workspaceRoot)
  if (
    plannedFile !== file ||
    (plannedRoot !== workspaceRoot && stage.kind !== "installing" && stage.kind !== "result")
  ) {
    setPlannedFile(file)
    setPlannedRoot(workspaceRoot)
    setStage({ kind: "planning" })
  }

  useEffect(() => {
    if (!file) return
    let cancelled = false
    void planCogpackImport(file.inspected ?? file.bytes, undefined, { workspaceRoot: plannedRoot })
      .then((plan) => {
        if (cancelled) return
        setPicked(new Map())
        setInstallAgentPackages(new Set())
        setSecrets({})
        setTrustSigner(false)
        setMode(plan.update ? "update" : "new")
        setUseNext(new Set())
        setStage({ kind: "review", plan })
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStage({
            kind: "error",
            fileName: file.name,
            code: packageFormatErrorCode(error) ?? "unknown",
            message: error instanceof Error ? error.message : String(error),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [file, plannedRoot])

  const plan =
    stage.kind === "review" || stage.kind === "installing" || stage.kind === "result"
      ? stage.plan
      : null
  const manifest = plan?.inspected.manifest
  // What the choices made now add up to, the same way the import works it out.
  const effective = useMemo(() => {
    if (!plan) return null
    const leftOut = leftOutCogpackMembers(plan, { mode, useNext })
    const install = selectedCogpackInstalls(plan, { mode, useNext }, picked)
    return {
      leftOut,
      install,
      missingDependencies: unmetCogpackDependencies(
        plan.members.filter((item) => !leftOut.has(item.member.id)),
        plan.installedPlugins,
        install
      ),
      ...previewImportedCogset(plan, { mode, useNext, install }),
    }
  }, [plan, mode, useNext, picked])
  // A plugin the cogpack brings has no installed name yet.
  const memberName = (id: string) => {
    const installedName = pluginName(id)
    if (installedName !== id) return installedName
    return plan?.members.find(({ member }) => member.id === id)?.member.name ?? id
  }
  const importedCogsetId = stage.kind === "result" ? stage.result.cogsetId : null
  const names = useMemo(
    () => (ids: readonly string[]) => ids.map(pluginName).join(", "),
    [pluginName]
  )

  /**
   * Plan again from what is on this host now, after an import that stopped.
   * The user's choices stay, except for the plugins that changed since, and
   * those it installed are not picked again.
   */
  const reviewAgain = async (stopped: CogpackImportPlan, error: unknown) => {
    const incomplete = error instanceof CogpackImportIncompleteError ? error : null
    const cause = incomplete ? incomplete.cause : error
    const conflict = cause instanceof CogpackImportConflictError ? cause : undefined
    const installed = incomplete?.installed ?? []
    const memberNames = new Map(stopped.members.map(({ member }) => [member.id, member.name]))
    const packageNames = new Map(stopped.agentPackages.map(({ key, entry }) => [key, entry.name]))
    const notice: ReviewNotice = {
      ...(conflict ? { conflict } : {}),
      installed: [
        ...installed.map((id) => memberNames.get(id) ?? id),
        ...(incomplete?.agentPackages ?? []).map((key) => packageNames.get(key) ?? key),
      ],
    }
    if (!conflict && notice.installed.length === 0) {
      setStage({ kind: "review", plan: stopped })
      return
    }
    try {
      const plan = await planCogpackImport(stopped.inspected, undefined, {
        workspaceRoot: plannedRoot,
      })
      setPicked(
        (now) =>
          new Map([
            ...[...now].filter(([id]) => !conflict?.pluginIds.includes(id)),
            // Installed once already: only the user's own tick installs it again.
            ...installed.map((id): [string, boolean] => [id, false]),
          ])
      )
      setUseNext((now) => new Set([...now].filter((id) => !conflict?.pluginIds.includes(id))))
      if (!plan.update) setMode("new")
      setStage({ kind: "review", plan, notice })
    } catch (failure) {
      setStage({
        kind: "error",
        fileName: file?.name ?? "",
        code: packageFormatErrorCode(failure) ?? "unknown",
        message: failure instanceof Error ? failure.message : String(failure),
      })
    }
  }

  const submit = async () => {
    if (stage.kind !== "review" || !effective) return
    const current = stage.plan
    const { install, leftOut } = effective
    // A plugin the cogset leaves out has no fields on screen any more.
    const entered = Object.fromEntries(Object.entries(secrets).filter(([id]) => !leftOut.has(id)))
    setStage({
      kind: "installing",
      plan: current,
      progress: { done: 0, total: install.size + installAgentPackages.size },
      cancelling: false,
    })
    const controller = new AbortController()
    installing.current = controller
    try {
      const result = await applyCogpackImport(
        current,
        { install, installAgentPackages, secrets: entered, trustSigner, mode, useNext },
        {
          signal: controller.signal,
          onProgress: (progress) =>
            setStage({
              kind: "installing",
              plan: current,
              progress,
              cancelling: controller.signal.aborted,
            }),
          // Git WASM members cannot be previewed: review each one once it is
          // fetched, before it replaces anything. The manager persists the grant.
          reviewStagedWasm: async (staged) =>
            (
              await grant.requestGrant({
                manifest: staged.manifest,
                authorFingerprint: staged.authorFingerprint
                  ? shortFingerprint(staged.authorFingerprint)
                  : undefined,
                persist: false,
              })
            )?.decision ?? null,
        }
      )
      // ENV01: offer to prepare each installed Python member's dependencies
      // (asked only when the Host says there is something to prepare).
      result.installed.forEach(requestPythonPreparePrompt)
      const name = current.inspected.manifest.name
      if (result.cancelled) toast.warning(t("cancelledPartly", { name }))
      else if (result.missing.length > 0)
        toast.warning(t("doneWithMissing", { name, count: result.missing.length }))
      else if (result.unappliedSecrets.length > 0)
        toast.warning(t("doneWithUnappliedSecrets", { name }))
      else if (
        result.agentPackages.some(
          ({ outcome }) =>
            outcome === "failed" || outcome === "needs-workspace" || outcome === "manual"
        )
      )
        toast.warning(t("agentPackages.warning", { name }))
      else toast.success(t("done", { name }))
      setStage({ kind: "result", plan: current, result })
    } catch (error) {
      const cause = error instanceof CogpackImportIncompleteError ? error.cause : error
      if (error instanceof PluginInstallCancelledError) toast.info(t("cancelled"))
      else if (cause instanceof CogpackImportConflictError)
        toast.warning(t(`conflict.${cause.reason}`))
      else
        toast.error(t("failed"), {
          description: error instanceof Error ? error.message : String(error),
        })
      await reviewAgain(current, error)
    }
  }

  const cancelInstall = () => {
    installing.current?.abort()
    setStage((now) => (now.kind === "installing" ? { ...now, cancelling: true } : now))
  }

  const toggle = (setter: typeof setUseNext, id: string, on: boolean) =>
    setter((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const pickInstall = (id: string, on: boolean) => setPicked((now) => new Map(now).set(id, on))
  // Asking for the new version, or for one's own back, decides the install
  // as well; an earlier tick no longer speaks for it.
  const pickNext = (id: string, on: boolean) => {
    toggle(setUseNext, id, on)
    setPicked((now) => new Map([...now].filter(([picked]) => picked !== id)))
  }

  return (
    <>
      <Dialog
        open={file !== null}
        onOpenChange={(open) => stage.kind !== "installing" && onOpenChange(open)}
      >
        <DialogContent
          className="flex max-h-[85dvh] w-[95vw] max-w-2xl flex-col"
          data-testid="cogpack-import"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>
              {stage.kind === "result" && manifest
                ? t(stage.result.cancelled ? "cancelledTitle" : "resultTitle", {
                    name: manifest.name,
                  })
                : t("title")}
            </DialogTitle>
            {manifest && (
              <DialogDescription className="break-words">
                {manifest.name} {manifest.version}
                {manifest.description ? ` — ${manifest.description}` : ""}
              </DialogDescription>
            )}
          </DialogHeader>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-1">
            {stage.kind === "planning" && (
              <p className="text-sm text-muted-foreground">{t("reading")}</p>
            )}
            {stage.kind === "error" && (
              <div className="space-y-1 text-sm" role="alert">
                <p className="font-medium break-words text-destructive">
                  {t("openFailed", { file: stage.fileName })}
                </p>
                <p className="break-words">{t(`invalid.${stage.code}`)}</p>
                <p className="text-xs break-words text-muted-foreground">{stage.message}</p>
              </div>
            )}

            {stage.kind === "installing" && (
              <div className="space-y-2">
                <p className="text-sm">
                  {t("installing", { done: stage.progress.done, total: stage.progress.total })}
                </p>
                <Progress
                  value={
                    stage.progress.total > 0
                      ? (stage.progress.done / stage.progress.total) * 100
                      : 0
                  }
                  aria-label={t("installing", {
                    done: stage.progress.done,
                    total: stage.progress.total,
                  })}
                />
              </div>
            )}

            {stage.kind === "result" && stage.result.missing.length > 0 && (
              <div className="space-y-1.5" data-testid="cogpack-import-missing">
                <h3 className="text-sm font-medium">{t("resultMissing")}</h3>
                <ul className="divide-y rounded-md border text-sm">
                  {stage.result.missing.map((entry) => (
                    <li
                      key={entry.pluginId}
                      className="flex flex-wrap justify-between gap-2 px-3 py-1.5"
                    >
                      <span className="break-words">{pluginName(entry.pluginId)}</span>
                      <span className="text-xs text-muted-foreground">
                        {t(`reason.${entry.reason}`)}
                      </span>
                    </li>
                  ))}
                </ul>
                {stage.result.failed.map((entry) => (
                  <p key={entry.pluginId} className="text-xs break-words text-muted-foreground">
                    {pluginName(entry.pluginId)}: {entry.message}
                  </p>
                ))}
              </div>
            )}

            {stage.kind === "result" && stage.result.unappliedSecrets.length > 0 && (
              <div className="space-y-1.5" data-testid="cogpack-import-unapplied-secrets">
                <h3 className="text-sm font-medium">{t("resultUnappliedSecrets")}</h3>
                <ul className="divide-y rounded-md border text-sm">
                  {stage.result.unappliedSecrets.map((entry) => (
                    <li
                      key={`${entry.pluginId}:${entry.reason}`}
                      className="flex flex-wrap justify-between gap-2 px-3 py-1.5"
                    >
                      <span className="break-words">
                        {pluginName(entry.pluginId)}: {entry.fields.join(", ")}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {t(`unappliedSecretReason.${entry.reason}`)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {stage.kind === "review" && plan && manifest && effective && (
              <>
                {stage.notice && (
                  <Alert data-testid="cogpack-import-notice">
                    <ShieldAlertIcon className="size-4" />
                    <AlertTitle>
                      {stage.notice.conflict
                        ? t(`conflict.${stage.notice.conflict.reason}`)
                        : t("stoppedTitle")}
                    </AlertTitle>
                    <AlertDescription>
                      {stage.notice.conflict && stage.notice.conflict.pluginIds.length > 0 && (
                        <span className="block break-words">
                          {t("conflict.plugins", { names: names(stage.notice.conflict.pluginIds) })}
                        </span>
                      )}
                      {stage.notice.installed.length > 0 && (
                        <span className="block break-words">
                          {t("stoppedInstalled", { names: stage.notice.installed.join(", ") })}
                        </span>
                      )}
                    </AlertDescription>
                  </Alert>
                )}
                <TrustBanner plan={plan} />
                {plan.trust.trust === "signed-unknown" && !plan.trust.refusedBy && (
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={trustSigner}
                      onCheckedChange={(checked) => setTrustSigner(checked === true)}
                    />
                    {t("trustSigner")}
                  </label>
                )}
                {!plan.compatibility.satisfied && (
                  <p className="text-sm text-destructive" role="alert">
                    {t("compatibility", {
                      required: plan.compatibility.minHostVersion,
                      current: plan.compatibility.hostVersion,
                    })}
                  </p>
                )}

                {plan.update && (
                  <div
                    className="space-y-2 rounded-md border p-3"
                    data-testid="cogpack-import-update"
                  >
                    <h3 className="text-sm font-medium">
                      {t("updateTitle", { name: manifest.name })}
                    </h3>
                    <RadioGroup
                      value={mode}
                      onValueChange={(value) => setMode(value as "new" | "update")}
                    >
                      <label className="flex items-center gap-2 text-sm">
                        <RadioGroupItem value="update" />
                        {t("updateExisting", { cogset: plan.update.cogset.name })}
                      </label>
                      <label className="flex items-center gap-2 text-sm">
                        <RadioGroupItem value="new" />
                        {t("importNew")}
                      </label>
                    </RadioGroup>
                    {mode === "update" && (
                      <ul className="divide-y rounded-md border text-sm">
                        {plan.update.entries
                          .filter(
                            (entry) =>
                              entry.change !== "unchanged" ||
                              // Taken out by the user: only here can it come back.
                              (entry.localEdited && !entry.current)
                          )
                          .map((entry) => (
                            <li
                              key={entry.pluginId}
                              className="flex flex-wrap items-center gap-2 px-3 py-1.5"
                            >
                              <span className="min-w-0 flex-1 break-words">
                                {pluginName(entry.pluginId)}
                              </span>
                              <Badge variant="outline">
                                {t(`change.${entry.change}`, {
                                  from: entry.previous?.version ?? "",
                                  to: entry.next?.version ?? "",
                                })}
                              </Badge>
                              {entry.localEdited && entry.change !== "local-only" && (
                                <label className="flex items-center gap-1.5 text-xs">
                                  <Checkbox
                                    checked={useNext.has(entry.pluginId)}
                                    onCheckedChange={(checked) =>
                                      pickNext(entry.pluginId, checked === true)
                                    }
                                  />
                                  {t("useNext")}
                                  <span className="text-muted-foreground">
                                    ({t("localEdited")})
                                  </span>
                                </label>
                              )}
                            </li>
                          ))}
                      </ul>
                    )}
                  </div>
                )}

                {plan.members.some((item) => !effective.leftOut.has(item.member.id)) && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-medium">{t("members")}</h3>
                    <ul className="space-y-2">
                      {plan.members.map((item) => {
                        const id = item.member.id
                        if (effective.leftOut.has(id)) return null
                        const installId = `cogpack-install-${id}`
                        const installs = effective.install.has(id)
                        const needed = item.missingBinaries.filter((b) => !b.features?.length)
                        const neededBySome = item.missingBinaries.filter((b) => b.features?.length)
                        return (
                          <li
                            key={id}
                            className="space-y-2 rounded-md border p-3 text-sm"
                            data-testid={`cogpack-import-member-${id}`}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium break-words">{item.member.name}</span>
                              <span className="text-xs text-muted-foreground">
                                {item.member.version}
                              </span>
                              {item.member.optional && (
                                <Badge variant="outline">{t("optional")}</Badge>
                              )}
                              <Badge
                                variant={
                                  item.status === "unavailable" ? "destructive" : "secondary"
                                }
                              >
                                {t(`status.${item.status}`, {
                                  installed: item.installedVersion ?? "",
                                  version: item.member.version,
                                })}
                              </Badge>
                            </div>
                            {item.unavailable && (
                              <p className="text-xs text-muted-foreground">
                                {t(`unavailable.${item.unavailable.reason}`)}
                                {item.unavailable.detail ? ` (${item.unavailable.detail})` : ""}
                              </p>
                            )}
                            {item.status === "different-source" && item.revisionDifference && (
                              <div
                                className="space-y-1 text-xs text-muted-foreground"
                                data-testid={`cogpack-import-difference-${id}`}
                              >
                                <p>{t(`revisionDifference.${item.revisionDifference}`)}</p>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span>{t("yourCopy")}</span>
                                  {item.installedOrigin ? (
                                    <CogpackSourceLabel source={item.installedOrigin} />
                                  ) : (
                                    <Badge variant="secondary">{t("unrecordedSource")}</Badge>
                                  )}
                                  <span>{t("cogpackCopy")}</span>
                                  <CogpackSourceLabel source={item.member.source} />
                                </div>
                              </div>
                            )}
                            {canInstallCogpackMember(item) && (
                              <label
                                htmlFor={installId}
                                className="flex items-center gap-1.5 text-xs"
                              >
                                <Checkbox
                                  id={installId}
                                  checked={installs}
                                  onCheckedChange={(checked) => pickInstall(id, checked === true)}
                                />
                                {item.status === "different-source"
                                  ? t("installPinnedRevision")
                                  : t("installPinned", { version: item.member.version })}
                              </label>
                            )}
                            {installs &&
                              (item.permissions.length > 0 ||
                                item.optionalPermissions.length > 0) && (
                                <PermissionListCard
                                  title={t("permissions", { name: item.member.name })}
                                  perms={[...item.permissions, ...item.optionalPermissions]}
                                />
                              )}
                            {installs && item.reviewAfterInstall && (
                              <p className="text-xs text-muted-foreground">
                                {t("reviewAfterInstall")}
                              </p>
                            )}
                            {installs && needed.length > 0 && (
                              <p className="text-xs text-destructive">
                                {t("missingBinaries", {
                                  names: describePrograms(needed, locale),
                                })}
                              </p>
                            )}
                            {installs && neededBySome.length > 0 && (
                              <p className="text-xs text-muted-foreground">
                                {t("missingFeatureBinaries", {
                                  names: describePrograms(neededBySome, locale),
                                })}
                              </p>
                            )}
                            {installs && item.conflicts.length > 0 && (
                              <div className="text-xs">
                                <p className="font-medium">{t("conflicts")}</p>
                                <ul className="list-disc pl-4 text-muted-foreground">
                                  {item.conflicts.map((conflict) => (
                                    <li key={conflict.message} className="break-words">
                                      {conflict.message}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {item.secretFields.length > 0 && item.status !== "unavailable" && (
                              <fieldset className="space-y-1.5">
                                <legend className="text-xs font-medium">
                                  {t("secrets", { name: item.member.name })}
                                </legend>
                                {item.secretFields.map((field) => {
                                  const inputId = `cogpack-secret-${id}-${field}`
                                  return (
                                    <div key={field} className="space-y-1">
                                      <Label htmlFor={inputId} className="text-xs">
                                        {field}
                                      </Label>
                                      <Input
                                        id={inputId}
                                        type="password"
                                        autoComplete="off"
                                        placeholder={t("secretPlaceholder")}
                                        value={secrets[id]?.[field] ?? ""}
                                        onChange={(event) =>
                                          setSecrets((current) => ({
                                            ...current,
                                            [id]: { ...current[id], [field]: event.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                  )
                                })}
                              </fieldset>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {effective.missingDependencies.length > 0 && (
                  <div className="space-y-1 text-sm" data-testid="cogpack-import-dependencies">
                    <h3 className="font-medium">{t("missingDependencies")}</h3>
                    <ul className="list-disc pl-5 text-xs text-muted-foreground">
                      {effective.missingDependencies.map((dependency) => (
                        <li key={`${dependency.pluginId}:${dependency.dependencyId}`}>
                          {dependency.pinnedVersion
                            ? t("dependencyPinned", {
                                plugin: pluginName(dependency.pluginId),
                                dependency: dependency.dependencyId,
                                constraint: dependency.constraint,
                                version: dependency.pinnedVersion,
                              })
                            : dependency.installedVersion
                            ? t("dependencyVersion", {
                                plugin: pluginName(dependency.pluginId),
                                dependency: dependency.dependencyId,
                                constraint: dependency.constraint,
                                installed: dependency.installedVersion,
                              })
                            : t("dependency", {
                                plugin: pluginName(dependency.pluginId),
                                dependency: dependency.dependencyId,
                                constraint: dependency.constraint,
                              })}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {effective.waiting.length > 0 && (
                  <div className="space-y-1 text-sm" data-testid="cogpack-import-services">
                    <h3 className="font-medium">{t("missingServices")}</h3>
                    <CogsetOutcomeList outcomes={effective.waiting} pluginName={memberName} />
                  </div>
                )}
                {effective.turnsOff.length > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t("disabledOnActivation", { names: names(effective.turnsOff) })}
                  </p>
                )}
              </>
            )}
            {(stage.kind === "review" || stage.kind === "result") && (
              <AgentPackages
                plan={stage.plan}
                result={stage.kind === "result" ? stage.result : undefined}
                selected={installAgentPackages}
                onSelect={(key, checked) => toggle(setInstallAgentPackages, key, checked)}
              />
            )}
          </div>

          <DialogFooter className="shrink-0">
            {stage.kind === "result" ? (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  {t("close")}
                </Button>
                {importedCogsetId !== null && (
                  <Button
                    data-testid="cogpack-import-switch"
                    onClick={() => {
                      onSwitch(importedCogsetId)
                      onOpenChange(false)
                    }}
                  >
                    {t("switchNow")}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  onClick={() =>
                    stage.kind === "installing" ? cancelInstall() : onOpenChange(false)
                  }
                  disabled={stage.kind === "installing" && stage.cancelling}
                >
                  {stage.kind === "installing" && stage.cancelling ? t("cancelling") : t("cancel")}
                </Button>
                <Button
                  onClick={() => void submit()}
                  disabled={stage.kind !== "review" || !!stage.plan.trust.refusedBy}
                  data-testid="cogpack-import-submit"
                >
                  {t("submit")}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {grant.sheet}
    </>
  )
}
