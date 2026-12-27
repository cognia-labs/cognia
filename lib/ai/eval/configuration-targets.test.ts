import type { EvalConfigurationTarget } from "./recommendation-application"
import { createEvalConfigurationApplicationDeps } from "./configuration-targets"

const unusedDeps: Parameters<typeof createEvalConfigurationApplicationDeps>[0] = {
  getSettings: async () => ({}) as never,
  saveSettings: async () => ({}) as never,
  getCharacter: async () => undefined,
  updateCharacter: async () => {},
  getWorkflow: async () => undefined,
  updateWorkflow: async () => undefined,
  saveRecord: async () => {},
  getRecord: async () => undefined,
  updateRecord: async () => {},
  now: () => 1,
  newId: () => "apply",
}

describe("evaluation recommendation configuration targets", () => {
  it("reads and writes every explicit supported target through its canonical store", async () => {
    const writes: Array<{ target: string; value: Record<string, unknown> }> = []
    const deps = createEvalConfigurationApplicationDeps({
      getSettings: async () =>
        ({
          defaultProvider: "old-provider",
          defaultModel: "old-model",
          routingConfig: { strategy: "balanced" },
        }) as never,
      saveSettings: async (patch) => {
        writes.push({ target: "settings", value: patch as Record<string, unknown> })
        return {} as never
      },
      getCharacter: async () =>
        ({
          id: "char",
          model: "old-model",
          providerId: "old-provider",
          systemPrompt: "old",
        }) as never,
      updateCharacter: async (_id, patch) =>
        void writes.push({ target: "character", value: patch as never }),
      getWorkflow: async () =>
        ({ id: "workflow", settings: { concurrency: 1 }, nodes: [], edges: [] }) as never,
      updateWorkflow: async (_id, patch) => {
        writes.push({ target: "workflow", value: patch as never })
        return {} as never
      },
      saveRecord: async () => {},
      getRecord: async () => undefined,
      updateRecord: async () => {},
      now: () => 1,
      newId: () => "apply",
    })

    const targets: Array<[EvalConfigurationTarget, Record<string, unknown>]> = [
      [
        { targetType: "default-model", targetId: "global" },
        { providerId: "p", modelId: "m" },
      ],
      [
        { targetType: "character", targetId: "char" },
        { model: "m", providerId: "p", systemPrompt: "new" },
      ],
      [{ targetType: "workflow", targetId: "workflow" }, { settings: { concurrency: 2 } }],
      [{ targetType: "routing-policy", targetId: "global" }, { strategy: "quality" }],
    ]

    await expect(deps.read({ targetType: "character", targetId: "char" })).resolves.toEqual({
      model: "old-model",
      providerId: "old-provider",
      systemPrompt: "old",
    })
    for (const [target, value] of targets) {
      expect(await deps.read(target)).toBeDefined()
      await deps.write(target, value)
    }
    expect(writes).toEqual([
      { target: "settings", value: { defaultProvider: "p", defaultModel: "m" } },
      { target: "character", value: { model: "m", providerId: "p", systemPrompt: "new" } },
      { target: "workflow", value: { settings: { concurrency: 2 } } },
      { target: "settings", value: { routingConfig: { strategy: "quality" } } },
    ])
  })

  it("rejects missing targets and invalid default model payloads", async () => {
    const deps = createEvalConfigurationApplicationDeps({
      getSettings: async () => ({}) as never,
      saveSettings: async () => ({}) as never,
      getCharacter: async () => undefined,
      updateCharacter: async () => {},
      getWorkflow: async () => undefined,
      updateWorkflow: async () => undefined,
      saveRecord: async () => {},
      getRecord: async () => undefined,
      updateRecord: async () => {},
      now: () => 1,
      newId: () => "apply",
    })

    await expect(deps.read({ targetType: "character", targetId: "missing" })).rejects.toThrow(
      /not found/
    )
    await expect(
      deps.write({ targetType: "default-model", targetId: "global" }, { modelId: "m" })
    ).rejects.toThrow(/providerId/)
  })

  it("reads and writes an agent's evolved harness through the effective agent", async () => {
    const patches: unknown[] = []
    const deps = createEvalConfigurationApplicationDeps({
      getSettings: async () => ({}) as never,
      saveSettings: async () => ({}) as never,
      getCharacter: async () => undefined,
      resolveCharacter: async (id) =>
        id === "agent"
          ? ({ id, systemPrompt: "p", harness: { memory: "m" }, skillIds: ["s"] } as never)
          : undefined,
      updateCharacter: async (_id, patch) => void patches.push(patch),
      getWorkflow: async () => undefined,
      updateWorkflow: async () => undefined,
      saveRecord: async () => {},
      getRecord: async () => undefined,
      updateRecord: async () => {},
      now: () => 1,
      newId: () => "apply",
    })
    expect(await deps.read({ targetType: "agent-harness", targetId: "agent" })).toEqual({
      systemPrompt: "p",
      harness: { memory: "m" },
      skillIds: ["s"],
    })
    await deps.write(
      { targetType: "agent-harness", targetId: "agent" },
      { systemPrompt: "q", harness: null, skillIds: [] }
    )
    expect(patches).toEqual([{ systemPrompt: "q", harness: undefined, skillIds: [] }])
    await expect(deps.read({ targetType: "agent-harness", targetId: "gone" })).rejects.toThrow(
      /not found/
    )
  })

  it("reads the model an agent runs on, wherever its editor stored it", async () => {
    const deps = createEvalConfigurationApplicationDeps({
      ...unusedDeps,
      getCharacter: async () =>
        ({ model: "old", providerId: "openai", modelRouting: { execute: "gpt" } }) as never,
    })
    await expect(deps.read({ targetType: "character", targetId: "char" })).resolves.toEqual({
      model: "gpt",
      providerId: "openai",
    })
  })

  it("restores an app that had no default model, but refuses half a pair", async () => {
    const saved: unknown[] = []
    const deps = createEvalConfigurationApplicationDeps({
      ...unusedDeps,
      saveSettings: async (patch) => {
        saved.push(patch)
        return {} as never
      },
    })
    const target = { targetType: "default-model", targetId: "global" } as const
    await deps.write(target, await deps.read(target))
    expect(saved).toEqual([{ defaultProvider: undefined, defaultModel: undefined }])
    await expect(deps.write(target, { providerId: "p" })).rejects.toThrow(/modelId/)
  })
})
