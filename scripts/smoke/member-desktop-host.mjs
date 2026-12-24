/**
 * Member desktops through a real `cognia-server` (ADR-0276): two people of one
 * organization sign in and use desktops the way the device page does.
 *
 * `member-desktop-services.mjs` checks the services with a stand-in for the
 * Host. This one checks the Host: sign-in, the proof, the ledger in the
 * collaboration server, the screen, pause and wake, and the end.
 *
 * The stack is the one of the persons tier of `compose-smoke.mjs`, with
 * `compose.member-desktop.yaml` and COGNIA_ORG_MEMBER_DESKTOP_ENABLED=true, and
 * the same COGNIA_SMOKE_PERSONS* variables. COGNIA_SMOKE_PERSONS_MEMBER names
 * the plain member; the other person has to be an owner or administrator.
 *
 *   node scripts/smoke/member-desktop-host.mjs \
 *     --prove "<command that writes the proof>" \
 *     --revoke "<command that removes it>" \
 *     [--restart "<command>"] [--picture <file.jpg>] [--depart "<command>"]
 *
 * `--depart` removes the member from the organization and ends the 30 days
 * their disk is kept, so it is the last thing the run does with them.
 */
import { exec as execCb } from "node:child_process"
import { writeFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"

import { deviceProof, pairPerson, parsePersons, rpc } from "./compose-smoke.mjs"

const exec = promisify(execCb)
const PROVIDER = "organization-host"
const TICKET_PATH = "/api/auth/socket-ticket"
/** A proof lives for four minutes. */
const PROVE_EVERY_MS = 120_000

let failures = 0
let passed = 0
function check(what, ok, seen) {
  if (ok) {
    passed += 1
    console.log(`ok   ${what}`)
    return true
  }
  failures += 1
  console.error(`FAIL ${what}: ${JSON.stringify(seen)?.slice(0, 600)}`)
  return false
}

/** The refusal code of an answer, wherever its problem document carries it. */
export function refusal({ status, body }) {
  if (status === 200) return null
  const found = [body?.code, body?.error?.code, body?.details?.code, body?.error, body?.detail]
  return found.find((code) => typeof code === "string") ?? `http_${status}`
}

/**
 * Reads an RFB stream message by message: `take(n)` resolves with exactly `n`
 * bytes, however the socket framed them.
 */
export function byteReader() {
  let held = Buffer.alloc(0)
  let waiting = null
  let ended = null
  const settle = () => {
    if (!waiting) return
    if (held.length >= waiting.size) {
      const { size, resolve } = waiting
      waiting = null
      const out = held.subarray(0, size)
      held = held.subarray(size)
      resolve(out)
    } else if (ended) {
      const { reject } = waiting
      waiting = null
      reject(ended)
    }
  }
  return {
    push(bytes) {
      held = Buffer.concat([held, bytes])
      settle()
    },
    end(reason) {
      ended ??= reason
      settle()
    },
    take(size) {
      return new Promise((resolve, reject) => {
        waiting = { size, resolve, reject }
        settle()
      })
    },
  }
}

/**
 * The next message of a native desktop stream (`lib/remote-desktop/frames.ts`):
 * a picture, or the answer to an input.
 */
export async function nextMessage(reader) {
  const head = await reader.take(64)
  const magic = head.toString("latin1", 0, 4)
  if (magic === "CGIR") {
    const status = ["accepted", "rejected", "stale", "unknown"][head[8]]
    return { receipt: { sequence: head.readUInt32BE(4), status } }
  }
  if (magic !== "CGFR") throw new Error(`not a desktop stream: ${head.toString("hex", 0, 8)}`)
  const id = head.toString("hex", 40, 56)
  const jpeg = await reader.take(head.readUInt32BE(8))
  return {
    frameId: id.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"),
    width: head.readUInt32BE(12),
    height: head.readUInt32BE(16),
    jpeg,
  }
}

async function screenTicket(person, session) {
  for (let left = 5; ; left--) {
    const issued = await fetch(`${person.auth.baseUrl}${TICKET_PATH}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${person.auth.accessToken}`,
        "Content-Type": "application/json",
        DPoP: await deviceProof(person.auth.privateKey, person.auth.accessJti, "POST", TICKET_PATH),
      },
      body: JSON.stringify({ channel: "remote-desktop", sessionId: session.sessionId }),
    })
    const { ticket, code } = await issued.json()
    if (ticket) return ticket
    // Tickets share the limit of sign-ins.
    if (issued.status !== 429 || !left) {
      throw new Error(`no ticket for the screen: ${issued.status} ${code}`)
    }
    await delay(3000)
  }
}

