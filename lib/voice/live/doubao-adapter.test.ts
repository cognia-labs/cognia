import {
  DOUBAO_EVENTS,
  createDoubaoLiveAdapter,
  decodeDoubaoFrame,
  encodeDoubaoFrame,
} from "./doubao-adapter"
import fixtures from "./protocol-fixtures.json"

describe("Doubao binary framing", () => {
  it("decodes a sanitized server lifecycle fixture with official 0x4 event flags (BV13)", () => {
    const bytes = Uint8Array.from(Buffer.from(fixtures.doubao.sessionStartedBase64, "base64"))
    expect(bytes[1]).toBe(0x94)
    expect(decodeDoubaoFrame(bytes)).toMatchObject({
      messageType: 9,
      event: DOUBAO_EVENTS.sessionStarted,
      sessionId: "s1",
    })
  })

  it("matches official Volcengine header flags and event-class ID layouts (BV13)", () => {
    // Connect-level client event (1 StartConnection): flags=0x4, NO id field.
    const startConn = encodeDoubaoFrame({
      messageType: 1,
      event: DOUBAO_EVENTS.startConnection,
      payload: {},
    })
    expect(Array.from(startConn.subarray(0, 4))).toEqual([0x11, 0x14, 0x10, 0x00])
    // 4B header + 4B event + 4B payloadLen + 2B "{}" = 14 bytes
    expect(startConn.length).toBe(14)
    expect(decodeDoubaoFrame(startConn)).toEqual({
      messageType: 1,
      event: DOUBAO_EVENTS.startConnection,
      payload: {},
    })

    // Connect-level server ACK (50 ConnectionStarted): flags=0x4 + connectId.
    const connAck = Uint8Array.from([
      0x11, 0x94, 0x10, 0x00, 0x00, 0x00, 0x00, 50, 0x00, 0x00, 0x00, 2, 0x63, 0x31, 0x00, 0x00,
      0x00, 2, 0x7b, 0x7d,
    ])
    expect(decodeDoubaoFrame(connAck)).toEqual({
      messageType: 9,
      event: DOUBAO_EVENTS.connectionStarted,
      connectId: "c1",
      payload: {},
    })

    // Session-level client StartSession (100): flags=0x4 (NEVER 0x5!) + sessionId.
    const startSession = encodeDoubaoFrame({
      messageType: 1,
      event: DOUBAO_EVENTS.startSession,
      sessionId: "s1",
      payload: { hello: "world" },
    })
    expect(startSession[1]).toBe(0x14)
    expect(decodeDoubaoFrame(startSession)).toEqual({
      messageType: 1,
      event: DOUBAO_EVENTS.startSession,
      sessionId: "s1",
      payload: { hello: "world" },
    })

    // Official ERROR_RESPONSE (0xF): flags=0x0 + 4B errorCode + 4B payloadLen + payload.
    const errPayload = new TextEncoder().encode(JSON.stringify({ error: "unauthorized" }))
    const errFrame = new Uint8Array(12 + errPayload.length)
    errFrame.set([0x11, 0xf0, 0x10, 0x00], 0)
    new DataView(errFrame.buffer).setUint32(4, 45000001)
    new DataView(errFrame.buffer).setUint32(8, errPayload.length)
    errFrame.set(errPayload, 12)
    expect(decodeDoubaoFrame(errFrame)).toEqual({
      messageType: 0xf,
      event: 0,
      errorCode: 45000001,
      payload: { error: "unauthorized" },
    })
  })

  it("round-trips JSON and gzip audio frames", () => {
    expect(
      decodeDoubaoFrame(
        encodeDoubaoFrame({
          messageType: 1,
          event: DOUBAO_EVENTS.startSession,
          sessionId: "s1",
          payload: { hello: "world" },
        })
      )
    ).toMatchObject({
      event: DOUBAO_EVENTS.startSession,
      sessionId: "s1",
      payload: { hello: "world" },
    })
    const audioFrame = encodeDoubaoFrame({
      messageType: 2,
      event: DOUBAO_EVENTS.taskRequest,
      sessionId: "s1",
      payload: new Uint8Array([1, 2, 3]),
      gzip: true,
    })
    expect(audioFrame[1]).toBe(0x24)
    expect(decodeDoubaoFrame(audioFrame).payload).toEqual(new Uint8Array([1, 2, 3]))
  })

  it("rejects partial, malformed and trailing frames", () => {
    expect(() => decodeDoubaoFrame(new Uint8Array([0x11]))).toThrow(/truncated/)
    const valid = encodeDoubaoFrame({ messageType: 1, event: 1 })
    expect(() => decodeDoubaoFrame(valid.subarray(0, valid.length - 1))).toThrow(/partial/)
    expect(() => decodeDoubaoFrame(new Uint8Array([...valid, 0]))).toThrow(/trailing/)
  })
})

