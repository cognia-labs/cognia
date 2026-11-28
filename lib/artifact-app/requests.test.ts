import {
  answerAgentDeletion,
  askAgentDeletion,
  clearPublishRequest,
  mountArtifactAppRequestHost,
  readAgentDeletionRequests,
  readPublishRequest,
  requestPublishDialog,
  resetArtifactAppRequestsForTests,
  subscribeArtifactAppRequests,
} from "./requests"

beforeEach(() => resetArtifactAppRequestsForTests())

describe("publish requests", () => {
  it("holds the latest request until its own id clears it", () => {
    const listener = jest.fn()
    subscribeArtifactAppRequests(listener)
    requestPublishDialog("a1")
    const first = readPublishRequest()!
    requestPublishDialog("a2")
    const second = readPublishRequest()!
    expect(second.artifactId).toBe("a2")
    clearPublishRequest(first.requestId)
    expect(readPublishRequest()).toBe(second)
    clearPublishRequest(second.requestId)
    expect(readPublishRequest()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(3)
  })
})

describe("agent deletion requests", () => {
  it("keeps the app when nobody can ask", async () => {
    await expect(askAgentDeletion("a1", "Todos")).resolves.toBe("keep")
    expect(readAgentDeletionRequests()).toEqual([])
  })

  it("waits for the person's answer while a host is mounted", async () => {
    mountArtifactAppRequestHost()
    const answer = askAgentDeletion("a1", "Todos")
    const [pending] = readAgentDeletionRequests()
    expect(pending).toMatchObject({ artifactId: "a1", displayName: "Todos" })
    answerAgentDeletion("unknown", "uninstall")
    answerAgentDeletion(pending.requestId, "uninstall")
    await expect(answer).resolves.toBe("uninstall")
    expect(readAgentDeletionRequests()).toEqual([])
  })

  it("answers keep for every open question when the last host unmounts", async () => {
    const unmountA = mountArtifactAppRequestHost()
    const unmountB = mountArtifactAppRequestHost()
    requestPublishDialog("a9")
    const one = askAgentDeletion("a1", "One")
    const two = askAgentDeletion("a2", "Two")
    unmountA()
    expect(readAgentDeletionRequests()).toHaveLength(2)
    unmountB()
    await expect(one).resolves.toBe("keep")
    await expect(two).resolves.toBe("keep")
    expect(readPublishRequest()).toBeNull()
  })
})
