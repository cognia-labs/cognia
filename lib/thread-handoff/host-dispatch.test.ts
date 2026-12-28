/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { buildThreadHandoffOffer } from "./orchestrator"
import { buildThreadHandoffPreflightEnvironment } from "./host-dispatch"
import * as audit from "@/lib/placement/dispatch-failure-audit"
import * as service from "./service"
jest.mock("@/lib/placement/dispatch-failure-audit", () => ({
  recordHostDispatchCorrection: jest.fn(async () => undefined),
}))
jest.mock("./service", () => {
  const actual = jest.requireActual("./service")
  return {
    ...actual,
    offerThreadHandoff: jest.fn(actual.offerThreadHandoff),
    commitThreadHandoff: jest.fn(actual.commitThreadHandoff),
    abortThreadHandoff: jest.fn(actual.abortThreadHandoff),
  }
})

import {
  THREAD_HANDOFF_COMMANDS,
  dispatchThreadHandoffCommand,
  isThreadHandoffCommand,
  resolveThreadHandoffWorkspaceBinding,
} from "./host-dispatch"
import type { CodeCheckout } from "@/lib/task-workspace/types"

jest.mock("@/lib/db/thread-handoff-tickets", () => ({
  getThreadHandoffTicket: jest.fn(async () => ({ ticketId: "ticket-1", state: "frozen" })),
}))

describe("thread handoff host dispatch", () => {
  it("keeps the six-command family closed", () => {
    expect(THREAD_HANDOFF_COMMANDS).toHaveLength(6)
    for (const command of THREAD_HANDOFF_COMMANDS)
      expect(isThreadHandoffCommand(command)).toBe(true)
    expect(isThreadHandoffCommand("thread_handoff_delete")).toBe(false)
  })

  it("returns the persisted role-specific status", async () => {
    await expect(
      dispatchThreadHandoffCommand(
        "thread_handoff_status",
        { ticketId: "ticket-1", role: "source" },
        { importSession: jest.fn() }
      )
    ).resolves.toEqual({ ticketId: "ticket-1", state: "frozen" })
  })
})

