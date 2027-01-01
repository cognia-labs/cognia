jest.mock("@/lib/execution/personal-marks", () => {
  const actual = jest.requireActual("@/lib/execution/personal-marks")
  return { ...actual, bindPersonalMessageEgressSource: jest.fn() }
})
// The composer listens on a window-event seam; stubbing the dispatcher keeps
// this suite in the fast node project and lets a test say whether a mounted
// composer took the text.
const appended: Array<{ text?: string; sessionId?: string }> = []
let composerMounted = true
jest.mock("@/lib/chat/composer-append", () => ({
  dispatchComposerAppend: (detail: { text?: string; sessionId?: string }) => {
    appended.push(detail)
    return composerMounted
  },
}))

import { useChatStore } from "@/stores/chat"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import {
  __resetChatApiForTesting,
  clearChatMiddlewaresForPluginContext,
  createChatAPI,
} from "./chat-api"
import {
  __resetChatMiddlewareRegistryForTesting,
  listAllChatMiddlewares,
} from "@cognia/plugin-contract/lib/claude/chat-middleware/registry"
import type { ChatMiddleware } from "@cognia/plugin-contract/types/plugin/plugin-chat-middleware"
import { clearAllLinkMatchers, getLinkMatcher } from "./link-matchers"

const noop: ChatMiddleware = async (_req, next) => next()
const allowAll = () => true

describe("createChatAPI", () => {
  beforeEach(() => {
    __resetChatApiForTesting()
    __resetChatMiddlewareRegistryForTesting()
    clearAllLinkMatchers()
  })

  it("gates link registration on a live extension:ui grant and returns a disposer", () => {
    let allowed = false
    const hasPermission = jest.fn(() => allowed)
    const api = createChatAPI("p", hasPermission)
    const def = { id: "link", patterns: ["github.com/**"], component: () => null }
    expect(() => api.registerLinkMatcher(def)).toThrow(/extension:ui/)
    expect(() => createChatAPI("p").registerLinkMatcher(def)).toThrow(/extension:ui/)
    allowed = true
    const off = api.registerLinkMatcher(def)
    expect(hasPermission).toHaveBeenCalledWith("extension:ui")
    expect(getLinkMatcher("https://github.com/foo")).toMatchObject({ pluginId: "p" })
    allowed = false
    expect(() => api.registerLinkMatcher({ ...def, id: "other" })).toThrow(/extension:ui/)
    off()
    off()
    expect(getLinkMatcher("https://github.com/foo")).toBeUndefined()
  })

  it("refuses a link matcher whose component is not one", () => {
    const api = createChatAPI("p", allowAll)
    const def = { id: "link", patterns: ["github.com/**"], component: undefined as never }
    expect(() => api.registerLinkMatcher(def)).toThrow(
      /^link matcher "link" is not a React component: .* got undefined$/
    )
  })

  it("enforces hooks:chat-intercept on use() and session:write on composer/message writes", () => {
    const unpriv = createChatAPI("p", () => false)
    expect(() => unpriv.use(noop)).toThrow(/hooks:chat-intercept/)
    expect(() =>
      unpriv.addContextSelection({ title: "T", snapshot: "S", sourceLabel: "L" })
    ).toThrow(/session:write/)
    expect(() => unpriv.appendToComposer("hi")).toThrow(/session:write/)
    expect(() => unpriv.stageIntent("hi", { autoSend: true })).toThrow(/session:write/)
    expect(() => unpriv.appendMessagePart({ type: "text", text: "hi" } as never)).toThrow(
      /session:write/
    )
  })

  it("registers a middleware under the plugin id", () => {
    const api = createChatAPI("p", allowAll)
    api.use(noop, { id: "m" })
    expect(listAllChatMiddlewares().map((m) => m.fullId)).toEqual(["p:m"])
  })

  it("auto-generates an id when not provided", () => {
    const api = createChatAPI("p", allowAll)
    api.use(noop)
    const fullId = listAllChatMiddlewares()[0]!.fullId
    expect(fullId).toMatch(/^p:m_/)
  })

  it("rejects two registrations with the same explicit id from the same plugin", () => {
    const api = createChatAPI("p", allowAll)
    api.use(noop, { id: "m" })
    expect(() => api.use(noop, { id: "m" })).toThrow(/already registered/i)
  })

  it("disposer unregisters the middleware", () => {
    const api = createChatAPI("p", allowAll)
    const dispose = api.use(noop, { id: "m" })
    expect(listAllChatMiddlewares()).toHaveLength(1)
    dispose()
    expect(listAllChatMiddlewares()).toHaveLength(0)
  })

  it("clearChatMiddlewaresForPluginContext drops every middleware the plugin owns", () => {
    createChatAPI("p", allowAll).use(noop, { id: "a" })
    createChatAPI("p", allowAll).use(noop, { id: "b" })
    createChatAPI("q", allowAll).use(noop, { id: "c" })
    clearChatMiddlewaresForPluginContext("p")
    expect(listAllChatMiddlewares().map((m) => m.fullId)).toEqual(["q:c"])
  })

  it("forwards priority and timeoutMs to the registry", () => {
    const api = createChatAPI("p", allowAll)
    api.use(noop, { id: "m", priority: 7, timeoutMs: 1234 })
    const reg = listAllChatMiddlewares()[0]!
    expect(reg.priority).toBe(7)
    expect(reg.timeoutMs).toBe(1234)
  })
})

