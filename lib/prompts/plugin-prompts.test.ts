import {
  __resetPluginPromptsForTesting,
  getPluginPromptEntry,
  isPluginPromptId,
  listPluginPromptEntries,
  onPluginPromptsChanged,
  parsePluginPromptId,
  PLUGIN_PROMPT_MAX_CHARS,
  pluginPromptDefinition,
  pluginPromptId,
  registerPluginPrompts,
  removePluginPrompts,
  unregisterPluginPrompts,
} from "./plugin-prompts"
import { getPromptDefinition, listPromptDefinitions } from "./catalog"

const CONSUMER = "plugins/deep-research/src/engine/prompts.ts"

afterEach(() => __resetPluginPromptsForTesting())

describe("plugin prompt ids", () => {
  it("namespaces a local id under its plugin", () => {
    const id = pluginPromptId("cognia-deep-research", "decide-action")
    expect(id).toBe("plugin:cognia-deep-research/decide-action")
    expect(isPluginPromptId(id)).toBe(true)
    expect(parsePluginPromptId(id)).toEqual({
      pluginId: "cognia-deep-research",
      localId: "decide-action",
    })
  })

  it("rejects ids that are not well-formed plugin ids", () => {
    expect(isPluginPromptId("generation.title.chat")).toBe(false)
    expect(parsePluginPromptId("generation.title.chat")).toBeUndefined()
    expect(parsePluginPromptId("plugin:/x")).toBeUndefined()
    expect(parsePluginPromptId("plugin:p/../x")).toBeUndefined()
    expect(parsePluginPromptId("plugin:p")).toBeUndefined()
  })
})

describe("pluginPromptDefinition", () => {
  it("assigns the authority fields itself", () => {
    const def = pluginPromptDefinition(
      "p",
      {
        id: "outline",
        title: "Outline",
        defaultBody: "Plan a report on {{topic}}.",
        variables: [{ name: "topic", required: true, maxChars: 200 }],
        requiredFragments: ["report"],
        contractVersion: 3,
        outputContract: "JSON",
        group: "knowledge",
      },
      CONSUMER
    )
    expect(def).toMatchObject({
      id: "plugin:p/outline",
      contractVersion: 3,
      kind: "feature-template",
      group: "knowledge",
      operation: "replace-template",
      scopes: ["account", "workspace"],
      activation: "next-operation",
      risk: "ordinary",
      hosts: ["app"],
      maxChars: PLUGIN_PROMPT_MAX_CHARS,
      outputContract: "JSON",
      consumers: [CONSUMER],
    })
  })

  it("lets the host narrow scopes and caps the budget a plugin asks for", () => {
    const def = pluginPromptDefinition(
      "p",
      { id: "x", title: "X", defaultBody: "Body.", maxChars: 10 * PLUGIN_PROMPT_MAX_CHARS },
      CONSUMER,
      { scopes: ["account"] }
    )
    expect(def.scopes).toEqual(["account"])
    expect(def.maxChars).toBe(PLUGIN_PROMPT_MAX_CHARS)
  })

  // A prompt resolved without a session would offer a workspace override that
  // never applies; the declaration removes that scope instead.
  it("lets a declaration narrow the scopes the host offers", () => {
    const base = { id: "x", title: "X", defaultBody: "Body." }
    expect(pluginPromptDefinition("p", { ...base, scopes: ["account"] }, CONSUMER).scopes).toEqual([
      "account",
    ])
    expect(
      pluginPromptDefinition("p", { ...base, scopes: ["workspace", "account"] }, CONSUMER).scopes
    ).toEqual(["account", "workspace"])
    expect(pluginPromptDefinition("p", base, CONSUMER).scopes).toEqual(["account", "workspace"])
  })

  it.each([
    ["no scope at all", [], undefined, "at least one scope"],
    ["a repeated scope", ["account", "account"], undefined, "repeat a scope"],
    ["an unknown scope", ["session"], undefined, 'unknown scope "session"'],
    ["a scope the host does not offer", ["workspace"], ["account"], 'ask for "workspace"'],
  ] as const)("refuses a declaration naming %s", (_label, scopes, offered, message) => {
    expect(() =>
      pluginPromptDefinition(
        "p",
        { id: "x", title: "X", defaultBody: "Body.", scopes: scopes as never },
        CONSUMER,
        offered ? { scopes: offered } : {}
      )
    ).toThrow(message)
  })

  it("registers none of a batch when one declaration widens its scopes", () => {
    expect(() =>
      registerPluginPrompts(
        "p",
        [
          { id: "a", title: "A", defaultBody: "Body." },
          { id: "b", title: "B", defaultBody: "Body.", scopes: ["workspace"] },
        ],
        CONSUMER,
        { scopes: ["account"] }
      )
    ).toThrow('ask for "workspace"')
    expect(getPluginPromptEntry(pluginPromptId("p", "a"))).toBeUndefined()
  })

  it.each([
    ["an invalid id", { id: "a/b", title: "T", defaultBody: "Body." }, "invalid prompt id"],
    ["an empty title", { id: "a", title: " ", defaultBody: "Body." }, "needs a title"],
    [
      "a default over its budget",
      { id: "a", title: "T", defaultBody: "x".repeat(20), maxChars: 10 },
      "too-long",
    ],
    [
      "a default without its fragment",
      { id: "a", title: "T", defaultBody: "Body.", requiredFragments: ['"action"'] },
      "missing-fragment",
    ],
    [
      "an undeclared placeholder",
      { id: "a", title: "T", defaultBody: "Hi {{who}}." },
      "unknown-variable",
    ],
  ])("refuses %s", (_label, declaration, message) => {
    expect(() => pluginPromptDefinition("p", declaration, CONSUMER)).toThrow(message)
  })

  it("refuses an invalid plugin id", () => {
    expect(() =>
      pluginPromptDefinition("bad/id", { id: "a", title: "T", defaultBody: "Body." }, CONSUMER)
    ).toThrow("invalid plugin id")
  })
})

