import { assertBootstrapAgent, BootstrapAgentValidationError } from "./bootstrap-agent"
import { effectiveSetupReuse } from "./setup-reuse"
import { validateSetupReusePath } from "./setup-reuse-path"

const agent = (inputs: string[]) => ({
  enabled: true,
  task: "Install the tools",
  model: "model-1",
  baseUrl: "https://models.example.com/v1",
  checks: [{ name: "ready", command: "true" }],
  reuse: { inputs },
})

describe("validateSetupReusePath", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm-lock.yaml"],
    ["./package.json", "package.json"],
    ["node_modules/", "node_modules"],
    [".tools/versions", ".tools/versions"],
    ["apps\\web\\package.json", "apps/web/package.json"],
  ])("accepts %s as %s, when saving and when running", (raw, path) => {
    expect(validateSetupReusePath(raw)).toEqual({ ok: true, path })
    const bootstrapAgent = agent([raw])
    expect(() => assertBootstrapAgent(bootstrapAgent)).not.toThrow()
    expect(effectiveSetupReuse({ bootstrapAgent })?.inputs).toEqual([path])
  })

  it.each([
    "",
    "   ",
    "/etc/passwd",
    "C:/Windows",
    "C:\\Windows",
    "../outside",
    "a/../../b",
    "a//b",
    "a\0b",
  ])("refuses %p, when saving and when running", (raw) => {
    expect(validateSetupReusePath(raw)).toEqual({ ok: false })
    const bootstrapAgent = agent([raw])
    expect(() => assertBootstrapAgent(bootstrapAgent)).toThrow(BootstrapAgentValidationError)
    expect(() => effectiveSetupReuse({ bootstrapAgent })).toThrow(BootstrapAgentValidationError)
  })

  it("does not save one path under two spellings", () => {
    expect(() => assertBootstrapAgent(agent(["a/b", "a\\b"]))).toThrow(
      BootstrapAgentValidationError
    )
  })
})