describe("Doubao live adapter", () => {
  it("orders connection and session lifecycle before gzip PCM input", () => {
    const adapter = createDoubaoLiveAdapter("service-selected")
    const start = adapter.serializeClientEvent({ type: "session-update", config: { voice: "v1" } })
    expect(decodeDoubaoFrame(start as Uint8Array).event).toBe(DOUBAO_EVENTS.startConnection)

    const connectionStarted = encodeDoubaoFrame({
      messageType: 9,
      event: DOUBAO_EVENTS.connectionStarted,
    })
    const startSession = adapter.getHealthCheckResponse?.(connectionStarted) as Uint8Array
    const sessionFrame = decodeDoubaoFrame(startSession)
    expect(sessionFrame.event).toBe(DOUBAO_EVENTS.startSession)
    expect(sessionFrame.sessionId).toBeTruthy()

    const sessionStarted = encodeDoubaoFrame({
      messageType: 9,
      event: DOUBAO_EVENTS.sessionStarted,
      sessionId: sessionFrame.sessionId,
    })
    expect(adapter.parseServerEvent(sessionStarted)).toMatchObject({ type: "session-updated" })

    const audio = adapter.serializeClientEvent({ type: "input-audio-append", audio: "AQID" })
    expect(decodeDoubaoFrame(audio as Uint8Array)).toMatchObject({
      event: DOUBAO_EVENTS.taskRequest,
      payload: new Uint8Array([1, 2, 3]),
    })
  })

  it("maps audio, interruption, transcripts and errors without tools", () => {
    const adapter = createDoubaoLiveAdapter("service-selected")
    adapter.serializeClientEvent({ type: "session-update", config: {} })
    const connection = encodeDoubaoFrame({ messageType: 9, event: DOUBAO_EVENTS.connectionStarted })
    const startSession = decodeDoubaoFrame(
      adapter.getHealthCheckResponse?.(connection) as Uint8Array
    )
    adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.sessionStarted,
        sessionId: startSession.sessionId,
      })
    )

    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrResponse,
          sessionId: startSession.sessionId,
          payload: { text: "你" },
        })
      )
    ).toMatchObject({ type: "custom", rawType: "doubao.asr.delta" })
    const firstEvents = adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.asrEnded,
        sessionId: startSession.sessionId,
        payload: { text: "你好" },
      })
    ) as Array<{ type: string; itemId?: string; transcript?: string }>
    const secondEvents = adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.asrEnded,
        sessionId: startSession.sessionId,
        payload: { text: "再见" },
      })
    ) as Array<{ type: string; itemId?: string; transcript?: string }>
    const firstFinal = firstEvents.find((e) => e.type === "input-transcription-completed")
    const secondFinal = secondEvents.find((e) => e.type === "input-transcription-completed")
    expect(firstEvents[0]).toMatchObject({ type: "speech-stopped" })
    expect(firstFinal).toMatchObject({ type: "input-transcription-completed", transcript: "你好" })
    expect(secondFinal).toMatchObject({
      type: "input-transcription-completed",
      transcript: "再见",
    })
    expect(secondFinal?.itemId).not.toBe(firstFinal?.itemId)
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 0xb,
          event: DOUBAO_EVENTS.ttsResponse,
          sessionId: startSession.sessionId,
          payload: new Uint8Array([1, 2]),
        })
      )
    ).toMatchObject({ type: "audio-delta", delta: "AQI=" })
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.audioMuted,
          sessionId: startSession.sessionId,
        })
      )
    ).toMatchObject({ type: "speech-started" })
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 0xf,
          errorCode: 45000001,
          payload: { error: "denied" },
        })
      )
    ).toMatchObject({ type: "error", message: "denied", code: "45000001" })
    expect(
      adapter.serializeClientEvent({
        type: "conversation-item-create",
        item: { type: "text-message", role: "user", text: "no tools" },
      })
    ).toBeNull()
  })

  it("maps official 450 ASRInfo, 451 ASRResponse results, and empty 459 ASREnded into speech-started, user transcript, and speech-stopped (BV14)", () => {
    const adapter = createDoubaoLiveAdapter("service-selected")
    adapter.serializeClientEvent({ type: "session-update", config: {} })
    const startSession = decodeDoubaoFrame(
      adapter.getHealthCheckResponse?.(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.connectionStarted,
          connectId: "conn-1",
        })
      ) as Uint8Array
    )
    adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.sessionStarted,
        sessionId: startSession.sessionId,
      })
    )

    // 450 ASRInfo with official `{ question_id }` must map to speech-started (barge-in).
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrInfo,
          sessionId: startSession.sessionId,
          payload: { question_id: "q-1" },
        })
      )
    ).toMatchObject({ type: "speech-started" })

    // 451 interim result buffers text without finalizing yet.
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrResponse,
          sessionId: startSession.sessionId,
          payload: { results: [{ text: "今天天气", is_interim: true }] },
        })
      )
    ).toMatchObject({ type: "custom", rawType: "doubao.asr.delta" })

    // 451 final result emits completed user transcript.
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrResponse,
          sessionId: startSession.sessionId,
          payload: { results: [{ text: "今天天气怎么样", is_interim: false }] },
        })
      )
    ).toMatchObject({
      type: "input-transcription-completed",
      transcript: "今天天气怎么样",
    })

    // Empty 459 ASREnded marks speech-stopped without duplicating or blanking the turn.
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrEnded,
          sessionId: startSession.sessionId,
          payload: {},
        })
      )
    ).toMatchObject({ type: "speech-stopped" })

    // Turn 2: interim-only 451 followed by empty 459 still finalizes buffered text.
    adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.asrInfo,
        sessionId: startSession.sessionId,
        payload: { question_id: "q-2" },
      })
    )
    adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.asrResponse,
        sessionId: startSession.sessionId,
        payload: { results: [{ text: "第二句", is_interim: true }] },
      })
    )
    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.asrEnded,
          sessionId: startSession.sessionId,
          payload: {},
        })
      )
    ).toEqual([
      expect.objectContaining({ type: "speech-stopped" }),
      expect.objectContaining({ type: "input-transcription-completed", transcript: "第二句" }),
    ])
  })

  it("does not map mute-clear or barge-in cancel to CancelSession and surfaces session close as an error (AV16)", () => {
    const adapter = createDoubaoLiveAdapter("service-selected")
    adapter.serializeClientEvent({ type: "session-update", config: {} })
    const startSession = decodeDoubaoFrame(
      adapter.getHealthCheckResponse?.(
        encodeDoubaoFrame({ messageType: 9, event: DOUBAO_EVENTS.connectionStarted })
      ) as Uint8Array
    )
    adapter.parseServerEvent(
      encodeDoubaoFrame({
        messageType: 9,
        event: DOUBAO_EVENTS.sessionStarted,
        sessionId: startSession.sessionId,
      })
    )

    expect(adapter.serializeClientEvent({ type: "input-audio-clear" })).toBeNull()
    expect(adapter.serializeClientEvent({ type: "response-cancel" })).toBeNull()

    expect(
      adapter.parseServerEvent(
        encodeDoubaoFrame({
          messageType: 9,
          event: DOUBAO_EVENTS.sessionFinished,
          sessionId: startSession.sessionId,
          payload: {},
        })
      )
    ).toMatchObject({
      type: "error",
      message: "Doubao realtime session closed",
      code: String(DOUBAO_EVENTS.sessionFinished),
    })
  })
})