/**
 * Opens a session's screen and waits for its first picture. With `click`, also
 * clicks into the middle of it and waits for the answer.
 */
async function screen(person, session, click = false) {
  const ticket = await screenTicket(person, session)
  const url = new URL(`/ws/remote-desktop/${session.sessionId}`, person.auth.baseUrl)
  url.protocol = "wss:"
  url.searchParams.set("ticket", ticket)
  const socket = new WebSocket(url)
  socket.binaryType = "arraybuffer"
  const reader = byteReader()
  socket.onmessage = ({ data }) => {
    if (typeof data !== "string") reader.push(Buffer.from(data))
  }
  const closed = new Promise((resolve) => {
    socket.onclose = ({ code, reason }) => {
      reader.end(new Error(`the screen closed: ${code} ${reason}`))
      resolve({ code, reason })
    }
  })
  socket.onerror = () => {}
  const late = setTimeout(() => reader.end(new Error("the screen did not answer")), 30_000)
  try {
    const seen = { socket, closed }
    while (!seen.jpeg || (click && !seen.receipt)) {
      const message = await nextMessage(reader)
      if (message.receipt) seen.receipt = message.receipt
      else if (message.jpeg.length) Object.assign(seen, message)
      if (!click || seen.asked || !seen.jpeg) continue
      seen.asked = true
      const point = { x: Math.floor(seen.width / 2), y: Math.floor(seen.height / 2) }
      const action = { kind: "click", button: "left", count: 1 }
      const input = { point, action, frameId: seen.frameId }
      const json = Buffer.from(
        JSON.stringify(session.inputReceipts ? { sequence: 1, input } : input)
      )
      const size = Buffer.alloc(4)
      size.writeUInt32BE(json.length)
      socket.send(Buffer.concat([size, json]))
      if (!session.inputReceipts) seen.receipt = { status: "accepted" }
    }
    return seen
  } catch (error) {
    socket.close()
    throw error
  } finally {
    clearTimeout(late)
  }
}

/** What the Host tells a client before it signs in, once it answers at all. */
async function hostConfig(seconds = 60) {
  const url = `${process.env.COGNIA_PERSONS_SERVER_URL}/api/auth/config`
  for (const stop = Date.now() + seconds * 1000; ; await delay(1000)) {
    try {
      return await (await fetch(url)).json()
    } catch (error) {
      if (Date.now() > stop) throw error
    }
  }
}

const ask = (person, name, args = {}) => rpc(name, args, person.auth)

async function offer(person) {
  return ask(person, "managed_desktop_quote", {
    providerConfigId: PROVIDER,
    lifetimeSeconds: 3600,
  })
}

async function belongings(person) {
  const { status, body } = await ask(person, "managed_desktop_list")
  if (status !== 200) throw new Error(`managed_desktop_list: ${status} ${JSON.stringify(body)}`)
  return body
}

async function mine(person) {
  return (await belongings(person)).desktops
}

/** Waits until the person's desktop `id` satisfies `done`; the last row seen. */
async function until(person, id, done, seconds = 90) {
  let row
  for (const stop = Date.now() + seconds * 1000; Date.now() < stop; await delay(1000)) {
    row = (await mine(person)).find((desktop) => desktop.id === id)
    if (done(row)) return row
  }
  return row
}

async function create(person) {
  const quote = await offer(person)
  if (!check(`${person.subject} gets an offer`, quote.status === 200, quote)) return null
  const quoteId = quote.body.id
  const consent = await ask(person, "managed_desktop_authorize", {
    providerConfigId: PROVIDER,
    quoteId,
    action: "create",
  })
  if (!check(`${person.subject} accepts it`, consent.status === 200, consent)) return null
  const request = {
    providerConfigId: PROVIDER,
    quoteId,
    authorizationId: consent.body.id,
    idempotencyKey: consent.body.id,
  }
  const made = await ask(person, "managed_desktop_create", request)
  if (!check(`${person.subject} asks for a desktop`, made.status === 200, made)) return null
  return { request, row: made.body }
}

const open = (person, desktop, mode) =>
  ask(person, "remote_desktop_session_open", {
    targetId: `managed-desktop:${desktop.id}`,
    bindingId: "native",
    mode,
    takeover: false,
  })

const ref = ({ id, generation }) => ({ desktopId: id, generation })

