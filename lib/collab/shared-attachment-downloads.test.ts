/**
 * The ledger of attachments a shared conversation still waits for (K06). How a
 * sync fills it is pinned in `shared-chat-sync.test.ts`.
 */
import type { StoredMessage } from "@cognia/agent-config-types"
import { replaceCollabChatAttachments, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { useChatStore } from "@/stores/chat"
import {
  fetchSharedAttachments,
  sharedAttachmentPassesForTesting,
  type SharedAttachmentReader,
} from "./shared-attachment-downloads"
import { pendingUntilFetched } from "./shared-attachment-part"

const ORG = "org"
const ROOM = "room"
const ENDPOINT = "https://collab.example"
const KEY = sharedChatCacheKey(ORG, ROOM, ENDPOINT)
const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"

const file = (id: string) => ({
  type: "file" as const,
  mediaType: "text/plain",
  filename: `${id}.txt`,
  url: `cognia://shared-attachment/${id}`,
})
const fetched = (id: string) => ({ ...file(id), url: "data:text/plain;base64,aGVsbG8=" })

async function putMessage(id: string, attachmentIds: string[]) {
  await getDb().messages.put({
    id,
    sessionId: "local",
    role: "user",
    parts: attachmentIds.map((attachment) =>
      pendingUntilFetched(file(attachment))
    ) as unknown as StoredMessage["parts"],
    createdAt: 1,
  })
  await replaceCollabChatAttachments(KEY, ORG, new Map([[id, attachmentIds]]))
}

function reader(download: (id: string) => Promise<Blob> = async () => new Blob(["hello"])) {
  return {
    baseUrl: ENDPOINT,
    createSessionAttachmentDownloadTicket: jest.fn(
      async (_org: string, _s: string, id: string) => ({
        attachment: {
          id,
          sessionId: ROOM,
          status: "available",
          mediaType: "text/plain",
          byteLength: 5,
          sha256: HELLO_SHA,
        },
        ticket: "ticket",
        expiresAt: 1,
      })
    ),
    downloadSessionAttachment: jest.fn((_org: string, id: string) => download(id)),
  }
}
const asReader = (client: ReturnType<typeof reader>) => client as unknown as SharedAttachmentReader
const partsOf = async (id: string) => (await getDb().messages.get(id))?.parts

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  useChatStore.setState({ sessions: {} })
})
afterEach(async () => {
  jest.useRealTimers()
  // End a retry that still waits, so it does not run into the next test.
  await getDb().collabChatAttachments.clear()
  fetchSharedAttachments(asReader(reader()), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
})

it("puts each fetched attachment back and empties the ledger", async () => {
  await putMessage("m1", ["a", "b"])
  await putMessage("m2", ["c", "d", "e"])
  const client = reader()
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(await partsOf("m1")).toEqual([fetched("a"), fetched("b")])
  expect(await partsOf("m2")).toEqual([fetched("c"), fetched("d"), fetched("e")])
  expect(await getDb().collabChatAttachments.count()).toBe(0)
})

it("does not let one failing attachment hold back the others, and retries it by itself", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
  await putMessage("m1", ["a", "b"])
  let online = false
  const client = reader(async (id) => {
    if (id === "a" && !online) throw new TypeError("offline")
    return new Blob(["hello"])
  })
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(await partsOf("m1")).toEqual([pendingUntilFetched(file("a")), fetched("b")])

  online = true
  jest.advanceTimersByTime(1_000)
  await sharedAttachmentPassesForTesting()
  expect(await partsOf("m1")).toEqual([fetched("a"), fetched("b")])
  expect(client.downloadSessionAttachment.mock.calls.map(([, id]) => id)).toEqual(["a", "b", "a"])
})

it("stops asking after the last retry and keeps the ledger row for the next sync", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] })
  await putMessage("m1", ["a"])
  const client = reader(async () => {
    throw new TypeError("offline")
  })
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  for (let pass = 0; pass < 10; pass++) {
    await sharedAttachmentPassesForTesting()
    jest.advanceTimersByTime(60_000)
  }
  expect(client.downloadSessionAttachment).toHaveBeenCalledTimes(7)
  expect(await getDb().collabChatAttachments.count()).toBe(1)
})

it("does not write bytes back into a message that no longer wants them", async () => {
  await putMessage("m1", ["a"])
  const client = reader(async () => {
    await getDb().messages.update("m1", { parts: [] })
    return new Blob(["hello"])
  })
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(await partsOf("m1")).toEqual([])
  expect(await getDb().collabChatAttachments.count()).toBe(0)
})

it("asks for nothing when the waiting message is gone", async () => {
  await replaceCollabChatAttachments(KEY, ORG, new Map([["gone", ["a"]]]))
  const client = reader()
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(client.createSessionAttachmentDownloadTicket).not.toHaveBeenCalled()
  expect(await getDb().collabChatAttachments.count()).toBe(0)
})

it("picks up what was added while a pass was running", async () => {
  await putMessage("m1", ["a"])
  const client = reader(async (id) => {
    if (id === "a") {
      await putMessage("m2", ["b"])
      fetchSharedAttachments(asReader(client), ORG, ROOM)
    }
    return new Blob(["hello"])
  })
  fetchSharedAttachments(asReader(client), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(await partsOf("m2")).toEqual([fetched("b")])
})

it("has an open transcript read the message again", async () => {
  await putMessage("m1", ["a"])
  useChatStore.getState().setSessionMessages("local", [])
  const before = useChatStore.getState().sessions.local.messagesReloadNonce
  fetchSharedAttachments(asReader(reader()), ORG, ROOM)
  await sharedAttachmentPassesForTesting()
  expect(useChatStore.getState().sessions.local.messagesReloadNonce).toBe(before + 1)
})
