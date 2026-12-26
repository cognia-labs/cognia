/**
 * Workflow library folder CRUD (ADR-0011 library upgrade), and the path of a
 * folder for the breadcrumb.
 *
 * Root is the sentinel `ROOT_FOLDER_ID` ("root"), never `null` — see
 * `types/workflow/folder.ts` for why (IndexedDB can't index null keys).
 */

import type { WorkflowFolder } from "@/types/workflow/folder"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import { getDb } from "./schema"
import { recordTombstones } from "./tombstones"

/** Guard against a corrupt `parentFolderId` cycle when walking up to root. */
const MAX_DEPTH = 64

function newFolderId(): string {
  return "wff_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

function nowMs(): number {
  return Date.now()
}

export async function listFolders(): Promise<WorkflowFolder[]> {
  return getDb().workflowFolders.orderBy("name").toArray()
}

/**
 * Direct children of `parentFolderId`, sorted by name. The root also holds the
 * folders whose parent is not here, as `listWorkflowsInFolder` does workflows.
 */
export async function listChildFolders(parentFolderId: string): Promise<WorkflowFolder[]> {
  const { workflowFolders } = getDb()
  const children = workflowFolders.where("parentFolderId")
  return parentFolderId === ROOT_FOLDER_ID
    ? children.noneOf(await workflowFolders.toCollection().primaryKeys()).sortBy("name")
    : children.equals(parentFolderId).sortBy("name")
}

export async function getFolder(id: string): Promise<WorkflowFolder | undefined> {
  return getDb().workflowFolders.get(id)
}

export interface FolderDraft {
  name: string
  parentFolderId?: string
  color?: string
  icon?: string
}

/** What a folder is, apart from its timestamps. */
export type FolderDefinition = Pick<
  WorkflowFolder,
  "id" | "name" | "parentFolderId" | "color" | "icon"
>

/** Create a folder under its id, or bring the one that has it up to date. */
export async function saveFolder(definition: FolderDefinition): Promise<WorkflowFolder> {
  const { workflowFolders } = getDb()
  const stored = await workflowFolders.get(definition.id)
  const now = nowMs()
  const folder: WorkflowFolder = {
    ...definition,
    name: definition.name.trim() || "Untitled folder",
    createdAt: stored?.createdAt ?? now,
    updatedAt: now,
  }
  await workflowFolders.put(folder)
  return folder
}

export async function createFolder(draft: FolderDraft): Promise<WorkflowFolder> {
  return saveFolder({
    ...draft,
    id: newFolderId(),
    parentFolderId: draft.parentFolderId ?? ROOT_FOLDER_ID,
  })
}

/** Undefined when the folder is gone. */
export async function renameFolder(id: string, name: string): Promise<WorkflowFolder | undefined> {
  const stored = await getFolder(id)
  return stored && saveFolder({ ...stored, name })
}

/**
 * Delete a folder and never what it holds: its direct child folders and
 * workflows move up to its parent. Answers with the folder it deleted.
 */
export async function deleteFolder(id: string): Promise<WorkflowFolder | undefined> {
  const db = getDb()
  return db.transaction("rw", db.workflows, db.workflowFolders, db.syncTombstones, async () => {
    const folder = await db.workflowFolders.get(id)
    if (!folder) return undefined
    const updatedAt = nowMs()
    await db.workflowFolders
      .where("parentFolderId")
      .equals(id)
      .modify({ parentFolderId: folder.parentFolderId, updatedAt })
    await db.workflows
      .where("folderId")
      .equals(id)
      .modify({ folderId: folder.parentFolderId, updatedAt })
    await recordTombstones("workflowFolders", [id])
    await db.workflowFolders.delete(id)
    return folder
  })
}

/**
 * The chain of folders from the topmost ancestor down to (and including)
 * `id`. Returns `[]` for the root sentinel or a missing folder. Capped at
 * `MAX_DEPTH` so a corrupt cycle can never hang the breadcrumb.
 */
export async function getFolderPath(id: string): Promise<WorkflowFolder[]> {
  if (id === ROOT_FOLDER_ID) return []
  const db = getDb()
  const chain: WorkflowFolder[] = []
  let cursor: string | undefined = id
  let depth = 0
  while (cursor && cursor !== ROOT_FOLDER_ID && depth < MAX_DEPTH) {
    const folder: WorkflowFolder | undefined = await db.workflowFolders.get(cursor)
    if (!folder) break
    chain.unshift(folder)
    cursor = folder.parentFolderId
    depth += 1
  }
  return chain
}
