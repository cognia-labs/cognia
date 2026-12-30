"use client"

import { builtEnvironmentDeclaration } from "@/lib/project-environment/devcontainer"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import {
  declarationReader,
  environmentApprovalApprove,
  environmentBuildStart,
  environmentBuildGet,
  environmentBuildCancel,
  environmentPortsList,
  type EnvironmentRuntimePort,
  type EnvironmentBuildStatus,
  fetchEnvironmentApprovals,
  environmentApprovalRevoke,
  environmentDeclarationRead,
  environmentDriverStatus,
  environmentEgressGrantCreate,
  environmentImageInspect,
  fetchEnvironmentCatalog,
  isPoolDisabled,
  type ApprovalRecord,
  type DeclarationReadResult,
  type DriverStatus,
} from "@/lib/project-environment/environment-client"
import { declarationRuntimeFieldsDigest } from "@/lib/project-environment/environment-spec-digest"
import {
  captureEnvironmentHostRoute,
  currentEnvironmentHostScopeKey,
  ExecutionRouteChangedError,
  subscribeEnvironmentHostChange,
  type EnvironmentHostRoute,
} from "@/lib/project-environment/host-route"
import { isTauri } from "@/lib/tauri"
import { openExternal } from "@/lib/tauri/opener"
import { getActiveRemoteEndpoint } from "@/lib/tauri/transport-routing"
import {
  ensureRemotePortRelay,
  ensureLocalPortRelay,
  stopRemotePortRelay,
} from "@/lib/codeserver/remote-relay"
import { canonicalImageReference } from "@/lib/project-environment/image-reference"
import {
  readEnvironmentDeclaration,
  type EnvironmentDeclarationVerdict,
} from "@/lib/project-environment/read-environment-declaration"
import {
  defaultRunEnvironmentSources,
  type RunEnvironmentRequest,
  type RunEnvironmentSources,
} from "@/lib/sandbox/run-environment"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import { useProjectStore } from "@/stores/project/project-store"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type { ProjectRuntimeSelection } from "@cognia/plugin-contract/types/project-environment"

/**
 * What the current Host offers a workspace's runs, and what the workspace's
 * repository asks for (ADR-0182): the image catalog, the drivers, the declared
 * environment with its approval and build, and the ports its containers open.
 *
 * What a run would do with all of it is the Host's own answer
 * (`use-environment-forecast.ts`).
 */
export interface ProjectRuntimeEnvironmentState {
  loading: boolean
  /** The deployment switch. False: the panel says so and offers nothing. */
  poolEnabled: boolean
  catalog?: EnvironmentCatalogView
  /** Absent when the Host has no driver to ask, e.g. a browser with no companion. */
  driver?: DriverStatus
  /** The declaration files the Host found, unparsed. */
  files?: DeclarationReadResult
  /** The parsed verdict for the file the environment uses. */
  declaration: EnvironmentDeclarationVerdict
  approvals: ApprovalRecord[]
  /** A refusal the panel itself hit, already localized by the Host. */
  error?: string
  busy: boolean
  /** The build of the declaration as it reads now. */
  build?: EnvironmentBuildStatus
  ports?: EnvironmentRuntimePort[]
  openedPorts?: Record<string, string>
  portsAvailable: boolean
}

export interface UseProjectRuntimeEnvironmentInput {
  projectId: string
  executionRoot: string
  project: RunEnvironmentRequest["project"]
  /** False while there is no Host to ask. */
  enabled?: boolean
  /** The image the environment chose, also while that is being edited. */
  source?: ProjectRuntimeSelection["source"]
}

export interface ProjectRuntimeEnvironmentActions {
  /** Approve the declaration exactly as it reads now. */
  approve(): Promise<void>
  buildEnvironment(): Promise<void>
  cancelBuild(): Promise<void>
  openPort(port: EnvironmentRuntimePort): Promise<void>
  closePort(path: string): Promise<void>
  revoke(approvalId: string): Promise<void>
  grantEgress(tier: "off" | "allowlist" | "on", domains: string[]): Promise<void>
  reload(): Promise<void>
}

