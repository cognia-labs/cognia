jest.mock("@/lib/network/platform-streaming-fetch", () => ({ platformStreamingFetch: jest.fn() }))

import { platformStreamingFetch } from "@/lib/network/platform-streaming-fetch"

import { requireStepKey, siteBoundFetch } from "./step-key"

const SITE = "https://a.example"

describe("requireStepKey", () => {
  const ctx = (credentialRefs?: Record<string, string>, key?: string) => ({
    credentialRefs,
    resolveSecret: jest.fn(async (_ref: string, _url: string) => key),
  })

  it("asks for the key in the slot, and says where it goes", async () => {
    const step = ctx({ apiKey: "wfcred_x" }, "k-1")
    await expect(requireStepKey(step, "apiKey", `${SITE}/v1`)).resolves.toBe("k-1")
    expect(step.resolveSecret).toHaveBeenCalledWith("wfcred_x", `${SITE}/v1`)
  })

  it.each<Record<string, string> | undefined>([undefined, {}, { other: "wfcred_x" }])(
    "fails when the slot is empty: %p",
    async (refs) => {
      const step = ctx(refs, "k-1")
      await expect(requireStepKey(step, "apiKey", SITE)).rejects.toMatchObject({
        message: expect.stringContaining("no key (apiKey)"),
        retryable: false,
      })
      expect(step.resolveSecret).not.toHaveBeenCalled()
    }
  )

  it("fails when the machine has no such key", async () => {
    await expect(requireStepKey(ctx({ apiKey: "wfcred_x" }), "apiKey", SITE)).rejects.toThrow(
      "Enter it in the step"
    )
  })

  it("does not read the key when nobody knows where it goes", async () => {
    const step = ctx({ apiKey: "wfcred_x" }, "k-1")
    await expect(requireStepKey(step, "apiKey", undefined)).rejects.toThrow("is not known")
    expect(step.resolveSecret).not.toHaveBeenCalled()
  })
})

describe("siteBoundFetch", () => {
  const send = jest.fn<Promise<Response>, Parameters<typeof fetch>>()
  beforeEach(() => send.mockReset().mockResolvedValue(new Response("ok")))

  it("sends to its own site, without following redirects by itself", async () => {
    const response = await siteBoundFetch(`${SITE}/v1`, send)(`${SITE}/v1/chat`, {
      method: "POST",
      redirect: "follow",
    })
    expect(await response.text()).toBe("ok")
    expect(send).toHaveBeenCalledWith(`${SITE}/v1/chat`, { method: "POST", redirect: "manual" })
  })

  it.each([
    "https://evil.example/v1",
    "http://a.example/v1",
    new URL("https://a.example.evil.example/"),
    new Request("https://evil.example/"),
  ])("refuses %s", async (target) => {
    await expect(siteBoundFetch(SITE, send)(target)).rejects.toThrow(`may only be sent to ${SITE}`)
    expect(send).not.toHaveBeenCalled()
  })

  it("refuses everything when its own address names no site", async () => {
    await expect(siteBoundFetch("not a url", send)("not a url")).rejects.toThrow("its own site")
  })

  it("stops at a redirect, also at one a browser hides", async () => {
    send.mockResolvedValue(
      new Response(null, { status: 308, headers: { location: `${SITE}/elsewhere` } })
    )
    await expect(siteBoundFetch(SITE, send)(SITE)).rejects.toThrow("The server redirects")
    send.mockResolvedValue({ type: "opaqueredirect", status: 0 } as Response)
    await expect(siteBoundFetch(SITE, send)(SITE)).rejects.toThrow("The server redirects")
  })

  it("uses the streaming fetch of the platform by default", async () => {
    jest.mocked(platformStreamingFetch).mockResolvedValue(new Response("ok"))
    await siteBoundFetch(SITE)(SITE)
    expect(platformStreamingFetch).toHaveBeenCalled()
  })
})
