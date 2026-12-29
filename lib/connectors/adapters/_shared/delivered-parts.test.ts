import { deliveredParts } from "./delivered-parts"

/** Sends `names` in order; `failAt` fails, as a platform would. */
async function sendAll(
  names: string[],
  options?: Parameters<typeof deliveredParts>[1],
  failAt?: string
) {
  const wire: string[] = []
  const parts = deliveredParts(names.length, options)
  for (const name of names) {
    if (parts.alreadyDelivered()) continue
    if (name === failAt) break
    wire.push(name)
    await parts.confirm(`id-${name}`)
  }
  return { wire, parts }
}

describe("deliveredParts", () => {
  it("goes on after the messages an earlier attempt delivered", async () => {
    // The runner appends to the list it passed in.
    const recorded: Array<{ id?: string }> = []
    const options = {
      deliveredParts: recorded,
      onPartDelivered: async (part: { id?: string }) => void recorded.push(part),
    }
    const first = await sendAll(["a", "b", "c"], options, "b")
    expect(first.wire).toEqual(["a"])
    expect(first.parts.unrecorded()).toBe(false)

    const second = await sendAll(["a", "b", "c"], options)
    expect(second.wire).toEqual(["b", "c"])
    expect(second.parts.ids).toEqual(["id-a", "id-b", "id-c"])
    expect(recorded).toEqual([{ id: "id-a" }, { id: "id-b" }, { id: "id-c" }])
  })

  it("does not report a message that is the whole request", async () => {
    const onPartDelivered = jest.fn(async () => {})
    const { parts } = await sendAll(["a"], { onPartDelivered })
    expect(parts.ids).toEqual(["id-a"])
    expect(onPartDelivered).not.toHaveBeenCalled()
  })

  it("says when messages arrived that no caller recorded", async () => {
    expect((await sendAll(["a", "b"], undefined, "a")).parts.unrecorded()).toBe(false)
    expect((await sendAll(["a", "b"], undefined, "b")).parts.unrecorded()).toBe(true)
  })

  it("stops when the claim on the message was lost", async () => {
    const onPartDelivered = jest.fn().mockRejectedValue(new Error("claim changed"))
    await expect(sendAll(["a", "b"], { onPartDelivered })).rejects.toThrow("claim changed")
  })
})
