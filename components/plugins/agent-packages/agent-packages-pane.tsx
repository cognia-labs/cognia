"use client"

// The Agent Packages section of /plugins (ADR-0119 and ADR-0271 §8).
// Pi is managed here. Other hosts report their inventories and own all writes.
//
// Two structural decisions worth keeping:
//
//   - **Scopes never merge in the data layer.** The user and project lists are
//     read separately and combined by Pi's own rule (`resolvePiPackages`), so a
//     repo declaring one package cannot make the user's other 17 look gone.
//   - **The CLI is preferred, the fallback is labelled.** `pi install` also
//     downloads; editing `settings.json` only records intent. The dialog says so
//     rather than presenting the two as equivalent.

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon, PackageIcon, RefreshCwIcon, TerminalIcon } from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { usePiPackages } from "@/hooks/plugins"
import { useWorkspaceRoot } from "@/hooks/plugins/use-workspace-root"
import { hostNativeCommand } from "@/lib/pi-packages/hosts/commands"
import { hostConversionSource, type HostConversionSource } from "@/lib/pi-packages/hosts/convert"
import type { AgentHostCenter } from "@/lib/pi-packages/hosts/summary"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { AgentHostGrid, type AgentHostFilter } from "./agent-host-grid"
import { useAgentHostCenter } from "./use-agent-host-center"
import type { PiCatalogEntry, PiStackPresetId } from "@/lib/pi-packages/catalog"
import { piConfigPath } from "@/lib/pi-packages/config-templates"
import { PI_INSTALL_PARAM, readPiInstallParam } from "@/lib/pi-packages/deep-link"
import { detectOsFamily } from "@/lib/platform/os"
import { planPiMutation } from "@/lib/pi-packages/mutate"
import {
  isPiPackageAutoloaded,
  piPackageShortName,
  type PiPackageScope,
} from "@/lib/pi-packages/types"
import { useContributedPiPackageEntries } from "@/hooks/plugins/use-contributed-pi-packages"
import { ContributedPiPackageList } from "./contributed-pi-package-list"
import { PiCatalogList } from "./pi-catalog-list"
import { PiInstallDialog, type PiInstallRequest, type PiInstallItem } from "./pi-install-dialog"
import { PiInstalledList } from "./pi-installed-list"
import { PiPackageConfigEditor } from "./pi-package-config-editor"

// Lazy-load recharts (`PiContextBudget`) and @xyflow/react (`PiOverlapGraph`)
// so opening the Agent Packages pane does not pull heavy visualization bundles
// into the initial plugins chunk.
const PiContextBudget = dynamic(
  () => import("./pi-context-budget").then((mod) => mod.PiContextBudget),
  { ssr: false }
)
const PiOverlapGraph = dynamic(
  () => import("./pi-overlap-graph").then((mod) => mod.PiOverlapGraph),
  { ssr: false }
)

const PluginConversionDialog = dynamic(
  () => import("../dialogs/plugin-conversion-dialog").then((mod) => mod.PluginConversionDialog),
  { ssr: false }
)

type InstallGate = {
  workspaceRoot: string | null
  link: string | null
  pending: PiInstallRequest | { preset: PiStackPresetId; missing: PiCatalogEntry[] } | null
}

function installGate(link: string | null, workspaceRoot: string | null): InstallGate {
  return { workspaceRoot, link, pending: link ? { spec: link, scope: "user" } : null }
}

