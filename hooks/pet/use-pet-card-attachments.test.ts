/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import type { PetCardAttachmentListener } from "@/hooks/pet/use-pet-card-session"
import { PetCardBridgeError } from "@/lib/pet/card/bridge"

import { usePetCardAttachments } from "./use-pet-card-attachments"

const text = (name: string, body = "hello") => new File([body], name, { type: "text/plain" })

function setup(answer: (kind: string) => unknown = () => ({ state: { status: "preparing" } })) {
  const listeners = new Set<PetCardAttachmentListener>()
  const request = jest.fn(async (kind: string, _body: unknown) => answer(kind))
  const subscribeAttachments = (listener: PetCardAttachmentListener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const hook = renderHook(() =>
    usePetCardAttachments({
      conversationId: "c1",
      request: request as never,
      subscribeAttachments,
    })
  )
  const emit = (event: Parameters<PetCardAttachmentListener>[0]) =>
    act(() => listeners.forEach((listener) => listener(event)))
  const chunks = () => request.mock.calls.filter(([kind]) => kind === "attachmentChunk")
  return { ...hook, request, emit, chunks }
}

beforeAll(() => {
  URL.createObjectURL = jest.fn(() => "blob:preview")
  URL.revokeObjectURL = jest.fn()
})

describe("usePetCardAttachments", () => {
  it("gates files as the main composer does", async () => {
    const { result } = setup()
    let refusals
    await act(async () => {
      refusals = await result.current.add([
        ...["1", "2", "3", "4", "5", "6", "7"].map((name) => text(`${name}.txt`)),
        text("tool.unknownkind"),
        text("empty.txt", ""),
        new File(["x"], "memo.mp3", { type: "audio/mpeg" }),
        new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf", { type: "application/pdf" }),
      ])
    })
    expect(refusals).toEqual({
      unsupported: 2,
      tooLarge: 1,
      videoTooLarge: 0,
      audio: 1,
      optimized: 0,
      overLimit: true,
    })
    expect(result.current.items).toHaveLength(6)
  })

  it("settles once the main window prepared the file", async () => {
    const { result, emit } = setup()
    await act(async () => void (await result.current.add([text("a.txt")])))
    const { id } = result.current.items[0]!
    await waitFor(() => expect(result.current.items[0]!.phase.status).toBe("preparing"))
    const settled = jest.fn()
    void result.current.settle([id]).then(settled)
    emit({ event: "attachment", uploadId: id, state: { status: "preparing", progress: 0.5 } })
    await act(async () => {})
    expect(settled).not.toHaveBeenCalled()
    emit({ event: "attachment", uploadId: id, state: { status: "ready" } })
    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(settled.mock.calls[0]![0]).toMatchObject([{ id, phase: { status: "ready" } }])
    act(() => result.current.sent([id]))
    expect(result.current.items).toEqual([])
  })

  it("hands files over again when the main window restarts", async () => {
    const { result, emit, chunks } = setup(() => ({ state: { status: "ready" } }))
    await act(async () => void (await result.current.add([text("a.txt")])))
    await waitFor(() => expect(result.current.items[0]!.phase.status).toBe("ready"))
    emit({ event: "ready" })
    expect(result.current.items[0]!.phase.status).toBe("uploading")
    await waitFor(() => expect(result.current.items[0]!.phase.status).toBe("ready"))
    expect(chunks()).toHaveLength(2)
  })

  it("offers a failed file again and hands it over on retry", async () => {
    let broken = true
    const { result } = setup(() => {
      if (broken) throw new PetCardBridgeError("unavailable")
      return { state: { status: "ready" } }
    })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    await act(async () => void (await result.current.add([text("a.txt")])))
    await waitFor(() => expect(result.current.items[0]!.phase.status).toBe("failed"))
    warn.mockRestore()
    broken = false
    act(() => result.current.retry(result.current.items[0]!.id))
    await waitFor(() => expect(result.current.items[0]!.phase.status).toBe("ready"))
  })

  it("removes a file from both windows, and releases its thumbnail", async () => {
    const { result, request } = setup()
    const image = new File(["x"], "a.png", { type: "image/png" })
    await act(async () => void (await result.current.add([image])))
    const { id, previewUrl } = result.current.items[0]!
    expect(previewUrl).toBe("blob:preview")
    const settled = result.current.settle([id])
    act(() => result.current.remove(id))
    await expect(settled).resolves.toEqual([])
    expect(request).toHaveBeenCalledWith("attachmentDiscard", { uploadId: id })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview")
  })
})
