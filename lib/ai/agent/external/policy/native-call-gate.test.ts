import type { PendingApproval } from "@cognia/agent-config-types"
import type { AcpPermissionRequest } from "@cognia/plugin-contract/types/agent/external-agent"
import {
  externalRequestMutates,
  gateExternalNativeCall,
  outboundCallOfExternalRequest,
  resolveExternalTurnPermission,
  type ExternalNativeCallGateDeps,
  type ExternalTurnPermissionInput,
} from "./native-call-gate"

const turn = (
  overrides: Partial<ExternalTurnPermissionInput> = {}
): ExternalTurnPermissionInput => ({
  sessionMode: "acceptEdits",
  protocol: "codex-app-server",
  capabilities: undefined,
  profile: undefined,
  workspaceRestricted: false,
  outboundEnforced: false,
  ...overrides,
})

describe("resolveExternalTurnPermission", () => {
  it("hands the session's mode to the agent as mode and hard ceiling", () => {
    expect(resolveExternalTurnPermission(turn())).toEqual({
      permissionMode: "acceptEdits",
      permissionCeiling: { permissionMode: "acceptEdits" },
    })
  })

  it("runs auto as default: the reviewer answers in the renderer", () => {
    expect(resolveExternalTurnPermission(turn({ sessionMode: "auto" }))?.permissionMode).toBe(
      "default"
    )
  })

  it("leaves a session without a mode on the agent's own default", () => {
    expect(resolveExternalTurnPermission(turn({ sessionMode: undefined }))).toBeUndefined()
  })

  it("runs a restricted workspace read-only, even with no mode chosen", () => {
    for (const sessionMode of [undefined, "bypassPermissions", "acceptEdits"] as const) {
      expect(
        resolveExternalTurnPermission(turn({ sessionMode, workspaceRestricted: true }))
      ).toEqual({ permissionMode: "plan", permissionCeiling: { permissionMode: "plan" } })
    }
  })

  it("holds full access at acceptEdits while outbound authorization is enforced", () => {
    expect(
      resolveExternalTurnPermission(
        turn({ sessionMode: "bypassPermissions", outboundEnforced: true })
      )?.permissionMode
    ).toBe("acceptEdits")
    expect(
      resolveExternalTurnPermission(turn({ sessionMode: "default", outboundEnforced: true }))
        ?.permissionMode
    ).toBe("default")
  })

  it("keeps an adapter that cannot attest the mode on its own default, but always applies plan", () => {
    expect(resolveExternalTurnPermission(turn({ protocol: "http" }))).toBeUndefined()
    expect(
      resolveExternalTurnPermission(turn({ protocol: "http", sessionMode: "plan" }))?.permissionMode
    ).toBe("plan")
  })
})

const request = (overrides: Partial<AcpPermissionRequest> = {}): AcpPermissionRequest => ({
  id: "r1",
  requestId: "r1",
  sessionId: "native-1",
  toolCallId: "item-1",
  title: "Run command",
  kind: "execute",
  toolInfo: { id: "item-1", name: "shell", category: "execute" },
  rawInput: { command: "gh pr create --fill" },
  ...overrides,
})

const approval: PendingApproval = {
  sessionId: "chat-1",
  requestId: "external-agent:codex:r1",
  toolUseID: "item-1",
  toolName: "shell",
  input: {},
  status: "pending",
}

describe("request classification", () => {
  it("treats commands, edits and file writes as mutating, reads as not", () => {
    expect(externalRequestMutates(request())).toBe(true)
    expect(
      externalRequestMutates(
        request({ kind: "file_write", toolInfo: { id: "i", name: "edit", category: "edit" } })
      )
    ).toBe(true)
    expect(
      externalRequestMutates(
        request({ kind: "read", toolInfo: { id: "i", name: "read", category: "read" } })
      )
    ).toBe(false)
  })

  it("names a shell command the way the outbound planner reads one", () => {
    expect(outboundCallOfExternalRequest(request())).toEqual({
      toolName: "Bash",
      input: { command: "gh pr create --fill" },
    })
    expect(
      outboundCallOfExternalRequest(
        request({ rawInput: { command: ["gh", "issue", "close", "3"] } })
      )
    ).toEqual({ toolName: "Bash", input: { command: "gh issue close 3" } })
    expect(
      outboundCallOfExternalRequest(
        request({
          kind: "other",
          toolInfo: { id: "i", name: "connector_send", category: "other" },
          rawInput: { text: "hi" },
        })
      )
    ).toEqual({ toolName: "connector_send", input: { text: "hi" } })
  })
})

describe("gateExternalNativeCall", () => {
  const deps = (planned: Awaited<ReturnType<ExternalNativeCallGateDeps["planOutbound"]>>) => {
    const delivered: Array<[string, string]> = []
    const planOutbound = jest.fn<
      ReturnType<ExternalNativeCallGateDeps["planOutbound"]>,
      Parameters<ExternalNativeCallGateDeps["planOutbound"]>
    >(async (_call, _options, approve) => {
      if (planned?.answered) await approve("deny")
      return planned
    })
    return {
      delivered,
      planOutbound,
      deps: {
        deliver: async (requestId: string, decision: "allow" | "deny") => {
          delivered.push([requestId, decision])
          return true
        },
        planOutbound,
      } satisfies ExternalNativeCallGateDeps,
    }
  }

  it("denies a mutating call in a restricted workspace without asking anyone", async () => {
    const h = deps(null)
    await expect(
      gateExternalNativeCall(
        { approval, request: request(), workspaceRestricted: true, unattended: false },
        h.deps
      )
    ).resolves.toEqual({ kind: "denied", reason: "workspace_restricted" })
    expect(h.delivered).toEqual([[approval.requestId, "deny"]])
    expect(h.planOutbound).not.toHaveBeenCalled()
  })

  it("plans an outbound command under the chat's ids and answers it when the policy does", async () => {
    const h = deps({ answered: true })
    await expect(
      gateExternalNativeCall(
        {
          approval,
          request: request(),
          workspaceRestricted: false,
          unattended: true,
          executionRunId: "run-1",
        },
        h.deps
      )
    ).resolves.toEqual({ kind: "answered" })
    expect(h.planOutbound).toHaveBeenCalledWith(
      {
        sessionId: "chat-1",
        requestId: approval.requestId,
        toolName: "Bash",
        input: { command: "gh pr create --fill" },
        toolUseID: "item-1",
      },
      { unattended: true, executionRunId: "run-1" },
      expect.any(Function)
    )
    expect(h.delivered).toEqual([[approval.requestId, "deny"]])
  })

  it("leaves an enforced ask to a person only, with the recipients on the card", async () => {
    const review = { targets: [], rootSessionId: "chat-1" } as never
    const h = deps({ answered: false, review, personOnly: true })
    await expect(
      gateExternalNativeCall(
        { approval, request: request(), workspaceRestricted: false, unattended: false },
        h.deps
      )
    ).resolves.toEqual({
      kind: "ask",
      fields: { outbound: review, suppressAlwaysAllowRule: true, requiresPerCallApproval: true },
    })
    expect(h.delivered).toEqual([])
  })

  it("passes an ordinary call to a person unchanged", async () => {
    const h = deps(null)
    await expect(
      gateExternalNativeCall(
        {
          approval,
          request: request({ rawInput: { command: "pnpm test" } }),
          workspaceRestricted: false,
          unattended: false,
        },
        h.deps
      )
    ).resolves.toEqual({ kind: "ask", fields: {} })
  })
})
