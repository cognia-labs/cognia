"use client"

/**
 * A workspace's execution environments: what the repository ships, what a
 * worktree needs, and the environments this device defines on top.
 *
 * Mounted in two places with very different widths: the Environments tab of
 * `/workspace` (a full pane) and the session settings sheet (~448px). The
 * layout sizes off its own width (`@container/environment-pane`), never the
 * viewport, so the sheet and the page each get the arrangement that fits
 * them on the same monitor.
 *
 * # Layout
 *
 * The list of environments beside (wide pane) or above (narrow sheet) one
 * column of flat `ProjectEnvironmentSection` chapters: what it is, where it
 * runs, what is ready, setup, variables and secrets, actions. A `StatStrip`
 * leads with what the next run would find. What the repository ships and what a
 * worktree needs follow below, because every environment shares them.
 *
 * One bar at the bottom of the scroll container saves the whole environment
 * and names what changed.
 *
 * # Unsaved-edit protection
 *
 * The editor confirms before another environment replaces unsaved edits, and
 * keeps them through background reloads. While the Host cannot be reached the
 * page shows what was last known and changes nothing.
 *
 * # Repository precedence
 *
 * Once `.cognia/workspace.json` is approved, its setup script and actions
 * override local definitions (`mergeWorkspaceConfig`). Overridden sections
 * indicate that precedence explicitly, and the variables and keyring sections
 * mark local overrides and unbound required secrets.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useTranslations } from "next-intl"
import {
  ChevronRightIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react"

import { HostApprovalNotice } from "@/components/plugins/endpoints/host-approval-notice"
import { CapabilityGate } from "@/components/platform/capability-gate"
import { useEnvironmentFieldLabel } from "@/components/project-environment/environment-field-value"
import { useRunHostName, whereOf } from "@/components/project-environment/run-place-text"
import { StatStrip, type StatStripItem } from "@/components/surface/stat-strip"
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
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useMigrationLease } from "@/hooks/remote-host/use-migration-lease"
import { useEnvironmentForecast } from "@/hooks/sandbox/use-environment-forecast"
import { useWorkspaceRuntime } from "@/hooks/sandbox/use-project-runtime-environment"
import { useRunHostReach } from "@/hooks/sandbox/use-run-host-reach"
import { useCapability } from "@/hooks/use-host-profile"
import {
  defaultSecretRefForVariable,
  grantProjectSecret,
  deleteProjectSecret,
  listProjectSecrets,
  looksLikeSecretVariableName,
  parseDotEnv,
  preflightProjectSecrets,
  requestProjectSecretsLease,
  setProjectSecret,
  type ProjectSecretEntry,
  type ProjectSecretPreflightItem,
} from "@/lib/project-environment/project-secrets"
import { useRepoWorkspaceConfig } from "@/hooks/workspace/use-repo-workspace-config"
import {
  useLastEnvironmentRuns,
  useProjectEnvironments,
} from "@/hooks/workspace/use-project-environments"
import { useHostApproval } from "@/hooks/plugins/use-host-approval"
import {
  environmentDefinition,
  type EnvironmentWriteResult,
  type ProjectEnvironmentDefinition,
} from "@/lib/db/project-environments"
import {
  environmentDifferences,
  type EnvironmentField,
} from "@/lib/project-environment/environment-differences"
import { deleteEnvironment, saveEnvironment } from "@/lib/workspace/environment-writes"
import { executeProjectEnvironment } from "@/lib/project-environment/executor"
import { resolveEnvironmentForRun } from "@/lib/project-environment/resolve-environment"
import {
  captureEnvironmentHostRoute,
  currentEnvironmentHostKey,
  currentEnvironmentHostScopeKey,
  subscribeEnvironmentHostChange,
  type EnvironmentHostRoute,
} from "@/lib/project-environment/host-route"
import {
  assertBootstrapEnvironment,
  BootstrapAgentValidationError,
} from "@/lib/project-environment/bootstrap-agent"
import { isolationRequired } from "@/lib/project-environment/runtime-selection"
import { mergeWorkspaceConfig } from "@/lib/project-environment/workspace-config"
import { REFUSAL_KEYS } from "@/lib/sandbox/environment-outcome-message"
import type { EnvironmentForecast } from "@/lib/sandbox/run-forecast"
import { cn } from "@/lib/utils"
import {
  ProjectEnvironmentBootstrap,
  finalizeBootstrapAgent,
} from "./project-environment-bootstrap"
import { ProjectEnvironmentConflict } from "./project-environment-conflict"
import { ProjectEnvironmentList } from "./project-environment-list"
import { ProjectEnvironmentNextDefault } from "./project-environment-next-default"
import { ProjectEnvironmentPlace } from "./project-environment-place"
import { ProjectEnvironmentProvisioning } from "./project-environment-provisioning"
import {
  ProjectEnvironmentReadiness,
  useEnvironmentReadiness,
  type EnvironmentReadiness,
  type SetupNotice,
} from "./project-environment-readiness"
import {
  ProjectEnvironmentOtherRepositories,
  ProjectEnvironmentRepoConfigView,
} from "./project-environment-repo-config"
import {
  ProjectEnvironmentSection,
  projectEnvironmentSectionId,
} from "./project-environment-section"
import {
  ProjectEnvironmentSetupReuseFields,
  finalizeSetupReuse,
} from "./project-environment-setup-reuse"
import type {
  ProjectEnvironment,
  ProjectEnvironmentAction,
  ProjectEnvironmentScript,
} from "@cognia/plugin-contract/types/project-environment"

interface VariableRow {
  name: string
  value: string
}

interface SecretRow {
  variable: string
  keyringRef: string
}

const OSES = ["macos", "windows", "linux"] as const

const NO_NOTICES: readonly SetupNotice[] = []

/** The select value for a workspace without a default; environment ids are prefixed. */
const NO_DEFAULT = "none"

function emptyEnvironment(projectId: string): ProjectEnvironment {
  const now = Date.now()
  return {
    id: `project-environment:${crypto.randomUUID()}`,
    projectId,
    name: "",
    isEnabled: true,
    setupScript: { default: "", byOs: {} },
    actions: [],
    variables: {},
    keyringReferences: [],
    // Nothing is stored yet.
    revision: 0,
    createdAt: now,
    updatedAt: now,
  }
}

function variableRows(environment: ProjectEnvironment): VariableRow[] {
  return Object.entries(environment.variables).map(([name, value]) => ({ name, value }))
}

function secretRows(environment: ProjectEnvironment): SecretRow[] {
  return environment.keyringReferences.map((reference) => ({ ...reference }))
}

function plainVariables(rows: readonly VariableRow[]): Record<string, string> {
  return Object.fromEntries(
    rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value])
  )
}

function keyringReferences(rows: readonly SecretRow[]): ProjectEnvironment["keyringReferences"] {
  return rows
    .filter((row) => row.variable.trim() && row.keyringRef.trim())
    .map((row) => ({ variable: row.variable.trim(), keyringRef: row.keyringRef.trim() }))
}

/** The environment as the editor stands: rows folded back in, blank lines dropped. */
function workingCopy(
  draft: ProjectEnvironment,
  variables: readonly VariableRow[],
  secrets: readonly SecretRow[]
): ProjectEnvironment {
  const { setupReuse: rawReuse, bootstrapAgent: rawAgent, ...rest } = draft
  const setupReuse = finalizeSetupReuse(rawReuse)
  const bootstrapAgent = finalizeBootstrapAgent(rawAgent)
  return {
    ...rest,
    ...(setupReuse && { setupReuse }),
    ...(bootstrapAgent && { bootstrapAgent }),
    variables: plainVariables(variables),
    keyringReferences: keyringReferences(secrets),
  }
}

/** Whether a row was added, removed or typed into, also one that a save would drop. */
function rowsDiffer(
  base: ProjectEnvironment,
  variables: readonly VariableRow[],
  secrets: readonly SecretRow[]
): boolean {
  return (
    JSON.stringify([variableRows(base), secretRows(base)]) !== JSON.stringify([variables, secrets])
  )
}

const hasScript = (script: ProjectEnvironmentScript) =>
  Boolean(script.default.trim()) || overrideCount(script) > 0

/** Bring a chapter of this page to the top of its scroll container. */
function showChapter(id: string): void {
  document.getElementById(projectEnvironmentSectionId(id))?.scrollIntoView({ block: "start" })
}

/** How many per-OS overrides hold a script. */
function overrideCount(script: ProjectEnvironmentScript): number {
  return OSES.filter((os) => script.byOs?.[os]?.trim()).length
}