describe("registry", () => {
  it("registers entries the catalog serves and drops them with the disposer", () => {
    const listener = jest.fn()
    const off = onPluginPromptsChanged(listener)
    const dispose = registerPluginPrompts(
      "p",
      [{ id: "a", title: " Alpha ", description: " First ", defaultBody: "Alpha." }],
      CONSUMER
    )
    expect(listener).toHaveBeenCalledTimes(1)
    expect(getPluginPromptEntry("plugin:p/a")).toMatchObject({
      pluginId: "p",
      localId: "a",
      title: "Alpha",
      description: "First",
    })
    expect(getPromptDefinition("plugin:p/a")?.defaultBody).toBe("Alpha.")
    expect(listPromptDefinitions().at(-1)?.id).toBe("plugin:p/a")

    dispose()
    expect(getPromptDefinition("plugin:p/a")).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)
    dispose()
    expect(listener).toHaveBeenCalledTimes(2)
    off()
  })

  it("registers nothing when one declaration is invalid or duplicated", () => {
    expect(() =>
      registerPluginPrompts(
        "p",
        [
          { id: "a", title: "A", defaultBody: "A." },
          { id: "b", title: "B", defaultBody: "" },
        ],
        CONSUMER
      )
    ).toThrow("empty")
    expect(() =>
      registerPluginPrompts(
        "p",
        [
          { id: "a", title: "A", defaultBody: "A." },
          { id: "a", title: "A", defaultBody: "A." },
        ],
        CONSUMER
      )
    ).toThrow("duplicate")
    expect(listPluginPromptEntries()).toEqual([])
  })

  it("replaces an id on re-registration, and an old disposer leaves the new entry", () => {
    const first = registerPluginPrompts(
      "p",
      [{ id: "a", title: "A", defaultBody: "One." }],
      CONSUMER
    )
    registerPluginPrompts("p", [{ id: "a", title: "A", defaultBody: "Two." }], CONSUMER)
    first()
    expect(getPluginPromptEntry("plugin:p/a")?.def.defaultBody).toBe("Two.")
  })

  it("unregisters a plugin's prompts, or only those under a local prefix", () => {
    registerPluginPrompts(
      "p",
      [
        { id: "subagent.x", title: "X", defaultBody: "X." },
        { id: "outline", title: "Outline", defaultBody: "O." },
      ],
      CONSUMER
    )
    registerPluginPrompts("q", [{ id: "subagent.y", title: "Y", defaultBody: "Y." }], CONSUMER)
    unregisterPluginPrompts("p", "subagent.")
    expect(listPluginPromptEntries().map((entry) => entry.def.id)).toEqual([
      "plugin:p/outline",
      "plugin:q/subagent.y",
    ])
    unregisterPluginPrompts("p")
    expect(listPluginPromptEntries().map((entry) => entry.def.id)).toEqual(["plugin:q/subagent.y"])
  })

  it("removes the named prompts and none of them when one is another owner's", () => {
    const prompt = (id: string) => ({ id, title: id, defaultBody: `${id}.` })
    registerPluginPrompts("p", [prompt("a"), prompt("ab"), prompt("c")], CONSUMER)
    registerPluginPrompts("q", [prompt("a")], CONSUMER)
    const ids = () => listPluginPromptEntries().map((entry) => entry.def.id)
    const changed = jest.fn()
    const stop = onPluginPromptsChanged(changed)
    for (const foreign of ["plugin:q/a", "generation.title.chat", "a"])
      expect(() => removePluginPrompts("p", ["plugin:p/a", foreign])).toThrow(/does not own/)
    expect(ids()).toHaveLength(4)
    removePluginPrompts("p", ["plugin:p/gone"])
    expect(changed).not.toHaveBeenCalled()
    removePluginPrompts("p", ["plugin:p/a", "plugin:p/c", "plugin:p/gone"])
    expect(ids()).toEqual(["plugin:p/ab", "plugin:q/a"])
    expect(changed).toHaveBeenCalledTimes(1)
    stop()
  })
})
