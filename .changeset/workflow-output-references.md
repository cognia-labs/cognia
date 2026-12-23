---
"cognia-next": patch
---

Workflows: references such as `{{ $node['id'].out.field }}`, references to nodes further back than the previous one, and per-item `{{ $item.field }}` expressions now resolve instead of silently giving nothing; a step that succeeds no longer also runs its error branch; an unlabeled connection after a classifier runs; the chat-message trigger carries the message text; and the built-in templates run end to end once you fill in their account, character and target choices.