/**
 * A script and its per-OS overrides.
 *
 * The overrides are folded away by default: they replace the script above on
 * one operating system (`executor.ts`), which most environments never need,
 * and three always-open inputs under every script made each action read as
 * four scripts. The fold says how many are set, so a set one is never hidden
 * without a trace. Native `<details>`, so the fields stay in the document and
 * are reachable by find-in-page and by label.
 */
function ScriptFields({
  value,
  onChange,
  ids,
  label,
}: {
  value: ProjectEnvironmentScript
  onChange(value: ProjectEnvironmentScript): void
  ids: string
  label: string
}) {
  const t = useTranslations("projectEnvironment")
  const updateOs = (os: (typeof OSES)[number], script: string) =>
    onChange({ ...value, byOs: { ...value.byOs, [os]: script } })
  const count = overrideCount(value)
  return (
    <div className="space-y-2">
      <Textarea
        id={`${ids}-default`}
        value={value.default}
        onChange={(event) => onChange({ ...value, default: event.target.value })}
        placeholder={t("setupPlaceholder")}
        aria-label={label}
        className="min-h-20 font-mono text-xs"
      />
      <details className="group/os">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3 transition-transform group-open/os:rotate-90"
          />
          {t("osOverrides")}
          <span className="tabular-nums">· {t("osOverridesCount", { count })}</span>
        </summary>
        <div className="mt-2 space-y-2 border-l-2 pl-3">
          <p className="text-[11px] leading-snug text-muted-foreground">{t("osOverridesHint")}</p>
          <div className="grid gap-2 @xl/environment-card:grid-cols-3">
            {OSES.map((os) => (
              <div key={os} className="min-w-0 space-y-1">
                <Label htmlFor={`${ids}-${os}`} className="text-[11px] font-normal">
                  {t(os)}
                </Label>
                <Input
                  id={`${ids}-${os}`}
                  value={value.byOs?.[os] ?? ""}
                  onChange={(event) => updateOs(os, event.target.value)}
                  placeholder={t(os)}
                  className="font-mono text-xs"
                />
              </div>
            ))}
          </div>
        </div>
      </details>
    </div>
  )
}

