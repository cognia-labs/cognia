/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import {
  createCharacter,
  createCharacterVariant,
  resolveCharacterById,
  updateCharacter,
} from "@/lib/db/characters"
import { getDb } from "@/lib/db/schema"
import { createSkill, getSkill, updateSkill } from "@/lib/db/skills"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { PermissionError } from "@/lib/plugin/security/permission-guard"
import {
  AGENT_CONFIG_SUMMARY_MAX,
  AgentConfigConsentDeniedError,
  createAgentConfigAPI,
  type AgentConfigAPIDeps,
} from "./agent-config-api"

const mockList = jest.fn()
const mockRead = jest.fn()
jest.mock("@/lib/agent-config/surfaces", () => ({
  listAgentConfigSurfaces: (...args: unknown[]) => mockList(...args),
  readAgentConfigSurface: (...args: unknown[]) => mockRead(...args),
}))
const mockFacts = jest.fn()
jest.mock("@/lib/agent-config/facts", () => ({
  readAgentConfigFacts: (...args: unknown[]) => mockFacts(...args),
}))
const mockRefs = jest.fn()
jest.mock("@/lib/agent-config/references", () => ({
  checkAgentConfigReferences: (...args: unknown[]) => mockRefs(...args),
}))
const mockProvenance = jest.fn()
jest.mock("@/lib/agent-config/provenance", () => ({
  readAgentConfigProvenance: (...args: unknown[]) => mockProvenance(...args),
}))
const mockApply = jest.fn()
jest.mock("@/lib/agent-config/apply", () => ({
  AgentConfigEditError: class extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
    }
  },
  applyAgentConfigEdit: (...args: unknown[]) => mockApply(...args),
}))

const PLUGIN = "governance-test"

function apiWith(permissions: string[], deps: AgentConfigAPIDeps = {}) {
  getPermissionGuard().registerPlugin(PLUGIN, permissions as never)
  return createAgentConfigAPI(PLUGIN, deps)
}

/** The guard refuses synchronously; fold that into the promise the caller awaits. */
function attempt<T>(call: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(call)
}

beforeEach(() => {
  jest.clearAllMocks()
  resetPermissionGuard()
})

describe("ctx.agentConfig reads", () => {
  it("passes the workspace scope through and maps a missing surface to null", async () => {
    mockList.mockResolvedValue({ workspaceId: "ws", surfaces: [], failed: [] })
    mockRead.mockResolvedValue(undefined)
    mockFacts.mockResolvedValue({ hooks: [] })
    mockRefs.mockResolvedValue({ paths: [], scripts: [] })
    mockProvenance.mockResolvedValue(null)
    const api = apiWith(["agent-config:read"])
    await api.listSurfaces({ workspaceId: "ws" })
    expect(mockList).toHaveBeenCalledWith("ws")
    expect(await api.readSurface("skill:s1", { workspaceId: null })).toBeNull()
    expect(mockRead).toHaveBeenCalledWith("skill:s1", null)
    await api.readFacts()
    expect(mockFacts).toHaveBeenCalledWith(undefined)
    await api.checkReferences({ paths: ["a"] })
    expect(mockRefs).toHaveBeenCalledWith({ paths: ["a"] })
    expect(await api.readProvenance("instruction-file:x|y")).toBeNull()
  })

  it("refuses every read without agent-config:read", async () => {
    const api = apiWith([])
    await expect(attempt(() => api.listSurfaces())).rejects.toBeInstanceOf(PermissionError)
    await expect(attempt(() => api.readFacts())).rejects.toBeInstanceOf(PermissionError)
    expect(mockList).not.toHaveBeenCalled()
  })

  it("rejects malformed keys before reaching the host", async () => {
    const api = apiWith(["agent-config:read"])
    await expect(api.readSurface("nokey")).rejects.toThrow("surface key")
    expect(mockRead).not.toHaveBeenCalled()
  })

  it("redacts for a model without a permission and keeps line count", () => {
    const api = apiWith([])
    const out = api.redactForModel("a\nmail me@example.com\nc")
    expect(out?.split("\n")).toHaveLength(3)
    expect(out).not.toContain("me@example.com")
  })
})