describe("host handoff preflight and dispatch", () => {
  afterEach(() => jest.restoreAllMocks())

  it("recognizes mounted workspace roots during destination preflight", async () => {
    const id = "handoff-root-project"
    await getDb().projects.put({
      id,
      name: "Target workspace",
      roots: [
        { id: "primary", path: "/workspace/app", isPrimary: true },
        { id: "secondary", path: "/workspace/assets" },
      ],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(1),
      updatedAt: new Date(1),
      lastAccessedAt: new Date(1),
    })
    try {
      const offer = await buildThreadHandoffOffer(
        { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
        { kind: "cloud", hostRef: "target" },
        100,
        { messages: [], deployments: [] }
      )
      const environment = await buildThreadHandoffPreflightEnvironment(offer.ticket)
      expect(environment.workspaceRefs).toEqual(
        expect.arrayContaining([id, "/workspace/app", "/workspace/assets"])
      )
    } finally {
      await getDb().projects.delete(id)
    }
  })

  it("advertises structured import without claiming a foreign native runtime session", async () => {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "cloud", hostRef: "target" },
      100,
      { messages: [], deployments: [] }
    )
    const env = await buildThreadHandoffPreflightEnvironment(offer.ticket)
    expect(env.capabilities).toContain("thread-handoff-structured-v1")
    expect(env.capabilities).not.toContain("ai-sdk-minimal-v1")
    const desktop = window as typeof window & { __TAURI_INTERNALS__?: unknown }
    desktop.__TAURI_INTERNALS__ = {}
    try {
      const host = await buildThreadHandoffPreflightEnvironment(offer.ticket)
      expect(host.capabilities).toContain("ai-sdk-minimal-v1")
    } finally {
      delete desktop.__TAURI_INTERNALS__
    }
    expect(env.nativeRuntimeAvailable).toBe(false)
    expect(env.attachmentRefs).toEqual([])
  })

  it("recomputes target preflight instead of trusting the sender's successful result", async () => {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "cloud", hostRef: "target" },
      100,
      { messages: [], deployments: [] }
    )
    const importSession = jest.fn()
    await expect(
      dispatchThreadHandoffCommand(
        "thread_handoff_accept",
        {
          ticket: { ...offer.ticket, role: "target", preflight: { ok: true } },
          envelope: offer.envelope,
        },
        {
          importSession,
          now: () => 200,
          preflightEnvironment: async () => ({
            capabilities: [],
            hostOperations: [],
            providerRefs: [],
            models: [],
            credentialProfileRefs: [],
            workspaceRefs: [],
            attachmentRefs: [],
            protocolVersion: 1,
            nativeRuntimeAvailable: false,
          }),
        }
      )
    ).rejects.toThrow("thread_handoff_preflight_blocked")
    expect(importSession).not.toHaveBeenCalled()
  })

  it("refuses an accept whose code checkout this host does not hold, before importing", async () => {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "desktop", hostRef: "target" },
      100,
      {
        messages: [],
        deployments: [],
        codeCheckout: { checkoutId: "0190e0e0-1111-7222-8333-444455556666" },
      }
    )
    expect(offer.ticket.project.codeCheckout).toEqual({
      checkoutId: "0190e0e0-1111-7222-8333-444455556666",
    })
    const importSession = jest.fn()
    await expect(
      dispatchThreadHandoffCommand(
        "thread_handoff_accept",
        { ticket: { ...offer.ticket, role: "target" }, envelope: offer.envelope },
        {
          importSession,
          now: () => 200,
          preflightEnvironment: async () => ({
            capabilities: offer.ticket.requirements.capabilities,
            hostOperations: [],
            providerRefs: [],
            models: [],
            credentialProfileRefs: [],
            workspaceRefs: [],
            attachmentRefs: [],
            protocolVersion: 1,
            nativeRuntimeAvailable: false,
          }),
          bindingSources: { project: async () => undefined, checkout: async () => null },
        }
      )
    ).rejects.toThrow("thread_handoff_code_checkout_missing")
    expect(importSession).not.toHaveBeenCalled()
  })

  it("routes offer, preflight, source/target commit, and abort to the ownership service", async () => {
    await getDb().hostDispatchQueue.clear()
    const offer = jest
      .mocked(service.offerThreadHandoff)
      .mockResolvedValue({ ticketId: "ticket" } as never)
    const commit = jest
      .mocked(service.commitThreadHandoff)
      .mockResolvedValue({ ticket: { ticketId: "ticket" }, proof: { state: "committed" } } as never)
    const abort = jest
      .mocked(service.abortThreadHandoff)
      .mockResolvedValue({ state: "aborted" } as never)
    const deps = { importSession: jest.fn(), now: () => 200 }
    await dispatchThreadHandoffCommand(
      "thread_handoff_offer",
      { ticket: { ticketId: "ticket" } },
      deps
    )
    expect(offer).toHaveBeenCalledWith({ ticketId: "ticket" }, 200)
    await dispatchThreadHandoffCommand(
      "thread_handoff_commit",
      { ticketId: "ticket", role: "source", acceptedProof: { state: "accepted" } },
      deps
    )
    await dispatchThreadHandoffCommand(
      "thread_handoff_commit",
      { ticketId: "ticket", role: "target", sourceCommitProof: { state: "committed" } },
      deps
    )
    expect(commit).toHaveBeenCalledTimes(2)
    await dispatchThreadHandoffCommand(
      "thread_handoff_abort",
      { ticketId: "ticket", role: "source", peerDisposition: "not-accepted" },
      deps
    )
    expect(abort).toHaveBeenCalledWith({
      ticketId: "ticket",
      role: "source",
      peerDisposition: "not-accepted",
      at: 200,
    })
  })
})

