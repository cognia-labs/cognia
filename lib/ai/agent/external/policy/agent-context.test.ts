import { agentContext } from "./agent-context"

it("keeps what belongs to the Host from the agent", () => {
  expect(
    agentContext({
      parentTask: "Release",
      custom: {
        chatSessionId: "chat-1",
        callerDeviceId: "phone",
        deliveryOriginRunRef: "run-1",
        layeredEnv: { TOKEN: "secret" },
        sandboxPolicyOverride: { enabled: true },
        sandboxToolHostLeaseIds: ["lease"],
        mcpServers: [],
        project: "alpha",
      },
    } as never)
  ).toEqual({ parentTask: "Release", custom: { mcpServers: [], project: "alpha" } })
})

it("leaves out an extension that held nothing else", () => {
  expect(agentContext({ custom: { chatSessionId: "chat-1" } })).toStrictEqual({})
  // How the manager clears a session it could not go on with.
  expect(agentContext({ custom: { sessionId: undefined } })).toStrictEqual({})
  expect(agentContext(undefined)).toBeUndefined()
})
