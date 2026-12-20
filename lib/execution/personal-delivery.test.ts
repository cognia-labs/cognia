/** @jest-environment node */
const mockPorts = new Map<string, unknown>()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) => mockPorts.get(id) ?? null,
}))
jest.mock("./personal-sink", () => ({
  checkPersonalSink: jest.fn(async () => ({ outcome: "allow" })),
}))

import type { PersonalDeliveryPort } from "@/types/modules/ports/personal-delivery"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/index"
import { checkPersonalSink } from "./personal-sink"
import {
  checkConnectorPersonalSink,
  offerDelegatedAuthorization,
  offerPersonalToolDisclosure,
  resolveConnectorSinkAudience,
} from "./personal-delivery"

const checkPersonalSinkMock = checkPersonalSink as jest.Mock
const context = { executionRunId: "run-1" }
const person = {
  kind: "platform" as const,
  platform: "slack",
  adapterId: "a1",
  remoteUserId: "U1",
}

type Port = PersonalDeliveryPort

function provider() {
  return {
    resolveAudience: jest.fn(
      async (
        ..._args: Parameters<Port["resolveAudience"]>
      ): ReturnType<Port["resolveAudience"]> => ({
        kind: "group",
        members: [],
      })
    ),
    checkSink: jest.fn(
      async (..._args: Parameters<Port["checkSink"]>): ReturnType<Port["checkSink"]> => ({
        outcome: "allow",
      })
    ),
    offerToolDisclosure: jest.fn(
      async (..._args: Parameters<Port["offerToolDisclosure"]>): Promise<boolean> => true
    ),
    offerAuthorization: jest.fn(
      async (
        ..._args: Parameters<Port["offerAuthorization"]>
      ): ReturnType<Port["offerAuthorization"]> => "queued"
    ),
  } satisfies Port
}

beforeEach(() => {
  mockPorts.clear()
  checkPersonalSinkMock.mockClear()
})

describe("with the connectors providing personal-delivery", () => {
  it("asks the provider for every audience, decision and offer", async () => {
    const port = provider()
    mockPorts.set("personal-delivery", port)
    const recipients = [{ kind: "person", channel: "a1", recipient: "person:a1:U1" }] as never

    await expect(resolveConnectorSinkAudience("a1", "slack:a1:C1", recipients)).resolves.toEqual({
      kind: "group",
      members: [],
    })
    expect(port.resolveAudience).toHaveBeenCalledWith("a1", "slack:a1:C1", recipients)

    await checkConnectorPersonalSink(
      context,
      "a1",
      "slack:a1:C1",
      { text: "x" },
      { canNarrow: true }
    )
    expect(port.checkSink).toHaveBeenCalledWith(
      context,
      "a1",
      "slack:a1:C1",
      { text: "x" },
      { canNarrow: true }
    )
    expect(checkPersonalSinkMock).not.toHaveBeenCalled()

    await expect(offerPersonalToolDisclosure(context, "connector_send", {}, "r1")).resolves.toBe(
      true
    )
    expect(port.offerToolDisclosure).toHaveBeenCalledWith(context, "connector_send", {}, "r1")

    const offer = {
      adapterId: "a1",
      conversationKey: "slack:a1:C1",
      executionRunId: "run-1",
      person,
    }
    await expect(offerDelegatedAuthorization(offer)).resolves.toBe("queued")
    expect(port.offerAuthorization).toHaveBeenCalledWith(offer)
  })
})

describe("with no provider", () => {
  it("proves no audience and offers nothing", async () => {
    await expect(resolveConnectorSinkAudience("a1", "slack:a1:C1")).resolves.toEqual({
      kind: "unknown",
      label: "connector:a1",
    })
    await expect(offerPersonalToolDisclosure(context, "connector_send", {}, "r1")).resolves.toBe(
      false
    )
    await expect(
      offerDelegatedAuthorization({
        adapterId: "a1",
        conversationKey: "slack:a1:C1",
        executionRunId: "run-1",
        person,
      })
    ).resolves.toBe("unsupported")
  })

  it("decides the delivery against an unknown audience", async () => {
    const recipients = [{ kind: "person", channel: "a1", recipient: "person:a1:U1" }] as never
    await checkConnectorPersonalSink(context, "a1", undefined, "payload", {
      recipients,
      canNarrow: true,
    })
    expect(checkPersonalSinkMock).toHaveBeenCalledWith(
      context,
      { kind: "unknown", label: "connector:a1" },
      "payload",
      { adapterId: "a1", conversationKey: undefined, recipients },
      { canNarrow: true }
    )
  })

  it("never hashes media a request names by URL or path", async () => {
    const request = {
      conversationRef: { platform: "slack", adapterId: "a1" },
      segments: [{ type: "image", url: "https://example.test/a.png" }],
      metadata: { idempotencyKey: "k" },
    } as unknown as OutboundRequest
    await checkConnectorPersonalSink(context, "a1", "slack:a1:C1", request, { request })
    expect(checkPersonalSinkMock).toHaveBeenCalledWith(
      context,
      { kind: "unknown", label: "connector:a1" },
      undefined,
      { adapterId: "a1", conversationKey: "slack:a1:C1" },
      { canNarrow: undefined }
    )
  })
})
