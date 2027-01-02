import { readFileSync } from "node:fs"
import {
  BUILTIN_MEDIA_PACKS,
  readBundledMediaPack,
  resolveBundledMediaPack,
  extractMediaPackZip,
  importMediaPack,
  MediaPackImportError,
} from "./import"
import JSZip from "jszip"

const webm = () => new Blob([Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 1])], { type: "video/webm" })
const webp = () => new Blob(["RIFF", new Uint8Array(4), "WEBPVP8 "], { type: "image/webp" })
const config = (value: unknown, path = "assets/config.jsonc") => ({
  path,
  blob: new Blob([JSON.stringify(value)]),
})

it("imports DSH JSONC animation/state pools without retaining plugin or credential fields", async () => {
  const pack = await importMediaPack([
    {
      path: "assets/config.jsonc",
      blob: new Blob([
        '{// comment\n"pets":[{"name":"大肥鱼"}],"apiKey":"secret","animations":{"idle":["站立"],"drag":["悬空"],"events":{"workStatus":["思考","工作","整理","等待","完成","错误"]}},}',
      ]),
    },
    ...["站立", "悬空", "思考", "工作", "整理", "等待", "完成", "错误"].map((name) => ({
      path: `assets/webm/${name}.webm`,
      blob: webm(),
    })),
    { path: "plugin.js", blob: new Blob(["throw new Error('must not execute')"]) },
  ])
  expect(pack.manifest.displayName).toBe("大肥鱼")
  expect(pack.manifest.states.thinking).toEqual(["思考"])
  expect(pack.manifest.states.waiting).toEqual(["等待"])
  expect(pack.manifest.states.held).toEqual(["悬空"])
  expect(pack.entries).toHaveLength(8)
  expect(JSON.stringify(pack.manifest)).not.toContain("secret")
})

it("imports the frame manifest's order, timing, loop and state mapping", async () => {
  const pack = await importMediaPack([
    config(
      {
        formatVersion: 1,
        characterId: "whaletail-maid",
        maxFrameWidth: 412,
        maxFrameHeight: 344,
        clips: {
          idle: { frames: ["idle/02.webp", "idle/01.webp"], frameMs: 42, loop: true },
          success: { frames: ["ok/01.webp"], frameMs: 60, loop: false },
        },
        stateMap: { IDLE: "idle", SUCCESS: "success" },
      },
      "assets/pet-manifest.json"
    ),
    ...["idle/01.webp", "idle/02.webp", "ok/01.webp"].map((path) => ({
      path: `assets/pet/${path}`,
      blob: webp(),
    })),
  ])
  expect(pack.manifest.clips.idle).toEqual({
    kind: "frames",
    frames: ["assets/pet/idle/02.webp", "assets/pet/idle/01.webp"],
    frameMs: 42,
    loop: true,
  })
  expect(pack.manifest.states.happy).toEqual(["success"])
})

it.each(["../secret.webp", "/absolute.webp", "https://evil/frame.webp", "C:\\secret.webp"])(
  "rejects unsafe frame reference %s",
  async (frame) => {
    await expect(
      importMediaPack([
        config(
          {
            formatVersion: 1,
            characterId: "whale",
            maxFrameWidth: 1,
            maxFrameHeight: 1,
            clips: { idle: { frames: [frame], frameMs: 42, loop: true } },
          },
          "pet-manifest.json"
        ),
      ])
    ).rejects.toBeInstanceOf(MediaPackImportError)
  }
)

it("rejects missing configured media and duplicate paths", async () => {
  const settings = config({ animations: { idle: ["idle"] } })
  await expect(importMediaPack([settings])).rejects.toMatchObject({ code: "missingFiles" })
  const file = { path: "assets/webm/idle.webm", blob: webm() }
  await expect(importMediaPack([settings, file, file])).rejects.toMatchObject({ code: "invalid" })
})

it("rejects corrupt media instead of installing a ready-but-broken pack", async () => {
  await expect(
    importMediaPack([
      config({ animations: { idle: ["idle"] } }),
      { path: "assets/webm/idle.webm", blob: new Blob(["bad"]) },
    ])
  ).rejects.toMatchObject({ code: "invalid" })
})