describe("ctx.agentConfig.applyEdit", () => {
  const edit = { key: "skill:s1", text: "new", version: "v1", summary: "  Remove a dated rule  " }

  beforeEach(() => {
    mockRead.mockResolvedValue({ text: "old", version: "v1" })
  })

  describe("character customizations", () => {
    let baseId: string
    const change = () => ({
      key: `character:${baseId}`,
      text: "Approved",
      expectedText: "Shipped",
      summary: "Revise prompt",
    })

    async function addVariant() {
      const variant = await createCharacterVariant(baseId, "Mine")
      await updateCharacter(variant.id, { systemPrompt: "Personal" })
      return variant.id
    }

    beforeEach(async () => {
      const base = await createCharacter({ name: "Base", systemPrompt: "Shipped" })
      baseId = base.id
      await getDb().characters.update(baseId, { isBuiltIn: true })
      mockRead.mockImplementation(
        jest.requireActual("@/lib/agent-config/surfaces").readAgentConfigSurface
      )
      mockApply.mockImplementation(
        jest.requireActual("@/lib/agent-config/apply").applyAgentConfigEdit
      )
    })

    afterEach(async () => {
      mockApply.mockReset()
      mockRead.mockReset()
      await getDb()
        .characters.filter((row) => row.id === baseId || row.variant?.baseId === baseId)
        .delete()
    })

    it("shows the variant being overwritten and updates only that variant", async () => {
      const id = await addVariant()
      const key = `character:${id}`
      const requestConsent = jest.fn(async () => true)
      const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
      await expect(api.applyEdit(change())).resolves.toEqual({ key })
      expect(requestConsent).toHaveBeenCalledWith(
        expect.objectContaining({
          key,
          reason: expect.stringContaining(key),
          preview: "-1 Personal\n+1 Approved",
        })
      )
      expect((await resolveCharacterById(id))?.systemPrompt).toBe("Approved")
      expect((await resolveCharacterById(baseId))?.systemPrompt).toBe("Shipped")
    })

    it("serializes two approvals to create the first customized prompt", async () => {
      let release!: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      let approvals = 0
      const api = apiWith(["agent-config:read", "agent-config:write"], {
        requestConsent: async ({ key }) => {
          expect(key).toBe(change().key)
          if (++approvals === 2) release()
          await ready
          return true
        },
      })
      const results = await Promise.allSettled(
        ["First", "Second"].map((text) => api.applyEdit({ ...change(), text }))
      )
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "fulfilled" }),
          expect.objectContaining({
            status: "rejected",
            reason: expect.objectContaining({ code: "agent_config_stale" }),
          }),
        ])
      )
      expect(
        await getDb()
          .characters.filter((row) => row.variant?.baseId === baseId)
          .count()
      ).toBe(1)
    })

    it.each(["changed", "new", "replaced", "base"])(
      "refuses a %s prompt target after approval",
      async (scenario) => {
        const id = scenario === "new" ? undefined : await addVariant()
        let target = id
        const api = apiWith(["agent-config:read", "agent-config:write"], {
          requestConsent: async () => {
            if (scenario === "base") {
              await getDb().characters.update(baseId, { systemPrompt: "Updated base" })
            } else if (id && scenario === "changed") {
              await updateCharacter(id, { systemPrompt: "Concurrent" })
            } else {
              if (id) await getDb().characters.delete(id)
              target = await addVariant()
            }
            return true
          },
        })
        await expect(api.applyEdit(change())).rejects.toMatchObject({ code: "agent_config_stale" })
        expect((await resolveCharacterById(target!))?.systemPrompt).toBe(
          scenario === "changed" ? "Concurrent" : "Personal"
        )
      }
    )
  })

  it("serializes edits approved against the same Skill text", async () => {
    const row = await createSkill({ name: "Concurrent", content: "original" })
    const key = `skill:${row.id}`
    let release!: () => void
    let approved = 0
    const ready = new Promise<void>((resolve) => {
      release = resolve
    })
    const api = apiWith(["agent-config:read", "agent-config:write"], {
      requestConsent: async () => {
        if (++approved === 2) release()
        await ready
        return true
      },
    })
    mockRead.mockResolvedValue({ key, text: row.content })
    mockApply.mockImplementation(
      jest.requireActual("@/lib/agent-config/apply").applyAgentConfigEdit
    )
    try {
      const attempts = await Promise.allSettled(
        ["v2a", "v2b"].map((text) =>
          api.applyEdit({ key, text, expectedText: row.content, summary: "Confirm" })
        )
      )
      expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1)
      expect(["v2a", "v2b"]).toContain((await getSkill(row.id))?.content)
    } finally {
      mockApply.mockReset()
      await getDb().skills.delete(row.id)
    }
  })

  it("rolls a Skill edit back when its confirmed copy or the owner write fails", async () => {
    const row = await createSkill({ name: "Move", content: "preserve" })
    const key = `skill:${row.id}`
    const copy = { key: "skill:target", text: "copied" }
    const api = apiWith(["agent-config:read", "agent-config:write"], {
      requestConsent: async () => true,
    })
    mockRead.mockResolvedValueOnce({ key, text: row.content }).mockResolvedValueOnce(copy)
    mockApply.mockImplementationOnce(async () => {
      await updateSkill(row.id, { content: "changed" })
      throw new Error("write failed")
    })
    try {
      await expect(
        api.applyEdit({ key, text: "changed", requiredCopies: [copy], summary: "Confirm" })
      ).rejects.toThrow("write failed")
      expect((await getSkill(row.id))?.content).toBe("preserve")
    } finally {
      await getDb().skills.delete(row.id)
    }
  })

  it("binds the reviewed source and every destination while consent is open", async () => {
    const target = { key: "skill:target", text: "with rule" }
    const api = apiWith(["agent-config:read", "agent-config:write"], {
      requestConsent: async () => {
        target.text = "reverted"
        return true
      },
    })
    mockRead.mockImplementation(async (key: string) =>
      key === edit.key ? { key, text: "old", version: "v1" } : { key, text: "reverted" }
    )
    await expect(api.applyEdit({ ...edit, requiredCopies: [target] })).rejects.toMatchObject({
      code: "agent_config_stale",
    })
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("does not write after consent is cancelled", async () => {
    const controller = new AbortController()
    const api = apiWith(["agent-config:read", "agent-config:write"], {
      requestConsent: async () => {
        controller.abort()
        return true
      },
    })
    await expect(api.applyEdit({ ...edit, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("does not ask to overwrite a different revision or make an inactive copy of a move", async () => {
    const requestConsent = jest.fn(async () => true)
    const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
    await expect(api.applyEdit({ ...edit, expectedText: "other" })).rejects.toMatchObject({
      code: "agent_config_stale",
    })
    mockRead.mockResolvedValueOnce({ text: "old", version: "v1", readOnlyReason: "built-in" })
    await expect(api.applyEdit({ ...edit, requireInPlace: true })).rejects.toMatchObject({
      code: "agent_config_not_editable",
    })
    expect(requestConsent).not.toHaveBeenCalled()
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("holds the reviewed edit stable while waiting for approval", async () => {
    const pending = { ...edit }
    const requestConsent = jest.fn(async () => {
      pending.text = "unreviewed"
      return true
    })
    const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
    mockRead.mockResolvedValue({ text: "head\nold\ntail", version: "v1" })
    mockApply.mockResolvedValueOnce({ key: edit.key })
    pending.text = "head\nnew\ntail"
    await api.applyEdit(pending)
    expect(requestConsent).toHaveBeenCalledWith(
      expect.objectContaining({ preview: "-2 old\n+2 new" })
    )
    expect(mockApply).toHaveBeenCalledWith(expect.objectContaining({ text: "head\nnew\ntail" }), {
      text: "head\nold\ntail",
      version: "v1",
    })
  })

  it("skips the prompt for a conflicting or missing source", async () => {
    const requestConsent = jest.fn(async () => true)
    const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
    mockRead
      .mockResolvedValueOnce({ text: "changed", version: "v2" })
      .mockResolvedValueOnce(undefined)
    await expect(api.applyEdit(edit)).rejects.toMatchObject({ code: "agent_config_stale" })
    await expect(api.applyEdit(edit)).rejects.toMatchObject({ code: "agent_config_not_found" })
    expect(requestConsent).not.toHaveBeenCalled()
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("asks the user per surface, then writes through the owner", async () => {
    const requestConsent = jest.fn(async () => true)
    mockApply.mockResolvedValue({ key: "skill:s1", version: "v2" })
    const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
    expect(await api.applyEdit(edit)).toEqual({ key: "skill:s1", version: "v2" })
    expect(requestConsent).toHaveBeenCalledWith({
      pluginId: PLUGIN,
      key: "skill:s1",
      reason: "Remove a dated rule\nskill:s1",
      preview: "-1 old\n+1 new",
    })
    expect(mockApply).toHaveBeenCalledWith(
      {
        ...edit,
        workspaceId: null,
        expectedText: "old",
        summary: "Remove a dated rule",
      },
      { text: "old", version: "v1" }
    )
  })

  it("writes nothing when the user declines", async () => {
    const api = apiWith(["agent-config:read", "agent-config:write"], {
      requestConsent: async () => false,
    })
    await expect(api.applyEdit(edit)).rejects.toBeInstanceOf(AgentConfigConsentDeniedError)
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("needs the write permission and a summary, and clips long summaries", async () => {
    const requestConsent = jest.fn(async () => true)
    const readOnly = apiWith(["agent-config:read"], { requestConsent })
    await expect(attempt(() => readOnly.applyEdit(edit))).rejects.toBeInstanceOf(PermissionError)
    expect(requestConsent).not.toHaveBeenCalled()

    const api = apiWith(["agent-config:read", "agent-config:write"], { requestConsent })
    await expect(api.applyEdit({ ...edit, summary: "   " })).rejects.toThrow("summary")
    mockApply.mockResolvedValue({ key: "skill:s1" })
    await api.applyEdit({ ...edit, summary: "x".repeat(AGENT_CONFIG_SUMMARY_MAX + 50) })
    expect(mockApply.mock.calls[0]?.[0].summary).toHaveLength(AGENT_CONFIG_SUMMARY_MAX)
  })
})