/** A line the repository's configuration adds to a section, stated where it bites. */
function RepoNotice({ children, testId }: { children: React.ReactNode; testId: string }) {
  return (
    <p
      className="mb-3 flex items-start gap-1.5 text-[11px] leading-snug text-amber-700 dark:text-amber-400"
      data-testid={testId}
    >
      <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

/**
 * A label-left, control-right setting, with its explanation under the label
 * and tied to the control (`aria-describedby`) rather than inside its name.
 */
function SettingLine({
  id,
  label,
  hint,
  control,
}: {
  id: string
  label: string
  hint: string
  control: React.ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2.5">
      <div className="min-w-0">
        <Label htmlFor={id} className="text-xs">
          {label}
        </Label>
        <p id={`${id}-hint`} className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
          {hint}
        </p>
      </div>
      <div className="shrink-0 pt-0.5">{control}</div>
    </div>
  )
}

/** The strip that opens the page. Each cell jumps to the chapter that explains it. */
function EnvironmentStrip({
  isEnabled,
  next,
  readiness,
}: {
  isEnabled: boolean
  next: EnvironmentForecast["next"] | undefined
  readiness: EnvironmentReadiness
}) {
  const t = useTranslations("projectEnvironment")
  const nextRun = (): Pick<StatStripItem, "value" | "tone"> => {
    if (!isEnabled) return { value: t("disabledBadge"), tone: "critical" }
    if (!next) return { value: t("card.unknown") }
    const where = whereOf(next)
    if (where.kind === "nowhere") return { value: t("strip.stops"), tone: "critical" }
    return {
      value: where.kind === "provider" ? where.name : t(`strip.${where.kind}`),
      ...(next.kind === "fallback" && { tone: "attention" as const }),
    }
  }
  const cells: [string, string, Pick<StatStripItem, "value" | "tone">][] = [
    ["next", "runtime", nextRun()],
    ["copy", "readiness", { value: readiness.copy.short, tone: readiness.copy.tone }],
    ["image", "readiness", { value: readiness.image.short, tone: readiness.image.tone }],
    ["instance", "readiness", { value: readiness.instance.short, tone: readiness.instance.tone }],
  ]
  return (
    <StatStrip
      pane="environment-pane"
      testId="project-environment-strip"
      cellTestIdPrefix="environment-stat"
      stats={cells.map(([id, chapter, cell]) => ({
        id,
        label: id === "next" ? t("strip.next") : t(`readiness.${id}.label`),
        ...cell,
        action: {
          onSelect: () => showChapter(chapter),
          label: t("strip.open", { chapter: t(`${chapter}.title`) }),
        },
      }))}
    />
  )
}

type PendingSwitch = { kind: "select"; id: string } | { kind: "create" } | { kind: "discard-new" }

interface CommandDiagnosticOutput {
  stdout?: string
  stderr?: string
  exitCode?: number
  timedOut?: boolean
  cancelled?: boolean
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
}

export function ProjectEnvironmentManager({
  projectId,
  executionRoot,
  scope,
  sessionId,
  initialEnvironmentId,
}: {
  projectId: string
  executionRoot: string
  scope: "local" | "managedWorktree"
  /** The conversation that works in `executionRoot`, for a page inside its settings. */
  sessionId?: string
  /** The environment to open first, such as the one a conversation works in. */
  initialEnvironmentId?: string
}) {
  const t = useTranslations("projectEnvironment")
  const tRepo = useTranslations("projectEnvironment.repoConfig")
  const tOutcome = useTranslations("projectEnvironment.outcome")
  const tBootstrap = useTranslations("projectEnvironment.bootstrap")
  const fieldLabel = useEnvironmentFieldLabel()
  const ids = useId()

  const host = useRunHostName()
  // Work runs on a Host. A browser without one has nothing to ask.
  const hosted = useCapability("sandbox-pool")
  const readOnly = useRunHostReach().reach !== "ok"

  const hostScopeKey = useSyncExternalStore(
    subscribeEnvironmentHostChange,
    currentEnvironmentHostScopeKey,
    () => "local"
  )
  const currentHostKey = useMemo(() => {
    void hostScopeKey
    return currentEnvironmentHostKey()
  }, [hostScopeKey])

  const stored = useProjectEnvironments(projectId)
  const { environments } = stored
  const lastRuns = useLastEnvironmentRuns(projectId, {
    hostKey: currentHostKey,
    executionRoot,
    scope,
  })
  const [draft, setDraft] = useState<ProjectEnvironment | null>(null)
  const [variables, setVariables] = useState<VariableRow[]>([])
  const [secrets, setSecrets] = useState<SecretRow[]>([])
  const [hostSecrets, setHostSecrets] = useState<ProjectSecretEntry[]>([])
  const [secretStatusByRef, setSecretStatusByRef] = useState<
    Record<string, ProjectSecretPreflightItem>
  >({})
  const [checkingSecrets, setCheckingSecrets] = useState(false)
  const [createSecretOpen, setCreateSecretOpen] = useState(false)
  const [newSecretVar, setNewSecretVar] = useState("")
  /** The name as the person typed it, `null` while it follows the variable's. */
  const [newSecretRef, setNewSecretRef] = useState<string | null>(null)
  const [newSecretValue, setNewSecretValue] = useState("")
  const [dotEnvOpen, setDotEnvOpen] = useState(false)
  const [dotEnvText, setDotEnvText] = useState("")
  const [secretOpBusy, setSecretOpBusy] = useState(false)
  const [awaitingSecretConsent, setAwaitingSecretConsent] = useState<{
    scopeKey: string
    run: () => Promise<void>
  } | null>(null)
  const secretPreflightGenRef = useRef(0)
  const secretScopeRef = useRef(`${hostScopeKey}\0${executionRoot}`)
  const activeHostScopeRef = useRef(hostScopeKey)
  const leaseRouteRef = useRef<EnvironmentHostRoute | null>(null)
  const requestSecretLease = useCallback(
    () => requestProjectSecretsLease(leaseRouteRef.current ?? undefined),
    []
  )
  const secretLease = useMigrationLease(hostScopeKey, { request: requestSecretLease })

  useEffect(() => {
    activeHostScopeRef.current = hostScopeKey
  }, [hostScopeKey])

  const refreshSecretPreflight = useCallback(
    async (rows: SecretRow[] = secrets, pinnedRoute?: EnvironmentHostRoute) => {
      if (!executionRoot.trim()) return
      const ticket = ++secretPreflightGenRef.current
      const expectedScope = `${hostScopeKey}\0${executionRoot}`
      const ownedRoute = pinnedRoute ? null : captureEnvironmentHostRoute()
      const route = pinnedRoute ?? ownedRoute!
      setCheckingSecrets(true)
      try {
        const refs = [...new Set(rows.map((r) => r.keyringRef.trim()).filter(Boolean))]
        const [items, listed] = await Promise.all([
          refs.length > 0
            ? preflightProjectSecrets(executionRoot, refs, route).catch(() => [])
            : [],
          listProjectSecrets(route).catch(() => []),
        ])
        if (ticket !== secretPreflightGenRef.current || secretScopeRef.current !== expectedScope) {
          return
        }
        setSecretStatusByRef(Object.fromEntries(items.map((item) => [item.keyringRef, item])))
        setHostSecrets(listed)
      } finally {
        ownedRoute?.release()
        if (ticket === secretPreflightGenRef.current) {
          setCheckingSecrets(false)
        }
      }
    },
    [executionRoot, hostScopeKey, secrets]
  )

  const secretRefsKey = secrets
    .map((row) => row.keyringRef.trim())
    .filter(Boolean)
    .join("\0")

  useEffect(() => {
    const nextScope = `${hostScopeKey}\0${executionRoot}`
    const scopeChanged = secretScopeRef.current !== nextScope
    secretScopeRef.current = nextScope
    const ticket = ++secretPreflightGenRef.current
    if (scopeChanged) {
      // Clear stale Host secret list/preflight immediately on Host or workspace switch.
      setSecretStatusByRef({})
      setHostSecrets([])
    }
    if (!executionRoot.trim()) return
    let cancelled = false
    const route = captureEnvironmentHostRoute()
    const refs = secretRefsKey ? [...new Set(secretRefsKey.split("\0"))] : []
    void Promise.all([
      refs.length > 0 ? preflightProjectSecrets(executionRoot, refs, route).catch(() => []) : [],
      listProjectSecrets(route).catch(() => []),
    ])
      .then(([items, listed]) => {
        if (cancelled || ticket !== secretPreflightGenRef.current) return
        setSecretStatusByRef(Object.fromEntries(items.map((item) => [item.keyringRef, item])))
        setHostSecrets(listed)
      })
      .finally(() => {
        route.release()
      })
    return () => {
      cancelled = true
    }
  }, [executionRoot, hostScopeKey, secretRefsKey])

  /**
   * Run a project-secret write bound to one captured Host route.
   * Remote Hosts require an interactive `adminLease`; local desktop calls do
   * not. Reuses `useMigrationLease` so consent prompts and retries match
   * `HostSecretsSection`.
   */
  const runHostSecretWrite = async (
    act: (ctx: {
      route: EnvironmentHostRoute
      adminLease?: string
      /** Wait for the Host, and end the write when another one was selected meanwhile. */
      host: <T>(answer: Promise<T>) => Promise<T>
    }) => Promise<void>
  ): Promise<boolean> => {
    const targetScope = hostScopeKey
    const route = captureEnvironmentHostRoute()
    setSecretOpBusy(true)
    setMessage(null)
    try {
      let adminLease: string | undefined
      if (route.remote) {
        leaseRouteRef.current = route
        const token = await secretLease.acquire()
        if (activeHostScopeRef.current !== targetScope) return false
        if (!token) {
          setAwaitingSecretConsent({
            scopeKey: targetScope,
            run: async () => {
              await runHostSecretWrite(act)
            },
          })
          return false
        }
        setAwaitingSecretConsent(null)
        adminLease = token
      }
      route.assertCurrent()
      const host = async <T,>(answer: Promise<T>): Promise<T> => {
        const value = await answer
        route.assertCurrent()
        return value
      }
      await act({ route, adminLease, host })
      return true
    } catch (cause) {
      if (activeHostScopeRef.current === targetScope) {
        setMessage({
          kind: "error",
          text: t("failure", { message: cause instanceof Error ? cause.message : String(cause) }),
        })
      }
      return false
    } finally {
      if (leaseRouteRef.current === route) leaseRouteRef.current = null
      route.release()
      if (activeHostScopeRef.current === targetScope) setSecretOpBusy(false)
    }
  }

  const handleCreateHostSecret = async () => {
    const variable = newSecretVar.trim()
    const name = newSecretRef?.trim() || defaultSecretRefForVariable(variable)
    const value = newSecretValue
    if (!variable || !name || !value) return
    await runHostSecretWrite(async ({ route, adminLease, host }) => {
      await host(
        setProjectSecret({ name, value, cwd: executionRoot || undefined, adminLease }, route)
      )
      setNewSecretValue("")
      setNewSecretVar("")
      setNewSecretRef(null)
      setCreateSecretOpen(false)
      const nextRows = [
        ...secrets.filter((row) => row.variable.trim() !== variable),
        { variable, keyringRef: name },
      ]
      setSecrets(nextRows)
      await host(refreshSecretPreflight(nextRows, route))
      setMessage({ kind: "success", text: t("secretActions.created") })
    })
  }

  const handleGrantSecret = async (name: string): Promise<boolean> => {
    if (!executionRoot.trim() || !name.trim()) return false
    const trimmedName = name.trim()
    return runHostSecretWrite(async ({ route, adminLease, host }) => {
      await host(grantProjectSecret({ name: trimmedName, cwd: executionRoot, adminLease }, route))
      await host(refreshSecretPreflight(secrets, route))
      setMessage({ kind: "success", text: t("secretActions.granted", { name: trimmedName }) })
    })
  }

  const handleDeleteHostSecret = async (name: string) => {
    const trimmedName = name.trim()
    if (!trimmedName) return
    await runHostSecretWrite(async ({ route, adminLease, host }) => {
      await host(deleteProjectSecret(trimmedName, route, adminLease))
      setHostSecrets((current) => current.filter((entry) => entry.name !== trimmedName))
      await host(refreshSecretPreflight(secrets, route))
      setMessage({ kind: "success", text: t("secretActions.deleted", { name: trimmedName }) })
    })
  }

  const handleMovePlainToSecret = async (index: number) => {
    const row = variables[index]
    if (!row || !row.name.trim() || !row.value.trim()) return
    const variable = row.name.trim()
    const refName = defaultSecretRefForVariable(variable)
    await runHostSecretWrite(async ({ route, adminLease, host }) => {
      await host(
        setProjectSecret(
          { name: refName, value: row.value, cwd: executionRoot || undefined, adminLease },
          route
        )
      )
      setVariables((current) => current.filter((_, itemIndex) => itemIndex !== index))
      const nextSecrets = [
        ...secrets.filter((item) => item.variable.trim() !== variable),
        { variable, keyringRef: refName },
      ]
      setSecrets(nextSecrets)
      await host(refreshSecretPreflight(nextSecrets, route))
      setMessage({ kind: "success", text: t("secretActions.movedToSecret", { name: variable }) })
    })
  }

  const parsedDotEnv = useMemo(() => parseDotEnv(dotEnvText), [dotEnvText])

  const handleApplyDotEnv = async () => {
    if (parsedDotEnv.entries.length === 0) return
    const secretEntries = parsedDotEnv.entries.filter((entry) => entry.looksSecret && entry.value)
    const plainEntries = parsedDotEnv.entries.filter((entry) => !entry.looksSecret || !entry.value)
    await runHostSecretWrite(async ({ route, adminLease, host }) => {
      const nextSecrets = [...secrets]
      for (const entry of secretEntries) {
        const refName = defaultSecretRefForVariable(entry.variable)
        await host(
          setProjectSecret(
            {
              name: refName,
              value: entry.value,
              cwd: executionRoot || undefined,
              adminLease,
            },
            route
          )
        )
        const existingIdx = nextSecrets.findIndex((item) => item.variable.trim() === entry.variable)
        if (existingIdx >= 0)
          nextSecrets[existingIdx] = { variable: entry.variable, keyringRef: refName }
        else nextSecrets.push({ variable: entry.variable, keyringRef: refName })
      }
      if (plainEntries.length > 0) {
        setVariables((current) => {
          const next = [...current]
          for (const entry of plainEntries) {
            const idx = next.findIndex((item) => item.name.trim() === entry.variable)
            if (idx >= 0) next[idx] = { name: entry.variable, value: entry.value }
            else next.push({ name: entry.variable, value: entry.value })
          }
          return next
        })
      }
      setSecrets(nextSecrets)
      setDotEnvText("")
      setDotEnvOpen(false)
      await host(refreshSecretPreflight(nextSecrets, route))
      setMessage({
        kind: "success",
        text: t("secretActions.dotEnvImported", {
          secrets: secretEntries.length,
          plain: plainEntries.length,
        }),
      })
    })
  }
  /** The default switch as the person left it, `null` while they have not touched it. */
  const [defaultPick, setDefaultPick] = useState<boolean | null>(null)
  /** Which environment follows this one as the default, once the person has said so. */
  const [nextDefault, setNextDefault] = useState<string | null | undefined>()
  /** What the working copy started from; `null` when that is not stored any more. */
  const [base, setBase] = useState<ProjectEnvironment | null>(null)
  /** What a setup asked for here left out when it had nothing to run, so nothing is recorded. */
  const [skipped, setSkipped] = useState<readonly SetupNotice[] | null>(null)
  /** What is stored now, when somebody else saved or deleted it during this edit. */
  const [conflict, setConflict] = useState<{ saved: ProjectEnvironment | null } | null>(null)
  /** The write that waits for the person to say what follows the default. */
  const [nextDefaultFor, setNextDefaultFor] = useState<"save" | "delete" | null>(null)
  const hostWrite = useHostApproval()
  const hostRun = useHostApproval()
  const { clear: clearWaitingWrite } = hostWrite
  const { clear: clearWaitingRun } = hostRun
  const [running, setRunning] = useState(false)
  const busy = running || hostWrite.busy
  const [runningCommand, setRunningCommand] = useState(false)
  const [message, setMessage] = useState<{ kind: "success" | "error"; text: string } | null>(null)
  const [runOutput, setRunOutput] = useState<CommandDiagnosticOutput | null>(null)
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const runAbortRef = useRef<AbortController | null>(null)
  const [seenHostScope, setSeenHostScope] = useState(hostScopeKey)
  if (seenHostScope !== hostScopeKey) {
    setSeenHostScope(hostScopeKey)
    setMessage(null)
    setRunOutput(null)
    setSkipped(null)
    // A write that still runs belongs to the Host it was started on.
    setSecretOpBusy(false)
    setAwaitingSecretConsent(null)
    setCreateSecretOpen(false)
    setNewSecretVar("")
    setNewSecretRef(null)
    setNewSecretValue("")
    setDotEnvOpen(false)
    setDotEnvText("")
    clearWaitingWrite()
    clearWaitingRun()
  }
  useEffect(
    () => () => {
      runAbortRef.current?.abort()
    },
    []
  )
  const { defaultEnvironmentId } = stored
  // One read of the repository's verdict for the whole panel: the repository
  // section shows it, and the editor needs it to say what the repository
  // replaces.
  const repoConfig = useRepoWorkspaceConfig(projectId, executionRoot)

  /** Edit `environment` as it is stored. */
  const loadDraft = useCallback((environment: ProjectEnvironment | null) => {
    setDraft(environment && structuredClone(environment))
    setVariables(environment ? variableRows(environment) : [])
    setSecrets(environment ? secretRows(environment) : [])
    setDefaultPick(null)
    setNextDefault(undefined)
    setBase(environment)
    setConflict(null)
  }, [])

  const selectDraft = useCallback(
    (environment: ProjectEnvironment | null) => {
      loadDraft(environment)
      setMessage(null)
      setRunOutput(null)
      setSkipped(null)
      // What waits for an approval belongs to the environment that was shown.
      clearWaitingWrite()
      clearWaitingRun()
    },
    [clearWaitingRun, clearWaitingWrite, loadDraft]
  )

  const isStored = Boolean(draft && draft.revision > 0)
  const wasDefault = Boolean(draft && draft.id === defaultEnvironmentId)
  // Switched off, it cannot stay the default.
  const leavesDefault = wasDefault && draft?.isEnabled === false
  const isDefault = !leavesDefault && (defaultPick ?? wasDefault)
  const changed = useMemo(
    () =>
      draft && base
        ? environmentDifferences(
            workingCopy(base, variableRows(base), secretRows(base)),
            workingCopy(draft, variables, secrets)
          )
        : [],
    [base, draft, secrets, variables]
  )
  const dirty = Boolean(
    draft &&
    (!base ||
      changed.length > 0 ||
      isDefault !== wasDefault ||
      rowsDiffer(base, variables, secrets))
  )

  /** What the effect below needs to know about the editor, without running on every keystroke. */
  const editorRef = useRef<{ id: string | null; revision: number; dirty: boolean }>({
    id: null,
    revision: 0,
    dirty: false,
  })
  useEffect(() => {
    editorRef.current = { id: draft?.id ?? null, revision: draft?.revision ?? 0, dirty }
  }, [draft?.id, draft?.revision, dirty])
  /** What the editor was opened for, to tell "opened for another" from a change behind it. */
  const openedFor = useRef<string | null>(null)

  useEffect(() => {
    if (stored.status !== "ready") return
    const opening = `${projectId}\0${initialEnvironmentId ?? ""}`
    const reopened = openedFor.current !== opening
    openedFor.current = opening
    const editor = editorRef.current
    if (!reopened && editor.id) {
      // Unsaved edits stay as they are. A save finds out what they collide with.
      if (editor.dirty || editor.revision === 0) return
      const current = environments.find((row) => row.id === editor.id)
      if (current) {
        if (current.revision !== editor.revision) loadDraft(current)
        return
      }
    }
    selectDraft(
      environments.find((row) => row.id === (initialEnvironmentId ?? defaultEnvironmentId)) ??
        environments[0] ??
        null
    )
  }, [
    defaultEnvironmentId,
    environments,
    initialEnvironmentId,
    loadDraft,
    projectId,
    selectDraft,
    stored.status,
  ])

  // ------------------------------------------------------------ switching

  const applySwitch = (target: PendingSwitch) => {
    if (target.kind === "create") selectDraft(emptyEnvironment(projectId))
    else if (target.kind === "discard-new") selectDraft(environments[0] ?? null)
    else {
      selectDraft(environments.find((row) => row.id === target.id) ?? null)
    }
  }

  /** Every way the working copy can be replaced goes through here. */
  const requestSwitch = (target: PendingSwitch) => {
    if (target.kind === "select" && target.id === draft?.id) return
    if (dirty) setPendingSwitch(target)
    else applySwitch(target)
  }

  const discardEdits = () => {
    if (!draft) return
    if (!isStored) {
      requestSwitch({ kind: "discard-new" })
      return
    }
    selectDraft(environments.find((row) => row.id === draft.id) ?? null)
  }

  // -------------------------------------------------------------- writes

  /**
   * One save or delete. A Host that first needs its owner's approval keeps the
   * whole job, which then runs again with the same change.
   */
  const write = (job: () => Promise<void>, failedText: "failure" | "deleteFailed") => {
    setMessage(null)
    return hostWrite.run(job, (cause) =>
      setMessage({
        kind: "error",
        text: t(failedText, {
          message:
            cause instanceof BootstrapAgentValidationError
              ? t(`bootstrap.validation.${cause.code}`)
              : cause instanceof Error
                ? cause.message
                : String(cause),
        }),
      })
    )
  }

  /** What stops a write: a newer version, or a default that needs a successor. */
  const stopped = (
    result: Extract<EnvironmentWriteResult, { ok: false }>,
    attempted: "save" | "delete"
  ) => {
    if (result.reason === "default_required") {
      setNextDefaultFor(attempted)
      return
    }
    // The edits stay. What is stored now becomes their base, so writing again
    // is a decision made with the differences on screen.
    const saved = result.current
    setConflict({ saved })
    setDraft((current) => current && { ...current, revision: saved?.revision ?? 0 })
    setBase(saved)
  }

  /** `successor` answers which environment follows this one as the default. */
  const save = (successor: string | null | undefined = nextDefault) => {
    if (!draft?.name.trim()) return
    const environment: ProjectEnvironmentDefinition = {
      ...environmentDefinition(workingCopy(draft, variables, secrets)),
      name: draft.name.trim(),
    }
    const picked = isDefault === wasDefault ? undefined : isDefault ? draft.id : null
    const defaultAfter = leavesDefault || successor !== undefined ? successor : picked
    return write(async () => {
      assertBootstrapEnvironment(environment)
      const result = await saveEnvironment({
        environment,
        baseRevision: draft.revision || null,
        ...(defaultAfter !== undefined ? { defaultEnvironmentId: defaultAfter } : {}),
      })
      if (!result.ok) return stopped(result, "save")
      loadDraft(result.environment)
      setMessage({ kind: "success", text: t("saved") })
    }, "failure")
  }

  const remove = (successor?: string | null) => {
    if (!draft) return
    const { id, revision } = draft
    return write(async () => {
      const result = await deleteEnvironment({
        projectId,
        environmentId: id,
        baseRevision: revision,
        ...(successor !== undefined ? { defaultEnvironmentId: successor } : {}),
      })
      if (!result.ok) return stopped(result, "delete")
      selectDraft(environments.find((row) => row.id !== id) ?? null)
      setMessage({ kind: "success", text: t("deleted") })
    }, "deleteFailed")
  }

  const conflictFields =
    draft && conflict?.saved
      ? environmentDifferences(conflict.saved, workingCopy(draft, variables, secrets))
      : []

  const takeSaved = (field: EnvironmentField) => {
    const saved = conflict?.saved
    if (!saved) return
    if (field === "variables") setVariables(variableRows(saved))
    else if (field === "keyringReferences") setSecrets(secretRows(saved))
    else setDraft((current) => current && { ...current, [field]: structuredClone(saved[field]) })
  }

  const cancelExecution = () => {
    runAbortRef.current?.abort()
  }

  const execute = (actionId?: string, bypassOnFailure = false) => {
    if (!draft) return
    const startScope = currentEnvironmentHostScopeKey()
    return hostRun.run(
      () => runOnHost(draft, startScope, actionId, bypassOnFailure),
      (cause) => {
        if (currentEnvironmentHostScopeKey() !== startScope) return
        setMessage({
          kind: "error",
          text: t("failure", { message: cause instanceof Error ? cause.message : String(cause) }),
        })
      }
    )
  }

  const runOnHost = async (
    draft: ProjectEnvironment,
    startScope: string,
    actionId: string | undefined,
    bypassOnFailure: boolean
  ) => {
    const controller = new AbortController()
    runAbortRef.current = controller
    setRunning(true)
    setRunningCommand(true)
    setMessage(null)
    setRunOutput(null)
    setSkipped(null)
    try {
      // The working copy, with the repository's approved part on top: the same
      // setup that a conversation in this folder gets.
      const { environment, verdict } = await resolveEnvironmentForRun(
        {
          environment: workingCopy(draft, variables, secrets),
          executionRoot,
          surface: "interactive",
          projectId,
        },
        // This panel already shows what waits for approval.
        { report: () => {} }
      )
      const fromRepository = verdict.kind === "approved"
      const result = await executeProjectEnvironment({
        environment,
        executionRoot,
        scope,
        surface: "interactive",
        actionId,
        bypassOnFailure,
        // Pressing "Run setup" means run it: never answered by a reused or
        // in-flight setup, and it records a fresh success for later reuse.
        force: actionId === undefined,
        signal: controller.signal,
        onStopUnconfirmed: () => {
          if (currentEnvironmentHostScopeKey() === startScope) {
            setMessage({ kind: "error", text: t("stopUnconfirmed") })
          }
        },
      })
      // Asked for on a Host that is no longer shown, nobody waits for it here.
      const sameHost = currentEnvironmentHostScopeKey() === startScope
      if (result.needsApproval && sameHost) throw result.needsApproval
      if (result.nothingToRun && sameHost) {
        setSkipped(result.notices ?? NO_NOTICES)
        setMessage({ kind: "success", text: t("nothingToRun") })
      } else if (sameHost) {
        if (
          result.stdout ||
          result.stderr ||
          result.timedOut ||
          result.cancelled ||
          result.stdoutTruncated ||
          result.stderrTruncated
        ) {
          setRunOutput({
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            timedOut: result.timedOut,
            cancelled: result.cancelled,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
          })
        }
        setMessage(
          result.cancelled
            ? { kind: "error", text: t("cancelled") }
            : result.stopUnconfirmed
              ? { kind: "error", text: t("stopUnconfirmed") }
              : result.success
                ? { kind: "success", text: t(fromRepository ? "successRepository" : "success") }
                : {
                    kind: "error",
                    text: t(fromRepository ? "failureRepository" : "failure", {
                      message: result.bootstrapValidationCode
                        ? t(`bootstrap.validation.${result.bootstrapValidationCode}`)
                        : (result.error ?? "unknown"),
                    }),
                  }
        )
      }
    } finally {
      if (runAbortRef.current === controller) {
        runAbortRef.current = null
      }
      setRunningCommand(false)
      setRunning(false)
    }
  }

  const updateAction = (index: number, action: ProjectEnvironmentAction) =>
    setDraft((current) =>
      current
        ? {
            ...current,
            actions: current.actions.map((item, itemIndex) =>
              itemIndex === index ? action : item
            ),
          }
        : current
    )

  // ---------------------------------------------- the repository, applied

  const applied = repoConfig.verdict.kind === "approved" ? repoConfig.verdict.config : null
  const merged = useMemo(
    () =>
      applied && draft
        ? mergeWorkspaceConfig(workingCopy(draft, variables, secrets), applied)
        : null,
    [applied, draft, secrets, variables]
  )

  const draftLabel = draft?.name.trim() || t("unnamed")

  // ------------------------------------------------- the Host, and its answer

  const asksHost = hosted && !readOnly
  const runtime = useWorkspaceRuntime(
    projectId,
    executionRoot,
    asksHost && draft !== null,
    draft?.runtime?.source
  )
  const forecast = useEnvironmentForecast(
    `${projectId}\0${draft?.id}`,
    asksHost && draft
      ? {
          projectId,
          ...(sessionId && { sessionId }),
          ...(isStored && {
            environment: { kind: "environment" as const, environmentId: draft.id },
          }),
          draft: { runtime: draft.runtime, policy: draft.policy },
        }
      : null,
    // What an approval or a build changes, and the end of a setup asked for here.
    JSON.stringify([
      runtime.approvals.map((record) => [record.id, record.revokedAt]),
      runtime.build?.status,
      running,
    ])
  )
  // The Host records the setups it does itself; the ones asked for here are kept here.
  const own = draft ? lastRuns.get(draft.id) : undefined
  const hosts = forecast.forecast?.setup
  const endOf = (run: { completedAt?: number; startedAt: number } | undefined) =>
    run ? (run.completedAt ?? run.startedAt) : -Infinity
  const lastSetup = endOf(hosts) > endOf(own) ? hosts : own
  const notices = skipped ?? lastSetup?.notices ?? NO_NOTICES
  const effective = merged?.environment ?? draft
  const readiness = useEnvironmentReadiness({
    host,
    forecast: forecast.forecast,
    build: runtime.build,
    setup: lastSetup,
    notices,
    hasSetup: Boolean(
      effective && (hasScript(effective.setupScript) || effective.bootstrapAgent?.enabled === true)
    ),
  })
  // Saved like this, every run would stop.
  const contradicts = draft?.runtime?.target.kind === "process" && isolationRequired(draft)
  const successors = environments.filter((row) => row.isEnabled && row.id !== draft?.id)
  const undecided = leavesDefault && nextDefault === undefined
  const changes = [...changed.map(fieldLabel), ...(isDefault !== wasDefault ? [t("default")] : [])]

  /** What stands between the form and the save button, or what that would save. */
  const pendingEdits = !draft
    ? null
    : contradicts
      ? tOutcome(REFUSAL_KEYS.host_process_isolation_conflict)
      : undecided
        ? t("nextDefault.first", { name: draftLabel })
        : !isStored
          ? t(draft.name.trim() ? "newUnsaved" : "nameRequired")
          : changes.length > 0
            ? t("changes", { count: changes.length, names: changes.join(t("changesSeparator")) })
            : dirty
              ? t("unsaved")
              : null

  // ---------------------------------------------------------------- view

  return (
    <section
      className="@container/environment-pane min-w-0"
      data-testid="project-environment-manager"
      aria-labelledby={`${ids}-title`}
    >
      <header className="mb-5">
        <h2 id={`${ids}-title`} className="text-sm font-semibold">
          {t("title")}
        </h2>
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
          {t("description")} {t(host.here ? "storedOn.here" : "storedOn.host", { host: host.name })}
        </p>
        {readOnly ? (
          <Alert className="mt-3" data-testid="project-environment-read-only">
            <TriangleAlertIcon className="size-4" />
            <AlertDescription>{t("readOnly", { host: host.name })}</AlertDescription>
          </Alert>
        ) : null}
      </header>

      <div className="grid items-start gap-x-8 gap-y-7 @3xl/environment-pane:grid-cols-[14rem_minmax(0,1fr)]">
        {/* Sticky beside a long editor on a wide pane, so switching does not
            mean scrolling back up to the list. */}
        <ProjectEnvironmentSection
          id="environments"
          title={t("listTitle")}
          meta={stored.status === "ready" ? environments.length : undefined}
          className="@3xl/environment-pane:sticky @3xl/environment-pane:top-0"
        >
          <ProjectEnvironmentList
            environments={environments}
            lastRuns={lastRuns}
            host={host}
            sessionId={sessionId}
            reachable={asksHost}
            status={stored.status}
            error={stored.error}
            selectedId={draft?.id ?? null}
            unsaved={draft && !isStored ? { id: draft.id, name: draft.name } : null}
            defaultEnvironmentId={defaultEnvironmentId}
            onSelect={(id) => requestSwitch({ kind: "select", id })}
            onCreate={() => requestSwitch({ kind: "create" })}
            onRetry={stored.retry}
            disabled={busy}
            readOnly={readOnly}
          />
        </ProjectEnvironmentSection>

        {draft ? (
          <div className="min-w-0 space-y-7" data-testid="project-environment-editor">
            {conflict && (conflict.saved === null || conflictFields.length > 0) ? (
              <ProjectEnvironmentConflict
                saved={conflict.saved}
                fields={conflictFields}
                onTakeSaved={takeSaved}
              />
            ) : null}
            {hosted ? (
              <EnvironmentStrip
                isEnabled={draft.isEnabled}
                next={forecast.forecast?.next}
                readiness={readiness}
              />
            ) : null}
            <fieldset disabled={readOnly} className="min-w-0 space-y-7">
              <ProjectEnvironmentSection id="general" title={t("select")}>
                <div className="space-y-1">
                  <Label htmlFor={`${ids}-name`} className="text-xs">
                    {t("name")}
                  </Label>
                  <Input
                    id={`${ids}-name`}
                    value={draft.name}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    placeholder={t("unnamed")}
                    aria-invalid={!draft.name.trim() && dirty ? true : undefined}
                  />
                </div>
                <div className="mt-1 divide-y">
                  <SettingLine
                    id={`${ids}-enabled`}
                    label={t("enabled")}
                    hint={t("enabledHint")}
                    control={
                      <Switch
                        id={`${ids}-enabled`}
                        aria-describedby={`${ids}-enabled-hint`}
                        checked={draft.isEnabled}
                        onCheckedChange={(checked) => setDraft({ ...draft, isEnabled: checked })}
                      />
                    }
                  />
                  {leavesDefault ? null : (
                    <SettingLine
                      id={`${ids}-default`}
                      label={t("default")}
                      hint={t("defaultHint")}
                      control={
                        <Checkbox
                          id={`${ids}-default`}
                          aria-describedby={`${ids}-default-hint`}
                          checked={isDefault}
                          // An environment that is off cannot be used, so it cannot
                          // become the default either.
                          disabled={!draft.isEnabled && !isDefault}
                          onCheckedChange={(checked) => setDefaultPick(Boolean(checked))}
                        />
                      }
                    />
                  )}
                </div>
                {leavesDefault ? (
                  <div className="mt-1 space-y-1" data-testid="project-environment-next-default">
                    <Label htmlFor={`${ids}-next-default`} className="text-xs">
                      {t("nextDefault.label")}
                    </Label>
                    <Select
                      value={nextDefault === undefined ? "" : (nextDefault ?? NO_DEFAULT)}
                      onValueChange={(id) => setNextDefault(id === NO_DEFAULT ? null : id)}
                    >
                      <SelectTrigger
                        id={`${ids}-next-default`}
                        aria-label={t("nextDefault.label")}
                        aria-describedby={`${ids}-next-default-hint`}
                        className="w-full min-w-0"
                      >
                        <SelectValue placeholder={t("nextDefault.pick")} />
                      </SelectTrigger>
                      <SelectContent>
                        {successors.map((row) => (
                          <SelectItem key={row.id} value={row.id}>
                            {row.name}
                          </SelectItem>
                        ))}
                        <SelectItem value={NO_DEFAULT}>{t("nextDefault.none")}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p
                      id={`${ids}-next-default-hint`}
                      className="text-[11px] leading-snug text-muted-foreground"
                    >
                      {t("nextDefault.body", { name: draftLabel })}
                    </p>
                  </div>
                ) : null}
              </ProjectEnvironmentSection>

              <ProjectEnvironmentSection id="runtime" title={t("runtime.title")}>
                <CapabilityGate capability="sandbox-pool" explain>
                  <ProjectEnvironmentPlace
                    environment={draft}
                    // Stamped here and not on saving: a Host's owner approves
                    // one exact change, and a later try has to send that one.
                    onChange={(next) =>
                      setDraft({ ...draft, runtime: { ...next, updatedAt: Date.now() } })
                    }
                    host={host}
                    forecast={forecast}
                    catalog={runtime.catalog}
                    declarations={runtime.files}
                    driver={runtime.driver}
                    disabled={readOnly}
                  />
                </CapabilityGate>
              </ProjectEnvironmentSection>

              {hosted ? (
                <ProjectEnvironmentSection id="readiness" title={t("readiness.title")}>
                  <ProjectEnvironmentReadiness
                    projectId={projectId}
                    executionRoot={executionRoot}
                    readiness={readiness}
                    notices={notices}
                    configPending={repoConfig.verdict.kind === "unapproved"}
                    runtime={runtime}
                    onReview={showChapter}
                  />
                </ProjectEnvironmentSection>
              ) : null}

              <ProjectEnvironmentSection id="setup" title={t("setup")}>
                {applied ? (
                  <RepoNotice testId="project-environment-repo-replaces-setup">
                    {t("repoReplacesSetup")}
                  </RepoNotice>
                ) : null}
                <ScriptFields
                  value={draft.setupScript}
                  onChange={(setupScript) => setDraft({ ...draft, setupScript })}
                  ids={`${ids}-setup`}
                  label={t("setup")}
                />
                <div className="mt-4 border-t pt-3">
                  <ProjectEnvironmentSetupReuseFields
                    value={draft.setupReuse}
                    onChange={(setupReuse) => setDraft({ ...draft, setupReuse })}
                    ids={`${ids}-reuse`}
                  />
                </div>
                <div
                  className="mt-4 space-y-3 border-t pt-3"
                  data-testid="project-environment-bootstrap"
                >
                  <h4 className="text-xs font-medium">{tBootstrap("title")}</h4>
                  <ProjectEnvironmentBootstrap
                    value={draft.bootstrapAgent}
                    onChange={(bootstrapAgent) => setDraft({ ...draft, bootstrapAgent })}
                    onApplyRecipe={({ bootstrapAgent, setupScript }) =>
                      setDraft({ ...draft, bootstrapAgent, setupScript })
                    }
                    ids={`${ids}-bootstrap`}
                  />
                </div>
                <p className="mt-4 text-[11px] text-muted-foreground">{t("scheduledNoBypass")}</p>
              </ProjectEnvironmentSection>

              <ProjectEnvironmentSection
                id="variables"
                title={t("variablesAndSecrets")}
                description={t("plainWarning")}
                meta={variables.length + secrets.length || undefined}
              >
                <h4 className="mb-2 text-xs font-medium">{t("variables")}</h4>
                {merged && merged.overriddenVariables.length > 0 ? (
                  <RepoNotice testId="project-environment-overridden-variables">
                    {tRepo("overriddenVariables", { names: merged.overriddenVariables.join(", ") })}
                  </RepoNotice>
                ) : null}
                <ul className="space-y-2">
                  {variables.map((row, index) => (
                    <li
                      key={index}
                      className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5 @md/environment-card:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]"
                    >
                      <Input
                        value={row.name}
                        aria-label={t("variableName")}
                        placeholder={t("variableName")}
                        className="font-mono text-xs"
                        onChange={(event) =>
                          setVariables((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, name: event.target.value } : item
                            )
                          )
                        }
                      />
                      <Input
                        value={row.value}
                        aria-label={t("variableValue")}
                        placeholder={t("variableValue")}
                        className="col-start-1 row-start-2 font-mono text-xs @md/environment-card:col-start-2 @md/environment-card:row-start-1"
                        onChange={(event) =>
                          setVariables((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, value: event.target.value } : item
                            )
                          )
                        }
                      />
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="col-start-2 row-start-1 @md/environment-card:col-start-3"
                        aria-label={t("remove")}
                        onClick={() =>
                          setVariables((current) =>
                            current.filter((_, itemIndex) => itemIndex !== index)
                          )
                        }
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                      {looksLikeSecretVariableName(row.name) && row.value.trim().length > 0 ? (
                        <div
                          className="col-span-full flex flex-wrap items-center justify-between gap-2 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-400"
                          data-testid={`plain-secret-warning-${index}`}
                        >
                          <span>
                            {t("secretActions.plainSecretHint", { name: row.name.trim() })}
                          </span>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[11px]"
                            disabled={secretOpBusy}
                            onClick={() => void handleMovePlainToSecret(index)}
                          >
                            {t("secretActions.moveToSecret")}
                          </Button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn("-ml-2", variables.length > 0 && "mt-2")}
                  onClick={() => setVariables((current) => [...current, { name: "", value: "" }])}
                >
                  <PlusIcon className="size-3.5" />
                  {t("addVariable")}
                </Button>

                <h4 className="mt-4 mb-2 border-t pt-3 text-xs font-medium">{t("secrets")}</h4>
                {merged && merged.missingSecretVariables.length > 0 ? (
                  <RepoNotice testId="project-environment-missing-secrets">
                    {tRepo("missingSecrets", { names: merged.missingSecretVariables.join(", ") })}
                  </RepoNotice>
                ) : null}
                <ul className="space-y-2">
                  {secrets.map((row, index) => (
                    <li
                      key={index}
                      className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5 @md/environment-card:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]"
                    >
                      <Input
                        value={row.variable}
                        aria-label={t("secretVariable")}
                        placeholder={t("secretVariable")}
                        className="font-mono text-xs"
                        onChange={(event) =>
                          setSecrets((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, variable: event.target.value } : item
                            )
                          )
                        }
                      />
                      <Input
                        value={row.keyringRef}
                        aria-label={t("secretReference")}
                        placeholder={t("secretReference")}
                        className="col-start-1 row-start-2 font-mono text-xs @md/environment-card:col-start-2 @md/environment-card:row-start-1"
                        onChange={(event) =>
                          setSecrets((current) =>
                            current.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, keyringRef: event.target.value }
                                : item
                            )
                          )
                        }
                      />
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="col-start-2 row-start-1 @md/environment-card:col-start-3"
                        aria-label={t("remove")}
                        onClick={() =>
                          setSecrets((current) =>
                            current.filter((_, itemIndex) => itemIndex !== index)
                          )
                        }
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                      {row.keyringRef.trim() && secretStatusByRef[row.keyringRef.trim()] ? (
                        <div
                          className="col-span-full flex flex-wrap items-center justify-between gap-2 text-[11px]"
                          data-testid={`secret-preflight-status-${index}`}
                        >
                          <span
                            className={
                              secretStatusByRef[row.keyringRef.trim()]!.status === "bound"
                                ? "text-emerald-700 dark:text-emerald-400"
                                : "text-amber-700 dark:text-amber-400"
                            }
                          >
                            {t(
                              `secretActions.status.${secretStatusByRef[row.keyringRef.trim()]!.status}`
                            )}
                          </span>
                          {secretStatusByRef[row.keyringRef.trim()]!.status === "unauthorized" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 px-2 text-[11px]"
                              disabled={secretOpBusy}
                              onClick={() => void handleGrantSecret(row.keyringRef)}
                            >
                              {t("secretActions.authorizeWorkspace")}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {awaitingSecretConsent && awaitingSecretConsent.scopeKey === hostScopeKey ? (
                  <div className="mt-2" data-testid="project-secret-consent">
                    <HostApprovalNotice
                      approval={{
                        waiting: {
                          code: secretLease.awaitingConsent?.code ?? null,
                          again: () => void awaitingSecretConsent.run(),
                        },
                        busy: secretLease.requesting || secretOpBusy,
                      }}
                    />
                  </div>
                ) : null}
                <div
                  className={cn(
                    "flex flex-wrap items-center gap-1.5",
                    secrets.length > 0 && "mt-2"
                  )}
                >
                  <Button
                    size="sm"
                    variant="ghost"
                    className="-ml-2"
                    onClick={() =>
                      setSecrets((current) => [...current, { variable: "", keyringRef: "" }])
                    }
                  >
                    <PlusIcon className="size-3.5" />
                    {t("addSecret")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={secretOpBusy}
                    onClick={() => {
                      setCreateSecretOpen((open) => !open)
                      setDotEnvOpen(false)
                    }}
                    data-testid="project-secret-create-toggle"
                  >
                    {t("secretActions.createButton")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={secretOpBusy}
                    onClick={() => {
                      setDotEnvOpen((open) => !open)
                      setCreateSecretOpen(false)
                    }}
                    data-testid="project-secret-dotenv-toggle"
                  >
                    {t("secretActions.dotEnvButton")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={checkingSecrets || !executionRoot.trim()}
                    onClick={() => void refreshSecretPreflight(secrets)}
                    data-testid="project-secret-preflight-button"
                  >
                    {checkingSecrets ? t("secretActions.checking") : t("secretActions.checkStatus")}
                  </Button>
                </div>
                {hostSecrets.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-muted-foreground">
                      {t("secretActions.bindExisting")}:
                    </span>
                    {hostSecrets.slice(0, 8).map((entry) => (
                      <span
                        key={entry.name}
                        className="inline-flex items-center rounded-md bg-secondary"
                      >
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-6 rounded-r-none px-2 font-mono text-[11px]"
                          disabled={secretOpBusy}
                          onClick={async () => {
                            const granted = await handleGrantSecret(entry.name)
                            if (
                              granted &&
                              !secrets.some((r) => r.keyringRef.trim() === entry.name)
                            ) {
                              const defaultVar = entry.name
                                .toUpperCase()
                                .replace(/[^A-Z0-9_]+/g, "_")
                                .replace(/^[0-9]+/, "_")
                              setSecrets((current) => [
                                ...current,
                                { variable: defaultVar || "SECRET_VALUE", keyringRef: entry.name },
                              ])
                            }
                          }}
                        >
                          {entry.name}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 w-6 rounded-l-none px-0 text-muted-foreground hover:text-destructive"
                          aria-label={t("secretActions.deleteHostSecret", { name: entry.name })}
                          data-testid={`project-secret-delete-${entry.name}`}
                          disabled={secretOpBusy}
                          onClick={() => void handleDeleteHostSecret(entry.name)}
                        >
                          <XIcon className="size-3" />
                        </Button>
                      </span>
                    ))}
                  </div>
                ) : null}
                {createSecretOpen ? (
                  <div
                    className="mt-3 space-y-2 rounded-md border p-3"
                    data-testid="project-secret-create-form"
                  >
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Input
                        value={newSecretVar}
                        aria-label={t("secretVariable")}
                        placeholder={t("secretVariable")}
                        className="font-mono text-xs"
                        onChange={(event) => setNewSecretVar(event.target.value)}
                      />
                      <Input
                        value={
                          newSecretRef ??
                          (newSecretVar.trim() ? defaultSecretRefForVariable(newSecretVar) : "")
                        }
                        aria-label={t("secretReference")}
                        placeholder={t("secretReference")}
                        className="font-mono text-xs"
                        onChange={(event) => setNewSecretRef(event.target.value)}
                      />
                    </div>
                    <Input
                      type="password"
                      value={newSecretValue}
                      aria-label={t("secretActions.createValueLabel")}
                      placeholder={t("secretActions.createValuePlaceholder")}
                      className="font-mono text-xs"
                      onChange={(event) => setNewSecretValue(event.target.value)}
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setCreateSecretOpen(false)
                          setNewSecretValue("")
                        }}
                      >
                        {t("secretActions.createCancel")}
                      </Button>
                      <Button
                        size="sm"
                        disabled={secretOpBusy || !newSecretVar.trim() || !newSecretValue}
                        onClick={() => void handleCreateHostSecret()}
                        data-testid="project-secret-create-submit"
                      >
                        {t("secretActions.createSave")}
                      </Button>
                    </div>
                  </div>
                ) : null}
                {dotEnvOpen ? (
                  <div
                    className="mt-3 space-y-2 rounded-md border p-3"
                    data-testid="project-secret-dotenv-form"
                  >
                    <p className="text-xs text-muted-foreground">{t("secretActions.dotEnvHint")}</p>
                    <Textarea
                      value={dotEnvText}
                      aria-label={t("secretActions.dotEnvButton")}
                      placeholder={t("secretActions.dotEnvPlaceholder")}
                      className="min-h-24 font-mono text-xs"
                      onChange={(event) => setDotEnvText(event.target.value)}
                    />
                    {parsedDotEnv.entries.length > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {t("secretActions.dotEnvPreview", {
                          secrets: parsedDotEnv.entries.filter((e) => e.looksSecret && e.value)
                            .length,
                          plain: parsedDotEnv.entries.filter((e) => !e.looksSecret || !e.value)
                            .length,
                        })}
                      </p>
                    ) : null}
                    {parsedDotEnv.invalidLines.length > 0 ? (
                      <p className="text-xs text-amber-700 dark:text-amber-400">
                        {t("secretActions.dotEnvInvalid", {
                          lines: parsedDotEnv.invalidLines.join(", "),
                        })}
                      </p>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setDotEnvOpen(false)
                          setDotEnvText("")
                        }}
                      >
                        {t("secretActions.dotEnvCancel")}
                      </Button>
                      <Button
                        size="sm"
                        disabled={secretOpBusy || parsedDotEnv.entries.length === 0}
                        onClick={() => void handleApplyDotEnv()}
                        data-testid="project-secret-dotenv-submit"
                      >
                        {t("secretActions.dotEnvApply", { count: parsedDotEnv.entries.length })}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </ProjectEnvironmentSection>

              <ProjectEnvironmentSection
                id="actions"
                title={t("actions")}
                meta={draft.actions.length || undefined}
              >
                {applied ? (
                  <RepoNotice testId="project-environment-repo-replaces-actions">
                    {t("repoReplacesActions")}
                  </RepoNotice>
                ) : null}
                {draft.actions.length > 0 ? (
                  <ul className="divide-y border-y">
                    {draft.actions.map((action, index) => (
                      <li key={action.id} className="space-y-2 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input
                            value={action.name}
                            aria-label={t("actionName")}
                            placeholder={t("actionName")}
                            className="h-8 min-w-0 flex-1 basis-40"
                            onChange={(event) =>
                              updateAction(index, { ...action, name: event.target.value })
                            }
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            // The repository's actions replace these while they apply.
                            disabled={busy || applied !== null}
                            onClick={() => void execute(action.id)}
                          >
                            {t("runAction", { name: action.name || t("actionName") })}
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={t("remove")}
                            onClick={() =>
                              setDraft({
                                ...draft,
                                actions: draft.actions.filter(
                                  (_, itemIndex) => itemIndex !== index
                                ),
                              })
                            }
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </div>
                        <ScriptFields
                          value={action.script}
                          onChange={(script) => updateAction(index, { ...action, script })}
                          ids={`${ids}-action-${action.id}`}
                          label={t("actionScript")}
                        />
                      </li>
                    ))}
                  </ul>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn("-ml-2", draft.actions.length > 0 && "mt-2")}
                  onClick={() =>
                    setDraft({
                      ...draft,
                      actions: [
                        ...draft.actions,
                        {
                          id: `action:${crypto.randomUUID()}`,
                          name: "",
                          script: { default: "", byOs: {} },
                        },
                      ],
                    })
                  }
                >
                  <PlusIcon className="size-3.5" />
                  {t("addAction")}
                </Button>
              </ProjectEnvironmentSection>
            </fieldset>

            {readOnly ? null : (
              <div
                // On a narrow pane the secondary verbs give up their words
                // (keeping their names for assistive tech), so the bar does not
                // wrap to four lines over the form it serves.
                className="sticky bottom-0 z-10 -mx-1 border-t bg-background px-1 pt-2 pb-2.5"
                data-testid="project-environment-actions"
              >
                {[hostWrite, hostRun].map((approval, index) =>
                  approval.waiting ? (
                    <div key={index} className="mb-2" data-testid="project-environment-consent">
                      <HostApprovalNotice approval={approval} />
                    </div>
                  ) : null
                )}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <div className="min-w-0 basis-full space-y-0.5 @2xl/environment-pane:flex-1 @2xl/environment-pane:basis-0">
                    {message ? (
                      <p
                        role={message.kind === "error" ? "alert" : "status"}
                        className={cn(
                          "line-clamp-3 break-words text-xs",
                          message.kind === "error"
                            ? "text-destructive"
                            : "text-emerald-600 dark:text-emerald-400"
                        )}
                        title={message.text}
                      >
                        {message.text}
                      </p>
                    ) : null}
                    {pendingEdits ? (
                      <p
                        className="line-clamp-2 break-words text-xs text-amber-700 dark:text-amber-400"
                        title={pendingEdits}
                        data-testid="project-environment-unsaved"
                      >
                        {pendingEdits}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex w-full items-center gap-1 @2xl/environment-pane:w-auto">
                    {isStored ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="px-2 text-destructive hover:text-destructive"
                        aria-label={t("delete")}
                        title={t("delete")}
                        disabled={busy}
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2Icon className="size-3.5" />
                        <span className="hidden @2xl/environment-pane:inline">{t("delete")}</span>
                      </Button>
                    ) : null}
                    {dirty || !isStored ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="px-2"
                        aria-label={t("discard")}
                        title={t("discard")}
                        disabled={busy}
                        onClick={discardEdits}
                      >
                        <Undo2Icon className="size-3.5" />
                        <span className="hidden @2xl/environment-pane:inline">{t("discard")}</span>
                      </Button>
                    ) : null}
                    <div className="ml-auto flex items-center gap-1.5">
                      {runningCommand ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={cancelExecution}
                          data-testid="project-environment-cancel-run"
                        >
                          <SquareIcon className="size-3" />
                          {t("cancelRun")}
                        </Button>
                      ) : null}
                      {lastSetup?.status === "failed" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void execute(undefined, true)}
                        >
                          {t("bypass")}
                        </Button>
                      ) : null}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void execute()}
                      >
                        {lastSetup?.status === "failed" ? t("retry") : t("runSetup")}
                      </Button>
                      <Button
                        size="sm"
                        disabled={
                          busy ||
                          !draft.name.trim() ||
                          undecided ||
                          contradicts ||
                          (isStored && !dirty)
                        }
                        onClick={() => void save()}
                      >
                        {t(host.here ? "save" : "saveOnHost")}
                      </Button>
                    </div>
                  </div>
                </div>
                {runOutput ? (
                  <div
                    className="mt-2 space-y-1.5 border-t pt-2"
                    data-testid="project-environment-run-output"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">{t("outputTitle")}</span>
                      {runOutput.exitCode !== undefined ? (
                        <span className="font-mono tabular-nums">
                          {t("outputExitCode", { code: runOutput.exitCode })}
                        </span>
                      ) : null}
                      {runOutput.timedOut ? (
                        <span className="text-destructive">{t("outputTimedOut")}</span>
                      ) : null}
                      {runOutput.stdoutTruncated || runOutput.stderrTruncated ? (
                        <span className="text-amber-700 dark:text-amber-400">
                          {t("outputTruncated")}
                        </span>
                      ) : null}
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="ml-auto size-5"
                        aria-label={t("clearOutput")}
                        title={t("clearOutput")}
                        onClick={() => setRunOutput(null)}
                      >
                        <XIcon className="size-3" />
                      </Button>
                    </div>
                    {runOutput.stdout ? (
                      <div className="space-y-0.5">
                        <p className="text-[10px] font-medium text-muted-foreground">
                          {t("outputStdout")}
                        </p>
                        <pre
                          className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-2 font-mono text-[11px]"
                          data-testid="project-environment-stdout"
                        >
                          {runOutput.stdout}
                        </pre>
                      </div>
                    ) : null}
                    {runOutput.stderr ? (
                      <div className="space-y-0.5">
                        <p className="text-[10px] font-medium text-destructive">
                          {t("outputStderr")}
                        </p>
                        <pre
                          className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-destructive/10 p-2 font-mono text-[11px] text-destructive"
                          data-testid="project-environment-stderr"
                        >
                          {runOutput.stderr}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ) : stored.status === "ready" && (environments.length > 0 || message) ? (
          // Only when there is something to pick: with no environments at
          // all, the list's own empty state already says what to do, and a
          // second "nothing here" beside it was the same sentence twice.
          <div className="py-1" data-testid="project-environment-editor-empty">
            {environments.length > 0 ? (
              <>
                <p className="text-xs font-medium">{t("none")}</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{t("editorEmptyBody")}</p>
              </>
            ) : null}
            {message ? (
              <p
                role={message.kind === "error" ? "alert" : "status"}
                className={cn(
                  "mt-2 text-xs",
                  message.kind === "error"
                    ? "text-destructive"
                    : "text-emerald-600 dark:text-emerald-400"
                )}
              >
                {message.text}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Every environment of the workspace shares these. */}
      <div className="mt-8 grid items-start gap-x-8 gap-y-7 @3xl/environment-pane:grid-cols-2">
        <ProjectEnvironmentSection id="repo-config" title={tRepo("title")}>
          <ProjectEnvironmentRepoConfigView state={repoConfig} />
          <ProjectEnvironmentOtherRepositories projectId={projectId} />
        </ProjectEnvironmentSection>
        <ProjectEnvironmentProvisioning projectId={projectId} executionRoot={executionRoot} />
      </div>

      <ProjectEnvironmentNextDefault
        open={nextDefaultFor !== null}
        name={draftLabel}
        candidates={successors}
        onCancel={() => setNextDefaultFor(null)}
        onChoose={(next) => {
          setNextDefaultFor(null)
          void (nextDefaultFor === "delete" ? remove(next) : save(next))
        }}
      />

      <AlertDialog
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("discardTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("discardBody", { name: draftLabel })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("keepEditing")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingSwitch) applySwitch(pendingSwitch)
                setPendingSwitch(null)
              }}
            >
              {t("discardConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteTitle", { name: draftLabel })}</AlertDialogTitle>
            <AlertDialogDescription>{t("deleteBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("deleteCancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false)
                if (wasDefault) setNextDefaultFor("delete")
                else void remove()
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
