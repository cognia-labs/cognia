---
"cognia-next": minor
---

Workflows can no longer read keys saved elsewhere in the app. Before, a shared or imported workflow could name any saved secret, such as your AI provider keys, and send it to an address of its author's choosing when you ran it. A step now only uses a key you enter in that step, and only for the site you save it for. AI steps and browser form steps get the same key field as HTTP requests, on every platform. A step that still refers to another saved secret shows an error in the editor and asks for a key. An AI step whose key is missing now fails instead of answering with placeholder text.