/** Signs everyone in on a device of their own, once the Host answers. */
async function signIn(people) {
  const { oidc } = await hostConfig()
  for (const person of people) {
    // One address may make five sign-in requests at once, then one every three
    // seconds. A person takes four.
    if (person !== people[0]) await delay(12_000)
    person.auth = await pairPerson(person, oidc.audience)
    if (!person.auth) throw new Error(`${person.subject} cannot sign in`)
  }
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      prove: { type: "string" },
      revoke: { type: "string" },
      restart: { type: "string" },
      depart: { type: "string" },
      // Where to save the first picture, to look at it.
      picture: { type: "string" },
    },
  })
  if (!options.prove || !options.revoke) throw new Error("--prove and --revoke are required")
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const people = parsePersons(process.env.COGNIA_SMOKE_PERSONS ?? "")
  await signIn(people)
  const member = people.find((p) => p.userId === process.env.COGNIA_SMOKE_PERSONS_MEMBER)
  const owner = people.find((p) => p !== member)
  if (!member) throw new Error("COGNIA_SMOKE_PERSONS_MEMBER names neither person")

  await exec(options.revoke)
  const unproved = await offer(member)
  check(
    "a Host without a proof offers nothing",
    refusal(unproved) === "managed_desktop_member_provider_unqualified",
    unproved
  )
  await exec(options.prove)
  const renewal = setInterval(() => {
    exec(options.prove).catch((error) => console.error(`the proof was not renewed: ${error}`))
  }, PROVE_EVERY_MS)
  const live = []
  try {
    // What an interrupted run left behind.
    for (const person of people) {
      for (const row of await mine(person)) {
        await ask(person, "managed_desktop_delete", ref(row))
        await until(person, row.id, (now) => !now, 60)
      }
    }
    await walkThrough(options, member, owner, live)
  } finally {
    clearInterval(renewal)
    for (const { person, row } of live) {
      await ask(person, "managed_desktop_delete", ref(row)).catch(() => {})
    }
  }
}

async function walkThrough(options, member, owner, live) {
  // 1. A member's own desktop.
  const first = await create(member)
  if (!first) return
  const again = await ask(member, "managed_desktop_create", first.request)
  const { id } = first.row
  live.push({ person: member, row: first.row })
  let desktop = await until(member, id, (row) => row?.state === "active")
  if (!check("it is ready", desktop?.state === "active", desktop)) return
  check(
    "the same consent makes no second one",
    (await mine(member)).length === 1 && (again.status !== 200 || again.body.id === id),
    again
  )

  // 2. Its screen, for the member and nobody else.
  const opened = await open(member, desktop, "control")
  if (!check("the member opens its screen", opened.status === 200, opened)) return
  const shown = await screen(member, opened.body, true).catch((error) => ({ error: String(error) }))
  const told = { error: shown.error, width: shown.width, receipt: shown.receipt }
  check("a picture of it arrives", shown.jpeg?.readUInt16BE(0) === 0xffd8 && shown.width > 0, told)
  check("and it takes a click", shown.receipt?.status === "accepted", told)
  if (options.picture && shown.jpeg) writeFileSync(options.picture, shown.jpeg)
  check("the owner has no desktop in their own list", (await mine(owner)).length === 0)
  const peek = await ask(owner, "managed_desktop_health", ref(desktop))
  check(
    "nor can the owner ask about the member's",
    refusal(peek) === "managed_desktop_not_found",
    peek
  )
  const pry = await open(owner, desktop, "view")
  // Helping another member is a switch of its own.
  const shut = ["managed_desktop_member_disabled", "remote_desktop_member_binding_required"]
  check("nor open its screen", shut.includes(refusal(pry)), pry)

  // 3. What an administrator sees and may do.
  const room = await ask(owner, "managed_desktop_org_get")
  check(
    "the owner sees that it runs",
    room.status === 200 && room.body.desktops.some((entry) => entry.id === id),
    room
  )
  const nosy = await ask(member, "managed_desktop_org_get")
  check(
    "a member does not see the organization's",
    refusal(nosy) === "managed_desktop_forbidden",
    nosy
  )
  const domains = room.body?.allowedDomains
  const allowed = await ask(owner, "managed_desktop_org_set", {
    allowedDomains: { revision: domains?.revision, domains: ["example.com"] },
  })
  check(
    "the owner allows a domain",
    allowed.status === 200 && allowed.body.allowedDomains?.domains?.join() === "example.com",
    allowed
  )
  const stale = await ask(owner, "managed_desktop_org_set", {
    allowedDomains: { revision: domains?.revision, domains: ["example.org"] },
  })
  check("an edit of an older list is refused", stale.status !== 200, stale)

  // 4. Paused by the owner, woken by the member.
  const paused = await ask(owner, "managed_desktop_org_pause", ref(desktop))
  check("the owner pauses it", paused.status === 200, paused)
  desktop = await until(member, id, (row) => row?.state === "paused", 20)
  check("the member sees it paused", desktop?.state === "paused", desktop)
  if (shown.closed) {
    const end = await Promise.race([shown.closed, delay(20_000, null)])
    check("the open screen closes", end !== null)
  }
  const woken = await open(member, desktop, "control")
  check("the member opens it again", woken.status === 200, woken)
  desktop = await until(member, id, (row) => row?.state === "active", 20)
  check("and it runs on", desktop?.state === "active", desktop)
  if (woken.status === 200) {
    const back = await screen(member, woken.body).catch((error) => ({ error: String(error) }))
    check("with its screen", back.jpeg?.length > 0, back.error)
    back.socket?.close()
  }

  // 5. Two at once.
  const second = await create(owner)
  if (second) {
    live.push({ person: owner, row: second.row })
    const other = await until(owner, second.row.id, (row) => row?.state === "active")
    check("the owner's own is ready beside it", other?.state === "active", other)
  }

  // 6. The Host starts again and still knows them.
  if (options.restart) {
    await exec(options.restart)
    // A start ends every access token, and every proof made before it.
    await signIn([member, owner])
    await exec(options.prove)
    const kept = await until(member, id, (row) => row?.state === "active", 30)
    check("a restarted Host still has the member's desktop", kept?.state === "active", kept)
    const reopened = await open(member, kept ?? desktop, "view")
    check("and opens its screen", reopened.status === 200, reopened)
  }

  // 7. Ending needs no proof; starting does.
  await exec(options.revoke)
  const refused = await offer(member)
  check(
    "without the proof nothing new starts",
    refusal(refused) === "managed_desktop_member_provider_unqualified",
    refused
  )
  for (const { person, row } of [...live]) {
    const ended = await ask(person, "managed_desktop_delete", ref(row))
    check(`${person.subject} ends their desktop`, ended.status === 200, ended)
  }
  await exec(options.prove)
  for (const { person, row } of [...live]) {
    const gone = await until(person, row.id, (now) => !now || now.state === "released", 60)
    if (check(`${person.subject}'s is gone`, !gone || gone.state === "released", gone)) {
      live.splice(
        live.findIndex((entry) => entry.row.id === row.id),
        1
      )
    }
  }
  if (live.length === 0) await disks(options, member, owner)
}

