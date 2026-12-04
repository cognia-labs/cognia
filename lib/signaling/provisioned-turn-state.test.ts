import {
  getProvisionedTurnSnapshot,
  publishProvisionedTurnServers,
  resetProvisionedTurnServersForTests,
} from "./provisioned-turn-state"

beforeEach(() => resetProvisionedTurnServersForTests())

it("publishes immutable snapshots with a monotonic sync watermark", () => {
  const servers = [{ urls: ["turn:first.example"], username: "u", credential: "c" }]
  publishProvisionedTurnServers(servers, 10)
  servers[0].urls[0] = "turn:mutated.example"

  const first = getProvisionedTurnSnapshot(10)
  expect(first).toEqual({
    servers: [{ urls: ["turn:first.example"], username: "u", credential: "c" }],
    updatedAt: 10,
    expiresAt: null,
    expired: false,
  })

  first.servers[0].urls = "turn:consumer-mutated.example"
  publishProvisionedTurnServers([], 5)
  expect(getProvisionedTurnSnapshot(12)).toEqual({
    servers: [],
    updatedAt: 11,
    expiresAt: null,
    expired: false,
  })
})

it("drops expired ephemeral TURN servers once expiresAt has passed (F26)", () => {
  publishProvisionedTurnServers(
    [{ urls: "turn:ephemeral.example:3478", username: "u", credential: "c" }],
    1_000,
    5_000
  )
  expect(getProvisionedTurnSnapshot(4_999)).toEqual({
    servers: [{ urls: "turn:ephemeral.example:3478", username: "u", credential: "c" }],
    updatedAt: 1_000,
    expiresAt: 5_000,
    expired: false,
  })
  expect(getProvisionedTurnSnapshot(5_000)).toEqual({
    servers: [],
    updatedAt: 5_000,
    expiresAt: 5_000,
    expired: true,
  })
})
