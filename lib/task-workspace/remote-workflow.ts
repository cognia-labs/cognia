import { sha256Hex } from "@/lib/perf/digest"
import { getDb } from "@/lib/db/schema"
import { resolveExecutingRun } from "@/lib/execution/acting-authority"

/** Bound to one approval by the Host. Only the first dispatch may send content. */
export interface GuardedWorkflowMutation {
  resolve(send: boolean): Promise<"committed" | "reconciled" | "rejected">
  cancel(): Promise<void>
}

// The authenticated Host supplies the selected provider connection. Model input
// never selects a connection, root, file path, commit or permission.
export interface RemoteWorkflowWorkspace {
  client: {
    workspaceGitInfo(input: { root: string }): Promise<{
      root: string
      repoRoot: string | null
      headOid: string | null
      isRepo: boolean
      clean: boolean
      rebaseInProgress?: boolean
      counts?: { total: number; modified: number; unstaged: number; staged: number }
    }>
    workspaceGitStatus?(input: { root: string; maxEntries: number }): Promise<{
      root: string
      headOid: string | null
      clean: boolean
      truncated: boolean
      files: unknown[]
    }>
    workspaceGitDiff?(input: {
      root: string
      paths: string[]
      maxBytes: number
    }): Promise<{ root: string; headOid: string | null; diff: string; truncated: boolean }>
    workspaceFileWrite?(input: {
      root: string
      path: string
      encoding: "utf8"
      content: string
      expectedSha256: string
      overwrite: true
      createParents: false
    }): Promise<{
      root: string
      path: string
      bytes: number
      sha256: string
    }>
    workspaceFileRead(input: { root: string; path: string; maxBytes: number }): Promise<{
      root: string
      path: string
      kind: string
      encoding: string
      bytes: number
      truncated: boolean
      content: string
      sha256: string
    }>
  }
  providerId?: string
  squadId?: string
  sessionId: string
  spaceId: string
  runId: string
  root: string
  headOid: string
  path: string
  sha256: string
  workflowId: string
  expiresAt: number
  signal: AbortSignal
  /** May stage a review only. No lease permits canvas mutation or execution. */
  propose: boolean
  /** If set the Host must supply a matching guarded operation on every replace. */
  guardedWrites?: boolean
  onClose?(): void
}

const MAX_GRAPH_BYTES = 1024 * 1024
interface Session {
  readonly providerId?: string
  readonly squadId?: string
  readonly tools: readonly string[]
  readonly workflowId: string
  readonly propose: boolean
  readonly proposalKey: string
  assertLive(): void
  check(): Promise<void>
  read(runId: string, workflowId: string, signal?: AbortSignal): Promise<string>
}

type Borrower = { sessionId: string; runId: string; jobId: string; team?: boolean }
interface Owner extends Session {
  lend(child: Borrower): () => Promise<void>
}
const activeWrites = new Set<string>()
const sessions = new Map<string, Session>()
// A released remote session must never fall through to a same-named local editor.
const retired = new WeakMap<ReturnType<typeof getDb>, Set<string>>()
let hasRetired = false

