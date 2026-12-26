// Workflow library folders: create, save under an id, list, rename, delete
// (what the folder holds moves up) and the getFolderPath walker.

import {
  createFolder,
  deleteFolder,
  getFolder,
  getFolderPath,
  listChildFolders,
  listFolders,
  renameFolder,
  saveFolder,
} from "./workflow-folders"
import { createWorkflow, listWorkflowsInFolder } from "./workflows"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().workflows.clear()
  await getDb().workflowFolders.clear()
  await getDb().syncTombstones.clear()
})
afterAll(dbFixture.dispose)

describe("createFolder", () => {
  it("inserts a row with root default and trims the name", async () => {
    const f = await createFolder({ name: "  Reports  " })
    expect(f.id).toMatch(/^wff_/)
    expect(f.name).toBe("Reports")
    expect(f.parentFolderId).toBe(ROOT_FOLDER_ID)
    expect(f.createdAt).toBe(f.updatedAt)
  })

  it("falls back to 'Untitled folder' on empty name and honors parent/color/icon", async () => {
    const parent = await createFolder({ name: "Parent" })
    const child = await createFolder({
      name: "   ",
      parentFolderId: parent.id,
      color: "blue",
      icon: "star",
    })
    expect(child.name).toBe("Untitled folder")
    expect(child.parentFolderId).toBe(parent.id)
    expect(child.color).toBe("blue")
    expect(child.icon).toBe("star")
  })
})

describe("listFolders / listChildFolders", () => {
  it("listFolders returns every folder ordered by name", async () => {
    await createFolder({ name: "Charlie" })
    await createFolder({ name: "Alpha" })
    await createFolder({ name: "Bravo" })
    const names = (await listFolders()).map((f) => f.name)
    expect(names).toEqual(["Alpha", "Bravo", "Charlie"])
  })

  it("listChildFolders returns only direct children sorted by name", async () => {
    const parent = await createFolder({ name: "Parent" })
    await createFolder({ name: "Zeta", parentFolderId: parent.id })
    await createFolder({ name: "Beta", parentFolderId: parent.id })
    await createFolder({ name: "RootSibling" })
    const children = await listChildFolders(parent.id)
    expect(children.map((f) => f.name)).toEqual(["Beta", "Zeta"])
    const roots = await listChildFolders(ROOT_FOLDER_ID)
    expect(roots.map((f) => f.name)).toEqual(["Parent", "RootSibling"])
  })
})

describe("saveFolder", () => {
  it("creates a folder under the id it is given, then brings that one up to date", async () => {
    const created = await saveFolder({ id: "wff_phone", name: "Phone", parentFolderId: "root" })
    expect(created).toMatchObject({ id: "wff_phone", name: "Phone", parentFolderId: "root" })
    const saved = await saveFolder({ id: "wff_phone", name: "Renamed", parentFolderId: "root" })
    expect(saved.createdAt).toBe(created.createdAt)
    expect(await listFolders()).toEqual([saved])
  })
})

describe("renameFolder", () => {
  it("trims, bumps updatedAt and keeps the rest", async () => {
    const f = await createFolder({ name: "Old", color: "blue" })
    await new Promise((r) => setTimeout(r, 5))
    const renamed = await renameFolder(f.id, "  New  ")
    expect(renamed).toMatchObject({ id: f.id, name: "New", color: "blue" })
    expect(renamed!.updatedAt).toBeGreaterThan(f.updatedAt)
    expect(await getFolder(f.id)).toEqual(renamed)
  })

  it("answers undefined for a folder that is gone", async () => {
    await expect(renameFolder("wff_missing", "New")).resolves.toBeUndefined()
    expect(await listFolders()).toEqual([])
  })
})

describe("deleteFolder", () => {
  it("lifts child folders and workflows up to the parent, and leaves a tombstone", async () => {
    const parent = await createFolder({ name: "Parent" })
    const mid = await createFolder({ name: "Mid", parentFolderId: parent.id })
    const child = await createFolder({ name: "Child", parentFolderId: mid.id })
    const wf = await createWorkflow({ name: "WF", folderId: mid.id })

    await expect(deleteFolder(mid.id)).resolves.toMatchObject({ id: mid.id, name: "Mid" })

    expect(await getFolder(mid.id)).toBeUndefined()
    expect((await getFolder(child.id))?.parentFolderId).toBe(parent.id)
    expect((await listWorkflowsInFolder(parent.id)).map((w) => w.id)).toEqual([wf.id])
    expect(await getDb().syncTombstones.toArray()).toEqual([
      expect.objectContaining({ table: "workflowFolders", id: mid.id }),
    ])
  })

  it("is a no-op on a missing folder", async () => {
    await expect(deleteFolder("wff_missing")).resolves.toBeUndefined()
    expect(await getDb().syncTombstones.count()).toBe(0)
  })
})

// A client's folder and what it files in it reach the Host separately.
describe("what is filed in a folder that is not here", () => {
  it("is in the root until the folder arrives", async () => {
    const lost = await createWorkflow({ name: "Lost", folderId: "wff_late" })
    await createFolder({ name: "Inner", parentFolderId: "wff_late" })
    expect((await listWorkflowsInFolder(ROOT_FOLDER_ID)).map((w) => w.id)).toEqual([lost.id])
    expect((await listChildFolders(ROOT_FOLDER_ID)).map((f) => f.name)).toEqual(["Inner"])

    await saveFolder({ id: "wff_late", name: "Late", parentFolderId: ROOT_FOLDER_ID })
    expect(await listWorkflowsInFolder(ROOT_FOLDER_ID)).toEqual([])
    expect((await listChildFolders(ROOT_FOLDER_ID)).map((f) => f.name)).toEqual(["Late"])
    expect((await listWorkflowsInFolder("wff_late")).map((w) => w.id)).toEqual([lost.id])
  })
})

describe("getFolderPath", () => {
  it("returns the chain from topmost ancestor down to the target", async () => {
    const a = await createFolder({ name: "A" })
    const b = await createFolder({ name: "B", parentFolderId: a.id })
    const c = await createFolder({ name: "C", parentFolderId: b.id })
    const path = await getFolderPath(c.id)
    expect(path.map((f) => f.name)).toEqual(["A", "B", "C"])
  })

  it("returns an empty array for the root sentinel and for a missing folder", async () => {
    expect(await getFolderPath(ROOT_FOLDER_ID)).toEqual([])
    expect(await getFolderPath("wff_missing")).toEqual([])
  })
})
