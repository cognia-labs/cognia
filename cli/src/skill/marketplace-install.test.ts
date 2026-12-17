import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, rename } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { computeSkillsShFilesHash } from "@/lib/skills/skillssh-install"
import { resolveSkillSource, type SkillReview } from "./marketplace"
import { installReviewedSkill, existingSkill } from "./marketplace-install"

let home: string
const slug = "test-install"
const manifest = "---\nname: test-install\ndescription: Demo\n---\n\nTest the result."
const item = resolveSkillSource("owner/repo/" + slug)
async function snapshot(body = manifest): Promise<SkillReview> {
  const files = [
    { path: "SKILL.md", contents: body },
    { path: "assets/hello.txt", contents: "Hello!" },
  ]
  return {
    item,
    slug,
    files,
    hash: await computeSkillsShFilesHash(files),
    warnings: [],
    risk: "unknown",
  }
}
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "skill-review-"))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})
it("commits only the snapshot reviewed and requires fresh approval after target changes", async () => {
  const review = await snapshot()
  expect(await existingSkill(home, slug)).toBeNull()
  const dir = await installReviewedSkill(home, review, null)
  expect(await readFile(path.join(dir, "assets/hello.txt"), "utf8")).toEqual("Hello!")
  const previous = await existingSkill(home, slug)
  expect(previous?.hash).toEqual(review.hash)
  const update = await snapshot(manifest + " New.")
  await expect(installReviewedSkill(home, update, null)).rejects.toMatchObject({ code: "changed" })
  await writeFile(path.join(dir, "SKILL.md"), "edited")
  await expect(installReviewedSkill(home, update, previous)).rejects.toMatchObject({
    code: "changed",
  })
  expect(await readFile(path.join(dir, "SKILL.md"), "utf8")).toBe("edited")
  const fresh = await existingSkill(home, slug)
  await installReviewedSkill(home, update, fresh)
  expect(await readFile(path.join(dir, "SKILL.md"), "utf8")).toBe(manifest + " New.")
})
it("rejects a modified file set before any write and respects cancellation", async () => {
  const review = await snapshot()
  review.files[0].contents += "other"
  await expect(installReviewedSkill(home, review, null)).rejects.toMatchObject({ code: "changed" })
  const signal = AbortSignal.abort()
  await expect(installReviewedSkill(home, await snapshot(), null, signal)).rejects.toThrow()
  expect(await existingSkill(home, slug)).toBeNull()
})
it("serializes two conflicting installations", async () => {
  const review = await snapshot()
  const result = await Promise.allSettled([
    installReviewedSkill(home, review, null),
    installReviewedSkill(home, review, null),
  ])
  expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  expect((await existingSkill(home, slug))?.hash).toBe(review.hash)
})
it("restores the previous folder after a failed swap", async () => {
  const previous = await snapshot()
  const live = await installReviewedSkill(home, previous, null)
  await expect(
    installReviewedSkill(
      home,
      await snapshot(manifest + " new"),
      await existingSkill(home, slug),
      undefined,
      async (from, to) => {
        if (String(from).endsWith(path.sep + "new")) throw new Error("disk")
        return rename(from, to)
      }
    )
  ).rejects.toThrow()
  expect(await readFile(path.join(live, "SKILL.md"), "utf8")).toEqual(manifest)
})
it("rejects symlink roots and non-skill targets", async () => {
  const outside = path.join(home, "outside")
  await mkdir(outside)
  const root = path.join(home, "skills")
  await symlink(outside, root, "junction")
  await expect(installReviewedSkill(home, await snapshot(), null)).rejects.toMatchObject({
    code: "unsafe",
  })
  await rm(root, { recursive: true, force: true })
  await mkdir(path.join(root, slug), { recursive: true })
  await expect(existingSkill(home, slug)).rejects.toMatchObject({ code: "unsafe" })
})

it("can recover the previous folder and clean an interrupted staging tree", async () => {
  const prior = await snapshot()
  const live = await installReviewedSkill(home, prior, null)
  const transaction = path.join(home, ".skill-installs", slug)
  await rename(live, path.join(transaction, "previous"))
  await mkdir(path.join(transaction, "new"))
  await writeFile(path.join(transaction, "new", "stale.txt"), "unfinished")
  const existing = await existingSkill(home, slug)
  expect(existing?.hash).toBe(prior.hash)
  const update = await snapshot(manifest + " next")
  await expect(installReviewedSkill(home, update, null)).rejects.toMatchObject({ code: "changed" })
  expect(await readFile(path.join(live, "SKILL.md"), "utf8")).toBe(manifest)
  await installReviewedSkill(home, update, existing)
  expect(await existingSkill(home, slug)).toMatchObject({ hash: update.hash })
})
it("round-trips a skill and its resources through the real CLI database and next /skill discovery", async () => {
  const { disposeOpenCliDb } = await import("../db/bootstrap")
  const { enableInstalledSkill, importInstalledSkill } = await import("./installed-skill")
  const opts = { home, osHome: home, cwd: path.join(home, "project"), externalSkills: false }
  try {
    const first = await snapshot()
    const live = await installReviewedSkill(home, first, null)
    const result = await importInstalledSkill(opts, slug, live, undefined, {
      marketplaceHash: first.hash,
      marketplaceSkillId: first.item.sourceId,
    })
    if (result.status !== "ready") throw new Error(result.status)
    expect(result.enabled).toBe(false)
    const { listResourcesForSkill } = await import("@/lib/db/skill-resources")
    const { listSkills } = await import("@/lib/db/skills")
    const { readEnabled } = await import("./skill-state")
    const { skillList } = await import("../tui/runtime/skill-controller")
    expect(await listResourcesForSkill(result.id)).toEqual([
      expect.objectContaining({ path: "assets/hello.txt" }),
    ])
    await enableInstalledSkill(opts, slug, live, result.id)
    const dispatch = jest.fn()
    await skillList({ ...opts, dispatch })
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "OVERLAY_OPEN" }))
    expect(
      (await listSkills()).filter((s) => s.canonicalId === "cli-disk:global:test-install")
    ).toEqual([
      expect.objectContaining({
        id: result.id,
        marketplaceSkillId: item.sourceId,
        marketplaceHash: first.hash,
      }),
    ])
    expect(readEnabled(home).has(result.id)).toBe(true)
    const next = await snapshot(manifest + " update")
    await expect(
      installReviewedSkill(
        home,
        next,
        await existingSkill(home, slug),
        undefined,
        async (from, to) => {
          if (String(from).endsWith(path.sep + "new")) throw new Error("disk")
          await rename(from, to)
        }
      )
    ).rejects.toThrow("disk")
    expect(readEnabled(home).has(result.id)).toBe(true)
    await installReviewedSkill(home, next, await existingSkill(home, slug))
    expect(readEnabled(home).has(result.id)).toBe(false)
    await expect(importInstalledSkill(opts, slug, live)).resolves.toMatchObject({
      id: result.id,
      enabled: false,
    })
    // Running from the OS home can present the same installation through the
    // higher-priority project root. Replacing it must clear both approvals.
    await mkdir(opts.cwd)
    await symlink(home, path.join(opts.cwd, ".cognia"), "junction")
    const alias = await importInstalledSkill(opts, slug, live)
    if (alias.status !== "ready") throw new Error(alias.status)
    await enableInstalledSkill(opts, slug, live, alias.id)
    expect(readEnabled(home).has(alias.id)).toBe(true)
    await installReviewedSkill(home, first, await existingSkill(home, slug))
    expect(readEnabled(home).has(alias.id)).toBe(false)
  } finally {
    await disposeOpenCliDb()
  }
}, 20000)