export function AgentPackagesPane() {
  const t = useTranslations("plugins.agentPackages")
  const tPlugin = useTranslations("plugins.piPackages")
  const pi = usePiPackages()
  const workspaceRoot = useWorkspaceRoot()
  const hosts = useAgentHostCenter({
    workspaceRoot,
    piLoading: pi.loading,
    piSnapshot: pi.snapshot,
  })
  const [host, setHost] = useState<AgentHostFilter>("all")
  const showPi = host === "all" || host === "pi"
  const contributedPackages = useContributedPiPackageEntries()

  const [operation, setOperation] = useState<{ key: string; review?: InstallGate } | null>(null)
  const running = useRef(false)
  const runExclusive = useCallback(
    async (key: string, execute: () => Promise<void>, review?: InstallGate) => {
      if (running.current) return
      running.current = true
      setOperation({ key, review })
      try {
        await execute()
      } finally {
        running.current = false
        setOperation(null)
      }
    },
    []
  )
  const busySpec = operation?.key ?? null
  const applying = operation?.review?.pending
  const [configSpec, setConfigSpec] = useState<string | null>(null)

  // A link stages a package for consent. Only the current request can close
  // its dialog, even when a later navigation chooses the same package.
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const requestedInstall = readPiInstallParam(searchParams)
  const [gate, setGate] = useState(() => installGate(requestedInstall, workspaceRoot))
  if (gate.link !== requestedInstall || gate.workspaceRoot !== workspaceRoot)
    setGate(installGate(requestedInstall, workspaceRoot))
  const closePending = useCallback(() => {
    setGate((current) => (current === gate ? { ...gate, pending: null } : current))
  }, [gate])

  const clearInstallParam = useEffectEvent(() => {
    const next = new URLSearchParams(searchParams?.toString() ?? "")
    next.delete(PI_INSTALL_PARAM)
    const query = next.toString()
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
  })
  useEffect(() => {
    if (gate.link && !gate.pending) clearInstallParam()
  }, [gate])

  const installedSpecs = useMemo(
    () => pi.resolved.filter((entry) => isPiPackageAutoloaded(entry.pkg)).map((entry) => entry.pkg),
    [pi.resolved]
  )

  const pending = gate.pending
  const items = useMemo<PiInstallItem[]>(() => {
    const snapshot = pi.snapshot
    if (!pending || pi.loading || !snapshot) return []
    const requests =
      "preset" in pending
        ? pending.missing.map(({ spec }) => ({ spec, scope: "user" as const }))
        : [pending]
    const os = detectOsFamily()
    return requests.map((request) => ({
      ...request,
      plan: planPiMutation(
        { kind: "install", ...request },
        snapshot.cli,
        os,
        pi.relocatedAgentDir ? { agentDir: pi.relocatedAgentDir } : undefined
      ),
    }))
  }, [pending, pi.loading, pi.snapshot, pi.relocatedAgentDir])

  // Each Pi mutation rewrites the same settings file. Finish the selected
  // operations in order, then refresh the package view once.
  const applyPreset = useCallback(async () => {
    let ok = 0
    const settingsOnly = items[0].plan.strategy === "settings-edit"
    try {
      for (const { spec, scope } of items) {
        const outcome = await pi.mutate({ kind: "install", spec, scope }, { reload: false })
        if (outcome.ok) ok += 1
      }
      if (ok === items.length) {
        toast.success(
          settingsOnly
            ? t("presets.recordedToast", { count: ok })
            : t("presets.appliedToast", { count: ok })
        )
      } else {
        const counts = { ok, total: items.length, failed: items.length - ok }
        toast.error(
          settingsOnly
            ? t("presets.recordedPartialToast", counts)
            : t("presets.partialToast", counts)
        )
      }
    } finally {
      closePending()
      if (ok > 0) await pi.reload()
    }
  }, [items, pi, t, closePending])

  const confirmInstall = useCallback(async () => {
    if (!pending) return
    if ("preset" in pending) return applyPreset()
    const name = piPackageShortName(pending.spec)
    try {
      const outcome = await pi.mutate({ kind: "install", ...pending })
      if (outcome.ok) {
        toast.success(
          outcome.plan.strategy === "settings-edit"
            ? tPlugin("install.successDegradedToast", {
                name,
                scope:
                  pending.scope === "user"
                    ? tPlugin("install.scopeUser")
                    : tPlugin("install.scopeProject"),
              })
            : t("install.successToast", { name })
        )
      } else if (outcome.plan.strategy === "settings-edit") {
        toast.error(t("install.recordFailureToast", { name }), {
          description: outcome.error?.trim() || undefined,
        })
      } else if (outcome.error?.trim()) {
        toast.error(t("install.failureToast", { name, message: outcome.error }))
      } else toast.error(t("install.failureToastNoReason", { name }))
    } finally {
      closePending()
    }
  }, [pending, pi, t, tPlugin, applyPreset, closePending])

  const remove = useCallback(
    async (spec: string, scope: PiPackageScope) => {
      const name = piPackageShortName(spec)
      const outcome = await pi.mutate({ kind: "remove", spec, scope })
      if (outcome.ok) toast.success(t("install.removeSuccessToast", { name }))
      else if (outcome.error?.trim())
        toast.error(t("install.removeFailureToast", { name, message: outcome.error }))
      else toast.error(t("install.removeFailureToastNoReason", { name }))
    },
    [pi, t]
  )

  const toggle = useCallback(
    async (spec: string, scope: PiPackageScope, enabled: boolean) => {
      const result = await pi.setEnabled(spec, scope, enabled)
      if (!result.ok) toast.error(result.error ?? "")
    },
    [pi]
  )

  // Read through a local first: an optional-chained expression inside the memo
  // body makes the React Compiler infer `pi.snapshot.userBaseDir` while the
  // declared dep is `pi.snapshot?.userBaseDir`, and it then refuses to preserve
  // the memo at all (react-hooks/preserve-manual-memoization).
  const userBaseDir = pi.snapshot?.userBaseDir ?? null
  const configPath = useMemo(
    () => (configSpec && userBaseDir ? piConfigPath(userBaseDir, configSpec) : null),
    [configSpec, userBaseDir]
  )

  return (
    <ScrollArea className="h-full">
      <div className="@container space-y-4 p-4" data-testid="agent-packages-pane">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2">
            <PackageIcon className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold">{t("title")}</h2>
              <p className="text-muted-foreground text-xs">{t("description")}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() =>
              void runExclusive("reload", async () => {
                hosts.reload()
                await pi.reload()
              })
            }
            disabled={pi.loading || operation !== null}
          >
            <RefreshCwIcon className="size-3.5" />
            {t("actions.reload")}
          </Button>
        </div>

        {hosts.center ? (
          <>
            <AgentHostGrid summaries={hosts.center.summaries} value={host} onChange={setHost} />
            {host !== "pi" && <ReadOnlyPackages center={hosts.center} host={host} />}
          </>
        ) : (
          <p className="text-muted-foreground text-xs">{t("loading")}</p>
        )}

        {showPi && !pi.loading && !pi.snapshot && (
          <Alert variant="destructive">
            <AlertTriangleIcon className="size-4" />
            <AlertDescription>{t("center.status.failed")}</AlertDescription>
          </Alert>
        )}
        {showPi && pi.snapshot && !pi.loading && (
          <>
            {pi.snapshot.cli.available ? (
              <Badge variant="outline" className="gap-1 font-mono text-[11px]">
                <TerminalIcon className="size-3" />
                {t("cli.detected", { version: pi.snapshot.cli.version ?? "" })}
              </Badge>
            ) : (
              <Alert data-testid="pi-cli-missing">
                <TerminalIcon className="size-4" />
                <AlertDescription>
                  <span className="font-medium">{t("cli.missingTitle")}</span>{" "}
                  {t("cli.missingBody")}
                </AlertDescription>
              </Alert>
            )}

            {pi.piMissing && (
              <Alert data-testid="pi-missing">
                <AlertTriangleIcon className="size-4" />
                <AlertDescription>
                  <span className="font-medium">{t("piMissing.title")}</span> {t("piMissing.body")}{" "}
                  <span className="text-muted-foreground">{t("piMissing.hint")}</span>
                </AlertDescription>
              </Alert>
            )}

            {pi.warnings.length > 0 && (
              <Alert data-testid="pi-warnings">
                <AlertTriangleIcon className="size-4" />
                <AlertDescription>
                  <span className="font-medium">{t("warnings.title")}</span>
                  <ul className="mt-1 space-y-0.5 text-xs">
                    {pi.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {pi.discouraged.length > 0 && (
              <Alert variant="destructive" data-testid="pi-discouraged">
                <AlertTriangleIcon className="size-4" />
                <AlertDescription>
                  <span className="font-medium">
                    {t("discouraged.title", { count: pi.discouraged.length })}
                  </span>
                  <ul className="mt-1 space-y-0.5 text-xs">
                    {pi.discouraged.map((entry) => (
                      <li key={entry.id} className="font-mono">
                        {piPackageShortName(entry.spec)}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {!pi.snapshot.projectCwd && (
              <p className="text-muted-foreground text-xs">{t("scope.noWorkspace")}</p>
            )}

            <PiContextBudget budget={pi.budget} />
            <PiOverlapGraph conflicts={pi.overlaps} />
            <PiInstalledList
              resolved={pi.resolved}
              snapshot={pi.snapshot}
              busySpec={busySpec}
              onToggle={(spec, scope, enabled) =>
                void runExclusive(spec, () => toggle(spec, scope, enabled))
              }
              onRemove={(spec, scope) => void runExclusive(spec, () => remove(spec, scope))}
              onConfigure={setConfigSpec}
            />
            {contributedPackages.length > 0 && (
              <section className="space-y-2" data-testid="pi-contributed-group">
                <div>
                  <h3 className="text-xs font-semibold">{tPlugin("paneGroupTitle")}</h3>
                  <p className="text-muted-foreground text-xs">{tPlugin("paneGroupDescription")}</p>
                </div>
                <ContributedPiPackageList pi={pi} busySpec={busySpec} runExclusive={runExclusive} />
              </section>
            )}
            <PiCatalogList
              resolved={pi.resolved}
              busySpec={busySpec}
              applyingPreset={applying && "preset" in applying ? applying.preset : null}
              onInstall={(spec) => setGate({ ...gate, pending: { spec, scope: "user" } })}
              onApplyPreset={(preset, missing) =>
                setGate({ ...gate, pending: { preset, missing } })
              }
            />
          </>
        )}

        <PiInstallDialog
          items={operation && operation.review !== gate ? [] : items}
          preset={pending && "preset" in pending ? pending.preset : undefined}
          installed={installedSpecs}
          projectPath={pi.projectPath}
          userPath={userBaseDir ? `${userBaseDir}/settings.json` : null}
          busy={operation !== null}
          onConfirm={() => void runExclusive(items[0].spec, confirmInstall, gate)}
          onCancel={closePending}
        />

        <PiPackageConfigEditor
          spec={configSpec}
          path={configPath}
          onClose={() => setConfigSpec(null)}
        />
      </div>
    </ScrollArea>
  )
}

function ReadOnlyPackages({ center, host }: { center: AgentHostCenter; host: AgentHostFilter }) {
  const t = useTranslations("plugins.agentPackages")
  const cli = useTranslations("plugins.cliInstall")
  const convert = useTranslations("plugins.conversionDialog")
  const [source, setSource] = useState<HostConversionSource | null>(null)
  const summary = center.summaries.find((item) => item.host === host)
  const budget =
    host === "all" ? center.budget.total : center.budget.hosts.find((item) => item.host === host)
  const packages = center.packages.filter(
    (item) => item.host !== "pi" && (host === "all" || item.host === host)
  )
  const members = new Map(center.conflicts.nodes.map((item) => [item.key, item]))
  const conflicts = center.conflicts.groups.filter((group) =>
    group.members.some((key) => {
      const member = members.get(key)
      return member && member.host !== "pi" && (host === "all" || member.host === host)
    })
  )
  const unmeasured = center.budget.hosts
    .filter((item) => host === "all" || item.host === host)
    .flatMap((item) => item.unmeasured)
  if (summary && summary.status !== "ok") {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t(`center.status.${summary.status}`)} {summary.error}
      </p>
    )
  }
  if (!packages.length && host === "all") return null
  return (
    <section className="space-y-2 text-xs">
      {budget && (
        <p className="font-medium">
          {t("center.budget", {
            tokens: budget.estimatedTokens,
            tools: budget.toolCount,
            commands: budget.commandCount,
            servers: budget.mcpServerCount,
          })}
        </p>
      )}
      {unmeasured.length > 0 && (
        <p className="text-muted-foreground">{t("budget.unknown", { count: unmeasured.length })}</p>
      )}
      {conflicts.length > 0 && (
        <details>
          <summary className="cursor-pointer">
            {t("center.conflicts")} ({conflicts.length})
          </summary>
          <ul>
            {conflicts.map((group) => (
              <li key={JSON.stringify([group.kind, group.label, group.members])}>
                <strong>{group.label}</strong> ·{" "}
                {group.members
                  .map((key) => {
                    const member = members.get(key)!
                    return t(`center.hosts.${member.host}`) + " / " + member.name
                  })
                  .join(", ")}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-muted-foreground">{t("center.readOnly")}</p>
      {summary?.warnings.map((warning, index) => (
        <p key={index}>{warning}</p>
      ))}
      {!packages.length && <p>{t("center.noPackages")}</p>}
      <ul className="divide-y">
        {packages.map((pkg) => {
          const command = hostNativeCommand(pkg.host, pkg, "install", detectOsFamily())
          const conversion = hostConversionSource(pkg)
          return (
            <li key={pkg.key} className="flex flex-wrap items-center gap-2 py-2">
              <Badge variant="secondary">{t(`center.hosts.${pkg.host}`)}</Badge>
              <strong className="break-all">{pkg.name}</strong>
              <span className="text-muted-foreground">
                {pkg.version} {t(`scope.${pkg.scope}`)}
              </span>
              {pkg.enabled === false && <Badge variant="outline">{t("center.disabled")}</Badge>}
              {conversion && (
                <Button variant="outline" size="sm" onClick={() => setSource(conversion)}>
                  {convert("title")}
                </Button>
              )}
              {command && (
                <details className="basis-full">
                  <summary className="cursor-pointer">{t("center.installCommand")}</summary>
                  <code className="select-all break-all">{command}</code>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void writeClipboardText(command).then(
                        () => toast.success(cli("copied")),
                        () => toast.error(cli("copyFailed"))
                      )
                    }
                  >
                    {cli("copy")}
                  </Button>
                </details>
              )}
            </li>
          )
        })}
      </ul>
      {source && (
        <PluginConversionDialog
          open
          initialSource={source}
          onOpenChange={(open) => {
            if (!open) setSource(null)
          }}
        />
      )}
    </section>
  )
}
