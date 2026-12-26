import { act, render } from "@testing-library/react"

import type { TextInputContext } from "@/components/ai-elements/prompt-input"
import { COMPOSER_APPEND_EVENT, type ComposerAppendDetail } from "@/lib/chat/composer-append"

import { ComposerAppendBridge } from "./composer-append-bridge"

const chat = {
  activeSessionId: "active",
  citedRefs: [] as { id: string }[],
  carried: [] as { preamble: string }[],
  replyTo: null as unknown,
  addCitedRef: jest.fn((ref: { id: string }, _session: unknown) => {
    if (!chat.citedRefs.some((held) => held.id === ref.id))
      chat.citedRefs = [...chat.citedRefs, ref]
  }),
  removeCitedRef: jest.fn((id: string, _session: unknown) => {
    chat.citedRefs = chat.citedRefs.filter((ref) => ref.id !== id)
  }),
  addCarriedPreambles: jest.fn((added: { preamble: string }[], _session: unknown) => {
    chat.carried = [...chat.carried, ...added]
  }),
  removeCarriedPreamble: jest.fn((index: number, _session: unknown) => {
    chat.carried = chat.carried.filter((_, i) => i !== index)
  }),
  setReplyTo: jest.fn((replyTo: unknown, _session: unknown) => {
    chat.replyTo = replyTo
  }),
}
jest.mock("@/stores/chat", () => {
  const useChatStore = (selector: (s: typeof chat) => unknown) => selector(chat)
  useChatStore.getState = () => chat
  return {
    useChatStore,
    selectComposerReplyTo: () => chat.replyTo,
    selectComposerCitedRefs: () => chat.citedRefs,
    selectComposerCarriedPreambles: () => chat.carried,
  }
})
const warning = jest.fn()
jest.mock("sonner", () => ({ toast: { warning: (m: string) => warning(m) } }))

function textInputWith(initial: string) {
  let value = initial
  return {
    get value() {
      return value
    },
    setInput: jest.fn((next: string) => {
      value = next
    }),
  } as unknown as TextInputContext
}

function append(detail: ComposerAppendDetail): ComposerAppendDetail {
  act(() => {
    window.dispatchEvent(new CustomEvent(COMPOSER_APPEND_EVENT, { detail }))
  })
  return detail
}

beforeEach(() => {
  jest.clearAllMocks()
  chat.replyTo = null
  chat.citedRefs = []
  chat.carried = []
})

function mount(sessionId = "s1", initial = "draft") {
  const textInput = textInputWith(initial)
  // The box's own staging: what `addFiles` accepts is listed with its source file.
  const attachments = { files: [] as { id: string; sourceFile: File }[], remove: jest.fn() }
  const addFiles = jest.fn(async (files: File[]) => {
    const accepted = files.filter((file) => file.name !== "refused.bin")
    for (const file of accepted)
      attachments.files.push({ id: `att-${file.name}`, sourceFile: file })
    return accepted
  })
  const requestSubmit = jest.fn()
  const view = render(
    <ComposerAppendBridge
      sessionId={sessionId}
      textInput={textInput}
      attachments={attachments as never}
      addFiles={addFiles}
      requestSubmit={requestSubmit}
    />
  )
  return { textInput, attachments, addFiles, requestSubmit, unmount: view.unmount }
}

it("takes an event addressed to its conversation and stages everything it carries", () => {
  const { textInput, addFiles, requestSubmit } = mount()
  const file = new File(["x"], "a.txt")
  const ref = { kind: "file", id: "r1" } as never
  const replyTo = { messageId: "m1" } as never

  const detail = append({
    sessionId: "s1",
    text: "more",
    files: [file],
    citations: [ref],
    replyTo,
    carried: [{ id: "c1" } as never],
    missing: ["a.pdf"],
    submit: true,
  })

  expect(detail.claimed).toBe(true)
  expect(textInput.value).toBe("draft more")
  expect(addFiles).toHaveBeenCalledWith([file])
  expect(chat.addCitedRef).toHaveBeenCalledWith(ref, "s1")
  expect(chat.setReplyTo).toHaveBeenCalledWith(replyTo, "s1")
  expect(chat.addCarriedPreambles).toHaveBeenCalledWith([{ id: "c1" }], "s1")
  expect(requestSubmit).toHaveBeenCalledWith("draft more", undefined)
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("a.pdf"))
})

