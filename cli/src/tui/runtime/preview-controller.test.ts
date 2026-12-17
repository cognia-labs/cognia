import { mkdir, mkdtemp, rm, symlink, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import {
  parsePreviewBindings,
  preparePreview,
  previewEnvironment,
  openPreview,
  validatePreviewBinding,
  previewSetupReady,
} from "./preview-controller"

let cwd: string
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(path.join(tmpdir(), "tui-preview-")))
  await writeFile(path.join(cwd, "a b.html"), "hello")
})
it("verifies setup against the exact executable root and installed release", async () => {
  const bin = path.join(cwd, "bin", "terminal-browser")
  const root = path.join(cwd, "state")
  const marker = path.join(root, "terminal-browser", "setup-version")
  const original = process.env.XDG_STATE_HOME
  try {
    process.env.XDG_STATE_HOME = root
    await mkdir(path.dirname(bin))
    await writeFile(bin, "")
    await mkdir(path.dirname(marker), { recursive: true })
    await writeFile(path.join(cwd, "VERSION"), "0.19.0\n")
    expect(await previewSetupReady(bin)).toBe(false)
    await writeFile(marker, "0.19.0 " + cwd + "\n")
    expect(await previewSetupReady(bin)).toBe(true)
    await writeFile(marker, "0.19.0 " + cwd + "-other")
    expect(await previewSetupReady(bin)).toBe(false)
    await writeFile(marker, "0.18.0 " + cwd)
    expect(await previewSetupReady(bin)).toBe(false)
  } finally {
    if (original === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = original
  }
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})
it("limits paths to ordinary files in the current workspace and validates URL authority", async () => {
  const cfg = { ...DEFAULT_RESOLVED_CONFIG, cwd }
  const url = pathToFileURL(path.join(cwd, "a b.html")).href
  for (const target of ["a b.html", url]) {
    expect(await preparePreview(target, cfg)).toMatchObject({
      target: path.join(cwd, "a b.html"),
      cwd,
    })
  }
  await symlink(tmpdir(), path.join(cwd, "link"), "junction")
  for (const target of [
    "link",
    "..",
    "--split",
    "file://foreign/some/path",
    "data:text/html,test",
    "https://host.example/",
    "",
  ]) {
    await expect(preparePreview(target, cfg)).rejects.toThrow()
  }
  const allowed = {
    ...cfg,
    sandbox: {
      enabled: true,
      policy: { network: "allowlist" as const, networkAllowlist: ["example.org"] },
    },
  }
  await expect(preparePreview("https://example.org/", allowed)).resolves.toMatchObject({
    target: "https://example.org/",
  })
  for (const target of [
    "https://example.org.evil/",
    "https://pass@example.org/",
    "https://example.org/\n",
    "//example.org",
  ]) {
    await expect(preparePreview(target, allowed)).rejects.toThrow()
  }
})
it("opens manual previews without reading browser inventory", async () => {
  const plan = await preparePreview("a b.html", { ...DEFAULT_RESOLVED_CONFIG, cwd })
  const run = jest.fn().mockResolvedValue("opened 1 (terminal-browser ls for details)")
  const { binding } = await openPreview(plan, new AbortController().signal, { run })
  expect(binding).toBeUndefined()
  expect(run.mock.calls.map(([args]) => args[0])).toEqual(["open"])
})

it("invalidates element references on a same-URL reload or loss of the page clock", async () => {
  const page = { id: 1, targetId: "page1", url: "https://example.org/", active: true }
  const list = (timeOrigin: number | null) =>
    JSON.stringify({
      browsers: [{ key: "42", inCurrentTab: true, tabs: [{ ...page, timeOrigin }] }],
    })
  const [binding] = parsePreviewBindings(list(1000.5))
  expect(await validatePreviewBinding(binding, undefined, async () => list(1000.5))).toBe(true)
  for (const next of [1001, null, 0]) {
    expect(await validatePreviewBinding(binding, undefined, async () => list(next))).toBe(false)
  }
})

it("only binds the exact, active target created in the current terminal", async () => {
  const url = pathToFileURL(path.join(cwd, "a b.html")).href
  const plan = await preparePreview(url, { ...DEFAULT_RESOLVED_CONFIG, cwd })
  const tab = { id: 2, active: true, url, targetId: "12345" }
  const listing = (tabs: (typeof tab)[], key = "4-1") =>
    JSON.stringify({ browsers: [{ key, inCurrentTab: true, tabs }] })
  const before = JSON.stringify({ browsers: [] })
  const open = async (after: string, initial = before) => {
    const run = jest
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce("opened 4-1 (terminal-browser ls for details)\n")
      .mockResolvedValue(after)
    const result = await openPreview(plan, new AbortController().signal, { run, bind: true })
    expect(run.mock.calls[1][0]).toEqual([
      "open",
      plan.target,
      "--split",
      "right",
      "--size",
      "0.55",
    ])
    return result
  }
  const binding = { browser: "4-1", tab: 2, url, targetId: "12345", active: true }
  expect(parsePreviewBindings(listing([tab]))).toEqual([binding])
  expect((await open(listing([tab]))).binding).toEqual(binding)
  expect((await open(listing([tab]), listing([tab]))).binding).toBeUndefined()
  expect((await open(listing([tab], "another"))).binding).toBeUndefined()
  expect((await open(listing([tab, { ...tab, id: 3 }]))).binding).toBeUndefined()
  expect(
    (await open(listing([{ ...tab, url: "https://different.example" }]))).binding
  ).toBeUndefined()
  expect(await validatePreviewBinding(binding, undefined, async () => listing([tab]))).toBe(true)
  for (const other of [
    { ...tab, id: 3, active: false, targetId: "other" },
    { ...tab, id: 4, active: false, targetId: "" },
  ]) {
    const multiple = listing([tab, other])
    expect((await open(multiple)).binding).toBeUndefined()
    expect(await validatePreviewBinding(binding, undefined, async () => multiple)).toBe(false)
  }
  for (const altered of [
    { ...tab, active: false },
    { ...tab, url: "https://different.example" },
    { ...tab, targetId: "new" },
  ]) {
    expect(await validatePreviewBinding(binding, undefined, async () => listing([altered]))).toBe(
      false
    )
  }
})
it("keeps credentials and browser overrides out of the preview environment", () => {
  const env = previewEnvironment({
    KITTY_WINDOW_ID: "1",
    XDG_DATA_HOME: "/qa/data",
    XDG_CACHE_HOME: "/qa/cache",
    OPENAI_API_KEY: "secret",
    PIXEL_EMBED: "1",
    NODE_OPTIONS: "no",
  })
  expect(env.KITTY_WINDOW_ID).toBe("1")
  expect(env.XDG_DATA_HOME).toBe("/qa/data")
  expect(env.XDG_CACHE_HOME).toBe("/qa/cache")
  expect(env.OPENAI_API_KEY).toBeUndefined()
  expect(env.PIXEL_EMBED).toBeUndefined()
  expect(env.NODE_OPTIONS).toBeUndefined()
})
