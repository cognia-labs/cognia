import type {
  AcpElicitationRequest,
  AcpPermissionOption,
  ExternalAgentAsyncQuestionsEvent,
  ExternalAgentElicitationRequestEvent,
  ExternalAgentPermissionRequestEvent,
} from "@cognia/plugin-contract/types/agent/external-agent"

import {
  approvalInput,
  deliverExternalApproval,
  deliverExternalElicitation,
  EXTERNAL_AGENT_APPROVAL_PREFIX,
  __resetExternalApprovalsForTests,
  externalApprovalRequestId,
  extractPermissionAnswersFromElicitation,
  forgetSettledExternalApprovals,
  getExternalApprovalTarget,
  hasStructuredUserInput,
  structuredQuestions,
  isExternalAgentApprovalRequestId,
  pickPermissionOptionId,
  elicitationCancelResponse,
  registerExternalApproval,
  registerExternalElicitation,
  registerExternalQuestionTarget,
  registerExternalUserInputPermission,
  releaseExternalApprovals,
  resolveExternalApproval,
  resolveExternalQuestion,
  toPermissionResponse,
} from "./chat-decision-bridge"

const OPTIONS: AcpPermissionOption[] = [
  { optionId: "o-allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "o-allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "o-reject-once", name: "Reject", kind: "reject_once" },
]

function event(
  overrides: Partial<ExternalAgentPermissionRequestEvent["request"]> = {},
  sessionId = "ext-session"
): ExternalAgentPermissionRequestEvent {
  return {
    type: "permission_request",
    timestamp: new Date(),
    sessionId,
    request: {
      id: "req-1",
      toolInfo: { id: "t1", name: "bash", description: "Run a command" },
      rawInput: { command: "git status" },
      options: OPTIONS,
      ...overrides,
    },
  } as ExternalAgentPermissionRequestEvent
}

beforeEach(() => __resetExternalApprovalsForTests())

describe("request id namespacing", () => {
  // The prefix is the whole contract with `respondToApproval`: these ids are
  // answered in-renderer and must never reach `approveTool`, which has no
  // waiter for them and would leave both the dialog and the agent hanging.
  it("marks its ids and rejects foreign ones", () => {
    const id = externalApprovalRequestId({
      agentId: "agent-a",
      externalSessionId: "s",
      responseRequestId: "req-1",
    })
    expect(id.startsWith(EXTERNAL_AGENT_APPROVAL_PREFIX)).toBe(true)
    expect(isExternalAgentApprovalRequestId(id)).toBe(true)
    expect(isExternalAgentApprovalRequestId("realtime-tool:x")).toBe(false)
    expect(isExternalAgentApprovalRequestId("toolu_123")).toBe(false)
  })

  it("is stable for the same agent + request, so a re-emit does not stack a second dialog", () => {
    const ask = { agentId: "a", externalSessionId: "s", responseRequestId: "1", toolCallId: "t" }
    const id = externalApprovalRequestId(ask)
    expect(externalApprovalRequestId({ ...ask })).toBe(id)
    for (const other of [
      { agentId: "b" },
      { externalSessionId: "s2" },
      { responseRequestId: "2" },
      { toolCallId: "t2" },
      { agentId: "a:s", externalSessionId: "" },
    ])
      expect(externalApprovalRequestId({ ...ask, ...other })).not.toBe(id)
  })

  // Two processes of one configuration each number their requests from 1.
  it("answers the session that asked when two of them ask the same request number", async () => {
    const first = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-A",
      event: event({ id: "1" }, "native-A"),
    })!
    const second = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-B",
      event: event({ id: "1" }, "native-B"),
      remoteDecisionId: "run-B:1",
    })!
    expect(first.requestId).not.toBe(second.requestId)
    const respond = jest.fn(async () => undefined)
    await expect(resolveExternalApproval(first.requestId, "deny", respond)).resolves.toBe(true)
    expect(respond).toHaveBeenCalledWith(
      "a",
      "native-A",
      expect.objectContaining({ requestId: "1", granted: false })
    )
    expect(getExternalApprovalTarget(second.requestId)?.remoteDecisionId).toBe("run-B:1")
    // Answered once only.
    await expect(resolveExternalApproval(first.requestId, "allow", respond)).resolves.toBe(false)
    expect(respond).toHaveBeenCalledTimes(1)
  })

  it("does not let the card of a lost connection answer the new one's request", async () => {
    const ask = (toolCallId: string) =>
      registerExternalApproval({
        agentId: "a",
        chatSessionId: "chat-1",
        event: event({ id: "1", toolCallId }),
      })!
    const old = ask("call-before")
    releaseExternalApprovals("chat-1")
    const current = ask("call-after")
    const respond = jest.fn(async () => undefined)
    await expect(resolveExternalApproval(old.requestId, "allow", respond)).resolves.toBe(false)
    expect(respond).not.toHaveBeenCalled()
    expect(getExternalApprovalTarget(current.requestId)).toBeDefined()
  })

  it("takes down only the card whose request the agent settled", () => {
    const ask = (chatSessionId: string, sessionId: string, id = "1") =>
      registerExternalApproval({
        agentId: "a",
        chatSessionId,
        event: event({ id, toolCallId: `call-${id}` }, sessionId),
      })!.requestId
    const settled = ask("chat-1", "s1")
    const other = ask("chat-1", "s1", "2")
    const elsewhere = ask("chat-2", "s2")
    expect(
      forgetSettledExternalApprovals("chat-1", "a", {
        type: "permission_response",
        timestamp: new Date(),
        sessionId: "s1",
        response: { requestId: "1", granted: true },
      })
    ).toEqual([settled])
    expect(getExternalApprovalTarget(settled)).toBeUndefined()
    expect(getExternalApprovalTarget(other)).toBeDefined()
    expect(getExternalApprovalTarget(elsewhere)).toBeDefined()
  })
})

