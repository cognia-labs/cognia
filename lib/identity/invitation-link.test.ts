import { INVITE_PATH, inviteAppLink, inviteHref, invitationTokenFrom } from "./invitation-link"

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde"

describe("invitation links (F41)", () => {
  it("lands every shape on /invite and hands the app the same token", () => {
    expect(inviteHref(TOKEN)).toBe(`${INVITE_PATH}?token=${TOKEN}`)
    expect(inviteAppLink(` ${TOKEN} `)).toBe(`cognia://invite?token=${TOKEN}`)
  })

  it.each([
    ["a bare token", TOKEN],
    ["a bare token with whitespace", `\n  ${TOKEN}  \t`],
    ["the web link", `https://collab.example.com/invite?token=${TOKEN}`],
    ["a web link with a trailing slash", `https://collab.example.com/invite/?token=${TOKEN}`],
    ["a self-hosted web link under a path", `http://10.0.0.4:3000/app/invite?token=${TOKEN}`],
    ["the app link", `cognia://invite?token=${TOKEN}`],
    ["the app link without slashes", `cognia:invite?token=${TOKEN}`],
  ])("reads the token from %s", (_label, input) => {
    expect(invitationTokenFrom(input)).toBe(TOKEN)
  })

  it.each([
    ["nothing", "   "],
    ["a word that is not a token", "hello"],
    ["a token too short", "abc123"],
    ["a link to another page", `https://collab.example.com/reinvite?token=${TOKEN}`],
    ["another app route", `cognia://pair?token=${TOKEN}`],
    ["an invite link without a token", "https://collab.example.com/invite"],
    ["an invite link with a malformed token", "cognia://invite?token=not%20a%20token"],
    ["another scheme", `ftp://collab.example.com/invite?token=${TOKEN}`],
  ])("finds no token in %s", (_label, input) => {
    expect(invitationTokenFrom(input)).toBeNull()
  })
})
