import { createFakeSharedChatServer } from "./fake-shared-chat-server"

/** The rules of the real service the suites built on this fake rely on. */
const message = (id: string, author?: { kind: string; id: string }) => ({
  kind: "message.created" as const,
  operationId: `op:${id}`,
  payload: { messageId: id, parts: [{ type: "text", text: id }], ...(author ? { author } : {}) },
})

async function importing() {
  const server = createFakeSharedChatServer()
  const room = await server.client.createSharedSession("org", "ws", {
    title: "T",
    operationId: "create",
    importing: true,
  })
  return { server, room }
}

it("answers one room per operation, and refuses it for another workspace", async () => {
  const { server, room } = await importing()
  const again = { title: "T", operationId: "create", importing: true }
  await expect(server.client.createSharedSession("org", "ws", again)).resolves.toEqual(room)
  await expect(server.client.createSharedSession("org", "other", again)).rejects.toMatchObject({
    status: 409,
  })
})

it("imports all or nothing, replays by operation, and only while the room is unfinished", async () => {
  const { server, room } = await importing()
  const first = await server.client.importSessionEvents("org", room.id, [message("a")])
  const both = await server.client.importSessionEvents("org", room.id, [message("a"), message("b")])
  expect(both[0]).toEqual(first[0])
  expect(both.map((event) => event.sequence)).toEqual([1, 2])
  await server.client.updateSharedSession("org", room.id, {
    status: "active",
    operationId: "activate",
    baseRevision: room.revision,
  })
  await expect(
    server.client.importSessionEvents("org", room.id, [message("c")])
  ).rejects.toMatchObject({ status: 409 })
  await expect(
    server.client.importSessionEvents("org", room.id, [message("b")])
  ).resolves.toHaveLength(1)
})

it("lets only the author correct a message, and the owner redact any", async () => {
  const { server, room } = await importing()
  await server.client.importSessionEvents("org", room.id, [
    message("mine"),
    message("agents", { kind: "agent", id: "assistant" }),
  ])
  const change = (kind: string, targetMessageId: string) =>
    server.client.appendSessionEvent("org", room.id, {
      kind,
      operationId: `${kind}:${targetMessageId}`,
      payload: { targetMessageId, parts: [{ type: "text", text: "changed" }] },
    })
  await change("message.corrected", "mine")
  await expect(change("message.corrected", "agents")).rejects.toMatchObject({ status: 403 })
  await change("message.redacted", "agents")
  expect(server.transcript(room.id)).toEqual([["mine", "changed"]])
})

it("deletes a room from the revision the caller knows", async () => {
  const { server, room } = await importing()
  const remove = (baseRevision: number) =>
    server.client.deleteSharedSession("org", room.id, { operationId: "delete", baseRevision })
  await expect(remove(room.revision + 1)).rejects.toMatchObject({ status: 409 })
  await remove(room.revision)
  await expect(server.client.getSharedSession("org", room.id)).rejects.toMatchObject({
    status: 404,
  })
})
