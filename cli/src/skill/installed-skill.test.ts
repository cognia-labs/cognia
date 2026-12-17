import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ensureCliDb, getOpenCliDbMode } from "../db/bootstrap"
import { listEnabledSkillsByIds, listSkills, upsertSkillByCanonicalId } from "@/lib/db/skills"
import { readEnabled } from "./skill-state"
import {
  inspectInstalledSkill,
  importInstalledSkill,
  enableInstalledSkill,
} from "./installed-skill"

jest.mock("../db/bootstrap", () => ({ ensureCliDb: jest.fn(), getOpenCliDbMode: jest.fn() }))
jest.mock("@/lib/db/projects", () => ({ findWorkspaceIdForPath: async () => "workspace" }))
jest.mock("@/lib/db/skills", () => ({
  listEnabledSkillsByIds: jest.fn(),
  listSkills: jest.fn(),
  upsertSkillByCanonicalId: jest.fn(),
}))

let root: string
let dir: string
let opts: { cwd: string; home: string; osHome: string }
const slug = "my-skill"
const manifest = "---\nname: my-skill\ndescription: Helpful\n---\n\nUse this skill."
const flush = jest.fn()
beforeEach(async () => {
  jest.resetAllMocks()
  root = await mkdtemp(path.join(tmpdir(), "cli-skill-"))
  opts = { cwd: path.join(root, "project"), home: path.join(root, "home"), osHome: root }
  dir = path.join(root, ".agents", "skills", slug)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "SKILL.md"), manifest)
  ;(ensureCliDb as jest.Mock).mockResolvedValue({ mode: "writer", flush })
  ;(getOpenCliDbMode as jest.Mock).mockReturnValue(null)
  ;(upsertSkillByCanonicalId as jest.Mock).mockImplementation(({ draft, canonicalId }) => {
    const skill = { ...draft, id: "db-id", canonicalId }
    ;(listSkills as jest.Mock).mockResolvedValue([skill])
    ;(listEnabledSkillsByIds as jest.Mock).mockResolvedValue([skill])
    ;(getOpenCliDbMode as jest.Mock).mockReturnValue("writer")
    return { skill }
  })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it("uses the real winning alias and persists the database id only after explicit permission", async () => {
  const alias = path.join(root, ".claude", "skills", slug)
  await mkdir(path.dirname(alias), { recursive: true })
  await symlink(dir, alias, "junction")
  await expect(inspectInstalledSkill(opts, slug, dir)).resolves.toMatchObject({
    status: "unimported",
  })
  expect(ensureCliDb).not.toHaveBeenCalled()
  await expect(importInstalledSkill(opts, slug, dir)).resolves.toMatchObject({
    status: "ready",
    id: "db-id",
    enabled: false,
    dir: alias,
  })
  expect(upsertSkillByCanonicalId).toHaveBeenCalledWith(
    expect.objectContaining({ canonicalId: "cli-disk:claude:my-skill" })
  )
  expect(flush).toHaveBeenCalledTimes(1)
  expect(readEnabled(opts.home)).toHaveProperty("size", 0)
  await expect(enableInstalledSkill(opts, slug, dir, "db-id")).resolves.toMatchObject({
    status: "ready",
    enabled: true,
  })
  expect([...readEnabled(opts.home)]).toEqual(["db-id"])
  expect(upsertSkillByCanonicalId).toHaveBeenCalledTimes(1)
})
it("does not grant access to a same-named project skill", async () => {
  const project = path.join(opts.cwd, ".cognia", "skills", slug)
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, "SKILL.md"), manifest)
  await expect(importInstalledSkill(opts, slug, dir)).resolves.toMatchObject({
    status: "shadowed",
    dir: project,
  })
  expect(upsertSkillByCanonicalId).not.toHaveBeenCalled()
})
it("distinguishes disabled discovery, missing files and unconfigured roots", async () => {
  await expect(
    inspectInstalledSkill({ ...opts, externalSkills: false }, slug, dir)
  ).resolves.toMatchObject({ status: "externalDisabled" })
  await expect(inspectInstalledSkill(opts, slug, root)).resolves.toMatchObject({
    status: "outsideRoots",
  })
  await rm(dir, { recursive: true })
  await expect(inspectInstalledSkill(opts, slug, dir)).resolves.toMatchObject({ status: "missing" })
  expect(ensureCliDb).not.toHaveBeenCalled()
})
it("refuses activation when workspace policy changes or the original import no longer matches", async () => {
  await importInstalledSkill(opts, slug, dir)
  await expect(enableInstalledSkill(opts, slug, dir, "wrong-id")).resolves.toMatchObject({
    status: "invalid",
  })
  ;(listEnabledSkillsByIds as jest.Mock).mockResolvedValue([])
  await expect(enableInstalledSkill(opts, slug, dir, "db-id")).resolves.toMatchObject({
    status: "disabled",
  })
  expect(readEnabled(opts.home).size).toBe(0)
})
it("rejects persistence failures and never enables a failed import", async () => {
  flush.mockRejectedValueOnce(new Error("no space"))
  await expect(importInstalledSkill(opts, slug, dir)).rejects.toThrow("no space")
  expect(readEnabled(opts.home).size).toBe(0)
})
