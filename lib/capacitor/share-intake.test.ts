/**
 * @jest-environment jsdom
 */
import {
  listPendingShares,
  nextPendingFileShare,
  readSharedFile,
  releaseSharedFiles,
  takeSharedFiles,
  type ShareIntakeLoader,
} from "./share-intake"

const SHARE = "3f2b8c1e-0000-4000-8000-000000000001"

function loaderWith(plugin: Partial<Record<"take" | "release" | "pending", jest.Mock>>) {
  return (async () => ({
    take: plugin.take ?? jest.fn(),
    release: plugin.release ?? jest.fn(),
    pending: plugin.pending ?? jest.fn(),
  })) as ShareIntakeLoader
}

const unavailable: ShareIntakeLoader = async () => {
  throw new Error("CogniaShareIntake is unavailable")
}

describe("takeSharedFiles", () => {
  it("returns the manifest's items, keeping skip reasons", async () => {
    const take = jest.fn(async () => ({
      status: "ready",
      items: [
        {
          name: "a.jpg",
          mimeType: "image/jpeg",
          size: 3,
          path: "/data/cache/share-intake/x/item-0",
        },
        { name: "big.mov", mimeType: "video/quicktime", size: 99, skipped: "too_large" },
        { name: "seven.png", mimeType: "image/png", skipped: "too_many" },
        { name: "odd.bin", mimeType: "application/octet-stream", skipped: "future_reason" },
      ],
    }))
    const result = await takeSharedFiles(SHARE, loaderWith({ take }))
    expect(take).toHaveBeenCalledWith({ shareId: SHARE })
    expect(result).toEqual({
      status: "ready",
      items: [
        {
          name: "a.jpg",
          mimeType: "image/jpeg",
          size: 3,
          path: "/data/cache/share-intake/x/item-0",
        },
        { name: "big.mov", mimeType: "video/quicktime", size: 99, skipped: "too_large" },
        { name: "seven.png", mimeType: "image/png", skipped: "too_many" },
        { name: "odd.bin", mimeType: "application/octet-stream", skipped: "unreadable" },
      ],
    })
  })

  it("preserves optional title, text, and url metadata from the manifest for cold-start recovery (P02)", async () => {
    const take = jest.fn(async () => ({
      status: "ready",
      title: "Receipt",
      text: "Check this",
      url: "https://example.com/r",
      items: [{ name: "a.jpg", mimeType: "image/jpeg", size: 3, path: "/cache/item-0" }],
    }))
    const result = await takeSharedFiles(SHARE, loaderWith({ take }))
    expect(result).toEqual({
      status: "ready",
      title: "Receipt",
      text: "Check this",
      url: "https://example.com/r",
      items: [{ name: "a.jpg", mimeType: "image/jpeg", size: 3, path: "/cache/item-0" }],
    })
  })

  it("treats an item without a usable path or size as unreadable, and drops junk", async () => {
    const take = jest.fn(async () => ({
      status: "ready",
      items: [
        { name: "rel.txt", mimeType: "text/plain", size: 1, path: "relative/item-0" },
        { name: "nosize.txt", mimeType: "text/plain", path: "/abs/item-1" },
        "junk",
        { mimeType: "text/plain" },
      ],
    }))
    const result = await takeSharedFiles(SHARE, loaderWith({ take }))
    expect(result).toEqual({
      status: "ready",
      items: [
        { name: "rel.txt", mimeType: "text/plain", skipped: "unreadable" },
        { name: "nosize.txt", mimeType: "text/plain", skipped: "unreadable" },
      ],
    })
  })

  it.each(["copying", "interrupted", "missing"] as const)("passes %s through", async (status) => {
    const take = jest.fn(async () => ({ status }))
    expect(await takeSharedFiles(SHARE, loaderWith({ take }))).toEqual({ status })
  })

  it("refuses an id the shell would never mint, before asking it", async () => {
    const take = jest.fn()
    expect(await takeSharedFiles("../files", loaderWith({ take }))).toEqual({
      status: "error",
      message: "invalid share id",
    })
    expect(take).not.toHaveBeenCalled()
  })

  it("is unsupported without the plugin and reports plugin failures", async () => {
    expect(await takeSharedFiles(SHARE, unavailable)).toEqual({ status: "unsupported" })
    const take = jest.fn(async () => {
      throw new Error("bridge down")
    })
    expect(await takeSharedFiles(SHARE, loaderWith({ take }))).toEqual({
      status: "error",
      message: "bridge down",
    })
    expect(
      await takeSharedFiles(SHARE, loaderWith({ take: jest.fn(async () => ({ status: "?" })) }))
    ).toEqual({ status: "error", message: "unreadable manifest" })
  })
})

