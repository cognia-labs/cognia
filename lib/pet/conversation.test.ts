import type { Character, ChatSession } from "@cognia/agent-config-types"
import { PET_STATE_ID, type PetState } from "@cognia/plugin-contract/types/pet/index"
import {
  __resetPetConversationForTesting,
  choosePet,
  clearPetConversation,
  createPetFromTemplate,
  ensurePetConversation,
  livePetConversationDeps,
  releasePetCharacter,
  type PetConversationDeps,
} from "./conversation"
import { PET_TEMPLATE_MEMORY_POLICY } from "./template"

jest.mock("@/lib/prompts/resolve", () => ({
  resolvePromptAsync: jest.fn(async (_def: unknown, options: { values?: { name?: string } }) => ({
    text: `You are ${options.values?.name}.`,
    body: "",
    source: { kind: "default" },
  })),
}))

function character(id: string, name = id): Character {
  return { id, name, avatarColor: "red", systemPrompt: "", createdAt: 0, updatedAt: 0 }
}

function session(id: string, patch: Partial<ChatSession> = {}): ChatSession {
  return {
    id,
    title: "New chat",
    kind: "direct",
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  } as ChatSession
}

interface Fake {
  deps: PetConversationDeps
  state: () => PetState
  sessions: Map<string, ChatSession>
  characters: Map<string, Character>
  calls: string[]
}

function fake(initial: Partial<PetState> = {}, overlayIds: readonly string[] = []): Fake {
  let state: PetState = {
    id: PET_STATE_ID,
    pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
    watchList: [],
    declinedTopics: [],
    deliveryLedger: { day: "", counts: {} },
    stoppedSources: [],
    characterId: null,
    conversationId: null,
    dndUntil: null,
    updatedAt: 0,
    ...initial,
  }
  const sessions = new Map<string, ChatSession>()
  const characters = new Map<string, Character>()
  const calls: string[] = []
  let nextSession = 1
  let nextCharacter = 1
  const deps: PetConversationDeps = {
    getState: async () => state,
    updateState: async (change) => {
      const next = change(state)
      if (next !== state) state = { ...next, updatedAt: state.updatedAt + 1 }
      return state
    },
    resolveCharacter: async (id) => characters.get(id),
    isStoredCharacterId: (id) => !overlayIds.includes(id),
    createCharacter: async (draft) => {
      const created = { ...draft, id: `char-${nextCharacter++}`, createdAt: 0, updatedAt: 0 }
      characters.set(created.id, created as Character)
      calls.push(`createCharacter:${created.id}`)
      return created as Character
    },
    getSession: async (id) => sessions.get(id),
    startSession: async ({ characterId, title }) => {
      const created = session(`s${nextSession++}`, { characterId, title })
      sessions.set(created.id, created)
      calls.push(`start:${created.id}:${characterId}`)
      return created
    },
    renameSession: async (id, title) => {
      calls.push(`rename:${id}:${title}`)
      const row = sessions.get(id)
      if (row) sessions.set(id, { ...row, title, titleAuto: false })
    },
    setPinned: async (ids, pinned) => {
      calls.push(`pin:${ids.join(",")}:${pinned}`)
      for (const id of ids) {
        const row = sessions.get(id)
        if (row) sessions.set(id, { ...row, pinned })
      }
    },
    setArchived: async (ids, archived) => {
      calls.push(`archive:${ids.join(",")}:${archived}`)
      for (const id of ids) {
        const row = sessions.get(id)
        if (row) sessions.set(id, { ...row, archivedAt: archived ? 1 : undefined })
      }
    },
    deleteSessions: async (ids) => {
      calls.push(`delete:${ids.join(",")}`)
      for (const id of ids) sessions.delete(id)
    },
  }
  return { deps, state: () => state, sessions, characters, calls }
}

beforeEach(() => {
  __resetPetConversationForTesting()
})