/** A build started from here, and the Host it runs on. */
interface BuildOwner {
  projectId: string
  jobId?: string
  starting?: boolean
  route?: EnvironmentHostRoute
}

function cancelAndReleaseBuildOwner(owner: BuildOwner): void {
  const { jobId, route } = owner
  owner.jobId = undefined
  owner.route = undefined
  if (!jobId) {
    route?.release()
    return
  }
  // If a paired client switched away from the Host that started this build,
  // its single transport now points at Host B — never send Host A's cancel there.
  if (route && !route.reachableAfterSwitch && !route.isCurrent()) {
    route.release()
    return
  }
  const pinnedTransport = route && !route.isCurrent() ? route.transport : undefined
  const cancelCall = pinnedTransport
    ? environmentBuildCancel(owner.projectId, jobId, pinnedTransport)
    : environmentBuildCancel(owner.projectId, jobId)
  void cancelCall
    .catch(() => undefined)
    .finally(() => {
      route?.release()
    })
}

export function useProjectRuntimeEnvironment(
  input: UseProjectRuntimeEnvironmentInput,
  sources?: RunEnvironmentSources
): ProjectRuntimeEnvironmentState & ProjectRuntimeEnvironmentActions {
  const { projectId, executionRoot, enabled = true, source = FOLLOWS_HOST.source } = input
  const chosenPath = source.kind === "devcontainer" ? source.path : undefined
  // Reactive Host scope key: switching desktop remote Hosts or paired
  // runtime targets invalidates Host-owned state and reloads against the new Host.
  const hostScopeKey = useSyncExternalStore(
    subscribeEnvironmentHostChange,
    currentEnvironmentHostScopeKey,
    () => "local"
  )
  const hostScopeRef = useRef(hostScopeKey)
  hostScopeRef.current = hostScopeKey
  const loadedHostScopeRef = useRef<string | null>(null)
  // Read when a callback runs, so it acts on the project's roots as they are
  // then, not as they were in the render that created it.
  const inputRef = useRef(input)
  inputRef.current = input
  const sourcesRef = useRef<RunEnvironmentSources>(sources ?? defaultRunEnvironmentSources())
  if (sources) sourcesRef.current = sources

  const [state, setState] = useState<Omit<ProjectRuntimeEnvironmentState, "build">>({
    loading: true,
    poolEnabled: false,
    approvals: [],
    declaration: { kind: "absent" },
    busy: false,
    portsAvailable: isTauri(),
  })

  const portOwners = useRef(new Map<string, string>())
  const portEpoch = useRef(0)
  useEffect(
    () => () => {
      portEpoch.current += 1
      for (const id of portOwners.current.values())
        void stopRemotePortRelay(id).catch(() => undefined)
      portOwners.current.clear()
    },
    [projectId, executionRoot, hostScopeKey]
  )

  // Both by declaration digest, which covers the file's path: what is built
  // from one Dev Container is never shown or approved for another.
  const buildOwners = useRef(new Map<string, BuildOwner>())
  const [builds, setBuilds] = useState<
    Readonly<Record<string, EnvironmentBuildStatus | undefined>>
  >({})
  const showBuild = useCallback(
    (digest: string, build: EnvironmentBuildStatus | undefined) =>
      setBuilds((prev) => ({ ...prev, [digest]: build })),
    []
  )
  useEffect(
    () => () => {
      const owners = buildOwners.current
      buildOwners.current = new Map()
      setBuilds({})
      for (const owner of owners.values()) {
        // If `environmentBuildStart` has not resolved yet, leave `owner.route`
        // intact so the resolving promise can cancel the returned `jobId` on its
        // original Host before releasing the retained transport.
        if (!owner.starting) cancelAndReleaseBuildOwner(owner)
      }
    },
    [projectId, executionRoot, hostScopeKey]
  )

  const reloadEpoch = useRef(0)
  const reload = useCallback(async () => {
    const epoch = ++reloadEpoch.current
    const activeScope = hostScopeRef.current
    const route = captureEnvironmentHostRoute()
    const current = inputRef.current
    const from = sourcesRef.current
    const switchingHost =
      loadedHostScopeRef.current !== null && loadedHostScopeRef.current !== activeScope
    if (switchingHost) loadedHostScopeRef.current = null
    setState((prev) =>
      switchingHost
        ? {
            loading: true,
            poolEnabled: false,
            approvals: [],
            declaration: { kind: "absent" },
            busy: false,
            portsAvailable: isTauri(),
          }
        : { ...prev, loading: true, error: undefined }
    )
    try {
      let poolEnabled = false
      let catalog: EnvironmentCatalogView | undefined
      let error: string | undefined
      try {
        catalog = await fetchEnvironmentCatalog(200, route.transport)
        poolEnabled = catalog.poolEnabled
      } catch (cause) {
        // The pool being off is the ordinary state of a deployment that never
        // opted in, not a failure to report.
        if (!isPoolDisabled(cause)) error = messageOf(cause)
      }
      if (reloadEpoch.current !== epoch || !route.isCurrent()) return

      const request = panelRequest(current)
      // Nothing in an untrusted checkout is read, its declaration files included.
      const restricted = Boolean(current.executionRoot) && (await from.restricted(request))

      // Independent of the catalog: a declaration is worth showing even where
      // nothing can be admitted, and the driver answers for itself.
      const [files, driver, approvals, ports] = await Promise.all([
        current.executionRoot && !restricted
          ? environmentDeclarationRead(current.executionRoot, route.transport).catch((cause) => {
              if (!isPoolDisabled(cause)) error ??= messageOf(cause)
              return undefined
            })
          : undefined,
        poolEnabled ? environmentDriverStatus(route.transport).catch(() => undefined) : undefined,
        poolEnabled
          ? fetchEnvironmentApprovals(current.projectId, route.transport).catch(
              (): ApprovalRecord[] => []
            )
          : [],
        poolEnabled ? environmentPortsList(current.projectId, route.transport).catch(() => []) : [],
      ])
      if (reloadEpoch.current !== epoch || !route.isCurrent()) return

      let declaration: EnvironmentDeclarationVerdict = restricted
        ? { kind: "restricted" }
        : { kind: "absent" }
      if (files) {
        try {
          const readFile = declarationReader(files)
          declaration = await readEnvironmentDeclaration(
            {
              root: current.executionRoot,
              workspaceConfig: await from.workspaceConfig(request, readFile),
              restricted: false,
              source: current.source ?? FOLLOWS_HOST.source,
            },
            { readFile }
          )
        } catch (cause) {
          error ??= messageOf(cause)
        }
      }
      if (reloadEpoch.current !== epoch || !route.isCurrent()) return

      if (declaration.kind === "declared" && declaration.declaration.build) {
        const approved = approvals.find(
          (record) =>
            !record.revokedAt &&
            record.buildKey &&
            record.path === declaration.declaration.path &&
            record.declarationDigest === declaration.digest
        )
        if (approved?.buildKey) {
          const found = await environmentBuildGet({
            projectId: current.projectId,
            buildKey: approved.buildKey,
          }).catch(() => undefined)
          if (
            reloadEpoch.current === epoch &&
            found?.record?.commitSha === files?.repository?.commitSha &&
            found?.record?.declarationDigest === declaration.digest &&
            found?.record?.projectId === current.projectId
          )
            showBuild(declaration.digest, found)
        }
      }
      if (
        reloadEpoch.current !== epoch ||
        !route.isCurrent() ||
        hostScopeRef.current !== activeScope
      ) {
        return
      }
      loadedHostScopeRef.current = activeScope
      setState((prev) => ({
        ...prev,
        loading: false,
        poolEnabled,
        catalog,
        driver,
        files,
        declaration,
        approvals,
        ports,
        portsAvailable: isTauri(),
        error,
        busy: false,
      }))
    } finally {
      route.release()
    }
  }, [showBuild])

  useEffect(() => {
    if (!enabled) return
    void reload()
    return () => {
      reloadEpoch.current += 1
    }
  }, [reload, enabled, projectId, executionRoot, chosenPath, hostScopeKey])

  const run = useCallback(async (action: () => Promise<void>) => {
    const startScope = hostScopeRef.current
    setState((prev) => ({ ...prev, busy: true, error: undefined }))
    try {
      await action()
    } catch (cause) {
      if (hostScopeRef.current === startScope) {
        setState((prev) => ({ ...prev, error: messageOf(cause) }))
      }
    } finally {
      if (hostScopeRef.current === startScope) {
        setState((prev) => ({ ...prev, busy: false }))
      }
    }
  }, [])

  const openPort = useCallback(
    (port: EnvironmentRuntimePort) =>
      run(async () => {
        const startScope = hostScopeRef.current
        if (
          !isTauri() ||
          port.projectId !== inputRef.current.projectId ||
          loadedHostScopeRef.current !== startScope
        ) {
          return
        }
        const epoch = portEpoch.current
        const existing = portOwners.current.get(port.path)
        if (existing) {
          const url = state.openedPorts?.[port.path]
          if (url) await openExternal(url)
          return
        }
        const relayId = `environment-port:${crypto.randomUUID()}`
        portOwners.current.set(port.path, relayId)
        try {
          const endpoint = getActiveRemoteEndpoint()
          const relay = endpoint
            ? await ensureRemotePortRelay(endpoint, port.path, relayId)
            : await ensureLocalPortRelay(
                { projectId: port.projectId, containerId: port.containerId, port: port.port },
                relayId
              )
          if (portEpoch.current !== epoch || hostScopeRef.current !== startScope) {
            await stopRemotePortRelay(relayId)
            return
          }
          await openExternal(relay.url)
          setState((prev) => ({
            ...prev,
            openedPorts: { ...prev.openedPorts, [port.path]: relay.url },
          }))
        } catch (error) {
          if (portOwners.current.get(port.path) === relayId) portOwners.current.delete(port.path)
          await stopRemotePortRelay(relayId).catch(() => undefined)
          throw error
        }
      }),
    [run, state.openedPorts]
  )

  const closePort = useCallback(
    (path: string) =>
      run(async () => {
        const relayId = portOwners.current.get(path)
        if (!relayId) return
        await stopRemotePortRelay(relayId)
        portOwners.current.delete(path)
        setState((prev) => {
          const openedPorts = { ...prev.openedPorts }
          delete openedPorts[path]
          return { ...prev, openedPorts }
        })
      }),
    [run]
  )

  const { declaration } = state
  const repository = state.files?.repository
  const digest = declaration.kind === "declared" ? declaration.digest : undefined
  const known = digest === undefined ? undefined : builds[digest]
  // One made at another commit is not of the files as they are now.
  const build =
    known?.record && known.record.commitSha !== repository?.commitSha ? undefined : known

  const buildEnvironment = useCallback(async () => {
    if (declaration.kind !== "declared" || !declaration.declaration.build) return
    if (loadedHostScopeRef.current !== hostScopeRef.current) return
    const current = inputRef.current
    const file = state.files?.files.find(
      (file) => file.relativePath === declaration.declaration.path
    )
    if (!file || !repository) return
    const { digest } = declaration
    const route = captureEnvironmentHostRoute()
    const owner: BuildOwner = { projectId: current.projectId, starting: true, route }
    buildOwners.current.set(digest, owner)
    const owned = () => buildOwners.current.get(digest) === owner
    showBuild(digest, undefined)
    setState((prev) => ({ ...prev, busy: true, error: undefined }))
    try {
      let progress = await environmentBuildStart(
        {
          projectId: current.projectId,
          cwd: current.executionRoot,
          declarationPath: declaration.declaration.path,
          declarationDigest: digest,
          declarationBytesSha256: file.bytesSha256,
          commitSha: repository.commitSha,
        },
        route.transport
      )
      owner.starting = false
      owner.jobId = progress.jobId
      if (!owned() || !route.isCurrent()) {
        cancelAndReleaseBuildOwner(owner)
        return
      }
      setState((prev) => ({ ...prev, busy: false }))
      while (true) {
        showBuild(digest, progress)
        if (progress.status !== "queued" && progress.status !== "building") break
        await new Promise((resolve) => setTimeout(resolve, 1000))
        if (!owned() || !route.isCurrent()) {
          cancelAndReleaseBuildOwner(owner)
          return
        }
        progress = await environmentBuildGet(
          {
            projectId: current.projectId,
            jobId: progress.jobId,
          },
          route.transport
        )
        if (!owned() || !route.isCurrent()) {
          cancelAndReleaseBuildOwner(owner)
          return
        }
      }
      owner.jobId = undefined
    } catch (cause) {
      owner.starting = false
      if (owned()) {
        // Nobody follows it any more, so it must not go on reading as running.
        showBuild(digest, undefined)
        setState((prev) => ({ ...prev, busy: false, error: messageOf(cause) }))
      }
    } finally {
      owner.starting = false
      if (owned()) {
        buildOwners.current.delete(digest)
        owner.route = undefined
        route.release()
      } else if (!owner.jobId && owner.route) {
        owner.route = undefined
        route.release()
      }
    }
  }, [declaration, repository, showBuild, state.files])

  const cancelBuild = useCallback(async () => {
    const owner = digest === undefined ? undefined : buildOwners.current.get(digest)
    if (digest === undefined || !owner?.jobId) return
    const route = owner.route
    if (route && !route.reachableAfterSwitch && !route.isCurrent()) return
    const pinnedTransport = route && !route.isCurrent() ? route.transport : undefined
    try {
      const progress = pinnedTransport
        ? await environmentBuildCancel(owner.projectId, owner.jobId, pinnedTransport)
        : await environmentBuildCancel(owner.projectId, owner.jobId)
      if (buildOwners.current.get(digest) === owner) showBuild(digest, progress)
    } catch (cause) {
      if (buildOwners.current.get(digest) === owner)
        setState((prev) => ({ ...prev, error: messageOf(cause) }))
    }
  }, [digest, showBuild])

  const approve = useCallback(
    () =>
      run(async () => {
        const startScope = hostScopeRef.current
        if (declaration.kind !== "declared" || loadedHostScopeRef.current !== startScope) return
        // No run is admitted under an approval that names no repository.
        if (!repository) return
        const declared = declaration.declaration
        const current = inputRef.current
        const route = captureEnvironmentHostRoute()
        try {
          // What the person approves is what runs: a tag is resolved to the
          // digest it names right now, and a later push to that tag does not
          // change what this approval authorizes. A declaration that already
          // names a digest is verified against the registry's bytes instead.
          const record = build?.status === "succeeded" ? build.record : undefined
          if (
            declared.build &&
            (!record ||
              record.projectId !== current.projectId ||
              record.declarationDigest !== declaration.digest ||
              record.declarationPath !== declared.path ||
              record.commitSha !== repository.commitSha)
          )
            return
          const metadata = declared.build
            ? undefined
            : declared.image
              ? await environmentImageInspect(
                  canonicalImageReference(declared.image),
                  route.transport
                )
              : undefined
          if (!record && !metadata) return
          if (!route.isCurrent() || hostScopeRef.current !== startScope) {
            throw new ExecutionRouteChangedError(route.hostKey)
          }
          const effective = declared.build
            ? builtEnvironmentDeclaration(record!.runtimeConfiguration, declared)
            : undefined
          if (effective && !effective.ok)
            throw new Error(
              effective.problems.map((problem) => `${problem.field}: ${problem.code}`).join("; ")
            )
          await environmentApprovalApprove(
            {
              id: `env-approval:${crypto.randomUUID()}`,
              projectId: current.projectId,
              normalizedRemote: repository.remote,
              path: declared.path,
              // Keyed on the declaration's own digest, so an edited file needs a
              // new approval rather than inheriting this one.
              declarationDigest: declaration.digest,
              ...(declared.build
                ? { buildKey: record!.buildKey }
                : {
                    resolvedImage: {
                      registry: metadata!.registry,
                      repository: metadata!.repository,
                      digest: metadata!.digest,
                    },
                  }),
              runtimeFieldsDigest: await declarationRuntimeFieldsDigest(
                effective?.ok ? effective.declaration : declared
              ),
            },
            route.transport
          )
          if (hostScopeRef.current === startScope) {
            await reload()
          }
        } finally {
          route.release()
        }
      }),
    [declaration, build, repository, reload, run]
  )

  const revoke = useCallback(
    (approvalId: string) =>
      run(async () => {
        const startScope = hostScopeRef.current
        if (loadedHostScopeRef.current !== startScope) return
        const route = captureEnvironmentHostRoute()
        try {
          await environmentApprovalRevoke(approvalId, route.transport)
          if (hostScopeRef.current === startScope) {
            await reload()
          }
        } finally {
          route.release()
        }
      }),
    [reload, run]
  )

  const grantEgress = useCallback(
    (tier: "off" | "allowlist" | "on", domains: string[]) =>
      run(async () => {
        const startScope = hostScopeRef.current
        if (loadedHostScopeRef.current !== startScope) return
        const route = captureEnvironmentHostRoute()
        try {
          await environmentEgressGrantCreate(
            {
              id: `egress-grant:${crypto.randomUUID()}`,
              projectId: inputRef.current.projectId,
              tier,
              domains,
            },
            route.transport
          )
          if (hostScopeRef.current === startScope) {
            await reload()
          }
        } finally {
          route.release()
        }
      }),
    [reload, run]
  )

  return useMemo(
    () => ({
      ...state,
      busy: state.busy || build?.status === "queued" || build?.status === "building",
      ...(build && { build }),
      approve,
      buildEnvironment,
      cancelBuild,
      openPort,
      closePort,
      revoke,
      grantEgress,
      reload,
    }),
    [
      state,
      build,
      approve,
      buildEnvironment,
      cancelBuild,
      openPort,
      closePort,
      revoke,
      grantEgress,
      reload,
    ]
  )
}

/**
 * {@link useProjectRuntimeEnvironment} for a workspace of the project store.
 * Reads nothing while `enabled` is false, e.g. without a Host to ask.
 */
export function useWorkspaceRuntime(
  projectId: string,
  executionRoot: string,
  enabled: boolean,
  source?: ProjectRuntimeSelection["source"]
): ProjectRuntimeEnvironmentState & ProjectRuntimeEnvironmentActions {
  const project = useProjectStore((state) =>
    state.projects.find((candidate) => candidate.id === projectId)
  )
  return useProjectRuntimeEnvironment({
    projectId,
    executionRoot,
    project,
    enabled,
    source,
  })
}

function panelRequest(input: UseProjectRuntimeEnvironmentInput): RunEnvironmentRequest {
  return {
    agentId: "panel",
    projectId: input.projectId,
    project: input.project,
    executionRoot: input.executionRoot,
    surface: "interactive",
  }
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (cause !== null && typeof cause === "object" && "message" in cause) {
    return String((cause as { message: unknown }).message)
  }
  return String(cause)
}