describe("registerExternalApproval", () => {
  it("builds a chat-session-scoped approval and remembers the agent's own session", () => {
    const approval = registerExternalApproval({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: event(),
    })
    // Scoped to the CHAT session — the dialog is rendered per pane, so an
    // external session id here would render the card into no pane at all.
    expect(approval?.sessionId).toBe("chat-1")
    expect(approval?.toolName).toBe("bash")
    expect(approval?.input).toEqual({ command: "git status" })
    expect(approval?.status).toBe("pending")

    const target = getExternalApprovalTarget(approval!.requestId)
    expect(target?.agentId).toBe("agent-a")
    // The answer goes back to the session that asked, not the pane in front of
    // the user — a mid-turn pane switch must not misroute it.
    expect(target?.externalSessionId).toBe("ext-session")
    expect(target?.responseRequestId).toBe("req-1")
  })

  /**
   * Kimi Code CLI sends no `rawInput` on `session/request_permission`; the
   * adapter recovers its streamed arguments as `inputPreview`. Before this the
   * card read `{}` for a Bash call.
   */
  it("shows the adapter's recovered preview when rawInput is absent or empty", () => {
    for (const rawInput of [undefined, {}]) {
      const approval = registerExternalApproval({
        agentId: "kimi",
        chatSessionId: "chat-1",
        event: event({
          rawInput,
          inputPreview: { command: "echo hi" },
          title: "Bash",
          toolInfo: { id: "0:tool_R29u", name: "Bash" },
          reason: "Requesting approval to Running: echo hi",
        }),
      })
      expect(approval?.input).toEqual({ command: "echo hi" })
      expect(approval?.toolName).toBe("Bash")
      expect(approval?.description).toBe("Requesting approval to Running: echo hi")
    }
  })

  it("promises only the scopes the agent offers", () => {
    const cardFor = (kinds: AcpPermissionOption["kind"][]) =>
      registerExternalApproval({
        agentId: "a",
        chatSessionId: "chat-1",
        event: event({ options: kinds.map((kind) => ({ optionId: kind, name: kind, kind })) }),
      })!
    expect(cardFor(["allow_always", "reject_once"]).standingAllowOnly).toBe(true)
    const once = cardFor(["allow_once", "reject_once"])
    expect(once.standingAllowOnly).toBeUndefined()
    expect(once.suppressAlwaysAllowRule).toBe(true)
    for (const kinds of [[], ["allow_once", "allow_always"]] as AcpPermissionOption["kind"][][]) {
      const both = cardFor(kinds)
      expect(both.standingAllowOnly).toBeUndefined()
      expect(both.suppressAlwaysAllowRule).toBeUndefined()
    }
  })

  it("keeps required-human approvals one-time on both the chat card and reply", () => {
    const approval = registerExternalApproval({
      agentId: "codex",
      chatSessionId: "chat-1",
      event: event({ requiresHumanApproval: true }),
    })!
    expect(approval).toMatchObject({ requiresPerCallApproval: true, suppressAlwaysAllowRule: true })
    const response = toPermissionResponse(
      "allow_always",
      getExternalApprovalTarget(approval.requestId)!
    )
    expect(response).toMatchObject({ granted: true, optionId: "o-allow-once" })
    expect(response.rememberChoice).not.toBe(true)
    expect(response.scope).toBeUndefined()
  })

  it("keeps a non-empty rawInput over any preview", () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({ rawInput: { command: "git status" }, inputPreview: { command: "x" } }),
    })
    expect(approval?.input).toEqual({ command: "git status" })
  })

  it("prefers request.requestId over request.id as the answer target", () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({ requestId: "wire-7" }),
    })
    expect(getExternalApprovalTarget(approval!.requestId)?.responseRequestId).toBe("wire-7")
  })

  it("falls back to the request's own session id before the chat id", () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({ sessionId: "from-request" }, ""),
    })
    expect(getExternalApprovalTarget(approval!.requestId)?.externalSessionId).toBe("from-request")
  })

  // An approval with no id could never be answered. Showing it would pin an
  // undismissable dialog over the pane, which is worse than not showing it.
  it("refuses a request with no usable id", () => {
    expect(
      registerExternalApproval({
        agentId: "a",
        chatSessionId: "chat-1",
        event: event({ id: "", requestId: undefined }),
      })
    ).toBeNull()
  })

  it("carries the title and description the dialog reads", () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({ title: "Run git status?" }),
    })
    expect(approval?.title).toBe("Run git status?")
    expect(approval?.description).toBe("Run a command")
  })

  it("falls back to the reason when the tool carries no description", () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({
        toolInfo: { id: "t", name: "write" },
        reason: "writes outside the workspace",
      }),
    })
    expect(approval?.description).toBe("writes outside the workspace")
  })
})

