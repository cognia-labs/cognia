import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import {
  confirmWorkflowSelection,
  installWorkflowChoices,
  invalidateWorkflowChoice,
  markWorkflowSelectionRequired,
} from "@/lib/task-workspace/workflow-selection"
import { digest } from "./workflow-journal"
import { connectWorkflowWorkspace } from "./workflow-transport"
import type { WorkspaceReviewer } from "./workflow-review"

const id = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/)
const profile = z
  .strictObject({
    id,
    label: z.string().trim().min(1).max(100),
    pluginId: id,
    desktopPackageSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    spaceId: id,
    runId: id,
    workflowId: id,
    root: z.string().min(1),
    path: z.string().min(1),
    headOid: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    expiresAt: z.number().int().positive(),
    propose: z.boolean(),
    guardedWrites: z.boolean().optional(),
    providerBinding: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    renewal: z.strictObject({ sessionId: id, expiresAt: z.number().int().positive() }).optional(),
    coordinationDirectory: z
      .string()
      .regex(/^\.[A-Za-z0-9_-]+$/)
      .refine((v) => v.toLowerCase() !== ".git")
      .optional(),
  })
  .refine((entry) => !entry.guardedWrites || (entry.propose && !!entry.coordinationDirectory))
  .refine((entry) => !entry.providerBinding || entry.guardedWrites === true)

async function readProviderBinding(home: string, hash: string, pluginId: string) {
  const uid = process.getuid?.()
  if (process.platform === "win32" || uid === undefined) throw new Error("Unsupported permissions")
  const directory = path.join(home, "workflow-bindings")
  const parent = await lstat(directory)
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o700)
    throw new Error("Invalid binding directory")
  const file = await open(
    path.join(directory, hash + ".json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const stat = await file.stat()
    const current = await lstat(directory)
    if (
      !current.isDirectory() ||
      current.dev !== parent.dev ||
      current.ino !== parent.ino ||
      !stat.isFile() ||
      stat.uid !== uid ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size > 16384
    )
      throw new Error("Invalid binding file")
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes)
    const content = bytes.subarray(0, bytesRead)
    if (bytesRead !== stat.size || createHash("sha256").update(content).digest("hex") !== hash)
      throw new Error("Invalid binding digest")
    return z
      .strictObject({ pluginId: z.literal(pluginId), binding: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content))).binding
  } finally {
    await file.close()
  }
}

type Lease = Awaited<ReturnType<typeof connectWorkflowWorkspace>>
const active = new Map<string, Lease>()
const reviewers = new Map<string, WorkspaceReviewer>()
let pins: ((sessionId: string, squadId?: string) => Map<string, string>) | undefined

export function workspaceLease(sessionId: string) {
  return active.get(sessionId)
}

export function registerWorkflowReviewer(sessionId: string, review: WorkspaceReviewer) {
  if (reviewers.has(sessionId) || active.has(sessionId))
    throw new Error("Workspace already attached")
  reviewers.set(sessionId, review)
  return () => {
    if (reviewers.get(sessionId) !== review) return
    reviewers.delete(sessionId)
    active.get(sessionId)?.close()
  }
}

export function recoveryChoices(sessionId: string, squadId?: string) {
  return pins?.(sessionId, squadId) ?? new Map<string, string>()
}