it("ignores an event for another conversation, an empty one, or one already claimed", () => {
  const { textInput } = mount()

  expect(append({ sessionId: "other", text: "x" }).claimed).toBeUndefined()
  expect(append({ sessionId: "s1" }).claimed).toBeUndefined()
  append({ sessionId: "s1", text: "x", claimed: true })
  expect(textInput.setInput).not.toHaveBeenCalled()
})

it("treats an un-addressed event as meant for the active conversation", () => {
  const { textInput } = mount("active", "")
  append({ text: "hi" })
  expect(textInput.value).toBe("hi")
})

it("keeps a reply target the user already picked", () => {
  chat.replyTo = { messageId: "mine" }
  mount()
  append({ sessionId: "s1", text: "x", replyTo: { messageId: "back" } as never })
  expect(chat.setReplyTo).not.toHaveBeenCalled()
})

describe("taking put-back material out again", () => {
  const file = new File(["x"], "a.txt")
  const own = { kind: "file", id: "own" }
  const ref = { kind: "file", id: "r1" }
  const replyTo = { messageId: "m1" }

  /** Append everything a put-back can carry and return the way to undo it. */
  function putBack(files: File[] = [file]) {
    let takeBack: (() => Promise<boolean>) | undefined
    append({
      sessionId: "s1",
      text: "first second",
      files,
      citations: [own, ref] as never,
      replyTo: replyTo as never,
      carried: [{ preamble: "ctx" } as never],
      onTakeBack: (offered) => {
        takeBack = offered
      },
    })
    return () => takeBack!()
  }

  it("removes exactly what it added and leaves the draft and chips from before", async () => {
    chat.citedRefs = [own]
    chat.carried = [{ preamble: "mine" }]
    const { textInput, attachments } = mount()
    const takeBack = putBack()

    await expect(takeBack()).resolves.toBe(true)

    expect(textInput.value).toBe("draft")
    expect(attachments.remove).toHaveBeenCalledTimes(1)
    expect(attachments.remove).toHaveBeenCalledWith("att-a.txt")
    expect(chat.citedRefs).toEqual([own])
    expect(chat.carried).toEqual([{ preamble: "mine" }])
    expect(chat.replyTo).toBeNull()
  })

  it.each([
    ["the text was edited", ({ textInput }: ReturnType<typeof mount>) => textInput.setInput("x")],
    [
      "a file was removed",
      ({ attachments }: ReturnType<typeof mount>) => void attachments.files.splice(0, 1),
    ],
    ["a citation was removed", () => chat.removeCitedRef("r1", "s1")],
    ["the envelope was removed", () => chat.removeCarriedPreamble(0, "s1")],
    ["another reply was picked", () => chat.setReplyTo({ messageId: "other" }, "s1")],
    ["the composer is gone", ({ unmount }: ReturnType<typeof mount>) => unmount()],
  ])("changes nothing once %s", async (_case, edit) => {
    const box = mount()
    const takeBack = putBack()
    await act(async () => edit(box))
    const [text, cited, carried] = [box.textInput.value, chat.citedRefs, chat.carried]

    await expect(takeBack()).resolves.toBe(false)

    expect(box.textInput.value).toBe(text)
    expect(box.attachments.remove).not.toHaveBeenCalled()
    expect(chat.citedRefs).toBe(cited)
    expect(chat.carried).toBe(carried)
  })

  it("is not held up by a file the box refused in the first place", async () => {
    mount()
    await expect(putBack([new File(["x"], "refused.bin")])()).resolves.toBe(true)
  })
})
