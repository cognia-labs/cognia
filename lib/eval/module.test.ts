import evalModule from "./module"

describe("eval module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(evalModule).toMatchObject({ id: "eval", kind: "module", stage: "stable" })
    expect(evalModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("claims the paths the ownership table used to split out for it", () => {
    expect(evalModule.owns).toEqual([
      "lib/ai/eval/",
      "lib/plugin/eval/",
      "components/settings/eval/",
      // No other module uses it, so it moved with eval (ADR-0250 §14, G4).
      "lib/db/eval-dataset-versions.ts",
    ])
  })

  it("claims every eval table, and only those", () => {
    expect(evalModule.tables?.length).toBe(20)
    for (const table of evalModule.tables ?? []) expect(table).toMatch(/^eval[A-Z]/)
  })

  it("claims its settings key for the eval section", () => {
    expect(evalModule.settings).toEqual({ keys: ["evalSettings"] })
  })

  it("provides twin benchmarks, Prompt Center comparisons and Workflow evaluations", async () => {
    expect(evalModule.provides?.map((entry) => entry.port)).toEqual([
      "eval-benchmarks",
      "prompt-evaluation",
      "workflow-evaluation",
    ])
    const comparison = evalModule.provides?.find((entry) => entry.port === "prompt-evaluation")
    const loaded = (await comparison?.load()) as unknown as { port?: Record<string, unknown> }
    expect(Object.keys(loaded.port ?? {}).sort()).toEqual(["Evidence", "Launcher"])
  })

  it("contributes no search provider or slash command", () => {
    expect("searchProviders" in evalModule).toBe(false)
    expect("slashCommands" in evalModule).toBe(false)
  })

  it("drains the online-evaluation queue on the renderer hosts and says why not on the brain", () => {
    const [runtime] = evalModule.runtimes
    expect(runtime).toMatchObject({
      name: "online-eval",
      criticality: "optional",
      adapters: { desktop: "./runtime/online-eval", mobile: "./runtime/online-eval" },
    })
    expect(runtime.adapters).not.toHaveProperty("brain")
    expect(runtime.absent?.brain).toMatch(/span feed/)
  })
})
