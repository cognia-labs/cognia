jest.mock("@/lib/connectors/personal-delivery", () => ({
  ...jest.requireActual("@/lib/connectors/personal-delivery"),
  checkConnectorPersonalSink: jest.fn(async () => ({ outcome: "allow" })),
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  checkPersonalSink: jest.fn(async () => ({ outcome: "allow" })),
  readRunPersonalTaint: jest.fn(async () => ({ verified: true, marks: [] })),
}))
jest.mock("./_helpers", () => ({
  ...jest.requireActual("./_helpers"),
  resolveChatCapableAdapter: jest.fn(),
  withScopeCapture: jest.fn((_id: string, fn: () => Promise<unknown>) => fn()),
}))

jest.mock("@/lib/connectors/conversation-bootstrap", () => ({
  bootstrapConversation: jest.fn(),
}))

jest.mock("@/lib/connectors/session-bindings", () => ({
  findSessionByConversationKey: jest.fn(),
}))

jest.mock("@/lib/db/conversation-overrides", () => ({
  ...jest.requireActual("@/lib/db/conversation-overrides"),
  upsertByConversationKey: jest.fn().mockResolvedValue({ id: "cov_1" }),
}))

jest.mock("@/lib/db/outbound-jobs", () => ({
  enqueueOutbound: jest.fn().mockResolvedValue({ id: "job1" }),
}))

// The outbound policy's mode and its drafts (ADR-0239), per test.
let mockOutboundSettings: { agentPermissions?: unknown } = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: mockOutboundSettings }) },
}))
jest.mock("@/lib/db/connector-drafts", () => ({
  createDraft: jest.fn(async () => ({ id: "cdr_1" })),
}))

jest.mock("@cognia/redact", () => ({
  hasNoLeakingPiiDeep: jest.fn(() => true),
}))

jest.mock("@/lib/connectors/team-dispatch", () => ({
  startTeamRunFromIM: jest.fn().mockResolvedValue({ started: true }),
}))

jest.mock("@/lib/connectors/audit", () => ({
  appendAudit: jest.fn().mockResolvedValue(undefined),
}))

import { z } from "zod"

import { getSharedBuiltInSkillRegistry } from "../registry"
import "./dispatch-task"
import { resolveChatCapableAdapter } from "./_helpers"
import { bootstrapConversation } from "@/lib/connectors/conversation-bootstrap"
import { findSessionByConversationKey } from "@/lib/connectors/session-bindings"
import { upsertByConversationKey } from "@/lib/db/conversation-overrides"
import { enqueueOutbound } from "@/lib/db/outbound-jobs"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import { startTeamRunFromIM } from "@/lib/connectors/team-dispatch"
import { appendAudit } from "@/lib/connectors/audit"
import {
  __resetAuthorizedToolCallsForTesting,
  authorizeOutboundToolCall,
  rememberPlannedOutboundToolCall,
} from "@/lib/policy/action-review/authorized-tool-calls"

const mResolve = resolveChatCapableAdapter as jest.Mock
const mBootstrap = bootstrapConversation as jest.Mock
const mFindSession = findSessionByConversationKey as jest.Mock
const mUpsert = upsertByConversationKey as jest.Mock
const mEnqueue = enqueueOutbound as jest.Mock
const mPii = hasNoLeakingPiiDeep as jest.Mock
const mStartRun = startTeamRunFromIM as jest.Mock
const mAudit = appendAudit as jest.Mock

const mCreateChat = jest.fn()

function skill() {
  const s = getSharedBuiltInSkillRegistry()
    .list()
    .find((x) => x.id === "im.dispatch_task")
  if (!s) throw new Error("im.dispatch_task not registered")
  return s
}

beforeEach(() => {
  jest.clearAllMocks()
  mockOutboundSettings = { agentPermissions: { outboundAuthorization: "shadow" } }
  __resetAuthorizedToolCallsForTesting()
  mPii.mockReturnValue(true)
  mResolve.mockResolvedValue({
    adapterId: "a1",
    platform: "lark",
    adapter: { createChat: mCreateChat },
  })
  mCreateChat.mockResolvedValue({ chatId: "oc_new" })
  mBootstrap.mockResolvedValue({
    conversationKey: "lark:a1:oc_new",
    sessionId: "s_new",
    created: true,
  })
  mFindSession.mockResolvedValue(undefined)
  mStartRun.mockResolvedValue({ started: true })
})