export async function loadWorkflowCatalog(
  home: string,
  signal: AbortSignal,
  review?: WorkspaceReviewer
) {
  const file = await open(
    path.join(home, "workflow-workspaces.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e
  })
  if (!file) return
  let entries
  try {
    const stat = await file.stat()
    // POSIX owner and mode bits mean nothing on Windows (uid 0, mode 0o666);
    // the profile store relies on the home directory's ACL there, as the
    // workflow journal beside it does.
    const privateOwner =
      process.platform === "win32" || (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0)
    if (!stat.isFile() || stat.size > 65536 || !privateOwner)
      throw new Error("Workflow profiles require a private owner file")
    entries = z
      .array(profile)
      .max(100)
      .parse(JSON.parse(await file.readFile("utf8")))
      .filter(
        (e) =>
          !process.env.COGNIA_WORKFLOW_PLUGIN_DIR ||
          (e.pluginId === process.env.COGNIA_WORKFLOW_PROVIDER &&
            !!process.env.COGNIA_WORKFLOW_PACKAGE_SHA256 &&
            (!e.desktopPackageSha256 ||
              e.desktopPackageSha256 === process.env.COGNIA_WORKFLOW_PACKAGE_SHA256))
      )
  } finally {
    await file.close()
  }
  const profiles = new Map(entries.map((entry) => [entry.id, entry]))
  if (profiles.size !== entries.length) throw new Error("Duplicate workflow profile")
  const deadline = (e: z.infer<typeof profile>, sessionId?: string) => {
    if (
      e.renewal &&
      e.expiresAt <= Date.now() &&
      (sessionId === undefined || sessionId === e.renewal.sessionId)
    )
      return e.renewal.expiresAt
    return e.expiresAt
  }
  const bindings = (sessionId: string, squadId?: string) =>
    new Map(
      entries
        .filter((e) => e.coordinationDirectory && deadline(e, sessionId) > Date.now())
        .map((e) => [
          e.id,
          digest(JSON.stringify([sessionId, squadId ?? null, { ...e, renewal: undefined }])),
        ])
    )
  installWorkflowChoices(
    {
      choices: Object.freeze(
        entries
          .filter((e) => deadline(e) > Date.now())
          .map(({ id, label, pluginId, propose }) =>
            Object.freeze({ id, label, providerId: pluginId, propose })
          )
      ),
      async open(id, { sessionId, squadId }) {
        const entry = profiles.get(id)
        if (!entry || deadline(entry, sessionId) <= Date.now())
          throw new Error("Workflow profile unavailable")
        const { pluginId, spaceId, runId, workflowId, root, path, headOid, sha256 } = entry
        const expiresAt = deadline(entry, sessionId)
        const renewal = expiresAt !== entry.expiresAt
        const propose = entry.propose && !squadId
        if (entry.providerBinding && !propose) throw new Error("Workflow profile unavailable")
        const directory = entry.coordinationDirectory
        const localReview = reviewers.get(sessionId)
        const reviewer = propose ? (localReview ?? review) : undefined
        if (localReview && !directory) throw new Error("Workspace recovery unavailable")
        if (directory && propose && !reviewer) throw new Error("Workspace requires review")
        const pin = bindings(sessionId, squadId).get(id)
        if (directory && !pin) throw new Error("Expired workflow profile")
        const mode = await markWorkflowSelectionRequired(sessionId, pin)
        if (renewal && (!directory || mode !== "resume"))
          throw new Error("Only an expired lease can be renewed")
        const binding = entry.providerBinding
          ? await readProviderBinding(home, entry.providerBinding, pluginId).catch(() => {
              // Parse errors and paths can include private data.
              throw new Error("Workflow provider binding unavailable")
            })
          : undefined
        const lease = await connectWorkflowWorkspace(pluginId, {
          sessionId,
          squadId,
          spaceId,
          runId,
          workflowId,
          root,
          path,
          headOid,
          sha256,
          expiresAt,
          signal,
          propose,
          ...(entry.guardedWrites && propose ? { guardedWrites: true } : {}),
          ...(binding ? { options: { binding } } : {}),
          review: reviewer,
          ...(directory
            ? { recovery: { directory, mode, preserve: true, readerBinding: true, renewal } }
            : {}),
          onDisconnect() {
            active.delete(sessionId)
            invalidateWorkflowChoice(sessionId)
          },
        })
        try {
          if (pin && mode !== "resume") await confirmWorkflowSelection(sessionId, pin)
          signal.throwIfAborted()
          if (localReview && reviewers.get(sessionId) !== localReview)
            throw new Error("Workspace channel closed")
          active.set(sessionId, lease)
        } catch (err) {
          lease.close()
          throw err
        }
      },
    },
    signal
  )
  pins = bindings
  signal.addEventListener(
    "abort",
    () => {
      if (pins === bindings) pins = undefined
    },
    { once: true }
  )
}
