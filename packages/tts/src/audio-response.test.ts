import { mimeForBufferedFormat, normalizeAudioMime, pcmToWav } from "./audio-response"

it("frames normalized float slices as clamped, rounded little-endian PCM16", () => {
  const samples = new Float32Array([9, -2, -1, -0.1, 0, 0.1, 0.5, 1, 2, NaN, 9]).subarray(1, 10)
  const pcm = new Uint8Array([
    0, 128, 0, 128, 51, 243, 0, 0, 205, 12, 0, 64, 255, 127, 255, 127, 0, 0,
  ])
  const wav = pcmToWav(samples, 16_000)
  expect(new Uint8Array(wav)).toEqual(new Uint8Array(pcmToWav(pcm.buffer, 16_000, 1)))
  expect(new Uint8Array(wav, 44)).toEqual(pcm)
})

describe("audio response MIME normalization", () => {
  it.each([
    ["mp3", "audio/mpeg"],
    ["opus", "audio/opus"],
    ["aac", "audio/aac"],
    ["flac", "audio/flac"],
    ["wav", "audio/wav"],
  ] as const)("maps %s to %s", (format, mime) => {
    expect(mimeForBufferedFormat(format)).toBe(mime)
  })

  it("strips Content-Type parameters from audio responses", () => {
    expect(normalizeAudioMime("audio/mpeg; charset=binary", "wav")).toEqual({
      success: true,
      mimeType: "audio/mpeg",
    })
  })

  it.each([undefined, null, "application/octet-stream", "binary/octet-stream"])(
    "uses the selected format only for generic binary content type %s",
    (contentType) => {
      expect(normalizeAudioMime(contentType, "wav")).toEqual({
        success: true,
        mimeType: "audio/wav",
      })
    }
  )

  it.each(["audio/pcm", "audio/l16; rate=24000", "audio/raw"])(
    "rejects raw PCM content type %s",
    (contentType) => {
      expect(normalizeAudioMime(contentType, "mp3")).toMatchObject({
        success: false,
        errorType: "not-supported",
      })
    }
  )

  it("rejects non-audio structured responses instead of guessing", () => {
    expect(normalizeAudioMime("application/json; charset=utf-8", "mp3")).toMatchObject({
      success: false,
      errorType: "not-supported",
      providerMessage: "Unexpected TTS response content type: application/json",
    })
  })
})
