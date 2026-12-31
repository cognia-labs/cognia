const runAutoMode = jest.fn()
jest.mock("./auto-mode-runner", () => ({
  runAutoModeForTool: (...args: unknown[]) => runAutoMode(...args),
}))
const evaluate = jest.fn()
jest.mock("./auto-mode", () => ({ evaluateAutoDecision: (args: unknown) => evaluate(args) }))
const client = { complete: jest.fn() }
const buildClient = jest.fn((_args: unknown) => client)
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: (args: unknown) => buildClient(args),
}))
jest.mock("@/lib/plugin/registries/command-safety-registry", () => ({
  getPluginCommandRulesets: () => [{ Bash: { "npm test": "allow" } }],
}))
const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))
jest.mock("@/lib/chat/session-effective-cwd", () => ({
  resolveEffectiveCwdForSession: async (session: { cwd: string }) => session.cwd,
}))

import type { AppSettings } from "@cognia/agent-config-types"
import { isLowRiskCommand, reviewSessionTool } from "./session-review"

const request = { sessionId: "s1", toolName: "Bash", input: { command: "npm test" } }
const settings = {
  language: "zh-CN",
  agentPermissions: { autoApprove: { enabled: true, judgeModel: "small" } },
} as unknown as AppSettings

beforeEach(() => {
  runAutoMode.mockReset()
  evaluate.mockReset()
  getSession.mockReset()
})

it("reviews with the conversation's rules, folder and judge", async () => {
  const decision = { decision: "allow", source: "rule", reason: "a test run" }
  runAutoMode.mockResolvedValue(decision)
  getSession.mockResolvedValue({ cwd: "/repo/work" })

  await expect(reviewSessionTool(request, settings)).resolves.toBe(decision)

  expect(buildClient).toHaveBeenCalledWith(expect.objectContaining({ override: "small" }))
  const args = runAutoMode.mock.calls[0]![0]
  expect(args).toMatchObject({
    ...{ toolName: "Bash", input: request.input, settings, client },
    pluginRules: [{ Bash: { "npm test": "allow" } }],
    contextKey: "s1",
    promptContext: { sessionId: "s1" },
  })
  await expect(args.resolveCwd()).resolves.toBe("/repo/work")
})

it("leaves a review that hangs undecided, so that a person is asked", async () => {
  jest.useFakeTimers()
  try {
    runAutoMode.mockReturnValue(new Promise(() => {}))
    const answer = reviewSessionTool(request, settings)
    await jest.advanceTimersByTimeAsync(12_000)
    await expect(answer).resolves.toBeNull()
  } finally {
    jest.useRealTimers()
  }
})

describe("rating a command", () => {
  const rate = () => isLowRiskCommand("npm test", { sessionId: "s1", cwd: "/repo" }, null)

  it("asks the same check, whether or not the review is switched on", async () => {
    evaluate.mockResolvedValue({ decision: "allow" })
    await expect(rate()).resolves.toBe(true)
    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "npm test",
        cwd: "/repo",
        contextKey: "s1",
        config: expect.objectContaining({ enabled: true, mode: "rules+model" }),
      })
    )
  })

  it.each([
    ["is unsure", () => Promise.resolve({ decision: "ask" })],
    ["breaks", () => Promise.reject(new Error("offline"))],
  ])("is not low when the check %s", async (_name, outcome) => {
    evaluate.mockImplementation(outcome)
    await expect(rate()).resolves.toBe(false)
  })
})
