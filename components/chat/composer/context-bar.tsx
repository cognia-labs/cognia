"use client"

/**
 * Context bar — the fused strip on the welcome composer's top edge.
 *
 * Variant D of the exploration, kept: every visible token IS its control,
 * no expand step. The sentence reads left to right as the execution context
 * a new conversation gets:
 *
 *   workspace     the active workspace                 (left, then "›")
 *   environment   ProjectEnvironment definition       (left)
 *   repository    workspace root + local checkout      (left)
 *   worktree      off | auto-named | manually named    (left)
 *
 * IM notify is a flag on the new conversation, not part of where it runs: it
 * lives in the welcome composer's More menu (`ImNotifyControl`, ADR-0270 §6).
 *
 * The workspace token only names the active workspace (ADR-0270 §6): a chat
 * belongs to it, and switching workspaces is the rail's job, not a side door
 * on the composer. It leads because everything after the "›" lives inside
 * it — on the web the rail shows only an initial, so this is where the name
 * is read.
 *
 * Every pick here is part of the new-conversation draft and moves nothing:
 *   • env/root/location/base/name feed `useNewChatExecution` → session
 *     `create()` args (`environmentId`, `rootId`, `executionLocation`,
 *     `executionBase`, `worktreeName`).
 *   • the branch list (local mode, git bridge present) records
 *     `checkoutBranch`; the checkout switches when the first message is sent
 *     (`useDraftCheckout`), never on the click.
 */

import { Surface } from "@/components/surface/surface"
import { WebSessionStatus } from "@/components/shell/web-status"
import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckIcon,
  ChevronRightIcon,
  FolderIcon,
  GitBranchIcon,
  LaptopIcon,
  LayersIcon,
} from "lucide-react"

import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { GitRefSelect } from "@/components/source-control/git-ref-select"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { listProjectEnvironments } from "@/lib/db/project-environments"
import { gitBranches, gitRefs } from "@/lib/git/commands"
import { primaryRootOf } from "@/lib/workspace/roots"
import { useLocalCheckoutPeers } from "@/hooks/chat/use-local-checkout-peers"
import { cn } from "@/lib/utils"
import type { GitBranch, GitRef } from "@cognia/plugin-contract/types/git/index"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"
import type { SessionWorkspaceBaseSpec } from "@cognia/plugin-contract/types/execution-context"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"

const NO_BRANCHES: GitBranch[] = []
const NO_REFS: GitRef[] = []
const NO_ENVS: ProjectEnvironment[] = []

// ---------------------------------------------------------------------------

interface ContextBarModel {
  /** Local (non-remote) branch names; empty without a git bridge. */
  localBranches: string[]
  /** The branch the checkout is on now; null when detached or unknown. */
  currentBranch: string | null
  /** All refs for the worktree gitRef base picker. */
  refs: GitRef[]
  /** Enabled ProjectEnvironment definitions of the active workspace. */
  environments: ProjectEnvironment[]
  /** Conversations with a turn running directly in the selected checkout. */
  localPeers: number
}

