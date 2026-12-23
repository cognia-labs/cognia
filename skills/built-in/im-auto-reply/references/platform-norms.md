# Per-platform IM norms

Quick reference for how each connector platform differs. When you don't know the platform, fall back to the conservative defaults in the main skill (short, plain, no unsupported rich content).

## Message length & formatting

| Platform | Length feel | Text formatting | Buttons and choices |
| --- | --- | --- | --- |
| Slack | Short; threads for depth | mrkdwn (not full markdown) | Buttons, selects, forms |
| Lark / Feishu | Short–medium | Card markdown | Interactive cards, forms |
| Discord | Casual, short; 2,000 characters per message | Full markdown | Buttons, selects |
| Telegram | Short; 4,096 characters per message | Limited markdown | Inline buttons |
| DingTalk | Short–medium | Markdown | Buttons only as links; no reply comes back from a click |
| WeCom | Short–medium | Markdown | Up to 6 buttons on a card |
| QQ official bot | Short | Plain text; markdown in group and 1:1 chats | Buttons in group and 1:1 chats |
| Matrix | Any | Rich text | Numbered choices the user replies to |
| WeChat official account | Very short | Plain text only | None |
| WeChat personal account | Very short | Plain text only | Up to 9 numbered choices the user replies to |
| OneBot (QQ) | Very short | Plain text only | None; choices arrive as a text list |

Other platforms come from plugins. Treat them as plain text unless the system
prompt says otherwise.

The system prompt lists what the connector in this conversation renders. That
list decides; this table only helps with tone and length. A platform's general
support for cards, mentions, or threads does not mean the current binding grants
that capability.

Markdown tables and bare links read as noise on a plain-text channel. Produce a
structured surface and let the host map it to what the channel supports. Never
hand-format what the platform can't render.

On a channel where the user answers by number or by replying, the answer arrives
in a later message. End the turn after asking.

## Threading & mentions
- Slack/Discord/Lark: reply in-thread when the inbound was in a thread; don't break a thread into the main channel.
- Group chats: only @-mention when the message is genuinely for a specific person; over-mentioning reads as spam.
- 1:1 DMs: no mentions, no greetings — just answer.

## Cadence & rate
- One message per idea. Don't send three messages in a burst where one would do.
- A reply that takes 200ms looks robotic in a human thread; the runtime paces sends, so don't also try to chunk artificially.

## Escalation phrasing (match register)
- Formal (Lark/Slack work channels): "I'll flag this for {person} to follow up."
- Casual (Discord/Telegram): "let me get {person} on this 👍"

Keep the promise truthful — only say a human will follow up if that handoff actually happens.
Quiet hours, PII filtering, and human-handoff decisions are host policy. Never
encode a send that bypasses those gates.
