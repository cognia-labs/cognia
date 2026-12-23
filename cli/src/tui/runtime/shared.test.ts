/**
 * @jest-environment node
 */
const mockUnsubscribe = jest.fn()
const mockSubscribe = jest.fn((..._args: unknown[]) => ({ unsubscribe: mockUnsubscribe }))
const mockLiveQuery = jest.fn((_query: () => Promise<unknown>) => ({ subscribe: mockSubscribe }))
jest.mock("dexie", () => ({
  __esModule: true,
  default: { liveQuery: (query: () => Promise<unknown>) => mockLiveQuery(query) },
  liveQuery: (query: () => Promise<unknown>) => mockLiveQuery(query),
}))

const mockEnsureCliDb = jest.fn(async () => ({ ready: Promise.resolve() }))
jest.mock("../../db/bootstrap", () => ({
  ensureCliDb: () => mockEnsureCliDb(),
}))

const mockRunGit = jest.fn(async (..._args: unknown[]) => ({ stdout: "ok\n", stderr: "", code: 0 }))
jest.mock("../../agent/run-git", () => ({
  runGit: (...args: unknown[]) => mockRunGit(...args),
}))

import {
  clamp,
  createDexieLiveWatch,
  dexieLiveQuerySubscribe,
  ensureDbOf,
  errorMessage,
  gitRunnerOf,
  openDocument,
  openStoreForSaving,
  parseCliFlags,
  readCurrentBranch,
  stackParentConfigKey,
  truncate,
} from "./shared"
import type { TuiAction } from "../state/types"

beforeEach(() => {
  mockUnsubscribe.mockClear()
  mockSubscribe.mockClear()
  mockLiveQuery.mockClear()
  mockEnsureCliDb.mockClear()
  mockRunGit.mockClear()
})

describe("errorMessage", () => {
  it("reads an Error's message and stringifies anything else", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("plain")).toBe("plain")
    expect(errorMessage(42)).toBe("42")
  })
})

describe("openDocument", () => {
  it("keeps data-only requirements for a separate tool review", () => {
    const dispatch = jest.fn()
    const requiredTools = [{ name: "gh", minVersion: "2.1.0" }]
    openDocument(dispatch, { title: "Plugin", body: "Tools", format: "markdown", requiredTools })
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ overlay: expect.objectContaining({ requiredTools }) })
    )
  })
  it("dispatches a document overlay with optional lang", () => {
    const actions: TuiAction[] = []
    openDocument((a) => actions.push(a), { title: "Doc", body: "# hi", format: "markdown" })
    expect(actions[0]).toEqual({
      type: "OVERLAY_OPEN",
      overlay: { kind: "document", title: "Doc", body: "# hi", format: "markdown" },
    })
    openDocument((a) => actions.push(a), {
      title: "Code",
      body: "const x = 1",
      format: "text",
      lang: "typescript",
    })
    expect(actions[1]).toEqual({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "document",
        title: "Code",
        body: "const x = 1",
        format: "text",
        lang: "typescript",
      },
    })
  })
})

describe("truncate", () => {
  it("returns short text unchanged and ellipsises long text", () => {
    expect(truncate("hi")).toBe("hi")
    expect(truncate("  spaced  ")).toBe("spaced")
    expect(truncate("abcdef", 4)).toBe("abc…")
  })
})

describe("clamp", () => {
  it("bounds values to [lo, hi]", () => {
    expect(clamp(50, 0, 100)).toBe(50)
    expect(clamp(-10, 0, 100)).toBe(0)
    expect(clamp(150, 0, 100)).toBe(100)
  })
})

describe("ensureDbOf", () => {
  it("returns the injected ensureDb when provided", async () => {
    const custom = jest.fn(async () => "custom")
    await expect(ensureDbOf({ ensureDb: custom })()).resolves.toBe("custom")
    expect(mockEnsureCliDb).not.toHaveBeenCalled()
  })

  it("falls back to ensureCliDb when absent", async () => {
    await ensureDbOf({})()
    expect(mockEnsureCliDb).toHaveBeenCalledTimes(1)
  })
})