/** What is kept after a desktop, and who may destroy it (ADR-0272 Q2). */
async function disks(options, member, owner) {
  const kept = (await belongings(member)).disk
  if (!check("the member's disk is kept", kept?.deleting === false, kept)) return
  const theirs = { ownerId: member.userId, generation: kept.generation }
  const grab = await ask(owner, "managed_desktop_org_disk_delete", theirs)
  check(
    "the owner cannot destroy a current member's disk",
    refusal(grab) === "member_desktop_disk_in_membership",
    grab
  )
  const own = await ask(member, "managed_desktop_disk_delete", { generation: kept.generation })
  check("the member destroys their own", own.status === 200 && own.body.deleted === true, own)
  const none = (await belongings(member)).disk
  check("and it is gone", none === null, none)
  if (!options.depart) return

  // A new desktop makes a new disk, which then outlives the membership.
  const last = await create(member)
  if (!last) return
  await until(member, last.row.id, (row) => row?.state === "active")
  const ended = await ask(member, "managed_desktop_delete", ref(last.row))
  check("a desktop on a new disk was used and ended", ended.status === 200, ended)
  await exec(options.depart)
  const sealed = async () => {
    const { body } = await ask(owner, "managed_desktop_org_get")
    return body?.disks?.find((disk) => disk.ownerId === member.userId)
  }
  const left = await sealed()
  check("the owner sees the disk of the member who left", left?.keptUntilMs <= Date.now(), left)
  const gone = await ask(owner, "managed_desktop_org_disk_delete", theirs)
  check("the owner confirms its deletion", gone.status === 200, gone)
  const after = await sealed()
  check("and no disk is left", after === undefined, after)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((error) => check("the run completes", false, String(error?.stack ?? error)))
    .finally(() => {
      console.log(failures ? `${failures} failed, ${passed} passed` : `all ${passed} passed`)
      process.exit(failures ? 1 : 0)
    })
}
