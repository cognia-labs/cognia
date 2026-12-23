import { tagOfKnownContent } from "./content-tag"
import type { WebDavEntry } from "./types"

const stat = (entry: Partial<WebDavEntry> | null) => ({
  stat: async () =>
    entry && { href: "/latest", name: "latest", isCollection: false, etag: '"tag"', ...entry },
})

it("takes the tag while the file still has the size of the known content", async () => {
  expect(await tagOfKnownContent(stat({ size: 6 }), "/latest", "备份")).toBe('"tag"')
})

it("takes no tag for a file that changed, vanished or has no size", async () => {
  expect(await tagOfKnownContent(stat({ size: 7 }), "/latest", "备份")).toBeUndefined()
  expect(await tagOfKnownContent(stat({}), "/latest", "备份")).toBeUndefined()
  expect(await tagOfKnownContent(stat(null), "/latest", "备份")).toBeUndefined()
})