describe("pickPermissionOptionId", () => {
  it("maps each decision onto the agent's own option ids", () => {
    expect(pickPermissionOptionId("allow", OPTIONS)).toBe("o-allow-once")
    expect(pickPermissionOptionId("allow_always", OPTIONS)).toBe("o-allow-always")
    expect(pickPermissionOptionId("deny", OPTIONS)).toBe("o-reject-once")
  })

  it("never turns a one-time answer into the remembered default", () => {
    const withDefault: AcpPermissionOption[] = [
      { optionId: "o1", name: "Allow once", kind: "allow_once" },
      { optionId: "o2", name: "Always", kind: "allow_always", isDefault: true },
    ]
    expect(pickPermissionOptionId("allow", withDefault)).toBe("o1")
    expect(pickPermissionOptionId("allow_always", withDefault)).toBe("o2")
  })

  it("takes a remembered option for a one-time answer only when nothing else is offered", () => {
    expect(
      pickPermissionOptionId("allow", [
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ])
    ).toBe("always")
  })

  // Losing the "always" nuance is better than losing the approval: the user
  // asked to proceed.
  it("degrades allow_always to allow_once rather than sending nothing", () => {
    const onlyOnce: AcpPermissionOption[] = [
      { optionId: "o1", name: "Allow once", kind: "allow_once" },
    ]
    expect(pickPermissionOptionId("allow_always", onlyOnce)).toBe("o1")
  })

  it("returns undefined when the agent advertises no options", () => {
    expect(pickPermissionOptionId("allow", undefined)).toBeUndefined()
    expect(pickPermissionOptionId("allow", [])).toBeUndefined()
  })

  it("falls back to reject_always when reject_once is not offered", () => {
    const rejectAlwaysOnly: AcpPermissionOption[] = [
      { optionId: "ra", name: "Never", kind: "reject_always" },
    ]
    expect(pickPermissionOptionId("deny", rejectAlwaysOnly)).toBe("ra")
  })
})

describe("toPermissionResponse", () => {
  const target = {
    agentId: "a",
    externalSessionId: "s",
    responseRequestId: "req-1",
    chatSessionId: "chat-1",
    options: OPTIONS,
  }

  it("grants on allow and refuses on deny", () => {
    expect(toPermissionResponse("allow", target)).toMatchObject({
      requestId: "req-1",
      granted: true,
      optionId: "o-allow-once",
    })
    expect(toPermissionResponse("deny", target)).toMatchObject({
      granted: false,
      optionId: "o-reject-once",
    })
  })

  // The sidecar ruleset an `allow_always` would normally write is invisible to
  // an external agent, so the remembered choice has to travel in the agent's
  // own protocol or it is silently discarded.
  it("expresses allow_always in the protocol rather than in sidecar rules", () => {
    expect(toPermissionResponse("allow_always", target)).toMatchObject({
      granted: true,
      rememberChoice: true,
      scope: "session",
      optionId: "o-allow-always",
    })
  })

  it("does not mark a plain allow as remembered", () => {
    const response = toPermissionResponse("allow", target)
    expect(response.rememberChoice).toBeUndefined()
    expect(response.scope).toBeUndefined()
  })
})

describe("resolveExternalApproval", () => {
  it("answers the agent and forgets the entry", async () => {
    const approval = registerExternalApproval({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: event(),
    })!
    const respond = jest.fn(async () => undefined)

    await expect(resolveExternalApproval(approval.requestId, "allow", respond)).resolves.toBe(true)
    expect(respond).toHaveBeenCalledWith(
      "agent-a",
      "ext-session",
      expect.objectContaining({ requestId: "req-1", granted: true })
    )
    expect(getExternalApprovalTarget(approval.requestId)).toBeUndefined()
  })

  it("reports an unknown id instead of pretending it answered", async () => {
    const respond = jest.fn(async () => undefined)
    await expect(resolveExternalApproval("external-agent:a:gone", "allow", respond)).resolves.toBe(
      false
    )
    expect(respond).not.toHaveBeenCalled()
  })

  it("reports an answer the runtime no longer held as not applied, and forgets the entry", async () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event(),
    })!
    const respond = jest.fn(async () => false)
    await expect(resolveExternalApproval(approval.requestId, "allow", respond)).resolves.toBe(false)
    expect(getExternalApprovalTarget(approval.requestId)).toBeUndefined()
  })

  // A failed dispatch must leave the entry registered so the operator can
  // retry; dropping it would strand the agent with a dialog the user already
  // dismissed.
  it("keeps the entry when the agent rejects the answer", async () => {
    const approval = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event(),
    })!
    const respond = jest.fn(async () => {
      throw new Error("adapter gone")
    })
    await expect(resolveExternalApproval(approval.requestId, "allow", respond)).rejects.toThrow(
      "adapter gone"
    )
    expect(getExternalApprovalTarget(approval.requestId)).toBeDefined()
  })
})

