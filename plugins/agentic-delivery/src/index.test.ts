import { validatePluginManifest } from "@cognia/plugin-sdk/manifest"

import plugin, { agenticDelivery, createAgenticDelivery, deliveryBotDef, manifest } from "./index"
import { createFakeHost } from "./delivery.test-helpers"
import packaged from "../plugin.json"

it("keeps the packaged manifest identical to the module manifest", () => {
  expect(JSON.parse(JSON.stringify(manifest))).toEqual(packaged)
})

it("passes the validator the plugin manager runs at install", () => {
  const result = validatePluginManifest(packaged)
  expect({ errors: result.errors, valid: result.valid }).toEqual({ errors: [], valid: true })
})

it("ships the same keys in English and Chinese, with labels for every trigger", () => {
  const { en, "zh-CN": zh } = packaged.i18n.locales
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  for (const trigger of deliveryBotDef.triggers) {
    expect(en[trigger.labelKey as keyof typeof en]).toBe(trigger.label)
    expect(zh[trigger.labelKey as keyof typeof zh]).toBeTruthy()
  }
  for (const stage of [
    "readiness",
    "plan",
    "dispatch",
    "execute",
    "verify",
    "publish",
    "accept",
    "complete",
  ]) {
    expect(en[`stage.${stage}` as keyof typeof en]).toBeTruthy()
  }
})

it("declares triggers a person starts, a queue that serialises per delivery, and a default-on watch", () => {
  expect(deliveryBotDef.triggers.map((trigger) => [trigger.id, trigger.kind])).toEqual([
    ["start", "manual"],
    ["advance", "manual"],
    ["decided", "event"],
    ["watch", "poll"],
  ])
  const decided = deliveryBotDef.triggers.find((trigger) => trigger.id === "decided")!
  expect(decided).toMatchObject({ source: "bot", types: ["agentic-delivery.decision"] })
  expect(decided).not.toHaveProperty("correlationKey")
  expect(deliveryBotDef.triggers.find((trigger) => trigger.id === "advance")).toMatchObject({
    concurrencyKey: "delivery:{{resource.id}}",
  })
  expect(deliveryBotDef.policy).toMatchObject({
    allowSelfTriggering: false,
    maxAuthority: "acceptEdits",
  })
})

it("asks only for what the namespaces it calls require, and is desktop-only until a Host ran it", () => {
  expect([...packaged.permissions].sort()).toEqual(
    [
      "agent:control",
      "agent:dispatch",
      "extension:ui",
      "git:read",
      "git:write",
      "integrations:execute",
      "issue:read",
      "issue:write",
      "project:read",
    ].sort()
  )
  expect(packaged.runtimeCompatibility.tauri.availability).toBe("supported")
  expect(packaged.runtimeCompatibility.headless.availability).toBe("blocked")
})

it("runs the handler only while active", async () => {
  const host = createFakeHost()
  const { run } = host.botRun("r1", { triggerId: "watch" } as never)
  await expect(agenticDelivery(run)).rejects.toThrow("not active")
  await plugin.activate?.(host.context)
  await expect(agenticDelivery(run)).resolves.toMatchObject({ output: { open: 0 } })
  await expect(createAgenticDelivery(host.context)(run)).resolves.toMatchObject({
    output: { open: 0 },
  })
  await plugin.deactivate?.(host.context)
  await expect(agenticDelivery(run)).rejects.toThrow("not active")
})