describe("what a peer may say about a handoff", () => {
  const deps = { importSession: jest.fn(), now: () => 200 }

  it("corrects the delivery alert when the proof came after the deadline (H04)", async () => {
    const correct = jest.mocked(audit.recordHostDispatchCorrection)
    const reply = { ticket: { ticketId: "ticket" }, proof: { state: "committed" } }
    const commit = jest.mocked(service.commitThreadHandoff)
    commit.mockResolvedValueOnce(reply as never)
    const args = { ticketId: "ticket", role: "source", acceptedProof: {} }
    await dispatchThreadHandoffCommand("thread_handoff_commit", args, deps)
    expect(correct).not.toHaveBeenCalled()
    commit.mockResolvedValueOnce({ ...reply, correctedDeliveryFailure: true } as never)
    // The correction is this Host's own business; the peer's answer has a fixed shape.
    await expect(
      dispatchThreadHandoffCommand("thread_handoff_commit", args, deps)
    ).resolves.toEqual(reply)
    expect(correct).toHaveBeenCalledWith("ticket", 200)
  })

  it("does not take a peer's word that the peer could not be asked (H02)", async () => {
    const abort = jest.mocked(service.abortThreadHandoff).mockResolvedValue({} as never)
    await dispatchThreadHandoffCommand(
      "thread_handoff_abort",
      { ticketId: "ticket", role: "source", peerDisposition: "unconfirmed" },
      deps
    )
    expect(abort).toHaveBeenLastCalledWith(expect.objectContaining({ peerDisposition: undefined }))
  })
})

describe("resolveThreadHandoffWorkspaceBinding (ADR-0224 A11b)", () => {
  const checkout: CodeCheckout = {
    checkoutId: "0190e0e0-1111-7222-8333-444455556666",
    root: "/srv/executions/handoffs/0190e0e0-1111-7222-8333-444455556666",
    workingDir: "/srv/executions/handoffs/0190e0e0-1111-7222-8333-444455556666/apps/web",
    kind: "git-patch",
    branch: "cognia/handoff-444455556666",
    baseCommit: "a".repeat(40),
    baseRef: "main",
    subdir: "",
    projectId: "project-app",
    remoteUrl: "https://github.com/acme/app.git",
    createdAt: 1,
  }
  async function ticketWith(project: Record<string, unknown>) {
    const offer = await buildThreadHandoffOffer(
      { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 },
      { kind: "desktop", hostRef: "target" },
      100,
      { messages: [], deployments: [] }
    )
    return { ...offer.ticket, project }
  }

  const app = { id: "project-app", roots: [{ id: "r1", path: "/srv/app", isPrimary: true }] }
  const environment = { kind: "environment", environmentId: "env-1" } as const

  it("files the session under a workspace this host has, in the checkout it resolved", async () => {
    const binding = await resolveThreadHandoffWorkspaceBinding(
      await ticketWith({
        workspaceRef: "project-app",
        environment,
        codeCheckout: { checkoutId: checkout.checkoutId },
      }),
      { project: async (id) => (id === app.id ? app : undefined), checkout: async () => checkout }
    )
    expect(binding).toEqual({
      workspace: { projectId: "project-app", root: { id: "r1", path: "/srv/app" }, environment },
      workingDir: checkout.workingDir,
    })
  })

  it("leaves a workspace this host lacks unbound, and binds nothing without a checkout", async () => {
    await expect(
      resolveThreadHandoffWorkspaceBinding(await ticketWith({ workspaceRef: "project-other" }), {
        project: async () => undefined,
        checkout: async () => checkout,
      })
    ).resolves.toEqual({})
  })

  it("refuses a checkout made for another workspace", async () => {
    await expect(
      resolveThreadHandoffWorkspaceBinding(
        await ticketWith({
          workspaceRef: "project-x",
          codeCheckout: { checkoutId: checkout.checkoutId },
        }),
        { project: async (id) => ({ ...app, id }), checkout: async () => checkout }
      )
    ).rejects.toThrow("thread_handoff_code_checkout_workspace_mismatch")
  })
})