describe("releaseExternalApprovals", () => {
  it("drops only the named chat session's entries and reports them", () => {
    const a = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-1",
      event: event({ id: "r1" }),
    })!
    const b = registerExternalApproval({
      agentId: "a",
      chatSessionId: "chat-2",
      event: event({ id: "r2" }),
    })!

    expect(releaseExternalApprovals("chat-1")).toEqual([a.requestId])
    expect(getExternalApprovalTarget(a.requestId)).toBeUndefined()
    expect(getExternalApprovalTarget(b.requestId)).toBeDefined()
  })

  it("reconciles only remote requests owned by the queried run", () => {
    const bind = (id: string, remoteDecisionId?: string) =>
      registerExternalApproval({
        agentId: "a",
        chatSessionId: "shared",
        event: event({ id }),
        remoteDecisionId,
      })!.requestId
    const stale = bind("old", "A:old")
    const live = bind("new", "B:new")
    const local = bind("local")
    expect(releaseExternalApprovals("shared", (id) => id.startsWith("A:"))).toEqual([stale])
    expect(releaseExternalApprovals("shared")).toEqual([live, local])
  })
  it("is safe on a session with nothing pending", () => {
    expect(releaseExternalApprovals("chat-none")).toEqual([])
  })
})

describe("registerExternalElicitation", () => {
  const elicitation = (
    id: string,
    overrides: Partial<AcpElicitationRequest> = {}
  ): ExternalAgentElicitationRequestEvent =>
    ({
      type: "elicitation_request",
      timestamp: new Date(),
      sessionId: "ext-session",
      request: { id, mode: "form", message: "Proceed?", raw: {}, ...overrides },
    }) as ExternalAgentElicitationRequestEvent

  it("carries the agent id the answer must be addressed to", () => {
    const pending = registerExternalElicitation({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: elicitation("q1"),
    })
    expect(pending).toEqual({
      chatSessionId: "chat-1",
      agentId: "agent-a",
      externalSessionId: "ext-session",
      request: expect.objectContaining({ id: "q1" }),
    })
  })

  // A question with no id could never be answered, so surfacing it would pin a dialog the
  // agent can never be told about.
  it("refuses a question with no id", () => {
    expect(
      registerExternalElicitation({
        agentId: "a",
        chatSessionId: "chat-1",
        event: elicitation(""),
      })
    ).toBeNull()
  })

  it("sends the answer to the session that asked", async () => {
    const pending = registerExternalElicitation({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: elicitation("q1"),
    })!
    expect(pending.externalSessionId).toBe("ext-session")
    const response = { requestId: "q1", action: "accept" as const, content: { ok: true } }
    await expect(deliverExternalElicitation(pending, response)).resolves.toBe(true)
    expect(mockLocalElicitation).toHaveBeenCalledWith("agent-a", response, "ext-session")
  })
})

