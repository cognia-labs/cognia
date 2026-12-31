/** What a Host run offers its agent of Cognia's tools, and whose calls they are. */
const startHost = jest.fn()
const resolveSendOptions = jest.fn()
jest.mock("../../session/renderer-tool-host", () => ({
  createRendererToolHost: () => ({
    start: startHost,
    pause: async () => undefined,
    close: async () => undefined,
  }),
}))
jest.mock("@/lib/claude/build-options", () => ({ resolveSendOptions }))
jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(async () => ({ id: "chat-1" })) }))
jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => ({})) }))

import { toolCallExecutionRunId } from "@/lib/execution/acting-authority"

import { __dropConversationToolsForTests } from "./conversation-tools"
import { defaultStartHostToolHost } from "./remote-run-service"

const marker = globalThis as { __COGNIA_HEADLESS__?: boolean }

const askPermission = jest.fn()
const askUser = jest.fn()
const start = (executionRunId: string) =>
  defaultStartHostToolHost({
    run: { chatSessionId: "chat-1" },
    executionRunId,
    agentId: "agent-1",
    config: { protocol: "pi-rpc" },
    signal: new AbortController().signal,
    askPermission,
    askUser,
  } as never)

beforeEach(() => {
  marker.__COGNIA_HEADLESS__ = true
  startHost.mockReset().mockResolvedValue({ mcpServers: [], catalogFingerprint: "tools" })
})
afterEach(async () => {
  delete marker.__COGNIA_HEADLESS__
  await __dropConversationToolsForTests()
})

it.each([
  [
    "with an attempt of its own",
    { execution: { identity: { attemptId: "attempt-1" } } },
    "attempt-1",
  ],
  ["without one", {}, undefined],
])(
  "charges a turn's tool calls to the run it was given, %s",
  async (_name, resolved, attemptId) => {
    resolveSendOptions.mockResolvedValue({ ...resolved, pluginTools: [] })
    const runs = [`run-1-${attemptId}`, `run-2-${attemptId}`]
    for (const run of runs) {
      const tools = await start(run)
      const [options] = startHost.mock.lastCall!
      expect(options.sendOptions.turnId).toBe(run)
      await tools!.release()
    }
    for (const run of runs) expect(toolCallExecutionRunId("chat-1", run, attemptId)).toBe(run)
  }
)

it("asks the tools' questions through the run, not at the Host", async () => {
  resolveSendOptions.mockResolvedValue({ pluginTools: [] })
  await start("run-ask")
  const [options] = startHost.mock.lastCall!
  expect(options).toMatchObject({ onPermissionRequest: askPermission, askUser })
})

it("offers nothing where no agent runs", async () => {
  delete marker.__COGNIA_HEADLESS__
  await expect(start("run-3")).resolves.toBeNull()
  expect(startHost).not.toHaveBeenCalled()
})
