---
"cognia-next": minor
---

Each conversation now keeps the engine it runs on: Claude Code and the Cognia loop are separate choices in the runtime picker, and picking a model no longer moves a conversation from one to the other. Claude Code runs any model you have configured, reaching providers it does not speak directly through the built-in gateway, so the experimental "Claude Agent SDK via built-in Gateway" switch is gone. A conversation's engine and mode are saved with it, a new conversation starts on the engine last used in its workspace (the first time, Claude Code when this device is signed in to it), and removing an external agent moves its conversations back to the built-in engine.
