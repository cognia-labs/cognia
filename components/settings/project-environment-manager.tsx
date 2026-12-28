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
 * Sections use flat `ProjectEnvironmentSection` chapters (a heading over a
 * hairline rule) rather than nested bordered cards so narrow sheets (~448px)
 * do not lose horizontal width to stacked gutters.
 *
 *  * Repository configuration and worktree provisioning lead (side by side on
 *    wide panes) because local environments merge on top of them.
 *  * Environments render as a selectable list alongside (wide pane) or above
 *    (narrow sheet) the editor so default status, enabled state, and last
 *    setup result stay visible at a glance.
 *  * Editor actions stay pinned in a sticky bar at the bottom of the scroll
 *    container while the form is visible, keeping the environment Save button
 *    distinct from the runtime panel's own Save button.
 *
 * # Unsaved-edit protection
 *
 * The editor tracks dirty state, indicates unsaved changes in the action bar
 * with a Discard control, confirms before switching environments or starting
 * a new one, and preserves local edits across background reloads. Deletion
 * requires confirmation, and thrown errors from delete or setup runs surface
 * feedback instead of leaving the panel stuck disabled.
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
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  ChevronRightIcon,
  PlusIcon,
  ShieldAlertIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react"

import { CapabilityGate } from "@/components/platform/capability-gate"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useMigrationLease } from "@/hooks/remote-host/use-migration-lease"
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
  deleteProjectEnvironment,
  hydrateProjectEnvironment,
  listProjectEnvironments,
  putProjectEnvironment,
} from "@/lib/db/project-environments"
import { trackHostEnvironment } from "@/lib/workspace/host-environment"
import { executeProjectEnvironment } from "@/lib/project-environment/executor"
import { resolveEnvironmentForRun } from "@/lib/project-environment/resolve-environment"
import {
  captureEnvironmentHostRoute,
  currentEnvironmentHostKey,
  currentEnvironmentHostScopeKey,
  subscribeEnvironmentHostChange,
  type EnvironmentHostRoute,
} from "@/lib/project-environment/host-route"
import { getActiveRemoteEndpoint } from "@/lib/tauri/transport-routing"
import {
  assertBootstrapEnvironment,
  BootstrapAgentValidationError,
} from "@/lib/project-environment/bootstrap-agent"
import { mergeWorkspaceConfig } from "@/lib/project-environment/workspace-config"
import { cn } from "@/lib/utils"
import { ProjectEnvironmentBootstrap } from "./project-environment-bootstrap"
import { ProjectEnvironmentList } from "./project-environment-list"
import { ProjectEnvironmentProvisioning } from "./project-environment-provisioning"
import {
  ProjectEnvironmentOtherRepositories,
  ProjectEnvironmentRepoConfigView,
} from "./project-environment-repo-config"
import { ProjectEnvironmentRuntime } from "./project-environment-runtime"
import { ProjectEnvironmentSection } from "./project-environment-section"
import {
  ProjectEnvironmentSetupReuseFields,
  finalizeSetupReuse,
} from "./project-environment-setup-reuse"
import { useProjectStore } from "@/stores/project/project-store"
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
    createdAt: now,
    updatedAt: now,
  }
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

/**
 * What the editor would save, as a comparable string.
 *
 * `runtime` is left out: the runtime section saves it on its own and feeds it
 * back into both the stored row and the working copy, so it never makes the
 * editor dirty. So are the fields a run or a save stamps (`updatedAt`, the
 * initialization record), which change without the user editing anything.
 */