describe("async question targets (requestUserInput isBlocking:false)", () => {
  const questionsEvent = (requestId?: string): ExternalAgentAsyncQuestionsEvent =>
    ({
      type: "async_questions",
      timestamp: new Date(),
      sessionId: "ext-session",
      messageId: "item-1",
      ...(requestId ? { requestId } : {}),
      questions: [{ id: "q1", title: "Region?" }],
    }) as ExternalAgentAsyncQuestionsEvent

  it("registers a target without pushing an approval and returns the chat-side key", () => {
    const requestId = registerExternalQuestionTarget({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: questionsEvent("wire-9"),
    })
    expect(requestId).toBe(
      externalApprovalRequestId({
        agentId: "agent-a",
        externalSessionId: "ext-session",
        responseRequestId: "wire-9",
      })
    )
    expect(getExternalApprovalTarget(requestId!)).toMatchObject({
      agentId: "agent-a",
      externalSessionId: "ext-session",
      responseRequestId: "wire-9",
      chatSessionId: "chat-1",
    })
  })

  it("returns null for message-answer events with no pending request", () => {
    expect(
      registerExternalQuestionTarget({
        agentId: "a",
        chatSessionId: "chat-1",
        event: questionsEvent(),
      })
    ).toBeNull()
  })

  it("answers the pending request with the structured answers map", async () => {
    const requestId = registerExternalQuestionTarget({
      agentId: "agent-a",
      chatSessionId: "chat-1",
      event: questionsEvent("wire-9"),
    })!
    mockLocalPermission.mockResolvedValueOnce(undefined)
    await expect(resolveExternalQuestion(requestId, { q1: ["eu-west"] })).resolves.toBe(true)
    expect(mockLocalPermission).toHaveBeenCalledWith("agent-a", "ext-session", {
      requestId: "wire-9",
      granted: true,
      answers: { q1: ["eu-west"] },
    })
    expect(getExternalApprovalTarget(requestId)).toBeUndefined()
  })

  it("reports unknown ids without dispatching — the card closes, not errors", async () => {
    await expect(resolveExternalQuestion("external-agent:a:gone", { q1: ["x"] })).resolves.toBe(
      false
    )
    expect(mockLocalPermission).not.toHaveBeenCalled()
  })

  it("routes remote async question answers through resolveRemoteAnswers (F1)", async () => {
    mockRemoteAnswers.mockResolvedValueOnce({ resolved: true })
    const requestId = registerExternalQuestionTarget({
      agentId: "a",
      chatSessionId: "chat-1",
      event: questionsEvent("wire-remote"),
      remoteDecisionId: "run-1:wire-remote",
    })!
    await expect(resolveExternalQuestion(requestId, { q1: ["s3cret"] })).resolves.toBe(true)
    expect(mockLocalPermission).not.toHaveBeenCalled()
    expect(mockRemoteAnswers).toHaveBeenCalledWith(
      "run-1:wire-remote",
      { q1: ["s3cret"] },
      "allow",
      { kind: "remote", hostId: "host-A" }
    )
    expect(getExternalApprovalTarget(requestId)).toBeUndefined()
  })

  it("throws when a paired Host reports wrong-device on a remote question answer", async () => {
    mockRemoteAnswers.mockResolvedValueOnce({ resolved: false, reason: "wrong-device" })
    const requestId = registerExternalQuestionTarget({
      agentId: "a",
      chatSessionId: "chat-1",
      event: questionsEvent("wire-remote-wrong"),
      remoteDecisionId: "run-1:wire-remote-wrong",
    })!
    await expect(resolveExternalQuestion(requestId, { q1: ["x"] })).rejects.toThrow(/not the one/)
    expect(getExternalApprovalTarget(requestId)).toBeDefined()
  })
})

