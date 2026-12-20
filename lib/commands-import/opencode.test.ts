import { commandsFromOpencodeFiles } from "./opencode"

describe("commandsFromOpencodeFiles", () => {
  it("preserves OpenCode command metadata that Cognia understands", () => {
    expect(
      commandsFromOpencodeFiles("/opencode/commands", [
        {
          path: "/opencode/commands/test.md",
          content: "---\ndescription: Run tests\nmodel: anthropic/claude-sonnet-5\n---\nRun tests",
        },
      ])[0]
    ).toMatchObject({ name: "test", description: "Run tests", model: "anthropic/claude-sonnet-5" })
  })

  it("warns on V2 subagent field and normalizes V2 object model", () => {
    const draft = commandsFromOpencodeFiles("/opencode/commands", [
      {
        path: "/opencode/commands/audit.md",
        content:
          "---\ndescription: Audit\nsubagent: true\nmodel:\n  providerID: anthropic\n  model: claude-sonnet-5-5\n---\nAudit $ARGUMENTS",
      },
    ])[0]
    expect(draft.model).toBe("anthropic/claude-sonnet-5-5")
    expect(draft.warnings.some((w) => w.includes("subagent"))).toBe(true)
  })
})