function useContextBarData(
  project: Project | undefined,
  /** Path of the root the selection currently points at. */
  selectedRootPath: string | undefined
): ContextBarModel {
  // Fetched data is keyed by the owner it belongs to — a root/project switch
  // never flashes the previous owner's entries while the refetch is in flight.
  const [rootData, setRootData] = useState<{
    path: string
    branches: GitBranch[]
    refs: GitRef[]
  } | null>(null)
  const [envData, setEnvData] = useState<{
    projectId: string
    list: ProjectEnvironment[]
  } | null>(null)

  useEffect(() => {
    if (!selectedRootPath) return
    let alive = true
    void Promise.all([gitBranches(selectedRootPath), gitRefs(selectedRootPath)]).then(
      ([branchList, refList]) => {
        if (alive) setRootData({ path: selectedRootPath, branches: branchList, refs: refList })
      },
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [selectedRootPath])

  const projectId = project?.id
  useEffect(() => {
    if (!projectId) return
    let alive = true
    void listProjectEnvironments(projectId).then(
      (list) => {
        if (alive)
          setEnvData({
            projectId,
            list: list.filter((env) => env.isEnabled !== false),
          })
      },
      () => {
        if (alive) setEnvData({ projectId, list: [] })
      }
    )
    return () => {
      alive = false
    }
  }, [projectId])

  const branches =
    rootData !== null && rootData.path === selectedRootPath ? rootData.branches : NO_BRANCHES
  const refs = rootData !== null && rootData.path === selectedRootPath ? rootData.refs : NO_REFS
  const environments = envData !== null && envData.projectId === projectId ? envData.list : NO_ENVS

  const localBranches = useMemo(
    () => branches.filter((b) => !b.isRemote).map((b) => b.name),
    [branches]
  )
  const currentBranch = branches.find((b) => b.isCurrent)?.name ?? null

  const localPeers = useLocalCheckoutPeers(selectedRootPath)

  return {
    localBranches,
    currentBranch,
    refs,
    environments,
    localPeers,
  }
}

// ---------------------------------------------------------------------------
// Shared controls
// ---------------------------------------------------------------------------

/** Chip-quiet trigger for the Selects: no border, muted text, hover fill. */
const CHIP_TRIGGER =
  "h-7 w-auto min-w-0 gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-normal text-muted-foreground shadow-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-1 dark:bg-transparent dark:hover:bg-muted/60 [&_svg]:size-3.5"

type Translate = (key: string, values?: Record<string, string | number | Date>) => string

interface ControlProps {
  model: ContextBarModel
  project: Project
  execution: NewChatExecutionSelection
  onExecutionChange: (value: NewChatExecutionSelection) => void
  t: Translate
  tExec: Translate
}

/** A worktree name is a Git branch name — same ruleset the host enforces. */
function validateWorktreeName(name: string): boolean {
  if (!name || name.startsWith("-")) return false
  return !(
    /[\x00-\x20]/.test(name) ||
    name.includes("..") ||
    name.includes("~") ||
    name.includes("^") ||
    name.includes(":") ||
    name.includes("?") ||
    name.includes("*") ||
    name.includes("[") ||
    name.includes("\\") ||
    name.endsWith("/") ||
    name.endsWith(".lock")
  )
}

// ---------------------------------------------------------------------------
// Environment — the ProjectEnvironment the chat runs under.
// ---------------------------------------------------------------------------

const ENV_DEFAULT = "__default__"
const ENV_NONE = "__none__"

function EnvSelect({ model, project, execution, onExecutionChange, t }: ControlProps) {
  const value =
    execution.environmentId === undefined
      ? ENV_DEFAULT
      : execution.environmentId === ""
        ? ENV_NONE
        : execution.environmentId
  const defaultEnv = model.environments.find((env) => env.id === project.defaultEnvironmentId)
  return (
    <Select
      value={value}
      onValueChange={(next) =>
        onExecutionChange({
          ...execution,
          environmentId: next === ENV_DEFAULT ? undefined : next === ENV_NONE ? "" : next,
        })
      }
    >
      <SelectTrigger
        size="sm"
        className={cn(CHIP_TRIGGER, "max-w-[11rem]")}
        aria-label={t("envLabel")}
        data-testid="ctxbar-env"
      >
        <LaptopIcon aria-hidden className="size-3.5 shrink-0" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start">
        <SelectItem value={ENV_DEFAULT}>
          {defaultEnv ? t("envDefaultNamed", { name: defaultEnv.name }) : t("envDefault")}
        </SelectItem>
        <SelectItem value={ENV_NONE}>{t("envNone")}</SelectItem>
        {model.environments.map((env) => (
          <SelectItem key={env.id} value={env.id}>
            {env.name}
          </SelectItem>
        ))}
        {/* A pick whose environment was since deleted or disabled is still the
            selection — show the stale id (unselectable) rather than rendering
            the token as a blank or a phantom. */}
        {value !== ENV_DEFAULT &&
        value !== ENV_NONE &&
        !model.environments.some((env) => env.id === value) ? (
          <SelectItem value={value} disabled>
            {value}
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}

// ---------------------------------------------------------------------------
// Repository — which workspace root, and (in local mode) which branch the
// checkout should be on when the conversation starts.
// ---------------------------------------------------------------------------

function RepoControl({ model, project, execution, onExecutionChange, t }: ControlProps) {
  const roots = project.roots
  const selectedRoot = roots.find((root) => root.id === execution.rootId) ?? primaryRootOf(project)
  const label = selectedRoot?.label ?? selectedRoot?.path.split("/").filter(Boolean).pop() ?? "—"
  // Branches are listed only where a pick can be honoured: local mode, with
  // a git bridge that answered (no bridge → no branches → no list).
  const showBranches = execution.location === "local" && model.localBranches.length > 0
  // A pick that matches where the checkout already is needs no switch.
  const pendingBranch =
    showBranches &&
    execution.checkoutBranch !== undefined &&
    execution.checkoutBranch !== model.currentBranch
      ? execution.checkoutBranch
      : null
  const startBranch = execution.checkoutBranch ?? model.currentBranch
  const pickBranch = (name: string) => {
    const { checkoutBranch: _drop, ...rest } = execution
    onExecutionChange(name === model.currentBranch ? rest : { ...rest, checkoutBranch: name })
  }
  // A single root with no branch to pick has nothing to choose — the token
  // degrades to a passive label rather than opening an empty popover.
  if (roots.length <= 1 && !showBranches) {
    return (
      <span
        className="flex h-7 max-w-[12rem] items-center gap-1.5 px-2 text-xs text-muted-foreground/70"
        data-testid="ctxbar-repo"
      >
        <FolderIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </span>
    )
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(CHIP_TRIGGER, "inline-flex max-w-[12rem] items-center")}
          aria-label={t("repoLabel")}
          data-testid="ctxbar-repo"
        >
          <FolderIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{label}</span>
          {pendingBranch !== null ? (
            <span
              className="flex min-w-0 items-center gap-1 text-foreground"
              data-testid="ctxbar-pending-branch"
            >
              <GitBranchIcon aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{pendingBranch}</span>
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64" data-testid="ctxbar-repo-panel">
        {roots.length > 1 ? (
          <div className="flex flex-col gap-0.5" role="radiogroup" aria-label={t("repoLabel")}>
            {roots.map((root) => {
              const active = root.id === selectedRoot?.id
              return (
                <button
                  key={root.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    // A branch picked in one root means nothing in another.
                    const { checkoutBranch: _drop, ...rest } = execution
                    onExecutionChange({
                      ...rest,
                      rootId: root.id === primaryRootOf(project)?.id ? undefined : root.id,
                    })
                  }}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/70"
                >
                  <CheckIcon
                    aria-hidden
                    className={cn("size-3.5 shrink-0", active ? "opacity-100" : "opacity-0")}
                  />
                  <span className="truncate">
                    {root.label ?? root.path.split("/").filter(Boolean).pop()}
                  </span>
                </button>
              )
            })}
          </div>
        ) : null}
        {showBranches ? (
          <div
            className={cn("flex flex-col gap-0.5", roots.length > 1 && "mt-2 border-t pt-2")}
            role="radiogroup"
            aria-label={t("branch")}
            data-testid="ctxbar-branch-list"
          >
            <span className="px-2 pb-0.5 text-[11px] text-muted-foreground">{t("branch")}</span>
            {model.localBranches.map((name) => {
              const active = name === startBranch
              return (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => pickBranch(name)}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/70"
                >
                  <CheckIcon
                    aria-hidden
                    className={cn("size-3.5 shrink-0", active ? "opacity-100" : "opacity-0")}
                  />
                  <span className="truncate">{name}</span>
                  {name === model.currentBranch ? (
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                      {t("currentTag")}
                    </span>
                  ) : null}
                </button>
              )
            })}
            {pendingBranch !== null ? (
              <p className="px-2 pt-1 text-[11px] leading-relaxed text-muted-foreground/80">
                {t("branchOnSend")}
              </p>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

// ---------------------------------------------------------------------------
// Worktree — off | auto-named | manually named, plus the base it starts from.
// ---------------------------------------------------------------------------

type WorktreeMode = "off" | "auto" | "manual"

function worktreeModeOf(execution: NewChatExecutionSelection): WorktreeMode {
  if (execution.location !== "managedWorktree") return "off"
  return execution.worktreeName !== undefined ? "manual" : "auto"
}

function WorktreeControl(props: ControlProps) {
  const { model, execution, onExecutionChange, tExec } = props
  const mode = worktreeModeOf(execution)
  const draft = execution.worktreeName ?? ""
  const nameProblem =
    mode === "manual" && draft.trim() !== "" && !validateWorktreeName(draft.trim())
      ? "invalid"
      : mode === "manual" && draft.trim() !== "" && model.localBranches.includes(draft.trim())
        ? "taken"
        : null

  const setMode = (next: WorktreeMode) => {
    if (next === "off") {
      const { worktreeName: _drop, ...rest } = execution
      onExecutionChange({ ...rest, location: "local" })
    } else if (next === "auto") {
      const { worktreeName: _drop, ...rest } = execution
      onExecutionChange({ ...rest, location: "managedWorktree" })
    } else {
      onExecutionChange({ ...execution, location: "managedWorktree", worktreeName: draft })
    }
  }

  const setBaseKind = (kind: SessionWorkspaceBaseSpec["kind"]) => {
    switch (kind) {
      case "workingState":
      case "localHead":
      case "remoteDefault":
        onExecutionChange({ ...execution, base: { kind } })
        break
      case "gitRef":
        onExecutionChange({
          ...execution,
          base: { kind, gitRef: model.refs[0]?.name ?? "HEAD" },
        })
        break
      case "pullRequest":
        onExecutionChange({
          ...execution,
          base: { kind, provider: "github", repo: "", number: 1 },
        })
        break
    }
  }

  const triggerLabel =
    mode === "off"
      ? tExec("worktreeOff")
      : mode === "auto"
        ? tExec("worktreeAuto")
        : draft.trim() || tExec("worktreeManual")
  // Another agent already editing this checkout: a worktree keeps the two apart.
  const sharedCheckout =
    mode === "off" && model.localPeers > 0
      ? tExec("worktreeSharedCheckout", { count: model.localPeers })
      : null

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            CHIP_TRIGGER,
            "inline-flex max-w-[12rem] items-center",
            mode !== "off" && "text-foreground"
          )}
          aria-label={tExec("worktree")}
          data-testid="ctxbar-worktree"
        >
          <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{triggerLabel}</span>
          {sharedCheckout ? (
            <>
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-amber-500"
                data-testid="ctxbar-worktree-shared"
              />
              <span className="sr-only">{sharedCheckout}</span>
            </>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72" data-testid="ctxbar-worktree-panel">
        <div className="flex flex-col gap-0.5" role="radiogroup" aria-label={tExec("worktree")}>
          {(
            [
              ["off", tExec("worktreeOff"), tExec("worktreeOffHint")],
              ["auto", tExec("worktreeAuto"), tExec("worktreeAutoHint")],
              ["manual", tExec("worktreeManual"), tExec("worktreeManualHint")],
            ] as const
          ).map(([value, label, hint]) => {
            const active = mode === value
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`ctxbar-worktree-${value}`}
                onClick={() => setMode(value)}
                className="flex items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/70"
              >
                <CheckIcon
                  aria-hidden
                  className={cn("mt-0.5 size-3.5 shrink-0", active ? "opacity-100" : "opacity-0")}
                />
                <span className="flex flex-col">
                  <span className="text-xs">{label}</span>
                  <span className="text-[11px] text-muted-foreground">{hint}</span>
                </span>
              </button>
            )
          })}
        </div>
        {sharedCheckout ? (
          <p
            className="mt-2 border-t px-1 pt-2 text-[11px] text-amber-700 dark:text-amber-400"
            data-testid="ctxbar-worktree-shared-hint"
          >
            {sharedCheckout}
          </p>
        ) : null}
        {mode === "manual" ? (
          <div className="mt-2 flex flex-col gap-1 border-t pt-2">
            <Input
              value={draft}
              onChange={(event) =>
                onExecutionChange({ ...execution, worktreeName: event.target.value })
              }
              aria-label={tExec("worktreeNameLabel")}
              placeholder={tExec("worktreeNamePlaceholder")}
              data-testid="ctxbar-worktree-name"
              className="h-8 text-xs"
            />
            {nameProblem === "invalid" ? (
              <p className="px-1 text-[11px] text-destructive">{tExec("worktreeNameInvalid")}</p>
            ) : null}
            {nameProblem === "taken" ? (
              <p className="px-1 text-[11px] text-destructive">{tExec("worktreeNameTaken")}</p>
            ) : null}
          </div>
        ) : null}
        {mode !== "off" ? (
          <div className="mt-2 flex flex-col gap-2 border-t pt-2">
            <span className="px-1 text-[11px] text-muted-foreground">{tExec("baseLabel")}</span>
            <Select value={execution.base.kind} onValueChange={setBaseKind}>
              <SelectTrigger
                size="sm"
                className="h-8 w-full text-xs"
                aria-label={tExec("baseLabel")}
                data-testid="ctxbar-base"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                <SelectItem value="workingState">{tExec("bases.workingState")}</SelectItem>
                <SelectItem value="localHead">{tExec("bases.localHead")}</SelectItem>
                <SelectItem value="remoteDefault">{tExec("bases.remoteDefault")}</SelectItem>
                <SelectItem value="gitRef">{tExec("bases.gitRef")}</SelectItem>
                <SelectItem value="pullRequest">{tExec("bases.pullRequest")}</SelectItem>
              </SelectContent>
            </Select>
            {execution.base.kind === "gitRef" ? (
              <GitRefSelect
                refs={model.refs}
                value={execution.base.gitRef}
                onValueChange={(gitRef) =>
                  onExecutionChange({ ...execution, base: { kind: "gitRef", gitRef } })
                }
                placeholder={tExec("gitRefPlaceholder")}
                ariaLabel={tExec("gitRefLabel")}
                testId="ctxbar-gitref"
                className="h-8 w-full text-xs"
              />
            ) : null}
            {execution.base.kind === "pullRequest" ? (
              <PrBaseEditor
                base={execution.base}
                onChange={(base) => onExecutionChange({ ...execution, base })}
                tExec={tExec}
              />
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

function PrBaseEditor({
  base,
  onChange,
  tExec,
}: {
  base: Extract<SessionWorkspaceBaseSpec, { kind: "pullRequest" }>
  onChange: (base: SessionWorkspaceBaseSpec) => void
  tExec: Translate
}) {
  return (
    <div className="flex flex-col gap-2">
      <Input
        value={base.repo}
        onChange={(e) => onChange({ ...base, repo: e.target.value })}
        aria-label={tExec("repositoryLabel")}
        placeholder={tExec("repositoryPlaceholder")}
        className="h-8 text-xs"
      />
      <Input
        type="number"
        min={1}
        value={base.number}
        onChange={(e) => {
          const number = e.currentTarget.valueAsNumber
          if (Number.isInteger(number) && number > 0) onChange({ ...base, number })
        }}
        aria-label={tExec("pullRequestNumberLabel")}
        className="h-8 w-24 text-xs"
      />
    </div>
  )
}

// ---------------------------------------------------------------------------

export interface ContextBarProps {
  execution: NewChatExecutionSelection
  onExecutionChange: (value: NewChatExecutionSelection) => void
  /** The active workspace; absent or rootless renders the open-folder hint. */
  project?: Project
}

export function ContextBar({ execution, onExecutionChange, project }: ContextBarProps) {
  const t = useTranslations("chat.empty.contextBar")
  const tExec = useTranslations("chat.empty.execution")
  const tWorkspace = useTranslations("workspace")

  const selectedRoot = project
    ? (project.roots.find((root) => root.id === execution.rootId) ?? primaryRootOf(project))
    : undefined
  const model = useContextBarData(project, selectedRoot?.path)

  const shared: ControlProps | null =
    project && selectedRoot ? { model, project, execution, onExecutionChange, t, tExec } : null

  return (
    <>
      {/* The strip IS the card's top edge — scoped repairs make the two read
          as one surface (scope hook lives on the hero slot's container):
          1. the card's own top corners square off, or their radius peeks out
             as a notch at the seam;
          2. the card's top padding drops out — the strip provides that
             breathing room, so without this a dead band sits under the seam;
          3. the chip row under the seam hides when it holds nothing but
             display:none a11y live-regions — the stock `:empty` check misses
             them and leaves a stray ~8px row;
          4. the card draws no border, only the composer's ring (a box-shadow),
             so the strip draws the same ring on its top and sides as inset
             shadows and shares the card's fill — one surface, no seam line. On
             focus-within the strip's ring deepens with the card's and grows
             the same soft halo outward (offset shadows, never down into the
             card), or the fused unit looks half-lit. */}
      <style>{`
[data-ctxbar-scope]:has([data-ctxbar-fused]) [data-composer-skin]{border-top-left-radius:0;border-top-right-radius:0;padding-top:0}
[data-ctxbar-scope]:has([data-ctxbar-fused]) [data-composer-skin]>[class*="self-start"]:not(:has([data-chip-flow]>:not([id^="Dnd"]))){display:none}
[data-ctxbar-fused]{--ctxbar-edge:color-mix(in oklab,var(--foreground) 7%,transparent);box-shadow:inset 0 1px 0 var(--ctxbar-edge),inset 1px 0 0 var(--ctxbar-edge),inset -1px 0 0 var(--ctxbar-edge)}
[data-ctxbar-scope]:focus-within [data-ctxbar-fused]{--ctxbar-edge:color-mix(in oklab,var(--foreground) 16%,transparent);--ctxbar-halo:color-mix(in oklab,var(--foreground) 5%,transparent);box-shadow:inset 0 1px 0 var(--ctxbar-edge),inset 1px 0 0 var(--ctxbar-edge),inset -1px 0 0 var(--ctxbar-edge),0 -4px 0 0 var(--ctxbar-halo),-4px 0 0 0 var(--ctxbar-halo),4px 0 0 0 var(--ctxbar-halo)}
`}</style>
      <Surface
        data-testid="context-bar"
        data-ctxbar-fused
        data-tonality="translucent"
        className="relative z-10 -mb-px flex h-9 items-center gap-0.5 rounded-t-2xl bg-card/80 px-1.5 transition-[box-shadow] duration-200 ease-[cubic-bezier(.215,.61,.355,1)]"
      >
        <span
          className="flex h-7 max-w-[11rem] min-w-0 shrink items-center gap-1.5 px-2 text-xs text-muted-foreground"
          title={project?.name ?? tWorkspace("switcher.none")}
          data-testid="ctxbar-workspace"
        >
          {/* A plain glyph like the strip's other tokens (folder, branch),
              and a different one from the folder token right after it. */}
          <LayersIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate font-medium">
            {project?.name ?? tWorkspace("switcher.none")}
          </span>
        </span>
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/40" />
        {/* A rootless workspace has no checkout for the pickers to act on —
            offer the door to open one rather than dead controls. */}
        {shared ? (
          <>
            {/* Rendered whenever there is something to pick — OR a pick that
                no longer resolves (its env was deleted/disabled), so the stale
                choice stays visible and correctable rather than hiding the
                token while the stale id still rides into session creation. */}
            {model.environments.length > 0 ||
            (execution.environmentId !== undefined && execution.environmentId !== "") ? (
              <>
                <EnvSelect {...shared} />
                <span aria-hidden className="shrink-0 text-muted-foreground/40">
                  ·
                </span>
              </>
            ) : null}
            <RepoControl {...shared} />
            <span aria-hidden className="shrink-0 text-muted-foreground/40">
              ·
            </span>
            <WorktreeControl {...shared} />
          </>
        ) : (
          <>
            {/* Folder first, worktree second — the same order as the
                repository · worktree sentence once a checkout exists: the
                worktree is cut FROM the folder, so it reads after it. The
                pickers need a checkout, so the folder token is the door. */}
            <button
              type="button"
              onClick={() => requestWorkspaceDialog("openFolder")}
              data-testid="ctxbar-open-folder"
              className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
            >
              <FolderIcon aria-hidden className="size-3.5 shrink-0" />
              {tWorkspace("switcher.openFolder")}
            </button>
            <span aria-hidden className="shrink-0 text-muted-foreground/40">
              ·
            </span>
            <span
              className="flex h-7 items-center gap-1.5 px-2 text-xs text-muted-foreground/70"
              data-testid="ctxbar-managed-hint"
            >
              <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
              {tExec("worktree")}
            </span>
          </>
        )}
        <WebSessionStatus host="context" />
      </Surface>
    </>
  )
}