describe("im.dispatch_task execute — create-new path", () => {
  it("creates the chat, bootstraps, binds the Squad (clearing squadDisabled), posts the brief, and starts the run", async () => {
    const out = await skill().execute(
      {
        title: "Ship W4",
        brief: "Implement the dispatch skill",
        respondWithTeamId: "team_1",
        memberIds: ["ou_a", "ou_b"],
      },
      { sessionId: "s", executionRunId: "exact-dispatch-task" }
    )

    expect(mCreateChat).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Ship W4", memberIds: ["ou_a", "ou_b"] })
    )
    expect(mCreateChat.mock.calls[0][0].idempotencyKey).toEqual(expect.any(String))
    expect(mBootstrap).toHaveBeenCalledWith({
      platform: "lark",
      adapterId: "a1",
      remoteChatId: "oc_new",
      name: "Ship W4",
      source: "im.dispatch_task",
    })

    // Squad binding clears an earlier `squadDisabled` veto and disables
    // competing workflow/characterTeam routes (A05).
    expect(mUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "lark:a1:oc_new",
        sessionId: "s_new",
        squadId: "team_1",
        squadDisabled: undefined,
        workflowId: undefined,
        workflowDisabled: true,
        characterTeamId: undefined,
      })
    )

    expect(mEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "a1",
        conversationKey: "lark:a1:oc_new",
        source: "skill",
      }),
      {
        signal: undefined,
        executionContext: { sessionId: "s", executionRunId: "exact-dispatch-task" },
      }
    )
    const request = mEnqueue.mock.calls[0][0].request
    expect(request.segments).toEqual([
      { type: "text", text: "【Ship W4】\nImplement the dispatch skill" },
    ])
    expect(request.metadata.idempotencyKey).toMatch(/^dispatch-brief:/)

    expect(mStartRun).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: "team_1",
        goal: "Implement the dispatch skill",
        adapterId: "a1",
        conversationKey: "lark:a1:oc_new",
        sessionId: "s_new",
      })
    )

    expect(mAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterId: "a1",
        kind: "task.dispatched",
        conversationKey: "lark:a1:oc_new",
        fields: expect.objectContaining({
          conversationKey: "lark:a1:oc_new",
          teamId: "team_1",
          created: true,
          brief: "queued",
          jobId: "job1",
          runStarted: true,
        }),
      })
    )

    expect(out).toEqual({
      conversationKey: "lark:a1:oc_new",
      sessionId: "s_new",
      chatId: "oc_new",
      created: true,
      bound: { teamId: "team_1" },
      brief: "queued",
      jobId: "job1",
      run: "started",
    })
  })

  it("posts the brief into the new chat under the call that created it (ADR-0239)", async () => {
    rememberPlannedOutboundToolCall({
      sessionId: "s",
      requestId: "req_1",
      toolUseId: "toolu_1",
      toolName: "im_dispatch_task",
      fingerprints: [],
    })
    authorizeOutboundToolCall("s", "req_1", { authority: "human", grant: { scope: "once" } })
    mockOutboundSettings = { agentPermissions: { outboundAuthorization: "enforce" } }
    const out = await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_1", memberIds: ["ou_a"] },
      {
        sessionId: "s",
        outboundAuthorization: { kind: "tool-call", sessionId: "s", toolUseId: "toolu_1" },
      }
    )
    expect(mEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ authorizedBy: expect.objectContaining({ receiptId: "req_1" }) }),
      { signal: undefined, executionContext: { sessionId: "s", executionRunId: undefined } }
    )
    expect(out).toMatchObject({ brief: "queued", jobId: "job1", run: "started" })
  })

  it("holds chat creation, responder bind, and team run until human draft approval (D12-03, ADV08)", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    mockOutboundSettings = { agentPermissions: { outboundAuthorization: "enforce" } }
    const out = await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_1", memberIds: ["ou_a"] },
      { sessionId: "s" }
    )
    expect(mCreateChat).not.toHaveBeenCalled()
    expect(mBootstrap).not.toHaveBeenCalled()
    expect(mEnqueue).not.toHaveBeenCalled()
    expect(mUpsert).not.toHaveBeenCalled()
    expect(mStartRun).not.toHaveBeenCalled()
    expect(out).toMatchObject({
      created: false,
      brief: "drafted",
      draftId: "cdr_1",
      run: "drafted",
      pendingBind: { teamId: "team_1" },
    })
    warn.mockRestore()
  })

  it("surfaces invalidMemberIds from createChat as a partial outcome", async () => {
    mCreateChat.mockResolvedValue({ chatId: "oc_new", invalidMemberIds: ["ou_bad"] })
    const out = (await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_1", memberIds: ["ou_a", "ou_bad"] },
      { sessionId: "s" }
    )) as { invalidMemberIds?: string[] }
    expect(out.invalidMemberIds).toEqual(["ou_bad"])
  })

  it("reports the run failure reason when the team run does not start", async () => {
    mStartRun.mockResolvedValue({ started: false, reason: "team_not_found" })
    const out = (await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_missing" },
      { sessionId: "s" }
    )) as { run?: string }
    expect(out.run).toBe("team_not_found")
    expect(mAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "task.dispatched",
        fields: expect.objectContaining({ runStarted: false }),
      })
    )
  })

  it("threads the explicit adapterId into adapter resolution", async () => {
    await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_1", adapterId: "a-other" },
      { sessionId: "s" }
    )
    expect(mResolve).toHaveBeenCalledWith(expect.anything(), ["chat.create"], "a-other")
  })
})