describe("structured user-input and MCP elicitation permission forms (F7)", () => {
  beforeEach(() => {
    mockLocalPermission.mockReset().mockResolvedValue(undefined)
    mockRemoteAnswers.mockReset().mockResolvedValue({ resolved: true })
    mockRemotePermission.mockReset().mockResolvedValue({ resolved: true })
  })

  it("projects Codex blocking multi-question and secret forms into ElicitationForm and delivers remote answers", async () => {
    const reqEvent = event({
      id: "ui-1",
      requestId: "ui-1",
      title: "Configure deployment",
      metadata: {
        codexUserInput: {
          requestId: "ui-1",
          questions: [
            {
              id: "env",
              header: "Environment",
              question: "Which environment?",
              options: [{ label: "staging" }, { label: "prod" }],
              isOther: true,
            },
            {
              id: "token",
              question: "Deploy token",
              isSecret: true,
            },
          ],
        },
      },
    })
    expect(hasStructuredUserInput(reqEvent.request)).toBe(true)
    expect(structuredQuestions(reqEvent.request)).toEqual(["Which environment?", "Deploy token"])
    expect(structuredQuestions(event({ id: "p", requestId: "p" }).request)).toEqual([])

    const pending = registerExternalUserInputPermission({
      agentId: "codex-1",
      chatSessionId: "chat-1",
      event: reqEvent,
      remoteDecisionId: "run-1:ui-1",
    })!
    expect(pending.request.requestedSchema?.properties.token.writeOnly).toBe(true)
    expect(pending.request._meta).toMatchObject({
      userInput: {
        questions: [expect.objectContaining({ id: "env", notesField: "env__other" })],
      },
    })

    const delivered = await deliverExternalElicitation(
      pending,
      {
        requestId: "ui-1",
        action: "accept",
        content: { env: "", env__other: "canary-eu", token: "tok-123" },
      },
      { strict: true }
    )
    expect(delivered).toBe(true)
    expect(mockRemoteAnswers).toHaveBeenCalledWith(
      "run-1:ui-1",
      { env: ["canary-eu"], token: ["tok-123"] },
      "allow",
      { kind: "remote", hostId: "host-A" }
    )
  })

  it("preserves MCP elicitation multi-field answers and sends deny on decline", async () => {
    const mcpEvent = event({
      id: "mcp_elicitation_7",
      requestId: "mcp_elicitation_7",
      title: "Provide repository settings",
      metadata: {
        codexUserInput: {
          requestId: "mcp_elicitation_7",
          questions: [
            { id: "owner", question: "Owner", options: null, isOther: false, required: true },
            {
              id: "private",
              question: "Private?",
              options: [{ label: "true" }, { label: "false" }],
              isOther: false,
              required: true,
            },
            {
              id: "scopes",
              question: "Scopes",
              options: [{ label: "read" }, { label: "write" }],
              isOther: false,
              multiple: true,
              required: false,
            },
            {
              id: "note",
              question: "Optional note",
              options: null,
              isOther: false,
              required: false,
            },
          ],
        },
        codexMcpElicitation: { serverName: "github", mode: "form" },
      },
    })
    const pending = registerExternalUserInputPermission({
      agentId: "codex-1",
      chatSessionId: "chat-1",
      event: mcpEvent,
      remoteDecisionId: "run-1:mcp_elicitation_7",
    })!
    expect(pending.request.requestedSchema?.required).toEqual(["owner", "private"])

    expect(
      extractPermissionAnswersFromElicitation(pending.permissionAnswerTarget!, {
        owner: "acme",
        private: "true",
        scopes: ["read", "write"],
        note: "",
      })
    ).toEqual({
      owner: ["acme"],
      private: ["true"],
      scopes: ["read", "write"],
    })

    await deliverExternalElicitation(
      pending,
      { requestId: "mcp_elicitation_7", action: "decline" },
      { strict: true }
    )
    expect(mockRemotePermission).toHaveBeenCalledWith("run-1:mcp_elicitation_7", "deny", {
      kind: "remote",
      hostId: "host-A",
    })
  })

  it("delivers local structured permission answers directly to respondToPermission", async () => {
    const reqEvent = event({
      id: "ui-local",
      requestId: "ui-local",
      metadata: {
        codexUserInput: {
          requestId: "ui-local",
          questions: [{ id: "q1", question: "Branch name?" }],
        },
      },
    })
    const pending = registerExternalUserInputPermission({
      agentId: "codex-local",
      chatSessionId: "chat-1",
      event: reqEvent,
    })!
    await deliverExternalElicitation(
      pending,
      { requestId: "ui-local", action: "accept", content: { q1: "feat/mobile" } },
      { strict: true }
    )
    expect(mockLocalPermission).toHaveBeenCalledWith("codex-local", "ext-session", {
      requestId: "ui-local",
      granted: true,
      answers: { q1: ["feat/mobile"] },
    })
  })

  it("preserves optional isOther input, MCP numeric/integer constraints, enum descriptions, and outdated-Host notice (F7)", async () => {
    const { isElicitationComplete, initialElicitationValues } =
      await import("@/components/chat/decisions/elicitation-form")
    const reqEvent = event({
      id: "mcp-rich",
      requestId: "mcp-rich",
      title: "Configure job",
      metadata: {
        codexUserInput: {
          requestId: "mcp-rich",
          questions: [
            {
              id: "mode",
              question: "Mode",
              options: [{ label: "fast", description: "Low latency" }],
              isOther: false,
              required: true,
            },
            {
              id: "tag",
              question: "Optional tag",
              options: [{ label: "v1" }],
              isOther: true,
              required: false,
            },
            { id: "retries", question: "Retries", options: null, isOther: false, required: true },
          ],
        },
        codexMcpElicitation: {
          serverName: "ci",
          mode: "form",
          fields: {
            retries: { type: "integer", required: true, minimum: 1, maximum: 5, defaultValue: 2 },
          },
        },
      },
    })
    const pending = registerExternalUserInputPermission({
      agentId: "codex-1",
      chatSessionId: "chat-1",
      event: reqEvent,
      remoteDecisionId: "run-1:mcp-rich",
      hostAnswersUnsupported: true,
    })!

    expect(pending.hostAnswersUnsupported).toBe(true)
    expect(pending.request.message).toBe("Configure job")
    const props = pending.request.requestedSchema!.properties
    expect(props.tag__other).toBeDefined()
    expect(props.retries).toMatchObject({ type: "integer", minimum: 1, maximum: 5, default: 2 })
    // Option description preserved even with `isOther: false`.
    expect(pending.request._meta).toMatchObject({
      mcpElicitation: true,
      userInput: {
        questions: expect.arrayContaining([
          expect.objectContaining({
            id: "mode",
            options: [{ label: "fast", description: "Low latency" }],
          }),
          expect.objectContaining({ id: "tag", notesField: "tag__other", required: false }),
        ]),
      },
    })

    // Defaults preserve native JSON number; invalid float/out-of-range blocks submit before Codex declines.
    const initial = initialElicitationValues(props)
    expect(initial.retries).toBe(2)
    expect(
      isElicitationComplete(
        props,
        pending.request.requestedSchema!.required ?? [],
        {
          ...initial,
          mode: "fast",
        },
        pending.request
      )
    ).toBe(true)
    expect(
      isElicitationComplete(
        props,
        pending.request.requestedSchema!.required ?? [],
        {
          ...initial,
          mode: "fast",
          retries: "2.5",
        },
        pending.request
      )
    ).toBe(false)
    expect(
      isElicitationComplete(
        props,
        pending.request.requestedSchema!.required ?? [],
        {
          ...initial,
          mode: "fast",
          retries: "99",
        },
        pending.request
      )
    ).toBe(false)
  })
})