it("preserves noMirror for text-bearing ambient clips", async () => {
  const pack = await importMediaPack([
    config({ animations: { idle: ["idle"], categories: [{ noMirror: true, actions: ["text"] }] } }),
    ...["idle", "text"].map((name) => ({ path: `assets/webm/${name}.webm`, blob: webm() })),
  ])
  expect(pack.manifest.clips.text.noMirror).toBe(true)
  expect(pack.manifest.ambient).toEqual(["text"])
})

it("extracts media without plugin code and rejects ZIP traversal before installation", async () => {
  const zip = new JSZip()
    .file("assets/config.jsonc", "{}")
    .file("assets/webm/idle.webm", new Uint8Array([1]))
    .file("plugin.js", "never execute")
  expect(
    (
      await extractMediaPackZip(
        new Blob([new Uint8Array(await zip.generateAsync({ type: "uint8array" }))])
      )
    ).map((entry) => entry.path)
  ).toEqual(["assets/config.jsonc", "assets/webm/idle.webm"])
  const bad = new JSZip().file("../secret.png", new Uint8Array([1]))
  await expect(
    extractMediaPackZip(new Blob([new Uint8Array(await bad.generateAsync({ type: "uint8array" }))]))
  ).rejects.toMatchObject({ code: "invalid" })
})

it("rejects an ambiguous pack instead of choosing the wrong character", async () => {
  await expect(
    importMediaPack([config({}, "a/config.jsonc"), config({}, "b/config.jsonc")])
  ).rejects.toMatchObject({ code: "ambiguous" })
})

it("accepts a self-contained declarative Cognia pack in a subfolder and keeps only referenced media", async () => {
  const pack = await importMediaPack([
    config(
      {
        version: 1,
        source: "cognia",
        displayName: "Luma",
        width: 320,
        height: 320,
        clips: {
          rest: {
            kind: "frames",
            frames: ["frames/rest.webp", "frames/blink.webp"],
            frameMs: 140,
            frameDurationsMs: [900, 100],
            stillFrame: 1,
            loop: true,
          },
        },
        states: { idle: ["rest"] },
        hitZones: { tail: [0.7, 0.6, 0.96, 0.88] },
        unknown: "discard",
      },
      "otter/pet-manifest.json"
    ),
    ...["rest", "blink", "unused"].map((name) => ({
      path: `otter/frames/${name}.webp`,
      blob: webp(),
    })),
  ])
  expect(pack.entries.map((e) => e.path)).toEqual([
    "otter/frames/rest.webp",
    "otter/frames/blink.webp",
  ])
  expect(pack.manifest.clips.rest).toMatchObject({ frameDurationsMs: [900, 100], stillFrame: 1 })
  expect(pack.manifest.hitZones?.tail).toEqual([0.7, 0.6, 0.96, 0.88])
  expect(pack.manifest).not.toHaveProperty("unknown")
})

it("keeps task subtypes, touch reactions, ambient policy and cooldown from a frame pack", async () => {
  const ids = [
    "idle",
    "search",
    "term",
    "poke",
    "head_pat",
    "tail",
    "working",
    "dragging_release",
    "stretch",
  ]
  const pack = await importMediaPack([
    config(
      {
        formatVersion: 1,
        maxFrameWidth: 200,
        maxFrameHeight: 200,
        characterId: "Whale",
        clips: Object.fromEntries(
          ids.map((id) => [id, { frames: [id + ".webp"], frameMs: 100, loop: id === "idle" }])
        ),
        stateMap: { WORKING: "working" },
        workingActivityMap: { searching: "search", commanding: "term" },
        idleMicroClips: ["stretch"],
        idleMicroIntervalsMs: {
          normal: [25000, 45000],
          quiet: [45000, 90000],
          lively: [12000, 22000],
        },
        interactionCooldownMs: 1200,
      },
      "pet-manifest.json"
    ),
    ...ids.map((id) => ({ path: id + ".webp", blob: webp() })),
  ])
  expect(pack.manifest.states).toMatchObject({
    working: ["working"],
    searching: ["search"],
    commanding: ["term"],
    love: ["head_pat"],
    surprised: ["tail"],
    petted: ["poke"],
    land: ["dragging_release"],
  })
  expect(pack.manifest.idleMicroIntervalsMs?.normal).toEqual([25000, 45000])
  expect(pack.manifest.interactionCooldownMs).toBe(1200)
  expect(pack.manifest.hitZones).toMatchObject({ head: [0, 0, 1, 0.45], tail: [0.72, 0.45, 1, 1] })
})

