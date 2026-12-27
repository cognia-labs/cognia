const call = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: (...args: unknown[]) => call(...args) },
  // A Site is on this machine even while the app is pointed at a remote Host.
  transport: {
    call: () => {
      throw new Error("asked the routed Host")
    },
  },
}))

import { openSiteSource, siteSourceDir, siteSourcePath } from "./source-files"

const files = openSiteSource("/repo")

beforeEach(() => call.mockReset())

it("stats, reads and writes through this machine's workspace commands", async () => {
  call.mockResolvedValueOnce({
    exists: true,
    is_dir: false,
    size: 4,
    mtime_ms: 7,
    is_symlink: true,
  })
  await expect(files.stat("dist/a.js")).resolves.toMatchObject({
    exists: true,
    isDir: false,
    isSymlink: true,
    size: 4,
    mtimeMs: 7,
  })
  expect(call).toHaveBeenLastCalledWith("fs_stat_workspace_file", {
    root: "/repo",
    relPath: "dist/a.js",
  })

  call.mockResolvedValueOnce("{}")
  await expect(files.readText(".cognia/hosting.json")).resolves.toBe("{}")
  expect(call).toHaveBeenLastCalledWith(
    "fs_read_workspace_file",
    expect.objectContaining({ root: "/repo", relPath: ".cognia/hosting.json" })
  )

  call.mockResolvedValueOnce(undefined)
  await files.write(".cognia/hosting.json", "{}")
  expect(call).toHaveBeenLastCalledWith("fs_write_workspace_file", {
    root: "/repo",
    relPath: ".cognia/hosting.json",
    content: "{}",
  })
})

it("lists a build folder even though Git ignores it", async () => {
  call.mockResolvedValueOnce([
    { rel_path: "dist/assets", absolute_path: "/repo/dist/assets", is_dir: true, size: 0 },
    { rel_path: "dist/a.js", absolute_path: "/repo/dist/a.js", is_dir: false, size: 4 },
  ])
  await expect(files.list("dist")).resolves.toEqual([
    { path: "dist/assets", isDir: true },
    { path: "dist/a.js", isDir: false },
  ])
  expect(call).toHaveBeenLastCalledWith("fs_list_workspace_dir", {
    root: "/repo",
    relPath: "dist",
    includeIgnored: true,
  })
})

it("reads bytes, and refuses a file that changed since it was measured", async () => {
  const chunk = { dataBase64: btoa("abcd"), offset: 0, bytesRead: 4, size: 4, eof: true }
  call.mockResolvedValueOnce(chunk)
  await expect(files.readBytes("dist/a.js", 4)).resolves.toEqual(new TextEncoder().encode("abcd"))
  expect(call).toHaveBeenLastCalledWith("fs_read_workspace_file_chunk", {
    root: "/repo",
    relPath: "dist/a.js",
    offset: 0,
    length: 4,
  })

  call.mockResolvedValueOnce({ ...chunk, size: 9 })
  await expect(files.readBytes("dist/a.js", 4)).rejects.toThrow()
})

it("places the Site's own folder under its source root", () => {
  const nested = { sourceRoot: "/repo/", sourceSubpath: "apps/docs" }
  expect(siteSourcePath(nested, "dist/a.js")).toBe("apps/docs/dist/a.js")
  expect(siteSourceDir(nested)).toBe("/repo/apps/docs")
  expect(siteSourceDir({ sourceRoot: "C:\\repo\\", sourceSubpath: "apps/docs" })).toBe(
    "C:\\repo/apps/docs"
  )

  const whole = { sourceRoot: "/repo", sourceSubpath: "" }
  expect(siteSourcePath(whole, "dist/a.js")).toBe("dist/a.js")
  expect(siteSourceDir(whole)).toBe("/repo")
})