describe("elicitationCancelResponse", () => {
  // The agent reads `decline` as a deliberate "no" and `cancel` as "the user
  // walked away". A turn that ended with the question still on screen is the
  // second thing; sending decline would put words in the user's mouth.
  it("cancels rather than declines a stranded question", () => {
    expect(
      elicitationCancelResponse({
        chatSessionId: "chat-1",
        agentId: "a",
        request: { id: "q1", mode: "form", message: "?", raw: {} },
      })
    ).toEqual({ requestId: "q1", action: "cancel" })
  })
})

const mockLocalElicitation = jest.fn()
const mockLocalPermission = jest.fn()
const mockRemoteAnswers = jest.fn()
const mockRemoteElicitation = jest.fn()
const mockRemotePermission = jest.fn()
jest.mock("../manager", () => ({
  getExternalAgentManager: () => ({
    respondToElicitation: mockLocalElicitation,
    respondToPermission: mockLocalPermission,
  }),
}))
jest.mock("../runtimes/remote/remote-run-client", () => ({
  remoteExternalDecisionOrigin: () => ({ kind: "remote", hostId: "host-A" }),
  resolveRemoteAnswers: (...args: unknown[]) => mockRemoteAnswers(...args),
  resolveRemoteElicitation: (...args: unknown[]) => mockRemoteElicitation(...args),
  resolveRemotePermission: (...args: unknown[]) => mockRemotePermission(...args),
}))

describe("elicitation delivery failures", () => {
  const entry = {
    chatSessionId: "chat",
    agentId: "agent",
    request: { id: "q", mode: "form" as const, message: "Continue?", raw: {} },
  }
  const response = { requestId: "q", action: "accept" as const, content: { ok: true } }
  beforeEach(() => {
    mockLocalElicitation.mockReset()
    mockRemoteElicitation.mockReset().mockResolvedValue({ resolved: true })
  })
  it.each([false, true])("propagates explicit response failure on remote=%s", async (remote) => {
    const send = remote ? mockRemoteElicitation : mockLocalElicitation
    send.mockRejectedValueOnce(new Error("offline"))
    await expect(
      deliverExternalElicitation(
        { ...entry, ...(remote ? { remoteDecisionId: "decision" } : {}) },
        response,
        { strict: true }
      )
    ).rejects.toThrow("offline")
  })
  it.each([false, true])("keeps lifecycle cleanup best effort on remote=%s", async (remote) => {
    const send = remote ? mockRemoteElicitation : mockLocalElicitation
    send.mockRejectedValueOnce(new Error("gone"))
    await expect(
      deliverExternalElicitation(
        { ...entry, ...(remote ? { remoteDecisionId: "decision" } : {}) },
        { requestId: "q", action: "cancel" }
      )
    ).resolves.toBe(false)
  })
  it.each([false, true])("delivers a strict response on remote=%s", async (remote) => {
    await expect(
      deliverExternalElicitation(
        { ...entry, ...(remote ? { remoteDecisionId: "decision" } : {}) },
        response,
        { strict: true }
      )
    ).resolves.toBe(true)
    if (remote)
      expect(mockRemoteElicitation).toHaveBeenCalledWith("decision", response, {
        kind: "remote",
        hostId: "host-A",
      })
    else expect(mockLocalElicitation).toHaveBeenCalledWith("agent", response, undefined)
  })
  it.each(["host-changed", "host-unreachable"])(
    "surfaces %s through strict delivery",
    async (reason) => {
      const error = Object.assign(new Error("offline"), { reason })
      mockRemoteElicitation.mockRejectedValueOnce(error)
      await expect(
        deliverExternalElicitation({ ...entry, remoteDecisionId: "decision" }, response, {
          strict: true,
        })
      ).rejects.toBe(error)
      expect(mockLocalElicitation).not.toHaveBeenCalled()
    }
  )
})

it("keeps remote decision provenance and tolerates missing optional tool/session data", () => {
  const approval = registerExternalApproval({
    agentId: "remote",
    chatSessionId: "chat",
    event: event(
      { toolInfo: undefined, rawInput: undefined, toolCallId: "tool-call", sessionId: undefined },
      ""
    ),
    remoteDecisionId: "host-question",
  })!
  expect(approval).toMatchObject({ toolUseID: "tool-call", toolName: "unknown", input: {} })
  expect(getExternalApprovalTarget(approval.requestId)).toMatchObject({
    externalSessionId: "chat",
    remoteDecisionId: "host-question",
  })
  const pending = registerExternalElicitation({
    agentId: "remote",
    chatSessionId: "chat",
    event: {
      type: "elicitation_request",
      timestamp: new Date(),
      sessionId: "external",
      request: { id: "question", mode: "form", message: "?", raw: {} },
    },
    remoteDecisionId: "host-elicitation",
  })
  expect(pending?.remoteDecisionId).toBe("host-elicitation")
})