describe("ensurePetConversation", () => {
  it("answers no-pet before a pet is picked", async () => {
    const f = fake()
    await expect(ensurePetConversation(f.deps)).resolves.toEqual({ status: "no-pet" })
    expect(f.calls).toEqual([])
  })

  it("creates a pinned conversation named after the pet, titled by hand", async () => {
    const f = fake({ characterId: "pet" })
    f.characters.set("pet", character("pet", "Mochi"))
    await expect(ensurePetConversation(f.deps)).resolves.toEqual({
      status: "ready",
      characterId: "pet",
      conversationId: "s1",
      created: true,
    })
    expect(f.calls).toEqual(["start:s1:pet", "rename:s1:Mochi", "pin:s1:true"])
    expect(f.state().conversationId).toBe("s1")
    expect(f.sessions.get("s1")).toMatchObject({ pinned: true, titleAuto: false })
  })

  it("returns the existing conversation without writing", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.characters.set("pet", character("pet"))
    f.sessions.set("s9", session("s9", { pinned: true }))
    await expect(ensurePetConversation(f.deps)).resolves.toMatchObject({
      conversationId: "s9",
      created: false,
    })
    expect(f.calls).toEqual([])
  })

  it("puts back a conversation that was unpinned or archived", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.characters.set("pet", character("pet"))
    f.sessions.set("s9", session("s9", { pinned: false, archivedAt: 5 }))
    await ensurePetConversation(f.deps)
    expect(f.calls).toEqual(["archive:s9:false", "pin:s9:true"])
  })

  it("recreates a conversation deleted elsewhere and moves the pointer", async () => {
    const f = fake({ characterId: "pet", conversationId: "gone" })
    f.characters.set("pet", character("pet"))
    await expect(ensurePetConversation(f.deps)).resolves.toMatchObject({
      conversationId: "s1",
      created: true,
    })
    expect(f.state().conversationId).toBe("s1")
  })

  it("releases a pet whose stored Character was deleted", async () => {
    const f = fake({ characterId: "deleted", conversationId: "s9" })
    f.sessions.set("s9", session("s9", { pinned: true }))
    await expect(ensurePetConversation(f.deps)).resolves.toEqual({ status: "no-pet" })
    expect(f.state()).toMatchObject({ characterId: null, conversationId: null })
    expect(f.sessions.get("s9")?.pinned).toBe(false)
  })

  it("keeps a plugin pack pet that has not loaded yet", async () => {
    const f = fake({ characterId: "cognia-pack:p:pack:pet", conversationId: "s9" }, [
      "cognia-pack:p:pack:pet",
    ])
    await expect(ensurePetConversation(f.deps)).resolves.toEqual({ status: "no-pet" })
    expect(f.state()).toMatchObject({ characterId: "cognia-pack:p:pack:pet", conversationId: "s9" })
    expect(f.calls).toEqual([])
  })

  it("mints one conversation for concurrent callers", async () => {
    const f = fake({ characterId: "pet" })
    f.characters.set("pet", character("pet"))
    const [a, b] = await Promise.all([ensurePetConversation(f.deps), ensurePetConversation(f.deps)])
    expect(a).toEqual(b)
    expect(f.calls.filter((call) => call.startsWith("start:"))).toHaveLength(1)
  })

  it("deletes a conversation made for a pet that changed meanwhile, then ensures the new one", async () => {
    const f = fake({ characterId: "old" })
    f.characters.set("old", character("old"))
    f.characters.set("new", character("new"))
    const start = f.deps.startSession
    let switched = false
    f.deps.startSession = async (input) => {
      const created = await start(input)
      if (!switched) {
        switched = true
        await f.deps.updateState((current) => ({ ...current, characterId: "new" }))
      }
      return created
    }
    await expect(ensurePetConversation(f.deps)).resolves.toMatchObject({
      characterId: "new",
      conversationId: "s2",
    })
    expect(f.calls).toContain("delete:s1")
    expect(f.sessions.has("s1")).toBe(false)
  })

  it("gives up after the pet keeps changing under it", async () => {
    const f = fake({ characterId: "a" })
    for (const id of ["a", "b"]) f.characters.set(id, character(id))
    const start = f.deps.startSession
    f.deps.startSession = async (input) => {
      const created = await start(input)
      await f.deps.updateState((current) => ({
        ...current,
        characterId: current.characterId === "a" ? "b" : "a",
      }))
      return created
    }
    await expect(ensurePetConversation(f.deps)).rejects.toThrow(/changed/)
  })
})