function requireScope(condition: unknown): asserts condition {
  if (!condition) throw new Error("Remote workflow workspace is unavailable or out of scope")
}
export function remoteWorkflowSession(sessionId?: string): Session | undefined {
  if (!sessionId) return
  const binding = sessions.get(sessionId)
  if (binding) binding.assertLive()
  else if (hasRetired) requireScope(!retired.get(getDb())?.has(sessionId))
  return binding
}
function validPath(path: string) {
  return path
    .split("/")
    .every(
      (part) =>
        part &&
        part !== "." &&
        part !== ".." &&
        part.toLowerCase() !== ".git" &&
        !/[\\:\u0000-\u001f]/.test(part)
    )
}
export async function openRemoteWorkflowWorkspace(
  input: RemoteWorkflowWorkspace,
  restoredDigest?: string
) {
  const {
    client,
    sessionId,
    spaceId,
    runId,
    root,
    headOid,
    path,
    workflowId,
    sha256,
    signal,
    expiresAt,
    propose,
  } = input
  const { providerId, squadId } = input
  requireScope(squadId === undefined || (!!squadId && !propose && providerId))
  const db = getDb()
  requireScope(
    sessionId &&
      spaceId &&
      runId &&
      workflowId &&
      Number.isSafeInteger(expiresAt) &&
      root.startsWith("/") &&
      validPath(root.slice(1)) &&
      validPath(path) &&
      /^[a-f0-9]{64}$/.test(sha256) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headOid)
  )
  requireScope(!remoteWorkflowSession(sessionId))
  const proposalKey = "remote:" + crypto.randomUUID()
  const borrowers = new Set<string>()
  function retire(id: string) {
    sessions.delete(id)
    let ids = retired.get(db)
    if (!ids) retired.set(db, (ids = new Set()))
    ids.add(id)
    hasRetired = true
  }
  function assertLive() {
    requireScope(
      getDb() === db &&
        sessions.get(sessionId) === binding &&
        !signal.aborted &&
        Date.now() < expiresAt
    )
  }
  // The clean baseline never moves. Only the authenticated Host may restore
  // a confirmed applied file, still subject to both Git and byte checks.
  if (restoredDigest !== undefined)
    requireScope(
      /^[a-f0-9]{64}$/.test(restoredDigest) && (restoredDigest === sha256 || propose === true)
    )
  let current = restoredDigest ?? sha256
  const resource = JSON.stringify([spaceId, runId, root, path])
  async function verifyRepository(digest: string, afterWrite = false) {
    assertLive()
    const load = () =>
      client.workspaceGitInfo({ root }).catch(() => {
        throw new Error("Remote workspace Git check failed")
      })
    let repo = await load()
    assertLive()
    const clean = digest === sha256
    if (client.workspaceGitStatus) {
      const status = await client.workspaceGitStatus({ root, maxEntries: 2 }).catch(() => {
        throw new Error("Remote workspace status failed")
      })
      assertLive()
      requireScope(
        status.root === root &&
          status.headOid === headOid &&
          status.truncated === false &&
          status.clean === clean &&
          status.files.length === (clean ? 0 : 1)
      )
      // Providers may cache GitInfo. Use fresh status for commit checks.
      if (afterWrite && repo.clean !== clean) {
        await new Promise((resolve) => setTimeout(resolve, 1050))
        assertLive()
        repo = await load()
        assertLive()
      }
    }
    requireScope(
      repo.root === root &&
        repo.repoRoot === root &&
        repo.headOid === headOid &&
        repo.isRepo === true &&
        repo.clean === clean &&
        !repo.rebaseInProgress
    )
    if (digest !== sha256) {
      // A status parser may strip the leading space of " M path". Use
      // porcelain v2 counts and the path-limited unstaged diff together.
      const counts = repo.counts
      requireScope(
        client.workspaceGitDiff &&
          counts?.total === 1 &&
          counts.modified === 1 &&
          counts.unstaged === 1 &&
          counts.staged === 0
      )
      const diff = await client
        .workspaceGitDiff({ root, paths: [path], maxBytes: MAX_GRAPH_BYTES * 3 })
        .catch(() => {
          throw new Error("Remote workspace diff failed")
        })
      assertLive()
      requireScope(
        diff.root === root &&
          diff.headOid === headOid &&
          diff.truncated === false &&
          diff.diff.startsWith(`diff --git a/${path} b/${path}\nindex `) &&
          !diff.diff.includes("\ndiff --git ")
      )
    }
  }
  async function check() {
    const expected = current
    await verifyRepository(expected)
    requireScope(expected === current)
  }
  async function readFile(expected: string) {
    assertLive()
    const file = await client
      .workspaceFileRead({ root, path, maxBytes: MAX_GRAPH_BYTES })
      .catch(() => {
        throw new Error("Remote workflow file read failed")
      })
    requireScope(
      file.root === root &&
        file.path === path &&
        file.kind === "text" &&
        file.encoding === "utf8" &&
        file.truncated === false &&
        file.sha256 === expected &&
        file.bytes <= MAX_GRAPH_BYTES
    )
    const bytes = new TextEncoder().encode(file.content)
    requireScope(bytes.length === file.bytes && (await sha256Hex(bytes)) === expected)
    assertLive()
    return file
  }
  async function snapshot() {
    const expected = current
    await check()
    const file = await readFile(expected)
    await check()
    requireScope(expected === current)
    return file.content
  }

  let issued: { next: string; after: string; guarded?: GuardedWorkflowMutation } | undefined
  async function confirm(reconciled: boolean) {
    requireScope(issued)
    const { next, after, guarded } = issued
    if (guarded) {
      const outcome = await guarded.resolve(!reconciled)
      if (outcome === "rejected") {
        // Never retire an intent against a different working tree. snapshot
        // checks the pre-write digest and repository on both sides of its read.
        await snapshot()
        await guarded.cancel()
        issued = undefined
        throw new Error("Remote guarded write rejected")
      }
      requireScope(outcome === "committed" || outcome === "reconciled")
      reconciled ||= outcome === "reconciled"
    }
    await verifyRepository(next, true)
    const confirmed = await readFile(next)
    requireScope(confirmed.content === after)
    await verifyRepository(next)
    assertLive()
    current = next
    issued = undefined
    return { sha256: next, reconciled }
  }
  async function recover() {
    assertLive()
    requireScope(issued && !activeWrites.has(resource))
    activeWrites.add(resource)
    try {
      return await confirm(true)
    } finally {
      activeWrites.delete(resource)
    }
  }
  // Held only by the Host review controller, never by a plugin session or child.
  async function replace(
    before: string,
    after: string,
    approved: () => boolean,
    guarded?: GuardedWorkflowMutation
  ) {
    assertLive()
    requireScope(
      !issued &&
        propose === true &&
        (!input.guardedWrites || guarded) &&
        client.workspaceFileWrite &&
        client.workspaceGitDiff &&
        client.workspaceGitStatus &&
        /^[a-zA-Z0-9_. /-]+$/.test(path) &&
        !borrowers.size &&
        !activeWrites.has(resource)
    )
    activeWrites.add(resource)
    try {
      const bytes = new TextEncoder().encode(after)
      requireScope(bytes.length <= MAX_GRAPH_BYTES && after !== before)
      const next = await sha256Hex(bytes)
      const expected = current
      requireScope(
        (await snapshot()) === before && expected === current && !borrowers.size && approved()
      )
      assertLive()
      // A disconnect can arrive after the server has written. Never replay
      // a mutation. Resolve its outcome by reading the exact target again.
      issued = { next, after, guarded }
      if (guarded) return await confirm(false)
      const receipt = await client
        .workspaceFileWrite({
          root,
          path,
          content: after,
          encoding: "utf8",
          overwrite: true,
          createParents: false,
          expectedSha256: expected,
        })
        .catch(() => undefined)
      const reconciled =
        !receipt ||
        receipt.root !== root ||
        receipt.path !== path ||
        receipt.bytes !== bytes.length ||
        receipt.sha256 !== next
      return await confirm(reconciled)
    } finally {
      activeWrites.delete(resource)
    }
  }
  const { onClose } = input
  function close() {
    if (sessions.get(sessionId) !== binding) return
    signal.removeEventListener("abort", close)
    clearTimeout(expiry)
    for (const id of borrowers) retire(id)
    borrowers.clear()
    retire(sessionId)
    onClose?.()
  }
  function makeSession(child?: Borrower): Session {
    const target = child?.sessionId ?? sessionId
    const view: Session = {
      providerId,
      squadId: child ? undefined : squadId,
      workflowId,
      proposalKey,
      propose: !child && propose === true,
      check,
      tools: Object.freeze([
        "mcp__cognia-plugin-tools__wf_read_graph",
        ...(!child ? ["mcp__cognia-plugin-tools__dispatch_agent"] : []),
        ...(!child && propose === true
          ? [
              "mcp__cognia-plugin-tools__wf_propose_batch",
              "mcp__cognia-plugin-tools__wf_apply_template",
            ]
          : []),
      ]),
      assertLive() {
        assertLive()
        if (child) requireScope(sessions.get(target) === view)
      },
      async read(executionRunId, id, abort) {
        const validate = async () => {
          view.assertLive()
          abort?.throwIfAborted()
          requireScope(
            id === workflowId && executionRunId && (!child || child.runId === executionRunId)
          )
          if (child) await verifyChild(sessionId, child)
          const run = await resolveExecutingRun(target, executionRunId)
          requireScope(run?.kind === "agent-turn" && run.status === "running")
          view.assertLive()
          abort?.throwIfAborted()
        }
        await validate()
        await check()
        await validate()
        const expected = current
        const file = await readFile(expected)
        requireScope(current === expected)
        await check()
        await validate()
        requireScope(current === expected)
        return file.content
      },
    }
    return Object.freeze(view)
  }
  const binding: Owner = Object.freeze({
    ...makeSession(),
    lend(child: Borrower) {
      assertLive()
      const id = child.sessionId
      requireScope(id && !issued && !activeWrites.has(resource) && !remoteWorkflowSession(id))
      const view = makeSession(child)
      sessions.set(id, view)
      borrowers.add(id)
      return async () => {
        if (borrowers.delete(id)) retire(id)
        await check()
      }
    },
  })
  const delay = expiresAt - Date.now()
  requireScope(delay > 0 && delay <= 2147483647 && !signal.aborted)
  const expiry = setTimeout(close, delay)
  sessions.set(sessionId, binding)
  signal.addEventListener("abort", close, { once: true })
  try {
    if (restoredDigest !== undefined) {
      await verifyRepository(current, true)
      await snapshot()
    } else await check()
  } catch (error) {
    close()
    throw error
  }
  return Object.freeze({
    workflowId,
    proposalKey,
    close,
    read: binding.read,
    check,
    snapshot,
    replace,
    recover,
  })
}