describe("im.dispatch_task execute — existing-conversation path", () => {
  it("resolves the bound session, binds a character WITHOUT touching squadDisabled, and never auto-runs", async () => {
    mFindSession.mockResolvedValue({
      id: "s_ex",
      platformBinding: {
        conversationRef: { platform: "lark", adapterId: "a2", channelId: "oc_ex" },
      },
    })
    const out = await skill().execute(
      {
        title: "Follow up",
        brief: "Check the numbers",
        respondWithCharacterId: "char_1",
        existingConversationKey: "lark:a2:oc_ex",
      },
      { sessionId: "s" }
    )

    expect(mCreateChat).not.toHaveBeenCalled()
    expect(mResolve).not.toHaveBeenCalled()
    expect(mBootstrap).not.toHaveBeenCalled()

    expect(mUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "lark:a2:oc_ex",
        sessionId: "s_ex",
        characterId: "char_1",
        characterDisabled: undefined,
        squadId: undefined,
        squadDisabled: true,
        workflowId: undefined,
        workflowDisabled: true,
        characterTeamId: undefined,
      })
    )

    expect(mEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ adapterId: "a2", conversationKey: "lark:a2:oc_ex" }),
      expect.objectContaining({ executionContext: { sessionId: "s", executionRunId: undefined } })
    )
    expect(mEnqueue.mock.calls[0][0].request.conversationRef).toEqual({
      platform: "lark",
      adapterId: "a2",
      channelId: "oc_ex",
    })

    // Characters respond to the next inbound — nothing to "start".
    expect(mStartRun).not.toHaveBeenCalled()

    expect(out).toEqual({
      conversationKey: "lark:a2:oc_ex",
      sessionId: "s_ex",
      created: false,
      bound: { characterId: "char_1" },
      brief: "queued",
      jobId: "job1",
    })
  })

  it("throws an actionable error for an unknown existingConversationKey", async () => {
    mFindSession.mockResolvedValue(undefined)
    await expect(
      skill().execute(
        {
          title: "T",
          brief: "B",
          respondWithTeamId: "team_1",
          existingConversationKey: "lark:a2:oc_ghost",
        },
        { sessionId: "s" }
      )
    ).rejects.toThrow(/Unknown conversation lark:a2:oc_ghost/)
    expect(mUpsert).not.toHaveBeenCalled()
    expect(mEnqueue).not.toHaveBeenCalled()
  })
})