export function editorSnapshot(
  draft: ProjectEnvironment | null,
  variables: readonly VariableRow[],
  secrets: readonly SecretRow[],
  isDefault: boolean
): string {
  if (!draft) return ""
  const {
    runtime: _runtime,
    updatedAt: _updatedAt,
    lastInitialization: _last,
    initializationHistory: _history,
    ...rest
  } = draft
  return JSON.stringify({ rest, variables, secrets, isDefault })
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

function selectLastRunForHost(
  draft: ProjectEnvironment | null,
  hostKey: string
): ProjectEnvironment["lastInitialization"] {
  if (!draft) return undefined
  const history = draft.initializationHistory ?? []
  let matched: ProjectEnvironment["lastInitialization"]
  for (const entry of history) {
    if (entry.hostKey !== hostKey) continue
    const at = entry.completedAt ?? entry.startedAt
    const prevAt = matched ? (matched.completedAt ?? matched.startedAt) : -Infinity
    if (at >= prevAt) matched = entry
  }
  if (matched) return matched
  const last = draft.lastInitialization
  if (!last) return undefined
  if (last.hostKey === undefined || last.hostKey === hostKey) return last
  return undefined
}

export function ProjectEnvironmentManager({
  projectId,
  executionRoot,
  scope,
  selectedEnvironmentId,
  onSelectedEnvironmentChange,
}: {
  projectId: string
  executionRoot: string
  scope: "local" | "managedWorktree"
  selectedEnvironmentId?: string
  onSelectedEnvironmentChange?(environmentId: string | undefined): Promise<void> | void
}) {
  const t = useTranslations("projectEnvironment")
  const tRepo = useTranslations("projectEnvironment.repoConfig")
  const tRuntime = useTranslations("projectEnvironment.runtime")
  const tBootstrap = useTranslations("projectEnvironment.bootstrap")
  const tConsent = useTranslations("devices.alwaysOn.consent")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const ids = useId()

  const hostScopeKey = useSyncExternalStore(
    subscribeEnvironmentHostChange,
    currentEnvironmentHostScopeKey,
    () => "local"
  )
  const currentHostKey = useMemo(() => {
    void hostScopeKey
    return currentEnvironmentHostKey()
  }, [hostScopeKey])

  const [environments, setEnvironments] = useState<ProjectEnvironment[]>([])
  const [loadState, setLoadState] = useState<{
    status: "loading" | "ready" | "error"
    error?: string
  }>({ status: "loading" })
  const [reloadToken, setReloadToken] = useState(0)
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
  const [newSecretRef, setNewSecretRef] = useState("")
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
  const secretConsentHostName = useMemo(() => {
    void hostScopeKey
    return getActiveRemoteEndpoint()?.remoteHost?.label ?? currentHostKey
  }, [currentHostKey, hostScopeKey])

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
    const name = (newSecretRef.trim() || defaultSecretRefForVariable(variable)).trim()
    const value = newSecretValue
    if (!variable || !name || !value) return
    await runHostSecretWrite(async ({ route, adminLease, host }) => {
      await host(
        setProjectSecret({ name, value, cwd: executionRoot || undefined, adminLease }, route)
      )
      setNewSecretValue("")
      setNewSecretVar("")
      setNewSecretRef("")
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
  const [isDefault, setIsDefault] = useState(false)
  /** The snapshot the working copy was loaded from; dirty is "differs from this". */
  const [baseline, setBaseline] = useState("")
  const [busy, setBusy] = useState(false)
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
    // A write that still runs belongs to the Host it was started on.
    setSecretOpBusy(false)
    setAwaitingSecretConsent(null)
    setCreateSecretOpen(false)
    setNewSecretVar("")
    setNewSecretRef("")
    setNewSecretValue("")
    setDotEnvOpen(false)
    setDotEnvText("")
  }
  useEffect(
    () => () => {
      runAbortRef.current?.abort()
    },
    []
  )
  const defaultEnvironmentId = useProjectStore(
    (state) => state.projects.find((project) => project.id === projectId)?.defaultEnvironmentId
  )
  // One read of the repository's verdict for the whole panel: the repository
  // section shows it, and the editor needs it to say what the repository
  // replaces.
  const repoConfig = useRepoWorkspaceConfig(projectId, executionRoot)

  const selectDraft = useCallback(
    (environment: ProjectEnvironment | null) => {
      // Stored rows can omit collections declared as required in the type
      // (see `hydrateProjectEnvironment`). Normalize once here so render reads
      // of `draft.actions`, `variables`, and `keyringReferences` always see
      // initialized collections instead of throwing or needing repeated guards.
      const hydrated = environment ? hydrateProjectEnvironment(structuredClone(environment)) : null
      const nextVariables = Object.entries(hydrated?.variables ?? {}).map(([name, value]) => ({
        name,
        value,
      }))
      const nextSecrets = (hydrated?.keyringReferences ?? []).map((reference) => ({
        ...reference,
      }))
      const nextDefault = Boolean(environment && environment.id === defaultEnvironmentId)
      setDraft(hydrated)
      setVariables(nextVariables)
      setSecrets(nextSecrets)
      setIsDefault(nextDefault)
      setBaseline(editorSnapshot(hydrated, nextVariables, nextSecrets, nextDefault))
      setMessage(null)
      setRunOutput(null)
    },
    [defaultEnvironmentId]
  )

  const isStored = Boolean(draft && environments.some((row) => row.id === draft.id))
  const dirty = useMemo(
    () => Boolean(draft) && editorSnapshot(draft, variables, secrets, isDefault) !== baseline,
    [baseline, draft, isDefault, secrets, variables]
  )

  /**
   * What the background reload needs to know about the editor. Kept in a ref,
   * written after each commit, so the reload effect does not re-run (and
   * re-read IndexedDB) on every keystroke.
   */
  const editorRef = useRef<{ id: string | null; dirty: boolean; stored: boolean }>({
    id: null,
    dirty: false,
    stored: false,
  })
  useEffect(() => {
    editorRef.current = { id: draft?.id ?? null, dirty, stored: isStored }
  }, [draft?.id, dirty, isStored])
  /** The props the last load ran with, to tell "the session switched" from a reload. */
  const lastLoad = useRef<{ projectId: string; selectedEnvironmentId?: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    const previous = lastLoad.current
    const sameProject = previous?.projectId === projectId
    const selectionMoved = !sameProject || previous?.selectedEnvironmentId !== selectedEnvironmentId
    lastLoad.current = { projectId, selectedEnvironmentId }
    void listProjectEnvironments(projectId)
      .then((rows) => {
        if (cancelled) return
        setEnvironments(rows)
        setLoadState({ status: "ready" })
        const editor = editorRef.current
        // A reload behind the editor (the default moved, a retry) keeps what
        // is being edited, and keeps unsaved edits outright. Only a change of
        // project, or the session choosing another environment, moves it.
        if (sameProject && !selectionMoved && editor.id) {
          // Unsaved edits, and a definition that was never saved, stay as they are.
          if (editor.dirty || !editor.stored) return
          const current = rows.find((row) => row.id === editor.id)
          if (current) {
            selectDraft(current)
            return
          }
        }
        selectDraft(rows.find((row) => row.id === selectedEnvironmentId) ?? rows[0] ?? null)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setEnvironments([])
        setLoadState({
          status: "error",
          error: cause instanceof Error ? cause.message : String(cause),
        })
      })
    return () => {
      cancelled = true
    }
    // The default id is intentionally included so the default switch follows project updates.
  }, [projectId, selectedEnvironmentId, defaultEnvironmentId, selectDraft, reloadToken])

  const load = async (preferredId = selectedEnvironmentId) => {
    const rows = await listProjectEnvironments(projectId)
    setEnvironments(rows)
    setLoadState({ status: "ready" })
    const selected = rows.find((row) => row.id === preferredId) ?? rows[0] ?? null
    selectDraft(selected)
  }

  const retryLoad = () => {
    setLoadState({ status: "loading" })
    setReloadToken((token) => token + 1)
  }

  // ------------------------------------------------------------ switching

  const applySwitch = (target: PendingSwitch) => {
    if (target.kind === "create") selectDraft(emptyEnvironment(projectId))
    else if (target.kind === "discard-new") selectDraft(environments[0] ?? null)
    else {
      const next = environments.find((row) => row.id === target.id) ?? null
      selectDraft(next)
      // Clicking a stored environment in Session Settings actually switches
      // the session's selected environment (F06).
      if (next && onSelectedEnvironmentChange) {
        void onSelectedEnvironmentChange(next.id)
      }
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

  /** The Host refused an edit: put the row and the default back as they were. */
  const putBack = async (id: string) => {
    const stored = environments.find((row) => row.id === id)
    if (stored) await putProjectEnvironment(stored)
    else await deleteProjectEnvironment(id)
    useProjectStore.getState().updateProject(projectId, { defaultEnvironmentId })
    await load(id)
  }

  const save = async () => {
    if (!draft?.name.trim()) return
    setBusy(true)
    setMessage(null)
    try {
      const stamp = Date.now()
      const { setupReuse: _draftReuse, bootstrapAgent: _draftBootstrap, ...rest } = draft
      const setupReuse = finalizeSetupReuse(draft.setupReuse)
      const next: ProjectEnvironment = {
        ...rest,
        ...(setupReuse ? { setupReuse } : {}),
        ...(draft.bootstrapAgent ? { bootstrapAgent: draft.bootstrapAgent } : {}),
        name: draft.name.trim(),
        variables: plainVariables(variables),
        keyringReferences: keyringReferences(secrets),
        updatedAt: stamp,
      }
      assertBootstrapEnvironment(next)
      const tellHost = await trackHostEnvironment(projectId)
      await putProjectEnvironment(next)
      useProjectStore.getState().updateProject(projectId, {
        defaultEnvironmentId: isDefault
          ? next.id
          : defaultEnvironmentId === next.id
            ? undefined
            : defaultEnvironmentId,
      })
      // Only rebind the session when creating a new environment or editing the
      // currently selected one; never silently rebind when saving edits to a
      // different environment (F06).
      if (!selectedEnvironmentId || selectedEnvironmentId === next.id || !isStored) {
        await onSelectedEnvironmentChange?.(next.id)
      }
      await load(next.id)
      await tellHost(() => putBack(next.id))
      setMessage({ kind: "success", text: t("saved") })
    } catch (cause) {
      setMessage({
        kind: "error",
        text: t("failure", {
          message:
            cause instanceof BootstrapAgentValidationError
              ? t(`bootstrap.validation.${cause.code}`)
              : cause instanceof Error
                ? cause.message
                : String(cause),
        }),
      })
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!draft) return
    setBusy(true)
    setMessage(null)
    try {
      const tellHost = await trackHostEnvironment(projectId)
      await deleteProjectEnvironment(draft.id)
      if (defaultEnvironmentId === draft.id) {
        useProjectStore.getState().updateProject(projectId, { defaultEnvironmentId: undefined })
      }
      if (selectedEnvironmentId === draft.id) await onSelectedEnvironmentChange?.(undefined)
      await load(undefined)
      await tellHost(() => putBack(draft.id))
      setMessage({ kind: "success", text: t("deleted") })
    } catch (cause) {
      setMessage({
        kind: "error",
        text: t("deleteFailed", {
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      })
    } finally {
      setBusy(false)
    }
  }

  const cancelExecution = () => {
    runAbortRef.current?.abort()
  }

  const execute = async (actionId?: string, bypassOnFailure = false) => {
    if (!draft) return
    const startScope = currentEnvironmentHostScopeKey()
    const controller = new AbortController()
    runAbortRef.current = controller
    setBusy(true)
    setRunningCommand(true)
    setMessage(null)
    setRunOutput(null)
    try {
      // The working copy, with the repository's approved part on top: the same
      // setup that a conversation in this folder gets.
      const { environment, verdict } = await resolveEnvironmentForRun(
        {
          environment: {
            ...draft,
            variables: plainVariables(variables),
            keyringReferences: keyringReferences(secrets),
          },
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
      const sameHost = currentEnvironmentHostScopeKey() === startScope
      if (sameHost) {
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
      // A run records its result on the stored row. Refresh the list (its
      // status dots) and, when nothing is being edited, the working copy; an
      // edited one keeps the user's edits and only the list moves.
      if (!result.bootstrapValidationCode) {
        if (editorRef.current.dirty || editorRef.current.id !== draft.id) {
          const rows = await listProjectEnvironments(projectId)
          setEnvironments(rows)
        } else {
          const rows = await listProjectEnvironments(projectId)
          setEnvironments(rows)
          setLoadState({ status: "ready" })
          const selected = rows.find((row) => row.id === draft.id) ?? rows[0] ?? null
          if (selected) {
            const hydrated = hydrateProjectEnvironment(structuredClone(selected))
            const nextVariables = Object.entries(hydrated.variables ?? {}).map(([name, value]) => ({
              name,
              value,
            }))
            const nextSecrets = (hydrated.keyringReferences ?? []).map((reference) => ({
              ...reference,
            }))
            const nextDefault = hydrated.id === defaultEnvironmentId
            setDraft(hydrated)
            setVariables(nextVariables)
            setSecrets(nextSecrets)
            setIsDefault(nextDefault)
            setBaseline(editorSnapshot(hydrated, nextVariables, nextSecrets, nextDefault))
          }
        }
      }
    } catch (cause) {
      if (currentEnvironmentHostScopeKey() === startScope) {
        setMessage({
          kind: "error",
          text: t("failure", { message: cause instanceof Error ? cause.message : String(cause) }),
        })
      }
    } finally {
      if (runAbortRef.current === controller) {
        runAbortRef.current = null
      }
      setRunningCommand(false)
      setBusy(false)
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
        ? mergeWorkspaceConfig(
            {
              ...draft,
              variables: plainVariables(variables),
              keyringReferences: keyringReferences(secrets),
            },
            applied
          )
        : null,
    [applied, draft, secrets, variables]
  )

  const storedDraft = draft ? environments.find((row) => row.id === draft.id) : undefined
  const lastRun = selectLastRunForHost(draft, currentHostKey)
  const draftLabel = draft?.name.trim() || t("unnamed")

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
        <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{t("description")}</p>
      </header>

      {/* What the repository ships, then what a worktree needs: the stronger
          statements, which the local environment is merged on top of. */}
      <div className="mb-8 grid items-start gap-x-8 gap-y-7 @3xl/environment-pane:grid-cols-2">
        <ProjectEnvironmentSection id="repo-config" title={tRepo("title")}>
          <ProjectEnvironmentRepoConfigView state={repoConfig} />
          <ProjectEnvironmentOtherRepositories projectId={projectId} />
        </ProjectEnvironmentSection>
        <ProjectEnvironmentProvisioning projectId={projectId} executionRoot={executionRoot} />
      </div>

      <div className="grid items-start gap-x-8 gap-y-7 @3xl/environment-pane:grid-cols-[14rem_minmax(0,1fr)]">
        {/* Sticky beside a long editor on a wide pane, so switching does not
            mean scrolling back up to the list. */}
        <ProjectEnvironmentSection
          id="environments"
          title={t("listTitle")}
          meta={loadState.status === "ready" ? environments.length : undefined}
          className="@3xl/environment-pane:sticky @3xl/environment-pane:top-0"
        >
          <ProjectEnvironmentList
            environments={environments}
            status={loadState.status}
            error={loadState.error}
            selectedId={draft?.id ?? null}
            unsaved={draft && !isStored ? { id: draft.id, name: draft.name } : null}
            defaultEnvironmentId={defaultEnvironmentId}
            onSelect={(id) => requestSwitch({ kind: "select", id })}
            onCreate={() => requestSwitch({ kind: "create" })}
            onRetry={retryLoad}
            disabled={busy}
          />
        </ProjectEnvironmentSection>

        {draft ? (
          <div className="min-w-0 space-y-7" data-testid="project-environment-editor">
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
                <SettingLine
                  id={`${ids}-default`}
                  label={t("default")}
                  hint={t("defaultHint")}
                  control={
                    <Checkbox
                      id={`${ids}-default`}
                      aria-describedby={`${ids}-default-hint`}
                      checked={isDefault}
                      onCheckedChange={(checked) => setIsDefault(Boolean(checked))}
                    />
                  }
                />
              </div>
              <div className="border-t pt-2.5" data-testid="project-environment-last-run">
                <p className="text-[11px] text-muted-foreground">
                  {lastRun
                    ? t("lastRun", {
                        status: t(`initStatus.${lastRun.status}`),
                        time: format.relativeTime(
                          new Date(lastRun.completedAt ?? lastRun.startedAt),
                          now
                        ),
                      })
                    : t("lastRunNever")}
                </p>
                {lastRun?.status === "failed" && lastRun.error ? (
                  <p className="mt-1 break-words font-mono text-[11px] text-destructive">
                    {lastRun.error}
                  </p>
                ) : null}
                {(lastRun?.notices ?? [])
                  .filter((notice) => t.has(`initNotice.${notice}`))
                  .map((notice) => (
                    <p
                      key={notice}
                      className="mt-1 text-[11px] text-amber-700 dark:text-amber-400"
                      data-testid={`project-environment-notice-${notice}`}
                    >
                      {t(`initNotice.${notice}`)}
                    </p>
                  ))}
              </div>
            </ProjectEnvironmentSection>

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
            </ProjectEnvironmentSection>

            <ProjectEnvironmentSection id="bootstrap" title={tBootstrap("title")}>
              <ProjectEnvironmentBootstrap
                value={draft.bootstrapAgent}
                onChange={(bootstrapAgent) => setDraft({ ...draft, bootstrapAgent })}
                onApplyRecipe={({ bootstrapAgent, setupScript }) =>
                  setDraft({ ...draft, bootstrapAgent, setupScript })
                }
                ids={`${ids}-bootstrap`}
              />
            </ProjectEnvironmentSection>

            <ProjectEnvironmentSection
              id="variables"
              title={t("variables")}
              description={t("plainWarning")}
              meta={variables.length || undefined}
            >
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
                        <span>{t("secretActions.plainSecretHint", { name: row.name.trim() })}</span>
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
            </ProjectEnvironmentSection>

            <ProjectEnvironmentSection
              id="secrets"
              title={t("secrets")}
              meta={secrets.length || undefined}
            >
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
                            itemIndex === index ? { ...item, keyringRef: event.target.value } : item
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
                <Alert className="mt-2" data-testid="project-secret-consent">
                  <ShieldAlertIcon className="size-4" />
                  <AlertTitle>{tConsent("title", { host: secretConsentHostName })}</AlertTitle>
                  <AlertDescription className="space-y-2">
                    <p>
                      {secretLease.awaitingConsent?.code
                        ? tConsent("body", { host: secretConsentHostName })
                        : tConsent("bodyNoCode", { host: secretConsentHostName })}
                    </p>
                    {secretLease.awaitingConsent?.code ? (
                      <code className="block w-fit rounded bg-muted px-2 py-1 font-mono text-base tracking-widest">
                        {secretLease.awaitingConsent.code}
                      </code>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={secretLease.requesting || secretOpBusy}
                      onClick={() => void awaitingSecretConsent.run()}
                      data-testid="project-secret-consent-continue"
                    >
                      {tConsent("continue")}
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : null}
              <div
                className={cn("flex flex-wrap items-center gap-1.5", secrets.length > 0 && "mt-2")}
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
                  <span className="text-muted-foreground">{t("secretActions.bindExisting")}:</span>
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
                          if (granted && !secrets.some((r) => r.keyringRef.trim() === entry.name)) {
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
                      onChange={(event) => {
                        const nextVar = event.target.value
                        setNewSecretVar(nextVar)
                        if (!newSecretRef) setNewSecretRef(defaultSecretRefForVariable(nextVar))
                      }}
                    />
                    <Input
                      value={newSecretRef}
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
                              actions: draft.actions.filter((_, itemIndex) => itemIndex !== index),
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

            {/* Its own save, and it writes only `runtime`: the stored row is
                what it starts from, so it cannot publish the unsaved edits
                above, and the draft is told the new selection so a later save
                here does not write the old one back. Only a host that runs the
                sandbox pool can act on a selection (ADR-0182), so anywhere
                else the gate says why instead of offering one. */}
            <ProjectEnvironmentSection
              id="runtime"
              title={tRuntime("title")}
              description={tRuntime("description")}
              meta={tRuntime("savedSeparately")}
            >
              <CapabilityGate capability="sandbox-pool" explain>
                <ProjectEnvironmentRuntime
                  key={storedDraft?.id ?? "none"}
                  projectId={projectId}
                  executionRoot={executionRoot}
                  environment={storedDraft}
                  onRuntimeSaved={(runtime) => {
                    const apply = <T extends ProjectEnvironment>(row: T): T => {
                      const { runtime: _previous, ...rest } = row
                      return (runtime ? { ...rest, runtime } : rest) as T
                    }
                    setEnvironments((rows) =>
                      rows.map((row) => (row.id === draft.id ? apply(row) : row))
                    )
                    setDraft((current) =>
                      current && current.id === draft.id ? apply(current) : current
                    )
                  }}
                />
              </CapabilityGate>
            </ProjectEnvironmentSection>

            {/* A rule of the runs, not a verb: it sits with the form rather
                than taking a line of the bar on every screen. */}
            <p className="text-[11px] text-muted-foreground">{t("scheduledNoBypass")}</p>

            {/*
              The editor's verbs, kept at the bottom of the scroll while the
              form is on screen. Status and dirty state lead, so what the
              buttons will act on is said beside them. On a narrow pane the
              secondary verbs give up their words (keeping their names for
              assistive tech) so the bar stays two short lines instead of
              wrapping to four over the form it serves.
            */}
            <div
              className="sticky bottom-0 z-10 -mx-1 border-t bg-background px-1 pt-2 pb-2.5"
              data-testid="project-environment-actions"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <div className="min-w-0 basis-full @2xl/environment-pane:flex-1 @2xl/environment-pane:basis-0">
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
                  ) : !isStored ? (
                    <p
                      className="truncate text-xs text-muted-foreground"
                      data-testid="project-environment-unsaved"
                    >
                      {draft.name.trim() ? t("newUnsaved") : t("nameRequired")}
                    </p>
                  ) : dirty ? (
                    <p
                      className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400"
                      data-testid="project-environment-unsaved"
                    >
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
                      {t("unsaved")}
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
                    {lastRun?.status === "failed" ? (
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
                      {lastRun?.status === "failed" ? t("retry") : t("runSetup")}
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy || !draft.name.trim()}
                      onClick={() => void save()}
                    >
                      {t("save")}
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
          </div>
        ) : loadState.status === "ready" && (environments.length > 0 || message) ? (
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
                void remove()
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
