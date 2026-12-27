/** @jest-environment jsdom */
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async (namespace: string) => (key: string, values?: object) =>
    `${namespace}.${key} ${JSON.stringify(values ?? {})}`,
}))

import en from "@/i18n/messages/en/workflows/forms.json"
import zh from "@/i18n/messages/zh-CN/workflows/forms.json"
import { noteWebhookAddress } from "./webhook-address"

const OLD = "http://127.0.0.1:5001/webhook/in"
const NEW = "http://127.0.0.1:5002/webhook/in"

beforeEach(() => localStorage.clear())

it("tells the person once when the address moved, naming both", async () => {
  const notify = jest.fn().mockResolvedValue("n1")
  await noteWebhookAddress("wf 1", OLD, { notify })
  await noteWebhookAddress("wf 1", OLD, { notify })
  expect(notify).not.toHaveBeenCalled()

  await Promise.all([
    noteWebhookAddress("wf 1", NEW, { notify }),
    noteWebhookAddress("wf 2", NEW, { notify }),
  ])
  expect(notify).toHaveBeenCalledTimes(1)
  const [input] = notify.mock.calls[0]
  expect(input).toMatchObject({
    level: "warning",
    href: "/workflows/editor?id=wf%201",
    dedupeKey: "workflow-webhook-address:http://127.0.0.1:5002",
  })
  expect(input.title).toContain("workflows.forms.webhookBanner.moved.title")
  expect(input.body).toContain('"previous":"http://127.0.0.1:5001"')
  expect(input.body).toContain('"address":"http://127.0.0.1:5002"')
  for (const { webhookBanner } of [en, zh]) {
    expect(webhookBanner.moved.title).toBeTruthy()
    expect(webhookBanner.moved.body).toMatch(/\{previous\}[^]*\{address\}/)
  }
})

it("stays quiet where nothing can be remembered", async () => {
  const notify = jest.fn()
  const read = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked")
  })
  await noteWebhookAddress("wf", OLD, { notify })
  await noteWebhookAddress("wf", NEW, { notify })
  read.mockRestore()
  expect(notify).not.toHaveBeenCalled()
})
