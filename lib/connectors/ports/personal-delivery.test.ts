/** @jest-environment node */
jest.mock("../personal-delivery", () => ({
  resolveConnectorSinkAudience: jest.fn(async () => ({ kind: "unknown", label: "x" })),
  checkConnectorPersonalSink: jest.fn(async () => ({ outcome: "allow" })),
}))
jest.mock("../personal-disclosure", () => ({
  offerPersonalToolDisclosure: jest.fn(async () => true),
}))
jest.mock("../delegated-authorization", () => ({
  offerDelegatedAuthorization: jest.fn(async () => "already-offered"),
}))

import { checkConnectorPersonalSink, resolveConnectorSinkAudience } from "../personal-delivery"
import { offerPersonalToolDisclosure } from "../personal-disclosure"
import { offerDelegatedAuthorization } from "../delegated-authorization"
import { port } from "./personal-delivery"

const context = { executionRunId: "run-1" }

describe("personal-delivery port", () => {
  it("resolves audiences and decides deliveries at the connector boundary", async () => {
    const recipients = [{ kind: "person", channel: "a1", recipient: "person:a1:U1" }] as never
    await port.resolveAudience("a1", "slack:a1:C1", recipients)
    expect(resolveConnectorSinkAudience).toHaveBeenCalledWith("a1", "slack:a1:C1", recipients)

    await expect(
      port.checkSink(context, "a1", undefined, "payload", { canNarrow: true })
    ).resolves.toEqual({ outcome: "allow" })
    expect(checkConnectorPersonalSink).toHaveBeenCalledWith(context, "a1", undefined, "payload", {
      canNarrow: true,
    })
  })

  it("offers a private disclosure and an authorization link through their owners", async () => {
    await expect(
      port.offerToolDisclosure(context, "connector_send", { text: "hi" }, "req-1")
    ).resolves.toBe(true)
    expect(offerPersonalToolDisclosure).toHaveBeenCalledWith(
      context,
      "connector_send",
      { text: "hi" },
      "req-1"
    )

    const offer = {
      adapterId: "a1",
      conversationKey: "lark:a1:oc_1",
      executionRunId: "run-1",
      person: {
        kind: "platform" as const,
        platform: "lark",
        adapterId: "a1",
        remoteUserId: "ou_1",
      },
    }
    await expect(port.offerAuthorization(offer)).resolves.toBe("already-offered")
    expect(offerDelegatedAuthorization).toHaveBeenCalledWith(offer)
  })
})
