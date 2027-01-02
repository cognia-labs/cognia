import workflow from "./module"

describe("the workflow manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(workflow).toMatchObject({ id: "workflow", kind: "module", stage: "stable" })
    expect(workflow.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("requires OCR and Workflow evaluations alongside its optional ports", () => {
    expect(workflow.requires).toEqual([
      "ocr",
      "workflow-evaluation",
      "knowledge-base-revisions?",
      "interactive-page?",
      "bot-dispatch?",
      // A draft run outside the editor reads a playbook-derived row through
      // the playbooks' port, never the stale stored copy (WF-17).
      "fresh-workflows?",
      "squad-directory?",
      "openapi-directory?",
      "workflow-from-template?",
    ])
    expect(workflow.dependsOn).not.toContain("eval")
    expect(workflow.dependsOn).not.toContain("bot")
  })

  it("owns the companion pull of the workflow definitions a paired client mirrors", async () => {
    expect(workflow.syncHandlers?.tables).toEqual(["workflows", "workflowFolders"])
    const { syncHandlers } = await workflow.syncHandlers!.load()
    expect(Object.keys(syncHandlers)).toEqual(["workflows", "workflowFolders"])
  })

  it("contributes its prompts lazily", async () => {
    const { prompts } = await workflow.prompts!()
    expect(prompts.length).toBeGreaterThan(0)
  })

  it("contributes the built-in templates and the publication reconciliation as seeds", async () => {
    const { builtInSeeds } = await workflow.builtinSeeds!.load()
    expect(builtInSeeds.map(({ id, phase }) => [id, phase])).toEqual([
      ["templates", "catalog"],
      ["publications", "reconcile"],
    ])
  })
})
