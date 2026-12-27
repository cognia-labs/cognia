import {
  clearProcessUses,
  markProcessSeen,
  noteProcessUse,
  onProcessBadgeChange,
  processBadge,
  usedProcess,
  useProcessUseStore,
} from "./conversations"
import { __resetPersistentProcessStoreForTesting, noteProcessRecord } from "./store"
import { processRecord } from "./test-record"

const badge = (sessionId = "s1") => processBadge(sessionId, "demo", "api")
const used = (sessionId = "s1") =>
  usedProcess(useProcessUseStore.getState().uses, sessionId, "demo", "api")

beforeEach(() => {
  __resetPersistentProcessStoreForTesting()
  clearProcessUses()
})

describe("the process of a conversation", () => {
  it("is the one it used last, and no other conversation's", () => {
    noteProcessUse("s1", processRecord())
    noteProcessUse("s1", processRecord({ instanceId: "i2" }))
    expect(used()).toBe("i2")
    expect(used("s2")).toBeUndefined()
    clearProcessUses()
    expect(used()).toBeUndefined()
  })

  it("marks its tab until the panel was in sight, and again when it ends", () => {
    const starting = processRecord({ state: "starting" })
    noteProcessRecord(starting)
    expect(badge()).toBe(0)
    noteProcessUse("s1", starting)
    expect(badge()).toBe(1)
    expect(badge("s2")).toBe(0)
    markProcessSeen("s1", starting)
    expect(badge()).toBe(0)
    // It became ready: no news for a user who saw it start.
    noteProcessRecord(processRecord({ revision: 2 }))
    expect(badge()).toBe(0)
    noteProcessRecord(processRecord({ revision: 3, state: "exited" }))
    expect(badge()).toBe(1)
    // The same conversation uses it once more. What was seen stays seen.
    markProcessSeen("s1", processRecord({ revision: 3, state: "exited" }))
    noteProcessUse("s1", processRecord({ revision: 3, state: "exited" }))
    expect(badge()).toBe(0)
  })

  it("reports a change of the badge, not every step of the process", () => {
    const changed = jest.fn()
    const unsubscribe = onProcessBadgeChange(changed)
    noteProcessRecord(processRecord({ state: "starting" }))
    expect(changed).toHaveBeenCalledTimes(1)
    noteProcessRecord(processRecord({ revision: 2 }))
    expect(changed).toHaveBeenCalledTimes(1)
    noteProcessRecord(processRecord({ revision: 3, state: "failed" }))
    expect(changed).toHaveBeenCalledTimes(2)
    noteProcessUse("s1", processRecord())
    noteProcessUse("s1", processRecord())
    expect(changed).toHaveBeenCalledTimes(3)
    unsubscribe()
    clearProcessUses()
    expect(changed).toHaveBeenCalledTimes(3)
  })
})
