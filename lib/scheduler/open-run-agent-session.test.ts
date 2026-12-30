import { createExternalAgentUnsupportedSessionExtensionError } from "@cognia/agent-runtime-kit/session-extension-errors"
import { openRunAgentSession } from "./open-run-agent-session"

const ensureReady = jest.fn()
jest.mock("@/lib/agent/ensure-external-agent-ready", () => ({
  ensureExternalAgentReady: (...args: unknown[]) => ensureReady(...args),
}))

const resumeSession = jest.fn()
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({
    resumeSession: (...args: unknown[]) => resumeSession(...args),
  }),
}))

const openInChat = jest.fn()
jest.mock("@/lib/ai/agent/external/session/open-native-session-in-chat", () => ({
  createOpenNativeSessionInChatDeps: async (resume: unknown) => ({ resume }),
  openNativeSessionInChat: (...args: unknown[]) => openInChat(...args),
}))

const session = {
  agentId: "agent-1",
  sessionId: "native-1",
  cwd: "/repo",
  projectId: "project-1",
  waiting: true,
  lastReply: "Which region?",
}

beforeEach(() => {
  jest.resetAllMocks()
  ensureReady.mockResolvedValue({ ok: true, alreadyConnected: false })
  resumeSession.mockResolvedValue({ id: "native-1" })
  openInChat.mockImplementation(async (_agentId, entry, deps) => {
    await deps.resume(entry.sessionId, { cwd: entry.cwd })
    return { chatSessionId: "chat-1", nativeSessionId: "native-1", reused: false }
  })
})

it("readies the agent, then resumes its session into a conversation", async () => {
  await expect(openRunAgentSession(session, "Nightly")).resolves.toEqual({
    ok: true,
    chatSessionId: "chat-1",
  })
  expect(ensureReady).toHaveBeenCalledWith("agent-1")
  expect(openInChat).toHaveBeenCalledWith(
    "agent-1",
    {
      sessionId: "native-1",
      title: "Nightly",
      cwd: "/repo",
      projectId: "project-1",
      lastReply: "Which region?",
    },
    expect.anything()
  )
  expect(resumeSession).toHaveBeenCalledWith("agent-1", "native-1", { cwd: "/repo" })
  expect(ensureReady.mock.invocationCallOrder[0]).toBeLessThan(
    resumeSession.mock.invocationCallOrder[0]
  )
})

it.each([
  [
    { ok: false, reason: "unknown-agent" },
    { ok: false, reason: "agent-missing" },
  ],
  [
    { ok: false, reason: "blocked", detail: "disabled" },
    { ok: false, reason: "failed", detail: "disabled" },
  ],
])("opens nothing when the agent is not ready: %j", async (readiness, expected) => {
  ensureReady.mockResolvedValue(readiness)
  await expect(openRunAgentSession(session)).resolves.toEqual(expected)
  expect(openInChat).not.toHaveBeenCalled()
})

it("reports an agent that cannot resume, and any other refusal with its reason", async () => {
  resumeSession.mockRejectedValueOnce(
    createExternalAgentUnsupportedSessionExtensionError("session/resume")
  )
  await expect(openRunAgentSession(session)).resolves.toEqual({
    ok: false,
    reason: "resume-unsupported",
  })
  resumeSession.mockRejectedValueOnce(new Error("no saved conversation"))
  await expect(openRunAgentSession(session)).resolves.toEqual({
    ok: false,
    reason: "failed",
    detail: "no saved conversation",
  })
})