async function verifyChild(parentSessionId: string, { sessionId, jobId, runId, team }: Borrower) {
  const job = await resolveExecutingRun(parentSessionId, jobId)
  const child = await resolveExecutingRun(sessionId, runId)
  if (team) {
    const { teamIdForExecutionRun } = await import("@/lib/execution/agent-team-bridge")
    const squadId = remoteWorkflowSession(parentSessionId)?.squadId
    requireScope(squadId && (await teamIdForExecutionRun(jobId)) === squadId)
    requireScope(
      job?.kind === "team" &&
        job.status === "running" &&
        child?.kind === "agent-turn" &&
        child.status === "running" &&
        child.parentRunId === jobId &&
        !!child.actingIdentity?.rootRunId &&
        child.actingIdentity.rootRunId === job.actingIdentity?.rootRunId
    )
    return
  }
  requireScope(
    job?.kind === "job" &&
      job.parentRunId &&
      child?.kind === "agent-turn" &&
      child.parentRunId === jobId &&
      !!child.actingIdentity?.rootRunId &&
      child.actingIdentity.rootRunId === job.actingIdentity?.rootRunId
  )
  const owner = await resolveExecutingRun(parentSessionId, job.parentRunId)
  requireScope(
    owner?.kind === "agent-turn" &&
      owner.actingIdentity?.rootRunId === child.actingIdentity?.rootRunId
  )
}

/** A child is a read-only borrower. Its exact execution owns the lease. */
export async function bindRemoteWorkflowChild(
  parentSessionId: string,
  jobId: string,
  sessionId: string,
  runId: string,
  team?: WorkflowSquadRef
) {
  if (team) requireScope(team.sessionId === parentSessionId && requireWorkflowSquad(team))
  const parent = remoteWorkflowSession(parentSessionId)
  if (!parent) return
  requireScope("lend" in parent && typeof parent.lend === "function")
  requireScope(!!parent.squadId === !!team)
  const child = { sessionId, jobId, runId, team: !!team }
  await verifyChild(parentSessionId, child)
  await parent.check()
  return (parent as Owner).lend(child)
}

/** A persisted constraint identifies one admission, never the transport or credentials. */
export type WorkflowSquadRef = { sessionId: string; squadId: string; key: string }

export function requireWorkflowSquad(ref: WorkflowSquadRef) {
  const parent = remoteWorkflowSession(ref.sessionId)
  requireScope(
    ref.squadId &&
      parent?.squadId === ref.squadId &&
      parent.proposalKey === ref.key &&
      !parent.propose
  )
  return parent
}