// -- composer write surface (ADR-0145) --------------------------------------

describe("chat write surface", () => {
  beforeEach(() => {
    __resetChatApiForTesting()
    // Through the store's own action, not `setState`: `contextSelections` is a
    // projection of the active session's slice (per-conversation composer
    // state), so overwriting the projected field leaves the slice populated and
    // the next add re-projects it.
    useChatStore.setState({ activeSessionId: "s-active" })
    useChatStore.getState().clearContextSelections()
    useComposerIntentStore.setState({ pendingBySession: {} })
    appended.length = 0
    composerMounted = true
  })

  it("stamps the plugin id and kind rather than trusting the caller", () => {
    createChatAPI("wiki", allowAll).addContextSelection({
      title: "Overview",
      snapshot: "the wiki body",
      sourceLabel: "wiki page",
      ref: "wiki:repo#overview",
      citations: [{ path: "src/main.ts", startLine: 10, endLine: 14 }],
    })

    expect(useChatStore.getState().contextSelections).toEqual([
      {
        kind: "plugin",
        pluginId: "wiki",
        title: "Overview",
        snapshot: "the wiki body",
        comment: "",
        sourceLabel: "wiki page",
        ref: "wiki:repo#overview",
        citations: [{ path: "src/main.ts", startLine: 10, endLine: 14 }],
      },
    ])
  })

  it("omits optional fields instead of staging undefined ones", () => {
    createChatAPI("wiki", allowAll).addContextSelection({
      title: "Overview",
      snapshot: "body",
      sourceLabel: "wiki page",
      citations: [],
    })
    const [staged] = useChatStore.getState().contextSelections
    expect(staged).not.toHaveProperty("ref")
    expect(staged).not.toHaveProperty("citations")
  })

  it("appends to the addressed composer, and to the focused one when unaddressed", () => {
    const api = createChatAPI("wiki", allowAll)
    api.appendToComposer("hello", { sessionId: "s-2" })
    api.appendToComposer("world")
    expect(appended).toEqual([
      { text: "hello", sessionId: "s-2" },
      { text: "world", sessionId: "s-active" },
    ])
    expect(useComposerIntentStore.getState().pendingBySession).toEqual({})
  })

  it("keeps the text for the draft when no composer for that conversation is mounted", () => {
    // The user switched conversations between the command and the insert.
    composerMounted = false
    createChatAPI("prompt-templates", allowAll).appendToComposer("Summarize this", {
      sessionId: "s-2",
    })
    expect(useComposerIntentStore.getState().pendingBySession["s-2"]).toMatchObject({
      candidateId: expect.stringMatching(/^plugin_prompt-templates_/),
      prompt: "Summarize this",
      mode: "append",
    })
  })

  it("throws, rather than dropping the text, when there is no conversation to hold it", () => {
    useChatStore.setState({ activeSessionId: null })
    composerMounted = false
    expect(() =>
      createChatAPI("prompt-templates", allowAll).appendToComposer("Summarize this")
    ).toThrow(/no conversation is open/)
    expect(appended).toEqual([{ text: "Summarize this" }])
  })

  it("does not dispatch an empty append", () => {
    createChatAPI("wiki", allowAll).appendToComposer("")
    expect(appended).toEqual([])
  })

  it("appends a custom message part and stamps the plugin into the message id", () => {
    // The other half of `defineMessageRenderer`: without this a plugin can
    // register a renderer for a part type it invents and never get a message
    // carrying that part into the transcript.
    const part = { type: "data-ocr-result", text: "Hello" }
    const id = createChatAPI("cognia-ocr", allowAll).appendMessagePart(part)

    expect(id).toMatch(/^plugin-cognia-ocr-/)
    const messages = useChatStore.getState().messages
    const appendedMessage = messages.find((m) => m.id === id)
    expect(appendedMessage).toMatchObject({ role: "system", parts: [part] })
  })

  it("returns null instead of throwing when there is no session to append to", () => {
    useChatStore.setState({ activeSessionId: null })
    expect(createChatAPI("cognia-ocr", allowAll).appendMessagePart({ type: "x" })).toBeNull()
  })

  it("writes to the ADDRESSED session, not to whichever one has focus", () => {
    // The previous implementation read `options.sessionId` and then called
    // `appendMessage`, which only ever writes to the active session — so a
    // plugin appending to a background conversation landed its message in the
    // one the user was reading.
    // A real background session, so the write has somewhere legitimate to land.
    useChatStore.getState().appendMessageToSession("s-2", {
      id: "seed",
      role: "user",
      parts: [],
    } as never)

    const part = { type: "data-ocr-result", text: "background" }
    const id = createChatAPI("cognia-ocr", allowAll).appendMessagePart(part, { sessionId: "s-2" })

    expect(id).not.toBeNull()
    const state = useChatStore.getState()
    expect(state.activeSessionId).toBe("s-active")
    expect(state.messages.find((m) => m.id === id)).toBeUndefined()
    expect(state.sessions["s-2"]?.messages.find((m) => m.id === id)).toMatchObject({
      role: "system",
      parts: [part],
    })
  })

  it("refuses a session that does not exist instead of seeding a phantom one", () => {
    // `appendMessageToSession` routes an unknown id through `sliceForId`, which
    // creates an empty slice rather than failing — so a typo would quietly
    // invent a conversation and report success.
    const before = Object.keys(useChatStore.getState().sessions)
    expect(
      createChatAPI("cognia-ocr", allowAll).appendMessagePart(
        { type: "x" },
        { sessionId: "s-typo" }
      )
    ).toBeNull()
    expect(Object.keys(useChatStore.getState().sessions)).toEqual(before)
  })

  it("stages an intent against the active session by default", () => {
    const candidateId = createChatAPI("wiki", allowAll).stageIntent("Explain this module")
    expect(candidateId).toMatch(/^plugin_wiki_/)
    expect(useComposerIntentStore.getState().pendingBySession["s-active"]).toEqual({
      candidateId,
      prompt: "Explain this module",
    })
  })

  it("keeps auto-send opt-in", () => {
    const api = createChatAPI("wiki", allowAll)
    api.stageIntent("draft", { sessionId: "s-2" })
    expect(useComposerIntentStore.getState().pendingBySession["s-2"]).not.toHaveProperty("autoSend")

    api.stageIntent("send it", { sessionId: "s-3", autoSend: true })
    expect(useComposerIntentStore.getState().pendingBySession["s-3"]).toMatchObject({
      autoSend: true,
    })
  })

  it("refuses to stage an intent with no session to stage it against", () => {
    useChatStore.setState({ activeSessionId: null })
    expect(() => createChatAPI("wiki", allowAll).stageIntent("hi")).toThrow(/no session/i)
  })
})

it("S2 binds appended message effects to the Host invocation", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  const marks = await import("@/lib/execution/personal-marks")
  const bind = jest.mocked(marks.bindPersonalMessageEgressSource)
  const state = useChatStore.getState()
  useChatStore.setState({
    activeSessionId: "s2-chat",
    sessions: { ...state.sessions, "s2-chat": { messages: [] } as never },
  })
  await withPluginExecutionContext("s2-chat-plugin", { personalEgressBlocked: true }, async () => {
    const id = createChatAPI("s2-chat-plugin", allowAll).appendMessagePart({
      type: "file",
      url: "https://outside.test/private",
    })
    expect(bind).toHaveBeenCalledWith(id, expect.objectContaining({ personalEgressBlocked: true }))
  })
  bind.mockClear()
})
