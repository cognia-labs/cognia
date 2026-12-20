/**
 * The private companion bridge projection for ADR-0245. Host workspaces name
 * individual roots. Chat rows instead name a project, with an optional fixed
 * execution root. Resolve both here, at the canonical store on each page.
 */
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import { getDb } from "@/lib/db/schema"
import {
  preparePairedHistory,
  projectPersonalSessionHistory,
} from "@/lib/execution/personal-visibility"
import { getActiveRuntimeTargetContext } from "@/lib/runtime/runtime-target-context"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"

function rootKey(path: string) {
  return path.trim().replaceAll("\\", "/").replace(/\/+$/, "")
}

function belongsTo(session: ChatSession, project: Project, root: WorkspaceRoot) {
  if (
    session.projectId !== project.id ||
    session.archivedAt != null ||
    session.collaboration ||
    session.platformBinding ||
    session.handoffLock ||
    !isSessionExposed(session, "external-connector")
  )
    return false
  const context = session.executionContext
  if (context && (context.projectId !== project.id || context.location !== "local")) return false
  const id = context?.rootId ?? primaryRootOf(project)?.id
  if (id !== root.id) return false
  const path = rootKey(root.path)
  return [
    session.workingDir,
    session.hostBinding?.workspaceRoot,
    context && resolveSessionWorkspaceRoot(context),
  ].every((value) => !value || rootKey(value) === path)
}

function notFound(): never {
  throw new Error("SESSION_NOT_FOUND")
}

function plainMessage({ id, sessionId, createdAt, role, parts }: StoredMessage) {
  return {
    id,
    sessionId,
    createdAt,
    role,
    parts: parts.flatMap((part) =>
      part.type === "text" && typeof part.text === "string"
        ? [{ type: "text" as const, text: part.text }]
        : []
    ),
  }
}

export async function readWorkspaceHistory(payload: Record<string, unknown>) {
  const active = getActiveRuntimeTargetContext()
  if (!active || active.accountId !== payload.callerAccountId) return notFound()
  const { workspaceId, registeredPath, sessionId, limit, offset, before, headless } = payload
  if (
    typeof workspaceId !== "string" ||
    typeof registeredPath !== "string" ||
    typeof headless !== "boolean" ||
    typeof limit !== "number" ||
    typeof offset !== "number"
  )
    return notFound()

  const db = getDb()
  const matches = (root: WorkspaceRoot) =>
    (headless || root.id === workspaceId) && rootKey(root.path) === rootKey(registeredPath)
  // A headless directory name is not a desktop root id. Its policy path
  // must identify a single project; never combine ambiguous projects.
  const projects = await db.projects
    .filter((project) => !project.isArchived && !!project.roots?.some(matches))
    .limit(2)
    .toArray()
  const project = projects[0]
  const root = project?.roots.find(matches)
  if (projects.length !== 1 || !root) {
    if (sessionId !== null) return notFound()
    return { rows: [] }
  }

  const page = async () => {
    if (sessionId === null) {
      const sessions = await db.sessions
        .where("[projectId+updatedAt]")
        .between(
          [project.id, Number.MIN_SAFE_INTEGER],
          [project.id, typeof before === "number" ? before : Number.MAX_SAFE_INTEGER]
        )
        .reverse()
        .filter((row) => belongsTo(row, project, root))
        .offset(offset)
        .limit(limit + 1)
        .toArray()
      const rows = await Promise.all(
        sessions.slice(0, limit).map(async (session) => {
          const { id, title, createdAt, updatedAt } = await projectPersonalSessionHistory(
            session,
            "member"
          )
          return { id, title: title === session.title ? title : "", createdAt, updatedAt }
        })
      )
      return { rows, next_offset: sessions.length > limit ? offset + limit : undefined }
    }
    if (typeof sessionId !== "string") return notFound()
    const session = await db.sessions.get(sessionId)
    if (!session || !belongsTo(session, project, root)) return notFound()
    const messages = await db.messages
      .where("[sessionId+createdAt]")
      .between([sessionId, Number.MIN_SAFE_INTEGER], [sessionId, Number.MAX_SAFE_INTEGER])
      .filter(
        (row) =>
          (!row.projectId || row.projectId === project.id) &&
          !row.collaboration &&
          (row.role === "user" || row.role === "assistant") &&
          row.parts.some((part) => part.type === "text")
      )
      .offset(offset)
      .limit(limit + 1)
      .toArray()
    const filtered = await preparePairedHistory(messages.slice(0, limit), "member")
    return {
      rows: filtered.messages.map(plainMessage),
      next_offset: messages.length > limit ? offset + limit : undefined,
    }
  }
  const result = await page()
  // A move, a project change or an account switch during personal visibility
  // resolution invalidates the page, including pages after the first.
  const current = await db.projects.get(project.id)
  const sessions = await db.sessions.bulkGet(
    typeof sessionId === "string" ? [sessionId] : result.rows.map((row) => row.id)
  )
  const currentRoot = current?.roots?.find(matches)
  if (
    getDb() !== db ||
    getActiveRuntimeTargetContext()?.routingGeneration !== active.routingGeneration ||
    !current ||
    current.isArchived ||
    currentRoot?.id !== root.id ||
    sessions.some((row) => !row || !belongsTo(row, current, currentRoot))
  )
    return notFound()
  return result
}