describe("im.dispatch_task execute — startRun / PII gates", () => {
  it("startRun:false binds the team but skips the auto-run", async () => {
    const out = (await skill().execute(
      { title: "T", brief: "B", respondWithTeamId: "team_1", startRun: false },
      { sessionId: "s" }
    )) as { run?: string }
    expect(mStartRun).not.toHaveBeenCalled()
    expect(out.run).toBeUndefined()
    expect(mAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "task.dispatched",
        fields: expect.not.objectContaining({ runStarted: expect.anything() }),
      })
    )
  })

  it("D12-03: blocks a PII-leaking brief BEFORE creating any chat or mutating routing", async () => {
    mPii.mockReturnValue(false)
    const out = (await skill().execute(
      { title: "T", brief: "mail alice@corp.com", respondWithTeamId: "team_1" },
      { sessionId: "s" }
    )) as { brief?: string; run?: string; created?: boolean }

    expect(mCreateChat).not.toHaveBeenCalled()
    expect(mUpsert).not.toHaveBeenCalled()
    expect(mEnqueue).not.toHaveBeenCalled()
    expect(mStartRun).not.toHaveBeenCalled()

    expect(out.created).toBe(false)
    expect(out.brief).toBe("pii_blocked")
    expect(out.run).toBe("pii_blocked")
    expect(mAudit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "adapter.error", reason: "pii_blocked" })
    )
  })

  it("D12-02 & D12-03: threads session + initiatorUserId, surfaces runId/blockers, and uses deterministic keys on retry", async () => {
    const existingSession = {
      id: "s_d1202",
      platformBinding: {
        conversationRef: { platform: "lark", adapterId: "a1", channelId: "oc_d1202" },
      },
    }
    mFindSession.mockResolvedValue(existingSession)
    mStartRun.mockResolvedValueOnce({
      started: true,
      runId: "squad-run-99",
    })
    const ctx = {
      sessionId: "s",
      executionRunId: "exec-d1202",
      actingSenders: [{ remoteUserId: "ou_initiator" }],
    }
    const input = {
      title: "Release Prep",
      brief: "Prepare changelog",
      respondWithTeamId: "team_1",
      existingConversationKey: "lark:a1:oc_d1202",
    }
    const first = await skill().execute(input, ctx)
    expect(mStartRun).toHaveBeenCalledWith(
      expect.objectContaining({
        session: existingSession,
        initiatorUserId: "ou_initiator",
      })
    )
    expect(first).toMatchObject({ brief: "queued", run: "started", runId: "squad-run-99" })

    // Re-entering with identical args + execution scope reuses the exact idempotency key,
    // and surfaces readiness blockers when the team is not ready.
    const blockers = [{ code: "missing_workspace", message: "No workspace bound" }]
    mStartRun.mockResolvedValueOnce({ started: false, reason: "not_ready", blockers })
    const second = await skill().execute(input, ctx)
    expect(mEnqueue.mock.calls[0][0].request.metadata.idempotencyKey).toBe(
      mEnqueue.mock.calls[1][0].request.metadata.idempotencyKey
    )
    expect(mStartRun.mock.calls[0][0].runId).toEqual(expect.stringMatching(/^dispatch-team:/))
    expect(mStartRun.mock.calls[0][0].runId).toBe(mStartRun.mock.calls[1][0].runId)
    expect(second).toMatchObject({ run: "not_ready", blockers })
  })
})

describe("im.dispatch_task schema — responder refine", () => {
  const base = { title: "T", brief: "B" }

  it("rejects when NEITHER responder field is provided", () => {
    expect(skill().inputSchema.safeParse(base).success).toBe(false)
  })

  it("rejects when BOTH responder fields are provided", () => {
    expect(
      skill().inputSchema.safeParse({
        ...base,
        respondWithTeamId: "team_1",
        respondWithCharacterId: "char_1",
      }).success
    ).toBe(false)
  })

  it("accepts exactly one responder field", () => {
    expect(skill().inputSchema.safeParse({ ...base, respondWithTeamId: "team_1" }).success).toBe(
      true
    )
    expect(
      skill().inputSchema.safeParse({ ...base, respondWithCharacterId: "char_1" }).success
    ).toBe(true)
  })

  it("stays representable as a JSON Schema for the MCP manifest despite the refine", () => {
    expect(() => z.toJSONSchema(skill().inputSchema)).not.toThrow()
  })
})