describe("releaseSharedFiles and listPendingShares", () => {
  it("releases by valid id only and reports failure", async () => {
    const release = jest.fn(async () => undefined)
    expect(await releaseSharedFiles(SHARE, loaderWith({ release }))).toBe(true)
    expect(release).toHaveBeenCalledWith({ shareId: SHARE })
    expect(await releaseSharedFiles("bad id", loaderWith({ release }))).toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    expect(await releaseSharedFiles(SHARE, unavailable)).toBe(false)
  })

  it("lists valid pending shares and nothing without the plugin", async () => {
    const pending = jest.fn(async () => ({
      shares: [
        { shareId: SHARE, createdAt: 5 },
        { shareId: "nope", createdAt: 6 },
        { createdAt: 7 },
      ],
    }))
    expect(await listPendingShares(loaderWith({ pending }))).toEqual([
      { shareId: SHARE, createdAt: 5 },
    ])
    expect(await listPendingShares(unavailable)).toEqual([])
  })
})

describe("nextPendingFileShare", () => {
  const OLDER = "3f2b8c1e-0000-4000-8000-000000000002"
  const DONE = "3f2b8c1e-0000-4000-8000-000000000003"

  it("offers the newest unfinished share and releases finished leftovers", async () => {
    const release = jest.fn(async () => undefined)
    const pending = jest.fn(async () => ({
      shares: [
        { shareId: OLDER, createdAt: 1 },
        { shareId: DONE, createdAt: 2 },
        { shareId: SHARE, createdAt: 3 },
      ],
    }))
    const next = await nextPendingFileShare((id) => id === DONE, loaderWith({ pending, release }))
    expect(next).toBe(SHARE)
    expect(release).toHaveBeenCalledWith({ shareId: DONE })
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("offers nothing when every share is finished or there is no plugin", async () => {
    const pending = jest.fn(async () => ({ shares: [{ shareId: DONE, createdAt: 2 }] }))
    expect(await nextPendingFileShare(() => true, loaderWith({ pending }))).toBeNull()
    expect(await nextPendingFileShare(() => false, unavailable)).toBeNull()
  })
})

describe("readSharedFile", () => {
  const item = { name: "a.txt", mimeType: "text/plain", size: 5, path: "/cache/item-0" }

  function respond(body: string, ok = true) {
    return jest.fn(async () => ({
      ok,
      status: ok ? 200 : 404,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    }))
  }

  it("reads the copy through the file server, named and typed as the manifest says", async () => {
    const fetchMock = respond("hello")
    const convert = jest.fn((path: string) => `https://localhost/_capacitor_file_${path}`)
    const contents = await readSharedFile(item, {
      maxBytes: 10,
      convertFileSrc: convert,
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(convert).toHaveBeenCalledWith("/cache/item-0")
    expect(fetchMock).toHaveBeenCalledWith("https://localhost/_capacitor_file_/cache/item-0")
    expect(contents.name).toBe("a.txt")
    expect(contents.mimeType).toBe("text/plain")
    expect(contents.size).toBe(5)
    expect(new TextDecoder().decode(contents.bytes)).toBe("hello")
  })

  it("does not buffer a file the manifest already says is too large", async () => {
    const request = respond("hello")
    await expect(
      readSharedFile(item, {
        maxBytes: 4,
        convertFileSrc: (p) => p,
        fetch: request as unknown as typeof fetch,
      })
    ).rejects.toThrow("too large")
    expect(request).not.toHaveBeenCalled()
  })

  it("refuses skipped, missing, changed and oversized files", async () => {
    const deps = { maxBytes: 10, convertFileSrc: (p: string) => p }
    await expect(
      readSharedFile({ name: "x", mimeType: "text/plain", skipped: "too_large" }, deps)
    ).rejects.toThrow("not copied")
    await expect(
      readSharedFile(item, { ...deps, fetch: respond("", false) as unknown as typeof fetch })
    ).rejects.toThrow("unreadable (404)")
    await expect(
      readSharedFile(item, { ...deps, fetch: respond("changed!") as unknown as typeof fetch })
    ).rejects.toThrow("changed")
    await expect(
      readSharedFile(
        { ...item, size: 11 },
        { ...deps, fetch: respond("x".repeat(11)) as unknown as typeof fetch }
      )
    ).rejects.toThrow("too large")
    await expect(readSharedFile(item, { maxBytes: 10 })).rejects.toThrow("no file server")
  })
})
