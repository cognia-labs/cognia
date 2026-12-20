import { z } from "zod"

const mockRunLarkCli = jest.fn()
jest.mock("./_helpers", () => ({
  ...jest.requireActual("./_helpers"),
  runLarkCli: (...args: unknown[]) => mockRunLarkCli(...args),
}))

import { createLarkSkillFactory } from "./_skill-factory"

beforeEach(() => {
  jest.clearAllMocks()
  mockRunLarkCli.mockResolvedValue({ ok: true })
})

describe("createLarkSkillFactory", () => {
  it("routes bypass confirmation mode and builds HITL surface for write skills", async () => {
    const mk = createLarkSkillFactory("lark.test")
    const skill = mk({
      id: "lark.test.write",
      mcpToolName: "lark_test_write",
      label: { en: "Write", "zh-CN": "写入" },
      description: { en: "Write item", "zh-CN": "写入项" },
      schema: z.object({ name: z.string() }),
      subcommand: ["test", "write"],
      mutation: "write",
      imAccess: "always",
      confirmSummary: (args) => ({ summary: `Write ${args.name}` }),
    })

    expect(skill.family).toBe("lark.test")
    expect(skill.hitlSurface?.({ name: "doc" })).toBeDefined()

    await skill.execute({ name: "doc" }, { sessionId: "s1", hitlBypass: true })
    expect(mockRunLarkCli).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["test", "write", "--name", "doc"],
        confirmed: true,
      })
    )
  })

  it("enforces destructive-only confirmation mode for lark.doc semantics", async () => {
    const mk = createLarkSkillFactory("lark.doc", { confirmMode: "destructive-only" })
    const writeSkill = mk({
      id: "lark.doc.update",
      mcpToolName: "lark_doc_update",
      label: { en: "Update", "zh-CN": "更新" },
      description: { en: "Update", "zh-CN": "更新" },
      schema: z.object({ id: z.string() }),
      subcommand: ["doc", "update"],
      mutation: "write",
      imAccess: "always",
    })
    const deleteSkill = mk({
      id: "lark.doc.delete",
      mcpToolName: "lark_doc_delete",
      label: { en: "Delete", "zh-CN": "删除" },
      description: { en: "Delete", "zh-CN": "删除" },
      schema: z.object({ id: z.string() }),
      subcommand: ["doc", "delete"],
      mutation: "destructive",
      imAccess: "opt-in",
    })

    await writeSkill.execute({ id: "d1" }, { sessionId: "s1", hitlBypass: true })
    expect(mockRunLarkCli).toHaveBeenLastCalledWith(expect.objectContaining({ confirmed: false }))

    await deleteSkill.execute({ id: "d1" }, { sessionId: "s1", humanConfirmed: true })
    expect(mockRunLarkCli).toHaveBeenLastCalledWith(expect.objectContaining({ confirmed: true }))
  })
})