describe("choosePet", () => {
  it("makes a first pick the pet with a new conversation", async () => {
    const f = fake()
    f.characters.set("pet", character("pet"))
    await expect(choosePet("pet", f.deps)).resolves.toMatchObject({
      characterId: "pet",
      conversationId: "s1",
      created: true,
    })
    expect(f.state().characterId).toBe("pet")
  })

  it("leaves the old pet's conversation an ordinary, unpinned one", async () => {
    const f = fake({ characterId: "old", conversationId: "s9" })
    f.characters.set("old", character("old"))
    f.characters.set("new", character("new"))
    f.sessions.set("s9", session("s9", { pinned: true }))
    await choosePet("new", f.deps)
    expect(f.sessions.get("s9")).toMatchObject({ pinned: false })
    expect(f.sessions.has("s9")).toBe(true)
    expect(f.state()).toMatchObject({ characterId: "new", conversationId: "s1" })
  })

  it("only ensures the conversation when the current pet is picked again", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.characters.set("pet", character("pet"))
    f.sessions.set("s9", session("s9", { pinned: true }))
    await expect(choosePet("pet", f.deps)).resolves.toMatchObject({ conversationId: "s9" })
    expect(f.calls).toEqual([])
  })

  it("refuses a Character that does not resolve", async () => {
    const f = fake()
    await expect(choosePet("missing", f.deps)).rejects.toThrow(/no longer exists/)
    expect(f.state().characterId).toBeNull()
  })

  it("still changes pets when the old conversation refuses the unpin", async () => {
    const f = fake({ characterId: "old", conversationId: "s9" })
    f.characters.set("new", character("new"))
    f.deps.setPinned = jest.fn(async (ids: readonly string[]) => {
      if (ids.includes("s9")) throw new Error("handed off")
    })
    await expect(choosePet("new", f.deps)).resolves.toMatchObject({ characterId: "new" })
  })
})

describe("createPetFromTemplate", () => {
  it("creates a memory-learning Character from the template and makes it the pet", async () => {
    const f = fake()
    const result = await createPetFromTemplate(
      "Mochi",
      { defaultName: "Pebble", description: "d" },
      f.deps
    )
    expect(result).toMatchObject({ characterId: "char-1", conversationId: "s1" })
    expect(f.characters.get("char-1")).toMatchObject({
      name: "Mochi",
      systemPrompt: "You are Mochi.",
      memoryPolicy: PET_TEMPLATE_MEMORY_POLICY,
    })
  })
})

describe("clearPetConversation", () => {
  it("replaces the conversation with a fresh one and deletes the old one", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.characters.set("pet", character("pet", "Mochi"))
    f.sessions.set("s9", session("s9", { pinned: true }))
    await expect(clearPetConversation(f.deps)).resolves.toMatchObject({
      conversationId: "s1",
      previousConversationId: "s9",
    })
    expect(f.calls).toEqual([
      "start:s1:pet",
      "rename:s1:Mochi",
      "pin:s1:true",
      "pin:s9:false",
      "delete:s9",
    ])
    expect(f.state().conversationId).toBe("s1")
  })

  it("starts a conversation when the pet had none", async () => {
    const f = fake({ characterId: "pet" })
    f.characters.set("pet", character("pet"))
    await expect(clearPetConversation(f.deps)).resolves.toMatchObject({
      conversationId: "s1",
      previousConversationId: null,
    })
    expect(f.calls.some((call) => call.startsWith("delete:"))).toBe(false)
  })

  it("refuses without a pet", async () => {
    await expect(clearPetConversation(fake().deps)).rejects.toThrow(/no pet conversation/)
  })

  it("still clears, keeping the old conversation unpinned, when its delete is refused", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.characters.set("pet", character("pet"))
    f.sessions.set("s9", session("s9", { pinned: true }))
    f.deps.deleteSessions = jest.fn(async () => {
      throw new Error("handed off")
    })
    await expect(clearPetConversation(f.deps)).resolves.toMatchObject({
      conversationId: "s1",
      previousConversationId: "s9",
      previousConversationKept: true,
    })
    expect(f.sessions.get("s9")?.pinned).toBe(false)
    expect(f.state().conversationId).toBe("s1")
  })
})

describe("releasePetCharacter", () => {
  it("drops the pet and unpins its conversation", async () => {
    const f = fake({ characterId: "pet", conversationId: "s9" })
    f.sessions.set("s9", session("s9", { pinned: true }))
    await releasePetCharacter("pet", f.deps)
    expect(f.state()).toMatchObject({ characterId: null, conversationId: null })
    expect(f.sessions.get("s9")?.pinned).toBe(false)
  })

  it("leaves a pet that changed meanwhile alone", async () => {
    const f = fake({ characterId: "other", conversationId: "s9" })
    await releasePetCharacter("pet", f.deps)
    expect(f.state()).toMatchObject({ characterId: "other", conversationId: "s9" })
    expect(f.calls).toEqual([])
  })
})

describe("the live wiring", () => {
  it("treats a plugin pack runtime id as not stored on this device", () => {
    expect(livePetConversationDeps.isStoredCharacterId("cognia-pack:plugin:pack:pet")).toBe(false)
    expect(livePetConversationDeps.isStoredCharacterId("char_123")).toBe(true)
  })
})
