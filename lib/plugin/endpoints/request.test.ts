import {
  answerEndpointRequest,
  canRequestEndpoint,
  declineEndpointRequests,
  mountEndpointRequestHost,
  requestEndpoint,
  useEndpointRequestStore,
} from "./request"

const queue = () => useEndpointRequestStore.getState().queue

describe("the question for an endpoint", () => {
  let unmount: () => void
  beforeEach(() => {
    unmount = mountEndpointRequestHost()
  })
  afterEach(() => unmount())

  it("resolves with the endpoint that was added, one question after the other", async () => {
    const first = requestEndpoint("a", "server")
    const second = requestEndpoint("b", "server")
    expect(queue().map(({ pluginId }) => pluginId)).toEqual(["a", "b"])
    answerEndpointRequest(queue()[0].id, "endpoint-1")
    await expect(first).resolves.toBe("endpoint-1")
    answerEndpointRequest(queue()[0].id, null)
    await expect(second).resolves.toBeNull()
    expect(queue()).toEqual([])
  })

  it("declines only the questions of the plugin that stops", async () => {
    const stopped = requestEndpoint("a", "server")
    const other = requestEndpoint("b", "server")
    declineEndpointRequests("a")
    await expect(stopped).resolves.toBeNull()
    expect(queue()).toHaveLength(1)
    declineEndpointRequests()
    await expect(other).resolves.toBeNull()
  })

  it("cannot ask without the dialog, and closing it declines", async () => {
    const open = requestEndpoint("a", "server")
    unmount()
    await expect(open).resolves.toBeNull()
    expect(canRequestEndpoint()).toBe(false)
    await expect(requestEndpoint("a", "server")).resolves.toBeNull()
    unmount = mountEndpointRequestHost()
  })
})