describe("saving in a process that does not own the store", () => {
  const refusal = async (store: unknown, locale?: "en" | "zh-CN") => {
    const dispatch = jest.fn()
    const opened = await openStoreForSaving({
      dispatch,
      ...(locale ? { locale } : {}),
      ensureDb: async () => store,
    })
    return { opened, messages: dispatch.mock.calls.map(([action]) => action.message) }
  }

  it("refuses, and names the process that owns it", async () => {
    const { opened, messages } = await refusal({ mode: "read-only", heldBy: { pid: 4242 } })
    expect(opened).toBe(false)
    expect(messages).toEqual([expect.stringMatching(/^Nothing was changed\..*PID 4242.*lost/)])
  })

  it("still refuses when the owner's record cannot be read, in the user's language", async () => {
    const { opened, messages } = await refusal({ mode: "read-only", heldBy: null }, "zh-CN")
    expect(opened).toBe(false)
    expect(messages).toEqual([expect.stringMatching(/^没有做任何更改。.*退出时丢失/)])
  })

  it("lets the owner save without a word", async () => {
    await expect(refusal({ mode: "writer", heldBy: null })).resolves.toEqual({
      opened: true,
      messages: [],
    })
  })
})

describe("parseCliFlags", () => {
  it("parses multi-token and quoted flag values", () => {
    expect(parseCliFlags("--name My Skill --description a b c")).toEqual({
      name: "My Skill",
      description: "a b c",
    })
    expect(parseCliFlags('--name "my server" --args "--port 8080" --empty')).toEqual({
      name: "my server",
      args: "--port 8080",
      empty: "",
    })
    expect(parseCliFlags("")).toEqual({})
    expect(parseCliFlags("ignored --key val")).toEqual({ key: "val" })
  })
})

describe("dexieLiveQuerySubscribe", () => {
  it("subscribes via Dexie.liveQuery and returns an unsubscribe handle", () => {
    const next = jest.fn()
    const query = async () => [1, 2]
    const unsub = dexieLiveQuerySubscribe(query, next)
    expect(mockLiveQuery).toHaveBeenCalledWith(query)
    expect(mockSubscribe).toHaveBeenCalledTimes(1)
    const observer = mockSubscribe.mock.calls[0][0] as {
      next: (v: number[]) => void
      error: (err: unknown) => void
    }
    observer.next([1, 2])
    expect(next).toHaveBeenCalledWith([1, 2])
    expect(() => observer.error(new Error("transient"))).not.toThrow()
    unsub()
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
  })
})

describe("createDexieLiveWatch", () => {
  it("forwards emissions and fences late/reentrant calls after idempotent stop", () => {
    let emit: (v: string) => void = () => {}
    const seen: string[] = []
    const unsub = jest.fn(() => emit("reentrant"))
    const watch = createDexieLiveWatch<string>(
      (next) => {
        emit = next
        return unsub
      },
      (v) => seen.push(v)
    )
    emit("first")
    watch.stop()
    watch.stop()
    emit("late")
    expect(seen).toEqual(["first"])
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it("swallows subscribe, consumer, and unsubscribe errors", () => {
    expect(() =>
      createDexieLiveWatch(
        () => {
          throw new Error("no liveQuery")
        },
        () => {}
      ).stop()
    ).not.toThrow()

    let emit: (v: number) => void = () => {}
    const watch = createDexieLiveWatch<number>(
      (next) => {
        emit = next
        return () => {
          throw new Error("unsub boom")
        }
      },
      () => {
        throw new Error("consumer boom")
      }
    )
    expect(() => emit(1)).not.toThrow()
    expect(() => watch.stop()).not.toThrow()
  })
})

describe("gitRunnerOf / readCurrentBranch / stackParentConfigKey", () => {
  it("returns injected runGit or delegates to defaultRunGit", async () => {
    const injected = jest.fn(async () => ({ stdout: "x", stderr: "", code: 0 }))
    expect(gitRunnerOf({ runGit: injected })).toBe(injected)
    await gitRunnerOf({})(["status"], "/repo", "stdin")
    expect(mockRunGit).toHaveBeenCalledWith(["status"], "/repo", undefined, "stdin")
  })

  it("reads the current branch or returns a formatted error", async () => {
    const okGit = jest.fn(async () => ({ stdout: "feature/x\n", stderr: "", code: 0 }))
    await expect(readCurrentBranch(okGit, "/repo")).resolves.toEqual({ branch: "feature/x" })
    expect(okGit).toHaveBeenCalledWith(["rev-parse", "--abbrev-ref", "HEAD"], "/repo")

    const failGit = jest.fn(async () => ({ stdout: "", stderr: "not a git repo\n", code: 128 }))
    await expect(readCurrentBranch(failGit, "/repo")).resolves.toEqual({
      error: "Not a git repository (or no commits yet): not a git repo",
    })

    const silentFailGit = jest.fn(async () => ({ stdout: "", stderr: "   ", code: 1 }))
    await expect(readCurrentBranch(silentFailGit, "/repo")).resolves.toEqual({
      error: "Not a git repository (or no commits yet): git failed",
    })
  })

  it("formats the git stack parent config key", () => {
    expect(stackParentConfigKey("feat/ui")).toBe("branch.feat/ui.cognia-parent")
  })
})