it("retains video sleep stages, impacts, turns, manual events and category weights", async () => {
  const animations = {
    idle: ["rest"],
    drag: ["drag"],
    clicks: ["one", "two"],
    impacts: ["ouch"],
    turn: ["turn"],
    sleep: [{ start: ["start"], loop: ["sleep"], end: ["end"] }],
    events: { whisper: ["say"], balance: ["balance"] },
    categories: [
      { weight: 6, actions: ["a", "b"] },
      { weight: 2, actions: ["c"] },
    ],
  }
  const pack = await importMediaPack([
    config({ animations }),
    ...[
      "rest",
      "drag",
      "one",
      "two",
      "ouch",
      "turn",
      "start",
      "sleep",
      "end",
      "say",
      "balance",
      "a",
      "b",
      "c",
    ].map((name) => ({ path: `assets/webm/${name}.webm`, blob: webm() })),
  ])
  expect(pack.manifest.states).toMatchObject({
    sleepStart: ["start"],
    sleeping: ["sleep"],
    sleepEnd: ["end"],
    land: ["ouch"],
    turn: ["turn"],
    whisper: ["say"],
    balance: ["balance"],
  })
  expect(pack.manifest.ambientWeights).toEqual([3, 3, 2])
})

it("imports the exact static ZIP through the same decoder and verifies the bundled bytes", async () => {
  const pack = BUILTIN_MEDIA_PACKS[0]
  const fetch = jest.spyOn(globalThis, "fetch")
  try {
    fetch.mockResolvedValueOnce(
      new Response(readFileSync(`public/pets/${pack.folder}/${pack.archive}`))
    )
    const installed = await readBundledMediaPack(pack)
    expect(installed.id).toBe(pack.id)
    const zip = readFileSync(`public/pets/${pack.folder}/${pack.archive}`)
    expect(await resolveBundledMediaPack(new Blob([zip]))).toEqual(pack)
    zip[100] ^= 1
    expect(await resolveBundledMediaPack(new Blob([zip]))).toBeUndefined()
    expect(installed.manifest.states).toMatchObject({
      working: ["type"],
      commanding: ["terminal"],
      searching: ["inspect"],
      listening: ["listen"],
      speaking: ["speak"],
      tickle: ["giggle"],
      sleeping: ["moon"],
    })
    expect(new Set(installed.entries.map((entry) => entry.path)).size).toBe(96)
    expect(Object.keys(installed.manifest.clips)).toHaveLength(28)
    fetch.mockResolvedValueOnce(new Response("not the archive"))
    await expect(readBundledMediaPack(pack)).rejects.toMatchObject({ code: "invalid" })
  } finally {
    fetch.mockRestore()
  }
})

it("maps DSH touches in the original bottom aligned frame and respects custom regions", async () => {
  const base = {
    formatVersion: 1,
    maxFrameWidth: 412,
    maxFrameHeight: 344,
    characterId: "whale",
    clips: {
      idle: { frames: ["i.webp"], frameMs: 42, loop: true },
      tail: { frames: ["t.webp"], frameMs: 42 },
    },
  }
  const read = async (raw: object) =>
    (
      await importMediaPack([
        config(raw, "pet-manifest.json"),
        { path: "i.webp", blob: webp() },
        { path: "t.webp", blob: webp() },
      ])
    ).manifest
  const rect = (await read(base)).hitZones!
  expect(rect.tail![1]).toBeCloseTo(1 - (0.55 * 344) / 412)
  const custom = { tail: [0, 0.3, 0.2, 1] }
  expect((await read({ ...base, hitZones: custom })).hitZones).toEqual(custom)
  expect((await read({ ...base, clips: { idle: base.clips.idle } })).hitZones?.tail).toBeUndefined()
})
