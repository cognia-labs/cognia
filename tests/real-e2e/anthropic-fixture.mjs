import { createServer } from "node:http"
import { toolTurnResponse } from "./scenarios/tool-turn.mjs"

const port = Number.parseInt(process.env.PORT ?? "4010", 10)
const marker = "[web-headless-e2e] deterministic assistant reply"

// Only an explicitly armed message can block. Delete the hold before replying
// so the same text in a later title prompt or a transcript cannot pause it.
const holds = new Map()

function release(id, allowed) {
  const hold = holds.get(id)
  if (!hold) return
  holds.delete(id)
  clearTimeout(hold.timer)
  hold.finish?.(allowed)
}

function controlReply(id, method) {
  const hold = holds.get(id)
  if (method === "PUT") {
    if (hold || holds.size >= 8) return 409
    holds.set(id, { timer: setTimeout(() => release(id, false), 45_000).unref() })
    return 204
  }
  if (!hold) return 404
  if (method === "GET") return hold.finish ? 204 : 202
  if (method !== "DELETE") return 405
  release(id, true)
  return 204
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

function sse(response, model) {
  const id = "msg_web_headless_e2e"
  response.writeHead(200, {
    "cache-control": "no-cache",
    connection: "keep-alive",
    "content-type": "text/event-stream",
  })
  const event = (name, body) => {
    response.write(`event: ${name}\n`)
    response.write(`data: ${JSON.stringify(body)}\n\n`)
  }
  event("message_start", {
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  })
  event("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  })
  event("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: marker },
  })
  event("content_block_stop", { type: "content_block_stop", index: 0 })
  event("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: marker.length },
  })
  event("message_stop", { type: "message_stop" })
  response.end()
}

const server = createServer((request, response) => {
  // Claude Code (a member's sandboxed agent, P6e) adds `?beta=true` and asks
  // for token counts and the model list; the built-in chat sends neither.
  const path = (request.url ?? "").split("?")[0]
  const control = /^\/e2e\/person-reply\/([0-9a-f-]{36})$/.exec(path)
  if (control) {
    request.resume()
    response.writeHead(controlReply(control[1], request.method))
    response.end()
    return
  }
  if (request.method === "GET" && path === "/healthz") {
    response.writeHead(204)
    response.end()
    return
  }
  if (request.method === "GET" && path === "/v1/models") {
    json(response, 200, { data: [{ id: "claude-e2e", type: "model", display_name: "claude-e2e" }] })
    return
  }
  if (request.method === "POST" && path === "/v1/messages/count_tokens") {
    request.resume()
    request.on("end", () => json(response, 200, { input_tokens: 1 }))
    return
  }
  if (request.method !== "POST" || path !== "/v1/messages") {
    json(response, 404, { error: { type: "not_found", message: "not found" } })
    return
  }

  let raw = ""
  request.setEncoding("utf8")
  request.on("data", (chunk) => {
    raw += chunk
  })
  request.on("end", async () => {
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      json(response, 400, { error: { type: "invalid_request_error", message: "invalid JSON" } })
      return
    }
    const last = Array.isArray(body?.messages) ? body.messages.at(-1) : null
    if (holds.size && last?.role === "user") {
      const id = /\[e2e-hold:([0-9a-f-]{36})\]/.exec(JSON.stringify(last.content))?.[1]
      const hold = holds.get(id)
      if (hold) {
        if (hold.finish) return json(response, 409, { error: "duplicate held request" })
        const released = await new Promise((resolve) => {
          hold.finish = resolve
          response.once("close", () => {
            if (holds.get(id) === hold) release(id, false)
          })
        })
        if (response.destroyed) return
        if (!released) return json(response, 408, { error: "held reply expired" })
      }
    }
    const toolTurn = toolTurnResponse(body)
    if (toolTurn) {
      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        })
        response.end(toolTurn.sse)
      } else {
        json(response, 200, toolTurn.message)
      }
      return
    }
    if (body.stream === true) {
      sse(response, body.model ?? "claude-e2e")
      return
    }
    json(response, 200, {
      id: "msg_web_headless_e2e",
      type: "message",
      role: "assistant",
      model: body.model ?? "claude-e2e",
      content: [{ type: "text", text: marker }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: marker.length },
    })
  })
})

server.listen(port, process.env.E2E_FIXTURE_HOST ?? "0.0.0.0", () => {
  process.send?.({ port: server.address().port })
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0))
    server.closeAllConnections()
  })
}
