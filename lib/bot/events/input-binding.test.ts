import { botInputStillMatches, botSlotFitsTrigger, resolveBotInputBinding } from "./input-binding"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"
import type { PluginBotTriggerDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

const trigger: PluginBotTriggerDef = {
  id: "in",
  kind: "event",
  source: "integration",
  types: ["opened"],
  inputCredentialSlot: "input",
}
const definition = {
  triggers: [trigger],
  requires: {
    credentials: [
      { id: "input", label: "Input" },
      { id: "output", label: "Output" },
    ],
  },
}
const installation = {
  credentialBindings: {
    input: { integrationAccountId: "a" },
    output: { integrationAccountId: "b" },
  },
}

it("keeps output credentials out of input routing and refuses wrong-source or missing slots", () => {
  expect(resolveBotInputBinding(installation, definition, trigger)).toMatchObject({
    kind: "bound",
    slotId: "input",
    integrationAccountId: "a",
  })
  expect(
    resolveBotInputBinding(
      { credentialBindings: { input: { adapterId: "chat" } } },
      definition,
      trigger
    )
  ).toEqual({ kind: "invalid", problem: "wrong_kind" })
  expect(resolveBotInputBinding({ credentialBindings: {} }, definition, trigger)).toEqual({
    kind: "invalid",
    problem: "unbound",
  })
  expect(
    resolveBotInputBinding(installation, definition, { ...trigger, inputCredentialSlot: "missing" })
  ).toEqual({ kind: "invalid", problem: "undeclared" })
})

it("supports explicit installation selection and fences accepted events after rebind", () => {
  const selected = { ...installation, triggerInputSlots: { in: "output" } }
  expect(resolveBotInputBinding(selected, definition, trigger)).toMatchObject({
    integrationAccountId: "b",
  })
  const event = {
    triggerId: "in",
    source: "integration",
    binding: { integrationAccountId: "a" },
  } as BotEventEnvelopeV1
  expect(botInputStillMatches(installation, definition, event)).toBe(true)
  expect(botInputStillMatches(selected, definition, event)).toBe(false)
})

it("allows one legacy account, refuses ambiguity, and preserves credential-free observers", () => {
  const legacy = { ...trigger, inputCredentialSlot: undefined }
  expect(resolveBotInputBinding(installation, { triggers: [legacy] }, legacy)).toEqual({
    kind: "invalid",
    problem: "unchosen",
  })
  expect(
    resolveBotInputBinding(
      { credentialBindings: { old: { integrationAccountId: "a" } } },
      { triggers: [legacy] },
      legacy
    )
  ).toMatchObject({ integrationAccountId: "a" })
  expect(
    resolveBotInputBinding({ credentialBindings: {} }, { triggers: [legacy] }, legacy)
  ).toEqual({ kind: "unscoped" })
})

it("accepts a request from another Bot or Squad, which no declared trigger names", () => {
  const event = { triggerId: "__host:peer-request", source: "bot" } as BotEventEnvelopeV1
  expect(botInputStillMatches(installation, definition, event)).toBe(true)
  expect(
    botInputStillMatches(installation, definition, { ...event, source: "integration" } as never)
  ).toBe(false)
})

describe("botSlotFitsTrigger", () => {
  const ask: PluginBotTriggerDef = { id: "ask", kind: "interaction", adapterTypes: ["slack"] }
  const nightly: PluginBotTriggerDef = { id: "nightly", kind: "schedule", cron: "0 9 * * *" }
  const known = ["slack", "lark"]

  it("judges a bound slot by the account it holds", () => {
    const slot = { id: "input", label: "Input" }
    expect(botSlotFitsTrigger(slot, { integrationAccountId: "a" }, trigger, known)).toBe(true)
    expect(botSlotFitsTrigger(slot, { adapterId: "chat" }, trigger, known)).toBe(false)
    expect(botSlotFitsTrigger(slot, { adapterId: "chat" }, ask, known)).toBe(true)
    expect(botSlotFitsTrigger(slot, { integrationAccountId: "a" }, ask, known)).toBe(false)
  })

  it("judges an unbound slot by what its definition asks for", () => {
    const github = { id: "repo", label: "Repository", integration: "acme:github" }
    const slack = { id: "chat", label: "Chat", integration: "slack" }
    const open = { id: "any", label: "Any" }
    expect(
      [github, slack, open].map((s) => botSlotFitsTrigger(s, undefined, trigger, known))
    ).toEqual([true, false, true])
    expect([github, slack, open].map((s) => botSlotFitsTrigger(s, undefined, ask, known))).toEqual([
      false,
      true,
      true,
    ])
  })

  it("refuses a slot of a platform the trigger does not listen on", () => {
    const lark = { id: "chat", label: "Chat", integration: "lark" }
    expect(botSlotFitsTrigger(lark, { adapterId: "adp_1" }, ask, known)).toBe(false)
  })

  it("gives a trigger that listens on no account no slot at all", () => {
    expect(
      botSlotFitsTrigger({ id: "any", label: "Any" }, { integrationAccountId: "a" }, nightly, known)
    ).toBe(false)
  })
})