it("uses tool parameters when raw input is absent and falls back to allow-always if required", () => {
  const approval = registerExternalApproval({
    agentId: "a",
    chatSessionId: "chat",
    event: event({
      rawInput: undefined,
      toolInfo: { id: "tool", name: "Read", parameters: { path: "file" } },
    }),
  })
  expect(approval?.input).toEqual({ path: "file" })
  expect(
    pickPermissionOptionId("allow", [{ optionId: "always", name: "Always", kind: "allow_always" }])
  ).toBe("always")
})

describe("a paired Host's refusal of an elicitation answer", () => {
  const entry = {
    chatSessionId: "chat",
    agentId: "agent",
    remoteDecisionId: "decision",
    request: { id: "q", mode: "form" as const, message: "?", raw: {} },
  }

  it("fails explicit delivery from the wrong device, so the rightful one can still answer", async () => {
    mockRemoteElicitation.mockResolvedValueOnce({ resolved: false, reason: "wrong-device" })
    await expect(
      deliverExternalElicitation(entry, { requestId: "q", action: "accept" }, { strict: true })
    ).rejects.toThrow("was not accepted")
  })

  // Audit F3: the Host already cancelled it on expiry (or the run settled). A
  // retry can never apply, so the dialog must come down instead of failing again.
  it("reports an expired question as not applied without throwing", async () => {
    mockRemoteElicitation.mockResolvedValueOnce({ resolved: false, reason: "unknown" })
    await expect(
      deliverExternalElicitation(entry, { requestId: "q", action: "accept" }, { strict: true })
    ).resolves.toBe(false)
  })

  it.each(["wrong-device", "unknown"])("keeps lifecycle cleanup quiet (%s)", async (reason) => {
    mockRemoteElicitation.mockResolvedValueOnce({ resolved: false, reason })
    await expect(
      deliverExternalElicitation(entry, { requestId: "q", action: "cancel" })
    ).resolves.toBe(false)
  })
})

describe("approvalInput", () => {
  type Request = Parameters<typeof approvalInput>[0]
  const base = { toolInfo: { name: "Bash", parameters: undefined } } as unknown as Request

  it("prefers a non-empty wire rawInput", () => {
    expect(
      approvalInput({
        ...base,
        rawInput: { command: "ls" },
        inputPreview: { command: "echo hi" },
      } as Request)
    ).toEqual({ command: "ls" })
  })

  it("falls back to the recovered preview when rawInput is missing or empty (Kimi Code)", () => {
    expect(approvalInput({ ...base, inputPreview: { command: "echo hi" } } as Request)).toEqual({
      command: "echo hi",
    })
    expect(
      approvalInput({ ...base, rawInput: {}, inputPreview: { command: "echo hi" } } as Request)
    ).toEqual({ command: "echo hi" })
  })

  it("never returns undefined", () => {
    expect(approvalInput(base)).toEqual({})
  })
})

describe("deliverExternalApproval", () => {
  beforeEach(() => {
    mockLocalPermission.mockReset().mockResolvedValue(undefined)
    mockRemotePermission.mockReset()
  })

  it("answers a local agent through the manager, addressed to the agent's own session", async () => {
    const approval = registerExternalApproval({
      agentId: "codex",
      chatSessionId: "chat",
      event: event(),
    })!
    await expect(deliverExternalApproval(approval.requestId, "deny")).resolves.toBe(true)
    expect(mockLocalPermission).toHaveBeenCalledWith(
      "codex",
      "ext-session",
      expect.objectContaining({ requestId: "req-1", granted: false })
    )
    expect(getExternalApprovalTarget(approval.requestId)).toBeUndefined()
  })

  it("answers a host-run agent over its decision id and reports an answer the Host did not apply", async () => {
    mockRemotePermission.mockResolvedValue({ resolved: false, reason: "unknown" })
    const approval = registerExternalApproval({
      agentId: "codex",
      chatSessionId: "chat",
      event: event(),
      remoteDecisionId: "rd-1",
    })!
    await expect(deliverExternalApproval(approval.requestId, "allow")).resolves.toBe(false)
    expect(mockRemotePermission).toHaveBeenCalledWith("rd-1", "allow")
    expect(mockLocalPermission).not.toHaveBeenCalled()
  })

  it("refuses to treat a wrong-device answer as delivered", async () => {
    mockRemotePermission.mockResolvedValue({ resolved: false, reason: "wrong-device" })
    const approval = registerExternalApproval({
      agentId: "codex",
      chatSessionId: "chat",
      event: event(),
      remoteDecisionId: "rd-2",
    })!
    await expect(deliverExternalApproval(approval.requestId, "allow")).rejects.toThrow(
      "not the one that was asked"
    )
    // Left in place for a retry.
    expect(getExternalApprovalTarget(approval.requestId)).toBeDefined()
  })
})
