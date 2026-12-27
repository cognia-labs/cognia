import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"

import {
  extractInlineVoicePayload,
  hasTranscribableInboundVoice,
  maybeTranscribeInboundVoiceSegments,
  resolveInboundVoiceTranscriptionTarget,
} from "./inbound-voice"

/** The two local engines this file sends audio to; everything else is a cloud provider. */
const isLocal = (id: string) => ["localai", "vllm", "ollama"].includes(id)

describe("inbound voice fallback transcription (PG6)", () => {
  const sampleB64 = Buffer.from("fake-audio-bytes").toString("base64")

  it("loads the local codec worker only for admitted SILK and reports a failed import", async () => {
    const failure = new Error("codec unavailable")
    const load = jest.fn(() => {
      throw failure
    })
    jest.doMock("@/lib/audio/transcode", load)
    try {
      await jest.isolateModulesAsync(async () => {
        const voice = await import("./inbound-voice")
        const segment: MessageSegment = {
          type: "voice",
          url: `data:audio/silk;base64,${sampleB64}`,
        }
        const deps = {
          target: { providerId: "openai", modelId: "whisper-1", isLocal: false },
          executor: { execute: jest.fn() },
          onError: jest.fn(),
        }
        expect(voice.hasTranscribableInboundVoice([segment])).toBe(true)
        await voice.maybeTranscribeInboundVoiceSegments([segment], {
          ...deps,
          mediaModelPolicy: "local_extract_only",
        })
        expect(load).not.toHaveBeenCalled()
        await expect(
          voice.maybeTranscribeInboundVoiceSegments([segment], {
            ...deps,
            mediaModelPolicy: "allow_cloud_binary",
          })
        ).resolves.toBe(false)
        expect(load).toHaveBeenCalledTimes(1)
        expect(deps.onError).toHaveBeenCalledWith({ error: failure })
        expect(deps.executor.execute).not.toHaveBeenCalled()
      })
    } finally {
      jest.dontMock("@/lib/audio/transcode")
    }
  })

  it("detects voice segments with inline base64 or data URLs lacking a transcript", () => {
    const withDataUrl: MessageSegment = {
      type: "voice",
      url: `data:audio/ogg;base64,${sampleB64}`,
    }
    const alreadyTranscribed: MessageSegment = {
      type: "voice",
      url: `data:audio/ogg;base64,${sampleB64}`,
      transcript: "already recognized",
    }
    const remoteOnly: MessageSegment = {
      type: "voice",
      url: "https://cdn.example.com/voice.ogg",
    }

    expect(hasTranscribableInboundVoice([withDataUrl])).toBe(true)
    expect(hasTranscribableInboundVoice([alreadyTranscribed])).toBe(false)
    expect(hasTranscribableInboundVoice([remoteOnly])).toBe(false)
    expect(extractInlineVoicePayload(withDataUrl)?.mimeType).toBe("audio/ogg")
  })

  it("aborts the dispatched transcription on timeout and discards a late reply", async () => {
    let finish!: (value: unknown) => void
    const execute = jest.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const seg: MessageSegment = { type: "voice", url: `data:audio/ogg;base64,${sampleB64}` }
    const recordUsage = jest.fn()
    const result = await maybeTranscribeInboundVoiceSegments([seg], {
      target: { providerId: "openai", modelId: "whisper-1", isLocal: false },
      mediaModelPolicy: "allow_cloud_binary",
      executor: { execute: execute as never },
      timeoutMs: 5,
      recordUsage: recordUsage as never,
    })
    expect(result).toBe(false)
    expect(execute).toHaveBeenCalledWith(expect.anything(), {
      signal: expect.objectContaining({ aborted: true }),
    })
    finish({ ok: true, output: { text: "too late" } })
    await Promise.resolve()
    expect(seg.transcript).toBeUndefined()
    expect(recordUsage).not.toHaveBeenCalled()
  })

  it("blocks cloud transcription under local_extract_only policy", async () => {
    const target = resolveInboundVoiceTranscriptionTarget({
      isLocal,
      mediaModelPolicy: "local_extract_only",
      preferredProviderId: "openai",
    })
    expect(target).toBeNull()

    const execute = jest.fn()
    const seg: MessageSegment = {
      type: "voice",
      url: `data:audio/ogg;base64,${sampleB64}`,
    }
    await maybeTranscribeInboundVoiceSegments([seg], {
      target: { providerId: "openai", modelId: "gpt-transcribe", isLocal: false },
      mediaModelPolicy: "local_extract_only",
      executor: { execute },
    })
    expect(execute).not.toHaveBeenCalled()
    expect(seg.transcript).toBeUndefined()
  })

  it("transcodes SILK to WAV, calls transcription.create, sets transcript, and meters usage when granted", async () => {
    const target = resolveInboundVoiceTranscriptionTarget({
      isLocal,
      mediaModelPolicy: "allow_cloud_binary",
      preferredProviderId: "openai",
      grantedProviders: ["openai"],
    })
    expect(target).toEqual({
      providerId: "openai",
      modelId: "gpt-transcribe",
      isLocal: false,
    })

    const wavBytes = new Uint8Array([82, 73, 70, 70])
    const transcode = jest.fn(async () => ({
      bytes: wavBytes,
      mimeType: "audio/wav" as const,
      sampleRate: 24000 as const,
      channels: 1 as const,
      durationSec: 2,
    }))
    const execute = jest.fn(async () => ({
      ok: true as const,
      operationId: "transcription.create" as const,
      providerId: "openai",
      support: "supported" as const,
      output: { text: "  Please check the release checklist  " },
    }))
    const recordUsage = jest.fn(async () => undefined)

    const seg = {
      type: "voice" as const,
      url: "wxmedia://voice-1",
      mimeType: "audio/silk",
      dataBase64: sampleB64,
    } as MessageSegment

    await maybeTranscribeInboundVoiceSegments([seg], {
      target,
      mediaModelPolicy: "allow_cloud_binary",
      executor: { execute: execute as never },
      transcode,
      recordUsage: recordUsage as never,
      adapterId: "wecom-1",
    })

    expect(transcode).toHaveBeenCalledWith(
      expect.objectContaining({
        source: { mimeType: "audio/silk" },
        target: "wav",
      })
    )
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "transcription.create",
        providerId: "openai",
        input: {
          model: "gpt-transcribe",
          audio: { bytes: wavBytes, mimeType: "audio/wav" },
        },
      }),
      { signal: expect.objectContaining({ aborted: false }) }
    )
    expect(seg.type === "voice" ? seg.transcript : undefined).toBe(
      "Please check the release checklist"
    )
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "connector",
        scopeId: "wecom-1",
        allowEmpty: true,
      })
    )
  })

  it("absorbs transcription errors without blocking delivery and reports via onError", async () => {
    const onError = jest.fn()
    const execute = jest.fn(async () => ({
      ok: false as const,
      failure: { code: "provider_error", message: "ASR upstream down" },
    }))
    const seg: MessageSegment = {
      type: "voice",
      url: `data:audio/wav;base64,${sampleB64}`,
    }

    await maybeTranscribeInboundVoiceSegments([seg], {
      target: { providerId: "openai", modelId: "gpt-transcribe", isLocal: false },
      mediaModelPolicy: "allow_cloud_binary",
      executor: { execute: execute as never },
      onError,
    })

    expect(seg.transcript).toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it("resolves transcription-capable local providers under local_extract_only policy (PG6)", () => {
    expect(
      resolveInboundVoiceTranscriptionTarget({
        isLocal,
        mediaModelPolicy: "local_extract_only",
        preferredProviderId: "localai",
        preferredModelId: "whisper-large-v3",
      })
    ).toEqual({
      providerId: "localai",
      modelId: "whisper-large-v3",
      isLocal: true,
    })

    expect(
      resolveInboundVoiceTranscriptionTarget({
        isLocal,
        mediaModelPolicy: "local_extract_only",
        preferredProviderId: "vllm",
      })
    ).toEqual({
      providerId: "vllm",
      modelId: "whisper-1",
      isLocal: true,
    })

    // Local providers without a transcription endpoint are skipped honestly.
    expect(
      resolveInboundVoiceTranscriptionTarget({
        isLocal,
        mediaModelPolicy: "local_extract_only",
        preferredProviderId: "ollama",
      })
    ).toBeNull()
  })
})

it("skips providers without a file transcription adapter even if explicitly preferred", () => {
  expect(
    resolveInboundVoiceTranscriptionTarget({
      isLocal,
      mediaModelPolicy: "allow_cloud_binary",
      preferredProviderId: "fireworks",
    })
  ).toBeNull()
})

it("treats a local engine at a remote address as a cloud provider", () => {
  const options = { preferredProviderId: "localai", isLocal: () => false }
  expect(
    resolveInboundVoiceTranscriptionTarget({ ...options, mediaModelPolicy: "local_extract_only" })
  ).toBeNull()
})
