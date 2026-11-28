/** @jest-environment jsdom */

jest.mock("@/stores/chat", () => ({ useChatStore: { getState: jest.fn() } }))

import { useChatStore } from "@/stores/chat"
import {
  composerDestinationSession,
  registerComposerDestination,
  resolveComposerDestination,
  subscribeComposerDestinations,
} from "./composer-destinations"

let activeSessionId: string | null
let disposers: Array<() => void>

beforeEach(() => {
  activeSessionId = "main"
  disposers = []
  jest
    .mocked(useChatStore.getState)
    .mockImplementation(() => ({ activeSessionId }) as ReturnType<typeof useChatStore.getState>)
})

afterEach(() => {
  for (const dispose of disposers.reverse()) dispose()
  document.body.replaceChildren()
})

function mount(sessionId: string | null = "main") {
  const root = document.createElement("div")
  root.dataset.composerRoot = ""
  if (sessionId) root.dataset.composerSession = sessionId
  const textarea = document.createElement("textarea")
  root.append(textarea)
  document.body.append(root)
  const destination = {
    textarea: () => textarea,
    acceptFiles: jest.fn(async (files: File[]) => files),
    captureSmartSnapshot: jest.fn(async () => {}),
  }
  const dispose = registerComposerDestination(destination)
  disposers.push(dispose)
  return { root, textarea, dispose, destination }
}

/** The registry stores a copy; compare by the textarea it reads. */
function resolvedTextarea() {
  return resolveComposerDestination()?.textarea() ?? null
}

it("prefers the focused composer over mount order", () => {
  const first = mount("main")
  const second = mount("split")
  first.textarea.focus()
  expect(resolvedTextarea()).toBe(first.textarea)
  second.textarea.focus()
  expect(resolvedTextarea()).toBe(second.textarea)
})

it("keeps a sidechat destination after focus leaves Cognia", () => {
  mount("main")
  const aside = mount("aside")
  aside.textarea.focus()
  aside.textarea.blur()
  expect(resolvedTextarea()).toBe(aside.textarea)
})

it("falls back to the current session rather than the last mounted composer", () => {
  const main = mount("main")
  const split = mount("split")
  expect(resolvedTextarea()).toBe(main.textarea)
  activeSessionId = "split"
  expect(resolvedTextarea()).toBe(split.textarea)
})

it("drops remembered focus when the active conversation changes", () => {
  const main = mount("main")
  const split = mount("split")
  main.textarea.focus()
  main.textarea.blur()
  activeSessionId = "split"
  expect(resolvedTextarea()).toBe(split.textarea)
})

it("uses the home composer when there is no active session", () => {
  activeSessionId = null
  const home = mount(null)
  mount("main")
  expect(resolvedTextarea()).toBe(home.textarea)
})

it.each(["hidden", "inert", "aria-hidden"])(
  "does not route to a remembered composer inside %s",
  (attribute) => {
    const main = mount("main")
    const aside = mount("aside")
    aside.textarea.focus()
    aside.textarea.blur()
    aside.root.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "")
    expect(resolvedTextarea()).toBe(main.textarea)
  }
)

it("ignores a detached composer and does not choose an unrelated session", () => {
  const main = mount("main")
  mount("aside")
  main.root.remove()
  expect(resolveComposerDestination()).toBeUndefined()
})

it("does not route to a remembered composer in a CSS-hidden panel", () => {
  const main = mount("main")
  const aside = mount("aside")
  aside.textarea.focus()
  aside.textarea.blur()
  const panel = document.createElement("div")
  panel.style.display = "none"
  document.body.append(panel)
  panel.append(aside.root)
  expect(resolvedTextarea()).toBe(main.textarea)
})

it("remembers pointer interaction in a composer toolbar", () => {
  mount("main")
  const aside = mount("aside")
  aside.root.dispatchEvent(new Event("pointerdown", { bubbles: true }))
  expect(resolvedTextarea()).toBe(aside.textarea)
})

it("does not route to a disabled composer", () => {
  const main = mount("main")
  main.textarea.disabled = true
  expect(resolveComposerDestination()).toBeUndefined()
})

it("forwards files to the resolved composer's own gate", async () => {
  const main = mount("main")
  const file = new File(["x"], "shot.png", { type: "image/png" })
  await expect(resolveComposerDestination()!.acceptFiles([file])).resolves.toEqual([file])
  expect(main.destination.acceptFiles).toHaveBeenCalledWith([file])
})

it("reports the conversation a destination drafts into", () => {
  const main = mount("main")
  activeSessionId = null
  const home = mount(null)
  expect(composerDestinationSession(main.destination)).toBe("main")
  expect(composerDestinationSession(home.destination)).toBeNull()
})

it("tells subscribers when composers come and go, and tolerates repeated cleanup", () => {
  const listener = jest.fn()
  disposers.push(subscribeComposerDestinations(listener))
  const main = mount("main")
  expect(listener).toHaveBeenCalledTimes(1)
  main.dispose()
  main.dispose()
  expect(listener).toHaveBeenCalledTimes(2)
  expect(resolveComposerDestination()).toBeUndefined()
})
